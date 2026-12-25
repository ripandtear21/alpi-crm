import type { UnacceptedValue } from '@alpi/shared'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Format } from '../../format/format.ts'
import { useFormat } from '../../format/format-provider.tsx'
import { Button } from '../../ui/button.tsx'
import { ExternalLink, httpsUrl } from '../../ui/external-link.tsx'
import { useFieldLocale } from '../custom-fields/field-editor.tsx'
import { type Unaccepted, type UnacceptedEntity, useUnaccepted } from './from-pipedrive-api.tsx'
import './from-pipedrive.css'

// Блок «Из Pipedrive» (тикет crm-pipedrive-sync/45): строка на каждое значение, которое CRM не приняла, —
// название поля, исходное значение и причина словами. Только показ. Заголовок и рамка — свои у каждой
// карточки (сделка сворачивает блок, у контакта в нём ещё метки и мессенджеры), список — один.

/** Знаков длинного значения до «Показати повністю». */
const LONG_VALUE = 300

export function UnacceptedList({ of: { items, failed } }: { of: Unaccepted }) {
  const { t } = useTranslation('from-pipedrive')
  if (failed) return <p className="unaccepted__hint">{t('failed')}</p>
  if (items.length === 0) return null
  return (
    <>
      <p className="unaccepted__hint">{t('hint')}</p>
      <dl className="unaccepted">
        {items.map((item) => (
          <Row key={JSON.stringify(item)} item={item} />
        ))}
      </dl>
    </>
  )
}

/** Блок карточки организации (`record-card__block`) и формы задачи; нечего показать — его нет. */
export function FromPipedriveSection({
  projectId,
  entity,
  id,
  className,
  headingClassName,
  heading: Heading,
}: {
  projectId: string
  entity: UnacceptedEntity
  id: string
  className: string
  headingClassName: string
  heading: 'h2' | 'h3'
}) {
  const { t } = useTranslation('from-pipedrive')
  const headingId = useId()
  const left = useUnaccepted(projectId, entity, id)
  if (left.none) return null
  return (
    <section className={className} aria-labelledby={headingId}>
      <Heading id={headingId} className={headingClassName}>
        {t('title')}
      </Heading>
      <UnacceptedList of={left} />
    </section>
  )
}

function Row({ item }: { item: UnacceptedValue }) {
  const { t } = useTranslation('from-pipedrive')
  const format = useFormat()
  const locale = useFieldLocale()
  const ownName = locale === 'ru' ? (item.nameRu ?? item.name) : item.name
  const title =
    item.field !== null
      ? t(`fields.${item.field}`)
      : item.kind === 'file'
        ? t('file')
        : (ownName ?? t('unknownField'))
  const about = [
    item.kind === 'product' ? item.name : null,
    item.key,
    item.label,
    item.size === null ? null : sizeText(item.size, format, t),
  ].filter((part) => part !== null)
  return (
    <div className="unaccepted__row">
      <dt>{title}</dt>
      <dd>
        <Value item={item} />
        {about.length > 0 && <p className="unaccepted__about">{about.join(' · ')}</p>}
        <p className="unaccepted__reason">{t(`reasons.${item.reason}`)}</p>
      </dd>
    </div>
  )
}

function Value({ item }: { item: UnacceptedValue }) {
  const { t } = useTranslation('from-pipedrive')
  const format = useFormat()
  const [open, setOpen] = useState(false)
  if (item.kind === 'file') {
    const link = httpsUrl(item.url)
    const name = item.name ?? t('none')
    return link ? <ExternalLink href={link.href}>{name}</ExternalLink> : <span>{name}</span>
  }
  // Отключённая строка: значения нет, всё сказано причиной.
  if (item.field === 'is_enabled') return null
  if (item.value === null) return <span>{t('none')}</span>
  const text =
    item.field === 'add_time' && ISO_MOMENT.test(item.value)
      ? format.formatDateTime(item.value)
      : item.value
  if (text.length <= LONG_VALUE) return <span className="unaccepted__value">{text}</span>
  return (
    <>
      <span className="unaccepted__value">{open ? text : `${text.slice(0, LONG_VALUE)}…`}</span>{' '}
      <Button size="sm" variant="quiet" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t(open ? 'less' : 'more')}
      </Button>
    </>
  )
}

const ISO_MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/

function sizeText(
  bytes: number,
  format: Format,
  t: (key: 'size' | 'sizeSmall', values: { size: string }) => string,
): string {
  const mega = bytes >= 1024 * 1024
  const size = format.formatNumber(bytes / (mega ? 1024 * 1024 : 1024), {
    maximumFractionDigits: 1,
  })
  return t(mega ? 'size' : 'sizeSmall', { size })
}
