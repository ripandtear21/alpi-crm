import { PIPEDRIVE_API_URL, type PipedriveClient, PipedriveError } from './client.ts'

// Выгрузка фильтров Pipedrive для переноса в CRM (тикет crm-filters/20; .scratch/crm-filters/spec.md,
// «Перенос фильтров из Pipedrive» — «Выгрузка» и «Какие фильтры»). Выбираются фильтры, которыми
// пользовались не раньше чем за N дней до выгрузки (`last_used_time` в `GET /filters`), или ровно
// перечисленные id. Для выбранных — условия (`GET /filters/:id`), плюс справочники для
// сопоставления (тикет 09) и сводка по срокам использования для сверки с
// docs/research/pipedrive-filters.md. В выгрузке есть имена и email сотрудников Pipedrive.

/** Сущности фильтров Pipedrive, которые переносятся (сделки, контакты, организации, задачи). */
export const FILTER_TYPES = ['deals', 'people', 'org', 'activity'] as const
export type FilterType = (typeof FILTER_TYPES)[number]

/** Справочники для сопоставления условий: ключ в файле выгрузки → путь API v1. */
export const DICTIONARY_PATHS = {
  users: '/users',
  pipelines: '/pipelines',
  stages: '/stages',
  dealFields: '/dealFields',
  personFields: '/personFields',
  organizationFields: '/organizationFields',
  productFields: '/productFields',
  activityFields: '/activityFields',
  activityTypes: '/activityTypes',
  products: '/products',
} as const
export type DictionaryKey = keyof typeof DICTIONARY_PATHS

export const DEFAULT_USED_WITHIN_DAYS = 30

const DAY_MS = 24 * 60 * 60 * 1000

/** Фильтр из списка `GET /filters`: что нужно для выбора. */
export interface FilterListItem {
  id: number
  type: string
  last_used_time: string | null
}

export type Selection = { usedWithinDays: number } | { only: ReadonlySet<number> }

export type UsageBucket = 'within7' | 'days8to30' | 'days31to90' | 'older' | 'never' | 'unreadable'

export interface TypeSummary {
  /** Фильтров этой сущности в Pipedrive. */
  total: number
  /** Сколько из них выгружено с условиями. */
  selected: number
  /** Распределение по последнему использованию. */
  lastUsed: Record<UsageBucket, number>
}

export interface PipedriveFiltersExport {
  format: 'alpi-crm/pipedrive-filters-export'
  version: 1
  exportedAt: string
  source: string
  selection: { usedWithinDays: number } | { only: number[]; notFound: number[] }
  summary: Record<FilterType, TypeSummary>
  /** Ответы `GET /filters/:id` выбранных фильтров как есть. */
  filters: unknown[]
  /** Ответ `GET /filters/helpers`: коды операторов и относительных дат. */
  helpers: unknown
  dictionaries: Record<DictionaryKey, unknown[]>
}

/**
 * Время из `last_used_time`. API v1 Pipedrive отдаёт «ГГГГ-ММ-ДД ЧЧ:ММ:СС» в UTC без пояса;
 * строка с поясом (ISO 8601) тоже принимается. null — ни разу не использован; undefined —
 * непонятное значение.
 */
function parseLastUsed(value: string | null): number | null | undefined {
  if (value === null) return null
  const v1 = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)
  if (!v1 && !iso) return undefined
  const ms = Date.parse(v1 ? `${value.replace(' ', 'T')}Z` : value)
  return Number.isNaN(ms) ? undefined : ms
}

/** Срок последнего использования фильтра относительно `now`. */
export function usageBucket(lastUsed: string | null, now: Date): UsageBucket {
  const ms = parseLastUsed(lastUsed)
  if (ms === null) return 'never'
  if (ms === undefined) return 'unreadable'
  const days = (now.getTime() - ms) / DAY_MS
  if (days <= 7) return 'within7'
  if (days <= 30) return 'days8to30'
  if (days <= 90) return 'days31to90'
  return 'older'
}

/**
 * Выбранные фильтры: `usedWithinDays` — `last_used_time` не раньше, чем за столько дней до `now`
 * (ни разу не использованные и с непонятной датой не выбираются); `only` — ровно эти id.
 */
export function selectFilters<T extends FilterListItem>(
  filters: readonly T[],
  selection: Selection,
  now: Date,
): T[] {
  if ('only' in selection) return filters.filter((f) => selection.only.has(f.id))
  const since = now.getTime() - selection.usedWithinDays * DAY_MS
  return filters.filter((f) => {
    const ms = parseLastUsed(f.last_used_time)
    return typeof ms === 'number' && ms >= since
  })
}

