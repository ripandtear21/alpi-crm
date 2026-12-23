import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { ARCHIVE_LISTS, type ArchiveList } from './archive.ts'
import {
  type EntityResult,
  entityDef,
  idField,
  LOAD_ENTITIES,
  type LoadContext,
  type LoadEntity,
  recordId,
} from './entities.ts'
import { filledFieldKeys, isPurchaseField, UNMAPPED_FIELD } from './fields.ts'
import { PENDING_LINK } from './issues.ts'
import { LABEL_FIELD_KEY } from './labels.ts'
import { leadCustomFields } from './leads.ts'
import { PIPEDRIVE_SOURCE, type PipedriveEntityType } from './links.ts'

// Последняя сверка первичной загрузки (тикет crm-pipedrive-sync/31): у каждой записи архива есть
// след — запись в CRM, открытая блокирующая проблема, причина в самой записи (удалена, архивный
// лид…) или ошибка записи. Счётчикам загрузки сверка не верит: читает архив и базу заново.
// Запись без следа значит, что загрузка её потеряла, — load.ts даёт ненулевой код выхода.
//
// - «Записано» — ссылка external_link хотя бы в одном проекте загрузки: копий у контакта и
//   организации несколько, полноту каждого проекта сверка не проверяет.
// - Записанная с открытой PENDING_LINK (связанной записи нет) — записана и отдельно посчитана в
//   `waiting`; не записанная из-за связи — `skipped` с этим кодом. Отложенного без следа нет.
// - Повтор id в списке — та же запись: считается в `repeated`, а не второй раз.
// - Поле Pipedrive записывается, только когда у него есть значения (entities.ts, filledByProject).
// - Итог — числа и id Pipedrive, без данных записей.

/** Номеров записей без следа в итоге на список. */
const MAX_MISSING_IDS = 20

export interface ListCheck {
  list: ArchiveList
  /** Строк в архиве = written + failed + repeated + missing + сумма skipped. */
  records: number
  written: number
  /** Из `written`: открыта PENDING_LINK — связанной записи в CRM ещё нет. */
  waiting: number
  /** Не записано с причиной: код проблемы или слова → число. */
  skipped: Record<string, number>
  failed: number
  repeated: number
  missing: number
  missingIds: string[]
}

type Verdict = 'written' | 'failed' | 'missing' | { skipped: string }
type Raw = Record<string, unknown>

/** Списки записей: тип ссылки, сущность проблем, поля ответственного (первое заполненное). */
const RECORDS = {
  organizations: { link: 'organization', issue: 'organization', owner: ['owner_id'] },
  persons: { link: 'contact', issue: 'person', owner: ['owner_id'] },
  deals: { link: 'deal', issue: 'deal', owner: ['owner_id'] },
  leads: { link: 'lead', issue: 'lead', owner: ['owner_id'] },
  archived_leads: { link: 'lead', issue: 'lead', owner: [] },
  activities: { link: 'task', issue: 'activity', owner: ['owner_id', 'creator_user_id'] },
  notes: { link: 'note', issue: 'note', owner: ['user_id'] },
} as const satisfies Partial<
  Record<ArchiveList, { link: PipedriveEntityType; issue: string; owner: readonly string[] }>
>

const FIELD_ISSUES = {
  deal_fields: ['deal', 'deal_field'],
  person_fields: ['contact', 'person_field'],
  organization_fields: ['organization', 'organization_field'],
} as const

const has = <K extends string>(record: Record<K, unknown>, key: string): key is K =>
  Object.hasOwn(record, key)

/** Причина в самой записи: такую загрузка и не пишет. */
function ownReason(list: ArchiveList, raw: Raw): string | null {
  if (raw.is_deleted === true || raw.status === 'deleted' || raw.active_flag === false) {
    return 'удалено в Pipedrive'
  }
  if (list === 'archived_leads' || raw.is_archived === true) {
    return list === 'leads' || list === 'archived_leads' ? 'архивный лид' : null
  }
  const attached = ['deal_id', 'lead_id', 'person_id', 'org_id'].some((key) => raw[key])
  return list === 'notes' && !attached ? 'ни к чему не привязана' : null
}

/** Номера Pipedrive со ссылкой типа `type` в проектах загрузки. */
async function linked(ctx: LoadContext, type: PipedriveEntityType): Promise<Set<string>> {
  const found = new Set<string>()
  for (const projectId of ctx.projects) {
    const rows = await withProject(ctx.db, projectId, (trx) =>
      trx
        .selectFrom('external_link')
        .select('external_id')
        .where('source', '=', PIPEDRIVE_SOURCE)
        .where('entity_type', '=', type)
        .execute(),
    )
    for (const row of rows) found.add(row.external_id)
  }
  return found
}

interface OpenIssue {
  entity: string
  pipedrive_id: string
  code: string
  blocking: boolean
}

