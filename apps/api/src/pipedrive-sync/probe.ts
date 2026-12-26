// Пробный прогон по нашему Pipedrive (тикет crm-pipedrive-sync/05; docs/research/pipedrive-sync.md,
// раздел 5, этап 0): только чтение, только числа. Считает записи, нарушения правил CRM,
// заполненность полей по воронкам, поля брони, пакетов и оплаты, пользователей, расход бюджета,
// начало changelog и картинки в заметках. Пороги решений владельца 2026-12-04 (вопросы В1, В3,
// В5, В12, В13) проверяются этими числами.
//
// Персональные данные в отчёт не попадают: из записей берутся только id, коды, статусы, время и
// признак «поле пустое или нет». Названия — только у воронок, этапов, полей, вариантов полей и
// товаров каталога. Адрес картинки сводится к хосту и шаблону пути без id и имён. Значения
// changelog не читаются — только имена полей и время.
//
// Маршруты воронок (тикет 32) прогон получает готовыми: базу читает команда (cli/pipedrive-sync.ts).
// Не прочитала — «не проверено», а не «маршрута нет».
//
// Что CRM переносит с изменениями (тикет 33) — скидка суммой, отрицательная цена, лишние метки,
// результат, важность и язык задачи — считается правилами самой загрузки (deal-products.ts, labels.ts,
// task-priority.ts). Прогон остановился посередине — числа названы неполными, а не нулём.
//
// Группы полей (тикет 34): в какую группу загрузка положит каждое поле, по её же таблице
// (field-groups.ts) — чтобы сверить группы с экраном Pipedrive до загрузки.
//
// Владелец запускает прогон один раз, поэтому неполный отчёт должен быть виден сразу: чего нет —
// первой строкой (probeGaps), и код выхода команды не 0. Полей, которых Pipedrive не прислал, повтор
// не вернёт: они названы там же (missingFields), но код от них не меняется. Длинные списки читаются
// по странице, в памяти — только счётчики и id. Перед каждым шагом команда получает посчитанное
// (`save`).
//
// Клиент — общий клиент Pipedrive (pipedrive-filters/client.ts): только GET, токен в заголовке,
// предел расхода `maxTokens`. Заголовки лимита снимает обёртка над fetch — клиент хранит только
// четыре известных.

import {
  type AmountDiscountRule,
  type FieldEntity,
  MAX_LABELS_PER_DEAL,
  type TaxMethod,
} from '@alpi/shared'
import { MAX_AMOUNT } from '../deals/store.ts'
import {
  createPipedriveClient,
  isPipedriveHost,
  PipedriveBlocked,
  type PipedriveBudget,
  PipedriveBudgetExceeded,
  PipedriveDailyLimit,
  PipedriveError,
  PipedriveRateLimited,
  type PipedriveSyncClient,
  requestWeight,
} from '../pipedrive-filters/client.ts'
import {
  asksDealProducts,
  DEAL_PRODUCTS_BATCH,
  DEAL_PRODUCTS_PATH,
  sumDiff,
  toDealProduct,
} from './deal-products.ts'
import { crmAmount, isOpenDeal } from './deals.ts'
import {
  FIELD_ENTITY_NAMES,
  FIELD_GROUPS,
  PIPEDRIVE_FIELD_GROUP,
  tableGroup,
} from './field-groups.ts'
import { becomesField, crmFieldType } from './fields.ts'
import { pdLabelIds } from './labels.ts'
import type { PipedriveRoute } from './routes.ts'
import { TASK_FIELDS_PATH, taskPriorities } from './task-priority.ts'
import { loadsTaskField, TASKS_PATH } from './tasks.ts'

/** Предел расхода прогона по умолчанию, токенов (п. 7 тикета). */
export const DEFAULT_PROBE_MAX_TOKENS = 100_000

/** Поля брони и пакетов — строки товаров (ответ владельца B, тикеты 08 и 27). */
export const PACKAGE_FIELD_NAMES = ['Пакет', 'Пакет послуг'] as const
export const BOOKING_FIELD_NAMES = ['Дата брони', 'Після броні'] as const
/** Поля оплаты — обычные поля 1:1 (решение владельца 2026-12-04, тикет 08). */
export const PAYMENT_FIELD_NAMES = [
  'Страница оплаты',
  'Дата (страница оплаты)',
  'Сделка WFP',
  'Планирует оплату',
] as const

/** Сколько сделок проверить по changelog (п. 6 тикета: 5–10 сделок разных лет). */
const CHANGELOG_DEALS = 10
/** Сколько страниц changelog одной сделки читать самое большее. */
const CHANGELOG_MAX_PAGES = 5
/**
 * Цена запроса по `x-token-cost` описания API Pipedrive (openapi-v2.yaml, 2026-12-23) там, где общий
 * `requestWeight` её занижает: с ним прогон потратил бы больше своего предела.
 */
const REQUEST_COST: Readonly<Record<string, number>> = {
  '/api/v2/deals/archived': 50,
  [DEAL_PRODUCTS_PATH]: 20,
  '/api/v2/dealFields': 20,
  '/api/v2/personFields': 20,
  '/api/v2/organizationFields': 20,
  [TASK_FIELDS_PATH]: 20,
}
/** Повторов запроса после сбоя (5xx, таймаут, обрыв): паузы 2, 4, 8 и 16 с. */
const FAILURE_RETRIES = 4
/** Слово в названии поля задачи, по которому это поле языка: у Pipedrive своего поля языка нет. */
const LANGUAGE_WORD = /^(язык(|а|у|и|ов|ом|ам|ами|ах)|мов(|а|и|і|у|ою|ам|ами|ах)|languages?)$/
const DEAL_INCLUDE_FIELDS = 'products_count,participants_count,followers_count'

/** Поля сделки, без которых число о ней неизвестно, а не 0. */
const DEAL_GAP_FIELDS = [
  'products_count',
  'participants_count',
  'followers_count',
  'label_ids',
] as const
type DealGapField = (typeof DEAL_GAP_FIELDS)[number]

type Rec = Record<string, unknown>
/** Куда отнесена сделка — ровно одно; `archived` — остальные архивные: открытая из архива — `open`. */
type DealColumn = 'open' | 'won' | 'lost' | 'deleted' | 'archived'
const DEAL_COLUMNS: DealColumn[] = ['open', 'won', 'lost', 'deleted', 'archived']
/** `openArchived` — сколько из `open` лежит в архиве Pipedrive. */
type DealRow = Record<DealColumn | 'openArchived', number>
/** Столбцы таблицы по порядку. */
const TABLE_COLUMNS = ['open', 'openArchived', 'won', 'lost', 'deleted', 'archived'] as const

interface FieldDef {
  code: string
  name: string
  type: string
  custom: boolean
  options: Map<number, string>
}

export interface FieldStat {
  key: string
  name: string
  type: string
  /** Непустых значений по id воронки (`''` — сделка без воронки); у контактов и организаций — `''`. */
  nonEmpty: Map<string, number>
}

export interface KeyFieldStat {
  name: string
  group: 'package' | 'booking' | 'payment'
  /** Найденные поля с этим названием (их может быть и больше одного). */
  matches: Array<{ key: string; type: string; nonEmpty: number }>
}

export interface PackageStat {
  name: string
  key: string
  dealsWithValue: number
  /** `null` — не посчитано: Pipedrive прислал не у всех сделок `products_count`. */
  dealsWithValueAndProducts: number | null
  /** Сделок, где среди товаров есть товар с названием варианта поля; `null` — не посчитано. */
  dealsWithMatchingProduct: number | null
  /** Сделок с пакетом и товарами, строк которых Pipedrive не прислал: есть — число выше неполное. */
  dealsWithoutLines: number
  /** `null` — не посчитано: шаг «товары каталога» не прошёл. */
  variantsWithoutProduct: string[] | null
}

export interface ImagePattern {
  kind: string
  pattern: string
  images: number
  notes: number
}

export interface ChangelogSample {
  year: string
  entries: number
  earliest: string | null
  fields: string[]
  truncated: boolean
}

/**
 * С чем сошлось поле `sum` строки со скидкой суммой: `line` — скидка на всю строку, `unit` — на
 * единицу, `both` — с обоими (так при количестве 1), `none` — ни с одним; `missing` — `sum` нет.
 */
export type SumMatch = 'line' | 'unit' | 'both' | 'none' | 'missing'

/** Строки товаров, которые загрузка меняет. Прочитаны не у всех сделок — числа неполные. */
export interface DealLineStat {
  /** Сделок, у которых загрузка спросит товары, и у скольких из них товары прочитаны. */
  dealsWanted: number
  dealsRead: number
  /** Сделок с `products_count > 0`, на которые Pipedrive не прислал ни одной строки: не прочитаны. */
  dealsSilent: number
  /** Справочно: сделок, где строки пришли, но меньше, чем в `products_count`. */
  dealsFewer: number
  amountDiscount: { lines: number; deals: Set<number> }
  negativePrice: { lines: number; deals: Set<number> }
  sums: Record<SumMatch, number>
  /** Сумма сошлась, только если прибавить налог сверх цены. */
  withTax: number
  /** Строк с налогом среди `none`. */
  noneTaxed: number
  /** Строк не той формы (и без `deal_id`): загрузка их не примет, в остальные числа они не вошли. */
  unreadable: number
}

/** Задачи со значением поля, которого загрузка не знает; `variants` — задач по вариантам. */
export interface TaskFieldStat {
  name: string
  /** Поле в ответе Pipedrive; свои поля аккаунта — `custom_fields`. */
  field: string
  tasks: number
  variants: Map<string, number>
  /** Задач, у которых Pipedrive этого поля не прислал: хоть одна — число неполное. */
  missing: number
}

export interface TaskVariantStat {
  /** Все страницы задач прочитаны. */
  complete: boolean
  /** Прочитано задач (без удалённых). */
  read: number
  outcome: TaskFieldStat
  /**
   * Важность, которую загрузка не поймёт (taskPriorities); `null` — справочник полей задач не
   * прочитан, и судить о номерах не по чему.
   */
  priority: TaskFieldStat | null
  /** Поля языка; `null` — справочник полей задач не прочитан, пусто — по названию не нашлось. */
  languages: TaskFieldStat[] | null
}

export interface LimitHeader {
  name: string
  first: string
  last: string
}

/**
 * Маршруты и список «не переносить» из базы (routes.ts). `unchecked` — не прочитаны: почему и что
 * сделать, предложениями для отчёта — без адреса базы и имени роли.
 */
export type ProbeRoutes =
  | { list: readonly PipedriveRoute[]; skipped: readonly number[] }
  | { unchecked: string }

/** Записей с суммой меньше 0 и больше предела CRM (crmAmount): загрузка запишет им 0. */
export interface AmountStat {
  below: number
  above: number
}

