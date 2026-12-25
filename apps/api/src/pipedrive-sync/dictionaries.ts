import { type Database, withProject } from '@alpi/db'
import { roundDecimal, TASK_TYPE_ICONS } from '@alpi/shared'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { projectCurrencies } from '../currencies/store.ts'
import type { PipedriveSyncClient } from '../pipedrive-filters/client.ts'
import { type PriceEntry, writePrices } from '../products/prices.ts'
import { withSyncProject } from './context.ts'
import {
  currentProject,
  findLinked,
  link,
  linkedIds,
  type PipedriveIssue,
  raiseIssue,
  relink,
  resolveIssue,
} from './links.ts'
import { parse, pipedriveIdSchema } from './pd-schema.ts'
import { listRoutes, type PipedriveRoute } from './routes.ts'

// Справочники 1:1 из Pipedrive (тикет crm-pipedrive-sync/07; spec.md, «Запись»; ADR 0008): воронки
// и этапы, причины проигрыша, типы задач, каталог товаров. Пишутся в проекты маршрутов
// (routes.ts) через withSyncProject ролью приложения; событий CRM и журнала нет. Повтор находит
// запись по ссылке Pipedrive (links.ts) и обновляет её: переименование в Pipedrive —
// переименование в CRM, сделки этапа остаются на месте.
//
// - Воронка — в проект своего маршрута, с кодом маршрута; воронка без маршрута в CRM не
//   создаётся, и проблема NO_ROUTE здесь не поднимается: её поднимают сделки (тикет 11).
//   Пустые воронки — архивные (решение владельца 2026-12-04 по В1), если известны сделки.
// - Этап — в воронку CRM своей воронки, в порядке Pipedrive; срок неактивности («гниение»
//   Pipedrive) — `stage.rotting_days`.
// - Удалённая в Pipedrive воронка — в архив, этап — в корзину CRM (`deleted_at`), если в них нет
//   сделок (и на этап не ссылается правило обязательности поля); иначе — проблема
//   DELETED_IN_USE, запись остаётся.
// - Причина проигрыша — по уникальным текстам `lost_reason` сделок воронок проекта; группа и
//   причина — по префиксам (`splitLostReason`), ссылка — по тексту. Проигрыш без причины так и
//   остаётся без неё (решение владельца 2026-12-24, crm-mvp/spec.md, 13.0.5; тикет 35).
// - Тип задачи — в каждый проект маршрута; отключённый в Pipedrive — архивный.
// - Товар — в каждый проект маршрута (или в выбранные); удалённый в Pipedrive — архивный. Цены — в
//   валютах списка проекта, как в Pipedrive: чего там нет, то стирается (тикет crm-build/39). Архивная
//   валюта годится: это прежние данные, а не выбор. Валюта не из списка не переносится.

/** Группа причин без иерархии. */
export const PIPEDRIVE_LOST_REASON_GROUP = 'Pipedrive'
/** Причина, которую прежняя загрузка придумывала проигрышу без причины (снимает deals.ts). */
export const NO_LOST_REASON = 'Без причини'

/** Проблема: удалённая в Pipedrive воронка или этап ещё нужны CRM (сделки, правила полей). */
export const DELETED_IN_USE = 'DELETED_IN_USE'
/** Проблема: код воронки маршрута в проекте занят воронкой, не связанной с этой. */
export const PIPELINE_CODE_TAKEN = 'PIPELINE_CODE_TAKEN'
/** Проблема: название типа задачи из Pipedrive занято другим активным типом проекта. */
export const TASK_TYPE_NAME_TAKEN = 'TASK_TYPE_NAME_TAKEN'

const OWN_ISSUE_CODES = [DELETED_IN_USE, PIPELINE_CODE_TAKEN, TASK_TYPE_NAME_TAKEN]

/** Длина названий: воронка, этап, группа и причина, тип задачи — 80 (0008, 0036), товар — 200. */
const NAME_MAX = 80
const PRODUCT_NAME_MAX = 200
/** Срок неактивности этапа — 1…3650 дней (0039, `stage_rotting_days_range`). */
const ROTTING_DAYS_MIN = 1
const ROTTING_DAYS_MAX = 3650
/** Значок типа задачи, если `icon_key` Pipedrive нет среди TASK_TYPE_ICONS. */
const FALLBACK_ICON = 'task'

