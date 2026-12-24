import { randomInt, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { withProject } from '@alpi/db'
import { eventBodyProblem } from '@alpi/shared'
import { type RawBuilder, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { ContactView } from '../contacts/contacts.ts'
import { findContactMatch } from '../contacts/match.ts'
import { phoneRow } from '../contacts/phones.ts'
import { SNIFF_BYTES } from '../files/sniff.ts'
import type { SearchResponse } from '../search/search.ts'
import { localDiskStorage } from '../storage/storage.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
  type Target,
} from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import { CONTACT_PURGER } from '../trash/purgers.ts'
import type { ContactMergeView, MergePreview, MergeResult, UndoResult } from './contacts.ts'

// Слияние контактов с откатом (тикет crm-intake/01; ADR 0005) на настоящем PostgreSQL: API
// ходит ролью приложения, проверки — служебным подключением. Имена, телефоны и email —
// вымышленные.

const fakePhone = () => `+38067${randomInt(1_000_000, 9_999_999)}`
let emailCounter = 0
const fakeEmail = () => `merge-${++emailCounter}-${randomInt(1e9)}@example.test`
/** Имя, которое найдётся поиском только у одного контакта. */
const uniqueName = (prefix: string) => `${prefix}${randomInt(1e9).toString(36)}`

describe('слияние контактов с откатом', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  let manager1: SignedInUser
  let manager2: SignedInUser
  /** Контакты — только смотреть. */
  let viewer: SignedInUser
  /** Контакты: читать все, изменять свои. */
  let readAllWriteOwn: SignedInUser
  /** Контакты — все; сделки — только свои: часть сделок вне его охвата. */
  let dealsOwn: SignedInUser
  /** Контакты — все; сделки — только смотреть. */
  let dealsViewOnly: SignedInUser
  let pipelineCounter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_merge')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Злиття А')).id
    projectB = (await h.createProject(admin, 'Злиття Б')).id
    manager1 = await h.signIn()
    manager2 = await h.signIn()
    viewer = await h.signIn()
    readAllWriteOwn = await h.signIn()
    dealsOwn = await h.signIn()
    dealsViewOnly = await h.signIn()
    await h.addMember(projectA, manager1.id, 'manager')
    await h.addMember(projectA, manager2.id, 'manager')
    const member = async (user: SignedInUser, permissions: unknown) => {
      const role = await createRole(h, projectA, permissions as never)
      await h.owner
        .insertInto('project_member')
        .values({ project_id: projectA, user_id: user.id, role_id: role })
        .execute()
    }
    await member(viewer, { actions: { contacts: ['view'] }, scopes: {} })
    await member(readAllWriteOwn, {
      actions: { contacts: ['view', 'create', 'edit'], deals: ['view'] },
      scopes: { contacts: { read: 'all', write: 'own' } },
    })
    await member(dealsOwn, {
      actions: { contacts: ['view', 'create', 'edit'], deals: ['view', 'create', 'edit'] },
      scopes: { contacts: { read: 'all', write: 'all' }, deals: { read: 'own', write: 'own' } },
    })
    await member(dealsViewOnly, {
      actions: { contacts: ['view', 'create', 'edit'], deals: ['view'] },
      scopes: { contacts: { read: 'all', write: 'all' }, deals: { read: 'all', write: 'all' } },
    })
  })

  afterAll(async () => {
    await h?.stop()
  })

  const call = (
    user: SignedInUser,
    method: Method,
    path: string,
    body?: unknown,
    project = projectA,
  ) => user.api(method, path, { project, ...(body === undefined ? {} : { body }) })

  async function ok<T>(res: Response, status = 200): Promise<T> {
    const body = await res.json()
    expect(res.status, JSON.stringify(body)).toBe(status)
    return body as T
  }

  async function createContact(
    body: Record<string, unknown>,
    user = admin,
    project = projectA,
  ): Promise<ContactView> {
    return ok<ContactView>(
      await call(
        user,
        'POST',
        '/v1/contacts',
        { firstName: uniqueName('Клієнт'), ...body },
        project,
      ),
      201,
    )
  }

  async function pipeline(project = projectA): Promise<{ id: string; stageId: string }> {
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: project,
        code: `m${++pipelineCounter}`,
        name: `Воронка злиття ${pipelineCounter}`,
        is_upsell: false,
        position: 100 + pipelineCounter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id, stageId: stage.id }
  }

  async function createDeal(contactId: string, ownerId: string | null = null) {
    const { id: pipelineId, stageId } = await pipeline()
    const deal = await ok<{ id: string }>(
      await call(admin, 'POST', '/v1/deals', { title: 'Угода', pipelineId, stageId, contactId }),
      201,
    )
    await h.owner.updateTable('deal').set({ owner_id: ownerId }).where('id', '=', deal.id).execute()
    return { id: deal.id, pipelineId, stageId }
  }

  async function addParticipant(dealId: string, contactId: string, role: string | null = null) {
    await h.owner
      .insertInto('deal_participant')
      .values({ project_id: projectA, deal_id: dealId, contact_id: contactId, role })
      .execute()
  }

  async function addNote(contactId: string, text = 'Нотатка') {
    const { id } = await h.owner
      .insertInto('note')
      .values({ project_id: projectA, contact_id: contactId, text, author_id: admin.id })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function addFile(contactId: string) {
    const id = randomUUID()
    await h.owner
      .insertInto('file')
      .values({
        id,
        project_id: projectA,
        contact_id: contactId,
        name: 'договір.pdf',
        content_type: 'application/pdf',
        size: 10,
        storage_key: `${projectA}/${id}`,
        author_id: admin.id,
      })
      .execute()
    return id
  }

  const merge = (user: SignedInUser, survivorId: string, mergedId: string, project = projectA) =>
    call(user, 'POST', `/v1/contacts/${survivorId}/merge`, { merge_contact_id: mergedId }, project)

  const undo = (user: SignedInUser, mergeId: string) =>
    call(user, 'POST', `/v1/merges/${mergeId}/undo`)

  async function merged(survivorId: string, mergedId: string, user = admin) {
    return ok<MergeResult>(await merge(user, survivorId, mergedId))
  }

  const contactRow = (id: string) =>
    h.owner.selectFrom('contact').selectAll().where('id', '=', id).executeTakeFirst()

  const noteOwner = async (id: string) =>
    (await h.owner.selectFrom('note').select('contact_id').where('id', '=', id).executeTakeFirst())
      ?.contact_id
  const fileOwner = async (id: string) =>
    (await h.owner.selectFrom('file').select('contact_id').where('id', '=', id).executeTakeFirst())
      ?.contact_id

  const events = (type: string, contactId: string) =>
    h.owner
      .selectFrom('webhook_event')
      .select(['body'])
      .where('type', '=', type)
      .where('entity_id', '=', contactId)
      .execute()

  describe('изоляция проектов', () => {
    it('merge_record и merge_moved_item проекта A не видны в контексте B без фильтра', async () => {
      const survivor = await createContact({ phones: [fakePhone()] })
      const second = await createContact({ phones: [fakePhone()] })
      await addNote(second.id)
      const result = await merged(survivor.id, second.id)
      const inB = await withProject(h.appDb, projectB, async (trx) => ({
        records: await sql`select * from merge_record`.execute(trx),
        items: await sql`select * from merge_moved_item`.execute(trx),
      }))
      expect(inB.records.rows).toEqual([])
      expect(inB.items.rows).toEqual([])
      const inA = await withProject(h.appDb, projectA, (trx) =>
        sql<{ id: string }>`select id from merge_record`.execute(trx),
      )
      expect(inA.rows.map((row) => row.id)).toContain(result.merge.id)
    })

    it('контакт проекта A не слить с контактом проекта B — 404', async () => {
      const inA = await createContact({})
      const inB = await createContact({}, admin, projectB)
      const res = await merge(admin, inA.id, inB.id)
      expect(res.status).toBe(404)
      expect((await problemOf(res)).code).toBe('CONTACT_NOT_FOUND')
      const fromB = await merge(admin, inB.id, inA.id, projectB)
      expect(fromB.status).toBe(404)
      expect((await contactRow(inB.id))?.merged_into_id).toBeNull()
    })
  })

  it('сделки без контакта слияние контактов и его откат не трогают (тикет crm-deals/20)', async () => {
    const [survivor, second] = [await createContact({}), await createContact({})]
    const none = await ok<{ id: string }>(
      await call(admin, 'POST', '/v1/deals', {
        title: 'Без контакту',
        pipelineId: (await pipeline()).id,
      }),
      201,
    )
    const stored = () =>
      h.owner.selectFrom('deal').selectAll().where('id', '=', none.id).executeTakeFirstOrThrow()
    const before = await stored()
    const { merge: record } = await merged(survivor.id, second.id)
    expect(await stored()).toEqual(before)
    await ok(await undo(admin, record.id))
    expect(await stored()).toEqual(before)
  })

  describe('права', () => {
    it('без «контакты: изменять» — 403; на откат — тоже', async () => {
      const a = await createContact({})
      const b = await createContact({})
      const res = await merge(viewer, a.id, b.id)
      expect(res.status).toBe(403)
      expect((await problemOf(res)).code).toBe('PERMISSION_DENIED')
      const { merge: record } = await merged(a.id, b.id)
      expect((await undo(viewer, record.id)).status).toBe(403)
      expect((await contactRow(b.id))?.merged_into_id).toBe(a.id)
    })

    it('охват изменения «свои», один контакт чужой — 403; откат — те же проверки', async () => {
      const own = await createContact({}, readAllWriteOwn)
      const foreign = await createContact({}, manager2)
      const res = await merge(readAllWriteOwn, own.id, foreign.id)
      expect(res.status).toBe(403)
      expect((await problemOf(res)).code).toBe('PERMISSION_DENIED')
      const reversed = await merge(readAllWriteOwn, foreign.id, own.id)
      expect(reversed.status).toBe(403)

      const { merge: record } = await merged(own.id, foreign.id)
      const refused = await undo(readAllWriteOwn, record.id)
      expect(refused.status).toBe(403)
      expect((await contactRow(foreign.id))?.merged_into_id).toBe(own.id)
    })

    it('свои контакты менеджер сливает и откатывает сам', async () => {
      const a = await createContact({}, manager1)
      const b = await createContact({}, manager1)
      const { merge: record } = await merged(a.id, b.id, manager1)
      await ok<UndoResult>(await undo(manager1, record.id))
      expect((await contactRow(b.id))?.merged_into_id).toBeNull()
    })
  })

  describe('слияние', () => {
    it('заполненные поля не меняются, пустые заполняются; ключи без повторов; всё перешло', async () => {
      const shared = fakePhone()
      const own = fakePhone()
      const fresh = fakePhone()
      const [e1, e2] = [fakeEmail(), fakeEmail()]
      const group = await ok<{ id: string }>(
        await call(admin, 'POST', '/v1/field-groups', { entity: 'contact', nameUk: 'Злиття' }),
        201,
      )
      const code = `dzh${randomInt(1e6)}`
      await ok(
        await call(admin, 'POST', '/v1/fields', {
          groupId: group.id,
          nameUk: 'Джерело',
          code,
          type: 'text',
        }),
        201,
      )
      const survivor = await createContact({
        lastName: 'Залишена',
        phones: [shared, own],
        emails: [e1],
      })
      const second = await createContact({
        lastName: 'Друга',
        language: 'ru',
        phones: [fresh],
        emails: [e2],
        custom: { [code]: 'Сайт' },
      })
      // Один номер у двух контактов: так бывает у дублей из приёма — API такого не создаёт.
      await h.owner
        .insertInto('contact_phone')
        .values({
          project_id: projectA,
          contact_id: second.id,
          ...phoneRow(shared),
          is_primary: false,
        })
        .execute()
      const primaryDeal = await createDeal(second.id, manager2.id)
      const otherContact = await createContact({})
      const foreignDeal = await createDeal(otherContact.id, manager2.id)
      await addParticipant(foreignDeal.id, second.id, 'Батько')
      const note = await addNote(second.id)
      const file = await addFile(second.id)

      const preview = await ok<MergePreview>(
        await call(dealsOwn, 'POST', `/v1/contacts/${survivor.id}/merge/preview`, {
          merge_contact_id: second.id,
        }),
      )
      expect(preview).toMatchObject({
        fields: [
          { field: 'language', value: 'ru' },
          { field: `custom.${code}`, value: 'Сайт' },
        ],
        phones: [fresh],
        emails: [e2],
        // Чужие сделки перейдут, но числа их не видно — только признак (тикет crm-deals/30).
        deals: 0,
        participations: 0,
        notes: 1,
        files: 1,
        dealsHidden: true,
      })
      // Предпросмотр ничего не пишет.
      expect((await contactRow(second.id))?.merged_into_id).toBeNull()
      expect(await noteOwner(note)).toBe(second.id)

      const result = await ok<MergeResult>(await merge(dealsOwn, survivor.id, second.id))
      expect(result.contact).toMatchObject({
        id: survivor.id,
        lastName: 'Залишена',
        language: 'ru',
        phones: [shared, ...[own, fresh].sort()],
        emails: [e1, e2],
        custom: { [code]: 'Сайт' },
      })
      expect(result.merge).toMatchObject({
        entityType: 'contact',
        survivorId: survivor.id,
        mergedId: second.id,
        undoneAt: null,
      })
      const deal = await h.owner
        .selectFrom('deal')
        .select('primary_contact_id')
        .where('id', '=', primaryDeal.id)
        .executeTakeFirstOrThrow()
      expect(deal.primary_contact_id).toBe(survivor.id)
      const participants = await h.owner
        .selectFrom('deal_participant')
        .select(['contact_id', 'role'])
        .where('deal_id', '=', foreignDeal.id)
        .execute()
      expect(participants).toEqual([{ contact_id: survivor.id, role: 'Батько' }])
      expect(await noteOwner(note)).toBe(survivor.id)
      expect(await fileOwner(file)).toBe(survivor.id)
      const hidden = await contactRow(second.id)
      expect(hidden?.merged_into_id).toBe(survivor.id)
      // Совпавший телефон остался у скрытого, его значения полей — тоже.
      const hiddenPhones = await h.owner
        .selectFrom('contact_phone')
        .select('phone')
        .where('contact_id', '=', second.id)
        .execute()
      expect(hiddenPhones.map((p) => p.phone)).toEqual([shared])
      expect(hidden?.last_name).toBe('Друга')
    })

    it('заметка в корзине: предпросмотр её не считает, но переходит и она (тикет crm-deals/30)', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const live = await addNote(second.id)
      const trashed = await addNote(second.id, 'Видалена')
      const path = `/v1/contacts/${second.id}/notes/${trashed}`
      expect((await call(admin, 'DELETE', path)).status).toBe(204)
      const preview = await ok<MergePreview>(
        await call(admin, 'POST', `/v1/contacts/${survivor.id}/merge/preview`, {
          merge_contact_id: second.id,
        }),
      )
      expect(preview.notes).toBe(1)
      await merged(survivor.id, second.id)
      expect([await noteOwner(live), await noteOwner(trashed)]).toEqual([survivor.id, survivor.id])
    })

    it('контакт с собой, слитый и в корзине — отказы', async () => {
      const a = await createContact({})
      const self = await merge(admin, a.id, a.id)
      expect(self.status).toBe(422)
      expect((await problemOf(self)).code).toBe('MERGE_SAME_CONTACT')
      const bad = await call(admin, 'POST', `/v1/contacts/${a.id}/merge`, { merge_contact_id: 'x' })
      expect(bad.status).toBe(400)
      const b = await createContact({})
      await merged(a.id, b.id)
      const again = await merge(admin, a.id, b.id)
      expect(again.status).toBe(404)
      expect((await problemOf(again)).code).toBe('CONTACT_MERGED')
      const trashed = await createContact({})
      expect((await call(admin, 'DELETE', `/v1/contacts/${trashed.id}`)).status).toBe(204)
      expect((await merge(admin, a.id, trashed.id)).status).toBe(404)
    })

    it('два одновременных слияния одного контакта: проходит одно, второе — 404 CONTACT_MERGED', async () => {
      // Строку слитого контакта держит транзакция теста, пока оба запроса не встанут в
      // ожидание блокировки: так оба начинают раньше, чем любой закончит. С блокировкой
      // контактов (lockContacts, FOR UPDATE) второй после ожидания видит уже слитый контакт;
      // без неё оба прочитали бы его неслитым и слили бы дважды.
      const left = await createContact({})
      const right = await createContact({})
      const contested = await createContact({ phones: [fakePhone()] })
      const lockWaiters = async () => {
        const { rows } = await sql<{ count: string }>`
          select count(*) from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
        `.execute(h.owner)
        return Number(rows[0]?.count)
      }

      let pending: Promise<Response[]> | undefined
      // Транзакция теста завершается раньше запросов: только тогда они получат блокировку.
      await h.owner.transaction().execute(async (trx) => {
        await trx
          .selectFrom('contact')
          .select('id')
          .where('id', '=', contested.id)
          .forUpdate()
          .execute()
        pending = Promise.all([
          merge(admin, left.id, contested.id),
          merge(admin, right.id, contested.id),
        ])
        const deadline = Date.now() + 10_000
        while ((await lockWaiters()) < 2) {
          if (Date.now() > deadline) throw new Error('слияния не встали в ожидание блокировки')
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      })
      const responses = await (pending ?? Promise.reject(new Error('запросы не начаты')))

      const statuses = responses.map((res) => res.status).sort()
      expect(statuses).toEqual([200, 404])
      const refused = responses.find((res) => res.status === 404)
      expect(refused && (await problemOf(refused)).code).toBe('CONTACT_MERGED')
      const records = await h.owner
        .selectFrom('merge_record')
        .select('survivor_id')
        .where('merged_id', '=', contested.id)
        .execute()
      expect(records).toHaveLength(1)
      expect((await contactRow(contested.id))?.merged_into_id).toBe(records[0]?.survivor_id)
    })
  })

  describe('скрытый контакт', () => {
    it('не находится списком, поиском, findContactMatch и в корзине; GET — 404 CONTACT_MERGED', async () => {
      const name = uniqueName('Прихований')
      const email = fakeEmail()
      const survivor = await createContact({ firstName: uniqueName('Лишився') })
      const second = await createContact({ firstName: name, emails: [email] })
      await merged(survivor.id, second.id)

      const list = await ok<ContactView[]>(
        await call(admin, 'GET', `/v1/contacts?q=${encodeURIComponent(name)}`),
      )
      expect(list).toEqual([])
      const search = await ok<SearchResponse>(
        await call(admin, 'GET', `/v1/search?q=${encodeURIComponent(name)}`),
      )
      expect(search.contacts.items).toEqual([])
      const match = await withProject(h.appDb, projectA, (trx) =>
        findContactMatch(trx, { phones: [], emails: [email] }, { excludeId: survivor.id }),
      )
      expect(match).toBeNull()
      const byEmail = await ok<{ data: ContactView[] }>(
        await call(admin, 'GET', `/v1/contacts?email=${encodeURIComponent(email)}`),
      )
      expect(byEmail.data.map((c) => c.id)).toEqual([survivor.id])

      expect((await call(admin, 'DELETE', `/v1/contacts/${survivor.id}`)).status).toBe(204)
      const trash = await ok<unknown>(await call(admin, 'GET', '/v1/trash?type=contact'))
      expect(JSON.stringify(trash)).toContain(survivor.id)
      expect(JSON.stringify(trash)).not.toContain(second.id)
      await call(admin, 'POST', `/v1/contacts/${survivor.id}/restore`)

      const res = await call(admin, 'GET', `/v1/contacts/${second.id}`)
      expect(res.status).toBe(404)
      const problem = await problemOf(res)
      expect(problem).toMatchObject({
        code: 'CONTACT_MERGED',
        details: { merged_into_id: survivor.id, merge_id: expect.any(String) },
      })
      const patch = await call(admin, 'PATCH', `/v1/contacts/${second.id}`, { lastName: 'Ні' })
      expect(patch.status).toBe(404)
      expect((await problemOf(patch)).code).toBe('CONTACT_MERGED')
      // Маршрут принимает id в любом регистре — ответ тот же.
      const upper = await call(admin, 'GET', `/v1/contacts/${second.id.toUpperCase()}`)
      expect(upper.status).toBe(404)
      expect((await problemOf(upper)).code).toBe('CONTACT_MERGED')

      const keyRole = await createRole(h, projectA, {
        actions: { contacts: ['view'] },
        scopes: { contacts: { read: 'all', write: 'all' } },
      } as never)
      const key = await createApiKey(h, admin, projectA, keyRole)
      const byKey = await key.api('GET', `/v1/contacts/${second.id}`)
      expect(byKey.status).toBe(404)
      expect((await problemOf(byKey)).details).toMatchObject({ merged_into_id: survivor.id })
      // Слияние — только по сессии.
      expect(
        (
          await key.api('POST', `/v1/contacts/${survivor.id}/merge`, {
            body: { merge_contact_id: second.id },
          })
        ).status,
      ).toBe(403)
    })

    it('в цепочке слияний — id последнего оставшегося', async () => {
      const first = await createContact({})
      const middle = await createContact({})
      const last = await createContact({})
      await merged(middle.id, first.id)
      await merged(last.id, middle.id)
      const res = await call(admin, 'GET', `/v1/contacts/${first.id}`)
      expect(res.status).toBe(404)
      expect((await problemOf(res)).details).toMatchObject({ merged_into_id: last.id })
    })

    it('окончательное удаление оставшегося удаляет и слитые в него', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const third = await createContact({})
      await merged(second.id, third.id)
      const { merge: record } = await merged(survivor.id, second.id)
      expect((await call(admin, 'DELETE', `/v1/contacts/${survivor.id}`)).status).toBe(204)
      const refused = await undo(admin, record.id)
      expect(refused.status).toBe(409)
      expect((await problemOf(refused)).code).toBe('MERGE_UNDO_SURVIVOR_TRASHED')
      expect((await call(admin, 'DELETE', `/v1/contacts/${survivor.id}/permanent`)).status).toBe(
        204,
      )
      for (const id of [survivor.id, second.id, third.id])
        expect(await contactRow(id)).toBeUndefined()
      const records = await h.owner
        .selectFrom('merge_record')
        .select('id')
        .where('survivor_id', 'in', [survivor.id, second.id])
        .execute()
      expect(records).toEqual([])
      const history = await h.owner
        .selectFrom('change_log')
        .select('id')
        .where('entity_id', 'in', [second.id, third.id])
        .execute()
      expect(history).toEqual([])
    })
  })

  describe('откат', () => {
    it('номера любого вида: слияние сравнивает их по ключу и переносит текст, ключ и подпись; откат возвращает их и не отказывает, хотя номер есть и у других', async () => {
      const both = fakePhone()
      const spaced = `0${both.slice(4, 6)} ${both.slice(6, 9)} ${both.slice(9)}`
      const survivor = await createContact({ phones: [both] })
      const second = await createContact({
        phones: [spaced, '612 345 678', '+34 612 345 678', '2-15', '067 000 11 22 доб. 3'],
      })
      await h.owner
        .updateTable('contact_phone')
        .set({ label: 'робочий' })
        .where('contact_id', '=', second.id)
        .where('phone', 'in', ['612 345 678', '2-15'])
        .execute()
      const stored = (id: string) =>
        h.owner
          .selectFrom('contact_phone')
          .select(['phone', 'phone_key', 'label', 'is_primary'])
          .where('contact_id', '=', id)
          .orderBy('phone')
          .execute()
      const before = { survivor: await stored(survivor.id), second: await stored(second.id) }

      const { merge: record } = await merged(survivor.id, second.id)
      // Тот же номер в другой записи остаётся у скрытого, остальные перешли.
      expect(await stored(second.id)).toEqual(before.second.filter((row) => row.phone === spaced))
      expect(await stored(survivor.id)).toEqual(
        [
          ...before.survivor,
          ...before.second
            .filter((row) => row.phone !== spaced)
            .map((row) => ({ ...row, is_primary: false })),
        ].sort((a, b) => (a.phone < b.phone ? -1 : 1)),
      )

      // Номер за это время появился у другого клиента, а у оставшегося один номер записали иначе.
      await createContact({ phones: ['612345678', '2-15'] })
      const kept = (await stored(survivor.id)).map((row) => row.phone)
      await ok(
        await call(admin, 'PATCH', `/v1/contacts/${survivor.id}`, {
          phones: [both, ...kept.filter((p) => p !== both && p !== '612 345 678'), '612-345-678'],
        }),
      )
      const result = await ok<UndoResult>(await undo(admin, record.id))
      expect(result.skipped).toEqual([])
      expect(await stored(survivor.id)).toEqual(before.survivor)
      expect(await stored(second.id)).toEqual(before.second)
    })

    it('слияние, записанное до подписей номеров (crm-deals/18), откатывается: номер возвращается', async () => {
      const survivor = await createContact({ phones: [fakePhone()] })
      const own = fakePhone()
      const second = await createContact({ phones: [own] })
      const { merge: record } = await merged(survivor.id, second.id)
      await sql`
        update merge_moved_item set value = value - 'label'
        where merge_id = ${record.id} and kind = 'phone'
      `.execute(h.owner)
      const result = await ok<UndoResult>(await undo(admin, record.id))
      expect(result.skipped).toEqual([])
      expect(result.mergedContact).toMatchObject({
        phones: [own],
        phoneDetails: [{ phone: own, label: null }],
      })
    })

    it('возвращает ровно перешедшее; появившееся после слияния остаётся; изменённое поле — в итоге', async () => {
      const own = fakePhone()
      const movedPhone = fakePhone()
      const later = fakePhone()
      const survivor = await createContact({ phones: [own] })
      const second = await createContact({ language: 'ru', phones: [movedPhone] })
      const deal = await createDeal(second.id)
      const otherDeal = await createDeal((await createContact({})).id)
      await addParticipant(otherDeal.id, second.id, 'Мати')
      const note = await addNote(second.id)
      const file = await addFile(second.id)
      const { merge: record } = await merged(survivor.id, second.id)

      const laterNote = await addNote(survivor.id, 'Після злиття')
      await ok(
        await call(admin, 'PATCH', `/v1/contacts/${survivor.id}`, {
          language: 'uk',
          phones: [own, movedPhone, later],
        }),
      )

      const list = await ok<ContactMergeView[]>(
        await call(admin, 'GET', `/v1/contacts/${survivor.id}/merges`),
      )
      expect(list.map((m) => [m.id, m.mergedContact.id])).toEqual([[record.id, second.id]])

      const result = await ok<UndoResult>(await undo(admin, record.id))
      expect(result.skipped).toEqual([
        { kind: 'field', itemId: null, field: 'language', value: 'ru', reason: 'changed' },
      ])
      expect(result.contact).toMatchObject({ language: 'uk', phones: [own, later] })
      expect(result.mergedContact).toMatchObject({ id: second.id, phones: [movedPhone] })
      expect(await noteOwner(note)).toBe(second.id)
      expect(await fileOwner(file)).toBe(second.id)
      expect(await noteOwner(laterNote)).toBe(survivor.id)
      const back = await h.owner
        .selectFrom('deal')
        .select('primary_contact_id')
        .where('id', '=', deal.id)
        .executeTakeFirstOrThrow()
      expect(back.primary_contact_id).toBe(second.id)
      const participants = await h.owner
        .selectFrom('deal_participant')
        .select('contact_id')
        .where('deal_id', '=', otherDeal.id)
        .execute()
      expect(participants).toEqual([{ contact_id: second.id }])
      const got = await ok<ContactView>(await call(admin, 'GET', `/v1/contacts/${second.id}`))
      expect(got.language).toBe('ru')
      expect(
        await ok<ContactMergeView[]>(
          await call(admin, 'GET', `/v1/contacts/${survivor.id}/merges`),
        ),
      ).toEqual([])
      const twice = await undo(admin, record.id)
      expect(twice.status).toBe(409)
      expect((await problemOf(twice)).code).toBe('MERGE_ALREADY_UNDONE')
    })

    it('сделка, ушедшая в корзину после слияния, возвращается в корзине', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const deal = await createDeal(second.id)
      const { merge: record } = await merged(survivor.id, second.id)
      expect((await call(admin, 'DELETE', `/v1/deals/${deal.id}`)).status).toBe(204)
      await ok(await undo(admin, record.id))
      const row = await h.owner
        .selectFrom('deal')
        .select(['primary_contact_id', 'deleted_at'])
        .where('id', '=', deal.id)
        .executeTakeFirstOrThrow()
      expect(row.primary_contact_id).toBe(second.id)
      expect(row.deleted_at).not.toBeNull()
    })

    it('удалённое окончательно после слияния не возвращается и есть в итоге как gone', async () => {
      const survivor = await createContact({})
      const movedPhone = fakePhone()
      const second = await createContact({ phones: [movedPhone] })
      const deal = await createDeal(second.id)
      const note = await addNote(second.id)
      const { merge: record } = await merged(survivor.id, second.id)

      // Телефон убран из карточки оставшегося; сделка и заметка удалены мимо корзины.
      await ok(await call(admin, 'PATCH', `/v1/contacts/${survivor.id}`, { phones: [] }))
      await h.owner.deleteFrom('deal').where('id', '=', deal.id).execute()
      await h.owner.deleteFrom('note').where('id', '=', note).execute()

      const result = await ok<UndoResult>(await undo(admin, record.id))
      const gone = result.skipped
        .filter((skip) => skip.reason === 'gone')
        .map((skip) => [skip.kind, skip.itemId])
        .sort()
      expect(gone).toEqual(
        [
          ['deal', deal.id],
          ['note', note],
          ['phone', null],
        ].sort(),
      )
      expect(result.mergedContact).toMatchObject({ id: second.id, phones: [] })
      expect((await contactRow(second.id))?.merged_into_id).toBeNull()
    })
  })

  describe('отказы', () => {
    it('через 31 день — 409 MERGE_UNDO_EXPIRED', async () => {
      const { merge: record } = await merged(
        (await createContact({})).id,
        (await createContact({})).id,
      )
      await h.owner
        .updateTable('merge_record')
        .set({
          merged_at: sql`merged_at - interval '31 days'`,
          undo_until: sql`undo_until - interval '31 days'`,
        })
        .where('id', '=', record.id)
        .execute()
      const res = await undo(admin, record.id)
      expect(res.status).toBe(409)
      expect((await problemOf(res)).code).toBe('MERGE_UNDO_EXPIRED')
    })

    it('после более позднего слияния — 409 MERGE_UNDO_BLOCKED со ссылкой на него', async () => {
      const a = await createContact({})
      const b = await createContact({})
      const c = await createContact({})
      const { merge: first } = await merged(a.id, b.id)
      const { merge: second } = await merged(c.id, a.id)
      const res = await undo(admin, first.id)
      expect(res.status).toBe(409)
      expect(await problemOf(res)).toMatchObject({
        code: 'MERGE_UNDO_BLOCKED',
        details: { mergeId: second.id },
      })
      await ok(await undo(admin, second.id))
      await ok(await undo(admin, first.id))
    })

    it('открытая сделка слитого в воронке возвращаемой откату не мешает (тикет crm-deals/17)', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const returning = await createDeal(second.id)
      const { merge: record } = await merged(survivor.id, second.id)
      // Открытая сделка у скрытого слитого контакта в той же воронке (API такую не создаст —
      // ставим служебным подключением): после отката у него две открытые.
      const other = await ok<{ id: string }>(
        await call(admin, 'POST', '/v1/deals', {
          title: 'Угода',
          pipelineId: returning.pipelineId,
          stageId: returning.stageId,
          contactId: (await createContact({})).id,
        }),
        201,
      )
      await h.owner
        .updateTable('deal')
        .set({ primary_contact_id: second.id })
        .where('id', '=', other.id)
        .execute()

      await ok<UndoResult>(await undo(admin, record.id))
      expect((await contactRow(second.id))?.merged_into_id).toBeNull()
      const back = await h.owner
        .selectFrom('deal')
        .select('id')
        .where('primary_contact_id', '=', second.id)
        .where('status', '=', 'open')
        .orderBy('id')
        .execute()
      expect(back.map((deal) => deal.id)).toEqual([returning.id, other.id].sort())
    })
  })

  describe('события, журнал и история', () => {
    it('одно contact.merged и одно contact.unmerged; журнал проекта и история обоих', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const { merge: record } = await merged(survivor.id, second.id)
      const mergedEvents = await events('contact.merged', survivor.id)
      expect(mergedEvents).toHaveLength(1)
      const body = mergedEvents[0]?.body as { data: Record<string, unknown> }
      expect(eventBodyProblem(body)).toBeNull()
      expect(body.data).toMatchObject({ contact_id: survivor.id, merged_contact_id: second.id })

      const auditRows = await h.owner
        .selectFrom('audit_log')
        .select(['action', 'entity_id', 'details'])
        .where('entity_id', '=', survivor.id)
        .orderBy('occurred_at')
        .execute()
      expect(auditRows).toEqual([
        {
          action: 'contact.merged',
          entity_id: survivor.id,
          details: { mergeId: record.id, mergedContactId: second.id },
        },
      ])
      const history = async (id: string) =>
        (
          await h.owner
            .selectFrom('change_log')
            .select('field')
            .where('entity_id', '=', id)
            .execute()
        ).map((row) => row.field)
      expect(await history(survivor.id)).toContain('mergedContactId')
      expect(await history(second.id)).toContain('mergedIntoId')

      await ok(await undo(admin, record.id))
      const unmerged = await events('contact.unmerged', survivor.id)
      expect(unmerged).toHaveLength(1)
      expect(eventBodyProblem(unmerged[0]?.body)).toBeNull()
      expect(await events('contact.merged', survivor.id)).toHaveLength(1)
      const actions = await h.owner
        .selectFrom('audit_log')
        .select('action')
        .where('entity_id', '=', survivor.id)
        .execute()
      expect(actions.map((a) => a.action).sort()).toEqual(['contact.merged', 'contact.unmerged'])
      expect((await history(second.id)).filter((f) => f === 'mergedIntoId')).toHaveLength(2)
    })

    it('слияние, упавшее посередине, не оставляет ни переноса, ни события', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const note = await addNote(second.id)
      await sql
        .raw(`
          create function merge_test_fail() returns trigger language plpgsql as $$
          begin
            if new.field = 'mergedIntoId' then raise exception 'збій посередині злиття'; end if;
            return new;
          end $$;
          create trigger merge_test_fail before insert on change_log
            for each row execute function merge_test_fail();
        `)
        .execute(h.owner)
      try {
        const res = await merge(admin, survivor.id, second.id)
        expect(res.status).toBe(500)
      } finally {
        await sql
          .raw('drop trigger merge_test_fail on change_log; drop function merge_test_fail();')
          .execute(h.owner)
      }
      expect(await noteOwner(note)).toBe(second.id)
      expect((await contactRow(second.id))?.merged_into_id).toBeNull()
      expect(await events('contact.merged', survivor.id)).toEqual([])
      const records = await h.owner
        .selectFrom('merge_record')
        .select('id')
        .where('merged_id', '=', second.id)
        .execute()
      expect(records).toEqual([])
    })
  })

  describe('отметка «возможный дубль»', () => {
    it('после слияния пары — без отметки, после отката — снова с отметкой и ссылкой', async () => {
      const email = fakeEmail()
      const first = await createContact({ emails: [email] })
      const duplicate = await createContact({ emails: [email] })
      expect(duplicate).toMatchObject({ possibleDuplicate: true, possibleDuplicateOf: first.id })

      const { merge: record, contact } = await merged(duplicate.id, first.id)
      expect(contact).toMatchObject({ possibleDuplicate: false, possibleDuplicateOf: null })

      const result = await ok<UndoResult>(await undo(admin, record.id))
      expect(result.contact).toMatchObject({
        id: duplicate.id,
        possibleDuplicate: true,
        possibleDuplicateOf: first.id,
      })
    })
  })

  // ---- Скрытые сделки (тикет crm-intake/02) --------------------------------------------------

  describe('скрытые сделки', () => {
    it('скрытые сделки второго контакта в тех же воронках не мешают ни слиянию, ни откату', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const other = await createContact({})
      const first = await pipeline()
      const next = await pipeline()
      const deal = async (contactId: string, { id: pipelineId, stageId } = first) =>
        ok<{ id: string }>(
          await call(admin, 'POST', '/v1/deals', {
            title: 'Угода',
            pipelineId,
            stageId,
            contactId,
          }),
          201,
        )
      const hide = async (keeperId: string, hiddenId: string) =>
        ok(await call(admin, 'POST', `/v1/deals/${keeperId}/merge`, { merge_deal_id: hiddenId }))
      // Воронка 1: у оставшегося открытая сделка, у второго — скрытая открытая (слита в сделку
      // третьего контакта). Воронка 2: у второго скрытая и видимая открытые — вернутся обе.
      await deal(survivor.id)
      const hiddenDeal = await deal(second.id)
      const keeper = await deal(other.id)
      await hide(keeper.id, hiddenDeal.id)
      const hiddenNext = await deal(second.id, next)
      await hide((await deal(other.id, next)).id, hiddenNext.id)
      await deal(second.id, next)
      const { merge: record } = await merged(survivor.id, second.id)
      const moved = await h.owner
        .selectFrom('deal')
        .select(['primary_contact_id', 'merged_into_id'])
        .where('id', '=', hiddenDeal.id)
        .executeTakeFirstOrThrow()
      expect(moved).toEqual({ primary_contact_id: survivor.id, merged_into_id: keeper.id })
      await ok<UndoResult>(await undo(admin, record.id))
      expect(
        (
          await h.owner
            .selectFrom('deal')
            .select('primary_contact_id')
            .where('id', '=', hiddenDeal.id)
            .executeTakeFirstOrThrow()
        ).primary_contact_id,
      ).toBe(second.id)
    })
  })

  // ---- Открытые сделки обоих в одной воронке (тикеты crm-intake/04, crm-deals/17) --------------

  describe('открытые сделки обоих в одной воронке', () => {
    /** Открытая сделка контакта в воронке `where`; `ownerId` — ответственный. */
    async function openDeal(
      contactId: string,
      where: { id: string; stageId: string },
      { ownerId = null as string | null, title = 'Угода', project = projectA } = {},
    ) {
      const deal = await ok<{ id: string }>(
        await call(
          admin,
          'POST',
          '/v1/deals',
          { title, pipelineId: where.id, stageId: where.stageId, contactId },
          project,
        ),
        201,
      )
      await h.owner
        .updateTable('deal')
        .set({ owner_id: ownerId })
        .where('id', '=', deal.id)
        .execute()
      return deal.id
    }

    const dealRow = (id: string) =>
      h.owner
        .selectFrom('deal')
        .select(['id', 'primary_contact_id', 'merged_into_id', 'status'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow()

    /** Участники сделки (без основного контакта): id контактов по порядку. */
    const participants = async (dealId: string) =>
      (
        await h.owner
          .selectFrom('deal_participant')
          .select('contact_id')
          .where('deal_id', '=', dealId)
          .orderBy('contact_id')
          .execute()
      ).map((row) => row.contact_id)

    /** Открытые видимые сделки контакта в воронке. */
    const openIn = async (contactId: string, pipelineId: string) =>
      (
        await h.owner
          .selectFrom('deal')
          .select('id')
          .where('primary_contact_id', '=', contactId)
          .where('pipeline_id', '=', pipelineId)
          .where('status', '=', 'open')
          .where('merged_into_id', 'is', null)
          .orderBy('id')
          .execute()
      ).map((row) => row.id)

    /** Слияние; `pairs` — какие сделки объединить: [остаётся, скрывается]. */
    const mergeWith = (
      user: SignedInUser,
      survivorId: string,
      mergedId: string,
      pairs?: (readonly [string, string])[],
      project = projectA,
    ) =>
      call(
        user,
        'POST',
        `/v1/contacts/${survivorId}/merge`,
        {
          merge_contact_id: mergedId,
          ...(pairs
            ? {
                deal_pairs: pairs.map(([keep, merge]) => ({
                  keep_deal_id: keep,
                  merge_deal_id: merge,
                })),
              }
            : {}),
        },
        project,
      )

    const previewWith = (user: SignedInUser, survivorId: string, mergedId: string) =>
      call(user, 'POST', `/v1/contacts/${survivorId}/merge/preview`, { merge_contact_id: mergedId })

    /** Предпросмотр сделок коротко: воронка и id сделок оставшегося и скрываемого по порядку. */
    const listed = (preview: MergePreview) =>
      preview.mergeableDeals.map(({ pipeline, survivorDeals, mergedDeals }) => [
        pipeline.id,
        survivorDeals.map((deal) => deal.id),
        mergedDeals.map((deal) => deal.id),
      ])

    const records = (mergedId: string) =>
      h.owner
        .selectFrom('merge_record')
        .select(['id', 'entity_type', 'parent_id'])
        .where('merged_id', '=', mergedId)
        .execute()

    it('по умолчанию обе остаются открытыми у оставшегося; откат возвращает каждую своему', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const shared = await pipeline()
      const s = [await openDeal(survivor.id, shared), await openDeal(survivor.id, shared)]
      const m = [await openDeal(second.id, shared), await openDeal(second.id, shared)]

      // Предпросмотр перечисляет сделки каждого контакта, но ничего не выбирает.
      const preview = await ok<MergePreview>(await previewWith(admin, survivor.id, second.id))
      expect(listed(preview)).toEqual([[shared.id, s, m]])

      const { merge: record } = await ok<MergeResult>(
        await mergeWith(admin, survivor.id, second.id),
      )
      expect(await openIn(survivor.id, shared.id)).toEqual([...s, ...m].sort())
      for (const id of [...s, ...m]) {
        expect(await records(id)).toEqual([])
        expect(await events('deal.merged', id)).toEqual([])
      }

      await ok<UndoResult>(await undo(admin, record.id))
      expect(await openIn(survivor.id, shared.id)).toEqual([...s].sort())
      expect(await openIn(second.id, shared.id)).toEqual([...m].sort())
    })

    it('выбранная пара объединяется в том же действии: вторая скрыта; прочие сделки просто переходят', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const shared = await pipeline()
      const own = await pipeline()
      const s = await openDeal(survivor.id, shared)
      const m = await openDeal(second.id, shared)
      const elsewhere = await openDeal(second.id, own)

      const preview = await ok<MergePreview>(await previewWith(admin, survivor.id, second.id))
      expect(listed(preview)).toEqual([[shared.id, [s], [m]]])

      const result = await ok<MergeResult>(await mergeWith(admin, survivor.id, second.id, [[s, m]]))
      expect(await openIn(survivor.id, shared.id)).toEqual([s])
      expect(await dealRow(m)).toMatchObject({ primary_contact_id: survivor.id, merged_into_id: s })
      const hidden = await call(admin, 'GET', `/v1/deals/${m}`)
      expect(hidden.status).toBe(404)
      expect(await problemOf(hidden)).toMatchObject({
        code: 'DEAL_MERGED',
        // Вложенное слияние отдельно не откатить: карточка скрытой сделки отката не предлагает.
        details: { merged_into_id: s, merge_id: null },
      })
      expect(await dealRow(elsewhere)).toMatchObject({
        primary_contact_id: survivor.id,
        merged_into_id: null,
      })
      const nested = await records(m)
      expect(nested).toEqual([
        expect.objectContaining({ entity_type: 'deal', parent_id: result.merge.id }),
      ])
      // В списке слияний сделки вложенного нет: откатывается только со слиянием контактов.
      expect(await ok<unknown[]>(await call(admin, 'GET', `/v1/deals/${s}/merges`))).toEqual([])
    })

    it('по десять сделок у контакта в одной воронке и вторая воронка: каждая сделка — один раз; объединяются все десять пар', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const first = await pipeline()
      const next = await pipeline()
      const alone = await pipeline()
      const s: string[] = []
      const m: string[] = []
      for (let i = 0; i < 10; i += 1) {
        s.push(await openDeal(survivor.id, first))
        m.push(await openDeal(second.id, first))
      }
      const sNext = await openDeal(survivor.id, next)
      const mNext = [await openDeal(second.id, next), await openDeal(second.id, next)]
      // Воронка, где сделка есть только у одного из двух: объединять не с чем.
      await openDeal(second.id, alone)

      const preview = await ok<MergePreview>(await previewWith(admin, survivor.id, second.id))
      expect(listed(preview)).toEqual([
        [first.id, s, m],
        [next.id, [sNext], mNext],
      ])

      // Сделки разных воронок в пару не складываются, даже когда остальные пары верны.
      const crossed = await mergeWith(admin, survivor.id, second.id, [
        [s[0] as string, m[0] as string],
        [sNext, m[1] as string],
      ])
      expect(crossed.status).toBe(422)
      expect(await problemOf(crossed)).toMatchObject({
        code: 'MERGE_DEAL_PAIR_INVALID',
        details: { dealId: sNext },
      })

      const pairs = s.map((id, i) => [id, m[9 - i] as string] as const)
      const { merge: record } = await ok<MergeResult>(
        await mergeWith(admin, survivor.id, second.id, pairs),
      )
      expect(await openIn(survivor.id, first.id)).toEqual([...s].sort())
      expect(await openIn(survivor.id, next.id)).toEqual([sNext, ...mNext].sort())
      for (const [keep, hidden] of pairs) {
        expect(await dealRow(hidden)).toMatchObject({ merged_into_id: keep })
      }

      await ok<UndoResult>(await undo(admin, record.id))
      expect(await openIn(survivor.id, first.id)).toEqual([...s].sort())
      expect(await openIn(second.id, first.id)).toEqual([...m].sort())
      expect(await openIn(second.id, next.id)).toEqual([...mNext].sort())
    })

    it('сделка вне прав среди видимых: в списке её нет, ни названием, ни числом', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const shared = await pipeline()
      const next = await pipeline()
      const own = { ownerId: dealsOwn.id }
      const foreignTitle = uniqueName('Чужа угода ')
      const foreign = { ownerId: manager2.id, title: foreignTitle }
      const s = await openDeal(survivor.id, shared, own)
      const hiddenS = await openDeal(survivor.id, shared, foreign)
      const m = await openDeal(second.id, shared, own)
      const hiddenM = await openDeal(second.id, shared, foreign)
      // Вторая воронка: своя сделка скрываемого есть, а у оставшегося — только чужая. Показать
      // воронку значило бы сказать, что чужая сделка там есть.
      const mNext = await openDeal(second.id, next, own)
      const hiddenNext = await openDeal(survivor.id, next, foreign)

      const res = await previewWith(dealsOwn, survivor.id, second.id)
      const text = await res.text()
      expect(res.status, text).toBe(200)
      expect(listed(JSON.parse(text) as MergePreview)).toEqual([[shared.id, [s], [m]]])
      for (const secret of [foreignTitle, hiddenS, hiddenM, hiddenNext, next.id]) {
        expect(text).not.toContain(secret)
      }
      for (const pair of [
        [s, hiddenM],
        [hiddenS, m],
        [hiddenNext, mNext],
      ] as [string, string][]) {
        const refused = await mergeWith(dealsOwn, survivor.id, second.id, [pair])
        expect(refused.status).toBe(422)
        expect(await problemOf(refused)).toMatchObject({ code: 'MERGE_DEAL_PAIR_INVALID' })
      }
      // Администратор видит всё — значит, скрывали именно права.
      const full = await ok<MergePreview>(await previewWith(admin, survivor.id, second.id))
      expect(listed(full)).toEqual([
        [shared.id, [s, hiddenS], [m, hiddenM]],
        [next.id, [hiddenNext], [mNext]],
      ])
    })

    it('направление: остаться может и сделка скрываемого контакта', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const shared = await pipeline()
      const s = await openDeal(survivor.id, shared)
      const m = await openDeal(second.id, shared)

      await ok<MergeResult>(await mergeWith(admin, survivor.id, second.id, [[m, s]]))
      expect(await openIn(survivor.id, shared.id)).toEqual([m])
      expect(await dealRow(s)).toMatchObject({ primary_contact_id: survivor.id, merged_into_id: m })
      expect(await dealRow(m)).toMatchObject({
        primary_contact_id: survivor.id,
        merged_into_id: null,
      })
      // Основной контакт слитой сделки — сам оставшийся: участником второй раз он не стал.
      expect(await participants(m)).toEqual([])
    })

    it('deal_pairs: чужая сделка, сделки одного контакта, сделка в двух парах, не id — отказ, ничего не изменилось', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const shared = await pipeline()
      const s = await openDeal(survivor.id, shared)
      const m = await openDeal(second.id, shared)
      const m2 = await openDeal(second.id, shared)
      const elsewhere = await openDeal(second.id, await pipeline())
      const stranger = await openDeal((await createContact({})).id, shared)

      for (const pairs of [
        [[stranger, m]],
        [[m, m2]],
        [[s, elsewhere]],
        [
          [s, m],
          [s, m2],
        ],
        [
          [s, m],
          [m, s],
        ],
      ] as [string, string][][]) {
        const res = await mergeWith(admin, survivor.id, second.id, pairs)
        expect(res.status, JSON.stringify(pairs)).toBe(422)
        expect(await problemOf(res)).toMatchObject({
          code: 'MERGE_DEAL_PAIR_INVALID',
          details: { dealId: pairs.at(-1)?.[0] },
        })
      }
      for (const [dealPairs, path] of [
        ['x', 'deal_pairs'],
        [[s], 'deal_pairs.0'],
        [[{ keep_deal_id: 'не-id', merge_deal_id: m }], 'deal_pairs.0.keep_deal_id'],
        [[{ keep_deal_id: s }], 'deal_pairs.0.merge_deal_id'],
        [[{ keep_deal_id: s, merge_deal_id: m, x: 1 }], 'deal_pairs.0.x'],
      ] as const) {
        const malformed = await call(admin, 'POST', `/v1/contacts/${survivor.id}/merge`, {
          merge_contact_id: second.id,
          deal_pairs: dealPairs,
        })
        expect(malformed.status).toBe(400)
        expect(await problemOf(malformed)).toMatchObject({
          code: 'INVALID_MERGE',
          details: { path },
        })
      }
      expect((await contactRow(second.id))?.merged_into_id).toBeNull()
      expect(await dealRow(m)).toMatchObject({
        merged_into_id: null,
        primary_contact_id: second.id,
      })
    })

    // Сделку меняет транзакция теста, пока слияние ждёт её строку: выбранная пара проверяется
    // ещё раз после блокировки.
    it.each([
      ['закрыли', () => ({ status: 'won' as const, won_at: new Date() })],
      ['архивировали', () => ({ archived_at: new Date() })],
      [
        'перенесли в другую воронку',
        (other: { id: string; stageId: string }) => ({
          pipeline_id: other.id,
          stage_id: other.stageId,
        }),
      ],
      [
        'отдали другому контакту',
        (_other: unknown, stranger: string) => ({ primary_contact_id: stranger }),
      ],
    ] as const)(
      'пока слияние ждало, сделку пары %s — 422, ничего не изменилось',
      async (_what, change) => {
        const survivor = await createContact({})
        const second = await createContact({})
        const stranger = await createContact({})
        const shared = await pipeline()
        const other = await pipeline()
        const s = await openDeal(survivor.id, shared)
        const m = await openDeal(second.id, shared)
        let pending: Promise<Response> | undefined
        await h.owner.transaction().execute(async (trx) => {
          await trx
            .updateTable('deal')
            .set(change(other, stranger.id))
            .where('id', '=', m)
            .execute()
          pending = mergeWith(admin, survivor.id, second.id, [[s, m]])
          const deadline = Date.now() + 10_000
          for (;;) {
            const { rows } = await sql<{ n: number }>`
            select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
          `.execute(h.owner)
            if ((rows[0]?.n ?? 0) > 0) break
            if (Date.now() > deadline) throw new Error('слияние не встало в ожидание блокировки')
            await new Promise((resolve) => setTimeout(resolve, 20))
          }
        })
        const res = await pending
        expect(res?.status).toBe(422)
        expect(await problemOf(res as Response)).toMatchObject({
          code: 'MERGE_DEAL_PAIR_INVALID',
          details: { dealId: s },
        })
        expect((await contactRow(second.id))?.merged_into_id).toBeNull()
        expect((await dealRow(m))?.merged_into_id).toBeNull()
        expect(await records(s)).toEqual([])
      },
    )

    it('права: пару без права на обе сделки не предложить и не объединить; о чужой сделке ответ не говорит', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const shared = await pipeline()
      const mine = await openDeal(survivor.id, shared, { ownerId: dealsOwn.id })
      const foreignTitle = uniqueName('Чужа угода ')
      const foreign = await openDeal(second.id, shared, {
        ownerId: manager2.id,
        title: foreignTitle,
      })
      const silent = async (res: Response, status: number) => {
        const text = await res.text()
        expect(res.status, text).toBe(status)
        expect(text).not.toContain(foreignTitle)
        return text
      }

      for (const user of [dealsOwn, dealsViewOnly]) {
        const refused = await silent(
          await mergeWith(user, survivor.id, second.id, [[mine, foreign]]),
          422,
        )
        const { code, details } = JSON.parse(refused)
        expect(code).toBe('MERGE_DEAL_PAIR_INVALID')
        expect(refused).not.toContain(foreign)
        // Тот же отказ, что у сделки, которой нет.
        const absent = await mergeWith(user, survivor.id, second.id, [[mine, randomUUID()]])
        expect(await problemOf(absent)).toEqual({ code, details })
        const preview = await silent(await previewWith(user, survivor.id, second.id), 200)
        expect((JSON.parse(preview) as MergePreview).mergeableDeals).toEqual([])
        expect(preview).not.toContain(foreign)
      }
      expect((await contactRow(second.id))?.merged_into_id).toBeNull()

      // Без пары слияние проходит: чужая сделка переходит, как и из другой воронки.
      const text = await silent(await mergeWith(dealsOwn, survivor.id, second.id), 200)
      expect(text).not.toContain(foreign)
      expect(await openIn(survivor.id, shared.id)).toEqual([mine, foreign].sort())
      expect((await call(dealsOwn, 'GET', `/v1/deals/${foreign}`)).status).toBe(404)
    })

    it('откат слияния контактов возвращает оба контакта и обе сделки; вложенное отдельно — 409 MERGE_UNDO_NESTED', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const shared = await pipeline()
      const s = await openDeal(survivor.id, shared)
      const m = await openDeal(second.id, shared)
      const before = { s: await dealRow(s), m: await dealRow(m) }
      // Направление «осталась сделка второго»: основной контакт слитой сделки (оставшийся)
      // становится участником оставшейся, а потом её основным контактом.
      const { merge: record } = await ok<MergeResult>(
        await mergeWith(admin, survivor.id, second.id, [[m, s]]),
      )
      const [nested] = await records(s)
      expect(nested?.parent_id).toBe(record.id)

      const alone = await undo(admin, nested?.id ?? '')
      expect(alone.status).toBe(409)
      expect(await problemOf(alone)).toMatchObject({
        code: 'MERGE_UNDO_NESTED',
        details: { mergeId: record.id },
      })
      expect(await dealRow(s)).toMatchObject({ merged_into_id: m })

      await ok<UndoResult>(await undo(admin, record.id))
      expect((await contactRow(second.id))?.merged_into_id).toBeNull()
      expect(await dealRow(s)).toEqual(before.s)
      expect(await dealRow(m)).toEqual(before.m)
      expect(await participants(s)).toEqual([])
      expect(await participants(m)).toEqual([])
      const undone = await h.owner
        .selectFrom('merge_record')
        .select(['id', 'undone_at'])
        .where('id', 'in', [record.id, nested?.id ?? ''])
        .execute()
      expect(undone.every((row) => row.undone_at !== null)).toBe(true)
      expect((await undo(admin, nested?.id ?? '')).status).toBe(409)
    })

    it('откат: вложенное слияние сделок отказывает — откат контакта тоже не остаётся', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const shared = await pipeline()
      const s = await openDeal(survivor.id, shared)
      const m = await openDeal(second.id, shared)
      const { merge: record } = await ok<MergeResult>(
        await mergeWith(admin, survivor.id, second.id, [[s, m]]),
      )
      // Позже оставшуюся сделку пары слили с другой: вложенный откат упрётся в это слияние уже
      // после того, как перешедшее к контакту вернулось.
      const later = await openDeal(survivor.id, await pipeline())
      const laterMerge = await ok<{ merge: { id: string } }>(
        await call(admin, 'POST', `/v1/deals/${later}/merge`, { merge_deal_id: s }),
      )

      const res = await undo(admin, record.id)
      expect(res.status).toBe(409)
      expect(await problemOf(res)).toMatchObject({
        code: 'MERGE_UNDO_BLOCKED',
        details: { mergeId: laterMerge.merge.id },
      })
      expect((await contactRow(second.id))?.merged_into_id).toBe(survivor.id)
      expect(await dealRow(m)).toMatchObject({ primary_contact_id: survivor.id, merged_into_id: s })
      const row = await h.owner
        .selectFrom('merge_record')
        .select('undone_at')
        .where('id', '=', record.id)
        .executeTakeFirstOrThrow()
      expect(row.undone_at).toBeNull()
      expect(await events('contact.unmerged', survivor.id)).toEqual([])
      expect(await events('deal.unmerged', s)).toEqual([])
    })

    it('ошибка на второй паре откатывает и первую пару, и слияние контактов; событий нет', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const first = await pipeline()
      const next = await pipeline()
      const s1 = await openDeal(survivor.id, first)
      const m1 = await openDeal(second.id, first)
      const s2 = await openDeal(survivor.id, next)
      const m2 = await openDeal(second.id, next)
      // Пары сливаются в порядке запроса.
      await sql
        .raw(`
          create function merge_test_fail_pair() returns trigger language plpgsql as $$
          begin
            if new.id = '${m2}' and new.merged_into_id is not null then
              raise exception 'збій на другій парі';
            end if;
            return new;
          end $$;
          create trigger merge_test_fail_pair before update on deal
            for each row execute function merge_test_fail_pair();
        `)
        .execute(h.owner)
      try {
        const res = await mergeWith(admin, survivor.id, second.id, [
          [s1, m1],
          [s2, m2],
        ])
        expect(res.status).toBe(500)
      } finally {
        await sql
          .raw('drop trigger merge_test_fail_pair on deal; drop function merge_test_fail_pair();')
          .execute(h.owner)
      }
      for (const [id, contactId] of [
        [s1, survivor.id],
        [m1, second.id],
        [s2, survivor.id],
        [m2, second.id],
      ] as const) {
        expect(await dealRow(id)).toMatchObject({
          primary_contact_id: contactId,
          merged_into_id: null,
        })
      }
      expect((await contactRow(second.id))?.merged_into_id).toBeNull()
      expect(await records(second.id)).toEqual([])
      expect(await records(m1)).toEqual([])
      expect(await events('contact.merged', survivor.id)).toEqual([])
      expect(await events('deal.merged', s1)).toEqual([])
      expect(await events('deal.merged', s2)).toEqual([])
    })

    it('события: deal.merged на каждую пару и один contact.merged; откат — deal.unmerged и contact.unmerged', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const first = await pipeline()
      const next = await pipeline()
      const s1 = await openDeal(survivor.id, first)
      const m1 = await openDeal(second.id, first)
      const s2 = await openDeal(survivor.id, next)
      const m2 = await openDeal(second.id, next)
      const { merge: record } = await ok<MergeResult>(
        await mergeWith(admin, survivor.id, second.id, [
          [s1, m1],
          [m2, s2],
        ]),
      )
      expect(await events('contact.merged', survivor.id)).toHaveLength(1)
      const dealMerged = [
        ...(await events('deal.merged', s1)),
        ...(await events('deal.merged', m2)),
      ]
      expect(dealMerged.map((e) => (e.body as { data: unknown }).data)).toEqual([
        expect.objectContaining({ deal_id: s1, merged_deal_id: m1 }),
        expect.objectContaining({ deal_id: m2, merged_deal_id: s2 }),
      ])
      for (const event of dealMerged) expect(eventBodyProblem(event.body)).toBeNull()
      const audits = await h.owner
        .selectFrom('audit_log')
        .select(['action', 'details'])
        .where('entity_id', 'in', [s1, m2])
        .execute()
      expect(audits).toHaveLength(2)
      for (const row of audits) {
        expect(row).toMatchObject({ action: 'deal.merged', details: { parentMergeId: record.id } })
      }

      await ok<UndoResult>(await undo(admin, record.id))
      expect(await events('contact.unmerged', survivor.id)).toHaveLength(1)
      expect(await events('deal.unmerged', s1)).toHaveLength(1)
      expect(await events('deal.unmerged', m2)).toHaveLength(1)
      expect(await openIn(survivor.id, first.id)).toEqual([s1])
      expect(await openIn(second.id, first.id)).toEqual([m1])
      expect(await openIn(survivor.id, next.id)).toEqual([s2])
      expect(await openIn(second.id, next.id)).toEqual([m2])
      // Участие, которое добавили слияния сделок (основной контакт слитой — участник оставшейся),
      // не осталось ни в одном направлении.
      for (const id of [s1, m1, s2, m2]) expect(await participants(id)).toEqual([])
    })

    it('изоляция: предпросмотр и слияние не видят сделок другого проекта', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const inA = await pipeline()
      const s = await openDeal(survivor.id, inA)
      const m = await openDeal(second.id, inA)
      // В проекте Б — свои два контакта с конфликтующими сделками.
      const survivorB = await createContact({}, admin, projectB)
      const secondB = await createContact({}, admin, projectB)
      const inB = await pipeline(projectB)
      const sB = await openDeal(survivorB.id, inB, { project: projectB })
      const mB = await openDeal(secondB.id, inB, { project: projectB })

      const res = await previewWith(admin, survivor.id, second.id)
      const text = await res.text()
      expect(res.status, text).toBe(200)
      expect(listed(JSON.parse(text) as MergePreview)).toEqual([[inA.id, [s], [m]]])
      expect(text).not.toContain(sB)
      expect(text).not.toContain(mB)
      // Сделка другого проекта в паре — как несуществующая.
      const foreignKeep = await mergeWith(admin, survivor.id, second.id, [[s, mB]])
      expect(foreignKeep.status).toBe(422)
      // Контакт другого проекта — 404, сделки Б не тронуты.
      expect((await mergeWith(admin, survivor.id, secondB.id)).status).toBe(404)
      await ok<MergeResult>(await mergeWith(admin, survivor.id, second.id, [[s, m]]))
      expect(await dealRow(m)).toMatchObject({ merged_into_id: s })
      expect(await dealRow(sB)).toMatchObject({
        primary_contact_id: survivorB.id,
        merged_into_id: null,
      })
      expect(await dealRow(mB)).toMatchObject({
        primary_contact_id: secondB.id,
        merged_into_id: null,
      })
      await ok<MergeResult>(await mergeWith(admin, survivorB.id, secondB.id, [[sB, mB]], projectB))
      expect(await dealRow(mB)).toMatchObject({ merged_into_id: sB })
    })
  })

  // ---- Гонки транзакций (расширенная проверка PR #39) ----------------------------------------

  describe('гонки транзакций', () => {
    let base: string
    /** Каталог хранилища файлов. */
    let root: string
    /** API с хранилищем файлов на диске: загрузка файла. */
    let app: ReturnType<typeof createApp>

    beforeAll(async () => {
      base = await mkdtemp(path.join(tmpdir(), 'alpi-contact-merge-'))
      root = path.join(base, 'storage')
      await mkdir(root)
      app = createApp({ auth: h.auth, db: h.appDb, storage: localDiskStorage(root) })
    })

    afterAll(async () => {
      if (base) await rm(base, { recursive: true, force: true })
    })

    /** Сколько запросов к базе сейчас ждут блокировку. */
    async function lockWaiters(): Promise<number> {
      const { rows } = await sql<{ n: string }>`
        select count(*) as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      `.execute(h.owner)
      return Number(rows[0]?.n ?? 0)
    }

    async function waitForWaiters(n: number, what: string) {
      for (let i = 0; i < 500; i++) {
        if ((await lockWaiters()) >= n) return
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error(`не дождались ${n} ожидающих блокировку: ${what}`)
    }

    /**
     * Служебная транзакция держит блокировку `lock`, пока не вызван `release` — запросы API,
     * которым она нужна, ждут.
     */
    async function holdLock(lock: RawBuilder<unknown>) {
      let release = () => {}
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      let locked = () => {}
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve
      })
      const done = h.owner.transaction().execute(async (trx) => {
        await lock.execute(trx)
        locked()
        await released
      })
      await isLocked
      return {
        async release() {
          release()
          await done
        },
      }
    }

    /** Файлы в хранилище — пути от его корня. */
    async function storedFiles(): Promise<string[]> {
      const entries = await readdir(root, { recursive: true, withFileTypes: true })
      return entries
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
        .sort()
    }

    const rowsOf = async (table: 'note' | 'file', contactId: string) =>
      (
        await h.owner
          .selectFrom(table)
          .select('id')
          .where('contact_id', '=', contactId)
          .orderBy('id')
          .execute()
      ).map((row) => row.id)

    /** Загрузка файла к контакту с телом `body` (поток или байты). */
    function upload(
      contactId: string,
      name: string,
      body: ReadableStream<Uint8Array> | Uint8Array,
    ) {
      const target: Target = {
        request: (input, init) => {
          const headers = new Headers(init.headers)
          headers.set('content-type', 'application/octet-stream')
          // Тело-поток в Node требует duplex: 'half'.
          return app.request(input, { ...init, headers, body, duplex: 'half' } as RequestInit)
        },
      }
      return admin.call(target, 'POST', `/v1/contacts/${contactId}/files?name=${name}`, {
        project: projectA,
      })
    }

    /**
     * Загрузка файла, тело которой встаёт после первых SNIFF_BYTES байт, пока не вызван `resume`.
     * `reading` — обработчик прочёл начало и ждёт остаток: проверка записи на входе уже прошла.
     */
    function pausedUpload(contactId: string, name: string) {
      let resume = () => {}
      const resumed = new Promise<void>((resolve) => {
        resume = resolve
      })
      let paused = () => {}
      const reading = new Promise<void>((resolve) => {
        paused = resolve
      })
      let step = 0
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          step += 1
          // Первый pull — при создании потока; второй — когда обработчик забрал начало.
          if (step === 1) return controller.enqueue(new Uint8Array(SNIFF_BYTES).fill(0x61))
          paused()
          await resumed
          controller.enqueue(new Uint8Array(16).fill(0x62))
          controller.close()
        },
      })
      return { response: upload(contactId, name, body), reading, resume }
    }

    /** Ответ `pending` или null, если его нет дольше `ms`. */
    async function within(pending: Promise<Response>, ms: number): Promise<Response | null> {
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms)
      })
      try {
        return await Promise.race([pending, late])
      } finally {
        clearTimeout(timer)
      }
    }

    it('цепочка слияний: оставшийся слит позже — откат первого слияния 409, время слияний по порядку записи', async () => {
      const contacts = [await createContact({}), await createContact({}), await createContact({})]
      // T — с наименьшим id: слияние «S в T» блокирует T первым и ждёт его, уже начав транзакцию.
      const [t, s, m] = contacts.map((contact) => contact.id).sort()
      if (!t || !s || !m) throw new Error('контактов нет')
      const held = await holdLock(sql`select id from contact where id = ${t} for update`)
      const later = merge(admin, t, s)
      await waitForWaiters(1, 'слияние S в T ждёт T')
      // Первое слияние (M в S) начинается позже, но записывается раньше.
      const first = await ok<MergeResult>(await merge(admin, s, m))
      await held.release()
      const second = await ok<MergeResult>(await later)

      expect(Date.parse(second.merge.mergedAt)).toBeGreaterThan(Date.parse(first.merge.mergedAt))
      // Отметка на самом контакте — тоже время записи, а не начала транзакции.
      const hiddenS = await contactRow(s)
      expect(new Date(hiddenS?.merged_at ?? 0).getTime()).toBeGreaterThan(
        Date.parse(first.merge.mergedAt),
      )
      const refused = await undo(admin, first.merge.id)
      expect(refused.status).toBe(409)
      expect(await problemOf(refused)).toEqual({
        code: 'MERGE_UNDO_BLOCKED',
        details: { mergeId: second.merge.id },
      })
      // Даже если время позднего слияния записано раньше (слияния до этой правки), откат
      // смотрит, не слит ли сам оставшийся.
      await h.owner
        .updateTable('merge_record')
        .set({ merged_at: new Date(Date.parse(first.merge.mergedAt) - 60_000) })
        .where('id', '=', second.merge.id)
        .execute()
      const stillRefused = await undo(admin, first.merge.id)
      expect(stillRefused.status).toBe(409)
      expect(await problemOf(stillRefused)).toEqual({
        code: 'MERGE_UNDO_BLOCKED',
        details: { mergeId: second.merge.id },
      })
      await h.owner
        .updateTable('merge_record')
        .set({ merged_at: new Date(second.merge.mergedAt) })
        .where('id', '=', second.merge.id)
        .execute()
      // Сначала позднее, потом первое — проходит.
      await ok(await undo(admin, second.merge.id))
      await ok(await undo(admin, first.merge.id))
      expect((await contactRow(m))?.merged_into_id).toBeNull()
    })

    it('фоновая очистка корзины не стирает контакт, который в тот же момент восстановили', async () => {
      // Отдельный проект: в корзине A лежат контакты других проверок.
      const project = (await h.createProject(admin, 'Злиття гонка кошика')).id
      const restored = await createContact({}, admin, project)
      // В восстанавливаемый контакт слит другой: цепочка тоже должна уцелеть.
      const hidden = await createContact({}, admin, project)
      await ok(await merge(admin, restored.id, hidden.id, project))
      const note = await ok<{ id: string }>(
        await call(
          admin,
          'POST',
          `/v1/contacts/${restored.id}/notes`,
          { text: 'Має вціліти' },
          project,
        ),
        201,
      )
      expect(
        (await call(admin, 'DELETE', `/v1/contacts/${restored.id}`, undefined, project)).status,
      ).toBe(204)
      // Восстановление встаёт на запись истории (таблица заблокирована), уже держа строку контакта.
      const held = await holdLock(sql`lock table change_log in exclusive mode`)
      const restoring = call(
        admin,
        'POST',
        `/v1/contacts/${restored.id}/restore`,
        undefined,
        project,
      )
      await waitForWaiters(1, 'восстановление ждёт историю')
      const purging = withProject(h.appDb, project, (trx) =>
        CONTACT_PURGER.purgeExpired(trx, new Date(Date.now() + 86_400_000)),
      ).catch((error: unknown) => error)
      await waitForWaiters(2, 'очистка ждёт строку контакта')
      await held.release()
      await ok(await restoring)
      // Очистка пропускает его и доходит до конца. Прежний отказ функции базы (CL001) срывал всю
      // очистку проекта (тикет crm-deals/20).
      expect(await purging).toBe(0)
      expect(await contactRow(restored.id)).toMatchObject({ deleted_at: null })
      expect(await contactRow(hidden.id)).toMatchObject({ merged_into_id: restored.id })
      expect(await rowsOf('note', restored.id)).toEqual([note.id])
      expect(
        await h.owner
          .selectFrom('merge_record')
          .select('merged_id')
          .where('survivor_id', '=', restored.id)
          .execute(),
      ).toEqual([{ merged_id: hidden.id }])
    })

    it('фоновая очистка корзины стирает контакт вместе со слитыми в него', async () => {
      const project = (await h.createProject(admin, 'Злиття очистка ланцюжка')).id
      const survivor = await createContact({}, admin, project)
      const second = await createContact({}, admin, project)
      const third = await createContact({}, admin, project)
      await ok(await merge(admin, second.id, third.id, project))
      await ok(await merge(admin, survivor.id, second.id, project))
      expect(
        (await call(admin, 'DELETE', `/v1/contacts/${survivor.id}`, undefined, project)).status,
      ).toBe(204)
      const deleted = await withProject(h.appDb, project, (trx) =>
        CONTACT_PURGER.purgeExpired(trx, new Date(Date.now() + 86_400_000)),
      )
      expect(deleted).toBe(1)
      for (const id of [survivor.id, second.id, third.id]) {
        expect(await contactRow(id)).toBeUndefined()
      }
      expect(
        await h.owner
          .selectFrom('merge_record')
          .select('id')
          .where('project_id', '=', project)
          .execute(),
      ).toEqual([])
    })

    it('заметка и файл, добавленные ко второму контакту во время слияния, не остаются у скрытого', async () => {
      const survivor = await createContact({})
      const second = await createContact({})
      const storedBefore = await storedFiles()
      // Слияние встаёт на запись события (таблица заблокирована), уже держа оба контакта.
      const held = await holdLock(sql`lock table webhook_event in exclusive mode`)
      const merging = merge(admin, survivor.id, second.id)
      await waitForWaiters(1, 'слияние ждёт запись события')
      const during = [
        call(admin, 'POST', `/v1/contacts/${second.id}/notes`, { text: 'Під час' }),
        upload(second.id, 'pid-chas.txt', new TextEncoder().encode('abc')),
      ]
      await waitForWaiters(3, 'добавления ждут контакт')
      await held.release()
      await ok(await merging)
      for (const res of await Promise.all(during)) {
        expect(res.status).toBe(404)
        expect(await problemOf(res)).toEqual({ code: 'CONTACT_NOT_FOUND' })
      }
      expect(await rowsOf('note', second.id)).toEqual([])
      expect(await rowsOf('file', second.id)).toEqual([])
      // Загрузка положила тело в хранилище до повторной проверки — после отказа его там нет.
      expect(await storedFiles()).toEqual(storedBefore)
    })

    it('правка контакта не ждёт загрузку файла, пока идёт тело: файл после правки — 201', async () => {
      const contact = await createContact({})
      const pending = pausedUpload(contact.id, 'potik.txt')
      await pending.reading
      const edit = call(admin, 'PATCH', `/v1/contacts/${contact.id}`, { lastName: 'Завантаження' })
      try {
        // Ранняя блокировка FOR SHARE держала бы правку (FOR UPDATE) до конца потока.
        const edited = await within(edit, 5_000)
        expect(edited, 'правка контакта ждала конца потока файла').not.toBeNull()
        expect((await ok<ContactView>(edited as Response)).lastName).toBe('Завантаження')
      } finally {
        pending.resume()
        await Promise.allSettled([edit, pending.response])
      }
      const file = await ok<{ id: string; size: number }>(await pending.response, 201)
      expect(file.size).toBe(SNIFF_BYTES + 16)
      expect(await rowsOf('file', contact.id)).toEqual([file.id])
    })
  })
})