export interface ProbeResult {
  /** Начало прогона, UTC. */
  startedAt: Date
  maxTokens: number
  routes: ProbeRoutes
  /** Почему прогон остановлен раньше конца; `null` — дошёл до конца. */
  stopped: string | null
  /** Шаг, который идёт или на котором прогон остановлен; `null` — все шаги позади. */
  step: string | null
  /** Шаги, которые не удались (ответ Pipedrive не тот), — прогон шёл дальше. */
  skipped: Array<{ stage: string; reason: string }>
  users?: { active: number; disabled: number }
  pipelines?: Array<{ id: number; name: string; deleted: boolean; stages: string[] }>
  deals?: {
    total: number
    byPipeline: Map<string, DealRow>
    withoutContact: number
    withoutContactOpen: number
    /** Пары «контакт и воронка» с двумя и больше открытыми сделками: по воронке — пар и сделок. */
    openPairs: Map<string, { pairs: number; deals: number }>
    /** Разных контактов в этих парах: с парами в двух воронках — один. */
    openPairContacts: number
    currencies: Map<string, number>
    lostWithoutReason: number
    unknownOwnerDeals: number
    unknownOwners: number
    /**
     * Сделок с товарами, участниками, подписчиками; `null` — не посчитано: Pipedrive прислал
     * `products_count`, `participants_count` или `followers_count` не у каждой сделки.
     */
    withProducts: number | null
    participantsAbove0: number | null
    participantsAbove1: number | null
    followersAbove0: number | null
    followersAbove1: number | null
    /** Сделок, у которых Pipedrive не прислал поле. */
    missing: Record<DealGapField, number>
    customKeysSeen: number
    /**
     * Метки (без удалённых сделок): сделок, у которых их больше MAX_LABELS_PER_DEAL, и самое большее
     * у одной; `null` — не посчитано: Pipedrive прислал `label_ids` не у каждой сделки.
     */
    labels: { over: number; max: number } | null
    /** Сделки (без удалённых) с суммой, которой CRM не хранит. */
    amounts: AmountStat
  }
  /** Нет — шаг «сделки» не прошёл. */
  lines?: DealLineStat
  /** Нет — до задач прогон не дошёл. */
  taskVariants?: TaskVariantStat
  dealFields?: FieldStat[]
  personFields?: FieldStat[]
  organizationFields?: FieldStat[]
  keyFields?: KeyFieldStat[]
  packages?: PackageStat[]
  /** `null` — не посчитано: `names` — шаг «товары каталога» не прошёл, `notVariants` — он или «поля». */
  products?: { names: string[] | null; notVariants: string[] | null }
  changelog?: ChangelogSample[]
  persons?: { total: number; deleted: number; unknownOwners: number; customKeysSeen: number }
  organizations?: { total: number; deleted: number; unknownOwners: number; customKeysSeen: number }
  activities?: { done: number; undone: number; deleted: number }
  /** `amounts` — у активных: архивные лиды в CRM не переносятся. `null` — шаг не прошёл. */
  leads?: { active: number | null; archived: number | null; amounts: AmountStat | null }
  files?: { total: number; totalBytes: number; withNote: number; inline: number }
  notes?: {
    total: number
    withImg: number
    images: ImagePattern[]
    /** `null` — не посчитано: шаг «файлы» не прошёл. */
    withImgAndNoteFile: number | null
    imagesMatchingFileId: number | null
  }
  limits: LimitHeader[]
  budget: PipedriveBudget | null
}

export interface ProbeOptions {
  token: string
  maxTokens: number
  now: Date
  routes: ProbeRoutes
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  /** Ход прогона: какой шаг идёт (без данных). */
  log?: (message: string) => void
  /** Посчитанное до начала очередного шага: останется, если процесс оборвётся (память, Ctrl+C). */
  save?: (partial: ProbeResult) => Promise<void>
}

/** Заголовки лимита: `x-ratelimit-*`, дневной остаток, `retry-after` и подобные. */
const LIMIT_HEADER = /ratelimit|rate-limit|daily|requests-left|retry-after|quota|token/i

/**
 * Обёртка над fetch: запоминает первое и последнее значение каждого заголовка лимита. Значение
 * не числом не показывается — в заголовке может оказаться что угодно.
 */
export function recordLimitHeaders(inner: typeof fetch) {
  const seen = new Map<string, { first: string; last: string }>()
  const wrapped = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await inner(input, init)
    res.headers.forEach((value, name) => {
      if (!LIMIT_HEADER.test(name)) return
      const shown = /^-?\d+(\.\d+)?$/.test(value.trim()) ? value.trim() : '(не число)'
      const prev = seen.get(name)
      seen.set(name, { first: prev?.first ?? shown, last: shown })
    })
    return res
  }) as typeof fetch
  return {
    fetch: wrapped,
    headers: (): LimitHeader[] =>
      [...seen.entries()]
        .map(([name, v]) => ({ name, ...v }))
        .sort((a, b) => a.name.localeCompare(b.name)),
  }
}

/** Прогон целиком: создаёт клиента с пределом `maxTokens` и собирает числа. */
export async function probePipedrive(options: ProbeOptions): Promise<ProbeResult> {
  const recorder = recordLimitHeaders(options.fetch ?? fetch)
  const client = createPipedriveClient({
    token: options.token,
    maxTokens: options.maxTokens,
    // Страницы v1 бывают по 100 записей: при пределе страниц по умолчанию (1000) список заметок
    // оборвался бы на 100 тыс. От бесконечного обхода защищает предел токенов.
    maxPages: Number.POSITIVE_INFINITY,
    weight: (path, kind) => REQUEST_COST[path] ?? requestWeight(path, kind),
    // Прогон не продолжается с места остановки: короткий сбой Pipedrive или сети он пережидает сам.
    retryFailures: FAILURE_RETRIES,
    fetch: recorder.fetch,
    ...(options.sleep ? { sleep: options.sleep } : {}),
  })
  const result: ProbeResult = {
    startedAt: options.now,
    maxTokens: options.maxTokens,
    routes: options.routes,
    stopped: null,
    step: null,
    skipped: [],
    limits: [],
    budget: null,
  }
  const log = options.log ?? (() => {})
  const measure = () => ({ limits: recorder.headers(), budget: client.budget() })
  /** Начало шага: ход прогона и посчитанное до него. */
  const begin = async (step: string) => {
    log(`Шаг: ${step}`)
    result.step = step
    const stopped = 'прогон оборвался или ещё идёт'
    await options.save?.({ ...result, ...measure(), stopped })
  }
  try {
    await collect(client, result, begin, log)
    result.step = null
  } catch (error) {
    if (error instanceof PipedriveError) {
      // Текст ошибок клиента — метод, путь и код ответа, без тела и без токена.
      const message = withoutIds(error.message)
      result.stopped =
        error instanceof PipedriveBudgetExceeded
          ? `${message}. Предел прогона — --max-tokens ${options.maxTokens}; отчёт неполный`
          : message
    } else {
      // Ошибка самого прогона не уносит уже посчитанного. В отчёт — только её вид: в тексте может
      // оказаться значение записи.
      const kind = error instanceof Error ? error.name : typeof error
      log(`Внутренняя ошибка прогона: ${error instanceof Error ? error.message : String(error)}`)
      result.stopped = `внутренняя ошибка прогона (${kind})`
    }
  }
  return Object.assign(result, measure())
}

