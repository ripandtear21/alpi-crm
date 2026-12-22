import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { type RecordNameSource, useRecordNames } from '../../../components/timeline/record-name.tsx'
import type { TimelineItem } from '../../../components/timeline/timeline-api.ts'

// Смена организации в ленте контакта (тикет crm-pipedrive-look/70): названием, если организация
// открыта тому, кто смотрит (components/timeline/record-name.tsx, общее с историей сделки); иначе
// «інша організація».

type Change = NonNullable<TimelineItem['change']>

/** Описание смены организации; другое поле — null, и лента показывает строку по-своему. */
export function useDescribeOrganizationChange(
  source: RecordNameSource,
): (change: Change) => ReactNode | null {
  const { t } = useTranslation('timeline')
  const recordName = useRecordNames(source)
  return ({ field, before, after }) => {
    if (field !== 'organizationId') return null
    const shown = (id: unknown) =>
      typeof id === 'string' && id !== ''
        ? recordName('organization', id, t('values.organization'))
        : '—'
    return (
      <>
        {t('fields.organizationId')}: <b>{shown(before)}</b> → <b>{shown(after)}</b>
      </>
    )
  }
}
