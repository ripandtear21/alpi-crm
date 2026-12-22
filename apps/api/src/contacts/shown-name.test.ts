import { randomUUID } from 'node:crypto'
import { NAMELESS } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DuplicateDealRecord, DuplicateGroupView } from '../duplicates/routes.ts'
import type { UndoProgress } from '../history/routes.ts'
import type { ContactMergeView, MergeResult, UndoResult } from '../merge/contacts.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'

// Имя контакта из корзины вне списка сделок (тикет crm-integrations-api/29): «Дублі», отчёт
// отката и слияния контакта закрывают телефон и email в имени тем же правилом, что список сделок
// (deals/trashed-contact-name.test.ts). Маршруты — только сессия: ключу API — 403. Сделка с
// контактом в корзине остаётся живой после переноса из Pipedrive, поэтому корзина здесь —
// служебным подключением. Телефоны и email — выдуманные.

interface Seed {
  first: string
  last?: string
  trashed: boolean
  shown: string
}

const SEEDS: readonly Seed[] = [
  { first: '+380670000201', trashed: true, shown: NAMELESS },
  { first: 'klient202@example.com', trashed: true, shown: NAMELESS },
  // Номер виден только в имени целиком: половина в имени, половина в фамилии.
  { first: 'Іван +38067', last: '0000203', trashed: true, shown: NAMELESS },
  { first: 'Олена', last: 'Тестова', trashed: true, shown: 'Олена Тестова' },
  { first: '+380670000205', trashed: false, shown: '+380670000205' },
  { first: 'klient206@example.com', trashed: false, shown: 'klient206@example.com' },
]
/** Части закрытых имён: в тексте ответа их нет. */
const CLOSED = ['380670000201', 'klient202', '+38067 0000203', '0000203']