async function collect(
  client: PipedriveSyncClient,
  result: ProbeResult,
  begin: (step: string) => Promise<void>,
  log: (message: string) => void,
): Promise<void> {
  /**
   * Шаг: ошибка ответа Pipedrive записывается, и прогон идёт дальше; бюджет, блокировка, дневной
   * лимит и 429 подряд — стоп (следующие запросы тоже не пройдут, а запросы после 429 ведут к
   * блокировке). `true` — шаг прошёл целиком.
   */
  async function stage(name: string, fn: () => Promise<void>): Promise<boolean> {
    await begin(name)
    try {
      await fn()
      return true
    } catch (error) {
      if (
        error instanceof PipedriveBudgetExceeded ||
        error instanceof PipedriveBlocked ||
        error instanceof PipedriveDailyLimit ||
        error instanceof PipedriveRateLimited
      ) {
        throw error
      }
      if (!(error instanceof PipedriveError)) throw error
      result.skipped.push({ stage: name, reason: withoutIds(error.message) })
      return false
    }
  }

  // Пользователи — без обёртки: не прочитались (например, 401 — токен не принят) — дальше незачем.
  await begin('пользователи')
  const users = list(await client.getAll('/v1/users'))
  const userIds = new Set(users.map((u) => id(u.id)).filter((v) => v !== null))
  result.users = {
    active: users.filter((u) => u.active_flag === true).length,
    disabled: users.filter((u) => u.active_flag !== true).length,
  }

  const pipelineNames = new Map<string, string>()
  await stage('воронки и этапы', async () => {
    const pipelines = await readCursor(client, '/api/v2/pipelines')
    const stages = await readCursor(client, '/api/v2/stages')
    result.pipelines = pipelines.map((p) => {
      const pid = id(p.id) ?? 0
      pipelineNames.set(String(pid), text(p.name))
      return {
        id: pid,
        name: text(p.name),
        deleted: p.is_deleted === true,
        stages: stages.filter((s) => id(s.pipeline_id) === pid).map((s) => text(s.name)),
      }
    })
  })

  let dealFields: FieldDef[] = []
  let personFields: FieldDef[] = []
  let orgFields: FieldDef[] = []
  const fieldsRead = await stage('поля', async () => {
    dealFields = fieldDefs(await readCursor(client, '/api/v2/dealFields'))
    personFields = fieldDefs(await readCursor(client, '/api/v2/personFields'))
    orgFields = fieldDefs(await readCursor(client, '/api/v2/organizationFields'))
  })

  const catalog = new Map<number, string>()
  const catalogRead = await stage('товары каталога', async () => {
    for (const p of await readCursor(client, '/api/v2/products')) {
      const pid = id(p.id)
      if (pid !== null) catalog.set(pid, text(p.name))
    }
  })

  // Сделки: один проход по списку, в памяти — только счётчики и id.
  const deals = newDealStats()
  const dealCounter = new FieldCounter(dealFields)
  const packageFields = PACKAGE_FIELD_NAMES.flatMap((name) => findFields(dealFields, name))
  const packageDeals = new Map<string, { withValue: number; candidates: Map<number, string[]> }>(
    packageFields.map((f) => [f.code, { withValue: 0, candidates: new Map() }]),
  )
  const dealIdsByYear = new Map<string, number[]>()
  const pairs = new Map<string, number>()
  const unknownOwners = new Set<number>()
  const { missing } = deals
  const above = { products0: 0, participants0: 0, participants1: 0, followers0: 0, followers1: 0 }
  const labels = { over: 0, max: 0 }
  const lines = newLineStat()
  /**
   * Сделки, у которых загрузка спросит товары, а прогон ещё не спрашивал, с их `products_count`;
   * `null` — Pipedrive его не прислал.
   */
  const unreadLines = new Map<number, number | null>()

  /** Сделку убрали в архив между чтением двух списков — она в обоих: считается один раз, как загрузкой. */
  const seen = new Set<number>()

  const addDeal = (d: Rec, archived: boolean) => {
    const dealId = id(d.id)
    if (dealId !== null) {
      if (seen.has(dealId)) return
      seen.add(dealId)
    }
    const pipeline = String(id(d.pipeline_id) ?? '')
    const status = text(d.status)
    // Открытая — по правилу загрузки: архив Pipedrive её открытой быть не мешает.
    const open = isOpenDeal(d)
    const column: DealColumn = open
      ? 'open'
      : archived
        ? 'archived'
        : d.is_deleted !== true && (status === 'won' || status === 'lost')
          ? status
          : 'deleted'
    deals.total++
    const row = deals.byPipeline.get(pipeline) ?? emptyRow()
    row[column]++
    if (open && archived) row.openArchived++
    deals.byPipeline.set(pipeline, row)

    const person = id(d.person_id)
    if (person === null) {
      deals.withoutContact++
      if (open) deals.withoutContactOpen++
    } else if (open) {
      const pair = `${person}:${pipeline}`
      pairs.set(pair, (pairs.get(pair) ?? 0) + 1)
    }
    inc(deals.currencies, currencyCode(d.currency))
    if (status === 'lost' && isEmptyValue(d.lost_reason)) deals.lostWithoutReason++
    const owner = id(d.owner_id)
    if (owner !== null && !userIds.has(owner)) {
      deals.unknownOwnerDeals++
      unknownOwners.add(owner)
    }
    const products = numberOrNull(d.products_count)
    const participants = numberOrNull(d.participants_count)
    const followers = numberOrNull(d.followers_count)
    if (products === null) missing.products_count++
    else if (products > 0) above.products0++
    if (participants === null) missing.participants_count++
    else {
      if (participants > 0) above.participants0++
      if (participants > 1) above.participants1++
    }
    if (followers === null) missing.followers_count++
    else {
      if (followers > 0) above.followers0++
      if (followers > 1) above.followers1++
    }

    // Удалённая сделка в CRM не попадёт: ни её метки, ни её товары не меняются.
    const deleted = d.is_deleted === true || status === 'deleted'
    if (!deleted) {
      if (d.label_ids === undefined) missing.label_ids++
      const count = pdLabelIds(d.label_ids).length
      if (count > MAX_LABELS_PER_DEAL) labels.over++
      countAmount(deals.amounts, d.value)
      labels.max = Math.max(labels.max, count)
    }
    if (dealId !== null && asksDealProducts({ deleted, productsCount: products })) {
      unreadLines.set(dealId, products)
    }

    const custom = rec(d.custom_fields)
    dealCounter.add(custom, pipeline)
    for (const field of packageFields) {
      const value = custom[field.code]
      if (isEmptyValue(value)) continue
      const stat = packageDeals.get(field.code)
      if (!stat) continue
      stat.withValue++
      if ((products ?? 0) > 0 && dealId !== null) {
        stat.candidates.set(dealId, optionLabels(value, field.options))
      }
    }

    const year = /^(\d{4})-/.exec(text(d.add_time))?.[1]
    if (year && dealId !== null) {
      const ids = dealIdsByYear.get(year) ?? []
      if (ids.length < 3) ids.push(dealId)
      dealIdsByYear.set(year, ids)
    }
  }

  const dealsRead = await stage('сделки', async () => {
    const query = { status: 'open,won,lost,deleted', include_fields: DEAL_INCLUDE_FIELDS }
    for await (const page of client.getAllCursor('/api/v2/deals', query)) {
      for (const d of list(page)) addDeal(d, false)
    }
    log('Шаг: архивные сделки')
    for await (const page of client.getAllCursor('/api/v2/deals/archived', query)) {
      for (const d of list(page)) addDeal(d, true)
    }
  })
  deals.unknownOwners = unknownOwners.size
  deals.customKeysSeen = dealCounter.keysSeen.size
  const pairContacts = new Set<string>()
  for (const [pair, count] of pairs) {
    if (count < 2) continue
    const colon = pair.indexOf(':')
    const pipeline = pair.slice(colon + 1)
    pairContacts.add(pair.slice(0, colon))
    const stat = deals.openPairs.get(pipeline) ?? { pairs: 0, deals: 0 }
    stat.pairs++
    stat.deals += count
    deals.openPairs.set(pipeline, stat)
  }
  deals.openPairContacts = pairContacts.size
  const known = (field: DealGapField, n: number) => (missing[field] === 0 ? n : null)
  deals.withProducts = known('products_count', above.products0)
  deals.participantsAbove0 = known('participants_count', above.participants0)
  deals.participantsAbove1 = known('participants_count', above.participants1)
  deals.followersAbove0 = known('followers_count', above.followers0)
  deals.followersAbove1 = known('followers_count', above.followers1)
  deals.labels = missing.label_ids === 0 ? labels : null
  lines.dealsWanted = unreadLines.size
  // Шаг «сделки» или «поля» не прошёл целиком — числа неполные: в отчёт они не идут (шаг уже в
  // разделе «Не посчитано»), а не выдаются за настоящие нули.
  const dealNumbersKnown = dealsRead && fieldsRead
  if (dealsRead) {
    result.deals = deals
    result.lines = lines
  }
  if (dealNumbersKnown) result.dealFields = dealCounter.stats()

  /**
   * Товары сделок `ids` пачками; каждая сделка спрашивается один раз. Товары у сделки есть, а строк
   * не пришло — она не прочитана: иначе пустой ответ Pipedrive стал бы нулём.
   */
  async function readLines(
    ids: number[],
    each: (dealId: number, item: Rec) => void = () => {},
  ): Promise<void> {
    for (let i = 0; i < ids.length; i += DEAL_PRODUCTS_BATCH) {
      const batch = ids.slice(i, i + DEAL_PRODUCTS_BATCH)
      const items = await readCursor(client, DEAL_PRODUCTS_PATH, { deal_ids: batch.join(',') })
      /** Строк пришло, по сделкам. */
      const answered = new Map<number, number>()
      for (const item of items) {
        const dealId = id(item.deal_id)
        if (dealId === null) {
          lines.unreadable++
          continue
        }
        answered.set(dealId, (answered.get(dealId) ?? 0) + 1)
        if (unreadLines.has(dealId)) countLine(lines, dealId, item)
        each(dealId, item)
      }
      for (const dealId of batch) {
        const promised = unreadLines.get(dealId) ?? 0
        if (!unreadLines.delete(dealId)) continue
        const got = answered.get(dealId) ?? 0
        if (promised > 0 && got === 0) {
          lines.dealsSilent++
          continue
        }
        lines.dealsRead++
        if (got < promised) lines.dealsFewer++
      }
    }
  }

  if (dealNumbersKnown)
    result.keyFields = [
      ...PACKAGE_FIELD_NAMES.map((name) => keyField(name, 'package')),
      ...BOOKING_FIELD_NAMES.map((name) => keyField(name, 'booking')),
      ...PAYMENT_FIELD_NAMES.map((name) => keyField(name, 'payment')),
    ]
  function keyField(name: string, group: KeyFieldStat['group']): KeyFieldStat {
    return {
      name,
      group,
      matches: findFields(dealFields, name).map((f) => ({
        key: f.code,
        type: f.type,
        nonEmpty: dealCounter.total(f.code),
      })),
    }
  }

  if (dealNumbersKnown)
    await stage('товары сделок с пакетом', async () => {
      const candidates = new Set<number>()
      for (const stat of packageDeals.values())
        for (const dealId of stat.candidates.keys()) candidates.add(dealId)
      const productNames = new Map<number, Set<string>>()
      await readLines([...candidates], (dealId, item) => {
        const productId = id(item.product_id)
        const name = (productId !== null ? catalog.get(productId) : undefined) ?? text(item.name)
        const names = productNames.get(dealId) ?? new Set<string>()
        names.add(normalize(name))
        productNames.set(dealId, names)
      })
      const catalogNames = new Set([...catalog.values()].map(normalize))
      result.packages = packageFields.map((field) => {
        const stat = packageDeals.get(field.code) ?? {
          withValue: 0,
          candidates: new Map<number, string[]>(),
        }
        let matching = 0
        let dealsWithoutLines = 0
        for (const [dealId, labels] of stat.candidates) {
          const names = productNames.get(dealId)
          if (!names) dealsWithoutLines++
          else if (labels.some((label) => names.has(normalize(label)))) matching++
        }
        return {
          name: field.name,
          key: field.code,
          dealsWithValue: stat.withValue,
          dealsWithValueAndProducts: deals.withProducts !== null ? stat.candidates.size : null,
          dealsWithMatchingProduct: deals.withProducts !== null ? matching : null,
          dealsWithoutLines,
          variantsWithoutProduct: catalogRead
            ? [...field.options.values()].filter((label) => !catalogNames.has(normalize(label)))
            : null,
        }
      })
    })
  const variantNames = new Set(packageFields.flatMap((f) => [...f.options.values()].map(normalize)))
  result.products = {
    names: catalogRead ? [...catalog.values()] : null,
    notVariants:
      catalogRead && fieldsRead
        ? [...catalog.values()].filter((name) => !variantNames.has(normalize(name)))
        : null,
  }

  if (dealsRead)
    await stage('changelog сделок', async () => {
      const fieldNames = new Map(dealFields.map((f) => [f.code, f.name]))
      const samples: ChangelogSample[] = []
      for (const { year, dealId } of pickChangelogDeals(dealIdsByYear, CHANGELOG_DEALS)) {
        let entries = 0
        let earliest: string | null = null
        const fields = new Set<string>()
        let pages = 0
        let truncated = false
        for await (const page of client.getAllCursor(`/v1/deals/${dealId}/changelog`)) {
          for (const entry of list(page)) {
            entries++
            const time = /^(\d{4}-\d{2}-\d{2})/.exec(text(entry.time))?.[1] ?? null
            if (time && (earliest === null || time < earliest)) earliest = time
            fields.add(changelogFieldName(text(entry.field_key), fieldNames))
          }
          if (++pages >= CHANGELOG_MAX_PAGES) {
            truncated = true
            break
          }
        }
        samples.push({ year, entries, earliest, fields: [...fields].sort(), truncated })
      }
      result.changelog = samples
    })

  await stage('контакты', async () => {
    // Шаг «поля» не прошёл — полей контактов и организаций в отчёте нет (а не пустой список).
    result.persons = await countPeople(client, '/api/v2/persons', personFields, userIds, (s) => {
      if (fieldsRead) result.personFields = s
    })
  })
  await stage('организации', async () => {
    result.organizations = await countPeople(
      client,
      '/api/v2/organizations',
      orgFields,
      userIds,
      (s) => {
        if (fieldsRead) result.organizationFields = s
      },
    )
  })

  let taskFields: Rec[] = []
  const taskFieldsRead = await stage('поля задач', async () => {
    taskFields = await readCursor(client, TASK_FIELDS_PATH)
  })
  await stage('задачи', async () => {
    const stat = { done: 0, undone: 0, deleted: 0 }
    const optionsOf = (code: string) =>
      taskFieldsRead ? optionNames(taskFields.find((f) => f.field_code === code)) : null
    const outcomeOptions = optionsOf('outcome')
    const priorityOptions = optionsOf('priority')
    const priorities = taskPriorities(taskFields)
    const languages = taskFields.filter(isLanguageField).map((field) => {
      const code = text(field.field_code)
      const custom = field.is_custom_field === true
      const stat = newTaskFieldStat(text(field.field_name), custom ? 'custom_fields' : code)
      return { code, custom, options: optionNames(field), stat }
    })
    const variants: TaskVariantStat = {
      complete: false,
      read: 0,
      outcome: newTaskFieldStat('Результат', 'outcome'),
      priority: taskFieldsRead ? newTaskFieldStat('Важность', 'priority') : null,
      languages: taskFieldsRead ? languages.map((l) => l.stat) : null,
    }
    result.taskVariants = variants
    for await (const page of client.getAllCursor(TASKS_PATH)) {
      for (const a of list(page)) {
        if (a.done === true) stat.done++
        else stat.undone++
        if (a.is_deleted === true) {
          stat.deleted++
          continue
        }
        variants.read++
        if (!loadsTaskField('outcome')) countVariant(variants.outcome, a.outcome, outcomeOptions)
        if (variants.priority && !priorities.find(a.priority)?.priority) {
          countVariant(variants.priority, a.priority, priorityOptions)
        }
        for (const { code, custom, options, stat: language } of languages) {
          if (loadsTaskField(language.field)) continue
          // `custom_fields` без этого ключа — значения нет; `custom_fields` нет — неизвестно.
          const noAnswer = a[language.field] === undefined
          const value = custom ? rec(a.custom_fields)[code] : a[code]
          countVariant(language, noAnswer ? undefined : (value ?? null), options)
        }
      }
    }
    variants.complete = true
    result.activities = stat
  })

  result.leads = { active: null, archived: null, amounts: null }
  const leads = result.leads
  await stage('лиды', async () => {
    const amounts = { below: 0, above: 0 }
    leads.active = await countAll(client, '/v1/leads', (lead) =>
      countAmount(amounts, rec(lead.value).amount),
    )
    leads.amounts = amounts
  })
  await stage('архивные лиды', async () => {
    leads.archived = await countAll(client, '/v1/leads/archived')
  })

  const fileIds = new Set<number>()
  const notesWithFile = new Set<number>()
  const filesRead = await stage('файлы', async () => {
    const stat = { total: 0, totalBytes: 0, withNote: 0, inline: 0 }
    for await (const page of client.getAllPages('/v1/files')) {
      for (const f of list(page)) {
        stat.total++
        stat.totalBytes += numberOrNull(f.file_size) ?? 0
        const fid = id(f.id)
        if (fid !== null) fileIds.add(fid)
        const note = id(f.note_id)
        if (note !== null) {
          stat.withNote++
          notesWithFile.add(note)
        }
        if (f.inline_flag === true) stat.inline++
      }
    }
    result.files = stat
  })

  // До заметок: их список — самый дорогой, и предел расхода чаще кончается на нём.
  if (dealsRead) await stage('товары остальных сделок', () => readLines([...unreadLines.keys()]))

  await stage('заметки', async () => {
    const patterns = new Map<string, ImagePattern>()
    let total = 0
    let withImg = 0
    let withImgAndNoteFile = 0
    let imagesMatchingFileId = 0
    const addNote = (note: Rec) => {
      total++
      const sources = imageSources(text(note.content))
      if (sources.length === 0) return
      withImg++
      const noteId = id(note.id)
      if (noteId !== null && notesWithFile.has(noteId)) withImgAndNoteFile++
      const inNote = new Set<ImagePattern>()
      for (const src of sources) {
        const image = classifyImageUrl(src)
        if (image.fileId !== null && fileIds.has(image.fileId)) imagesMatchingFileId++
        const key = `${image.kind}\u0000${image.pattern}`
        const stat = patterns.get(key) ?? {
          kind: image.kind,
          pattern: image.pattern,
          images: 0,
          notes: 0,
        }
        stat.images++
        inNote.add(stat)
        patterns.set(key, stat)
      }
      for (const stat of inNote) stat.notes++
    }
    // Тексты заметок — самое тяжёлое в прогоне: в памяти одна страница, а не весь список.
    for await (const page of client.getAllPages('/v1/notes')) for (const n of list(page)) addNote(n)
    result.notes = {
      total,
      withImg,
      images: [...patterns.values()].sort((a, b) => b.images - a.images),
      withImgAndNoteFile: filesRead ? withImgAndNoteFile : null,
      imagesMatchingFileId: filesRead ? imagesMatchingFileId : null,
    }
  })
}

