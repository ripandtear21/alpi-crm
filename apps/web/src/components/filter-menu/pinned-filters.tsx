import type { SavedFilterResponse, SavedFilterType } from '@alpi/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { buttonClass } from '../../ui/button.tsx'
import { cx } from '../../ui/cx.ts'
import { Notice } from '../../ui/feedback.tsx'
import type { FilterMenuApi } from './filter-menu-api.ts'
import { filterMenuKeys } from './filter-menu-queries.ts'
import type { FilterSelection } from './selection.ts'
import './filter-menu.css'

// Строка закреплённых фильтров (тикет crm-filters/07; spec.md, «Меню «Фільтр»», канбан):
// закреплённые пользователем фильтры по его порядку. Порядок берётся из `GET /v1/filter-pins`
// (флаг `pinned` ответа `GET /v1/filters` порядка не несёт — там встроенные и алфавит).
// Нажатие выбирает фильтр, выбранный подсвечен (aria-pressed); перетаскивание или Ctrl +
// стрелка с клавиатуры меняет порядок — `PUT /v1/filter-pins/order`; отказ возвращает прежний.
// Клавиатура — панель инструментов (role="toolbar"): в порядке Tab одна кнопка, стрелки влево и
// вправо, Home и End двигают фокус. Подключает тикет 19.

export interface PinnedFiltersProps {
  api: FilterMenuApi
  projectId: string
  type: SavedFilterType
  selection: FilterSelection
  onSelect: (selection: FilterSelection) => void
}

/** Порядок `ids`, где `id` перенесён на место `target`. */
function moved(ids: readonly string[], id: string, target: number): string[] {
  const rest = ids.filter((other) => other !== id)
  rest.splice(Math.max(0, Math.min(target, rest.length)), 0, id)
  return rest
}

export function PinnedFilters({ api, projectId, type, selection, onSelect }: PinnedFiltersProps) {
  const { t } = useTranslation('filters')
  const queryClient = useQueryClient()
  const hintId = useId()
  const key = filterMenuKeys.pins(projectId, type)
  const pins = useQuery({ queryKey: key, queryFn: () => api.pins(projectId, type) })
  const [active, setActive] = useState<string | null>(null)
  const [dragged, setDragged] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [focusId, setFocusId] = useState<string | null>(null)
  const refs = useRef(new Map<string, HTMLButtonElement>())

  useEffect(() => {
    if (focusId === null) return
    refs.current.get(focusId)?.focus()
    setFocusId(null)
  }, [focusId])

  const list = pins.data ?? []
  const ids = list.map((filter) => filter.id)
  const selectedId = selection.kind === 'filter' ? selection.id : null
  const current = [active, selectedId].find((id) => id !== null && ids.includes(id)) ?? ids[0]

  async function reorder(order: string[]) {
    if (order.join() === ids.join()) return
    const previous = list
    const byId = new Map(list.map((filter) => [filter.id, filter]))
    setFailed(false)
    queryClient.setQueryData<SavedFilterResponse[]>(
      key,
      order.flatMap((id) => byId.get(id) ?? []),
    )
    try {
      queryClient.setQueryData(key, await api.reorderPins(projectId, type, order))
    } catch {
      queryClient.setQueryData(key, previous)
      setFailed(true)
    }
    // Порядок закреплённых виден и в меню: его список обновится при следующем открытии.
    void queryClient.invalidateQueries({ queryKey: filterMenuKeys.filters(projectId, type) })
  }

  function onKeyDown(event: KeyboardEvent, id: string) {
    const index = ids.indexOf(id)
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (step !== 0 && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      setActive(id)
      setFocusId(id)
      void reorder(moved(ids, id, index + step))
      return
    }
    const targets: Record<string, number> = {
      ArrowRight: (index + 1) % ids.length,
      ArrowLeft: (index - 1 + ids.length) % ids.length,
      Home: 0,
      End: ids.length - 1,
    }
    const target = targets[event.key]
    const next = target === undefined ? undefined : ids[target]
    if (next === undefined) return
    event.preventDefault()
    setActive(next)
    refs.current.get(next)?.focus()
  }

  if (list.length === 0 && !failed) return null

  return (
    <div className="pinned-filters-bar">
      <div
        role="toolbar"
        aria-label={t('pinned.label')}
        aria-describedby={hintId}
        className="pinned-filters"
      >
        {list.map((filter) => (
          <button
            key={filter.id}
            ref={(element) => {
              if (element) refs.current.set(filter.id, element)
              else refs.current.delete(filter.id)
            }}
            type="button"
            draggable
            aria-pressed={filter.id === selectedId}
            aria-keyshortcuts="Control+ArrowLeft Control+ArrowRight"
            tabIndex={filter.id === current ? 0 : -1}
            className={cx(
              buttonClass({ variant: 'quiet', size: 'sm' }),
              'pinned-filters__item',
              dragged === filter.id && 'pinned-filters__item--dragging',
            )}
            onClick={() => {
              setActive(filter.id)
              onSelect({ kind: 'filter', id: filter.id })
            }}
            onKeyDown={(event) => onKeyDown(event, filter.id)}
            onDragStart={(event) => {
              event.dataTransfer?.setData('text/plain', filter.id)
              setDragged(filter.id)
            }}
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault()
              const id = dragged ?? event.dataTransfer?.getData('text/plain') ?? null
              setDragged(null)
              if (id && ids.includes(id)) void reorder(moved(ids, id, ids.indexOf(filter.id)))
            }}
            onDragEnd={() => setDragged(null)}
          >
            {filter.name}
          </button>
        ))}
      </div>
      <span id={hintId} className="visually-hidden">
        {t('pinned.hint')}
      </span>
      {failed && <Notice kind="alert">{t('pinned.failed')}</Notice>}
    </div>
  )
}
