import type { Database } from '@alpi/db'
import { can, type ResourceScope } from '@alpi/shared'
import { Hono } from 'hono'
import { type Kysely, sql } from 'kysely'
import { audit } from '../audit/record.ts'
import { recordChanges } from '../change-log/record.ts'
import {
  type ContactRow,
  type ContactView,
  contactView,
  LOGGED_FIELDS,
} from '../contacts/contacts.ts'
import {
  type Ctx,
  fail,
  type Outcome,
  ok,
  type Refusal,
  readBody,
  refuse,
  UUID,
} from '../contacts/http.ts'
import {
  CONTACT_SCOPE_RULES,
  type ContactScopeRule,
  CREATED_BY_RULE,
  contactScopePredicate,
} from '../contacts/scope.ts'
import { shownNameParts } from '../contacts/shown-name.ts'
import { DEAL_CONTACT_DEPENDENTS, deletable } from '../deals/dependents.ts'
import { dealInScope, ownerAllowed } from '../deals/scope.ts'
import { type DealView, dealViews, lockDeals, reloadDeals } from '../deals/store.ts'
import { emitEvent } from '../events/emit.ts'
import { linkWebinarViews } from '../intake/webinar-link.ts'
import { type PermissionsEnv, requestAccess, requirePermission } from '../middleware/permissions.ts'
import { CONTACT_MERGE_REGISTRY, movedDealIds } from './contact-registry.ts'
import {
  type DealMergeContext,
  type DealMergeErrorCode,
  mergeDeals,
  undoDealMerge,
} from './deal-core.ts'
import { mergedRefusal } from './merged.ts'
import {
  applyAll,
  type MergePair,
  type MovedItem,
  planAll,
  restoreAll,
  type UndoSkip,
} from './registry.ts'
import {
  changesOf,
  deadlockRefusal,
  insertMergeRecord,
  insertMovedItems,
  lockedMerge,
  type MergeContext,
  type MergeRow,
  type MergeView,
  markUndone,
  mergeContext,
  mergeViews,
  movedItems,
  nestedMerges,
  previewFields,
  readMergedId,
  type Snapshot,
  undoableMerges,
  undoRefusal,
  visibleSkips,
} from './store.ts'
import { HIDDEN_TASK, type TaskCounts, taskCounts } from './tasks.ts'

// Слияние контактов с откатом (тикет crm-intake/01; пункты 23, 25, 26, 29, 36; ADR 0005).
// Только по сессии: ключу API маршруты закрыты (403 API_KEY_NOT_ALLOWED).
//
// - `POST /v1/contacts/:id/merge` с `{ merge_contact_id }` — `:id` остаётся, второй скрывается
//   с отметкой «слит с :id». Что переходит — реестр merge/contact-registry.ts. Одной
//   транзакцией: перенос, merge_record и merge_moved_item, история обоих контактов, журнал
//   проекта (`contact.merged`), событие `contact.merged`.
//   Необязательное `deal_pairs` — какие открытые сделки объединить в том же действии (ниже).
// - `POST /v1/contacts/:id/merge/preview` с `{ merge_contact_id }` — то же без записи: что
//   перейдёт, какие поля заполнятся, сколько сделок вне охвата пользователя, из каких сделок
//   можно составить пары.
// - `GET /v1/contacts/:id/merges` — слияния в этот контакт, которые ещё можно откатить.
// - `POST /v1/merges/:id/undo` — откат: возвращает ровно записанное в merge_moved_item. Маршрут
//   общий со сделками (merge/deals.ts, mergesRoutes), ветка контакта — undoContactMerge.
//
// Право — «контакты: изменять» и оба контакта в охвате изменения (пункт 26); вне охвата
// чтения — 404, как несуществующий, в охвате чтения, но не изменения — 403. Откат проверяет то
// же право на эти два контакта сейчас (решено без владельца — подтвердить). Охват скрытого
// контакта при откате — «создан пользователем» или сделки, которые к нему вернутся: своих
// сделок у скрытого контакта нет.
//
// Сделки (тикет crm-deals/17; решено без владельца — подтвердить): открытые сделки обоих
// контактов переходят к оставшемуся и остаются открытыми, даже если их в одной воронке окажется
// несколько. По желанию в том же действии объединяются выбранные пары — `deal_pairs`, список
// `{ keep_deal_id, merge_deal_id }`: открытые неархивные сделки двух контактов в одной воронке,
// каждая сделка — не больше чем в одной паре. Право на пару — «сделки: изменять» и обе сделки в
// охвате чтения и изменения сделок. Другая пара, в том числе без права на неё, — 422
// MERGE_DEAL_PAIR_INVALID: ответ не говорит, есть ли такие сделки. Предпросмотр (`mergeableDeals`)
// перечисляет по воронкам сделки каждого контакта, на которые у пользователя есть право, без
// предела числа; воронки, где такие есть только у одного из двух, в нём нет (тикет crm-intake/14).
//
// Одна транзакция: блокировки контактов, затем сделок одним списком по id; строка слияния
// контактов (на неё ссылаются parent_id слияний сделок); слияние выбранных пар
// (merge/deal-core.ts); затем перенос контакта.
// События — `deal.merged` на пару и один `contact.merged`. Откат слияния контактов откатывает и
// эти слияния сделок (после возврата перешедшего к контакту) — `deal.unmerged` на пару и
// `contact.unmerged`; отдельно их не откатить (409 MERGE_UNDO_NESTED, merge/deal-core.ts).
// Отказ на любом шаге после первой записи откатывает всё до точки сохранения (atomically).
//
// Слитый контакт в корзине (его удалили в Pipedrive, пока он был скрыт; тикет
// crm-pipedrive-look/82): откат оставляет его в корзине, а вернувшиеся к нему живые сделки кладёт
// туда же — как удаление контакта (deals/dependents.ts), и с теми же правами на эти сделки: иначе
// 403 MERGE_UNDO_TRASH_FORBIDDEN без их данных. Отметка deleted_at у всех одна и новая, времени
// отката: до отката сделки были живыми, и до окончательного удаления у них полные 30 дней.
// Восстановление контакта поднимает их вместе с ним. Скрытый слиянием контакт из корзины
// по-прежнему не восстановить (404 CONTACT_MERGED): сначала откат.
//
// Порядок блокировок (тикет crm-intake/12) — «контакт, потом сделки и заметки» на всех путях,
// которые держат контакт и его сделку или заметку вместе: слияние и откат контактов и сделок
// (deals/store.ts, lockDeals), правка заметки (notes/notes.ts, ownNote), участник, основной
// контакт и восстановление сделки (deals/deals.ts), приём регистраций (intake/process.ts). Запись
// слияния при откате блокируется после записей (merge/store.ts, lockedMerge): окончательное
// удаление держит запись и удаляет строки её слияний. Взаимоблокировка, которую порядок не
// покрыл, — 409 MERGE_RETRY (merge/store.ts, deadlockRefusal), а не 500.
//
// Общее со слиянием сделок — merge/store.ts (контекст, тело, поля предпросмотра, «было → стало»,
// список откатываемых слияний, проверки отката) и merge/merged.ts (ответ 404 CONTACT_MERGED).
//
// Гонки (расширенная проверка PR #39):
// - Оба контакта блокируются FOR UPDATE в одном порядке (по id) до первого чтения. Заметка и файл
//   (timeline/entity.ts, FOR SHARE), участник и основной контакт сделки (deals/deals.ts,
//   liveContact, FOR SHARE) ждут слияния и потом не находят скрытый контакт.
// - Время слияния — clock_timestamp() после блокировок (merge/store.ts, insertMerge). Откат
//   отказывает, если оставшийся сам уже слит с другим: иначе перешедшее к нему осталось бы у
//   скрытого контакта.