/** Открытые проблемы проектов загрузки и аккаунта: `сущность:id` → код → блокирующая ли. */
async function openIssues(ctx: LoadContext): Promise<Map<string, Map<string, boolean>>> {
  const rows: OpenIssue[] = []
  for (const projectId of ctx.projects) {
    const own = await withProject(ctx.db, projectId, (trx) =>
      trx
        .selectFrom('pipedrive_issue')
        .select(['entity', 'pipedrive_id', 'code', 'blocking'])
        .where('resolved_at', 'is', null)
        .execute(),
    )
    for (const row of own) rows.push(row)
  }
  const account = await sql<OpenIssue>`
    select entity, pipedrive_id, code, blocking from pipedrive_account_issues()
    where resolved_at is null
  `.execute(ctx.db)
  for (const row of account.rows) rows.push(row)
  const found = new Map<string, Map<string, boolean>>()
  for (const { entity, pipedrive_id, code, blocking } of rows) {
    const key = `${entity}:${pipedrive_id}`
    const codes = found.get(key) ?? new Map<string, boolean>()
    codes.set(code, blocking || codes.get(code) === true)
    found.set(key, codes)
  }
  return found
}

/**
 * Сверяет списки архива записанных сущностей (`state.written`) с базой. `items` — записи списка
 * по одной, `state.results` — сохранённые ошибки записи.
 */