// Записи Pipedrive: только нужные поля, остальное отбрасывается. id — целое от 1
// (pipedriveIdSchema, pd-schema.ts): в ссылку оно идёт канонической десятичной строкой.
const orderNr = z.number().int().nullish()

const pipelineSchema = z.object({
  id: pipedriveIdSchema,
  name: z.string(),
  order_nr: orderNr,
  is_deleted: z.boolean().nullish(),
})
const stageSchema = z.object({
  id: pipedriveIdSchema,
  pipeline_id: pipedriveIdSchema,
  name: z.string(),
  order_nr: orderNr,
  is_deleted: z.boolean().nullish(),
  is_deal_rot_enabled: z.boolean().nullish(),
  days_to_rotten: z.number().nullish(),
})
const activityTypeSchema = z.object({
  id: pipedriveIdSchema,
  name: z.string(),
  icon_key: z.string().nullish(),
  active_flag: z.boolean(),
  order_nr: orderNr,
})
const productSchema = z.object({
  id: pipedriveIdSchema,
  name: z.string(),
  is_deleted: z.boolean().nullish(),
  prices: z.array(z.object({ currency: z.string(), price: z.number().nullish() })).nullish(),
})
const dealSchema = z.object({
  pipeline_id: pipedriveIdSchema,
  lost_reason: z.string().nullish(),
})

export type PdPipeline = z.infer<typeof pipelineSchema>
export type PdStage = z.infer<typeof stageSchema>
export type PdActivityType = z.infer<typeof activityTypeSchema>
export type PdProduct = z.infer<typeof productSchema>
export type PdDealSummary = z.infer<typeof dealSchema>

/** Справочники Pipedrive как пришли из API или архива (тикет 15). */
export interface DictionariesSource {
  pipelines: unknown[]
  stages: unknown[]
  activityTypes: unknown[]
  products: unknown[]
}

/** Разбирает записи списка; запись не той формы — ошибка с сущностью и номером, без данных. */
function parseAll<T>(schema: z.ZodType<T>, entity: string, items: Iterable<unknown>): T[] {
  const out: T[] = []
  let index = 0
  for (const item of items) {
    out.push(parse(schema, `${entity} №${index}`, item))
    index += 1
  }
  return out
}

/** Справочники из Pipedrive: воронки, этапы, товары — v2 по курсору, типы задач — v1. */
export async function fetchDictionaries(
  client: Pick<PipedriveSyncClient, 'get' | 'getAllCursor'>,
): Promise<DictionariesSource> {
  async function all(path: string): Promise<unknown[]> {
    const items: unknown[] = []
    for await (const page of client.getAllCursor(path)) items.push(...page)
    return items
  }
  const activityTypes = await client.get('/v1/activityTypes')
  return {
    pipelines: await all('/api/v2/pipelines'),
    stages: await all('/api/v2/stages'),
    activityTypes: Array.isArray(activityTypes) ? activityTypes : [],
    products: await all('/api/v2/products'),
  }
}

/** Название без пробелов по краям, не длиннее `max`; пустое — `fallback`. */
function fitName(name: string, max: number, fallback: string): string {
  const trimmed = name.trim()
  return (trimmed === '' ? fallback : trimmed).slice(0, max).trimEnd()
}

/** Срок неактивности этапа Pipedrive в `stage.rotting_days`; выключен или вне 1…3650 — null. */
export function rottingDays(stage: Pick<PdStage, 'is_deal_rot_enabled' | 'days_to_rotten'>) {
  const days = stage.days_to_rotten
  if (!stage.is_deal_rot_enabled || days === null || days === undefined) return null
  const whole = Math.trunc(days)
  return whole >= ROTTING_DAYS_MIN && whole <= ROTTING_DAYS_MAX ? whole : null
}

/** Ключ ссылки причины проигрыша — текст причины без пробелов по краям; пустой — причины нет. */
export function lostReasonKey(text: string | null | undefined): string {
  return (text ?? '').trim()
}

/** «АІ 1…6 причина» (А и І — кириллицей или латиницей) и необязательный разделитель. */
const AI_PREFIX = /^[АA][ІI]\s*([1-6])(?![0-9])\s*[|.:,\-–—]*\s*(.+)$/su
/** Первая часть «Франч | группа | причина» — проект, а не группа. */
const FRANCH = 'франч'

