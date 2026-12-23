import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Combobox, type ComboboxOption } from '../../ui/combobox.tsx'
import { SEARCH_MIN_LENGTH } from '../search-bar/search-api.ts'
import type { TaskLinkKind, TaskLinkRef } from './tasks-api.ts'
import { useTasksApi } from './tasks-api-context.tsx'

// Привязка задачи к сделке, людям или организации: выбранные — плашками с кнопкой «Прибрати»,
// добавить — поиск, как в строке поиска шапки (`/v1/search`, охват роли держит сервер).
// Сделка и организация — одна, людей — несколько.

/** Пауза перед поиском: не запрос на каждую букву (как у участников сделки). */
const SEARCH_DELAY_MS = 250

export function LinkField({
  projectId,
  kind,
  legend,
  searchLabel,
  items,
  multiple,
  onChange,
}: {
  projectId: string
  kind: TaskLinkKind
  legend: string
  searchLabel: string
  items: TaskLinkRef[]
  multiple: boolean
  onChange: (items: TaskLinkRef[]) => void
}) {
  const { t } = useTranslation('tasks')
  const api = useTasksApi()
  const [query, setQuery] = useState('')
  /** Последний ответ и текст, на который он пришёл; null — ответа ещё нет. */
  const [found, setFound] = useState<{ text: string; items: TaskLinkRef[] } | null>(null)
  /** Сервер ответил на то, что введено сейчас: до этого «ничего не найдено» говорить рано. */
  const answered = found?.text === query.trim()

  useEffect(() => {
    const text = query.trim()
    if (text.length < SEARCH_MIN_LENGTH) {
      setFound(null)
      return
    }
    let stale = false
    const timer = setTimeout(() => {
      api.search(projectId, kind, text).then(
        (result) => {
          if (!stale) setFound({ text, items: result })
        },
        () => {
          if (!stale) setFound(null)
        },
      )
    }, SEARCH_DELAY_MS)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [api, projectId, kind, query])

  const chosen = new Set(items.map((item) => item.id))
  const options: ComboboxOption[] = (found?.items ?? [])
    .filter((item) => !chosen.has(item.id))
    .map((item) => ({ id: item.id, label: item.name ?? t('form.hidden') }))

  const pick = (option: ComboboxOption) => {
    setQuery('')
    setFound(null)
    const item = { id: option.id, name: option.label }
    onChange(multiple ? [...items, item] : [item])
  }

  return (
    <fieldset className="task-form__links">
      <legend className="task-form__label">{legend}</legend>
      {items.length > 0 && (
        <ul className="task-form__chips">
          {items.map((item) => {
            const name = item.name ?? t('form.hidden')
            return (
              <li key={item.id} className="task-form__chip">
                <span>{name}</span>
                <button
                  type="button"
                  className="task-form__chip-remove"
                  aria-label={t('form.remove', { name })}
                  onClick={() => onChange(items.filter((other) => other.id !== item.id))}
                >
                  ×
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {(multiple || items.length === 0) && (
        <Combobox
          label={searchLabel}
          hideLabel
          value={query}
          onValueChange={setQuery}
          options={options}
          onSelect={pick}
          {...(answered ? { emptyText: t('form.searchEmpty') } : {})}
        />
      )}
    </fieldset>
  )
}
