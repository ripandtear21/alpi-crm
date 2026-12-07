import type { DealLabelSummary } from '@alpi/shared'
import type { DragEvent, MouseEvent, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormat } from '../../format/format-provider.tsx'
import type { BoardDeal } from '../../routes/deals/deals-api.ts'
import { Badge } from '../../ui/badge.tsx'
import { Button } from '../../ui/button.tsx'
import { cx } from '../../ui/cx.ts'
import { Menu, type MenuItem } from '../../ui/menu.tsx'
import { LabelStripe } from '../deal-labels/label-stripe.tsx'
import './deal-card.css'

// Карточка сделки на канбане (тикет crm-deals/11; вид Pipedrive — тикет crm-pipedrive-look/10,
// docs/research/pipedrive-screens.md, §2.3). Сверху вниз: полоска меток (подсказка — названия),
// название (ссылка на карточку сделки, до 4 строк), организация, основной контакт, дата
// («Створено» или «Час оновлення» — по сортировке канбана), плашка «Виграно» / «Програно» у
// закрытой, сумма с валютой (у сделки без ответственного справа от неё — плашка
// «без відповідального»). Внизу слева — круг с инициалами ответственного (подсказка — имя) или
// кнопка «Взяти в роботу» на его месте (тикет crm-pipedrive-look/61), справа — метка следующей задачи (тикет
// crm-tasks/07: её передаёт канбан — ей нужны проект и пользователь) и меню действий — смена
// этапа, выигрыш, проигрыш: на телефоне перетаскивания нет, а с клавиатуры так удобнее.

/** Кнопки, ссылки и меню внутри карточки: их нажатие панель не открывает. */
const INTERACTIVE = 'a, button, input, select, textarea, [role="menu"], [role="menuitem"]'

/** Обычное нажатие: левая кнопка без Ctrl/⌘, Shift и Alt. */
const plainClick = (event: MouseEvent) =>
  event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey

/** Инициалы для круга ответственного: первые буквы первых двух слов имени, заглавные. */
function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => Array.from(word)[0]?.toUpperCase() ?? '')
    .join('')
}

/** Какую дату показывает карточка: «Створено» или «Час оновлення». */
export type DealCardDate = 'createdAt' | 'updatedAt'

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
  /** Справочник меток проекта (useDealLabels): по нему полоска меток сделки. */
  labels?: readonly DealLabelSummary[]
  /**
   * Дата на карточке: по умолчанию «Створено»; канбан с сортировкой по «Час оновлення»
   * показывает время обновления (решение владельца 2026-12-04, spec.md эпика).
   */
  date?: DealCardDate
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
  labels = [],
  date = 'createdAt',
}: DealCardProps) {
  const { t } = useTranslation('deals')
  const format = useFormat()
  const dateValue = deal[date]
  const ownerName = deal.ownerName ?? ''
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
      <LabelStripe labelIds={deal.labelIds} labels={labels} />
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
      {deal.organizationName !== null && (
        <span className="deal-card__meta deal-card__org" title={deal.organizationName}>
          {deal.organizationName}
        </span>
      )}
      {deal.contactName === null ? (
        <span className="deal-card__meta">{t('card.contactHidden')}</span>
      ) : (
        deal.contactName !== deal.title && (
          <span className="deal-card__meta">{deal.contactName}</span>
        )
      )}
      <span className="deal-card__meta deal-card__date">
        <span className="visually-hidden">{t(`card.date.${date}`)}: </span>
        <time dateTime={dateValue}>
          {date === 'updatedAt' ? format.formatDateTime(dateValue) : format.formatDate(dateValue)}
        </time>
      </span>
      {deal.status !== 'open' && (
        <Badge tone={deal.status === 'won' ? 'win' : 'danger'} className="deal-card__status">
          {deal.status === 'won' ? t('card.status.won') : t('card.status.lost')}
        </Badge>
      )}
      {/* Строка суммы есть у каждой карточки: у сделки без ответственного справа в ней плашка
          «без відповідального» (тикет crm-pipedrive-look/61) — карточка не выше остальных. Вид —
          как у Badge tone="ask"; у Badge нет подсказки, а обрезанной «…» плашке она нужна. */}
      <div className="deal-card__money">
        <span className="deal-card__amount">{format.formatMoney(deal.amount, deal.currency)}</span>
        {deal.ownerId === null && (
          <span className="ui-badge ui-badge--ask" title={t('card.noOwner')}>
            {t('card.noOwner')}
          </span>
        )}
      </div>
      <div className="deal-card__row">
        {deal.ownerId === null ? (
          onTake && (
            <Button size="sm" variant="secondary" className="deal-card__take" onClick={onTake}>
              {t('card.take')}
            </Button>
          )
        ) : (
          // Имя — для экранного диктора и e2e (acceptance.spec.ts читает `.deal-card__row
          // .deal-card__meta`), на экране — круг с инициалами и подсказка.
          <span className="deal-card__owner-ring" title={ownerName}>
            <span className="deal-card__initials" aria-hidden="true">
              {initials(ownerName) || '?'}
            </span>
            <span className="visually-hidden">{t('card.owner')}: </span>
            <span className="deal-card__meta visually-hidden">{ownerName}</span>
          </span>
        )}
        <span className="deal-card__end">
          <span className="deal-card__task" data-slot="next-task">
            {nextTask}
          </span>
          <Menu
            label={t('card.actions', { title: deal.title })}
            icon={<span aria-hidden="true">⋯</span>}
            items={actions}
            variant="quiet"
            size="sm"
            align="end"
          />
        </span>
      </div>
    </article>
  )
}
