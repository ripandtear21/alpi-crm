import { type AuditEntry, type AuditPage, NAMELESS } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createRole } from '../testing/api-key.ts'

// Имена записей в журнале действий (тикет crm-pipedrive-look/87): у слияний и закреплений заметок —
// вместо id, но только тех записей, которые читающий журнал видит сам. Имена вымышленные.

describe('журнал: имена слитых записей', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let stage: { pipelineId: string; stageId: string }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_audit_titles')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Журнал імен')).id
    const { id: pipelineId } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: project,
        code: 'names',
        name: 'Воронка',
        is_upsell: false,
        position: 100,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id: stageId } = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipelineId, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    stage = { pipelineId, stageId }
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function call<T>(
    user: SignedInUser,
    method: Method,
    path: string,
    body?: unknown,
    projectId = project,
  ): Promise<T> {
    const res = await user.api(method, path, {
      project: projectId,
      ...(body === undefined ? {} : { body }),
    })
    const text = await res.text()
    expect(res.ok, `${method} ${path}: ${res.status} ${text}`).toBe(true)
    return (text === '' ? undefined : JSON.parse(text)) as T
  }

  const contact = (firstName: string) =>
    call<{ id: string }>(admin, 'POST', '/v1/contacts', { firstName })
  const deal = (title: string, contactId: string) =>
    call<{ id: string }>(admin, 'POST', '/v1/deals', { title, contactId, ...stage })

  /** Читающий журнал с такими правами на записи. */
  async function reader(permissions: Record<string, unknown>): Promise<SignedInUser> {
    const user = await h.signIn()
    const role = await createRole(h, project, {
      actions: {},
      scopes: {},
      ...permissions,
      standalone: ['project_settings'],
    } as never)
    await h.owner
      .insertInto('project_member')
      .values({ project_id: project, user_id: user.id, role_id: role })
      .execute()
    return user
  }

  async function entry(user: SignedInUser, action: string): Promise<AuditEntry> {
    const page = await call<AuditPage>(user, 'GET', `/audit?action=${action}`)
    const [first] = page.items
    if (!first) throw new Error(`нет записи ${action}`)
    return first
  }

  it('слияние контактов и откат: имена обеих сторон', async () => {
    const survivor = await contact('Ірина')
    const merged = await contact('Олег')
    const { merge } = await call<{ merge: { id: string } }>(
      admin,
      'POST',
      `/v1/contacts/${survivor.id}/merge`,
      { merge_contact_id: merged.id },
    )
    const names = { [survivor.id]: 'Ірина', [merged.id]: 'Олег' }
    expect((await entry(admin, 'contact.merged')).titles).toEqual(names)
    await call(admin, 'POST', `/v1/merges/${merge.id}/undo`)
    expect((await entry(admin, 'contact.unmerged')).titles).toEqual(names)
  })

  it('слияние сделок: названия — в охвате читающего, без права на сделки — только id', async () => {
    // Открытая сделка у контакта одна — у каждой свой.
    const survivor = await deal('Курс', (await contact('Марко')).id)
    const merged = await deal('Консультація', (await contact('Дарина')).id)
    await call(admin, 'POST', `/v1/deals/${survivor.id}/merge`, { merge_deal_id: merged.id })
    expect((await entry(admin, 'deal.merged')).titles).toEqual({
      [survivor.id]: 'Курс',
      [merged.id]: 'Консультація',
    })

    const own = await reader({
      actions: { deals: ['view'], contacts: ['view'] },
      scopes: { deals: { read: 'own', write: 'own' }, contacts: { read: 'own', write: 'own' } },
    })
    // Оставшаяся сделка — его, слитая — чужая: чужого названия в ответе нет.
    await h.owner
      .updateTable('deal')
      .set({ owner_id: own.id })
      .where('id', '=', survivor.id)
      .execute()
    await h.owner
      .updateTable('deal')
      .set({ owner_id: admin.id })
      .where('id', '=', merged.id)
      .execute()
    const seen = await entry(own, 'deal.merged')
    expect(seen.titles).toEqual({ [survivor.id]: 'Курс' })
    expect(JSON.stringify(seen)).not.toContain('Консультація')

    const blind = await reader({})
    const hidden = await entry(blind, 'deal.merged')
    expect(hidden.titles).toBeUndefined()
    expect(hidden.details.mergedDealId).toBe(merged.id)
  })

  it('контакт вне охвата читающего и без права на контакты — без имени', async () => {
    const survivor = await contact('Чужа')
    const merged = await contact('Прихований')
    await call(admin, 'POST', `/v1/contacts/${survivor.id}/merge`, { merge_contact_id: merged.id })
    const own = await reader({
      actions: { contacts: ['view'] },
      scopes: { contacts: { read: 'own', write: 'own' } },
    })
    for (const user of [own, await reader({})]) {
      const seen = await entry(user, 'contact.merged')
      expect(seen.titles).toBeUndefined()
      expect(JSON.stringify(seen)).not.toMatch(/Чужа|Прихований/)
    }
  })

  it('имя-телефон контакта из корзины закрыто, как в других списках', async () => {
    const survivor = await contact('+380 67 000 00 01')
    const merged = await contact('Тест')
    await call(admin, 'POST', `/v1/contacts/${survivor.id}/merge`, { merge_contact_id: merged.id })
    await call(admin, 'DELETE', `/v1/contacts/${survivor.id}`)
    expect((await entry(admin, 'contact.merged')).titles?.[survivor.id]).toBe(NAMELESS)
  })

  it('закреплённая заметка называет свою запись', async () => {
    const person = await contact('Софія')
    await call(admin, 'POST', `/v1/contacts/${person.id}/notes`, { text: 'Важливо', pinned: true })
    expect((await entry(admin, 'note.pinned')).titles).toEqual({ [person.id]: 'Софія' })
  })
})
