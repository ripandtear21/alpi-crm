import type { Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pipedriveIds } from '../contacts/contacts.ts'
import { withSyncProject } from './context.ts'
import { findLinked, relink } from './links.ts'
import { type SyncDatabase, type SyncProject, startSyncDatabase } from './test-db.ts'
import {
  type CopyEntity,
  linkedCopies,
  type MergeSteps,
  mergeLinkedCopies,
  trashRow,
  unlinkAbsorbed,
  unlinkMerged,
} from './trash-links.ts'

// Общие помощники удаления и объединения копий Pipedrive (тикет crm-pipedrive-sync/29) — для
// контакта и сделки: основная ссылка решает корзину, удаление слитого id снимает только его
// ссылку, победитель удалён раньше проигравшего. Ролью приложения; данные выдуманные.

let sync: SyncDatabase

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_trash_links_test')
})

afterAll(async () => {
  await sync?.stop()
})

type TestEntity = Extract<CopyEntity, 'contact' | 'deal'>

const ENTITIES: { entity: TestEntity; base: number }[] = [
  { entity: 'contact', base: 1000 },
  { entity: 'deal', base: 2000 },
]

/** Новая копия в проекте — служебной ролью. */
function createCopy(entity: TestEntity, project: SyncProject): Promise<string> {
  return entity === 'contact' ? sync.createContact(project) : sync.createDeal(project)
}

const inProject = <T>(project: SyncProject, fn: (trx: Transaction<Database>) => Promise<T>) =>
  withSyncProject(sync.appDb, project.id, fn)

/** Ссылка id Pipedrive на копию — своей транзакцией (позже всех прежних ссылок). */
const linkTo = (entity: TestEntity, project: SyncProject, id: string, pipedriveId: number) =>
  inProject(project, (trx) => relink(trx, entity, id, pipedriveId))

/** id Pipedrive → копия по ссылкам проекта — служебной ролью; ссылки нет — ключа нет. */
async function linksOf(entity: TestEntity, project: SyncProject, pipedriveIds: number[]) {
  const rows = await sync.owner
    .selectFrom('external_link')
    .select(['external_id', 'entity_id'])
    .where('project_id', '=', project.id)
    .where('entity_type', '=', entity)
    .where('source', '=', 'pipedrive')
    .where('external_id', 'in', pipedriveIds.map(String))
    .orderBy('external_id')
    .execute()
  return Object.fromEntries(rows.map((r) => [r.external_id, r.entity_id]))
}

/** Копия в корзине — служебной ролью. */
async function isTrashed(entity: TestEntity, id: string): Promise<boolean> {
  const row = await sync.owner
    .selectFrom(entity)
    .select('deleted_at')
    .where('id', '=', id)
    .executeTakeFirstOrThrow()
  return row.deleted_at !== null
}

/** Основной id Pipedrive копии (номер в карточке). */
const primaryOf = (entity: TestEntity, project: SyncProject, id: string) =>
  inProject(project, async (trx) => (await pipedriveIds(trx, entity, [id])).get(id))

/**
 * Удаление id Pipedrive в проекте по правилам trash-links.ts (как trashLinked контактов и
 * retireCopy сделок): не основной id — снимается его ссылка; основной — копия в корзину,
 * ссылки перенесённых id снимаются.
 */
function deleteIn(entity: TestEntity, project: SyncProject, pipedriveId: number) {
  return inProject(project, async (trx) => {
    const id = await findLinked(trx, entity, pipedriveId)
    if (id === null) return 'no-link'
    if (await unlinkMerged(trx, entity, id, pipedriveId)) return 'unlinked'
    const moved = await trashRow(trx, entity, id)
    await unlinkAbsorbed(trx, entity, id, pipedriveId)
    return moved ? 'trashed' : 'already-trashed'
  })
}

/** Шаги объединения без своих действий сущности: копия — строка таблицы по ссылке. */
function plainSteps(entity: TestEntity): MergeSteps<{ id: string }> {
  return {
    entity,
    row: async (trx, pipedriveId) => {
      const id = await findLinked(trx, entity, pipedriveId)
      if (id === null) return null
      const row = await trx.selectFrom(entity).select('id').where('id', '=', id).executeTakeFirst()
      return row ?? null
    },
  }
}

const merge = (entity: TestEntity, loser: number, winner: number) =>
  mergeLinkedCopies(sync.appDb, plainSteps(entity), loser, winner)

