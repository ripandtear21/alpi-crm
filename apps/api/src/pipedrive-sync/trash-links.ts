import { type Database, withProject } from '@alpi/db'
import { type ExpressionBuilder, type Kysely, sql, type Transaction } from 'kysely'
import { pipedriveIds } from '../contacts/contacts.ts'
import { OUT_OF_TRASH, trashedBySomeone } from '../trash/mark.ts'
import { applySourceTimes, withSyncProject } from './context.ts'
import { findLinked, PIPEDRIVE_SOURCE, relink } from './links.ts'
import { isNewer, sameTime } from './pd-schema.ts'

// Ссылки и корзина копий Pipedrive: удаление и объединение (тикет crm-pipedrive-sync/29; правила —
// тикеты 09 и 11, spec.md, «Конфликты»). Общее у организаций, контактов и сделок; тикеты 12, 13,
// 14 берут отсюда.
//
// - У копии может быть несколько id Pipedrive: объединение переводит на копию победителя ссылки
//   проигравшей. Основной id — тот, чей номер показывает карточка (`pipedriveIds`, тикет 03:
//   самая ранняя ссылка по `created_at`, при равенстве — меньший номер).
// - Корзину решает основной id. Удалён перенесённый id — снимается только его ссылка
//   (unlinkMerged), копия жива. Удалён основной — копия в корзину, ссылки перенесённых в неё id
//   снимаются (unlinkAbsorbed): иначе после восстановления основного id в Pipedrive удаление
//   проигравшего нашло бы ту же копию по старой ссылке.
// - Объединение без копии победителя в проекте: копия проигравшей становится копией победителя,
//   и основным id становится победитель (promoteWinner).
// - Всё — в транзакции проекта (`withSyncProject`), ссылки под RLS.

/** Сущности CRM, копии которых синхронизация кладёт в корзину и объединяет. */
export type CopyEntity = 'organization' | 'contact' | 'deal'

/**
 * id всех проектов по порядку (`only` — только из этого набора). Ссылки и проблемы под RLS,
 * поэтому каждый проект читается в своей транзакции.
 *
 * `only` — проекты, где удаление и объединение из Pipedrive кладут в корзину и переносят: опрос и
 * сверка передают проекты зеркала (тикет 16). Проект вне зеркала (например, после дня перехода)
 * они не трогают, даже если в нём остались ссылки Pipedrive.
 */
export async function projectIds(
  db: Kysely<Database>,
  only?: ReadonlySet<string>,
): Promise<string[]> {
  // shortcut: проекты, ссылки и проблемы читаются на каждую запись (по транзакции на проект),
  // when первичная загрузка (тикет 15) упрётся во время — читать ссылки один раз на проход.
  const rows = await db.selectFrom('project').select('id').orderBy('id').execute()
  return rows.map((r) => r.id).filter((id) => only === undefined || only.has(id))
}

/**
 * Проекты, где у записи Pipedrive `pipedriveId` есть ссылка (копия могла уйти из базы очисткой
 * корзины — ссылка остаётся), по порядку.
 */
export async function projectsWithLink(
  db: Kysely<Database>,
  entity: CopyEntity,
  pipedriveId: number,
): Promise<string[]> {
  const projects: string[] = []
  for (const id of await projectIds(db)) {
    const linked = await withProject(db, id, (trx) => findLinked(trx, entity, pipedriveId))
    if (linked !== null) projects.push(id)
  }
  return projects
}

/** Что нужно знать о копии записи в проекте, чтобы решить, где ей быть. */
interface CopyState {
  updated_at: Date | string
  deleted_at: Date | string | null
  deleted_by: string | null
  deleted_by_api_key_id: string | null
}

/**
 * Эту же версию задачи или заметки (или более новую) пользователь CRM удалил, и живой копии этой
 * версии нет ни в проекте, куда она идёт (`own`), ни в других. Переезд сделки в другой проект такую
 * запись не возвращает: ни из корзины, ни новой копией. Вернёт её только более новая версия из
 * Pipedrive; с этого момента она жива, хотя прежняя копия и осталась в корзине пользователя с той же
 * версией (retireIn). Корзину синхронизации выдаёт пустой автор (trashRow).
 */
export function deletedByUser(
  own: CopyState | null,
  others: readonly (CopyState | null)[],
  version: Date,
): boolean {
  if (own?.deleted_at === null) return false
  const same = [own, ...others].filter(
    (copy) => copy !== null && new Date(copy.updated_at).getTime() >= version.getTime(),
  )
  return (
    !same.some((copy) => copy?.deleted_at === null) &&
    same.some((copy) => copy !== null && trashedBySomeone(copy))
  )
}

