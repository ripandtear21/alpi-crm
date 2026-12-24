import type { Database } from '@alpi/db'
import { customFieldKey, dealProductsText, type ListColumn, type NextTaskState } from '@alpi/shared'
import type { Kysely } from 'kysely'
import { recordInRequest } from '../audit/record.ts'
import { type Ctx, fail, refuse } from '../contacts/http.ts'
import { type BoardDeal, decodeCursor, listDealsPage, readDealsQuery } from '../deals/board.ts'
import type { NextTask } from '../deals/next-task.ts'
import { dealContext } from '../deals/store.ts'
import type { CatalogField } from '../filters/custom.ts'
import { roomForSets } from '../http/query-limit.ts'
import {
  type CsvValue,
  csvHeader,
  csvResponse,
  csvRow,
  EXPORT_BATCH,
  type ExportLanguage,
  exportFilename,
  QUEUE_LABEL,
  readColumns,
  readLanguage,
  STATUS_LABELS,
  UTF8_BOM,
  unknownColumnText,
} from './csv.ts'
import {
  type CustomNames,
  customCell,
  customColumnField,
  customHeaders,
  loadCustomNames,
  relatedHeader,
} from './custom.ts'
import { exportPortions } from './portion.ts'

// Выгрузка списка сделок: `GET /v1/deals/export.csv` с теми же параметрами, что у списка
// (filter, sort, pipeline, status, archived…), плюс columns=a,b,c и lang=uk|ru. Строки берёт
// та же функция выдачи, что у списка и канбана (deals/board.ts, listDealsPage), — значит, и тот
// же охват. Колонки — все, что есть в списке, с теми же значениями (тикет crm-filters/43): и поля
// контакта, организации и последней заявки. Пользовательские поля — export/custom.ts.

interface Names {
  pipelines: Map<string, string>
  stages: Map<string, string>
  lostReasons: Map<string, string>
  labels: Map<string, string>
}

async function loadNames(db: Kysely<Database>): Promise<Names> {
  const [pipelines, stages, reasons, labels] = await Promise.all([
    db.selectFrom('pipeline').select(['id', 'name']).execute(),
    db.selectFrom('stage').select(['id', 'name']).execute(),
    db.selectFrom('lost_reason').select(['id', 'name']).execute(),
    db.selectFrom('deal_label').select(['id', 'name']).execute(),
  ])
  const map = (rows: { id: string; name: string }[]) => new Map(rows.map((r) => [r.id, r.name]))
  return {
    pipelines: map(pipelines),
    stages: map(stages),
    lostReasons: map(reasons),
    labels: map(labels),
  }
}

/**
 * Комментарий к проигрышу (тикет crm-pipedrive-look/47) — отдельный столбец файла сразу за
 * причиной проигрыша: колонки списка у него нет, выбор колонки lostReason выгружает оба.
 * Только у сделок — заголовки контактов и организаций (csv.ts) не меняются.
 */
const LOST_COMMENT_COLUMN = 'lostComment'
const LOST_COMMENT_HEADER: Record<ExportLanguage, string> = {
  uk: 'Коментар до програшу',
  ru: 'Комментарий к проигрышу',
}

/** Столбцы файла по выбранным колонкам: за lostReason — комментарий к проигрышу. */
function fileColumns(columns: readonly string[]): string[] {
  return columns.flatMap((column) =>
    column === 'lostReason' ? [column, LOST_COMMENT_COLUMN] : [column],
  )
}

/** Состояния «Наступної задачі» — как у метки в списке. */
const NEXT_TASK_LABELS: Record<ExportLanguage, Record<NextTaskState, string>> = {
  uk: {
    none: 'немає задач',
    undated: 'є задача без дати',
    future: 'майбутня',
    today: 'сьогодні',
    overdue: 'прострочена',
  },
  ru: {
    none: 'нет задач',
    undated: 'есть задача без даты',
    future: 'будущая',
    today: 'сегодня',
    overdue: 'просрочена',
  },
}

/** Метка и дата ближайшей задачи: «майбутня, 2026-12-30 10:00»; дата — только видимой задачи. */
function nextTaskText(nextTask: NextTask | null, language: ExportLanguage): string | null {
  if (nextTask === null) return null
  const when = [nextTask.startDate, nextTask.startTime].filter(Boolean).join(' ')
  const state = NEXT_TASK_LABELS[language][nextTask.state]
  return when === '' ? state : `${state}, ${when}`
}