describe.each(ENTITIES)('$entity', ({ entity, base }) => {
  it('основная ссылка решает корзину: удаление перенесённого id снимает только его ссылку', async () => {
    const { a } = sync.projects
    const pdPrimary = base + 1
    const pdMoved = base + 2
    const copy = await createCopy(entity, a)
    await linkTo(entity, a, copy, pdPrimary)
    await linkTo(entity, a, copy, pdMoved)
    // Тот же номер у другой сущности — чужая ссылка, её не трогают.
    const other: TestEntity = entity === 'contact' ? 'deal' : 'contact'
    const stranger = await createCopy(other, a)
    await linkTo(other, a, stranger, pdMoved)
    expect(await primaryOf(entity, a, copy)).toBe(pdPrimary)

    expect(await deleteIn(entity, a, pdMoved)).toBe('unlinked')
    expect(await linksOf(entity, a, [pdPrimary, pdMoved])).toEqual({ [pdPrimary]: copy })
    expect(await linksOf(other, a, [pdMoved])).toEqual({ [pdMoved]: stranger })
    expect(await isTrashed(entity, copy)).toBe(false)

    expect(await deleteIn(entity, a, pdPrimary)).toBe('trashed')
    expect(await isTrashed(entity, copy)).toBe(true)
    // Ссылка удалённого основного id остаётся: очистка корзины сотрёт копию позже.
    expect(await linksOf(entity, a, [pdPrimary])).toEqual({ [pdPrimary]: copy })
    // Уже в корзине — без изменений.
    expect(await inProject(a, (trx) => trashRow(trx, entity, copy))).toBe(false)
  })

  it('ссылки одного времени: основной — меньший номер', async () => {
    const { a } = sync.projects
    const copy = await createCopy(entity, a)
    await linkTo(entity, a, copy, base + 12)
    await linkTo(entity, a, copy, base + 11)
    await sync.owner
      .updateTable('external_link')
      .set({ created_at: sql`'2026-01-01T00:00:00Z'` })
      .where('entity_type', '=', entity)
      .where('entity_id', '=', copy)
      .execute()
    expect(await primaryOf(entity, a, copy)).toBe(base + 11)
    expect(await deleteIn(entity, a, base + 12)).toBe('unlinked')
    expect(await isTrashed(entity, copy)).toBe(false)
  })

  it('удаление основного id снимает ссылки перенесённых в копию id', async () => {
    const { a } = sync.projects
    const copy = await createCopy(entity, a)
    await linkTo(entity, a, copy, base + 21)
    await linkTo(entity, a, copy, base + 22)
    await linkTo(entity, a, copy, base + 23)
    expect(await deleteIn(entity, a, base + 21)).toBe('trashed')
    expect(await linksOf(entity, a, [base + 21, base + 22, base + 23])).toEqual({
      [base + 21]: copy,
    })
    // Перенесённый id удалён позже: ссылки нет, копию он не находит.
    expect(await deleteIn(entity, a, base + 22)).toBe('no-link')
  })

  it('объединение: ссылки проигравшей (и слитых в неё раньше) у победителя, проигравшая в корзине; удаление слитого id не трогает победителя', async () => {
    const { a } = sync.projects
    const winner = await createCopy(entity, a)
    const loser = await createCopy(entity, a)
    const pdWinner = base + 30
    const pdLoser = base + 31
    const pdEarlier = base + 32
    await linkTo(entity, a, winner, pdWinner)
    await linkTo(entity, a, loser, pdLoser)
    await linkTo(entity, a, loser, pdEarlier)

    await merge(entity, pdLoser, pdWinner)
    expect(await linksOf(entity, a, [pdWinner, pdLoser, pdEarlier])).toEqual({
      [pdWinner]: winner,
      [pdLoser]: winner,
      [pdEarlier]: winner,
    })
    expect(await isTrashed(entity, loser)).toBe(true)
    expect(await isTrashed(entity, winner)).toBe(false)
    expect(await primaryOf(entity, a, winner)).toBe(pdWinner)

    // Повтор ничего не меняет.
    await merge(entity, pdLoser, pdWinner)
    expect(await isTrashed(entity, winner)).toBe(false)

    expect(await deleteIn(entity, a, pdLoser)).toBe('unlinked')
    expect(await isTrashed(entity, winner)).toBe(false)
    expect(await linksOf(entity, a, [pdWinner, pdLoser, pdEarlier])).toEqual({
      [pdWinner]: winner,
      [pdEarlier]: winner,
    })
  })

  it('победитель удалён раньше проигравшего: копия в корзине, удаление проигравшего её не находит', async () => {
    const { a } = sync.projects
    const winner = await createCopy(entity, a)
    const loser = await createCopy(entity, a)
    await linkTo(entity, a, winner, base + 40)
    await linkTo(entity, a, loser, base + 41)
    await merge(entity, base + 41, base + 40)

    expect(await deleteIn(entity, a, base + 40)).toBe('trashed')
    expect(await isTrashed(entity, winner)).toBe(true)
    expect(await deleteIn(entity, a, base + 41)).toBe('no-link')
    // Победителя восстановили в Pipedrive: его ссылка ведёт на копию, проигравшего — нет.
    expect(await linksOf(entity, a, [base + 40, base + 41])).toEqual({ [base + 40]: winner })
  })

  it('копии победителя нет: копия проигравшей становится его копией, основной id — победитель', async () => {
    const { a } = sync.projects
    const loser = await createCopy(entity, a)
    await linkTo(entity, a, loser, base + 51)
    await linkTo(entity, a, loser, base + 52)
    await merge(entity, base + 51, base + 50)
    expect(await linksOf(entity, a, [base + 50, base + 51, base + 52])).toEqual({
      [base + 50]: loser,
      [base + 51]: loser,
      [base + 52]: loser,
    })
    expect(await isTrashed(entity, loser)).toBe(false)
    expect(await primaryOf(entity, a, loser)).toBe(base + 50)

    // Удаление проигравшего — только его ссылка; победителя — копия в корзину.
    expect(await deleteIn(entity, a, base + 51)).toBe('unlinked')
    expect(await isTrashed(entity, loser)).toBe(false)
    expect(await deleteIn(entity, a, base + 50)).toBe('trashed')
    expect(await isTrashed(entity, loser)).toBe(true)
    expect(await linksOf(entity, a, [base + 50, base + 51, base + 52])).toEqual({
      [base + 50]: loser,
    })
  })

  it('копии победителя нет, победитель удалён раньше проигравшего — копия в корзине, ссылка проигравшего снята', async () => {
    const { a } = sync.projects
    const loser = await createCopy(entity, a)
    await linkTo(entity, a, loser, base + 61)
    await merge(entity, base + 61, base + 60)
    expect(await deleteIn(entity, a, base + 60)).toBe('trashed')
    expect(await deleteIn(entity, a, base + 61)).toBe('no-link')
    expect(await isTrashed(entity, loser)).toBe(true)
  })

  it('копию проигравшей стёрла очистка корзины: её ссылка переходит победителю', async () => {
    const { a } = sync.projects
    const winner = await createCopy(entity, a)
    const loser = await createCopy(entity, a)
    await linkTo(entity, a, winner, base + 70)
    await linkTo(entity, a, loser, base + 71)
    await sync.owner.deleteFrom(entity).where('id', '=', loser).execute()
    await merge(entity, base + 71, base + 70)
    expect(await linksOf(entity, a, [base + 70, base + 71])).toEqual({
      [base + 70]: winner,
      [base + 71]: winner,
    })
    expect(await primaryOf(entity, a, winner)).toBe(base + 70)
  })

  it('шаги сущности: до проверки ссылки — в каждом проекте, после транзакции — только там, где ссылка была', async () => {
    const { a, b } = sync.projects
    const winner = await createCopy(entity, a)
    const loser = await createCopy(entity, a)
    await linkTo(entity, a, winner, base + 80)
    await linkTo(entity, a, loser, base + 81)
    const calls: string[] = []
    const project = async (trx: Transaction<Database>) =>
      (await sql<{ id: string }>`select current_setting('app.project_id') as id`.execute(trx))
        .rows[0]?.id
    const steps: MergeSteps<{ id: string }> = {
      ...plainSteps(entity),
      beforeLinkCheck: async (trx, pd) => {
        calls.push(`before-link:${await project(trx)}:${pd}`)
      },
      beforeTrash: async (_trx, l, w) => {
        calls.push(
          `before-trash:${l.id === loser}:${w.id === winner}:${await isTrashed(entity, l.id)}`,
        )
      },
      afterTrash: async (trx, l) => {
        // Корзина уже в транзакции проекта: видна этой транзакцией.
        const row = await trx
          .selectFrom(entity)
          .select('deleted_at')
          .where('id', '=', l.id)
          .executeTakeFirstOrThrow()
        calls.push(`after-trash:${row.deleted_at !== null}`)
      },
      afterProject: async (projectId) => {
        calls.push(`after-project:${projectId}`)
      },
    }
    await mergeLinkedCopies(sync.appDb, steps, base + 81, base + 80)
    expect(new Set(calls)).toEqual(
      new Set([
        `before-link:${a.id}:${base + 81}`,
        `before-link:${b.id}:${base + 81}`,
        'before-trash:true:true:false',
        'after-trash:true',
        `after-project:${a.id}`,
      ]),
    )
    expect(calls).toHaveLength(5)

    // Проигравший и победитель — один id: ничего не делается.
    calls.length = 0
    await mergeLinkedCopies(sync.appDb, steps, base + 80, base + 80)
    expect(calls).toEqual([])
  })

  it('linkedCopies — проекты, где у id Pipedrive есть ссылка', async () => {
    const { a, b } = sync.projects
    const inA = await createCopy(entity, a)
    const inB = await createCopy(entity, b)
    await linkTo(entity, a, inA, base + 90)
    await linkTo(entity, b, inB, base + 90)
    await linkTo(entity, b, inB, base + 91)
    expect(await linkedCopies(sync.appDb, entity, base + 90)).toEqual(
      new Map([
        [a.id, inA],
        [b.id, inB],
      ]),
    )
    expect(await linkedCopies(sync.appDb, entity, base + 91)).toEqual(new Map([[b.id, inB]]))
  })
})