/** Число записей списка v1: читается по странице. */
async function countAll(
  client: PipedriveSyncClient,
  path: string,
  each?: (item: Rec) => void,
): Promise<number> {
  let total = 0
  for await (const page of client.getAllPages(path)) {
    total += page.length
    if (each) for (const item of list(page)) each(item)
  }
  return total
}

/** Сумма сделки или лида — тем же правилом, что у загрузки. */
function countAmount(stat: AmountStat, value: unknown): void {
  const { outside } = crmAmount(numberOrNull(value))
  if (outside) stat[outside]++
}

/** Контакты или организации: число, удалённые, неизвестные ответственные, заполненность полей. */
async function countPeople(
  client: PipedriveSyncClient,
  path: string,
  fields: FieldDef[],
  userIds: Set<number>,
  setFields: (stats: FieldStat[]) => void,
) {
  const counter = new FieldCounter(fields)
  const stat = { total: 0, deleted: 0, unknownOwners: 0, customKeysSeen: 0 }
  for await (const page of client.getAllCursor(path)) {
    for (const item of list(page)) {
      stat.total++
      if (item.is_deleted === true) stat.deleted++
      const owner = id(item.owner_id)
      if (owner !== null && !userIds.has(owner)) stat.unknownOwners++
      counter.add(rec(item.custom_fields), '')
    }
  }
  stat.customKeysSeen = counter.keysSeen.size
  setFields(counter.stats())
  return stat
}

/** Счётчик непустых значений пользовательских полей по воронкам. */
class FieldCounter {
  readonly keysSeen = new Set<string>()
  private readonly counts = new Map<string, Map<string, number>>()
  private readonly fields: FieldDef[]
  constructor(fields: FieldDef[]) {
    this.fields = fields
  }

  add(custom: Rec, pipeline: string): void {
    for (const [key, value] of Object.entries(custom)) {
      this.keysSeen.add(key)
      if (isEmptyValue(value)) continue
      const byPipeline = this.counts.get(key) ?? new Map<string, number>()
      inc(byPipeline, pipeline)
      this.counts.set(key, byPipeline)
    }
  }

  total(code: string): number {
    let sum = 0
    for (const n of this.counts.get(code)?.values() ?? []) sum += n
    return sum
  }

  stats(): FieldStat[] {
    return this.fields
      .filter((f) => f.custom)
      .map((f) => ({
        key: f.code,
        name: f.name,
        type: f.type,
        nonEmpty: this.counts.get(f.code) ?? new Map(),
      }))
  }
}

function newDealStats(): NonNullable<ProbeResult['deals']> {
  return {
    total: 0,
    byPipeline: new Map(),
    withoutContact: 0,
    withoutContactOpen: 0,
    openPairs: new Map(),
    openPairContacts: 0,
    currencies: new Map(),
    lostWithoutReason: 0,
    unknownOwnerDeals: 0,
    unknownOwners: 0,
    withProducts: null,
    participantsAbove0: null,
    participantsAbove1: null,
    followersAbove0: null,
    followersAbove1: null,
    missing: { products_count: 0, participants_count: 0, followers_count: 0, label_ids: 0 },
    customKeysSeen: 0,
    labels: null,
    amounts: { below: 0, above: 0 },
  }
}

function newLineStat(): DealLineStat {
  return {
    dealsWanted: 0,
    dealsRead: 0,
    dealsSilent: 0,
    dealsFewer: 0,
    amountDiscount: { lines: 0, deals: new Set() },
    negativePrice: { lines: 0, deals: new Set() },
    sums: { line: 0, unit: 0, both: 0, none: 0, missing: 0 },
    withTax: 0,
    noneTaxed: 0,
    unreadable: 0,
  }
}

/**
 * Строка товара — тем же разбором, что у загрузки: чего он не принял, загрузка не запишет, а цену,
 * отложенную в `unmapped`, меняет. Скидку суммой загрузка переносит (тикет 36), но правило, по которому
 * её считает Pipedrive, видно только по `sum`.
 */
function countLine(stat: DealLineStat, dealId: number, item: Rec): void {
  let unmapped: Rec
  try {
    unmapped = toDealProduct(item).unmapped
  } catch {
    stat.unreadable++
    return
  }
  const price = numberOrNull(unmapped.item_price)
  if (price !== null && price < 0) {
    stat.negativePrice.lines++
    stat.negativePrice.deals.add(dealId)
  }
  if (!numberOrNull(item.discount) || item.discount_type !== 'amount') return
  stat.amountDiscount.lines++
  stat.amountDiscount.deals.add(dealId)
  const { match, withTax } = matchSum(item)
  stat.sums[match]++
  if (withTax) stat.withTax++
  if (match === 'none' && numberOrNull(item.tax)) stat.noneTaxed++
}

/**
 * Поле `sum` строки против двух вариантов скидки суммой — тем же сравнением, что у загрузки
 * (sumDiff, deal-products.ts). Входит ли
 * в `sum` налог сверх цены (`tax_method: exclusive`, `tax` — процент), в документации не сказано:
 * сначала сверка без налога, не сошлась — с ним. Налог внутри цены сумму не меняет.
 */
export function matchSum(item: Record<string, unknown>): { match: SumMatch; withTax: boolean } {
  const sum = numberOrNull(item.sum)
  if (sum === null) return { match: 'missing', withTax: false }
  const amounts = {
    unitPrice: numberOrNull(item.item_price) ?? 0,
    quantity: numberOrNull(item.quantity) ?? 1,
    discount: numberOrNull(item.discount) ?? 0,
    discountType: 'amount',
    tax: numberOrNull(item.tax) ?? 0,
  } as const
  const compare = (taxMethod: TaxMethod): SumMatch => {
    const same = (rule: AmountDiscountRule) =>
      sumDiff({ ...amounts, taxMethod }, sum, rule) === null
    const line = same('line')
    const unit = same('unit')
    return line ? (unit ? 'both' : 'line') : unit ? 'unit' : 'none'
  }
  const match = compare('none')
  if (match !== 'none' || item.tax_method !== 'exclusive' || amounts.tax <= 0) {
    return { match, withTax: false }
  }
  const taxed = compare('exclusive')
  return { match: taxed, withTax: taxed !== 'none' }
}

/** Варианты поля задачи: id → название. У встроенных полей id бывает и строкой. */
function optionNames(field: Rec | undefined): Map<string, string> {
  return new Map(list(field?.options).map((option) => [text(option.id), text(option.label)]))
}

function isLanguageField(field: Rec): boolean {
  return normalize(text(field.field_name))
    .split(/[^\p{L}]+/u)
    .some((word) => LANGUAGE_WORD.test(word))
}

function newTaskFieldStat(name: string, field: string): TaskFieldStat {
  return { name, field, tasks: 0, variants: new Map(), missing: 0 }
}

/**
 * Значение поля задачи — в счёт по вариантам; `undefined` — Pipedrive поля не прислал. `options`
 * null — справочник не прочитан.
 */
function countVariant(
  stat: TaskFieldStat,
  value: unknown,
  options: Map<string, string> | null,
): void {
  if (value === undefined) stat.missing++
  if (isEmptyValue(value)) return
  stat.tasks++
  const values = (Array.isArray(value) ? value : [value]).filter((v) => !isEmptyValue(v))
  for (const name of new Set(values.map((v) => variantName(v, options)))) inc(stat.variants, name)
}

/** Название из справочника; иначе id. Текст, которого в справочнике нет, не показывается. */
function variantName(value: unknown, options: Map<string, string> | null): string {
  const label = options?.get(text(value))
  if (label) return label
  const outside = options ? 'вне справочника' : 'справочник не прочитан'
  return typeof value === 'number' ? `id ${value}, ${outside}` : outside
}

function emptyRow(): DealRow {
  return { open: 0, openArchived: 0, won: 0, lost: 0, deleted: 0, archived: 0 }
}

/** Описания полей v2 (`field_code`, `field_name`, `field_type`); v1 (`key`, `name`) — тоже. */
function fieldDefs(items: Rec[]): FieldDef[] {
  return items.map((f) => {
    const code = text(f.field_code ?? f.key)
    const options = new Map<number, string>()
    for (const option of list(f.options)) {
      const oid = id(option.id)
      if (oid !== null) options.set(oid, text(option.label))
    }
    const custom =
      typeof f.is_custom_field === 'boolean' ? f.is_custom_field : /^[0-9a-f]{40}$/.test(code)
    return { code, name: text(f.field_name ?? f.name), type: text(f.field_type), custom, options }
  })
}

