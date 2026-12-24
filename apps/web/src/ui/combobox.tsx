import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { cx } from './cx.ts'

export type ComboboxOption = { id: string; label: string; hint?: ReactNode }

type ComboboxProps = {
  label: string
  value: string
  onValueChange: (value: string) => void
  /** Подсказки к введённому тексту; фильтрует и загружает их вызывающий. */
  options: ComboboxOption[]
  onSelect: (option: ComboboxOption) => void
  placeholder?: string
  /** Текст, когда по введённому ничего нет. */
  emptyText?: string
  /** Ошибка поля: текст под ним, поле помечено неверным. */
  error?: string
  /** Подпись видна (по умолчанию) или только для читалки — например, поиск в шапке. */
  hideLabel?: boolean
  /**
   * Варианты известны заранее (справочник): список открывается и без текста — щелчком, фокусом
   * с клавиатуры, стрелкой. Полю с поиском на сервере не включать: без запроса показать нечего.
   */
  openOnFocus?: boolean
  /**
   * Варианты — записи с подсказкой (номер, email, состояние): в одну строку, на узком экране — в две,
   * подпись и под ней подсказка. Текст не переносится: части подсказки `ui-popup__cut` и начало
   * подписи обрезаются многоточием, `ui-popup__keep` и конец подписи видны. Для читалки всё целиком.
   */
  records?: boolean
  className?: string
}

/** Сколько знаков в конце подписи не обрезается. */
const LABEL_TAIL = 20

/**
 * Подпись записи: обрезается начало, а конец остаётся — по нему различаются «Ім'я Прізвище —
 * вебінар» и «Ім'я Прізвище — заявка з сайту». Делится по пробелу: читалка слова не разрывает.
 */
function RecordLabel({ label }: { label: string }) {
  const split = label.indexOf(' ', Math.max(1, label.length - LABEL_TAIL))
  const at = split === -1 ? label.length : split
  return (
    <span className="ui-popup__label">
      <span className="ui-popup__cut">{label.slice(0, at)}</span>
      {at < label.length && <span className="ui-popup__tail">{label.slice(at)}</span>}
    </span>
  )
}

/**
 * Поле поиска с подсказками (шаблон WAI-ARIA «combobox» со списком): фокус остаётся в поле,
 * стрелки двигают выделенную подсказку (aria-activedescendant), Enter выбирает, Esc закрывает.
 */
export function Combobox({
  label,
  value,
  onValueChange,
  options,
  onSelect,
  placeholder,
  emptyText,
  error,
  hideLabel = false,
  openOnFocus = false,
  records = false,
  className,
}: ComboboxProps) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  // Фокус потерял документ (другое окно или вкладка), а не поле: оно осталось activeElement.
  const documentLeft = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  const baseId = useId()
  const listId = `${baseId}-list`
  const errorId = `${baseId}-error`
  const optionId = (index: number) => `${baseId}-option-${index}`

  const showList = open && (value.trim() !== '' || (openOnFocus && options.length > 0))
  const activeOption = showList ? options[active] : undefined
  const activeId = activeOption ? optionId(active) : undefined
  // Место под список в теле окна (.ui-combobox__room) — с первого открытия и до конца жизни поля.
  // Высота списка меняется на каждой букве, а по нажатию рядом он исчезает: без постоянного места
  // тело окна прокручивалось бы туда и обратно и уводило кнопку из-под пальца до отпускания.
  const [roomKept, setRoomKept] = useState(false)
  if (showList && !roomKept) setRoomKept(true)

  // Список внизу тела окна уходит под подвал (тикет crm-pipedrive-look/81): при открытии один раз
  // прокручиваем тело к месту под него, а если не помещаются оба — чтобы осталось видно поле.
  // Только в окне: страницу под полем открытие списка не двигает. `?.` — в тестах без раскладки
  // scrollIntoView может не быть.
  useEffect(() => {
    if (!showList || !root.current?.closest('dialog')) return
    for (const part of ['.ui-combobox__room', 'input']) {
      root.current.querySelector(part)?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [showList])

  // Фокус остаётся в поле, поэтому к выделенному варианту браузер сам не докручивает ни длинный
  // список, ни тело окна.
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeId])

  /** Список без ввода: открывается с начала, без выделения, оставшегося с прошлого раза. */
  function openAll() {
    if (!openOnFocus || showList) return
    setOpen(true)
    setActive(-1)
  }

  function choose(option: ComboboxOption) {
    setOpen(false)
    setActive(-1)
    onSelect(option)
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (options.length === 0) return
      setOpen(true)
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((index) => (index + step + options.length) % options.length)
      return
    }
    if (event.key === 'Enter' && activeOption) {
      event.preventDefault()
      choose(activeOption)
      return
    }
    if (event.key === 'Enter' && openOnFocus && showList) {
      // Список открыт, но ничего не выделено: Enter относится к списку, форму не отправляет.
      event.preventDefault()
      return
    }
    if (event.key === 'Escape' && showList) {
      event.preventDefault()
      setOpen(false)
      setActive(-1)
    }
  }

  return (
    <div ref={root} className={cx('ui-combobox', records && 'ui-combobox--records', className)}>
      {roomKept && <div className="ui-combobox__room" aria-hidden="true" />}
      <label className="ui-field__label">
        <span className={hideLabel ? 'vh' : undefined}>{label}</span>
        <input
          type="search"
          role="combobox"
          className="ui-input"
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          aria-autocomplete="list"
          aria-expanded={showList}
          aria-controls={listId}
          aria-activedescendant={activeOption ? optionId(active) : undefined}
          {...(error ? { 'aria-invalid': true, 'aria-describedby': errorId } : {})}
          onChange={(event) => {
            onValueChange(event.target.value)
            setOpen(true)
            setActive(-1)
          }}
          onKeyDown={onKeyDown}
          onFocus={() => {
            // Фокус вернул браузер вместе с окном, а не пользователь: список закрыл бы соседние поля.
            if (!documentLeft.current) openAll()
          }}
          // Поле уже в фокусе, а список закрыт (Esc, выбор) — щелчок открывает его снова.
          onClick={openAll}
          onBlur={(event) => {
            documentLeft.current = document.activeElement === event.currentTarget
            setOpen(false)
          }}
        />
      </label>
      {error && (
        <span id={errorId} className="ui-field__error" role="alert">
          {error}
        </span>
      )}
      {showList && options.length > 0 && (
        <div
          id={listId}
          role="listbox"
          aria-label={label}
          className="ui-popup"
          // Без tabindex прокручиваемый список — сам остановка Tab: фокус ушёл бы на него, а он
          // по blur поля исчезает.
          tabIndex={-1}
          // Нажатие на отступ или полосу прокрутки списка не забирает фокус у поля и не закрывает список.
          onMouseDown={(event) => event.preventDefault()}
        >
          {options.map((option, index) => (
            <div
              key={option.id}
              id={optionId(index)}
              role="option"
              tabIndex={-1}
              aria-selected={index === active}
              className="ui-popup__item"
              // mousedown, а не click: поле не теряет фокус до выбора.
              onMouseDown={(event) => {
                event.preventDefault()
                choose(option)
              }}
            >
              {records ? <RecordLabel label={option.label} /> : option.label}
              {option.hint && <span className="ui-popup__hint">{option.hint}</span>}
            </div>
          ))}
        </div>
      )}
      {showList && options.length === 0 && emptyText && (
        <p className="ui-popup ui-popup__empty" role="status">
          {emptyText}
        </p>
      )}
    </div>
  )
}