export type MergeErrorCode =
  | 'PERMISSION_DENIED'
  | 'INVALID_MERGE'
  | 'CONTACT_NOT_FOUND'
  /** Один из контактов уже слит: `details.merged_into_id`. */
  | 'CONTACT_MERGED'
  /** Контакт нельзя слить с самим собой. */
  | 'MERGE_SAME_CONTACT'
  /**
   * Откат: нет права «сделки: изменять» или одна из сделок, объединённых в том же действии, вне
   * охвата сделок пользователя (тикет crm-intake/04).
   */
  | 'MERGE_DEAL_FORBIDDEN'
  /**
   * Пара из `deal_pairs` со сделкой `details.dealId` (та, что должна остаться) — не из сделок двух
   * контактов в одной воронке предпросмотра, или одна из её сделок уже в другой паре.
   */
  | 'MERGE_DEAL_PAIR_INVALID'
  | 'MERGE_NOT_FOUND'
  | 'MERGE_ALREADY_UNDONE'
  /** Прошло 30 дней. */
  | 'MERGE_UNDO_EXPIRED'
  /**
   * Одна из записей слита ещё раз позже или оставшийся сам слит с другим: `details.mergeId` —
   * что откатить сначала.
   */
  | 'MERGE_UNDO_BLOCKED'
  /** Оставшийся контакт в корзине: сначала восстановить его. */
  | 'MERGE_UNDO_SURVIVOR_TRASHED'
  /**
   * Слитый контакт в корзине, и среди его сделок, которые откат положил бы туда же, есть такие,
   * которые пользователь сам удалить не может (тикет crm-pipedrive-look/82).
   */
  | 'MERGE_UNDO_TRASH_FORBIDDEN'
  /**
   * Взаимоблокировка с одновременным изменением тех же записей (тикет crm-intake/12): ничего не
   * изменилось, запрос можно повторить (merge/store.ts, deadlockRefusal).
   */
  | 'MERGE_RETRY'

/** Откат слияния контактов откатывает и вложенные слияния сделок: их отказы — тоже ответ. */
type Result<T> = Outcome<T, MergeErrorCode | DealMergeErrorCode>

// ---- Проверки --------------------------------------------------------------------------------

/** Контакт `id` в охвате `scope` по правилам `rules`, включая слитый. */
async function inScope(
  ctx: MergeContext,
  id: string,
  scope: ResourceScope['read'],
  rules: readonly ContactScopeRule[] = CONTACT_SCOPE_RULES,
): Promise<boolean> {
  const row = await ctx.db
    .selectFrom('contact')
    .select('id')
    .where('id', '=', id)
    .where((eb) => contactScopePredicate(eb, scope, ctx.viewer, rules, { includeMerged: true }))
    .executeTakeFirst()
  return row !== undefined
}

/** Охват чтения и изменения: вне чтения — 404, вне изменения — 403. */
async function checkScope(
  ctx: MergeContext,
  id: string,
  rules?: readonly ContactScopeRule[],
): Promise<Result<null>> {
  if (!(await inScope(ctx, id, ctx.scope.read, rules))) return refuse(404, 'CONTACT_NOT_FOUND')
  if (ctx.scope.write !== ctx.scope.read && !(await inScope(ctx, id, ctx.scope.write, rules))) {
    return refuse(403, 'PERMISSION_DENIED')
  }
  return ok(null)
}

