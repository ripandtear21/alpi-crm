import type { DragEvent, MouseEvent, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormat } from '../../format/format-provider.tsx'
import type { BoardDeal } from '../../routes/deals/deals-api.ts'
import { Badge } from '../../ui/badge.tsx'
import { Button } from '../../ui/button.tsx'
import { cx } from '../../ui/cx.ts'
import { Menu, type MenuItem } from '../../ui/menu.tsx'
import './deal-card.css'

// Карточка сделки на канбане (тикет crm-deals/11): название (ссылка на карточку сделки),
// основной контакт, сумма с валютой, ответственный или «без відповідального» с кнопкой
// «Взяти в роботу», метка следующей задачи (тикет crm-tasks/07: её передаёт канбан — ей нужны
// проект и пользователь) и меню действий — смена этапа, выигрыш, проигрыш: на телефоне
// перетаскивания нет, а с клавиатуры так удобнее.

/** Кнопки, ссылки и меню внутри карточки: их нажатие панель не открывает. */
const INTERACTIVE = 'a, button, input, select, textarea, [role="menu"], [role="menuitem"]'

/** Обычное нажатие: левая кнопка без Ctrl/⌘, Shift и Alt. */
const plainClick = (event: MouseEvent) =>
  event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey

export interface DealCardProps {
  deal: BoardDeal
  /** Адрес карточки сделки — с кодом проекта (`/p/<код>/deals/<id>`). */
  href: string
  /** Карточку можно перетащить (на телефоне — нет). */
  draggable: boolean
  /** Карточку сейчас тащат: на её месте — пустая рамка. */
  dragging?: boolean
  onDragStart?: () => void
  onDragEnd?: () => void
  actions: MenuItem[]
  /** «Взяти в роботу» — только у сделки без ответственного. */
  onTake?: () => void
  /** Метка следующей задачи (components/next-task) — в слот `next-task`. */
  nextTask?: ReactNode
  /**
   * Открыть сделку в боковой панели канбана (тикет crm-pipedrive-look/09): обычное нажатие на
   * карточку или заголовок. Ctrl/⌘, Shift и средняя кнопка — как у ссылки (новая вкладка).
   */
  onOpen?: () => void
  /** Сделка открыта в панели: акцентная рамка, `aria-current`. */
  active?: boolean
}

export function DealCard({
  deal,
  href,
  draggable,
  dragging = false,
  onDragStart,
  onDragEnd,
  actions,
  onTake,
  nextTask,
  onOpen,
  active = false,
}: DealCardProps) {
  const { t } = useTranslation('deals')
  const format = useFormat()
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: с клавиатуры сделку открывает заголовок-ссылка
    <article
      className={cx(
        'deal-card',
        draggable && 'deal-card--draggable',
        dragging && 'deal-card--dragging',
        onOpen && 'deal-card--opens',
        active && 'deal-card--active',
      )}
      aria-label={deal.title}
      aria-current={active || undefined}
      // Нажатие на свободное место карточки — то же, что на заголовок. С клавиатуры карточку
      // открывает заголовок-ссылка, поэтому у самой карточки обработчика клавиш нет.
      onClick={(event: MouseEvent) => {
        if (!onOpen || event.defaultPrevented || !plainClick(event)) return
        if (event.target instanceof Element && event.target.closest(INTERACTIVE)) return
        onOpen()
      }}
      draggable={draggable || undefined}
      onDragStart={(event: DragEvent) => {
        // В happy-dom и старых браузерах dataTransfer может не быть: id хранит сам канбан.
        event.dataTransfer?.setData('text/plain', deal.id)
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
        onDragStart?.()
      }}
      onDragEnd={onDragEnd}
    >
      <a
        className="deal-card__title"
        href={href}
        draggable={false}
        onClick={(event) => {
          // Ctrl/⌘, Shift, Alt и не левая кнопка — браузер открывает ссылку как обычно.
          if (!onOpen || !plainClick(event)) return
          event.preventDefault()
          onOpen()
        }}
      >
        {deal.title}
      </a>
      {deal.contactName === null ? (
        <span className="deal-card__meta">{t('card.contactHidden')}</span>
      ) : (
        deal.contactName !== deal.title && (
          <span className="deal-card__meta">{deal.contactName}</span>
        )
      )}
      <div className="deal-card__row">
        <span className="deal-card__amount">{format.formatMoney(deal.amount, deal.currency)}</span>
        <span className="deal-card__task" data-slot="next-task">
          {nextTask}
        </span>
      </div>
      <div className="deal-card__row">
        {deal.ownerId === null ? (
          <span className="deal-card__queue">
            <Badge tone="ask">{t('card.noOwner')}</Badge>
            {onTake && (
              <Button size="sm" variant="secondary" onClick={onTake}>
                {t('card.take')}
              </Button>
            )}
          </span>
        ) : (
          <span className="deal-card__meta">{deal.ownerName}</span>
        )}
        <Menu
          label={t('card.actions', { title: deal.title })}
          icon={<span aria-hidden="true">⋯</span>}
          items={actions}
          variant="quiet"
          size="sm"
          align="end"
        />
      </div>
    </article>
  )
}