/**
 * Заголовки колонок сделок, которых нет среди общих (csv.ts), и полей контакта, организации и
 * последней заявки — с названием записи, как в списке.
 */
function dealHeaders(language: ExportLanguage): Record<string, string> {
  const uk = language === 'uk'
  const last = (name: string) => `${name} (${uk ? 'остання реєстрація' : 'последняя регистрация'})`
  return {
    [LOST_COMMENT_COLUMN]: LOST_COMMENT_HEADER[language],
    nextTask: uk ? 'Наступна задача' : 'Следующая задача',
    expectedCloseDate: uk ? 'Очікувана дата закриття' : 'Ожидаемая дата закрытия',
    updatedAt: uk ? 'Час оновлення' : 'Время обновления',
    products: uk ? 'Товари' : 'Товары',
    labels: uk ? 'Мітки' : 'Метки',
    'contact.phone': relatedHeader('Телефон', 'contact', language),
    'contact.email': relatedHeader('Email', 'contact', language),
    'organization.address': relatedHeader(uk ? 'Адреса' : 'Адрес', 'organization', language),
    'organization.website': relatedHeader('Сайт', 'organization', language),
    'registration.webinar': last(uk ? 'Вебінар' : 'Вебинар'),
    'registration.utmSource': last('UTM source'),
    'registration.utmMedium': last('UTM medium'),
    'registration.utmCampaign': last('UTM campaign'),
    'registration.utmContent': last('UTM content'),
    'registration.utmTerm': last('UTM term'),
  }
}

type DealCell = (deal: BoardDeal, names: Names, language: ExportLanguage) => CsvValue

/**
 * Ячейка каждой колонки списка (LIST_COLUMNS): новая колонка без вывода не соберётся, а не выйдет
 * пустым столбцом. Скрытое от роли и чужой контакт — уже null в строке списка (listDealsPage).
 */
const DEAL_CELLS: Record<ListColumn<'deals'> | typeof LOST_COMMENT_COLUMN, DealCell> = {
  title: (deal) => deal.title,
  pipeline: (deal, names) => names.pipelines.get(deal.pipelineId) ?? null,
  stage: (deal, names) => names.stages.get(deal.stageId) ?? null,
  status: (deal, _names, language) => STATUS_LABELS[language][deal.status] ?? deal.status,
  amount: (deal) => deal.amount,
  currency: (deal) => deal.currency,
  owner: (deal, _names, language) =>
    deal.ownerId === null ? QUEUE_LABEL[language] : deal.ownerName,
  contact: (deal) => deal.contactName,
  organization: (deal) => deal.organizationName,
  createdAt: (deal) => deal.createdAt,
  stageChangedAt: (deal) => deal.stageChangedAt,
  wonAt: (deal) => deal.wonAt,
  lostAt: (deal) => deal.lostAt,
  // Причина из справочника — названием, свободная (тикет crm-pipedrive-look/47) — текстом.
  lostReason: (deal, names) =>
    deal.lostReasonId === null
      ? deal.lostReasonText
      : (names.lostReasons.get(deal.lostReasonId) ?? null),
  [LOST_COMMENT_COLUMN]: (deal) => deal.lostComment,
  archivedAt: (deal) => deal.archivedAt,
  nextTask: (deal, _names, language) => nextTaskText(deal.nextTask, language),
  expectedCloseDate: (deal) => deal.expectedCloseDate,
  updatedAt: (deal) => deal.updatedAt,
  products: (deal) => (deal.productSummary ? dealProductsText(deal.productSummary) : null),
  labels: (deal, names) => deal.labelIds.flatMap((id) => names.labels.get(id) ?? []).join(', '),
  'contact.phone': (deal) => deal.contactPhone ?? null,
  'contact.email': (deal) => deal.contactEmail ?? null,
  'organization.address': (deal) => deal.organizationAddress ?? null,
  'organization.website': (deal) => deal.organizationWebsite ?? null,
  'registration.webinar': (deal) => deal.lastRegistration?.webinar ?? null,
  'registration.utmSource': (deal) => deal.lastRegistration?.utmSource ?? null,
  'registration.utmMedium': (deal) => deal.lastRegistration?.utmMedium ?? null,
  'registration.utmCampaign': (deal) => deal.lastRegistration?.utmCampaign ?? null,
  'registration.utmContent': (deal) => deal.lastRegistration?.utmContent ?? null,
  'registration.utmTerm': (deal) => deal.lastRegistration?.utmTerm ?? null,
}