/** Блокирует контакты `ids` в одном порядке (по id): одновременные слияния не сцепятся. */
async function lockContacts(db: Kysely<Database>, ids: readonly string[]): Promise<ContactRow[]> {
  return db
    .selectFrom('contact')
    .selectAll()
    .where('id', 'in', [...ids])
    .orderBy('id')
    .forUpdate()
    .execute()
}

/** Контакт, который можно слить: существует, не слит, не в корзине, в охвате изменения. */
async function mergeable(
  ctx: MergeContext,
  rows: readonly ContactRow[],
  id: string,
): Promise<Result<ContactRow>> {
  const row = rows.find((r) => r.id === id)
  if (!row) return refuse(404, 'CONTACT_NOT_FOUND')
  if (row.merged_into_id !== null) {
    return (
      (await mergedRefusal(ctx.db, 'contact', id, ctx.scope.read, ctx.viewer)) ??
      refuse(404, 'CONTACT_NOT_FOUND')
    )
  }
  if (row.deleted_at !== null) return refuse(404, 'CONTACT_NOT_FOUND')
  const scoped = await checkScope(ctx, id)
  return scoped.ok ? ok(row) : scoped
}

/** Открытая сделка одного из двух контактов, на которую у пользователя есть право. */
interface MergeableDeal {
  id: string
  contactId: string
  ownerId: string | null
  pipelineId: string
  pipelineName: string
}

/** Открытые неархивные сделки обоих контактов, на которые у пользователя есть право. */
async function mergeableDeals(ctx: MergeContext, pair: MergePair): Promise<MergeableDeal[]> {
  const rows = await ctx.db
    .selectFrom('deal as d')
    .innerJoin('pipeline as p', 'p.id', 'd.pipeline_id')
    .select([
      'd.id',
      'd.owner_id as ownerId',
      'd.pipeline_id as pipelineId',
      'p.name as pipelineName',
    ])
    .select((eb) => eb.ref('d.primary_contact_id').$notNull().as('contactId'))
    .where('d.primary_contact_id', 'in', [pair.survivorId, pair.mergedId])
    .where('d.status', '=', 'open')
    .where('d.archived_at', 'is', null)
    .where('d.deleted_at', 'is', null)
    .where('d.merged_into_id', 'is', null)
    .orderBy('p.position')
    .orderBy('d.pipeline_id')
    .orderBy('d.created_at')
    .orderBy('d.id')
    .execute()
  return rows.filter((row) => dealsAllowed(ctx, [row.ownerId]))
}

/** Охват сделок для слияния пар сделок и их отката. */
function dealContext(ctx: MergeContext): DealMergeContext {
  return { ...ctx, scope: ctx.permissions.scopes.deals }
}

/** Право на сделки с ответственными `ownerIds`: «сделки: изменять», охват чтения и изменения. */
function dealsAllowed(ctx: MergeContext, ownerIds: readonly (string | null)[]): boolean {
  if (!can(ctx.permissions, 'deals', 'edit')) return false
  const { read, write } = ctx.permissions.scopes.deals
  return ownerIds.every(
    (owner) => ownerAllowed(owner, read, ctx.viewer) && ownerAllowed(owner, write, ctx.viewer),
  )
}

/**
 * Отказ выбранным парам `chosen`: обе сделки — из `allowed`, разных контактов и одной воронки,
 * сделка — не больше чем в одной паре. null — пары годятся.
 */
function pairsRefusal(
  allowed: readonly MergeableDeal[],
  chosen: readonly MergePair[],
): Refusal<MergeErrorCode> | null {
  const byId = new Map(allowed.map((deal) => [deal.id, deal]))
  const used = new Set<string>()
  for (const { survivorId, mergedId } of chosen) {
    const kept = byId.get(survivorId)
    const hidden = byId.get(mergedId)
    const fits =
      kept !== undefined &&
      hidden !== undefined &&
      kept.contactId !== hidden.contactId &&
      kept.pipelineId === hidden.pipelineId
    if (!fits || used.has(survivorId) || used.has(mergedId)) {
      return refuse(422, 'MERGE_DEAL_PAIR_INVALID', { dealId: survivorId })
    }
    used.add(survivorId).add(mergedId)
  }
  return null
}

const iso = (value: Date | string) => new Date(value).toISOString()

/** Отказ внутри `atomically`: откатывает всё, что сделано после точки сохранения. */
class Refused extends Error {
  readonly refusal: Refusal<MergeErrorCode | DealMergeErrorCode>

  constructor(refusal: Refusal<MergeErrorCode | DealMergeErrorCode>) {
    super(`слияние: отказ ${refusal.code}`)
    this.refusal = refusal
  }
}

/** Значение результата; отказ — исключение Refused. */
function unwrap<T>(outcome: Result<T>): T {
  if (!outcome.ok) throw new Refused(outcome)
  return outcome.value
}

/**
 * Все записи `fn` — или ни одной: отказ (Refused) откатывает до точки сохранения и становится
 * ответом, транзакция запроса остаётся рабочей; другая ошибка — 500 и откат всей транзакции
 * (middleware/project-context.ts). Своё имя точки сохранения: inSavepoint (roles/roles.ts)
 * внутри отката сделок ставит свою, и общее имя откатило бы не к той.
 */
