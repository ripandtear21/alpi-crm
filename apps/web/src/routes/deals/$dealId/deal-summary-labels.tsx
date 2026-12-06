import { useQueryClient } from '@tanstack/react-query'
import { type KeyboardEvent, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useDealLabels } from '../../../components/deal-labels/deal-labels-api.tsx'
import { LabelChip } from '../../../components/deal-labels/label-chip.tsx'
import { LabelPicker } from '../../../components/deal-labels/label-picker.tsx'
import { labelsOf } from '../../../components/deal-labels/label-stripe.tsx'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import { Button } from '../../../ui/button.tsx'
import type { DealCard } from './deal-card-api.ts'
import type { DealCardModel } from './deal-card-page.tsx'
import './deal-summary-labels.css'

// Строка «Мітки» в «Підсумку» сделки (тикет crm-pipedrive-look/26; pipedrive-screens.md §3.3,
// «Добавить метки»): метки сделки чипами в порядке справочника, без меток — «Додати мітки».
// Кнопка открывает выбор меток тикета 01 (LabelPicker): каждый флажок — один запрос «поставить»
// или «снять» (`PUT` / `DELETE /v1/deals/:id/labels/:labelId`), 21-я метка — сообщение
// DEAL_LABEL_LIMIT_REACHED от сервера. Ответ — новые `labelIds` сделки: они встают в кэш
// карточки через `card.replace`, а он же перечитывает ленту (изменение меток пишется в историю,
// тикет 43) и зовёт `onChange` панели канбана — колонки перечитываются.
// Без права менять сделку (`rights.edit`: «угоди: змінювати» и охват) — только чипы.

export function DealSummaryLabels({ card }: { card: DealCardModel }) {
  const { t } = useTranslation('deal-card')
  const { t: tl } = useTranslation('deal-labels')
  const queryClient = useQueryClient()
  const { deal, projectId } = card
  const labels = useDealLabels(projectId)
  const [open, setOpen] = useState(false)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const pickerId = useId()

  if (labels.isPending) return <span className="deal-card__stub">…</span>
  if (labels.isError) return <span className="deal-card__stub">{tl('picker.failed')}</span>
  const chosen = labelsOf(deal.labelIds, labels.data)
  const chips =
    chosen.length > 0 ? (
      <ul className="deal-summary-labels__chips" aria-label={t('fields.labels')}>
        {chosen.map((label) => (
          <li key={label.id}>
            <LabelChip label={label} />
          </li>
        ))}
      </ul>
    ) : null

  if (!card.rights.edit) return chips ?? <span>{t('summary.empty')}</span>

  const close = () => {
    setOpen(false)
    toggleRef.current?.focus()
  }
  // Escape закрывает выбор, а не панель сделки канбана: она слушает Escape на документе и
  // пропускает уже обработанный (deal-panel.tsx, defaultPrevented).
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    close()
  }
  // Ответ меняет только метки: остальные поля — из кэша на момент ответа, а не из замыкания
  // на момент нажатия (два флажка в полёте не затирают друг друга).
  const setLabels = (labelIds: string[]) => {
    const latest = queryClient.getQueryData<DealCard>(projectQueryKey(projectId, 'deal', deal.id))
    card.replace({ ...(latest ?? deal), labelIds })
  }

  return (
    <div className="deal-summary-labels">
      {chips}
      <button
        ref={toggleRef}
        type="button"
        className="deal-summary-labels__toggle"
        aria-expanded={open}
        aria-controls={open ? pickerId : undefined}
        onClick={() => setOpen((current) => !current)}
      >
        {chosen.length > 0 ? t('summary.editLabels') : t('summary.addLabels')}
      </button>
      {open && (
        // biome-ignore lint/a11y/noStaticElementInteractions: Escape из любого поля выбора закрывает его, как у меню
        <div id={pickerId} className="deal-summary-labels__picker" onKeyDown={onKeyDown}>
          <LabelPicker
            projectId={projectId}
            permissions={card.permissions}
            dealId={deal.id}
            value={deal.labelIds}
            onChange={setLabels}
          />
          <Button size="sm" onClick={close}>
            {t('summary.labelsDone')}
          </Button>
        </div>
      )}
    </div>
  )
}