/** Значения своих полей по коду: сделки или (`via`) её контакта и организации. */
const customValues = (deal: BoardDeal, via: CatalogField['via']) =>
  (via === 'contact'
    ? deal.contactCustom
    : via === 'organization'
      ? deal.organizationCustom
      : deal.custom) ?? {}

/** Названия для своих полей порции — отдельно по записям: коды полей у них свои. */
async function loadDealCustomNames(
  db: Kysely<Database>,
  fields: readonly CatalogField[],
  deals: readonly BoardDeal[],
): Promise<CustomNames> {
  const all: CustomNames = { options: new Map(), users: new Map() }
  for (const via of [undefined, 'contact', 'organization'] as const) {
    const own = fields.filter((field) => field.via === via)
    const values = deals.map((deal) => customValues(deal, via))
    const { options, users } = await loadCustomNames(db, own, values)
    for (const [id, name] of options) all.options.set(id, name)
    for (const [id, name] of users) all.users.set(id, name)
  }
  return all
}

function dealCell(
  deal: BoardDeal,
  column: string,
  names: Names,
  language: ExportLanguage,
  custom: { fields: readonly CatalogField[]; names: CustomNames },
): CsvValue {
  const field = customColumnField(column, custom.fields)
  if (field) {
    return customCell(field, customValues(deal, field.via)[field.code], custom.names, language)
  }
  // readColumns пропускает только колонки LIST_COLUMNS и поля каталога.
  return DEAL_CELLS[column as keyof typeof DEAL_CELLS](deal, names, language)
}

/**
 * `GET /v1/deals/export.csv`. `rootDb` — подключение ролью приложения для порций (portion.ts).
 */
export async function exportDeals(c: Ctx, rootDb: Kysely<Database>): Promise<Response> {
  const ctx = await dealContext(c)
  const query = await readDealsQuery(c, ctx)
  if (!query.ok) return fail(c, query)
  const { filters, sort, cursor: start } = query.value
  const catalog = filters.custom ?? []
  const chosen = readColumns('deals', c.req.query('columns'), catalog)
  if (!chosen.ok) {
    return fail(
      c,
      chosen.unknownCustomField === undefined
        ? refuse(400, 'INVALID_DEAL', { path: 'columns', message: unknownColumnText(chosen) })
        : refuse(422, 'CUSTOM_FIELD_UNKNOWN', { field: chosen.unknownCustomField }),
    )
  }
  const lang = readLanguage(c.req.query('lang'))
  if (!lang) return fail(c, refuse(400, 'INVALID_DEAL', { path: 'lang' }))
  const columns: readonly string[] = chosen.columns
  const language: ExportLanguage = lang
  const customFields = catalog.filter((field) =>
    columns.includes(customFieldKey(field.id, undefined, field.via)),
  )
  const names = await loadNames(ctx.db)
  await recordInRequest(c, {
    action: 'export.downloaded',
    details: {
      list: 'deals',
      columns,
      sort: `${sort.column}:${sort.direction}`,
      status: filters.status,
      archived: filters.archived,
      ...(filters.filter ? { filter: filters.filter } : {}),
    },
  })

  const portion = exportPortions(c, rootDb)
  const cells = fileColumns(columns)
  async function* rows(): AsyncGenerator<string> {
    yield UTF8_BOM +
      csvHeader(cells, language, {
        ...customHeaders(columns, catalog, language),
        ...dealHeaders(language),
      })
    let cursor = start
    while (true) {
      const { page, customNames } = await portion(async (trx) => {
        await roomForSets(trx)
        const page = await listDealsPage({ ...ctx, db: trx }, filters, {
          limit: EXPORT_BATCH,
          sort,
          columns,
          ...(cursor ? { cursor } : {}),
        })
        return { page, customNames: await loadDealCustomNames(trx, customFields, page.data) }
      })
      const custom = { fields: customFields, names: customNames }
      if (page.data.length > 0) {
        yield page.data
          .map((deal) =>
            csvRow(cells.map((column) => dealCell(deal, column, names, language, custom))),
          )
          .join('')
      }
      if (page.next_cursor === null) return
      cursor = decodeCursor(page.next_cursor, sort, catalog)
      if (!cursor) throw new Error('выгрузка: курсор своей же страницы не разобрался')
    }
  }
  return csvResponse(exportFilename('deals'), rows())
}