async function atomically<T>(db: Kysely<Database>, fn: () => Promise<T>): Promise<Result<T>> {
  await sql`savepoint contact_merge`.execute(db)
  try {
    const value = await fn()
    await sql`release savepoint contact_merge`.execute(db)
    return ok(value)
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    await sql`rollback to savepoint contact_merge`.execute(db)
    return error.refusal
  }
}

// ---- Слияние ---------------------------------------------------------------------------------

/** Что перейдёт при слиянии — ответ предпросмотра. */
export interface MergePreview extends TaskCounts {
  survivor: ContactView
  merged: ContactView
  /** Пустые поля оставшегося, которые заполнятся: имя поля в API и значение. */
  fields: { field: string; value: unknown }[]
  /** Телефоны и email, которые перейдут (остальные у оставшегося уже есть). */
  phones: string[]
  emails: string[]
  /** Сделки, где слитый основной, и сделки, где он участник. */
  deals: number
  participations: number
  notes: number
  files: number
  /** Сколько из перешедших сделок вне охвата чтения сделок пользователя: они тоже перейдут. */
  dealsOutOfScope: number
  /** Отметка «возможный дубль» между этими двумя снимется. */
  duplicateMarkCleared: boolean
  /** Открытые сделки, пары из которых можно объединить в том же действии (`deal_pairs`). */
  mergeableDeals: MergeableDealsPreview[]
}

/** Открытые сделки обоих контактов в одной воронке; у каждого — хотя бы одна. */
export interface MergeableDealsPreview {
  pipeline: { id: string; name: string }
  /** Сделки оставшегося контакта. */
  survivorDeals: DealView[]
  /** Сделки скрываемого контакта. */
  mergedDeals: DealView[]
}

export interface MergeResult {
  merge: MergeView
  contact: ContactView
}

/** Слияние в ответе вместе с именем слитого контакта: список в карточке оставшегося. */
export interface ContactMergeView extends MergeView {
  mergedContact: { id: string; firstName: string; lastName: string | null }
  /** Слитый контакт в корзине: откат оставит его там и положит туда же его сделки. */
  mergedInTrash: boolean
}

/** Тело слияния. */
export interface MergeRequest {
  mergedId: string
  /** Пары открытых сделок, которые объединить: какая остаётся и какая скрывается. */
  dealPairs: MergePair[]
}

const PAIR_KEYS: readonly string[] = ['keep_deal_id', 'merge_deal_id']

function readMergeRequest(body: Record<string, unknown> | null): Result<MergeRequest> {
  const mergedId = readMergedId(body, 'contact', ['deal_pairs'])
  if (!mergedId.ok) return mergedId
  const raw = body?.deal_pairs ?? []
  if (!Array.isArray(raw)) return refuse(400, 'INVALID_MERGE', { path: 'deal_pairs' })
  const dealPairs: MergePair[] = []
  for (const [index, item] of raw.entries()) {
    const path = `deal_pairs.${index}`
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return refuse(400, 'INVALID_MERGE', { path })
    }
    const { keep_deal_id: keep, merge_deal_id: merge } = item as Record<string, unknown>
    const extra = Object.keys(item).find((key) => !PAIR_KEYS.includes(key))
    if (extra !== undefined) return refuse(400, 'INVALID_MERGE', { path: `${path}.${extra}` })
    if (typeof keep !== 'string' || !UUID.test(keep)) {
      return refuse(400, 'INVALID_MERGE', { path: `${path}.keep_deal_id` })
    }
    if (typeof merge !== 'string' || !UUID.test(merge)) {
      return refuse(400, 'INVALID_MERGE', { path: `${path}.merge_deal_id` })
    }
    dealPairs.push({ survivorId: keep.toLowerCase(), mergedId: merge.toLowerCase() })
  }
  return ok({ mergedId: mergedId.value, dealPairs })
}

/** Пара проверена и заблокирована: строки обоих контактов и их сделки, которые можно объединить. */
async function checkedPair(
  ctx: MergeContext,
  survivorId: string,
  mergedId: string,
): Promise<
  Result<{ pair: MergePair; survivor: ContactRow; merged: ContactRow; deals: MergeableDeal[] }>
> {
  if (!UUID.test(survivorId)) return refuse(404, 'CONTACT_NOT_FOUND')
  const id = survivorId.toLowerCase()
  if (id === mergedId) return refuse(422, 'MERGE_SAME_CONTACT')
  const rows = await lockContacts(ctx.db, [id, mergedId])
  const survivor = await mergeable(ctx, rows, id)
  if (!survivor.ok) return survivor
  const merged = await mergeable(ctx, rows, mergedId)
  if (!merged.ok) return merged
  const pair = { survivorId: id, mergedId }
  const deals = await mergeableDeals(ctx, pair)
  return ok({ pair, survivor: survivor.value, merged: merged.value, deals })
}

/**
 * Сделки для предпросмотра — по воронкам. Воронка, где право есть на сделки только одного из двух
 * контактов, не называется: объединять в ней не с чем, а сказать о ней — выдать чужую сделку.
 */
