import {
  type KeyboardEvent,
  type ReactNode,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { Checkbox } from '../../ui/checkbox.tsx'
import { cx } from '../../ui/cx.ts'
import { SidePanel } from '../../ui/dialog.tsx'
import { Input } from '../../ui/field.tsx'
import { Tabs } from '../../ui/tabs.tsx'
import { dropColumn, moveColumn, toggleColumn } from './column-order.ts'
import './column-panel.css'

// Панель «Налаштування стовпців» (тикет crm-pipedrive-look/15, pipedrive-screens.md §2.4):
// шестерёнка в правом углу шапки таблицы открывает панель справа. Сверху поиск по названию
// колонки; «Видимі (N)» — флажки одним столбцом, порядок меняется перетаскиванием и с клавиатуры
// (кнопки «вище / нижче», Alt + ↑ / ↓ на флажке; новое место объявляет live-область);
// «Невидимі» — вкладки по типу записи: «Угода / Контакт / Організація» (и «Задача» на экране
// задач). Внизу, в прилипшем подвале окна (тикет crm-pipedrive-look/49), — «Стовпці за
// замовчуванням», «Скасувати», «Зберегти».
//
// Панель меняет только свой черновик: таблица и сохранённый выбор не трогаются до «Зберегти».
// Где хранить выбор, решает экран (stored-columns.ts, тикет crm-pipedrive-look/14).

/** Тип записи, к которому относится колонка: вкладка «Невидимі», где она лежит. */
export type ColumnGroup = 'task' | 'deal' | 'contact' | 'organization'

/** Порядок вкладок «Невидимі»; показываются только те, у которых есть колонки. */
export const COLUMN_GROUPS: readonly ColumnGroup[] = ['task', 'deal', 'contact', 'organization']

/** Колонка, которую можно показать. */
export interface ColumnOption {
  key: string
  /** Подпись — та же, что в шапке таблицы; по ней ищет поиск. */
  label: string
  group: ColumnGroup
}

export interface ColumnPanelProps {
  /** Все колонки экрана; порядок задаёт порядок во вкладках «Невидимі». */
  options: readonly ColumnOption[]
  /** Видимые колонки сейчас, по порядку. Ключи не из `options` пропускаются. */
  value: readonly string[]
  /** Колонки по умолчанию — их ставит «Стовпці за замовчуванням». */
  defaults: readonly string[]
  /**
   * «Зберегти»: видимые колонки по порядку панели; null — набор и порядок совпали с колонками по
   * умолчанию (экран сбрасывает выбор, а не запоминает копию). Закрывает панель экран.
   */
  onSave: (columns: string[] | null) => void
  /** «Скасувати», «✕», Esc: закрыть без изменений. */
  onClose: () => void
}

/** Какой элемент колонки получает фокус после перестановки с клавиатуры. */
type Control = 'check' | 'up' | 'down'

/** Панель «Налаштування стовпців» — боковая панель (SidePanel). Экран рендерит её, пока открыта. */
export function ColumnPanel({ options, value, defaults, onSave, onClose }: ColumnPanelProps) {
  const { t } = useTranslation('lists')
  const byKey = useMemo(() => new Map(options.map((option) => [option.key, option])), [options])
  // Только известные колонки, без повторов.
  const known = (keys: readonly string[]) => [...new Set(keys)].filter((key) => byKey.has(key))
  const [draft, setDraft] = useState(() => known(value))
  const [query, setQuery] = useState('')
  const [announcement, setAnnouncement] = useState('')
  const [dragged, setDragged] = useState<string | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const [tab, setTab] = useState<ColumnGroup | undefined>(undefined)
  const [focusAfter, setFocusAfter] = useState<{ key: string; control: Control } | null>(null)
  const visibleList = useRef<HTMLUListElement>(null)
  const visibleId = useId()
  const hiddenId = useId()

  // Перестановка с клавиатуры: пункт переехал в DOM, фокус возвращается на тот же элемент
  // колонки; кнопка стала недоступна (край списка) — на флажок.
  useLayoutEffect(() => {
    if (!focusAfter) return
    const item = [...(visibleList.current?.children ?? [])].find(
      (node): node is HTMLElement =>
        node instanceof HTMLElement && node.dataset.column === focusAfter.key,
    )
    const control = item?.querySelector<HTMLInputElement | HTMLButtonElement>(
      `[data-control="${focusAfter.control}"]`,
    )
    const target =
      control && !control.disabled ? control : item?.querySelector<HTMLElement>('input')
    target?.focus()
    setFocusAfter(null)
  }, [focusAfter])

  const label = (key: string) => byKey.get(key)?.label ?? key
  const needle = query.trim().toLocaleLowerCase()
  const matches = (option: ColumnOption) =>
    needle === '' || option.label.toLocaleLowerCase().includes(needle)
  const shown = draft.flatMap((key) => {
    const option = byKey.get(key)
    return option && matches(option) ? [option] : []
  })
  const invisible = options.filter((option) => !draft.includes(option.key))
  const groups = COLUMN_GROUPS.filter((group) => options.some((option) => option.group === group))
  const standard = known(defaults)
  const isStandard =
    draft.length === standard.length && draft.every((key, index) => key === standard[index])

  function reorder(next: string[], key: string, control?: Control) {
    if (next === draft) return
    setDraft(next)
    setAnnouncement(
      t('columnPanel.moved', {
        column: label(key),
        position: next.indexOf(key) + 1,
        total: next.length,
      }),
    )
    if (control) setFocusAfter({ key, control })
  }

  function onCheckKey(event: KeyboardEvent<HTMLInputElement>, key: string) {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
    event.preventDefault()
    reorder(moveColumn(draft, key, event.key === 'ArrowUp' ? -1 : 1), key, 'check')
  }

  function endDrag() {
    setDragged(null)
    setOver(null)
  }

  const hiddenItems = (items: readonly ColumnOption[], withGroup: boolean) =>
    items.map((option) => (
      <li key={option.key} className="column-panel__item">
        <Checkbox
          label={option.label}
          checked={false}
          onChange={() => setDraft((current) => toggleColumn(current, option.key))}
        />
        {withGroup && (
          <span className="column-panel__group">{t(`columnPanel.group.${option.group}`)}</span>
        )}
      </li>
    ))

  const foundHidden = invisible.filter(matches)

  return (
    <SidePanel
      open
      onClose={onClose}
      title={t('columnPanel.title')}
      className="column-panel"
      footer={
        <>
          <Button
            variant="quiet"
            className="ui-dialog__foot-start"
            onClick={() => setDraft(standard)}
          >
            {t('columnPanel.defaults')}
          </Button>
          <Button onClick={onClose}>{t('columnPanel.cancel')}</Button>
          <Button
            variant="primary"
            disabled={draft.length === 0}
            onClick={() => onSave(isStandard ? null : draft)}
          >
            {t('columnPanel.save')}
          </Button>
        </>
      }
    >
      <Input
        type="search"
        aria-label={t('columnPanel.search')}
        placeholder={t('columnPanel.search')}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />

      <section className="column-panel__section" aria-labelledby={visibleId}>
        <h3 id={visibleId} className="column-panel__heading">
          {t('columnPanel.visible', { count: draft.length })}
        </h3>
        <p className="column-panel__hint">{t('columnPanel.orderHint')}</p>
        <ul ref={visibleList} className="column-panel__list" aria-labelledby={visibleId}>
          {shown.map((option) => {
            const index = draft.indexOf(option.key)
            return (
              <li
                key={option.key}
                data-column={option.key}
                className={cx(
                  'column-panel__item',
                  'column-panel__item--visible',
                  dragged === option.key && 'is-dragged',
                  over === option.key && dragged !== option.key && 'is-over',
                )}
                draggable
                onDragStart={(event) => {
                  setDragged(option.key)
                  event.dataTransfer?.setData('text/plain', option.key)
                  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
                }}
                onDragOver={(event) => {
                  if (dragged === null) return
                  event.preventDefault()
                  setOver(option.key)
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  if (dragged !== null) reorder(dropColumn(draft, dragged, option.key), dragged)
                  endDrag()
                }}
                onDragEnd={endDrag}
              >
                <span className="column-panel__handle" aria-hidden="true">
                  ⋮⋮
                </span>
                <Checkbox
                  label={option.label}
                  checked
                  data-control="check"
                  onChange={() => setDraft((current) => toggleColumn(current, option.key))}
                  onKeyDown={(event) => onCheckKey(event, option.key)}
                />
                <span className="column-panel__moves">
                  <Button
                    size="sm"
                    variant="quiet"
                    icon
                    data-control="up"
                    aria-label={t('columnPanel.moveUp', { column: option.label })}
                    title={t('columnPanel.moveUp', { column: option.label })}
                    disabled={index === 0}
                    onClick={() => reorder(moveColumn(draft, option.key, -1), option.key, 'up')}
                  >
                    <span aria-hidden="true">↑</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="quiet"
                    icon
                    data-control="down"
                    aria-label={t('columnPanel.moveDown', { column: option.label })}
                    title={t('columnPanel.moveDown', { column: option.label })}
                    disabled={index === draft.length - 1}
                    onClick={() => reorder(moveColumn(draft, option.key, 1), option.key, 'down')}
                  >
                    <span aria-hidden="true">↓</span>
                  </Button>
                </span>
              </li>
            )
          })}
        </ul>
        <p className="visually-hidden" role="status">
          {announcement}
        </p>
      </section>

      <section className="column-panel__section" aria-labelledby={hiddenId}>
        <h3 id={hiddenId} className="column-panel__heading">
          {t('columnPanel.hidden')}
        </h3>
        {needle !== '' ? (
          foundHidden.length > 0 ? (
            <ul className="column-panel__list" aria-label={t('columnPanel.found')}>
              {hiddenItems(foundHidden, true)}
            </ul>
          ) : shown.length === 0 ? (
            <p className="column-panel__empty">{t('columnPanel.nothingFound')}</p>
          ) : null
        ) : (
          <Tabs
            label={t('columnPanel.hiddenTabs')}
            {...(tab ? { defaultValue: tab } : {})}
            onChange={(id) => setTab(id as ColumnGroup)}
            tabs={groups.map((group) => {
              const items = invisible.filter((option) => option.group === group)
              const name = t(`columnPanel.group.${group}`)
              return {
                id: group,
                label: name,
                content:
                  items.length > 0 ? (
                    <ul
                      className="column-panel__list"
                      aria-label={t('columnPanel.hiddenOf', { group: name })}
                    >
                      {hiddenItems(items, false)}
                    </ul>
                  ) : (
                    <p className="column-panel__empty">{t('columnPanel.allVisible')}</p>
                  ),
              }
            })}
          />
        )}
      </section>
    </SidePanel>
  )
}

/**
 * Таблица с шестерёнкой «Налаштування стовпців» в правом углу шапки. Кнопка стоит в DOM перед
 * таблицей (Tab доходит до неё раньше строк), на экране — в своей полосе справа от области
 * прокрутки: не уезжает при прокрутке таблицы вбок и не закрывает заголовки.
 */
export function ColumnTableFrame({
  onOpen,
  children,
}: {
  onOpen: () => void
  children: ReactNode
}) {
  const { t } = useTranslation('lists')
  return (
    <div className="column-frame">
      <Button
        variant="quiet"
        size="sm"
        icon
        className="column-frame__gear"
        aria-label={t('columnPanel.button')}
        title={t('columnPanel.button')}
        aria-haspopup="dialog"
        onClick={onOpen}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          aria-hidden="true"
          focusable="false"
        >
          <circle cx="8" cy="8" r="2" />
          <circle cx="8" cy="8" r="4.25" />
          <path d="M8 1.75v2M8 12.25v2M1.75 8h2M12.25 8h2M3.6 3.6 5 5M11 11l1.4 1.4M3.6 12.4 5 11M11 5l1.4-1.4" />
        </svg>
      </Button>
      {children}
    </div>
  )
}