function findFields(fields: FieldDef[], name: string): FieldDef[] {
  return fields.filter((f) => normalize(f.name) === normalize(name))
}

/** Названия вариантов значения поля: один id, массив id или строка id через запятую. */
function optionLabels(value: unknown, options: Map<number, string>): string[] {
  const ids = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [value]
  return ids
    .map((v) => id(v))
    .filter((v) => v !== null)
    .map((v) => options.get(v))
    .filter((v) => v !== undefined)
}

/** До `count` сделок разных лет: сначала по одной на год (равномерно по годам), потом ещё. */
export function pickChangelogDeals(
  byYear: Map<string, number[]>,
  count: number,
): Array<{ year: string; dealId: number }> {
  let years = [...byYear.keys()].sort()
  if (years.length > count) {
    const step = (years.length - 1) / (count - 1)
    years = Array.from({ length: count }, (_, i) => years[Math.round(i * step)] ?? '')
  }
  const picked: Array<{ year: string; dealId: number }> = []
  for (let round = 0; picked.length < count; round++) {
    let added = false
    for (const year of years) {
      const dealId = byYear.get(year)?.[round]
      if (dealId === undefined || picked.length >= count) continue
      picked.push({ year, dealId })
      added = true
    }
    if (!added) break
  }
  return picked.sort((a, b) => a.year.localeCompare(b.year))
}

/** Имя поля в changelog: системное — как есть, пользовательское — его название, иное — заглушка. */
function changelogFieldName(key: string, names: Map<string, string>): string {
  const name = names.get(key)
  if (name) return name
  return /^[a-z_]{1,40}$/.test(key) ? key : '(ключ поля не из списка)'
}