async function mergeableDealsPreview(
  ctx: MergeContext,
  pair: MergePair,
  deals: readonly MergeableDeal[],
): Promise<MergeableDealsPreview[]> {
  const pipelines = [...new Map(deals.map((deal) => [deal.pipelineId, deal.pipelineName]))]
  const groups = pipelines
    .map(([id, name]) => {
      const idsOf = (contactId: string) =>
        deals
          .filter((deal) => deal.pipelineId === id && deal.contactId === contactId)
          .map((deal) => deal.id)
      return {
        pipeline: { id, name },
        survivorIds: idsOf(pair.survivorId),
        mergedIds: idsOf(pair.mergedId),
      }
    })
    .filter((group) => group.survivorIds.length > 0 && group.mergedIds.length > 0)
  const rows = await reloadDeals(
    ctx,
    groups.flatMap((group) => [...group.survivorIds, ...group.mergedIds]),
  )
  const views = new Map((await dealViews(ctx, rows)).map((view) => [view.id, view]))
  const viewsOf = (ids: readonly string[]) => ids.flatMap((id) => views.get(id) ?? [])
  return groups.map(({ pipeline, survivorIds, mergedIds }) => ({
    pipeline,
    survivorDeals: viewsOf(survivorIds),
    mergedDeals: viewsOf(mergedIds),
  }))
}

async function preview(
  ctx: MergeContext,
  survivorId: string,
  mergedId: string,
): Promise<Result<MergePreview>> {
  const checked = await checkedPair(ctx, survivorId, mergedId)
  if (!checked.ok) return checked
  const { pair, survivor, merged, deals } = checked.value
  const items = await planAll(CONTACT_MERGE_REGISTRY, ctx, pair)
  const of = (kind: string) => items.filter((item) => item.kind === kind)
  const keys = (kind: string) => of(kind).map((item) => (item.value as { key: string }).key)
  const dealIds = movedDealIds(items)
  const outOfScope =
    dealIds.length === 0
      ? 0
      : Number(
          (
            await ctx.db
              .selectFrom('deal')
              .select(sql<string>`count(*)`.as('count'))
              .where('id', 'in', dealIds)
              .where(
                sql<boolean>`not ${dealInScope(sql.ref('owner_id'), ctx.permissions.scopes.deals.read, ctx.viewer)}`,
              )
              .executeTakeFirstOrThrow()
          ).count,
        )
  return ok({
    survivor: await contactView(ctx, survivor),
    merged: await contactView(ctx, merged),
    fields: (await previewFields(ctx, 'contact', items)).map((item) => ({
      field: item.field ?? '',
      value: item.value,
    })),
    phones: keys('phone'),
    emails: keys('email'),
    deals: of('deal').length,
    participations: of('deal_participant').length,
    notes: of('note').length,
    files: of('file').length,
    ...(await taskCounts(ctx, items)),
    dealsOutOfScope: outOfScope,
    duplicateMarkCleared: of('possible_duplicate').length > 0,
    mergeableDeals: await mergeableDealsPreview(ctx, pair, deals),
  })
}

/** Состояние контакта для истории: поля журнала и все пользовательские поля (без фильтра роли). */
async function snapshot(ctx: MergeContext, id: string): Promise<Snapshot<ContactView>> {
  const row = await ctx.db
    .selectFrom('contact')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow()
  return { view: await contactView(ctx, row), custom: row.custom }
}

/** Слияние пары контактов (и пар их сделок) — маршрут `POST …/merge` и pnpm seed (тикет 10). */
export async function mergeContacts(
  ctx: MergeContext,
  survivorId: string,
  request: MergeRequest,
): Promise<Result<MergeResult>> {
  const checked = await checkedPair(ctx, survivorId, request.mergedId)
  if (!checked.ok) return checked
  const { pair, deals } = checked.value
  const { dealPairs } = request
  const refused = pairsRefusal(deals, dealPairs)
  if (refused) return refused
  // Сделки всех пар — одним списком по id (lockDeals): одновременные слияния не сцепятся. С ними —
  // все сделки, которые перейдут: слияние пар уже держит задачи, а «виконано» держит сделку и ждёт
  // свою задачу (merge/tasks.ts, порядок «сделки, потом задачи»).
  const moving = await ctx.db
    .selectFrom('deal')
    .select('id')
    .where('primary_contact_id', '=', pair.mergedId)
    .execute()
  await lockDeals(ctx.db, [
    ...new Set([
      ...dealPairs.flatMap((deals) => [deals.survivorId, deals.mergedId]),
      ...moving.map((deal) => deal.id),
    ]),
  ])
  // Пока ждали блокировку, сделку могли закрыть, архивировать, передать или перенести.
  if (dealPairs.length > 0) {
    const changed = pairsRefusal(await mergeableDeals(ctx, pair), dealPairs)
    if (changed) return changed
  }
  return atomically(ctx.db, () => mergeLocked(ctx, pair, dealPairs))
}