/**
 * Группа и причина по тексту причины Pipedrive (crm-mvp/11): «АІ 3 Дорого» — группа «АІ 3»,
 * причина «Дорого»; «Франч | Ціна | Дорого» — группа «Ціна», причина «Дорого»; иначе «a | b | c»
 * — группа «a | b», причина «c»; без префикса — группа «Pipedrive», причина — весь текст.
 */
export function splitLostReason(text: string): { group: string; reason: string } {
  const key = lostReasonKey(text)
  const fit = (s: string) => fitName(s, NAME_MAX, PIPEDRIVE_LOST_REASON_GROUP)
  const ai = AI_PREFIX.exec(key)
  if (ai) return { group: `АІ ${ai[1]}`, reason: fit(ai[2] ?? '') }
  const parts = key
    .split('|')
    .map((p) => p.trim())
    .filter((p) => p !== '')
  if (parts.length >= 2) {
    const reason = parts.pop() ?? ''
    if (parts.length >= 2 && parts[0]?.toLowerCase() === FRANCH) parts.shift()
    return { group: fit(parts.join(' | ')), reason: fit(reason) }
  }
  return { group: PIPEDRIVE_LOST_REASON_GROUP, reason: fit(key) }
}

/** Проблема прохода: ключ без названий, только сущность, id Pipedrive и код. */
type DictionaryIssue = Omit<PipedriveIssue, 'projectId'>

interface ProjectPass {
  trx: Transaction<Database>
  issues: DictionaryIssue[]
}

/** Есть ли у воронки или этапа CRM сделки (с архивом и корзиной) или правила полей этапа. */
async function inUse(trx: Transaction<Database>, kind: 'pipeline' | 'stage', id: string) {
  const column = kind === 'pipeline' ? 'pipeline_id' : 'stage_id'
  const deal = await trx
    .selectFrom('deal')
    .select('id')
    .where(column, '=', id)
    .limit(1)
    .executeTakeFirst()
  if (deal) return true
  if (kind === 'pipeline') return false
  for (const table of ['field_required_stage', 'system_field_required_stage'] as const) {
    const rule = await trx
      .selectFrom(table)
      .select('stage_id')
      .where('stage_id', '=', id)
      .limit(1)
      .executeTakeFirst()
    if (rule) return true
  }
  return false
}

/** Удалённая в Pipedrive воронка — в архив, этап — в корзину; нужна CRM — проблема. */
async function removeDeleted(
  pass: ProjectPass,
  kind: 'pipeline' | 'stage',
  id: string,
  pdId: string,
): Promise<void> {
  if (await inUse(pass.trx, kind, id)) {
    pass.issues.push({ entity: kind, pipedriveId: pdId, code: DELETED_IN_USE, blocking: false })
    return
  }
  if (kind === 'pipeline') {
    await pass.trx
      .updateTable('pipeline')
      .set({ archived_at: sql`coalesce(archived_at, now())`, updated_at: sql`now()` })
      .where('id', '=', id)
      .where('archived_at', 'is', null)
      .execute()
  } else {
    await pass.trx
      .updateTable('stage')
      .set({ deleted_at: sql`now()`, updated_at: sql`now()` })
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .execute()
  }
}

export interface PipelinesInput {
  /** Маршруты этого проекта. */
  routes: PipedriveRoute[]
  pipelines: PdPipeline[]
  stages: PdStage[]
  /** Воронки Pipedrive со сделками; задано — остальные воронки архивные (В1), нет — архив не трогаем. */
  pipelinesWithDeals?: ReadonlySet<number>
}