/** Адреса картинок `<img src>` в HTML заметки. */
export function imageSources(html: string): string[] {
  const sources: string[] = []
  for (const match of html.matchAll(/<img\b[^>]*?\bsrc\s*=\s*(["'])(.*?)\1/gis)) {
    sources.push(match[2] ?? '')
  }
  return sources
}

/** Расширения картинок, которые показываются у последнего сегмента; иное (`olga.kim`) — `{…}`. */
const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|svg|bmp|heic|tiff?)$/i

/** Сегменты пути, которые показываются как есть: служебные слова, не id и не имена. */
const KNOWN_SEGMENTS = new Set([
  'api',
  'v1',
  'v2',
  'files',
  'file',
  'download',
  'downloads',
  'image',
  'images',
  'img',
  'upload',
  'uploads',
  'static',
  'media',
  'public',
  'storage',
  'attachments',
  'attachment',
  'inline',
  'content',
  'assets',
  'preview',
  'previews',
  'thumbnail',
  'thumbnails',
  'raw',
  'photos',
  'photo',
])

/**
 * Вид адреса картинки: хост и шаблон пути без id и имён. Служебные сегменты остаются, число —
 * `{число}`, остальное — `{…}`; у последнего сегмента остаётся расширение. Запрос и фрагмент
 * отбрасываются. `fileId` — id файла Pipedrive: только у адреса самого Pipedrive (`pipedrive.com`
 * или его поддомен) и только число сразу после сегмента `files` (`…/files/{id}/download`); любые
 * другие числа (годы, размеры, параметры запроса, числа на чужих сайтах) с id файлов не сверяются.
 */
export function classifyImageUrl(src: string): {
  kind: string
  pattern: string
  fileId: number | null
} {
  const trimmed = src.trim()
  if (/^data:/i.test(trimmed)) {
    const mime = /^data:([a-z]+\/[a-z0-9.+-]+)/i.exec(trimmed)?.[1]?.toLowerCase() ?? '?'
    return { kind: 'встроена в заметку', pattern: `data:${mime}`, fileId: null }
  }
  if (/^cid:/i.test(trimmed)) return { kind: 'вложение письма', pattern: 'cid:', fileId: null }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return { kind: 'не адрес', pattern: '(относительный или не разобран)', fileId: null }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { kind: 'не адрес', pattern: `${url.protocol}…`, fileId: null }
  }
  const host = url.hostname.toLowerCase()
  const fromPipedrive = isPipedriveHost(host)
  const segments = url.pathname.split('/').filter(Boolean)
  const decoded = segments.map((segment) => {
    try {
      return decodeURIComponent(segment)
    } catch {
      return segment
    }
  })
  let fileId: number | null = null
  const shown = decoded.map((segment, index) => {
    if (/^\d+$/.test(segment)) {
      if (fromPipedrive && fileId === null && decoded[index - 1]?.toLowerCase() === 'files') {
        fileId = Number(segment)
      }
      return '{число}'
    }
    if (KNOWN_SEGMENTS.has(segment.toLowerCase())) return segment.toLowerCase()
    const ext = index === segments.length - 1 ? IMAGE_EXTENSION.exec(segment)?.[1] : undefined
    return ext ? `{…}.${ext.toLowerCase()}` : '{…}'
  })
  return {
    kind: fromPipedrive ? 'Pipedrive' : 'внешний сайт',
    pattern: `${url.protocol}//${host}/${shown.join('/')}`,
    fileId,
  }
}

// --- Отчёт ---

function pipelineName(result: ProbeResult, pid: string): string {
  if (pid === '') return '(без воронки)'
  const p = result.pipelines?.find((x) => String(x.id) === pid)
  if (!p) return `воронка ${pid} (нет в списке воронок)`
  return `${p.name.replace(/\s+/g, ' ')}${p.deleted ? ' (удалена в Pipedrive)' : ''}`
}

/** Название с id: воронок с одинаковым названием бывает две. */
const pipelineWithId = (result: ProbeResult, pid: string) =>
  pid === '' ? pipelineName(result, pid) : `«${pipelineName(result, pid)}» (id ${pid})`

/** Столбец «Маршрут в CRM», когда проекта у воронки нет. */
const NO_ROUTE_CELL = 'нет'
const SKIPPED_CELL = 'не переносить'
const UNCHECKED_CELL = 'не проверено'

function routeCell(routes: ProbeRoutes, pid: string): string {
  if ('unchecked' in routes) return UNCHECKED_CELL
  const route = routes.list.find((r) => String(r.pipedrivePipelineId) === pid)
  const skipped = routes.skipped.some((id) => String(id) === pid)
  if (!route) return skipped ? SKIPPED_CELL : NO_ROUTE_CELL
  const target = `${cell(route.projectCode)}, воронка ${cell(route.pipelineCode)}`
  return skipped ? `${target}; она же в списке «не переносить» — оставьте одно` : target
}

/** Воронки списка Pipedrive (и без сделок — с нулями) и воронки сделок, по возрастанию id. */
function pipelineRows(result: ProbeResult) {
  const rows = new Map(result.pipelines?.map((p) => [String(p.id), emptyRow()]))
  for (const [pid, row] of result.deals?.byPipeline ?? []) rows.set(pid, row)
  return sortedEntries(rows).map(([pid, row]) => ({
    pid,
    row,
    route: routeCell(result.routes, pid),
  }))
}

/** Строки итога о воронках, чьи сделки в CRM не попадут, и о контактах с несколькими сделками. */
function routeSummary(result: ProbeResult): string[] {
  if ('unchecked' in result.routes) {
    return [`Маршруты воронок: ${UNCHECKED_CELL}. ${result.routes.unchecked}`]
  }
  const d = result.deals
  if (!result.pipelines && !d) return ['Воронки без маршрута: не посчитано']
  const rows = pipelineRows(result)
  const line = (title: string, route: string) => {
    const found = rows.filter((r) => r.route === route)
    if (found.length === 0) return `${title}: 0`
    const sum = (column: keyof DealRow) => found.reduce((n, r) => n + r.row[column], 0)
    const open = d
      ? `${sum('open')}, из них в архиве Pipedrive: ${sum('openArchived')}`
      : counted(null)
    const each = found.map((r) => `${pipelineWithId(result, r.pid)}${d ? ` — ${r.row.open}` : ''}`)
    return `${title}: ${found.length}, открытых сделок в них: ${open} (${each.join(', ')})`
  }
  const partial = result.pipelines
    ? ''
    : '; список воронок не прочитан, посчитаны только воронки со сделками'
  return [
    line('Воронки без маршрута, их сделки в CRM не попадут', NO_ROUTE_CELL) + partial,
    line('Воронки из списка «не переносить»', SKIPPED_CELL),
    ...unknownPipelines(result.routes, result.pipelines),
  ]
}

/** Настройка на id, которого в списке воронок Pipedrive нет: опечатка или воронку удалили. */
function unknownPipelines(
  { list, skipped }: Extract<ProbeRoutes, { list: unknown }>,
  pipelines: ProbeResult['pipelines'],
): string[] {
  if (!pipelines) return []
  const settings = [
    ...list.map((r) => ({
      id: r.pipedrivePipelineId,
      what: `маршрут ${r.projectCode}, воронка ${r.pipelineCode}`,
    })),
    ...skipped.map((id) => ({ id, what: SKIPPED_CELL })),
  ].filter(({ id }) => !pipelines.some((p) => p.id === id))
  if (settings.length === 0) return []
  const each = settings.map(({ id, what }) => `id ${id} — ${what}`)
  return [`Настроены, а в Pipedrive таких воронок нет, проверьте номер: ${each.join('; ')}`]
}

/** «Контакты с двумя и больше …»: общее число — разные контакты, дальше — по воронкам. */
function openPairsLine(result: ProbeResult, d: NonNullable<ProbeResult['deals']>): string {
  const title = `Контакты с двумя и больше открытыми сделками в одной воронке: ${d.openPairContacts}`
  if (d.openPairs.size === 0) return title
  const each = sortedEntries(d.openPairs).map(
    ([pid, v]) => `${pipelineWithId(result, pid)} — ${v.pairs}`,
  )
  const pairs = [...d.openPairs.values()].reduce((sum, v) => sum + v.pairs, 0)
  const twice =
    pairs > d.openPairContacts ? '; в общем числе контакт из нескольких воронок — один раз' : ''
  return `${title} (${each.join(', ')}${twice})`
}

/** Число по не всем записям — «не меньше»; ноль среди прочитанных — «неизвестно», а не 0. */
function atLeast(n: number, complete: boolean): string {
  if (complete) return String(n)
  return n > 0 ? `не меньше ${n}` : 'неизвестно'
}

/**
 * Чего в отчёте нет: непрошедшие шаги, шаг остановки и всё после него, сделки без строк товаров.
 * Пусто — все шаги прошли, код выхода 0. Поля, которых Pipedrive не прислал у записей, — отдельно
 * (missingFields): повтор их не вернёт, и код выхода от них не меняется.
 */
export function probeGaps(result: ProbeResult): string[] {
  const gaps = result.skipped.map((s) => s.stage)
  if (result.lines?.dealsSilent) gaps.push(`строки товаров (сделок: ${result.lines.dealsSilent})`)
  if (result.stopped) gaps.push(result.step ? `«${result.step}» и все шаги после` : 'всё')
  return gaps
}

/** Поля, которые прогон считает, а Pipedrive прислал не у каждой записи, — и у скольких нет. */
function missingFields(result: ProbeResult): string[] {
  const out: string[] = []
  const missing = result.deals?.missing
  for (const field of missing ? DEAL_GAP_FIELDS : []) {
    if (missing?.[field]) out.push(`${field} (сделок: ${missing[field]})`)
  }
  const tasks = result.taskVariants
  // Свои поля аккаунта приходят одним `custom_fields`: оно в строке один раз.
  const stats = tasks ? [tasks.outcome, tasks.priority, ...(tasks.languages ?? [])] : []
  const byField = new Map(stats.flatMap((s) => (s?.missing ? [[s.field, s.missing]] : [])))
  for (const [field, n] of byField) out.push(`${field} (задач: ${n})`)
  return out
}

/** Первые строки вывода и отчёта: чего в нём нет. */
function gapLines(result: ProbeResult): string[] {
  const lines: string[] = []
  const gaps = probeGaps(result)
  if (gaps.length > 0) {
    lines.push(
      `Не посчитано: ${gaps.join(', ')}. Отчёт неполный, причины — в его разделе «Не посчитано»`,
    )
  }
  const fields = missingFields(result)
  if (fields.length > 0) {
    lines.push(
      `Pipedrive не прислал поля: ${fields.join(', ')}. Числа о них — «не посчитано», «неизвестно» или «не меньше», повтор прогона этого не изменит`,
    )
  }
  return lines
}

/** Сделок, чьи товары прогон не прочитал, нет: числа о строках товаров полные. */
const linesComplete = (stat: DealLineStat) => stat.dealsRead === stat.dealsWanted

function lineCounts(stat: DealLineStat, kind: 'amountDiscount' | 'negativePrice'): string {
  const complete = linesComplete(stat)
  const { lines, deals } = stat[kind]
  return `строк ${atLeast(lines, complete)}, сделок ${atLeast(deals.size, complete)}`
}

function variantCounts(stat: TaskFieldStat, allTasksRead: boolean): string {
  const each = [...stat.variants.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => `${cell(name)} — ${n}`)
  const complete = allTasksRead && stat.missing === 0
  return `${atLeast(stat.tasks, complete)}${each.length ? ` (${each.join('; ')})` : ''}`
}

/** «Число … неполное», если Pipedrive прислал поле не у каждой задачи. */
function missingLine(what: string, stat: TaskFieldStat): string[] {
  if (stat.missing === 0) return []
  return [`Число ${what} неполное: Pipedrive не прислал поле у ${stat.missing} задач`]
}

/** Сделок, где товар пакета уже есть; строки пришли не у всех — «не меньше» или «неизвестно». */
function matchingDeals(p: PackageStat): string {
  if (p.dealsWithMatchingProduct === null) return 'не посчитано'
  return atLeast(p.dealsWithMatchingProduct, p.dealsWithoutLines === 0)
}

/** Сверка суммы строки одной строкой итога; в отчёте она стоит таблицей. */
function sumLine(stat: DealLineStat): string {
  const n = (match: SumMatch) => atLeast(stat.sums[match], linesComplete(stat))
  return `Сумма строки со скидкой суммой сошлась: скидка на всю строку — ${n('line')}, на единицу — ${n('unit')}, с обоими — ${n('both')}, ни с одним — ${n('none')}; нет поля sum — ${n('missing')}`
}

/** Что CRM переносит с изменениями — числами; эти же строки стоят в итоге и в разделе отчёта. */
function changedCounts(result: ProbeResult): string[] {
  const { lines, taskVariants: tasks } = result
  const labels = result.deals?.labels
  const out: string[] = []
  if (lines) {
    out.push(
      `Строки товаров со скидкой суммой: ${lineCounts(lines, 'amountDiscount')}`,
      `Строки товаров с отрицательной ценой: ${lineCounts(lines, 'negativePrice')}`,
    )
    if (!linesComplete(lines)) {
      out.push(
        `Числа о строках товаров неполные: товары прочитаны у ${lines.dealsRead} сделок из ${lines.dealsWanted}`,
      )
    }
    if (lines.dealsSilent > 0) {
      out.push(`Сделки, у которых товары есть, а строк Pipedrive не прислал: ${lines.dealsSilent}`)
    }
    out.push(
      `Справочно: сделки, где строк товаров пришло меньше, чем в products_count, — ${atLeast(lines.dealsFewer, linesComplete(lines) && result.deals?.missing.products_count === 0)}`,
    )
    if (lines.unreadable > 0) {
      out.push(`Строки товаров не той формы, загрузка их не примет: ${lines.unreadable}`)
    }
  } else {
    out.push('Строки товаров со скидкой суммой и с отрицательной ценой: не посчитано')
  }
  out.push(
    labels
      ? `Сделки, у которых больше ${MAX_LABELS_PER_DEAL} меток: ${labels.over}; самое большее меток у одной сделки — ${labels.max}`
      : `Сделки, у которых больше ${MAX_LABELS_PER_DEAL} меток: не посчитано`,
  )
  for (const [who, stat] of [
    ['Сделки', result.deals?.amounts],
    ['Лиды', result.leads?.amounts],
  ] as const) {
    out.push(
      `${who} с суммой меньше 0: ${counted(stat?.below ?? null)}`,
      `${who} с суммой больше ${MAX_AMOUNT}: ${counted(stat?.above ?? null)}`,
    )
  }
  if (!tasks) {
    out.push('Задачи с результатом, важностью и языком, которых CRM не знает: не посчитано')
    return out
  }
  out.push(
    `Задачи с результатом, которого CRM не знает: ${variantCounts(tasks.outcome, tasks.complete)}`,
    ...missingLine('результатов', tasks.outcome),
  )
  if (tasks.priority) {
    out.push(
      `Задачи с важностью, которую CRM не знает: ${variantCounts(tasks.priority, tasks.complete)}`,
      ...missingLine('важностей', tasks.priority),
    )
  } else {
    out.push('Задачи с важностью, которую CRM не знает: не посчитано')
  }
  if (tasks.languages === null) {
    out.push('Задачи с языком, которого CRM не знает: не посчитано')
  } else if (tasks.languages.length === 0) {
    out.push(
      'Задачи с языком, которого CRM не знает: поле с такими словами в названии не найдено (язык, мова, language)',
    )
  }
  for (const field of tasks.languages ?? []) {
    out.push(
      `Задачи с языком, которого CRM не знает, поле «${cell(field.name)}»: ${variantCounts(field, tasks.complete)}`,
      ...missingLine('языков', field),
    )
  }
  if (!tasks.complete) {
    out.push(`Числа о задачах неполные: прочитано задач ${tasks.read}, список не дочитан`)
  }
  return out
}

/** Раздел «Что CRM переносит с изменениями». */
function changedSection(result: ProbeResult): string[] {
  const out = [
    '## Что CRM переносит с изменениями',
    '',
    'Загрузка (`load`) эти записи переносит, но не один к одному. Удалённые в Pipedrive сделки и задачи',
    'не считаются. Воронки без маршрута считаются тоже.',
    '',
    ...changedCounts(result).map((line) => `- ${line}`),
    '',
    `Что будет в CRM: у строки со скидкой — цена до скидки и сама скидка, а сумма строки — по правилу CRM (таблица ниже); у строки с отрицательной ценой — цена 0; у сделки и лида с суммой меньше 0 или больше предела — сумма 0, и загрузка назовёт каждую такую запись, которую перенесла, в разделе «Что проверить» (воронки без маршрута и «не переносить» здесь посчитаны, а она их сделки не переносит и не называет); у сделки — первые ${MAX_LABELS_PER_DEAL} меток по порядку справочника; результат и язык задачи загрузка не читает, поэтому CRM не знает ни одного их варианта; важность CRM подбирает по названию варианта, а вариант, который она не знает, у задачи останется пустым — загрузка назовёт его в своём отчёте.`,
    '',
  ]
  const stat = result.lines
  if (!stat) return out
  const complete = linesComplete(stat)
  const row = (title: string, match: SumMatch) =>
    `| ${title} | ${atLeast(stat.sums[match], complete)} |`
  out.push(
    '### Скидка суммой: на строку или на единицу',
    '',
    '| С чем сошлось поле `sum` строки | Строк |',
    '|---|---|',
    row('цена × количество − скидка: скидка на всю строку', 'line'),
    row('(цена − скидка) × количество: скидка на единицу', 'unit'),
    row('с обоими: так при количестве 1, строка ничего не доказывает', 'both'),
    row('ни с одним', 'none'),
    row('поля `sum` в ответе нет', 'missing'),
    '',
    `Разница до копейки — округление. Налог: сошлось, только если прибавить налог сверх цены, — ${atLeast(stat.withTax, complete)}; строк с налогом среди «ни с одним» — ${atLeast(stat.noneTaxed, complete)}.`,
    'Формулы `sum` в документации API Pipedrive нет, и входит ли в неё налог, там не сказано.',
    '',
  )
  return out
}

interface FieldGroupStat {
  entity: FieldEntity
  /** Группы в порядке таблицы, «Pipedrive» последней; пустых нет. */
  groups: { name: string; fields: FieldStat[] }[]
  /** Поля «Pipedrive»: в таблице групп строки нет или подходят две. */
  unpaired: FieldStat[]
  /** Поля, которые загрузка не заводит: их типа нет в CRM. Бронь и пакеты — в своём разделе. */
  untyped: FieldStat[]
}

const filledCount = (f: FieldStat) => [...f.nonEmpty.values()].reduce((s, n) => s + n, 0)

/** Поля по группам, как их разложит загрузка. Поля не прочитаны — записи нет в списке. */
function fieldGroupStats(result: ProbeResult): FieldGroupStat[] {
  const read: [FieldEntity, FieldStat[] | undefined][] = [
    ['deal', result.dealFields],
    ['contact', result.personFields],
    ['organization', result.organizationFields],
  ]
  return read.flatMap(([entity, all]) => {
    if (!all) return []
    const fields = all.filter((f) => becomesField(entity, f))
    const unpaired = fields.filter((f) => tableGroup(entity, f) === null)
    const groups = Object.keys(FIELD_GROUPS[entity]).map((name) => ({
      name,
      fields: fields.filter((f) => tableGroup(entity, f) === name),
    }))
    groups.push({ name: PIPEDRIVE_FIELD_GROUP, fields: unpaired })
    return [
      {
        entity,
        groups: groups.filter((g) => g.fields.length > 0),
        unpaired,
        untyped: all.filter((f) => crmFieldType(f.type) === null),
      },
    ]
  })
}

/** Группы полей строками итога: группа и число полей, поля без пары. */
function fieldGroupLines(result: ProbeResult): string[] {
  const stats = fieldGroupStats(result)
  const lines = stats
    .filter((s) => s.groups.length > 0)
    .map(
      (s) =>
        `Группы полей, ${FIELD_ENTITY_NAMES[s.entity]}: ${s.groups.map((g) => `${g.name} ${g.fields.length}`).join(', ')}`,
    )
  if (stats.length === 0) return lines
  const unpaired = stats.flatMap((s) =>
    s.unpaired.map((f) => `${FIELD_ENTITY_NAMES[s.entity]} «${cell(f.name)}» (${cell(f.type)})`),
  )
  lines.push(
    `Полей без пары в таблице групп: ${unpaired.length}${unpaired.length > 0 ? ` — ${unpaired.join(', ')}` : ''}`,
  )
  return lines
}

function fieldGroupSection(result: ProbeResult): string[] {
  const stats = fieldGroupStats(result)
  if (stats.length === 0) return []
  const lines = [
    '## Группы полей',
    '',
    'API Pipedrive группу поля не отдаёт: это таблица CRM (`apps/api/src/pipedrive-sync/field-groups.ts`).',
    'Сверьте её с экраном Pipedrive «Настройки → Поля данных» до загрузки. Загрузка заводит только поля со',
    'значениями и только группы, где есть хоть одно такое поле.',
    '',
    '| Запись | Группа | Полей | Из них со значениями | Поля |',
    '|---|---|---:|---:|---|',
  ]
  for (const { entity, groups } of stats) {
    for (const { name, fields } of groups) {
      const filled = fields.filter((f) => filledCount(f) > 0).length
      lines.push(
        `| ${FIELD_ENTITY_NAMES[entity]} | ${cell(name)} | ${fields.length} | ${filled} | ${fields.map((f) => cell(f.name)).join(', ')} |`,
      )
    }
  }
  const table = (title: string, pick: (s: FieldGroupStat) => FieldStat[]) => {
    const found = stats.flatMap((s) => pick(s).map((f) => ({ entity: s.entity, f })))
    lines.push('', `${title}: ${found.length}.`)
    if (found.length === 0) return
    lines.push('', '| Запись | Поле | Тип | Ключ | Непустых |', '|---|---|---|---|---:|')
    for (const { entity, f } of found) {
      lines.push(
        `| ${FIELD_ENTITY_NAMES[entity]} | ${cell(f.name)} | ${cell(f.type)} | \`${cell(f.key)}\` | ${filledCount(f)} |`,
      )
    }
  }
  table(
    `Без пары в таблице групп (строки нет или подходят две), лягут в «${PIPEDRIVE_FIELD_GROUP}»`,
    (s) => s.unpaired,
  )
  table('Не заводятся полями: их типа нет в CRM', (s) => s.untyped)
  return [...lines, '']
}

/** Имя отчёта прогона — с временем начала по UTC: второй прогон за день первого не затирает. */
export function probeReportName(result: ProbeResult, partial = false): string {
  const [date, time = ''] = result.startedAt.toISOString().split('T')
  return `probe-${date}-${time.slice(0, 8).replaceAll(':', '')}${partial ? '.partial' : ''}.md`
}

/** Markdown-отчёт probeReportName: только числа и названия воронок, этапов, полей, товаров. */
export function renderProbeReport(result: ProbeResult): string {
  const lines: string[] = []
  const at = result.startedAt.toISOString().slice(0, 19).replace('T', ' ')
  lines.push(`# Пробный прогон Pipedrive — ${at} UTC`, '')
  lines.push(...gapLines(result).flatMap((line) => [`**${line}.**`, '']))
  lines.push(
    'Только числа, коды и названия воронок, этапов, полей, их вариантов и товаров: без имён, телефонов, email,',
    'названий сделок и организаций (тикет crm-pipedrive-sync/05).',
    '',
  )
  lines.push('## Итог', '', ...probeSummary(result).map((l) => `- ${l}`), '')

  if (result.users) {
    lines.push('## Пользователи', '')
    lines.push(`- активные: ${result.users.active}`, `- отключённые: ${result.users.disabled}`, '')
  }

  if (result.pipelines) {
    lines.push('## Воронки и этапы', '', '| Воронка | id | Этапов | Этапы |', '|---|---|---|---|')
    for (const p of result.pipelines) {
      lines.push(
        `| ${cell(pipelineName(result, String(p.id)))} | ${p.id} | ${p.stages.length} | ${p.stages.map(cell).join(', ')} |`,
      )
    }
    lines.push('')
  }

  const d = result.deals
  if (d) {
    lines.push('## Сделки по воронкам и статусам', '')
    lines.push(
      '| Воронка | id | Маршрут в CRM | Открытые | из них в архиве Pipedrive | Выигранные | Проигранные | Удалённые (30 дней) | Остальные архивные | Всего |',
      '|---|---|---|---|---|---|---|---|---|---|',
    )
    const totals = emptyRow()
    const rows = pipelineRows(result)
    for (const { pid, row, route } of rows) {
      for (const c of TABLE_COLUMNS) totals[c] += row[c]
      lines.push(
        `| ${cell(pipelineName(result, pid))} | ${pid || '—'} | ${route} | ${TABLE_COLUMNS.map((c) => row[c]).join(' | ')} | ${sumRow(row)} |`,
      )
    }
    lines.push(
      `| **Всего** | | | ${TABLE_COLUMNS.map((c) => totals[c]).join(' | ')} | ${d.total} |`,
      '',
      'Открытая сделка из архива Pipedrive — тоже открытая: так её считает и загрузка.',
      '',
    )
    if ('unchecked' in result.routes) {
      lines.push(`«${UNCHECKED_CELL}»: ${result.routes.unchecked}`, '')
    }
    if (rows.some((r) => r.route === NO_ROUTE_CELL)) {
      lines.push(
        `«${NO_ROUTE_CELL}» — маршрут не задан: сделки этой воронки, их задачи и заметки в CRM не попадут. До первой команды \`load\` задайте маршрут (\`route set\`) или решите её не переносить (\`route skip\`).`,
        '',
      )
    }
    if (rows.some((r) => r.route === SKIPPED_CELL)) {
      lines.push(
        `«${SKIPPED_CELL}» — так решено командой \`route skip\`: её сделок в CRM не будет, и это не ошибка.`,
        '',
      )
    }

    lines.push('## Правила CRM', '')
    lines.push(
      `- Сделки без контакта: ${d.withoutContact} (из них открытых ${d.withoutContactOpen}) — в CRM они тоже будут без контакта.`,
    )
    const pairsTotal = [...d.openPairs.values()].reduce((s, v) => s + v.pairs, 0)
    const pairDeals = [...d.openPairs.values()].reduce((s, v) => s + v.deals, 0)
    lines.push(
      `- Пары «контакт и воронка» с двумя и больше открытыми сделками: ${pairsTotal} (сделок в них ${pairDeals}) — переносятся все, открытыми.`,
    )
    for (const [pid, v] of sortedEntries(d.openPairs)) {
      lines.push(`  - ${pipelineWithId(result, pid)}: пар ${v.pairs}, сделок ${v.deals}`)
    }
    lines.push(`- ${openPairsLine(result, d)}`)
    lines.push(`- Валюты сделок — вопрос В13: ${formatCounts(d.currencies)}`)
    lines.push(`- Проигранные без причины: ${d.lostWithoutReason}`)
    lines.push(
      `- Сделки, чей ответственный не найден среди пользователей: ${d.unknownOwnerDeals} (разных ответственных ${d.unknownOwners})`,
      '',
    )

    lines.push('## Товары, участники и подписчики сделок', '')
    lines.push(`- Сделки с товарами (\`products_count > 0\`): ${counted(d.withProducts)}`)
    lines.push(
      `- Сделки с участниками: \`participants_count > 0\` — ${counted(d.participantsAbove0)}, \`> 1\` (кроме основного контакта) — ${counted(d.participantsAbove1)}`,
    )
    lines.push(
      `- Сделки с подписчиками: \`followers_count > 0\` — ${counted(d.followersAbove0)}, \`> 1\` (кроме ответственного) — ${counted(d.followersAbove1)}`,
    )
    if ([d.withProducts, d.participantsAbove0, d.followersAbove0].includes(null)) {
      lines.push('- «не посчитано» — Pipedrive прислал это поле не у каждой сделки')
    }
    lines.push(
      '- Комментарии заметок: не посчитано — Pipedrive отдаёт их только запросом на каждую заметку',
      '',
    )
  }

  lines.push(...changedSection(result))

  if (result.dealFields) {
    const pipelines = result.pipelines ?? []
    lines.push('## Поля сделок: непустые значения по воронкам', '')
    lines.push(
      `Ключей \`custom_fields\` в ответах списка сделок: ${d?.customKeysSeen ?? 0} из ${result.dealFields.length} пользовательских полей.`,
      '',
    )
    lines.push(
      `| Поле | Тип | ${pipelines.map((p) => cell(p.name)).join(' | ')}${pipelines.length ? ' | ' : ''}Другие | Всего |`,
      `|---|---|${pipelines.map(() => '---|').join('')}---|---|`,
    )
    for (const f of result.dealFields) {
      const known = new Set(pipelines.map((p) => String(p.id)))
      let other = 0
      let total = 0
      for (const [pid, n] of f.nonEmpty) {
        total += n
        if (!known.has(pid)) other += n
      }
      const cols = pipelines.map((p) => f.nonEmpty.get(String(p.id)) ?? 0)
      lines.push(`| ${cell(f.name)} | ${cell(f.type)} | ${[...cols, other, total].join(' | ')} |`)
    }
    lines.push('')
  }
  for (const [title, fields, stat] of [
    ['Поля контактов', result.personFields, result.persons],
    ['Поля организаций', result.organizationFields, result.organizations],
  ] as const) {
    if (!fields) continue
    lines.push(`## ${title}: непустые значения`, '')
    lines.push(
      `Ключей \`custom_fields\` в ответах списка: ${stat?.customKeysSeen ?? 0} из ${fields.length} пользовательских полей.`,
      '',
      '| Поле | Тип | Непустых |',
      '|---|---|---|',
    )
    for (const f of fields) {
      lines.push(`| ${cell(f.name)} | ${cell(f.type)} | ${filledCount(f)} |`)
    }
    lines.push('')
  }

  lines.push(...fieldGroupSection(result))
  if (result.keyFields) {
    lines.push('## Поля брони, пакетов и оплаты', '')
    lines.push('| Поле | Группа | Найдено | Ключ | Тип | Непустых |', '|---|---|---|---|---|---|')
    const groups = {
      package: 'пакет (товар)',
      booking: 'бронь (товар)',
      payment: 'оплата (поле 1:1)',
    }
    for (const k of result.keyFields) {
      if (k.matches.length === 0) {
        lines.push(`| ${cell(k.name)} | ${groups[k.group]} | нет | — | — | — |`)
      }
      for (const m of k.matches) {
        lines.push(
          `| ${cell(k.name)} | ${groups[k.group]} | да | \`${cell(m.key)}\` | ${cell(m.type)} | ${m.nonEmpty} |`,
        )
      }
    }
    lines.push('')
  }
  if (result.packages) {
    for (const p of result.packages) {
      lines.push(`### «${cell(p.name)}» (\`${cell(p.key)}\`)`, '')
      lines.push(`- сделок со значением: ${p.dealsWithValue}`)
      lines.push(
        `- из них с товарами: ${p.dealsWithValueAndProducts ?? 'не посчитано (Pipedrive не прислал `products_count`)'}`,
      )
      lines.push(`- из них уже с товаром этого пакета: ${matchingDeals(p)}`)
      lines.push(
        `- варианты, которых нет среди товаров каталога: ${names(p.variantsWithoutProduct, 'нет')}`,
        '',
      )
    }
  }
  if (result.products) {
    const { names: products, notVariants } = result.products
    lines.push('## Товары каталога', '')
    lines.push(`- всего: ${counted(products?.length ?? null)}`)
    lines.push(`- названия: ${names(products, '—')}`)
    lines.push(
      `- товары, которых нет среди вариантов полей «Пакет»: ${names(notVariants, 'нет')}`,
      '',
    )
  }

  lines.push('## Записи', '')
  const counts: Array<[string, string]> = []
  if (result.persons) {
    counts.push([
      'Контакты',
      `${result.persons.total} (с пометкой удалённых ${result.persons.deleted}; ответственный не найден среди пользователей — ${result.persons.unknownOwners})`,
    ])
  }
  if (result.organizations) {
    counts.push([
      'Организации',
      `${result.organizations.total} (с пометкой удалённых ${result.organizations.deleted}; ответственный не найден — ${result.organizations.unknownOwners})`,
    ])
  }
  if (result.activities) {
    const a = result.activities
    counts.push([
      'Задачи',
      `${a.done + a.undone} (выполненные ${a.done}, невыполненные ${a.undone}; с пометкой удалённых ${a.deleted})`,
    ])
  }
  if (result.leads) {
    counts.push([
      'Лиды',
      `активные ${result.leads.active ?? 'не посчитано'}, архивные ${result.leads.archived ?? 'не посчитано'}`,
    ])
  }
  if (result.files) {
    const f = result.files
    counts.push([
      'Файлы',
      `${f.total}, суммарный размер ${formatBytes(f.totalBytes)} (по списку); привязаны к заметке (\`note_id\`) — ${f.withNote}; встроенные (\`inline_flag\`) — ${f.inline}`,
    ])
  }
  if (result.notes) counts.push(['Заметки', `${result.notes.total}`])
  if (counts.length === 0) lines.push('- не посчитано')
  for (const [name, value] of counts) lines.push(`- ${name}: ${value}`)
  lines.push('')

  if (result.notes) {
    const n = result.notes
    lines.push('## Картинки в заметках', '')
    lines.push(`- заметок с \`<img\`: ${n.withImg}`)
    lines.push(
      `- из них с файлом в \`/v1/files\`, привязанным к заметке (\`note_id\`): ${counted(n.withImgAndNoteFile)}`,
    )
    lines.push(
      `- картинок, в адресе которых есть id файла из \`/v1/files\`: ${counted(n.imagesMatchingFileId)}`,
      '',
    )
    if (n.images.length) {
      lines.push('| Вид | Хост и шаблон пути | Картинок | Заметок |', '|---|---|---|---|')
      for (const p of n.images)
        lines.push(`| ${p.kind} | \`${cell(p.pattern)}\` | ${p.images} | ${p.notes} |`)
      lines.push('')
    }
  }

  if (result.changelog) {
    lines.push('## changelog сделок (без значений)', '')
    lines.push(
      '| Год сделки | Записей | Самая ранняя | Есть `stage_id` | Есть `status` | Поля |',
      '|---|---|---|---|---|---|',
    )
    for (const c of result.changelog) {
      lines.push(
        `| ${c.year} | ${c.entries}${c.truncated ? '+' : ''} | ${c.earliest ?? '—'} | ${yesNo(c.fields.includes('stage_id'))} | ${yesNo(c.fields.includes('status'))} | ${c.fields.map(cell).join(', ')} |`,
      )
    }
    lines.push('')
    if (result.changelog.some((c) => c.truncated)) {
      lines.push(`«+» — прочитано ${CHANGELOG_MAX_PAGES} страниц, дальше не читалось.`, '')
    }
  }

  lines.push('## Лимиты и расход', '')
  if (result.budget) {
    lines.push(
      `- израсходовано этим прогоном (оценка клиента по весу запросов): ${result.budget.spent} токенов из предела ${result.maxTokens}`,
    )
  }
  lines.push(
    '- клиент считает сутки по UTC; Pipedrive сбрасывает дневной бюджет в полночь по поясу своего сервера — сутки могут не совпадать (вопрос к настоящему прогону)',
  )
  if (result.limits.length) {
    lines.push('', '| Заголовок | В первом ответе | В последнем ответе |', '|---|---|---|')
    for (const h of result.limits) lines.push(`| \`${cell(h.name)}\` | ${h.first} | ${h.last} |`)
  } else {
    lines.push('- заголовков лимита в ответах не было')
  }
  lines.push('')

  if (probeGaps(result).length) {
    lines.push('## Не посчитано', '')
    for (const s of result.skipped) lines.push(`- ${s.stage}: ${s.reason}`)
    if (result.lines?.dealsSilent) {
      lines.push(
        `- строки товаров: у ${result.lines.dealsSilent} сделок \`products_count\` больше 0, а на запрос товаров Pipedrive не прислал ни одной строки`,
      )
    }
    if (result.stopped) lines.push(`- остановлено: ${result.stopped}`)
    lines.push('')
  }
  return lines.join('\n')
}

/** Итог отчёта — его печатает команда и его владелец прикладывает к тикету. */
export function probeSummary(result: ProbeResult): string[] {
  const lines = gapLines(result)
  if (result.stopped) lines.push(`Прогон остановлен: ${result.stopped}`)
  const d = result.deals
  if (d) {
    const t = emptyRow()
    for (const row of d.byPipeline.values()) for (const c of TABLE_COLUMNS) t[c] += row[c]
    lines.push(
      `Сделки: ${d.total} (открытые ${t.open}, из них в архиве Pipedrive ${t.openArchived}; выигранные ${t.won}, проигранные ${t.lost}, удалённые ${t.deleted}, остальные архивные ${t.archived}); воронок ${result.pipelines?.length ?? '?'}`,
    )
  }
  lines.push(...routeSummary(result))
  if (d) {
    lines.push(openPairsLine(result, d))
    const pairs = [...d.openPairs.values()].reduce((s, v) => s + v.pairs, 0)
    const pairDeals = [...d.openPairs.values()].reduce((s, v) => s + v.deals, 0)
    lines.push(
      `Без контакта: ${d.withoutContact} (открытых ${d.withoutContactOpen}); пары «контакт и воронка» с ≥ 2 открытыми: ${pairs} (сделок ${pairDeals}); проигранные без причины: ${d.lostWithoutReason}; ответственный не найден: ${d.unknownOwnerDeals}`,
    )
    lines.push(`Валюты: ${formatCounts(d.currencies)}`)
    lines.push(
      `С товарами: ${counted(d.withProducts)}; с участниками сверх основного: ${counted(d.participantsAbove1)}; с подписчиками сверх одного: ${counted(d.followersAbove1)}`,
    )
  }
  lines.push(...changedCounts(result))
  if (result.lines) lines.push(sumLine(result.lines))
  const records: string[] = []
  if (result.persons) records.push(`контакты ${result.persons.total}`)
  if (result.organizations) records.push(`организации ${result.organizations.total}`)
  if (result.activities) {
    records.push(
      `задачи ${result.activities.done + result.activities.undone} (выполнено ${result.activities.done})`,
    )
  }
  if (result.notes)
    records.push(`заметки ${result.notes.total} (с картинками ${result.notes.withImg})`)
  if (result.files)
    records.push(`файлы ${result.files.total} (${formatBytes(result.files.totalBytes)})`)
  if (result.leads) {
    records.push(`лиды ${result.leads.active ?? '?'} (архивные ${result.leads.archived ?? '?'})`)
  }
  if (result.products) {
    records.push(`товары каталога ${counted(result.products.names?.length ?? null)}`)
  }
  if (records.length) lines.push(`Записи: ${records.join(', ')}`)
  if (result.users) {
    lines.push(
      `Пользователи: активные ${result.users.active}, отключённые ${result.users.disabled}`,
    )
  }
  lines.push(...fieldGroupLines(result))
  if (result.keyFields) {
    const missing = result.keyFields.filter((k) => k.matches.length === 0).map((k) => `«${k.name}»`)
    lines.push(
      `Поля брони, пакетов и оплаты: не найдены ${missing.length ? missing.join(', ') : '— нет, все найдены'}`,
    )
  }
  for (const p of result.packages ?? []) {
    lines.push(
      `«${p.name}»: сделок ${p.dealsWithValue}, с товарами ${p.dealsWithValueAndProducts ?? 'не посчитано'}, уже с товаром пакета ${matchingDeals(p)}; вариантов без товара ${counted(p.variantsWithoutProduct?.length ?? null)}`,
    )
  }
  if (result.changelog?.length) {
    const earliest = result.changelog
      .map((c) => c.earliest)
      .filter((v) => v !== null)
      .sort()[0]
    const n = result.changelog.length
    const stage = result.changelog.filter((c) => c.fields.includes('stage_id')).length
    const status = result.changelog.filter((c) => c.fields.includes('status')).length
    lines.push(
      `changelog (${n} сделок): самая ранняя запись ${earliest ?? '—'}; stage_id — в ${stage} из ${n}, status — в ${status} из ${n}`,
    )
  }
  if (result.budget) {
    const limit = result.limits.find((h) => h.name === 'x-ratelimit-limit')
    const daily = result.limits.find((h) => h.name === 'x-daily-requests-left')
    lines.push(
      `Расход прогона: ${result.budget.spent} токенов (оценка клиента)${limit ? `; x-ratelimit-limit ${limit.last}` : ''}${daily ? `; x-daily-requests-left ${daily.first} → ${daily.last}` : ''}`,
    )
  }
  return lines
}

// --- Мелочи ---

/** Курсорный список v2 целиком (для коротких справочников). */
async function readCursor(
  client: PipedriveSyncClient,
  path: string,
  query?: Record<string, string>,
): Promise<Rec[]> {
  const items: Rec[] = []
  for await (const page of client.getAllCursor(path, query)) items.push(...list(page))
  return items
}

function rec(value: unknown): Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Rec) : {}
}