/** Слияние проверенной и заблокированной пары: сначала выбранные пары сделок, потом контакт. */
async function mergeLocked(
  ctx: MergeContext,
  pair: MergePair,
  dealPairs: readonly MergePair[],
): Promise<MergeResult> {
  const survivorBefore = await snapshot(ctx, pair.survivorId)
  const mergedBefore = await snapshot(ctx, pair.mergedId)
  const record = await insertMergeRecord(ctx, 'contact', pair)
  const deals = dealContext(ctx)
  for (const { survivorId, mergedId } of dealPairs) {
    unwrap(await mergeDeals(deals, survivorId, mergedId, record.id))
  }
  // Перешедшее контакта — после слияний сделок: участие, которое они добавили, учтено.
  const items = await planAll(CONTACT_MERGE_REGISTRY, ctx, pair)
  await applyAll(CONTACT_MERGE_REGISTRY, ctx, pair, items)
  await ctx.db
    .updateTable('contact')
    .set({
      merged_into_id: pair.survivorId,
      merged_at: sql`clock_timestamp()`,
      updated_at: sql`now()`,
    })
    .where('id', '=', pair.mergedId)
    .execute()
  // Общий номер двух дублей теперь у одного: просмотры вебинара, ждавшие клиента, — его.
  await linkWebinarViews(ctx.db, ctx.projectId, pair.survivorId)
  await insertMovedItems(ctx, record.id, items)
  await recordChanges(ctx, { type: 'contact', id: pair.survivorId }, [
    ...changesOf(survivorBefore, await snapshot(ctx, pair.survivorId), LOGGED_FIELDS),
    { field: 'mergedContactId', before: null, after: pair.mergedId },
  ])
  await recordChanges(ctx, { type: 'contact', id: pair.mergedId }, [
    ...changesOf(mergedBefore, await snapshot(ctx, pair.mergedId), LOGGED_FIELDS),
    { field: 'mergedIntoId', before: null, after: pair.survivorId },
  ])
  await audit.record(ctx.db, ctx.projectId, {
    action: 'contact.merged',
    actorId: ctx.actorId,
    ip: ctx.ip,
    entity: { type: 'contact', id: pair.survivorId },
    details: { mergeId: record.id, mergedContactId: pair.mergedId },
  })
  await emitEvent(ctx, 'contact.merged', {
    contact_id: pair.survivorId,
    merged_contact_id: pair.mergedId,
  })
  const [merge] = await mergeViews(ctx.db, [record])
  if (!merge) throw new Error('слияние пропало в той же транзакции')
  const survivor = await ctx.db
    .selectFrom('contact')
    .selectAll()
    .where('id', '=', pair.survivorId)
    .executeTakeFirstOrThrow()
  return { merge, contact: await contactView(ctx, survivor) }
}

/** Слияния в контакт `id`, которые ещё можно откатить: новые сверху. */
async function contactMerges(ctx: MergeContext, id: string): Promise<Result<ContactMergeView[]>> {
  if (!UUID.test(id)) return refuse(404, 'CONTACT_NOT_FOUND')
  const contact = await ctx.db
    .selectFrom('contact')
    .select('id')
    .where('id', '=', id)
    .where((eb) => contactScopePredicate(eb, ctx.scope.read, ctx.viewer))
    .executeTakeFirst()
  if (!contact) {
    return (
      (await mergedRefusal(ctx.db, 'contact', id, ctx.scope.read, ctx.viewer)) ??
      refuse(404, 'CONTACT_NOT_FOUND')
    )
  }
  const rows = await undoableMerges(ctx.db, 'contact', contact.id)
  const views = await mergeViews(ctx.db, rows)
  const names =
    rows.length === 0
      ? []
      : await ctx.db
          .selectFrom('contact')
          .select(['id', 'first_name', 'last_name', 'deleted_at'])
          .where(
            'id',
            'in',
            rows.map((row) => row.merged_id),
          )
          .execute()
  const byId = new Map(names.map((row) => [row.id, row]))
  return ok(
    views.flatMap((view) => {
      const merged = byId.get(view.mergedId)
      if (!merged) return []
      return [
        {
          ...view,
          mergedContact: { id: merged.id, ...shownNameParts(merged) },
          mergedInTrash: merged.deleted_at !== null,
        },
      ]
    }),
  )
}

// ---- Откат -----------------------------------------------------------------------------------

export interface UndoResult {
  merge: MergeView
  contact: ContactView
  mergedContact: ContactView
  /** Слитый контакт в корзине, и его живые сделки ушли туда вместе с ним. */
  mergedInTrash: boolean
  /**
   * Что не вернулось: удалено окончательно (`gone`) или изменено после слияния (`changed`); поля
   * и задачи, которых роль не видит, — без кода, id и значения (merge/store.ts, visibleSkips).
   * Здесь же — задачи сделок, объединённых в том же действии.
   */
  skipped: UndoSkip[]
}

/**
 * Охват скрытого контакта при откате: создан пользователем или его сделки (перешедшие при
 * слиянии) в охвате — то, по чему он был виден до слияния.
 */
function hiddenContactRules(items: readonly MovedItem[]): ContactScopeRule[] {
  const dealIds = movedDealIds(items)
  if (dealIds.length === 0) return [CREATED_BY_RULE]
  return [
    CREATED_BY_RULE,
    (_eb, scope, viewer) => sql<boolean>`exists (
      select 1 from deal d
      where d.id in (${sql.join(dealIds)})
        and ${dealInScope(sql.ref('d.owner_id'), scope, viewer)}
    )`,
  ]
}

/**
 * Может ли пользователь отправить в корзину сделки, которые откат положит туда вслед за слитым
 * контактом: живые, которые к нему вернутся (в том числе скрытые вложенными слияниями `nested`).
 * Правило — удаления контакта с его сделками (deletable). Проверка — до записей, сделки остаются
 * заблокированными: сменить ответственного до конца отката нельзя.
 */
async function canTrashDeals(
  ctx: MergeContext,
  pair: MergePair,
  items: readonly MovedItem[],
  nested: readonly MergeRow[],
): Promise<boolean> {
  const moved = new Set(items.filter((item) => item.kind === 'deal').map((item) => item.itemId))
  const own = await ctx.db
    .selectFrom('deal')
    .select('id')
    .where('primary_contact_id', '=', pair.mergedId)
    .execute()
  // Вместе со сделками вложенных слияний — одним списком: ниже откат берёт их же.
  const rows = await lockDeals(ctx.db, [
    ...new Set([
      ...items.flatMap((item) => (item.kind === 'deal' && item.itemId ? [item.itemId] : [])),
      ...own.map((deal) => deal.id),
      ...nested.flatMap((row) => [row.survivor_id, row.merged_id]),
    ]),
  ])
  const unhidden = new Set(nested.map((row) => row.merged_id))
  const trashed = rows.filter(
    (deal) =>
      deal.deleted_at === null &&
      (deal.merged_into_id === null || unhidden.has(deal.id)) &&
      (deal.primary_contact_id === pair.mergedId ||
        (deal.primary_contact_id === pair.survivorId && moved.has(deal.id))),
  )
  return trashed.length === 0 || deletable(ctx, trashed)
}

