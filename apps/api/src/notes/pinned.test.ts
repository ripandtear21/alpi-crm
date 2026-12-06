import { randomInt } from 'node:crypto'
import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Method, RequestOptions } from '../testing/api-harness.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { NoteView } from './notes.ts'

// Закреплённые заметки (тикет crm-pipedrive-look/02; spec.md эпика, «Модель данных» —
// закреплённые заметки) на настоящем PostgreSQL, API ходит ролью приложения: `PUT` и `DELETE
// .../notes/:noteId/pin` у сделок, контактов и организаций, `pinned` при создании, отбор
// `?pinned=`, `pinnedAt` в ответе, предел 100 закреплённых на запись, права и охват ключа,
// изоляция проектов, журнал (`note.pinned`, `note.unpinned`) и «Час оновлення» сделки, который
// закрепление не сдвигает. Образец — deals/api-key.test.ts. Имена и тексты — выдуманные.

/** Подменённый «Час оновлення» сделки: заведомо раньше любого now() теста. */
const OLD = '2020-01-01T00:00:00.000Z'

/** Полные права, кроме того, что меняет `change`. */
function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

type Client = Pick<KeyClient, 'api'>

describe('закреплённые заметки', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let projectA: string
  let projectB: string
  let stageA: { pipeline: string; stage: string }
  let stageB: { pipeline: string; stage: string }
  /** Ключи проекта A: все права; без «сделки: изменять»; охват «свои»; читать всё, менять свои. */
  let full: KeyClient
  let noEdit: KeyClient
  let own: KeyClient
  let readAll: KeyClient
  /** Ключ проекта B со всеми правами. */
  let keyB: KeyClient
  /** Сессия менеджера проекта A. */
  let session: Client
  /** Сессия администратора проекта A: менеджер видит контакты только своих сделок. */
  let adminSession: Client

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function createStage(projectId: string) {
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `p${randomInt(1e9)}`, name: 'Воронка', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: pipeline.id, name: 'Етап', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { pipeline: pipeline.id, stage: stage.id }
  }

  async function createContact(projectId = projectA): Promise<string> {
    const { id } = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт ${randomInt(1e9)}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function createOrganization(projectId = projectA): Promise<string> {
    const { id } = await h.owner
      .insertInto('organization')
      .values({ project_id: projectId, name: `Організація ${randomInt(1e9)}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Сделка менеджера проекта A (или сделка проекта B) прямо в базе; «Час оновлення» — OLD. */
  async function createDeal(projectId = projectA): Promise<string> {
    const stage = projectId === projectA ? stageA : stageB
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectId,
        title: 'Курс',
        pipeline_id: stage.pipeline,
        stage_id: stage.stage,
        primary_contact_id: await createContact(projectId),
        owner_id: projectId === projectA ? manager.id : admin.id,
        updated_at: OLD,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Заметки сделки прямо в базе: `count` штук, закреплённые или нет; автор — менеджер. */
  async function insertNotes(dealId: string, count: number, pinned: boolean): Promise<string[]> {
    const rows = await h.owner
      .insertInto('note')
      .values(
        Array.from({ length: count }, (_, i) => ({
          project_id: projectA,
          deal_id: dealId,
          text: `Заметка ${i}`,
          author_id: manager.id,
          pinned_at: pinned ? new Date() : null,
        })),
      )
      .returning('id')
      .execute()
    return rows.map((row) => row.id)
  }

  /** Заметка через API: `client` — ключ или сессия менеджера. */
  async function addNote(
    client: Client,
    path: string,
    body: Record<string, unknown> = { text: 'Дзвонив' },
  ): Promise<NoteView> {
    return json<NoteView>(await client.api('POST', `${path}/notes`, { body }), 201)
  }

  /** id заметок записи `path` по отбору `pinned` (или без отбора). */
  async function listed(client: Client, path: string, pinned?: boolean): Promise<string[]> {
    const query = pinned === undefined ? '' : `?pinned=${pinned}`
    const page = await json<{ data: NoteView[] }>(await client.api('GET', `${path}/notes${query}`))
    return page.data.map((note) => note.id)
  }

  const pin = (client: Client, path: string, noteId: string, method: Method = 'PUT') =>
    client.api(method, `${path}/notes/${noteId}/pin`)
  const unpin = (client: Client, path: string, noteId: string) =>
    pin(client, path, noteId, 'DELETE')

  async function storedDealUpdatedAt(dealId: string): Promise<string> {
    const row = await h.owner
      .selectFrom('deal')
      .select('updated_at')
      .where('id', '=', dealId)
      .executeTakeFirstOrThrow()
    return new Date(row.updated_at).toISOString()
  }

  async function makeOld(dealId: string) {
    await h.owner.updateTable('deal').set({ updated_at: OLD }).where('id', '=', dealId).execute()
  }

  async function auditOf(noteId: string) {
    return h.owner
      .selectFrom('audit_log')
      .select(['action', 'actor_id', 'actor_api_key_id', 'entity_type', 'details'])
      .where('entity_id', '=', noteId)
      .orderBy('occurred_at')
      .orderBy('id')
      .execute()
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_note_pin')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    projectA = (await h.createProject(admin, 'Закріплення А')).id
    projectB = (await h.createProject(admin, 'Закріплення Б')).id
    await h.addMember(projectA, manager.id)
    stageA = await createStage(projectA)
    stageB = await createStage(projectB)
    const key = async (projectId: string, p: RolePermissions) =>
      createApiKey(h, admin, projectId, await createRole(h, projectId, p))
    full = await key(projectA, permissions())
    noEdit = await key(
      projectA,
      permissions((p) => {
        p.actions.deals = ['view']
        p.actions.contacts = ['view']
        p.actions.organizations = ['view']
      }),
    )
    own = await key(
      projectA,
      permissions((p) => {
        p.scopes.deals = { read: 'own', write: 'own' }
      }),
    )
    readAll = await key(
      projectA,
      permissions((p) => {
        p.scopes.deals = { read: 'all', write: 'own' }
      }),
    )
    keyB = await key(projectB, permissions())
    session = {
      api: (method: Method, path: string, options: RequestOptions = {}) =>
        manager.api(method, path, { ...options, project: projectA }),
    }
    adminSession = {
      api: (method: Method, path: string, options: RequestOptions = {}) =>
        admin.api(method, path, { ...options, project: projectA }),
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('ключ создаёт закреплённую, отбор ?pinned=; менеджер открепляет; ключ закрепляет заметку менеджера, но её текст не меняет', async () => {
    const deal = `/v1/deals/${await createDeal()}`
    const keyNote = await addNote(full, deal, { text: 'Зустріч у четвер', pinned: true })
    expect(keyNote.pinnedAt).toEqual(expect.any(String))
    expect(Date.parse(keyNote.pinnedAt ?? '')).not.toBeNaN()
    const managerNote = await addNote(session, deal, { text: 'Від менеджера' })
    expect(managerNote.pinnedAt).toBeNull()

    expect(await listed(full, deal, true)).toEqual([keyNote.id])
    expect(await listed(full, deal, false)).toEqual([managerNote.id])
    expect(await listed(full, deal)).toEqual([managerNote.id, keyNote.id])

    // Менеджер открепляет заметку ключа — любую заметку записи, не только свою.
    const unpinned = await json<NoteView>(await unpin(session, deal, keyNote.id))
    expect(unpinned).toMatchObject({ id: keyNote.id, pinnedAt: null, text: 'Зустріч у четвер' })
    expect(await listed(session, deal, true)).toEqual([])

    // Ключ закрепляет заметку менеджера.
    const pinned = await json<NoteView>(await pin(full, deal, managerNote.id))
    expect(pinned).toMatchObject({
      id: managerNote.id,
      text: 'Від менеджера',
      authorId: manager.id,
      updatedAt: managerNote.updatedAt,
      pinnedAt: expect.any(String),
    })
    expect(await listed(full, deal, true)).toEqual([managerNote.id])

    // Текст чужой заметки ключ по-прежнему не меняет.
    const edit = await full.api('PATCH', `${deal}/notes/${managerNote.id}`, {
      body: { text: 'Від ключа' },
    })
    expect(edit.status).toBe(403)
    expect(await problemOf(edit)).toEqual({ code: 'PERMISSION_DENIED' })
    expect(
      await h.owner
        .selectFrom('note')
        .select('text')
        .where('id', '=', managerNote.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ text: 'Від менеджера' })
  })

  it('закрепить и открепить — идемпотентны: повтор отвечает той же заметкой', async () => {
    const deal = `/v1/deals/${await createDeal()}`
    const note = await addNote(full, deal)
    const first = await json<NoteView>(await pin(full, deal, note.id))
    const second = await json<NoteView>(await pin(full, deal, note.id))
    expect(second).toEqual(first)
    expect(first.pinnedAt).not.toBeNull()
    expect((await json<NoteView>(await unpin(full, deal, note.id))).pinnedAt).toBeNull()
    expect(await json<NoteView>(await unpin(full, deal, note.id))).toEqual({
      ...first,
      pinnedAt: null,
    })
  })

  describe('права', () => {
    it('ключ без «сделки: изменять» — 403', async () => {
      const deal = `/v1/deals/${await createDeal()}`
      const note = await addNote(full, deal)
      for (const res of [await pin(noEdit, deal, note.id), await unpin(noEdit, deal, note.id)]) {
        expect(res.status).toBe(403)
      }
      const contact = `/v1/contacts/${await createContact()}`
      const contactNote = await addNote(full, contact)
      expect((await pin(noEdit, contact, contactNote.id)).status).toBe(403)
      const organization = `/v1/organizations/${await createOrganization()}`
      const organizationNote = await addNote(full, organization)
      expect((await pin(noEdit, organization, organizationNote.id)).status).toBe(403)
      expect(await listed(full, deal, true)).toEqual([])
    })

    it('сделка вне охвата ключа — 404; видна, но вне охвата изменения — 403, как у создания заметки', async () => {
      const deal = `/v1/deals/${await createDeal()}`
      const note = await addNote(full, deal)
      const hidden = await pin(own, deal, note.id)
      expect(hidden.status).toBe(404)
      expect(await problemOf(hidden)).toEqual({ code: 'DEAL_NOT_FOUND' })
      expect((await unpin(own, deal, note.id)).status).toBe(404)
      const readOnly = await pin(readAll, deal, note.id)
      expect(readOnly.status).toBe(403)
      expect(await problemOf(readOnly)).toEqual({ code: 'PERMISSION_DENIED' })
      expect(await listed(full, deal, true)).toEqual([])
    })

    it('заметка в корзине, чужой записи или несуществующая — 404 NOTE_NOT_FOUND', async () => {
      const dealId = await createDeal()
      const deal = `/v1/deals/${dealId}`
      const other = `/v1/deals/${await createDeal()}`
      const [trashed, pinnedTrashed] = await insertNotes(dealId, 2, false)
      await h.owner
        .updateTable('note')
        .set({ deleted_at: new Date(), deleted_by: manager.id })
        .where('id', 'in', [trashed ?? '', pinnedTrashed ?? ''])
        .execute()
      await h.owner
        .updateTable('note')
        .set({ pinned_at: new Date() })
        .where('id', '=', pinnedTrashed ?? '')
        .execute()
      const elsewhere = await addNote(full, other)
      // Заметка контакта и организации по пути сделки: запись заметки сверяется по виду и id.
      const contactNote = await addNote(full, `/v1/contacts/${await createContact()}`)
      const organizationNote = await addNote(
        full,
        `/v1/organizations/${await createOrganization()}`,
      )
      for (const res of [
        await pin(full, deal, contactNote.id),
        await pin(full, deal, organizationNote.id),
        await pin(full, deal, trashed ?? ''),
        await unpin(full, deal, pinnedTrashed ?? ''),
        await pin(full, deal, elsewhere.id),
        await pin(full, deal, '00000000-0000-4000-8000-000000000001'),
        await pin(full, deal, 'not-a-uuid'),
      ]) {
        expect(res.status).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'NOTE_NOT_FOUND' })
      }
      // Закреплённая заметка в корзине в отборе не видна и осталась закреплённой.
      expect(await listed(full, deal, true)).toEqual([])
      expect(
        await h.owner
          .selectFrom('note')
          .select('pinned_at')
          .where('id', '=', pinnedTrashed ?? '')
          .executeTakeFirstOrThrow(),
      ).toEqual({ pinned_at: expect.any(Date) })
    })
  })

  it('закрепление и открепление не сдвигают «Час оновлення» сделки', async () => {
    const dealId = await createDeal()
    const deal = `/v1/deals/${dealId}`
    const note = await addNote(full, deal)
    // Новая заметка сдвигает время (триггер deal_touch, тикет crm-filters/21) — возвращаем OLD.
    expect(await storedDealUpdatedAt(dealId)).not.toBe(OLD)
    await makeOld(dealId)
    await json<NoteView>(await pin(full, deal, note.id))
    expect(await storedDealUpdatedAt(dealId)).toBe(OLD)
    await json<NoteView>(await unpin(session, deal, note.id))
    expect(await storedDealUpdatedAt(dealId)).toBe(OLD)
    // Новая заметка с `pinned: true` — новая заметка: время сдвигает, как и любая.
    await addNote(full, deal, { text: 'Закріплена одразу', pinned: true })
    expect(await storedDealUpdatedAt(dealId)).not.toBe(OLD)
  })

  describe('предел — 100 закреплённых на запись', () => {
    it('101-я — 422 PIN_LIMIT_REACHED, и закреплением, и созданием; уже закреплённая — 200', async () => {
      const dealId = await createDeal()
      const deal = `/v1/deals/${dealId}`
      const pinnedIds = await insertNotes(dealId, 100, true)
      const [extra] = await insertNotes(dealId, 1, false)

      const refused = await pin(full, deal, extra ?? '')
      expect(refused.status).toBe(422)
      expect(await problemOf(refused)).toEqual({ code: 'PIN_LIMIT_REACHED' })
      const created = await full.api('POST', `${deal}/notes`, {
        body: { text: 'Сто перша', pinned: true },
      })
      expect(created.status).toBe(422)
      expect(await problemOf(created)).toEqual({ code: 'PIN_LIMIT_REACHED' })
      expect(
        await h.owner
          .selectFrom('note')
          .select('id')
          .where('deal_id', '=', dealId)
          .where('text', '=', 'Сто перша')
          .execute(),
      ).toEqual([])
      // Повтор закрепления уже закреплённой и незакреплённая новая заметка — без отказа.
      expect((await pin(full, deal, pinnedIds[0] ?? '')).status).toBe(200)
      await addNote(full, deal, { text: 'Не закріплена' })

      // Открепили одну — 101-я закрепляется.
      await json<NoteView>(await unpin(full, deal, pinnedIds[1] ?? ''))
      expect((await json<NoteView>(await pin(full, deal, extra ?? ''))).pinnedAt).not.toBeNull()
      // Предел — у каждой записи свой.
      const otherDeal = `/v1/deals/${await createDeal()}`
      const elsewhere = await addNote(full, otherDeal, { text: 'Інша угода', pinned: true })
      expect(elsewhere.pinnedAt).not.toBeNull()
      expect(await listed(full, otherDeal, true)).toEqual([elsewhere.id])
    })

    it('заметка в корзине в предел не входит', async () => {
      const dealId = await createDeal()
      const deal = `/v1/deals/${dealId}`
      const pinnedIds = await insertNotes(dealId, 100, true)
      await h.owner
        .updateTable('note')
        .set({ deleted_at: new Date(), deleted_by: manager.id })
        .where('id', '=', pinnedIds[0] ?? '')
        .execute()
      const created = await addNote(full, deal, { text: 'Замість видаленої', pinned: true })
      expect(created.pinnedAt).not.toBeNull()
      expect(await listed(full, deal, true)).toContain(created.id)
    })
  })

  it('изоляция: ключ проекта B не закрепляет заметку проекта A и не видит её в ?pinned=true', async () => {
    const dealA = `/v1/deals/${await createDeal()}`
    const note = await addNote(full, dealA, { text: 'Проєкт А', pinned: true })
    const listA = await keyB.api('GET', `${dealA}/notes?pinned=true`)
    expect(listA.status).toBe(404)
    expect((await pin(keyB, dealA, note.id)).status).toBe(404)
    expect((await unpin(keyB, dealA, note.id)).status).toBe(404)
    // Своя сделка проекта B и id заметки проекта A — заметки нет.
    const dealB = `/v1/deals/${await createDeal(projectB)}`
    const viaB = await unpin(keyB, dealB, note.id)
    expect(viaB.status).toBe(404)
    expect(await problemOf(viaB)).toEqual({ code: 'NOTE_NOT_FOUND' })
    expect(await listed(keyB, dealB, true)).toEqual([])
    expect(await listed(full, dealA, true)).toEqual([note.id])
  })

  it.each([
    ['контакт', 'contacts'],
    ['организация', 'organizations'],
  ] as const)('%s: закрепить, отбор, открепить', async (_name, section) => {
    const id = section === 'contacts' ? await createContact() : await createOrganization()
    const path = `/v1/${section}/${id}`
    const created = await addNote(full, path, { text: 'Закріплена одразу', pinned: true })
    const note = await addNote(full, path, { text: 'Звичайна' })
    expect(created.pinnedAt).not.toBeNull()
    expect((await json<NoteView>(await pin(full, path, note.id))).pinnedAt).not.toBeNull()
    expect(await listed(full, path, true)).toEqual([note.id, created.id])
    expect((await json<NoteView>(await unpin(adminSession, path, created.id))).pinnedAt).toBeNull()
    expect(await listed(full, path, true)).toEqual([note.id])
    expect(await listed(full, path, false)).toEqual([created.id])
  })

  it('журнал: закрепление ключом — note.pinned с автором-ключом, открепление сессией — note.unpinned с пользователем; повтор не пишется', async () => {
    const dealId = await createDeal()
    const deal = `/v1/deals/${dealId}`
    const note = await addNote(session, deal)
    await json<NoteView>(await pin(full, deal, note.id))
    await json<NoteView>(await pin(full, deal, note.id))
    await json<NoteView>(await unpin(session, deal, note.id))
    await json<NoteView>(await unpin(session, deal, note.id))
    const details = { recordType: 'deal', recordId: dealId }
    expect(await auditOf(note.id)).toEqual([
      {
        action: 'note.pinned',
        actor_id: null,
        actor_api_key_id: full.id,
        entity_type: 'note',
        details,
      },
      {
        action: 'note.unpinned',
        actor_id: manager.id,
        actor_api_key_id: null,
        entity_type: 'note',
        details,
      },
    ])
    // Создание с `pinned: true` тоже пишет note.pinned: кто закрепил, хранит только журнал.
    const created = await addNote(full, deal, { text: 'Одразу', pinned: true })
    expect(await auditOf(created.id)).toEqual([
      {
        action: 'note.pinned',
        actor_id: null,
        actor_api_key_id: full.id,
        entity_type: 'note',
        details,
      },
    ])
  })

  it('неверные `pinned` в отборе и в теле — 400 INVALID_NOTE', async () => {
    const deal = `/v1/deals/${await createDeal()}`
    const list = await full.api('GET', `${deal}/notes?pinned=yes`)
    expect(list.status).toBe(400)
    expect(await problemOf(list)).toEqual(pathError('INVALID_NOTE', 'pinned'))
    const create = await full.api('POST', `${deal}/notes`, { body: { text: 'x', pinned: 'yes' } })
    expect(create.status).toBe(400)
    expect(await problemOf(create)).toEqual(pathError('INVALID_NOTE', 'pinned'))
    const sessionList = await session.api('GET', `${deal}/notes?pinned=1`)
    expect(sessionList.status).toBe(400)
  })

  it('GET /v1/openapi.json описывает pin, pinned и pinnedAt', async () => {
    type Operation = {
      parameters?: { name: string; in: string }[]
      requestBody?: {
        content: Record<string, { schema?: { properties?: Record<string, unknown> } }>
      }
      responses: Record<string, unknown>
    }
    const doc = await json<{
      paths: Record<string, Record<string, Operation>>
      components: { schemas: Record<string, { properties?: Record<string, unknown> }> }
    }>(await h.request('GET', '/v1/openapi.json'))
    expect(Object.keys(doc.components.schemas.Note?.properties ?? {})).toContain('pinnedAt')
    for (const section of ['deals', 'contacts', 'organizations']) {
      const pinPath = doc.paths[`/${section}/{id}/notes/{noteId}/pin`]
      expect([section, Object.keys(pinPath ?? {}).sort()]).toEqual([section, ['delete', 'put']])
      const notes = doc.paths[`/${section}/{id}/notes`]
      expect(notes?.get?.parameters?.map((p) => p.name)).toContain('pinned')
      expect(
        Object.keys(
          notes?.post?.requestBody?.content['application/json']?.schema?.properties ?? {},
        ),
      ).toEqual(['text', 'pinned'])
    }
  })
})