/**
 * Копию `entity` из `table` убрала в корзину сама синхронизация. Пустого автора (trash/mark.ts) мало: у
 * удалённых ключом API до миграции 0086 он тоже пуст. Но любое удаление в CRM — своё, массовое, вместе с
 * контактом — пишет в журнал `deletedAt` со временем корзины, а синхронизация в журнал не пишет
 * (withSyncProject). В журнале — миллисекунды, поэтому время сравнивается с запасом. Слитая с другой в
 * CRM — не она (организации и задачи в CRM не сливаются).
 */
export const trashedBySync = (entity: CopyEntity | 'task', table: string) => {
  const column = (name: string) => sql.ref(`${table}.${name}`)
  const merged =
    entity === 'organization' || entity === 'task'
      ? sql``
      : sql`and ${column('merged_into_id')} is null`
  return sql<boolean>`(${column('deleted_at')} is not null and ${column('deleted_by')} is null
    and ${column('deleted_by_api_key_id')} is null
    ${merged}
    and not exists (
      select 1 from change_log c
      where c.project_id = ${column('project_id')} and c.entity_type = ${entity}
        and c.entity_id = ${column('id')} and c.field = 'deletedAt' and c.source is null
        and abs(extract(epoch from (c.after #>> '{}')::timestamptz - ${column('deleted_at')})) < 0.002
    ))`
}

/**
 * Проект, где запись уже лежит: по копиям `seen` — живой, без неё любой; копий нет — null. Там остаётся
 * задача или заметка, чьё место не подтверждено (homeProject, contacts.ts).
 */
export function currentProject(
  seen: readonly { projectId: string; row: Pick<CopyState, 'deleted_at'> | null }[],
): string | null {
  const written = seen.filter((s) => s.row !== null)
  return (written.find((s) => s.row?.deleted_at === null) ?? written[0])?.projectId ?? null
}

/**
 * Живая копия задачи или заметки новее версии `version` — самая поздняя из `seen`: её правили в CRM или
 * версия опоздала. Место и содержимое записи решает она, а не версия (тикет 41); такой нет — null.
 */
export function latestCopy<Row extends Pick<CopyState, 'updated_at' | 'deleted_at'>>(
  seen: readonly { projectId: string; row: Row | null }[],
  version: Date,
): { projectId: string; row: Row } | null {
  let latest: { projectId: string; row: Row } | null = null
  for (const { projectId, row } of seen) {
    if (row === null || row.deleted_at !== null) continue
    const than = latest?.row.updated_at ?? version
    if (isNewer(new Date(row.updated_at), than)) latest = { projectId, row }
  }
  return latest
}

/** Копия есть, и она в корзине. */
export const inTrash = (row: Pick<CopyState, 'deleted_at'> | null): boolean =>
  row !== null && row.deleted_at !== null

/**
 * Копия `latest` (latestCopy) уже в проекте своей живой сделки, других живых копий и открытых проблем
 * записи нет: переносить и доделывать нечего.
 */
export const atHome = <Row extends Pick<CopyState, 'deleted_at'> & { deal_live: boolean }>(
  seen: readonly { projectId: string; row: Row | null; issues: boolean }[],
  latest: { projectId: string; row: Row },
): boolean =>
  latest.row.deal_live &&
  seen.every(
    ({ projectId, row, issues }) =>
      !issues && (projectId === latest.projectId || row === null || inTrash(row)),
  )

/** Что решает, вернёт ли запись Pipedrive копию из корзины (comesBack). */
export interface ReturnContext {
  /** Списки прочитаны из Pipedrive только что (LoadContext.fresh). */
  fresh?: boolean
  /** id записей, которые этот проход прочитал по id (LoadContext.confirmed). */
  confirmed?: ReadonlySet<number>
}

/**
 * Возвращает ли запись `pipedriveId` версии `version` копию `row` из корзины: её убрала синхронизация, а
 * Pipedrive отдаёт запись той же версией. Более старой версией — только прочитанная сейчас по id: в
 * списке это могло быть опоздавшее чтение, а архив загрузки не возвращает никакой (`fresh`).
 * `pipedriveId` null — запись по id не читается (лид).
 */
export const comesBack = (
  { fresh, confirmed }: ReturnContext,
  row: { trashed_by_sync: boolean; updated_at: Date | string } | null,
  pipedriveId: number | null,
  version: Date,
): boolean =>
  fresh === true &&
  row?.trashed_by_sync === true &&
  (sameTime(version, row.updated_at) ||
    (pipedriveId !== null && confirmed?.has(pipedriveId) === true))

/**
 * Копия `id`, которую сейчас вернёт версия `version`, до корзины была правлена в CRM позже этой версии:
 * тогда из корзины она выходит как есть, со временем своей правки, — старая версия Pipedrive правку не
 * затирает, как не затёрла бы у живой копии. Возвращает, вышла ли. Правка — строка истории с автором:
 * человек, ключ API или источник регистраций. Строка без автора — системная (стёрли организацию или
 * контакт записи, trash/purgers.ts): данных версии Pipedrive она не отменяет (тикет 41).
 */
