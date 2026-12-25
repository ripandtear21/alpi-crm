import { can, type DealLabelSummary, MAX_LABELS_PER_DEAL, type RolePermissions } from '@alpi/shared'
import { useQueryClient } from '@tanstack/react-query'
import { Fragment, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Checkbox } from '../../ui/checkbox.tsx'
import { Notice, Skeleton } from '../../ui/feedback.tsx'
import { Input } from '../../ui/field.tsx'
import { LABEL_LIMITS, useDealLabelErrorText } from './deal-label-errors.ts'
import {
  DealLabelsApiError,
  dealLabelsQueryKey,
  useDealLabels,
  useDealLabelsApi,
} from './deal-labels-api.tsx'
import { LabelChip } from './label-chip.tsx'
import { CHIPS_SHOWN, LabelChips } from './label-chips.tsx'
import { useLabelSearch } from './label-search.ts'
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
//   их отправит создание сделки (`POST /v1/deals` с `labelIds`); предел 100 меток — здесь же.
// - Без права менять (у сделки — «угоди: змінювати», до создания — «угоди: створювати») —
//   только чтение: выбранные метки чипами, без флажков и поиска. Охват роли проверяет сервер.
// - В справочнике до 1000 меток (тикет crm-fields/10): браузер не раскладывает строки списка вне
//   видимой части (content-visibility, deal-labels.css).
// LabelSelect ниже — тот же выбор до создания сделки, свёрнутый в поле формы (тикет 58).

const NO_LABELS: readonly DealLabelSummary[] = []
const labelName = (label: DealLabelSummary) => label.name

/**
 * По чему решать, можно ли выбирать метки: права роли или `allowed` — можно и без них: метки уйдут с
 * действием над готовой сделкой, и право на него проверит сервер (тикет crm-fields/12).
 */
type LabelRights = RolePermissions | 'allowed'

export function LabelPicker({
  projectId,
  permissions,
  dealId,
  value,
  onChange,
}: {
  projectId: string
  /** null — права ещё не прочитаны: только чтение. */
  permissions: LabelRights | null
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
  const { query, setQuery, found } = useLabelSearch(labels.data ?? NO_LABELS, labelName)
  // Флажки, запрос которых ещё идёт: id метки → состояние, которое запрошено.
  const [pending, setPending] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [error, setError] = useState<string | null>(null)
  const canChange =
    permissions === 'allowed' ||
    (permissions !== null && can(permissions, 'deals', dealId === null ? 'create' : 'edit'))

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
          <LabelChips labels={chosen} label={t('picker.label')} />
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
        setError(t('errors.DEAL_LABEL_LIMIT_REACHED', LABEL_LIMITS))
        return
      }
      const next = new Set(value)
      if (checked) next.add(labelId)
      else next.delete(labelId)
      onChange(all.filter((label) => next.has(label.id)).map((label) => label.id))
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

  const chosen = new Set(value)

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
                  checked={pending.get(label.id) ?? chosen.has(label.id)}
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

/**
 * Закрытый выбор меток до создания сделки (окно «Нова угода», тикет crm-pipedrive-look/58): поле
 * высотой с остальные поля формы, внутри — чипы выбранных меток; щелчок открывает под ним
 * LabelPicker в режиме «до создания сделки» (поиск и флажки). Список закрывается Escape (его
 * отменяем — окно вокруг остаётся открытым, ui/dialog.tsx) и щелчком вне; фокус — на поле.
 * Без права «угоди: створювати», пока справочник грузится или не загрузился — сам LabelPicker:
 * чипы для чтения, индикатор или сообщение.
 */
export function LabelSelect({
  projectId,
  permissions,
  labelledBy,
  describedBy,
  invalid,
  value,
  onChange,
}: {
  projectId: string
  permissions: LabelRights
  /** id видимой подписи поля: она начинает доступное имя кнопки. */
  labelledBy: string
  /** id ошибки поля. */
  describedBy?: string
  invalid?: boolean
  value: readonly string[]
  onChange: (labelIds: string[]) => void
}) {
  const { t } = useTranslation('deal-labels')
  const labels = useDealLabels(projectId)
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const control = useRef<HTMLButtonElement>(null)
  const popupId = useId()
  const valueId = useId()

  useEffect(() => {
    if (!open) return
    root.current?.querySelector<HTMLInputElement>('.deal-label-select__popup input')?.focus()
    // Список ниже поля может уйти под нижнюю панель окна «Нова угода» (тикет 66): прокручиваем
    // тело окна так, чтобы список был виден. Сразу и ещё раз в конце анимации появления
    // (.ui-popup, palette-in — scale от 0.96): пока она идёт, панель меньше, и тело окна не
    // докручивается до её низа на 7–8 px. `?.` — в jsdom тестов scrollIntoView нет.
    const popup = root.current?.querySelector<HTMLElement>('.deal-label-select__popup')
    const reveal = () => popup?.scrollIntoView?.({ block: 'nearest' })
    const revealAfterAnimation = (event: AnimationEvent) => {
      if (event.target === popup) reveal()
    }
    reveal()
    popup?.addEventListener('animationend', revealAfterAnimation)
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => {
      popup?.removeEventListener('animationend', revealAfterAnimation)
      document.removeEventListener('pointerdown', closeOutside)
    }
  }, [open])

  const picker = (
    <LabelPicker
      projectId={projectId}
      permissions={permissions}
      dealId={null}
      value={value}
      onChange={onChange}
    />
  )
  const canChoose = permissions === 'allowed' || can(permissions, 'deals', 'create')
  if (!canChoose || !labels.data) return picker
  const chosen = labelsOf(value, labels.data)

  const close = () => {
    setOpen(false)
    control.current?.focus()
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape из любого поля списка закрывает его, как у меню
    <div
      ref={root}
      className="deal-label-select"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open || event.defaultPrevented) return
        event.preventDefault()
        close()
      }}
    >
      <button
        ref={control}
        type="button"
        className="ui-select deal-label-select__control"
        aria-labelledby={`${labelledBy} ${valueId}`}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        aria-expanded={open}
        aria-controls={open ? popupId : undefined}
        onClick={() => setOpen((current) => !current)}
      >
        {/* Имя — подпись поля и видимый текст чипов (WCAG 2.5.3 «подпись в имени»): чипы
            разделены пробелом, чтобы названия в имени не слиплись. */}
        <span id={valueId} className="deal-label-select__value">
          {chosen.length === 0 ? (
            <span className="deal-label-select__empty">{t('picker.none')}</span>
          ) : (
            chosen.slice(0, CHIPS_SHOWN).map((label, index) => (
              <Fragment key={label.id}>
                {index > 0 && ' '}
                <LabelChip label={label} />
              </Fragment>
            ))
          )}
          {/* Раскрывать здесь нечего: поле — кнопка, а все выбранные отмечены в списке под ним. */}
          {chosen.length > CHIPS_SHOWN && (
            <span className="deal-label-select__empty">
              {' '}
              {t('chips.more', { n: chosen.length - CHIPS_SHOWN })}
            </span>
          )}
        </span>
      </button>
      {open && (
        <div id={popupId} className="ui-popup deal-label-select__popup">
          {picker}
        </div>
      )}
    </div>
  )
}
