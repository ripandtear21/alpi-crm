import type { LostReasonGroupSummary, PipelineSummary, ProductSummary } from '@alpi/shared'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useDealLabels } from '../../../components/deal-labels/deal-labels-api.tsx'
import '../../../components/merge/merge.css'
import {
  projectHref,
  useCurrentProject,
  useProjectCode,
} from '../../../components/project-switcher/current-project.tsx'
import { rawValue } from '../../../components/timeline/raw-value.ts'
import { type RecordNameSource, useRecordNames } from '../../../components/timeline/record-name.tsx'
import type { TimelineItem } from '../../../components/timeline/timeline-api.ts'
import { useFormat, useProjectFormat } from '../../../format/format-provider.tsx'
import { ProjectZoneMark } from '../../../format/zone-mark.tsx'
import { type ChangeCurrencies, ProductsChange } from './deal-products-change.tsx'

// Строка «було → стало» в ленте сделки: поле — подписью карточки, id этапа, воронки, причины и
// ответственного — названиями, даты и суммы — по языку интерфейса. Поле, которого карточка не
// знает, показывается как есть; что все поля истории из API здесь есть, держит deal-changes.test.tsx.
//
// Изменения сделки, слитой в эту (тикет crm-intake/02), лента оставшейся показывает с пометкой
// «зі злитої угоди»: API отдаёт их с `change.mergedDealId`.
//
// Метки (тикет crm-pipedrive-look/43): API пишет изменение поля `labels` списками id в порядке
// справочника (apps/api/src/deals/labels.ts), лента показывает названия из справочника проекта;
// id, которого в справочнике уже нет, — «видалена мітка». Справочник запрашивает только строка
// меток (LabelNames), строки других полей его не ждут.
//
// Товары (тикет crm-integrations-api/26) — разницей строк: deal-products-change.tsx.
//
// Копия сделки и допродажа (тикет crm-deals/32) начинают историю ссылкой на исходную сделку.
//
// Организация и основной контакт (тикет crm-pipedrive-look/75) — названием, если запись открыта
// тому, кто смотрит (components/timeline/record-name.tsx); иначе «інший запис».

type Change = NonNullable<TimelineItem['change']>

const KNOWN_FIELDS = [
  'title',
  'pipelineId',
  'stageId',
  'status',
  'lostReasonId',
  'lostReasonText',
  'lostComment',
  'amount',
  'currency',
  'ownerId',
  'primaryContactId',
  'organizationId',
  'wonAt',
  'lostAt',
  'createdAt',
  'expectedCloseDate',
  'archivedAt',
  'deletedAt',
  'participants',
  'mergedDealId',
  'mergedIntoId',
  'notDuplicateOf',
  'labels',
] as const
type KnownField = (typeof KNOWN_FIELDS)[number]

const isKnown = (field: string): field is KnownField =>
  KNOWN_FIELDS.some((known) => known === field)

export function useDescribeChange({
  pipelines,
  reasons,
  ownerName,
  loadProducts,
  records,
}: {
  pipelines: PipelineSummary[]
  reasons: LostReasonGroupSummary[]
  ownerName: (ownerId: string | null) => string
  /** Каталог товаров проекта: нужен, только если в истории нет названия товара. */
  loadProducts: () => Promise<ProductSummary[]>
  /** Откуда названия организаций и имена контактов. */
  records: RecordNameSource
}): (change: Change, currencies: ChangeCurrencies) => ReactNode {
  const { t } = useTranslation('deal-card')
  const format = useFormat()
  const projectFormat = useProjectFormat()
  const recordName = useRecordNames(records)
  const stages = new Map(
    pipelines.flatMap((pipeline) => pipeline.stages.map((stage) => [stage.id, stage.name])),
  )
  const pipelineNames = new Map(pipelines.map((pipeline) => [pipeline.id, pipeline.name]))
  const reasonNames = new Map(
    reasons.flatMap((group) => group.reasons.map((reason) => [reason.id, reason.name])),
  )

  function value(field: KnownField, raw: unknown): ReactNode {
    if (raw === null || raw === undefined || raw === '') return '—'
    const text = rawValue(raw)
    switch (field) {
      case 'pipelineId':
        return pipelineNames.get(text) ?? t('changes.unknown')
      case 'stageId':
        return stages.get(text) ?? t('changes.unknown')
      case 'lostReasonId':
        return reasonNames.get(text) ?? t('changes.unknown')
      case 'ownerId':
        return ownerName(text)
      case 'status':
        return text === 'open' || text === 'won' || text === 'lost' ? t(`status.${text}`) : text
      case 'amount':
        return format.formatNumber(Number(text), { maximumFractionDigits: 2 })
      case 'expectedCloseDate':
        return format.formatDate(text)
      case 'wonAt':
      case 'lostAt':
        // День продажи — проекта, как в карточке (тикет crm-build/35).
        return (
          <>
            {projectFormat.formatDateTime(text)}
            <ProjectZoneMark at={text} />
          </>
        )
      case 'createdAt':
      case 'archivedAt':
      case 'deletedAt':
        return format.formatDateTime(text)
      case 'participants':
        return String(Array.isArray(raw) ? raw.length : text)
      case 'primaryContactId':
        return recordName('contact', text, t('changes.record'))
      case 'organizationId':
        return recordName('organization', text, t('changes.record'))
      case 'mergedDealId':
      case 'mergedIntoId':
      case 'notDuplicateOf':
        return t('changes.deal')
      default:
        return text
    }
  }

  return (change, currencies) => {
    if (change.field === 'labels') {
      const { before, after, same } = labelsChange(change.before, change.after)
      return (
        <>
          {t('fields.labels')}: <LabelNames value={before} /> → <LabelNames value={after} />
          {same > 0 && ` (${t('changes.labelsSame', { n: same })})`}
        </>
      )
    }
    if (change.field === 'products') {
      return (
        <ProductsChange
          before={change.before}
          after={change.after}
          currencies={currencies}
          loadProducts={loadProducts}
        />
      )
    }
    // Новая сделка: «было» у ссылки на исходную нет, стрелка не нужна.
    if (change.field === 'copiedFromDealId' || change.field === 'upsellOfDealId') {
      const { after } = change
      return (
        <>
          {t(`fields.${change.field}`)}:{' '}
          {typeof after === 'string' ? <SourceDealLink id={after} /> : '—'}
        </>
      )
    }
    if (!isKnown(change.field)) {
      return (
        <>
          {change.field}: <b>{rawValue(change.before)}</b> → <b>{rawValue(change.after)}</b>
        </>
      )
    }
    return (
      <>
        {t(`fields.${change.field}`)}: <b>{value(change.field, change.before)}</b> →{' '}
        <b>{value(change.field, change.after)}</b>
      </>
    )
  }
}