/** Воронки и этапы маршрутов проекта транзакции. Возвращает число записанных воронок и этапов. */
async function syncPipelines(pass: ProjectPass, input: PipelinesInput) {
  const { trx } = pass
  const live = new Map(input.pipelines.filter((p) => !p.is_deleted).map((p) => [p.id, p]))
  let pipelines = 0
  let stages = 0

  // Удалённые в Pipedrive воронки, уже связанные в проекте.
  for (const [pdId, id] of await linkedIds(trx, 'pipeline')) {
    if (!live.has(Number(pdId))) await removeDeleted(pass, 'pipeline', id, pdId)
  }

  const linkedStages = await linkedIds(trx, 'stage')
  for (const route of input.routes) {
    const pd = live.get(route.pipedrivePipelineId)
    if (!pd) continue
    let pipelineId = await findLinked(trx, 'pipeline', pd.id)
    const holder = await trx
      .selectFrom('pipeline')
      .select('id')
      .where('code', '=', route.pipelineCode)
      .executeTakeFirst()
    if (holder && holder.id !== pipelineId) {
      pass.issues.push({
        entity: 'pipeline',
        pipedriveId: pd.id,
        code: PIPELINE_CODE_TAKEN,
        blocking: true,
      })
      continue
    }
    const name = fitName(pd.name, NAME_MAX, `Pipedrive ${pd.id}`)
    const position = pd.order_nr ?? 0
    const archived = input.pipelinesWithDeals && !input.pipelinesWithDeals.has(pd.id)
    if (pipelineId === null) {
      const row = await trx
        .insertInto('pipeline')
        .values({
          project_id: currentProject,
          code: route.pipelineCode,
          name,
          position,
          archived_at: archived ? sql`now()` : null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      pipelineId = row.id
      await link(trx, 'pipeline', pipelineId, pd.id)
    } else {
      await trx
        .updateTable('pipeline')
        .set({
          code: route.pipelineCode,
          name,
          position,
          ...(archived === undefined
            ? {}
            : { archived_at: archived ? sql`coalesce(archived_at, now())` : null }),
          updated_at: sql`now()`,
        })
        .where('id', '=', pipelineId)
        // Только изменившаяся строка (тикет 16): опрос и сверка читают справочники каждый раз.
        .where((eb) =>
          eb.or([
            eb('code', 'is distinct from', route.pipelineCode),
            eb('name', 'is distinct from', name),
            eb('position', 'is distinct from', position),
            ...(archived === undefined ? [] : [archivedChanged(archived)]),
          ]),
        )
        .execute()
    }
    pipelines += 1

    // Этапы воронки в порядке Pipedrive.
    const own = input.stages
      .filter((s) => s.pipeline_id === pd.id)
      .sort((a, b) => (a.order_nr ?? 0) - (b.order_nr ?? 0) || a.id - b.id)
    const liveStageIds = new Set(own.filter((s) => !s.is_deleted).map((s) => String(s.id)))
    for (const stage of own) {
      if (stage.is_deleted) continue
      const values = {
        name: fitName(stage.name, NAME_MAX, `Pipedrive ${stage.id}`),
        position: stage.order_nr ?? 0,
        rotting_days: rottingDays(stage),
      }
      const stageId = linkedStages.get(String(stage.id))
      if (stageId === undefined) {
        const row = await trx
          .insertInto('stage')
          .values({
            project_id: currentProject,
            pipeline_id: pipelineId,
            ...values,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        await link(trx, 'stage', row.id, stage.id)
        linkedStages.set(String(stage.id), row.id)
      } else {
        await trx
          .updateTable('stage')
          .set({ ...values, deleted_at: null, updated_at: sql`now()` })
          .where('id', '=', stageId)
          .where((eb) =>
            eb.or([
              eb('name', 'is distinct from', values.name),
              eb('position', 'is distinct from', values.position),
              eb('rotting_days', 'is distinct from', values.rotting_days),
              eb('deleted_at', 'is not', null),
            ]),
          )
          .execute()
      }
      stages += 1
    }
    // Связанные этапы этой воронки, которых в Pipedrive больше нет.
    const current = await trx
      .selectFrom('stage')
      .select('id')
      .where('pipeline_id', '=', pipelineId)
      .where('deleted_at', 'is', null)
      .execute()
    const currentIds = new Set(current.map((r) => r.id))
    for (const [pdId, id] of linkedStages) {
      if (currentIds.has(id) && !liveStageIds.has(pdId))
        await removeDeleted(pass, 'stage', id, pdId)
    }
  }
  return { pipelines, stages }
}

/** Находит группу причин по названию или заводит её последней. */
async function ensureLostReasonGroup(trx: Transaction<Database>, name: string): Promise<string> {
  const found = await trx
    .selectFrom('lost_reason_group')
    .select('id')
    .where('name', '=', name)
    .executeTakeFirst()
  if (found) return found.id
  const row = await trx
    .insertInto('lost_reason_group')
    .values({
      project_id: currentProject,
      name,
      position: sql<number>`(select coalesce(max(position), 0) + 1 from lost_reason_group)`,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

/** Находит причину в группе по названию или заводит её последней в группе. */
async function ensureLostReason(
  trx: Transaction<Database>,
  group: string,
  reason: string,
): Promise<string> {
  const groupId = await ensureLostReasonGroup(trx, group)
  const found = await trx
    .selectFrom('lost_reason')
    .select('id')
    .where('group_id', '=', groupId)
    .where('name', '=', reason)
    .executeTakeFirst()
  if (found) return found.id
  const row = await trx
    .insertInto('lost_reason')
    .values({
      project_id: currentProject,
      group_id: groupId,
      name: reason,
      position: sql<number>`(select coalesce(max(position), 0) + 1 from lost_reason where group_id = ${groupId})`,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

/**
 * Причины проигрыша проекта транзакции: причина на каждый текст (`splitLostReason`), ссылка
 * `lost_reason` — по тексту (`lostReasonKey`). Текст, чья раскладка изменилась, переводится на новую
 * причину (`relink`). Возвращает число текстов.
 */
async function syncLostReasons(trx: Transaction<Database>, texts: Iterable<string>) {
  let count = 0
  for (const text of new Set([...texts].map(lostReasonKey).filter((t) => t !== ''))) {
    const { group, reason } = splitLostReason(text)
    await relink(trx, 'lost_reason', await ensureLostReason(trx, group, reason), text)
    count += 1
  }
  return count
}

/**
 * id причины проигрыша CRM для текста `lost_reason` сделки Pipedrive (для тикета 11) в проекте
 * транзакции — по ссылке; ссылки нет — `null`.
 */
export async function lostReasonId(
  trx: Transaction<Database>,
  text: string,
): Promise<string | null> {
  return findLinked(trx, 'lost_reason', lostReasonKey(text))
}

/** id причины NO_LOST_REASON в проекте транзакции; прежняя загрузка её не заводила — `null`. */
export async function noLostReasonId(trx: Transaction<Database>): Promise<string | null> {
  const row = await trx
    .selectFrom('lost_reason as r')
    .innerJoin('lost_reason_group as g', 'g.id', 'r.group_id')
    .select('r.id')
    .where('g.name', '=', PIPEDRIVE_LOST_REASON_GROUP)
    .where('r.name', '=', NO_LOST_REASON)
    .executeTakeFirst()
  return row?.id ?? null
}

/** Типы задач в проекте транзакции; отключённые в Pipedrive — архивные. Возвращает число типов. */
async function syncTaskTypes(pass: ProjectPass, types: PdActivityType[]) {
  const { trx } = pass
  const linked = await linkedIds(trx, 'task_type')
  const linkedTargets = new Set(linked.values())
  // Сначала отключённые: архив освобождает название для активного типа с тем же названием.
  const ordered = [...types].sort(
    (a, b) =>
      Number(a.active_flag) - Number(b.active_flag) || (a.order_nr ?? 0) - (b.order_nr ?? 0),
  )
  const icons: readonly string[] = TASK_TYPE_ICONS
  for (const type of ordered) {
    const name = fitName(type.name, NAME_MAX, `Pipedrive ${type.id}`)
    const icon = type.icon_key && icons.includes(type.icon_key) ? type.icon_key : FALLBACK_ICON
    const archived = !type.active_flag
    let id = linked.get(String(type.id))
    const taken = (
      await trx
        .selectFrom('task_type')
        .select('id')
        .where(sql<boolean>`lower(name) = lower(${name})`)
        .where('archived_at', 'is', null)
        .executeTakeFirst()
    )?.id
    if (id === undefined) {
      if (!archived && taken !== undefined && !linkedTargets.has(taken)) {
        // Такой же тип CRM без ссылки (стартовый тип проекта) — это он.
        id = taken
      } else {
        // Роль приложения не вставляет archived_at: отключённый тип вставляется с временным
        // названием и сразу уходит в архив под своим.
        const row = await trx
          .insertInto('task_type')
          .values({
            project_id: currentProject,
            name: archived || taken !== undefined ? `pipedrive-${type.id}` : name,
            icon,
            sort: type.order_nr ?? 0,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        id = row.id
      }
      await link(trx, 'task_type', id, type.id)
      linkedTargets.add(id)
    }
    if (!archived && taken !== undefined && taken !== id) {
      pass.issues.push({
        entity: 'task_type',
        pipedriveId: type.id,
        code: TASK_TYPE_NAME_TAKEN,
        blocking: false,
      })
      continue
    }
    await trx
      .updateTable('task_type')
      .set({
        name,
        icon,
        sort: type.order_nr ?? 0,
        archived_at: archived ? sql`coalesce(archived_at, now())` : null,
      })
      .where('id', '=', id)
      .where((eb) =>
        eb.or([
          eb('name', 'is distinct from', name),
          eb('icon', 'is distinct from', icon),
          eb('sort', 'is distinct from', type.order_nr ?? 0),
          archivedChanged(archived),
        ]),
      )
      .execute()
  }
  return types.length
}

/**
 * Архив строки справочника должен смениться: `archived` — строке место в архиве, а
 * `archived_at` пуст, или наоборот. Опрос и сверка пишут только изменившиеся строки (тикет 16).
 */
const archivedChanged = (archived: boolean) => sql<boolean>`(archived_at is null) = ${archived}`

/**
 * Цены товара Pipedrive в валютах проекта `currencies`, до копеек, как их хранит база: иначе 9.999 при
 * 10.00 в базе считалась бы новой каждую загрузку. null — в Pipedrive цены нет.
 */
const productPrices = (product: PdProduct, currencies: readonly string[]) =>
  currencies.map((currency): PriceEntry => {
    const found = product.prices?.find((p) => p.currency.toUpperCase() === currency)?.price
    const empty = found === null || found === undefined || found < 0
    return { currency, price: empty ? null : roundDecimal(found, 2) }
  })

/** Цены товара в CRM — не `prices`. Сравнивает база, числами: 9.5 и «9.50» — одна цена. */
function pricesChanged(prices: readonly PriceEntry[]) {
  const wanted = Object.fromEntries(
    prices.flatMap(({ currency, price }) => (price === null ? [] : [[currency, price]])),
  )
  return sql<boolean>`(
    select coalesce(jsonb_object_agg(pp.currency, pp.price), '{}') from product_price pp
    where pp.project_id = product.project_id and pp.product_id = product.id
  ) is distinct from ${JSON.stringify(wanted)}::jsonb`
}

/** Каталог товаров в проекте транзакции; удалённые в Pipedrive — архивные. Возвращает число. */
async function syncProducts(trx: Transaction<Database>, products: PdProduct[]) {
  const linked = await linkedIds(trx, 'product')
  const currencies = [...(await projectCurrencies(trx, { lock: true })).keys()]
  for (const product of products) {
    const name = fitName(product.name, PRODUCT_NAME_MAX, `Pipedrive ${product.id}`)
    const prices = productPrices(product, currencies)
    const archived = product.is_deleted === true
    const id = linked.get(String(product.id))
    if (id === undefined) {
      const row = await trx
        .insertInto('product')
        .values({
          project_id: currentProject,
          name,
          archived_at: archived ? sql`now()` : null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await writePrices(trx, row.id, prices)
      await link(trx, 'product', row.id, product.id)
    } else {
      // Товар, у которого ничего не изменилось, не запирается и цен не пишет.
      const { numUpdatedRows } = await trx
        .updateTable('product')
        .set({
          name,
          archived_at: archived ? sql`coalesce(archived_at, now())` : null,
          updated_at: sql`now()`,
        })
        .where('id', '=', id)
        .where((eb) =>
          eb.or([
            eb('name', 'is distinct from', name),
            pricesChanged(prices),
            archivedChanged(archived),
          ]),
        )
        .executeTakeFirst()
      if (numUpdatedRows > 0n) await writePrices(trx, id, prices)
    }
  }
  return products.length
}

export interface DictionariesInput extends DictionariesSource {
  /**
   * Сделки Pipedrive (из архива или выборки; нужны `pipeline_id` и `lost_reason`): из них — тексты
   * причин проигрыша и пустые воронки. Не заданы — причин только «Без причини», архив воронок
   * по пустоте не трогается (опрос, тикет 16).
   */
  deals?: Iterable<unknown> | AsyncIterable<unknown>
  /**
   * `deals` — не все сделки, а только изменённые (опрос, тикет 16): из них — только тексты причин
   * проигрыша, архив воронок по пустоте не трогается. По умолчанию — все.
   */
  dealsComplete?: boolean
  /** Проекты, куда идёт каталог товаров; не задано — все проекты маршрутов. */
  productProjectIds?: ReadonlySet<string>
}

export interface ProjectDictionariesReport {
  projectId: string
  pipelines: number
  stages: number
  lostReasons: number
  taskTypes: number
  products: number
  /** Поднятые проблемы — коды и id Pipedrive, без названий. */
  issues: { entity: string; pipedriveId: string; code: string }[]
}

/**
 * Пишет справочники Pipedrive во все проекты маршрутов: в каждом проекте — одна транзакция
 * `withSyncProject`, затем проблемы прохода (своя транзакция, links.ts): новые поднимаются,
 * открытые проблемы этих кодов, которых в проходе нет, закрываются.
 */
export async function syncDictionaries(
  db: Kysely<Database>,
  input: DictionariesInput,
): Promise<ProjectDictionariesReport[]> {
  const pipelines = parseAll(pipelineSchema, 'pipeline', input.pipelines)
  const stages = parseAll(stageSchema, 'stage', input.stages)
  const activityTypes = parseAll(activityTypeSchema, 'activityType', input.activityTypes)
  const products = parseAll(productSchema, 'product', input.products)
  const deals = input.deals === undefined ? undefined : await distinctDeals(input.deals)

  const routes = await listRoutes(db)
  const projectIds = [...new Set(routes.map((r) => r.projectId))]
  const reports: ProjectDictionariesReport[] = []
  for (const projectId of projectIds) {
    const own = routes.filter((r) => r.projectId === projectId)
    const ownPipelines = new Set(own.map((r) => r.pipedrivePipelineId))
    const projectDeals = deals?.filter((d) => ownPipelines.has(d.pipeline_id))
    const issues: DictionaryIssue[] = []
    const counts = await withSyncProject(db, projectId, async (trx) => {
      const pass = { trx, issues }
      const written = await syncPipelines(pass, {
        routes: own,
        pipelines,
        stages,
        ...(projectDeals && input.dealsComplete !== false
          ? { pipelinesWithDeals: new Set(projectDeals.map((d) => d.pipeline_id)) }
          : {}),
      })
      const lostReasons = await syncLostReasons(
        trx,
        (projectDeals ?? []).map((d) => d.lost_reason ?? ''),
      )
      const taskTypes = await syncTaskTypes(pass, activityTypes)
      const withProducts = input.productProjectIds?.has(projectId) ?? true
      return {
        ...written,
        lostReasons,
        taskTypes,
        products: withProducts ? await syncProducts(trx, products) : 0,
      }
    })
    await settleIssues(db, projectId, issues)
    reports.push({
      projectId,
      ...counts,
      issues: issues.map((i) => ({
        entity: i.entity,
        pipedriveId: String(i.pipedriveId),
        code: i.code,
      })),
    })
  }
  return reports
}

/** Разные пары «воронка, текст причины» сделок, по первому появлению: больше справочникам не нужно. */
async function distinctDeals(
  items: Iterable<unknown> | AsyncIterable<unknown>,
): Promise<PdDealSummary[]> {
  const found = new Map<string, PdDealSummary>()
  let index = 0
  for await (const item of items) {
    const { pipeline_id, lost_reason } = parse(dealSchema, `deal №${index}`, item)
    index += 1
    const key = `${pipeline_id} ${lost_reason ?? ''}`
    if (!found.has(key)) found.set(key, { pipeline_id, lost_reason })
  }
  return [...found.values()]
}

/** Поднимает проблемы прохода и закрывает открытые проблемы своих кодов, которых в проходе нет. */
async function settleIssues(db: Kysely<Database>, projectId: string, issues: DictionaryIssue[]) {
  for (const issue of issues) await raiseIssue(db, { ...issue, projectId })
  const raised = new Set(issues.map((i) => `${i.entity}:${i.pipedriveId}:${i.code}`))
  const open = await withProject(db, projectId, (trx) =>
    trx
      .selectFrom('pipedrive_issue')
      .select(['entity', 'pipedrive_id', 'code'])
      .where('code', 'in', OWN_ISSUE_CODES)
      .where('resolved_at', 'is', null)
      .execute(),
  )
  for (const row of open) {
    if (raised.has(`${row.entity}:${row.pipedrive_id}:${row.code}`)) continue
    await resolveIssue(db, {
      entity: row.entity,
      pipedriveId: row.pipedrive_id,
      projectId,
      code: row.code,
    })
  }
}
