import { can, type RolePermissions } from '@alpi/shared'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Checkbox } from '../../ui/checkbox.tsx'
import { Notice, Skeleton } from '../../ui/feedback.tsx'
import { Input } from '../../ui/field.tsx'
import { useDealLabelErrorText } from './deal-label-errors.ts'
import {
  DealLabelsApiError,
  dealLabelsQueryKey,
  MAX_LABELS_PER_DEAL,
  useDealLabels,
  useDealLabelsApi,
} from './deal-labels-api.tsx'
import { LabelChip } from './label-chip.tsx'
import { labelsOf } from './label-stripe.tsx'
import './deal-labels.css'

// Выбор меток сделки (тикет crm-pipedrive-look/01; «Підсумок» — тикет 26, окно «Нова угода» —
// тикет 22): метки проекта с флажками и поиском по части названия.
// - Метки сделки (`dealId` задан): каждое изменение флажка — отдельный запрос «поставить»
//   (`PUT /v1/deals/:id/labels/:labelId`) или «снять» (`DELETE …`), без замены набора (контракт
//   тикета 42). До ответа флажок показывает новое состояние и не нажимается; ответ — новые
//   `labelIds` сделки в onChange; отказ возвращает флажок и показывает сообщение. Метки уже нет
//   в справочнике (404 LABEL_NOT_FOUND) — справочник перечитывается.
// - До создания сделки (`dealId` — null): выбранные `labelIds` уходят в onChange без запросов,
//   их отправит создание сделки (`POST /v1/deals` с `labelIds`); предел 20 меток — здесь же.
// - Без права менять (у сделки — «угоди: змінювати», до создания — «угоди: створювати») —
//   только чтение: выбранные метки чипами, без флажков и поиска. Охват роли проверяет сервер.

export function LabelPicker({
  projectId,
  permissions,
  dealId,
  value,
  onChange,
}: {
  projectId: string
  permissions: RolePermissions
  /** Сделка, чьи метки меняются; null — сделки ещё нет, выбор без запросов. */
  dealId: string | null
  /** id меток сделки (или выбранных до создания). */
  value: readonly string[]
  onChange: (labelIds: string[]) => void
}) {
  const { t } = useTranslation('deal-labels')
  const api = useDealLabelsApi()
  const queryClient = useQueryClient()
  const errorText = useDealLabelErrorText()
  const labels = useDealLabels(projectId)
  const [query, setQuery] = useState('')
  // Флажки, запрос которых ещё идёт: id метки → состояние, которое запрошено.
  const [pending, setPending] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [error, setError] = useState<string | null>(null)
  const canChange = can(permissions, 'deals', dealId === null ? 'create' : 'edit')

  if (labels.isPending) return <Skeleton lines={3} label={t('picker.loading')} />
  if (labels.isError) return <Notice kind="alert">{t('picker.failed')}</Notice>
  const all = labels.data

  if (!canChange) {
    const chosen = labelsOf(value, all)
    return (
      <div className="deal-label-picker">
        {chosen.length === 0 ? (
          <p className="deal-label-picker__empty">{t('picker.none')}</p>
        ) : (
          <ul className="deal-label-picker__chips" aria-label={t('picker.label')}>
            {chosen.map((label) => (
              <li key={label.id}>
                <LabelChip label={label} />
              </li>
            ))}
          </ul>
        )}
      </div>
    )
  }

  const settle = (labelId: string) =>
    setPending((current) => {
      const next = new Map(current)
      next.delete(labelId)
      return next
    })

  const toggle = (labelId: string, checked: boolean) => {
    setError(null)
    if (dealId === null) {
      if (checked && value.length >= MAX_LABELS_PER_DEAL) {
        setError(t('errors.DEAL_LABEL_LIMIT_REACHED'))
        return
      }
      const chosen = new Set(value)
      if (checked) chosen.add(labelId)
      else chosen.delete(labelId)
      onChange(all.filter((label) => chosen.has(label.id)).map((label) => label.id))
      return
    }
    setPending((current) => new Map(current).set(labelId, checked))
    const request = checked ? api.addToDeal : api.removeFromDeal
    request(projectId, dealId, labelId)
      .then((deal) => onChange(deal.labelIds))
      .catch((failure: unknown) => {
        setError(errorText(failure))
        if (failure instanceof DealLabelsApiError && failure.code === 'LABEL_NOT_FOUND') {
          void queryClient.invalidateQueries({ queryKey: dealLabelsQueryKey(projectId) })
        }
      })
      .finally(() => settle(labelId))
  }

  const needle = query.trim().toLocaleLowerCase()
  const found = needle
    ? all.filter((label) => label.name.toLocaleLowerCase().includes(needle))
    : all

  return (
    <div className="deal-label-picker">
      {all.length === 0 ? (
        <p className="deal-label-picker__empty">{t('picker.noLabels')}</p>
      ) : (
        <>
          <Input
            type="search"
            size="sm"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            aria-label={t('picker.search')}
            placeholder={t('picker.search')}
          />
          {found.length === 0 ? (
            <p className="deal-label-picker__empty">{t('picker.nothingFound')}</p>
          ) : (
            <fieldset className="deal-label-picker__list">
              <legend className="visually-hidden">{t('picker.label')}</legend>
              {found.map((label) => (
                <Checkbox
                  key={label.id}
                  label={<LabelChip label={label} variant="dot" />}
                  checked={pending.get(label.id) ?? value.includes(label.id)}
                  disabled={pending.has(label.id)}
                  onChange={(event) => toggle(label.id, event.currentTarget.checked)}
                />
              ))}
            </fieldset>
          )}
        </>
      )}
      {error ? <Notice kind="alert">{error}</Notice> : null}
    </div>
  )
}