export async function checkLists(
  ctx: LoadContext,
  items: (list: ArchiveList) => AsyncIterable<unknown>,
  state: {
    written: ReadonlySet<LoadEntity>
    results: ReadonlyMap<LoadEntity, EntityResult>
  },
): Promise<ListCheck[]> {
  const issues = await openIssues(ctx)
  const routes = await ctx.routes()
  const blockingCode = (key: string) =>
    [...(issues.get(key) ?? [])].find(([, blocking]) => blocking)?.[0]

  // Что решают сделки, персоны и лиды для других списков: собирается, пока они читаются.
  const deletedDeals = new Set<number>()
  const filled = { deal: new Set<string>(), contact: new Set<string>(), organization: new Set() }
  let productsWanted = false
  const dealFields = state.written.has('field') ? await ctx.fields('deal') : null
  const note = (list: ArchiveList, raw: Raw) => {
    const fields = (entity: keyof typeof filled, record: unknown) => {
      if (dealFields) filledFieldKeys([record], filled[entity] as Set<string>)
    }
    if (list === 'persons') fields('contact', raw)
    if (list === 'organizations') fields('organization', raw)
    if (list === 'leads' && dealFields)
      fields('deal', { custom_fields: leadCustomFields(raw, dealFields) })
    if (list !== 'deals') return
    const id = recordId(raw)
    if (ownReason(list, raw) !== null && id !== null) deletedDeals.add(id)
    if (!routes.has(idField(raw, 'pipeline_id') ?? 0)) return
    fields('deal', raw)
    if (raw.is_deleted !== true && raw.products_count !== 0) productsWanted = true
  }

  /** Как судить запись списка: её номер и след. Ссылки читаются один раз на список. */
  async function judge(list: ArchiveList): Promise<(raw: Raw, id: string) => Verdict> {
    if (has(RECORDS, list)) {
      const { link, issue, owner } = RECORDS[list]
      const links = await linked(ctx, link)
      return (raw, id) => {
        const code = blockingCode(`${issue}:${id}`)
        if (code !== undefined) return { skipped: code }
        if (links.has(id)) return 'written'
        const reason = ownReason(list, raw)
        if (reason !== null) return { skipped: reason }
        // Без сопоставленного ответственного запись не пишется, а проблема — у пользователя.
        const ownerId = owner.map((key) => idField(raw, key)).find((n) => n !== null)
        const unknown = ownerId ? blockingCode(`user:${ownerId}`) : undefined
        return unknown === undefined ? 'missing' : { skipped: unknown }
      }
    }
    if (list === 'deal_products') {
      const links = await linked(ctx, 'deal_product')
      return (raw, id) => {
        if (links.has(id)) return 'written'
        const deal = idField(raw, 'deal_id') ?? 0
        const code = blockingCode(`deal_product:${deal}`)
        if (code !== undefined) return { skipped: code }
        return deletedDeals.has(deal) ? { skipped: 'сделка удалена в Pipedrive' } : 'missing'
      }
    }
    if (list === 'users') {
      const rows = await ctx.db.selectFrom('user').select('email').execute()
      const emails = new Set(rows.map((row) => row.email.toLowerCase()))
      return (raw, id) => {
        if (typeof raw.email === 'string' && emails.has(raw.email.toLowerCase())) return 'written'
        const code = blockingCode(`user:${id}`)
        return code === undefined ? 'missing' : { skipped: code }
      }
    }
    if (has(FIELD_ISSUES, list)) {
      const [entity, issue] = FIELD_ISSUES[list]
      const links = await linked(ctx, 'field')
      return (raw, id) => {
        if (links.has(id)) return 'written'
        if (isPurchaseField(entity, String(raw.name))) return { skipped: 'пишется товарами сделки' }
        if (issues.get(`${issue}:${id}`)?.has(UNMAPPED_FIELD)) return { skipped: UNMAPPED_FIELD }
        return filled[entity].has(id) ? 'missing' : { skipped: 'нет значений' }
      }
    }
    if (list === 'deal_labels') {
      const links = await linked(ctx, 'deal_label')
      return (raw) => {
        const options = Array.isArray(raw.options) ? raw.options : []
        if (options.every((o) => links.has(String((o as Raw).id)))) return 'written'
        const known = issues.get(`deal_field:${LABEL_FIELD_KEY}`)?.has(UNMAPPED_FIELD)
        return known ? { skipped: UNMAPPED_FIELD } : 'missing'
      }
    }
    if (list === 'activity_types') {
      const links = await linked(ctx, 'task_type')
      return (_raw, id) => (links.has(id) ? 'written' : 'missing')
    }
    if (list === 'products') {
      const links = await linked(ctx, 'product')
      return (_raw, id) => {
        if (links.has(id)) return 'written'
        return productsWanted ? 'missing' : { skipped: 'у сделок нет товаров' }
      }
    }
    const pipelines = await linked(ctx, 'pipeline')
    const stages = list === 'stages' ? await linked(ctx, 'stage') : null
    return (raw, id) => {
      if ((stages ?? pipelines).has(id)) return 'written'
      const reason = ownReason(list, raw)
      if (reason !== null) return { skipped: reason }
      if (stages) {
        const own = pipelines.has(String(raw.pipeline_id))
        return own ? 'missing' : { skipped: 'воронка не записана' }
      }
      if (!routes.has(Number(id))) return { skipped: 'нет маршрута' }
      const code = blockingCode(`pipeline:${id}`)
      return code === undefined ? 'missing' : { skipped: code }
    }
  }

  async function check(list: ArchiveList, entity: LoadEntity): Promise<ListCheck> {
    const out: ListCheck = {
      list,
      records: 0,
      written: 0,
      waiting: 0,
      skipped: {},
      failed: 0,
      repeated: 0,
      missing: 0,
      missingIds: [],
    }
    const result = state.results.get(entity)
    const failed = new Set(result?.failed.map((f) => String(f.id)))
    const verdictOf = await judge(list)
    const waits = (id: string) =>
      has(RECORDS, list) && issues.get(`${RECORDS[list].issue}:${id}`)?.has(PENDING_LINK) === true
    const seen = new Set<string>()
    for await (const item of items(list)) {
      const raw = (typeof item === 'object' && item !== null ? item : {}) as Raw
      note(list, raw)
      out.records += 1
      const id = String(raw.id ?? raw.key ?? raw.field_code ?? 0)
      if (id !== '0' && seen.has(id)) {
        out.repeated += 1
        continue
      }
      seen.add(id)
      // Ошибка строки товара — под номером её сделки.
      const failedId = list === 'deal_products' ? String(raw.deal_id) : id
      const verdict = failed.has(failedId) ? 'failed' : verdictOf(raw, id)
      if (typeof verdict === 'object') {
        out.skipped[verdict.skipped] = (out.skipped[verdict.skipped] ?? 0) + 1
        continue
      }
      out[verdict] += 1
      if (verdict === 'written' && waits(id)) out.waiting += 1
      if (verdict === 'missing' && out.missingIds.length < MAX_MISSING_IDS) out.missingIds.push(id)
    }
    // Ошибки прежних запусков, чьи id состояние не сохранило (load.ts, MAX_SAVED_FAILED).
    const unlisted = Math.min(out.missing, result?.unlisted ?? 0)
    out.missing -= unlisted
    out.failed += unlisted
    if (out.missing === 0) out.missingIds = []
    return out
  }

  const entityOf = new Map<ArchiveList, LoadEntity>()
  for (const name of LOAD_ENTITIES) {
    if (state.written.has(name)) for (const list of entityDef(name).lists) entityOf.set(list, name)
  }
  // Списки, по которым судят другие, — первыми; из них нужны и те, что сами не сверяются.
  const wanted = new Set<ArchiveList>()
  if (['dictionary', 'field', 'deal_product'].some((n) => state.written.has(n as LoadEntity))) {
    wanted.add('deals')
  }
  if (dealFields) for (const l of ['persons', 'organizations', 'leads'] as const) wanted.add(l)
  const checks = new Map<ArchiveList, ListCheck>()
  for (const list of ['organizations', 'persons', 'deals', 'leads', ...ARCHIVE_LISTS] as const) {
    const entity = entityOf.get(list)
    if (entity !== undefined && !checks.has(list)) checks.set(list, await check(list, entity))
    else if (entity === undefined && wanted.delete(list)) {
      for await (const raw of items(list)) note(list, (raw ?? {}) as Raw)
    }
  }
  return ARCHIVE_LISTS.flatMap((list) => checks.get(list) ?? [])
}