export async function restoreEdited(
  trx: Transaction<Database>,
  entity: CopyEntity,
  id: string,
  version: Date,
): Promise<boolean> {
  const { rows } = await sql<{ at: Date | null }>`
    select max(occurred_at) as at from change_log
    where entity_type = ${entity} and entity_id = ${id}::uuid and source is null
      and field <> 'deletedAt' and occurred_at > ${version}
      and num_nonnulls(actor_id, actor_api_key_id, actor_intake_source_id) > 0
  `.execute(trx)
  const at = rows[0]?.at
  if (!at) return false
  await trx.updateTable(entity).set(OUT_OF_TRASH).where('id', '=', id).execute()
  await applySourceTimes(trx, entity, id, { updated_at: at })
  return true
}

/** Ссылки Pipedrive копии `id`, кроме ссылки `pipedriveId`: отбор `external_link`. */
function otherLinks(entity: CopyEntity, id: string, pipedriveId: number) {
  return (eb: ExpressionBuilder<Database, 'external_link'>) =>
    eb.and([
      eb('entity_type', '=', entity),
      eb('source', '=', PIPEDRIVE_SOURCE),
      eb('entity_id', '=', id),
      eb('external_id', '<>', String(pipedriveId)),
    ])
}

/** Другие id Pipedrive копии `id` (после объединения у неё их несколько). */
export async function otherPipedriveIds(
  trx: Transaction<Database>,
  entity: CopyEntity,
  id: string,
  pipedriveId: number,
): Promise<string[]> {
  const rows = await trx
    .selectFrom('external_link')
    .select('external_id')
    .where(otherLinks(entity, id, pipedriveId))
    .execute()
  return rows.map((r) => r.external_id)
}

/** Снимает ссылку id Pipedrive в проекте транзакции; копия остаётся. */
async function unlink(trx: Transaction<Database>, entity: CopyEntity, pipedriveId: number) {
  await trx
    .deleteFrom('external_link')
    .where('entity_type', '=', entity)
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('external_id', '=', String(pipedriveId))
    .execute()
}

/**
 * id Pipedrive удалён. Если он не основной id копии `id` (перенесённый: проигравший при
 * объединении), снимается только его ссылка — копию держит основной id. Удаление основного
 * кладёт копию в корзину (это делает вызывающий), перенесённые ссылки её не спасают.
 * Возвращает, снята ли только ссылка.
 */
export async function unlinkMerged(
  trx: Transaction<Database>,
  entity: CopyEntity,
  id: string,
  pipedriveId: number,
): Promise<boolean> {
  const primary = (await pipedriveIds(trx, entity, [id])).get(id)
  if (primary === undefined || primary === pipedriveId) return false
  await unlink(trx, entity, pipedriveId)
  return true
}

/**
 * Удалён основной id `pipedriveId` копии `id`: снимаются ссылки перенесённых в неё id. Иначе
 * после восстановления основного id в Pipedrive удаление проигравшего нашло бы ту же копию по
 * старой ссылке.
 */
export async function unlinkAbsorbed(
  trx: Transaction<Database>,
  entity: CopyEntity,
  id: string,
  pipedriveId: number,
) {
  await trx
    .deleteFrom('external_link')
    .where(otherLinks(entity, id, pipedriveId))
    .execute()
}

/**
 * Копия — в корзину (без автора: удалила синхронизация). Уже в корзине — без изменений.
 * Возвращает, ушла ли копия в корзину сейчас. Задачи (тикет 13), заметки (тикет 14) и файлы
 * (тикет 41) не объединяются, но в корзину уходят так же.
 */
export async function trashRow(
  trx: Transaction<Database>,
  entity: CopyEntity | 'task' | 'note' | 'file',
  id: string,
): Promise<boolean> {
  const result = await trx
    .updateTable(entity)
    .set({ deleted_at: sql`now()`, deleted_by: null })
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return Number(result.numUpdatedRows) > 0
}

/**
 * Удалён id Pipedrive `pipedriveId` копии `id`, без проверки версии: не основной id —
 * снимается только его ссылка (`unlinked`); основной — копия в корзину и ссылки перенесённых в
 * неё id снимаются: `trashed` — ушла в корзину сейчас, `unchanged` — уже была там. Удаление со
 * своей проверкой версии или шагами между (deletedInPipedrive в contacts.ts, retireCopy в
 * deals.ts) собирает те же шаги само.
 */