/** id фильтров из текста файла `--only`: целые положительные через пробелы, запятые или строки. */
export function parseIdList(text: string): number[] {
  const tokens = text.split(/[\s,]+/).filter(Boolean)
  if (tokens.length === 0) throw new Error('в файле нет ни одного id фильтра')
  const ids = new Set<number>()
  for (const token of tokens) {
    if (!/^[1-9]\d*$/.test(token) || !Number.isSafeInteger(Number(token))) {
      throw new Error(`«${token.slice(0, 40)}» — не id фильтра (нужно целое положительное число)`)
    }
    ids.add(Number(token))
  }
  return [...ids]
}

/** Список `GET /filters?type=` с проверкой полей, по которым идёт выбор и строится путь запроса. */
async function listFilters(client: PipedriveClient, type: FilterType): Promise<FilterListItem[]> {
  const data = (await client.get('/filters', { type })) ?? []
  if (!Array.isArray(data)) throw new PipedriveError(`Pipedrive прислал не список: GET /filters`)
  return data.map((item: unknown) => {
    const { id, last_used_time } = (item ?? {}) as Record<string, unknown>
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      throw new PipedriveError(`Pipedrive прислал фильтр без целого id: GET /filters?type=${type}`)
    }
    if (
      last_used_time !== null &&
      last_used_time !== undefined &&
      typeof last_used_time !== 'string'
    ) {
      throw new PipedriveError(`Pipedrive прислал непонятный last_used_time у фильтра ${id}`)
    }
    return { id, type, last_used_time: last_used_time ?? null }
  })
}

export interface ExportOptions {
  selection: Selection
  now: Date
  /** Ход выгрузки — без имён и email. */
  log?: (message: string) => void
}

/** Выгрузка фильтров, их условий и справочников из Pipedrive. */
export async function exportFilters(
  client: PipedriveClient,
  options: ExportOptions,
): Promise<PipedriveFiltersExport> {
  const { selection, now } = options
  const log = options.log ?? (() => {})

  const summary = {} as Record<FilterType, TypeSummary>
  const selected: FilterListItem[] = []
  for (const type of FILTER_TYPES) {
    const list = await listFilters(client, type)
    const chosen = selectFilters(list, selection, now)
    const lastUsed: Record<UsageBucket, number> = {
      within7: 0,
      days8to30: 0,
      days31to90: 0,
      older: 0,
      never: 0,
      unreadable: 0,
    }
    for (const f of list) lastUsed[usageBucket(f.last_used_time, now)]++
    summary[type] = { total: list.length, selected: chosen.length, lastUsed }
    selected.push(...chosen)
  }
  log(`Списки фильтров получены; загружаю условия выбранных (${selected.length})…`)

  const filters: unknown[] = []
  for (const f of selected) filters.push(await client.get(`/filters/${f.id}`))
  log('Условия загружены; загружаю справочники…')

  const helpers = await client.get('/filters/helpers')
  const dictionaries = {} as Record<DictionaryKey, unknown[]>
  for (const [key, path] of Object.entries(DICTIONARY_PATHS) as Array<[DictionaryKey, string]>) {
    dictionaries[key] = await client.getAll(path)
  }

  const found = new Set(selected.map((f) => f.id))
  return {
    format: 'alpi-crm/pipedrive-filters-export',
    version: 1,
    exportedAt: now.toISOString(),
    source: PIPEDRIVE_API_URL,
    selection:
      'only' in selection
        ? {
            only: [...selection.only],
            notFound: [...selection.only].filter((id) => !found.has(id)),
          }
        : { usedWithinDays: selection.usedWithinDays },
    summary,
    filters,
    helpers,
    dictionaries,
  }
}

const BUCKET_LABELS: Record<UsageBucket, string> = {
  within7: 'за 7 дней',
  days8to30: '8–30',
  days31to90: '31–90',
  older: 'раньше 90',
  never: 'ни разу',
  unreadable: 'дата непонятна',
}

/** Сводка выгрузки строками — только числа, без имён и email: её можно переписать в тикет. */
export function summaryLines(result: PipedriveFiltersExport): string[] {
  return FILTER_TYPES.map((type) => {
    const { total, selected, lastUsed } = result.summary[type]
    const buckets = (Object.keys(BUCKET_LABELS) as UsageBucket[])
      .filter((b) => b !== 'unreadable' || lastUsed.unreadable > 0)
      .map((b) => `${BUCKET_LABELS[b]} — ${lastUsed[b]}`)
      .join(', ')
    return `${type}: всего ${total}, выбрано ${selected}; использованы: ${buckets}`
  })
}
