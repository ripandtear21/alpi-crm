import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ContactView } from '../contacts/contacts.ts'
import { trashRow } from '../pipedrive-sync/trash-links.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createRole } from '../testing/api-key.ts'
import type { MergeResult, UndoResult } from './contacts.ts'
import type { DealMergeResult } from './deal-core.ts'

// Откат слияния контактов, когда слитый контакт лежит в корзине (тикет crm-pipedrive-look/82): так
// бывает, когда его удалили в Pipedrive. Контакт и его сделки возвращаются в корзину с одной
// отметкой, и обычное восстановление контакта поднимает их вместе. Имена и телефоны — вымышленные.

interface Place {
  id: string
  stageId: string
}

describe('откат слияния контакта, который лежит в корзине', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Менять контакты и сделки может, удалять сделки — нет. */
  let editor: SignedInUser
  let project: string
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_merge_trashed_undo')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Злиття і кошик')).id
    editor = await h.signIn()
    const role = await createRole(h, project, {
      actions: { contacts: ['view', 'edit'], deals: ['view', 'edit'] },
      scopes: { contacts: { read: 'all', write: 'all' }, deals: { read: 'all', write: 'all' } },
    } as never)
    await h.owner
      .insertInto('project_member')
      .values({ project_id: project, user_id: editor.id, role_id: role })
      .execute()
  })

  afterAll(async () => {
    await h?.stop()
  })

  /** Тело ответа со статусом `status`. */
  async function send<T>(
    method: Method,
    path: string,
    body?: unknown,
    status = 200,
    user = admin,
  ): Promise<T> {
    const res = await user.api(method, path, { project, ...(body === undefined ? {} : { body }) })
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return (text === '' ? null : JSON.parse(text)) as T
  }

  const phoneOf = (n: number) => `+38067000${String(n).padStart(4, '0')}`

  async function createContact(): Promise<ContactView> {
    counter += 1
    const body = { firstName: `Клієнт ${counter}`, phones: [phoneOf(counter)] }
    return send<ContactView>('POST', '/v1/contacts', body, 201)
  }

  async function pipeline(): Promise<Place> {
    counter += 1
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: project,
        code: `t${counter}`,
        name: `Воронка ${counter}`,
        position: 100 + counter,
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

  async function openDeal(contactId: string, where: Place): Promise<string> {
    counter += 1
    const body = {
      title: `Угода ${counter}`,
      pipelineId: where.id,
      stageId: where.stageId,
      contactId,
    }
    return (await send<{ id: string }>('POST', '/v1/deals', body, 201)).id
  }

  /** Два контакта с открытой сделкой в одной воронке: при слиянии контактов сделки объединятся. */
  async function pair() {
    const survivor = await createContact()
    const second = await createContact()
    const shared = await pipeline()
    return {
      survivor,
      second,
      shared,
      kept: await openDeal(survivor.id, shared),
      hidden: await openDeal(second.id, shared),
    }
  }

  const merge = async (survivorId: string, mergedId: string, keep: string[] = []) =>
    (
      await send<MergeResult>('POST', `/v1/contacts/${survivorId}/merge`, {
        merge_contact_id: mergedId,
        keep_deal_ids: keep,
      })
    ).merge.id

  /** В корзину, как это делает удаление в Pipedrive: только сам контакт, без его сделок. */
  async function trashBySync(contactId: string) {
    await withProject(h.appDb, project, (trx) => trashRow(trx, 'contact', contactId))
    // Удалили не сейчас: отметку отката с ней не спутать.
    await h.owner
      .updateTable('contact')
      .set({ deleted_at: sql<Date>`deleted_at - interval '2 days'` })
      .where('id', '=', contactId)
      .execute()
  }

  const undo = (mergeId: string, user = admin) =>
    send<UndoResult>('POST', `/v1/merges/${mergeId}/undo`, undefined, 200, user)
  const refusedUndo = (mergeId: string) =>
    send<{ code: string; details?: unknown }>('POST', `/v1/merges/${mergeId}/undo`, undefined, 409)
  const restore = (contactId: string, status = 200) =>
    send<{ code?: string }>('POST', `/v1/contacts/${contactId}/restore`, undefined, status)

  /** Отметка корзины текстом базы — с микросекундами: по ней сделка связана с контактом. */
  const mark = sql<string | null>`deleted_at::text`.as('deletedAt')

  const contactState = (id: string) =>
    h.owner
      .selectFrom('contact')
      .select(['merged_into_id as mergedInto', mark])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()

  const dealState = (id: string) =>
    h.owner
      .selectFrom('deal')
      .select(['primary_contact_id as contactId', 'merged_into_id as mergedInto', mark])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()

  /** Живые сделки контакта: у контакта в корзине их быть не должно. */
  const liveDeals = async (contactId: string) =>
    (
      await h.owner
        .selectFrom('deal')
        .select('id')
        .where('primary_contact_id', '=', contactId)
        .where('deleted_at', 'is', null)
        .where('merged_into_id', 'is', null)
        .orderBy('id')
        .execute()
    ).map((row) => row.id)

  /** Всё, что меняют отмена и восстановление: контакты, сделки, телефоны, слияния, история. */
  async function everything() {
    const rows = async (query: ReturnType<typeof sql>) => (await query.execute(h.owner)).rows
    return {
      contacts: await rows(sql`select * from contact order by id`),
      deals: await rows(sql`select * from deal order by id`),
      phones: await rows(
        sql`select contact_id, phone, is_primary from contact_phone order by phone`,
      ),
      merges: await rows(sql`select id, undone_at from merge_record order by id`),
      history: await rows(sql`select count(*) as n from change_log`),
      events: await rows(sql`select count(*) as n from webhook_event`),
    }
  }

  it('сделки объединены вместе с контактами: отмена кладёт контакт и сделку в корзину, восстановление возвращает оба', async () => {
    const { survivor, second, kept, hidden } = await pair()
    const id = await merge(survivor.id, second.id)
    await trashBySync(second.id)
    const { deletedAt } = await contactState(second.id)

    // Скрытый слиянием контакт из корзины не восстановить: сначала отменяют слияние.
    expect(await restore(second.id, 404)).toMatchObject({ code: 'CONTACT_MERGED' })

    // Права — прежние: менять контакты и сделки; права удалять сделки отмена не требует.
    const result = await undo(id, editor)
    expect(result.mergedInTrash).toBe(true)
    expect(result.mergedContact).toMatchObject({ id: second.id, phones: [] })
    expect(await contactState(second.id)).toEqual({ mergedInto: null, deletedAt })
    expect(await dealState(hidden)).toEqual({ contactId: second.id, mergedInto: null, deletedAt })
    expect(await liveDeals(second.id)).toEqual([])
    expect(await dealState(kept)).toEqual({
      contactId: survivor.id,
      mergedInto: null,
      deletedAt: null,
    })
    const undone = await h.owner
      .selectFrom('merge_record')
      .select('undone_at')
      .where((eb) => eb.or([eb('id', '=', id), eb('parent_id', '=', id)]))
      .execute()
    expect(undone).toHaveLength(2)
    expect(undone.every((row) => row.undone_at !== null)).toBe(true)

    await restore(second.id)
    expect(await contactState(second.id)).toEqual({ mergedInto: null, deletedAt: null })
    expect(await liveDeals(second.id)).toEqual([hidden])
    expect(await liveDeals(survivor.id)).toEqual([kept])
    expect(await send<ContactView>('GET', `/v1/contacts/${second.id}`)).toMatchObject({
      firstName: second.firstName,
      phones: second.phones,
    })
    expect(await send<ContactView>('GET', `/v1/contacts/${survivor.id}`)).toMatchObject({
      phones: survivor.phones,
    })
    // История сделки говорит, когда она ушла в корзину и вернулась.
    const trail = await h.owner
      .selectFrom('change_log')
      .select(['before', 'after'])
      .where('entity_id', '=', hidden)
      .where('field', '=', 'deletedAt')
      .orderBy('occurred_at')
      .execute()
    expect(trail.map((row) => [row.before === null, row.after === null])).toEqual([
      [true, false],
      [false, true],
    ])
  })

  it('оставшаяся в паре и просто перешедшие сделки — тоже в корзину; удалённую отдельно восстановление не поднимает', async () => {
    const { survivor, second, kept, hidden } = await pair()
    const moved = await openDeal(second.id, await pipeline())
    const apart = await openDeal(second.id, await pipeline())
    // Здесь остаётся сделка второго контакта, скрыта — сделка оставшегося.
    const id = await merge(survivor.id, second.id, [hidden])
    await send('DELETE', `/v1/deals/${apart}`, undefined, 204)
    const { deletedAt: apartMark } = await dealState(apart)
    await trashBySync(second.id)
    const { deletedAt } = await contactState(second.id)

    await undo(id)
    expect(await liveDeals(second.id)).toEqual([])
    expect(await dealState(hidden)).toMatchObject({ contactId: second.id, deletedAt })
    expect(await dealState(moved)).toMatchObject({ contactId: second.id, deletedAt })
    expect(await dealState(apart)).toMatchObject({ contactId: second.id, deletedAt: apartMark })
    expect(await liveDeals(survivor.id)).toEqual([kept])

    await restore(second.id)
    expect(await liveDeals(second.id)).toEqual([hidden, moved].sort())
    expect(await dealState(apart)).toMatchObject({ deletedAt: apartMark })
  })

  it('контакт не в корзине: он и его сделки сразу живые', async () => {
    const { survivor, second, kept, hidden } = await pair()
    const moved = await openDeal(second.id, await pipeline())
    const id = await merge(survivor.id, second.id)
    const result = await undo(id)
    expect(result.mergedInTrash).toBe(false)
    expect(result.mergedContact).toMatchObject({ phones: second.phones })
    expect(await contactState(second.id)).toEqual({ mergedInto: null, deletedAt: null })
    expect(await liveDeals(second.id)).toEqual([hidden, moved].sort())
    expect(await liveDeals(survivor.id)).toEqual([kept])
  })

  it('этап сделки удалили — 409 STAGE_DELETED, данные не изменились', async () => {
    const { survivor, second, shared } = await pair()
    const id = await merge(survivor.id, second.id)
    await trashBySync(second.id)
    // Триггер не даёт удалить этап с открытой сделкой: данные — в обход API, как из прежних версий.
    await h.owner.transaction().execute(async (trx) => {
      await sql`set local session_replication_role = replica`.execute(trx)
      await trx
        .updateTable('stage')
        .set({ deleted_at: new Date() })
        .where('id', '=', shared.stageId)
        .execute()
    })
    const before = await everything()
    expect(await refusedUndo(id)).toMatchObject({ code: 'STAGE_DELETED' })
    expect(await everything()).toEqual(before)
  })

  it('другая возвращающаяся сделка открыта в той же воронке — 409 MERGE_UNDO_DEAL_CONFLICT, данные не изменились', async () => {
    const { survivor, second, shared, kept } = await pair()
    const moved = await openDeal(second.id, await pipeline())
    const id = await merge(survivor.id, second.id)
    await trashBySync(second.id)
    // Сделку пары убрали в архив, а перешедшую перевели в её воронку.
    await h.owner
      .updateTable('deal')
      .set({ archived_at: new Date() })
      .where('id', '=', kept)
      .execute()
    await h.owner
      .updateTable('deal')
      .set({ pipeline_id: shared.id, stage_id: shared.stageId })
      .where('id', '=', moved)
      .execute()
    const before = await everything()
    expect(await refusedUndo(id)).toMatchObject({
      code: 'MERGE_UNDO_DEAL_CONFLICT',
      details: { dealId: moved },
    })
    expect(await everything()).toEqual(before)
  })

  it('телефон контакта появился у другого: отмена проходит, восстановление — 409 CONTACT_EXISTS без изменений', async () => {
    const { survivor, second, hidden } = await pair()
    const id = await merge(survivor.id, second.id)
    await trashBySync(second.id)
    await undo(id)
    await send('POST', '/v1/contacts', { firstName: 'Новий', phones: second.phones }, 201)
    const before = await everything()
    expect(await restore(second.id, 409)).toMatchObject({ code: 'CONTACT_EXISTS' })
    expect(await everything()).toEqual(before)
    expect((await dealState(hidden)).deletedAt).toBe((await contactState(second.id)).deletedAt)
  })

  it('самостоятельное слияние сделок контакта в корзине — прежний отказ CONTACT_IN_TRASH: контакт можно восстановить', async () => {
    const contact = await createContact()
    const kept = await openDeal((await createContact()).id, await pipeline())
    const hidden = await openDeal(contact.id, await pipeline())
    const { merge: record } = await send<DealMergeResult>('POST', `/v1/deals/${kept}/merge`, {
      merge_deal_id: hidden,
    })
    await trashBySync(contact.id)
    const before = await everything()
    expect(await refusedUndo(record.id)).toMatchObject({ code: 'CONTACT_IN_TRASH' })
    expect(await everything()).toEqual(before)
    await restore(contact.id)
    await send('POST', `/v1/merges/${record.id}/undo`)
    expect(await liveDeals(contact.id)).toEqual([hidden])
  })
})