export async function trashOrUnlink(
  trx: Transaction<Database>,
  entity: CopyEntity,
  id: string,
  pipedriveId: number,
): Promise<'unlinked' | 'trashed' | 'unchanged'> {
  if (await unlinkMerged(trx, entity, id, pipedriveId)) return 'unlinked'
  const moved = await trashRow(trx, entity, id)
  await unlinkAbsorbed(trx, entity, id, pipedriveId)
  return moved ? 'trashed' : 'unchanged'
}

/**
 * Объединение без копии победителя в проекте: копия проигравшей `id` становится копией
 * победителя `winnerPipedriveId` (его ссылка на неё), и основным id становится победитель — его
 * номер в карточке (`pipedriveIds`) и его удаление кладёт копию в корзину. Ссылки проигравшей
 * (и слитых в неё раньше) — позже ссылки победителя: `clock_timestamp()` позже `now()` вставки,
 * как в relink (links.ts).
 */
export async function promoteWinner(
  trx: Transaction<Database>,
  entity: CopyEntity,
  id: string,
  winnerPipedriveId: number,
) {
  await relink(trx, entity, id, winnerPipedriveId)
  await trx
    .updateTable('external_link')
    .set({ created_at: sql`clock_timestamp()`, updated_at: sql`clock_timestamp()` })
    .where(otherLinks(entity, id, winnerPipedriveId))
    .execute()
}

/** Шаги объединения, свои у сущности (mergeLinkedCopies). */
export interface MergeSteps<Row extends { id: string }> {
  entity: CopyEntity
  /** Копия по ссылке в проекте транзакции, под блокировкой; null — ссылки нет или запись стёрта. */
  row(trx: Transaction<Database>, pipedriveId: number): Promise<Row | null>
  /** В каждом проекте, до проверки ссылки проигравшей (сделка: закрыть её проблемы). */
  beforeLinkCheck?(trx: Transaction<Database>, loserPipedriveId: number): Promise<void>
  /**
   * Копия проигравшей поглощена копией победителя: ссылки уже переведены, до корзины. Может
   * быть undefined: шаг выбирается по сущности (организации переводят контакты).
   */
  beforeTrash?: ((trx: Transaction<Database>, loser: Row, winner: Row) => Promise<void>) | undefined
  /** Копия проигравшей поглощена и уже в корзине. */
  afterTrash?(trx: Transaction<Database>, loser: Row, winner: Row): Promise<void>
  /** После транзакции проекта, где была ссылка проигравшей (проблемы — своими транзакциями). */
  afterProject?(projectId: string): Promise<void>
}

/**
 * Объединение в Pipedrive (`merged_to_id`; тикет 16): в каждом проекте со ссылкой проигравшей
 * `loserPipedriveId` — своя транзакция `withSyncProject`:
 * - есть копии обоих — ссылки проигравшей (и id, слитые в неё раньше) переводятся на копию
 *   победителя `winnerPipedriveId`, проигравшая — в корзину;
 * - копии проигравшей нет (её стёрла очистка корзины) — её ссылка переходит победителю;
 * - копии победителя нет — копия проигравшей становится его копией и остаётся живой
 *   (promoteWinner): её сделки и заметки в проекте не теряются.
 * Повтор ничего не меняет: ссылка проигравшей уже ведёт на копию победителя. `projects` — только
 * эти проекты (опрос и сверка — проекты зеркала, projectIds).
 */
export async function mergeLinkedCopies<Row extends { id: string }>(
  db: Kysely<Database>,
  steps: MergeSteps<Row>,
  loserPipedriveId: number,
  winnerPipedriveId: number,
  projects?: ReadonlySet<string>,
): Promise<void> {
  if (loserPipedriveId === winnerPipedriveId) return
  const { entity } = steps
  for (const projectId of await projectIds(db, projects)) {
    const linked = await withSyncProject(db, projectId, async (trx) => {
      await steps.beforeLinkCheck?.(trx, loserPipedriveId)
      if ((await findLinked(trx, entity, loserPipedriveId)) === null) return false
      const loser = await steps.row(trx, loserPipedriveId)
      const winner = await steps.row(trx, winnerPipedriveId)
      if (winner && loser && winner.id !== loser.id) {
        const absorbed = await otherPipedriveIds(trx, entity, loser.id, loserPipedriveId)
        for (const pdId of [String(loserPipedriveId), ...absorbed]) {
          await relink(trx, entity, winner.id, pdId)
        }
        await steps.beforeTrash?.(trx, loser, winner)
        await trashRow(trx, entity, loser.id)
        await steps.afterTrash?.(trx, loser, winner)
      } else if (winner && !loser) {
        // Копию проигравшей уже стёрла очистка корзины: ссылка — победителю.
        await relink(trx, entity, winner.id, loserPipedriveId)
      } else if (loser && !winner) {
        await promoteWinner(trx, entity, loser.id, winnerPipedriveId)
      }
      return true
    })
    if (linked) await steps.afterProject?.(projectId)
  }
}