async function undoMerge(ctx: MergeContext, id: string): Promise<Result<UndoResult>> {
  // Контакты, потом запись слияния (merge/store.ts, lockedMerge; тикет crm-intake/12).
  const locked = await lockedMerge(ctx.db, 'contact', id, (pair) =>
    lockContacts(ctx.db, [pair.survivorId, pair.mergedId]),
  )
  if (!locked.ok) return locked
  const { record, pair, rows } = locked.value
  const items = await movedItems(ctx.db, record.id)
  const survivor = rows.find((row) => row.id === pair.survivorId)
  const merged = rows.find((row) => row.id === pair.mergedId)
  if (!survivor || !merged) return refuse(404, 'MERGE_NOT_FOUND')
  const survivorScope = await checkScope(ctx, pair.survivorId)
  if (!survivorScope.ok) return survivorScope
  const mergedScope = await checkScope(ctx, pair.mergedId, hiddenContactRules(items))
  if (!mergedScope.ok) return mergedScope
  const refused = await undoRefusal(ctx.db, record, survivor, merged)
  if (refused) return refused
  const pending = await nestedMerges(ctx.db, record.id, false)
  // До проверок, чей отказ называет сделки.
  if (merged.deleted_at !== null && !(await canTrashDeals(ctx, pair, items, pending))) {
    return refuse(403, 'MERGE_UNDO_TRASH_FORBIDDEN')
  }
  // Слияния сделок того же действия (тикет crm-intake/04): то же право, что на их слияние.
  // Блокировки — после контактов, как при слиянии: сначала сделки, потом строки их слияний
  // (как у отката слияния сделок, merge/store.ts, lockedMerge).
  if (pending.length > 0) {
    const deals = await lockDeals(
      ctx.db,
      pending.flatMap((row) => [row.survivor_id, row.merged_id]),
    )
    if (
      !dealsAllowed(
        ctx,
        deals.map((deal) => deal.owner_id),
      )
    ) {
      return refuse(403, 'MERGE_DEAL_FORBIDDEN')
    }
  }
  const nested = await nestedMerges(ctx.db, record.id)
  return atomically(ctx.db, () => undoLocked(ctx, record, merged, items, nested))
}

/**
 * Участие, которое добавили вложенные слияния сделок: основной контакт слитой сделки стал
 * участником оставшейся (deal-registry.ts, PARTICIPANTS, primary_participant). Слияние контактов
 * потом сняло это участие (контакт стал основным сделки или слился с её основным) и записало
 * снятое как перешедшее; откат контакта его не возвращает — его убирает откат слияния сделок.
 * Ключи — `сделка/контакт`.
 */
async function nestedParticipations(
  db: Kysely<Database>,
  nested: readonly MergeRow[],
): Promise<Set<string>> {
  const keys = new Set<string>()
  for (const row of nested) {
    for (const item of await movedItems(db, row.id)) {
      if (item.kind !== 'primary_participant') continue
      keys.add(`${row.survivor_id}/${(item.value as { contactId: string }).contactId}`)
    }
  }
  return keys
}

/**
 * Ключ `сделка/контакт` снятого слиянием контактов участия (contact-registry.ts, DEALS):
 * участие оставшегося (survivor_participant) или слитого (deal_participant с `dropped`); у
 * остального — null.
 */
function participationKey(pair: MergePair, item: MovedItem): string | null {
  if (item.kind === 'survivor_participant') return `${item.itemId}/${pair.survivorId}`
  if (item.kind === 'deal_participant' && (item.value as { dropped?: boolean }).dropped) {
    return `${item.itemId}/${pair.mergedId}`
  }
  return null
}

/**
 * Откат проверенного слияния: сначала перешедшее к контакту, потом вложенные слияния сделок (в
 * обратном порядке) — их проверки читают строки сделок заново, уже с вернувшимся контактом.
 * Отказ отката сделок (Refused) откатывает и возврат контакта. Последними уходят в корзину сделки
 * контакта, который лежит в ней: проверки выше видят их живыми и отказывают, как у живого контакта.
 */