/** Ссылка на сделку `id`, из которой сделали эту: без её названия — она бывает закрыта от того, кто смотрит. */
function SourceDealLink({ id }: { id: string }) {
  const { t } = useTranslation('deal-card')
  const code = useProjectCode()
  return <a href={projectHref(code, `/deals/${id}`)}>{t('changes.sourceDeal')}</a>
}

/** Длиннее этого списка меток строка истории называет только то, что изменилось. */
const LABELS_IN_FULL = 10

/**
 * Что показать в строке изменения меток: списки «было» и «стало» целиком, а если меток больше
 * LABELS_IN_FULL (у сделки их до 100, тикет crm-fields/10) — только снятые и поставленные и число
 * остальных `same`: иначе одна снятая метка занимала бы весь экран.
 */
function labelsChange(before: unknown, after: unknown) {
  if (!Array.isArray(before) || !Array.isArray(after)) return { before, after, same: 0 }
  if (Math.max(before.length, after.length) <= LABELS_IN_FULL) return { before, after, same: 0 }
  const was = new Set(before)
  const now = new Set(after)
  return {
    before: before.filter((id) => !now.has(id)),
    after: after.filter((id) => !was.has(id)),
    same: before.filter((id) => now.has(id)).length,
  }
}

/** Значение поля `labels` в строке истории: названия меток через запятую, пусто — «—». */
function LabelNames({ value }: { value: unknown }) {
  const { t } = useTranslation('deal-card')
  const projectId = useCurrentProject().current?.id ?? ''
  const labels = useDealLabels(projectId)
  if (!Array.isArray(value)) return <b>{rawValue(value)}</b>
  if (value.length === 0) return <b>—</b>
  // Пока справочник не пришёл, ни названий, ни «видалена мітка»: id людям не показываются.
  if (!labels.data) return <b>…</b>
  const names = new Map(labels.data.map((label) => [label.id, label.name]))
  return <b>{value.map((id) => names.get(String(id)) ?? t('changes.deletedLabel')).join(', ')}</b>
}

/** id сделки, слитой в эту, из изменения которой строка; null — своё изменение. */
function mergedFrom(change: Change): string | null {
  // Поле ленты сделки (apps/api/src/timeline/timeline.ts); общий тип ленты его не описывает.
  const id = (change as Change & { mergedDealId?: unknown }).mergedDealId
  return typeof id === 'string' ? id : null
}

/**
 * Валюта сделки до и после записи `item`: цены строк товаров в истории — без валюты, а валюту
 * сделки могли потом сменить (цены строк при этом не пересчитываются). От нынешней валюты
 * `current` — назад по более новым сменам валюты. Слияние и его откат меняют валюту тем же
 * действием, что и товары (у записей одно время): тогда «было» — в прежней валюте, «стало» — в
 * новой. У изменения слитой сделки — null: её валюты лента не знает.
 */
export function currenciesAt(
  item: TimelineItem,
  items: readonly TimelineItem[],
  current: string | null,
): ChangeCurrencies {
  if (item.change && mergedFrom(item.change) !== null) return { before: null, after: null }
  let before = current
  let after = current
  for (const { occurredAt, change } of items) {
    // Записи — новые сверху, время — ISO в UTC: строки сравниваются как время.
    if (occurredAt < item.occurredAt) break
    if (change?.field !== 'currency' || mergedFrom(change) !== null) continue
    if (typeof change.before !== 'string') continue
    before = change.before
    if (occurredAt > item.occurredAt) after = change.before
  }
  return { before, after }
}

/** Строка изменения с пометкой «зі злитої угоди», если изменение — слитой сделки. */
export function withMergedMark(change: Change, text: ReactNode): ReactNode {
  if (mergedFrom(change) === null) return text
  return (
    <>
      {text} <MergedMark />
    </>
  )
}

function MergedMark() {
  const { t } = useTranslation('deal-card')
  return <span className="merge-mark">({t('changes.fromMerged')})</span>
}