function list(value: unknown): Rec[] {
  return Array.isArray(value) ? value.map(rec) : []
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Число или «не посчитано» (`null` — шаг не прошёл или Pipedrive не прислал поле). */
function counted(value: number | null): string {
  return value === null ? 'не посчитано' : String(value)
}

/** Названия через запятую; пустой список — `empty`, `null` — «не посчитано». */
function names(list: string[] | null, empty: string): string {
  if (list === null) return 'не посчитано'
  return list.map(cell).join(', ') || empty
}

/**
 * Текст ошибки клиента без чисел в пути: `GET /v1/deals/1234/changelog` →
 * `GET /v1/deals/{id}/changelog` — номер сделки не попадает в отчёт и итог.
 */
export function withoutIds(message: string): string {
  return message.replace(/\/\d+(?=[/?\s:,.;)]|$)/g, '/{id}')
}

/** id: число, строка из цифр или объект `{ value }` / `{ id }` (так бывает в v1). */
function id(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim())
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const v = value as Rec
    return id(v.value ?? v.id ?? null)
  }
  return null
}

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.every(isEmptyValue)
  if (typeof value === 'object') return Object.values(value).every(isEmptyValue)
  return false
}

/** Код валюты — только три заглавные буквы; иное не показывается. */
function currencyCode(value: unknown): string {
  const code = text(value).trim()
  if (code === '') return '(пусто)'
  return /^[A-Z]{3}$/.test(code) ? code : '(не код ISO)'
}

function normalize(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

function inc(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
}

function sumRow(row: Record<DealColumn, number>): number {
  return DEAL_COLUMNS.reduce((s, c) => s + row[c], 0)
}

function sortedEntries<V>(map: Map<string, V>): Array<[string, V]> {
  return [...map.entries()].sort(([a], [b]) => Number(a || Infinity) - Number(b || Infinity))
}

function formatCounts(map: Map<string, number>): string {
  const parts = [...map.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`)
  return parts.length ? parts.join(', ') : '—'
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} МБ`
  return `${(bytes / 1024 ** 3).toFixed(2)} ГБ`
}

function yesNo(value: boolean): string {
  return value ? 'да' : 'нет'
}

/** Текст в ячейке таблицы Markdown: без «|», переносов строк и обратных кавычек. */
export function cell(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replaceAll('|', '\\|')
    .replaceAll('`', "'")
}