async function undoLocked(
  ctx: MergeContext,
  record: MergeRow,
  merged: ContactRow,
  items: readonly MovedItem[],
  nested: readonly MergeRow[],
): Promise<UndoResult> {
  const pair = { survivorId: record.survivor_id, mergedId: record.merged_id }
  const survivorBefore = await snapshot(ctx, pair.survivorId)
  const mergedBefore = await snapshot(ctx, pair.mergedId)
  const added = await nestedParticipations(ctx.db, nested)
  const skipped = await restoreAll(
    CONTACT_MERGE_REGISTRY,
    ctx,
    pair,
    items.filter((item) => {
      const key = participationKey(pair, item)
      return key === null || !added.has(key)
    }),
  )
  // Контакт в корзине получает новую отметку: с нею туда же уйдут его сделки (ниже).
  const inTrash = merged.deleted_at !== null
  const { deleted_at: trashedAt } = await ctx.db
    .updateTable('contact')
    .set({
      merged_into_id: null,
      merged_at: null,
      ...(inTrash ? { deleted_at: sql<Date>`now()` } : {}),
      updated_at: sql`now()`,
    })
    .where('id', '=', pair.mergedId)
    .returning('deleted_at')
    .executeTakeFirstOrThrow()
  const undone = await markUndone(ctx, record.id)
  const deals = dealContext(ctx)
  const dealSkips: UndoSkip[] = []
  for (const row of [...nested].reverse()) {
    const undoneDeals = unwrap(
      await undoDealMerge(deals, row.id, record.id, trashedAt === null ? null : pair.mergedId),
    )
    dealSkips.push(...undoneDeals.skipped)
  }
  if (trashedAt !== null) {
    await DEAL_CONTACT_DEPENDENTS.trash(ctx, pair.mergedId, new Date(trashedAt))
  }
  const survivorAfter = await snapshot(ctx, pair.survivorId)
  const mergedAfter = await snapshot(ctx, pair.mergedId)
  await recordChanges(ctx, { type: 'contact', id: pair.survivorId }, [
    ...changesOf(survivorBefore, survivorAfter, LOGGED_FIELDS),
    { field: 'mergedContactId', before: pair.mergedId, after: null },
  ])
  await recordChanges(ctx, { type: 'contact', id: pair.mergedId }, [
    ...changesOf(mergedBefore, mergedAfter, LOGGED_FIELDS),
    { field: 'mergedIntoId', before: pair.survivorId, after: null },
    ...(merged.deleted_at !== null && trashedAt !== null
      ? [{ field: 'deletedAt', before: iso(merged.deleted_at), after: iso(trashedAt) }]
      : []),
  ])
  await audit.record(ctx.db, ctx.projectId, {
    action: 'contact.unmerged',
    actorId: ctx.actorId,
    ip: ctx.ip,
    entity: { type: 'contact', id: pair.survivorId },
    details: {
      mergeId: record.id,
      mergedContactId: pair.mergedId,
      skipped: skipped.map(({ kind, itemId, field, reason }) => ({ kind, itemId, field, reason })),
    },
  })
  await emitEvent(ctx, 'contact.unmerged', {
    contact_id: pair.survivorId,
    merged_contact_id: pair.mergedId,
  })
  const [merge] = await mergeViews(ctx.db, [undone])
  if (!merge) throw new Error('слияние пропало в той же транзакции')
  const own = await visibleSkips(ctx, 'contact', skipped)
  const hiddenTask = [...own, ...dealSkips].some((skip) => skip.kind === HIDDEN_TASK.kind)
  const shown = [
    ...own.filter((skip) => skip.kind !== HIDDEN_TASK.kind),
    ...dealSkips.filter((skip) => skip.kind === 'task'),
    ...(hiddenTask ? [HIDDEN_TASK] : []),
  ]
  if (trashedAt === null) {
    return {
      merge,
      contact: survivorAfter.view,
      mergedContact: mergedAfter.view,
      mergedInTrash: false,
      skipped: shown,
    }
  }
  // Слитого, пока он был скрыт, удалили в Pipedrive: он остался в корзине, и его карточка
  // отвечает 404. Персональных данных нет и здесь (тикет crm-integrations-api/29).
  return {
    merge,
    contact: survivorAfter.view,
    mergedContact: {
      ...mergedAfter.view,
      ...shownNameParts(merged),
      phones: [],
      emails: [],
      custom: {},
    },
    mergedInTrash: true,
    skipped: shown.map((skip) => ({ ...skip, value: null })),
  }
}

// ---- Маршруты --------------------------------------------------------------------------------

function respond<T>(c: Ctx, outcome: Result<T>) {
  return outcome.ok ? c.json(outcome.value as object) : fail(c, outcome)
}

/** Маршруты слияния контактов: `/v1/contacts/:id/merge…` (только сессия). */
export function contactMergeRoutes() {
  const edit = requirePermission('contacts', 'edit')
  return new Hono<PermissionsEnv>()
    .get('/:id/merges', requirePermission('contacts', 'view'), async (c) =>
      respond(c, await contactMerges(await mergeContext(c, 'contact'), c.req.param('id'))),
    )
    .post('/:id/merge/preview', edit, async (c) => {
      const mergedId = readMergedId(await readBody(c), 'contact')
      if (!mergedId.ok) return fail(c, mergedId)
      const ctx = await mergeContext(c, 'contact')
      return respond(
        c,
        await deadlockRefusal(ctx.db, () => preview(ctx, c.req.param('id'), mergedId.value)),
      )
    })
    .post('/:id/merge', edit, async (c) => {
      const request = readMergeRequest(await readBody(c))
      if (!request.ok) return fail(c, request)
      const ctx = await mergeContext(c, 'contact')
      return respond(
        c,
        await deadlockRefusal(ctx.db, () => mergeContacts(ctx, c.req.param('id'), request.value)),
      )
    })
}

/**
 * Ветка контакта общего отката `/v1/merges/:id/undo` (merge/deals.ts, mergesRoutes): право —
 * «контакты: изменять», охват проверяет откат. `id` — проверенный id слияния в нижнем регистре.
 */
export async function undoContactMerge(c: Ctx, id: string) {
  const access = await requestAccess(c)
  if (!access || !can(access.permissions, 'contacts', 'edit')) {
    return fail(c, refuse(403, 'PERMISSION_DENIED'))
  }
  const ctx = await mergeContext(c, 'contact')
  return respond(c, await deadlockRefusal(ctx.db, () => undoMerge(ctx, id)))
}
