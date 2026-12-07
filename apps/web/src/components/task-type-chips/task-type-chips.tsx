import type { TaskTypeIcon as IconKey } from '@alpi/shared'
import { type CSSProperties, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { Checkbox } from '../../ui/checkbox.tsx'
import { cx } from '../../ui/cx.ts'
import { TaskTypeIcon } from '../task-type-icon/task-type-icon.tsx'
import './task-type-chips.css'

// Чипы типов задач (тикет crm-pipedrive-look/35; docs/research/pipedrive-screens.md §5.1): кнопка
// «Усі» и чипы-значки типов с мультивыбором, как на панели задач Pipedrive. Сколько влезает в
// ширину ряда, но не больше MAX_CHIPS, — чипами, остальные — в «▾» со списком и флажками
// (spec эпика, «Задачи»; тикет crm-pipedrive-look/52). Ряд — на экранах «Задачі» (список и
// календарь); выбор складывается с периодом и меню «Фільтр».
//
// - Ширина ряда — clientWidth корня (ResizeObserver); чип и «▾» — квадраты CHIP_PX, их размер
//   задаёт отсюда переменная CSS, чтобы расчёт и вёрстка не разошлись.
// - Ряд ещё не размечен (ширина 0) — чипами столько, сколько позволяет MAX_CHIPS.
// - Список «▾» закрывается выбором, щелчком вне и Escape, как остальные списки экрана
//   (тикет crm-tasks/15); фокус возвращается на «▾». Escape отменяется: в окне (форма задачи)
//   он закрывает только список, а не окно (ui/dialog.tsx пропускает отменённый Escape).
// - Один тип (`single`, форма задачи, тикет crm-pipedrive-look/58; Pipedrive §5.3): без «Усі»,
//   щелчок выбирает тип, а не переключает; выбранный тип из «▾» встаёт последним чипом ряда,
//   чтобы выбор было видно. Подпись ряда — `legend`, с `legendClassName` она видна.

/** Тип задачи для чипа: что нужно ряду из справочника типов. */
export interface ChipType {
  id: string
  name: string
  icon: IconKey
}

export interface TaskTypeChipsProps {
  types: readonly ChipType[]
  /** Выбранные типы; пусто — «Усі». */
  value: readonly string[]
  onChange: (value: string[]) => void
  /** Один тип: без «Усі», щелчок выбирает тип (`value` — [id]). */
  single?: boolean
  /** Подпись ряда вместо «Типи задач». */
  legend?: string
  /** Класс видимой подписи; без него подпись только для читалки. */
  legendClassName?: string
}

/** Сторона чипа и кнопки «▾», px: 30, как остальные чипы панели задач (тикет crm-pipedrive-look/52). */
const CHIP_PX = 30
/** Зазор между кнопками ряда, px. */
const GAP_PX = 4

/** Больше типов чипами не показывается даже на широком экране: 22 значка одним рядом не читаются. */
export const MAX_CHIPS = 14

/** Сколько типов показать чипами при ширине ряда `width` и кнопке «Усі» шириной `allWidth`. */
export function visibleChipCount(count: number, width: number, allWidth: number): number {
  const limit = Math.min(count, MAX_CHIPS)
  if (width <= 0) return limit
  // Без «Усі» (ряд одного типа) зазора перед первым чипом нет.
  const room = width - (allWidth > 0 ? allWidth + GAP_PX : 0)
  const step = CHIP_PX + GAP_PX
  if (count <= MAX_CHIPS && count * step - GAP_PX <= room) return count
  // Не влезают все или их больше MAX_CHIPS — справа ещё «▾».
  return Math.max(0, Math.min(limit, Math.floor((room - CHIP_PX) / step)))
}

export function TaskTypeChips({
  types,
  value,
  onChange,
  single = false,
  legend,
  legendClassName,
}: TaskTypeChipsProps) {
  const { t } = useTranslation('tasks')
  const root = useRef<HTMLFieldSetElement>(null)
  const all = useRef<HTMLButtonElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const listId = useId()
  const [size, setSize] = useState({ width: 0, all: 0 })
  const [open, setOpen] = useState(false)

  useLayoutEffect(() => {
    const element = root.current
    if (!element) return
    const measure = () =>
      setSize({ width: element.clientWidth, all: all.current?.offsetWidth ?? 0 })
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [open])

  const shown = visibleChipCount(types.length, size.width, size.all)
  let visible = types.slice(0, shown)
  // Выбранный тип ряда одного типа не прячется в «▾»: он встаёт на место последнего чипа.
  const chosenHidden =
    single && shown > 0 ? types.slice(shown).find((type) => value.includes(type.id)) : undefined
  if (chosenHidden) visible = [...visible.slice(0, -1), chosenHidden]
  const hidden = types.filter((type) => !visible.includes(type))
  const hiddenSelected = hidden.filter((type) => value.includes(type.id)).length

  const toggle = (id: string) => {
    if (single) onChange([id])
    else onChange(value.includes(id) ? value.filter((item) => item !== id) : [...value, id])
  }

  const close = () => {
    setOpen(false)
    moreButton.current?.focus()
  }

  return (
    <fieldset
      ref={root}
      className="task-type-chips"
      style={{ '--chip': `${CHIP_PX}px`, '--chip-gap': `${GAP_PX}px` } as CSSProperties}
    >
      <legend className={legendClassName ?? 'visually-hidden'}>
        {legend ?? t('typeChips.label')}
      </legend>
      {!single && (
        <Button
          ref={all}
          size="sm"
          variant={value.length === 0 ? 'primary' : 'secondary'}
          aria-pressed={value.length === 0}
          onClick={() => onChange([])}
        >
          {t('typeChips.all')}
        </Button>
      )}
      {visible.map((type) => {
        const selected = value.includes(type.id)
        return (
          <button
            key={type.id}
            type="button"
            className={cx('task-type-chip', selected && 'task-type-chip--on')}
            aria-pressed={selected}
            aria-label={type.name}
            title={type.name}
            onClick={() => toggle(type.id)}
          >
            <TaskTypeIcon icon={type.icon} size={18} />
          </button>
        )
      })}
      {hidden.length > 0 && (
        <div className="task-type-chips__more">
          <button
            ref={moreButton}
            type="button"
            className={cx('task-type-chip', hiddenSelected > 0 && 'task-type-chip--on')}
            aria-expanded={open}
            aria-controls={listId}
            aria-label={
              hiddenSelected > 0
                ? t('typeChips.moreSelected', { count: hiddenSelected })
                : t('typeChips.more')
            }
            title={t('typeChips.more')}
            onClick={() => setOpen((current) => !current)}
          >
            <span aria-hidden="true">▾</span>
          </button>
          {open && (
            <fieldset
              id={listId}
              className="task-type-chips__list"
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return
                event.preventDefault()
                close()
              }}
            >
              <legend className="visually-hidden">{t('typeChips.more')}</legend>
              {hidden.map((type) => (
                <Checkbox
                  key={type.id}
                  label={
                    <span className="task-type-chips__option">
                      <TaskTypeIcon icon={type.icon} size={16} />
                      {type.name}
                    </span>
                  }
                  checked={value.includes(type.id)}
                  onChange={() => {
                    close()
                    toggle(type.id)
                  }}
                />
              ))}
            </fieldset>
          )}
        </div>
      )}
    </fieldset>
  )
}