describe('имя контакта из корзины вне списка сделок', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let key: KeyClient
  let project: string
  let pipeline: string
  let stage: string

  async function read(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown) {
    const res = await admin.api(method, path, { project, ...(body === undefined ? {} : { body }) })
    const text = await res.text()
    expect(res.status, text).toBe(200)
    return text
  }

  async function keyRefused(path: string) {
    const res = await key.api('GET', path)
    expect(res.status, path).toBe(403)
    expect((await problemOf(res)).code).toBe('API_KEY_NOT_ALLOWED')
  }

  async function insertContact(first: string, last: string | null = null, custom = {}) {
    const { id } = await h.owner
      .insertInto('contact')
      .values({
        project_id: project,
        first_name: first,
        last_name: last,
        custom: JSON.stringify(custom),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  const setTrashed = (id: string, trashed: boolean) =>
    h.owner
      .updateTable('contact')
      .set({ deleted_at: trashed ? sql<Date>`now()` : null })
      .where('id', '=', id)
      .execute()

  /** Контакты SEEDS по порядку. */
  async function insertSeeds(): Promise<string[]> {
    const ids: string[] = []
    for (const seed of SEEDS) {
      const id = await insertContact(seed.first, seed.last)
      if (seed.trashed) await setTrashed(id, true)
      ids.push(id)
    }
    return ids
  }

  const noneClosed = (text: string) => {
    for (const part of CLOSED) expect(text).not.toContain(part)
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_contact_shown_name')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Проєкт')).id
    const permissions = {
      actions: { contacts: ['view', 'edit'], deals: ['view', 'edit'] },
      scopes: { contacts: { read: 'all', write: 'all' }, deals: { read: 'all', write: 'all' } },
    }
    key = await createApiKey(h, admin, project, await createRole(h, project, permissions as never))
    pipeline = (
      await h.owner
        .insertInto('pipeline')
        .values({ project_id: project, code: 'imena', name: 'Воронка', position: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    stage = (
      await h.owner
        .insertInto('stage')
        .values({ project_id: project, pipeline_id: pipeline, name: 'Етап', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  it('«Дублі»: подпись сделки', async () => {
    const contacts = await insertSeeds()
    // Две открытые сделки контакта в одной воронке, одна в архиве, — пара дублей.
    for (const contact of contacts) {
      const rows = await h.owner
        .insertInto('deal')
        .values(
          [null, new Date()].map((archived_at) => ({
            project_id: project,
            title: 'Угода',
            pipeline_id: pipeline,
            stage_id: stage,
            primary_contact_id: contact,
            owner_id: null,
            archived_at,
          })),
        )
        .returning('id')
        .execute()
      const [a_id = '', b_id = ''] = rows.map((row) => row.id).sort()
      await h.owner
        .insertInto('duplicate_pair')
        .values({ project_id: project, entity_type: 'deal', a_id, b_id, reason: 'open_deals' })
        .execute()
    }
    const names = async () => {
      const text = await read('/v1/duplicates?type=deal')
      const { data } = JSON.parse(text) as { data: DuplicateGroupView[] }
      const records = data.flatMap((group) => group.records as DuplicateDealRecord[])
      return { text, names: records.map((record) => record.contactName).sort() }
    }
    const twice = (list: readonly string[]) => [...list, ...list].sort()

    const page = await names()
    expect(page.names).toEqual(twice(SEEDS.map((seed) => seed.shown)))
    noneClosed(page.text)

    // После восстановления имя снова видно.
    for (const contact of contacts) await setTrashed(contact, false)
    const real = SEEDS.map((seed) => [seed.first, seed.last].filter(Boolean).join(' '))
    expect((await names()).names).toEqual(twice(real))
    await keyRefused('/v1/duplicates?type=deal')
  })

  it('отчёт отката: название строки контакта', async () => {
    const contacts = await insertSeeds()
    const operation = async (values: {
      kind: 'bulk' | 'undo'
      action: string
      undo_of_id?: string
    }) => {
      const { action, ...rest } = values
      const job = await h.owner
        .insertInto('bulk_job')
        .values({ project_id: project, action, initiator_id: admin.id, selection: '{"ids":[]}' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const id = randomUUID()
      await h.owner
        .insertInto('history_operation')
        .values({ id, project_id: project, actor_id: admin.id, bulk_job_id: job.id, ...rest })
        .execute()
      return id
    }
    const target = await operation({ kind: 'bulk', action: 'deals.archive' })
    const undoId = await operation({ kind: 'undo', action: 'history.undo', undo_of_id: target })
    await h.owner
      .insertInto('history_undo_item')
      .values(
        contacts.map((id) => ({
          project_id: project,
          undo_id: undoId,
          entity_type: 'contact',
          entity_id: id,
          field: null,
          outcome: 'reverted' as const,
        })),
      )
      .execute()

    const path = `/v1/history/undos/${undoId}`
    const text = await read(path)
    const { items } = JSON.parse(text) as UndoProgress
    const titles = new Map(items.map((item) => [item.entityId, item.title]))
    expect(contacts.map((id) => titles.get(id))).toEqual(SEEDS.map((seed) => seed.shown))
    noneClosed(text)
    await keyRefused(path)
  })

  // Слитый контакт уходит в корзину, когда его удаляют в Pipedrive (pipedrive-sync, trashRow).
  it('слияния контакта: имя слитого, который ушёл в корзину', async () => {
    const survivor = await insertContact('Марія')
    const merged = new Map<string, string>()
    for (const seed of SEEDS) {
      const id = await insertContact(seed.first, seed.last)
      await read(`/v1/contacts/${survivor}/merge`, 'POST', { merge_contact_id: id })
      if (seed.trashed) await setTrashed(id, true)
      merged.set(id, seed.shown)
    }
    const path = `/v1/contacts/${survivor}/merges`
    const text = await read(path)
    const views = JSON.parse(text) as ContactMergeView[]
    const shown = views.map(({ mergedContact: { id, firstName, lastName } }) => [
      id,
      [firstName, lastName].filter(Boolean).join(' '),
    ])
    expect(new Map(shown as [string, string][])).toEqual(merged)
    noneClosed(text)
    await keyRefused(path)
  })

  it('откат слияния: вернувшийся в корзину контакт — без телефона, email и своих полей', async () => {
    const created = async (path: string, body: object) => {
      const res = await admin.api('POST', path, { project, body })
      expect(res.status).toBe(201)
      return (await res.json()) as { id: string }
    }
    const { id: groupId } = await created('/v1/field-groups', { entity: 'contact', nameUk: 'Інше' })
    await created('/v1/fields', { groupId, nameUk: 'Telegram', code: 'nik', type: 'text' })

    const undone = async (trashed: boolean) => {
      const survivor = await insertContact('Марія')
      const merged = await insertContact('+380670000207', null, { nik: 'klient207_nik' })
      const email = `klient207-${trashed}@example.com`
      const key = { project_id: project, contact_id: merged, is_primary: true }
      await h.owner
        .insertInto('contact_email')
        .values({ ...key, email })
        .execute()
      const phone = trashed ? '+380670000208' : '+380670000209'
      await h.owner
        .insertInto('contact_phone')
        .values({ ...key, phone })
        .execute()
      const { merge } = JSON.parse(
        await read(`/v1/contacts/${survivor}/merge`, 'POST', { merge_contact_id: merged }),
      ) as MergeResult
      // Перешедший телефон у оставшегося убрали: откат его не вернёт и назовёт пропуском.
      await h.owner.deleteFrom('contact_phone').where('phone', '=', phone).execute()
      if (trashed) await setTrashed(merged, true)
      const text = await read(`/v1/merges/${merge.id}/undo`, 'POST')
      // Сам откат возвращает всё, что перешло, и контакту в корзине.
      const emails = await h.owner
        .selectFrom('contact_email')
        .select('contact_id')
        .where('email', '=', email)
        .execute()
      expect(emails).toEqual([{ contact_id: merged }])
      return { text, ...(JSON.parse(text) as UndoResult) }
    }
    const lostPhone = { kind: 'phone', itemId: null, field: null, reason: 'gone' }

    const live = await undone(false)
    expect(live.mergedContact).toMatchObject({
      firstName: '+380670000207',
      emails: ['klient207-false@example.com'],
      custom: { nik: 'klient207_nik' },
    })
    expect(live.skipped).toEqual([
      { ...lostPhone, value: expect.objectContaining({ key: '+380670000209' }) },
    ])

    const trashed = await undone(true)
    expect(trashed.mergedContact).toMatchObject({
      firstName: NAMELESS,
      lastName: null,
      phones: [],
      emails: [],
      custom: {},
    })
    expect(trashed.skipped).toEqual([{ ...lostPhone, value: null }])
    expect(trashed.text).not.toMatch(/38067000020|klient207/)
  })
})
