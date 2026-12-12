import { createContext, type ReactNode, use, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge } from '../../ui/badge.tsx'
import { Button } from '../../ui/button.tsx'
import { Combobox } from '../../ui/combobox.tsx'
import { SEARCH_MIN_LENGTH } from '../search-bar/search-api.ts'
import type { FilterMenuApi, RecordHit, RecordKind } from './filter-menu-api.ts'

// Значение условия-ссылки на запись (тикет crm-filters/32): организация, контакт, сделка
// выбираются поиском по названию (быстрый поиск `GET /v1/search`, от 2 символов, охват — как у
// строки поиска в шапке), а не вводом id. Выбранные записи показаны названиями (запрос записи
// по id); запись удалена или не видна — «запис недоступний». Клиент API и проект дают экраны
// провайдером RecordLookupProvider: строка условия глубоко в меню «Фільтр» и редакторе.

/** Пауза перед поиском: не запрос на каждую букву. */
const SEARCH_DELAY_MS = 250

interface RecordLookup {
  api: Pick<FilterMenuApi, 'searchRecords' | 'recordLabel'>
  projectId: string
}

const RecordLookupContext = createContext<RecordLookup | null>(null)

/** Поиск записей для условий-ссылок экрана: клиент меню «Фільтр» и текущий проект. */
export function RecordLookupProvider({
  api,
  projectId,
  children,
}: RecordLookup & { children: ReactNode }) {
  const value = useMemo(() => ({ api, projectId }), [api, projectId])
  return <RecordLookupContext value={value}>{children}</RecordLookupContext>
}

/**
 * Вид записи условия по последней части имени поля (`deal.organization` — организация); поле
 * не ссылается на запись — null.
 */
export function recordKindOf(field: string): RecordKind | null {
  const last = field.split('.').at(-1)
  return last === 'organization' || last === 'contact' || last === 'deal' ? last : null
}

/** Выбранное значение-чип: значение условия и его подпись. */
export interface ValueChip {
  value: string
  label: string
}

/**
 * Чипы выбранных значений условия (тикет crm-pipedrive-look/65): у каждого × «Прибрати «…»»;
 * общие у записей (RecordPicker) и списков строки условия. Только чтение — без ×.
 */
export function ValueChips({
  items,
  label,
  disabled,
  onRemove,
}: {
  items: readonly ValueChip[]
  /** Имя группы чипов для чтения с экрана. */
  label: string
  disabled: boolean
  onRemove: (value: string) => void
}): ReactNode {
  const { t } = useTranslation('filters')
  if (items.length === 0) return null
  return (
    // biome-ignore lint/a11y/useSemanticElements: группа выбранных значений, не поле формы
    <div className="value-chips" role="group" aria-label={label}>
      {items.map((item) => (
        <Badge key={item.value} className="value-chips__chip">
          {item.label}
          {!disabled && (
            <Button
              size="sm"
              variant="quiet"
              icon
              className="value-chips__remove"
              aria-label={t('record.remove', { name: item.label })}
              onClick={() => onRemove(item.value)}
            >
              ×
            </Button>
          )}
        </Badge>
      ))}
    </div>
  )
}

export function RecordPicker({
  kind,
  value,
  multiple,
  disabled,
  onChange,
}: {
  kind: RecordKind
  value: unknown
  /** «одне з» / «жодне з»: несколько записей. */
  multiple: boolean
  disabled: boolean
  onChange: (value: string | string[] | undefined) => void
}) {
  const { t } = useTranslation('filters')
  const lookup = use(RecordLookupContext)
  const ids = Array.isArray(value)
    ? value.map(String)
    : typeof value === 'string' && value !== ''
      ? [value]
      : []
  // Названия выбранных записей: строка — название, null — запись недоступна.
  const [labels, setLabels] = useState<ReadonlyMap<string, string | null>>(new Map())
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<{ text: string; hits: RecordHit[] } | null>(null)

  const unknownKey = ids.filter((id) => !labels.has(id)).join(',')
  useEffect(() => {
    if (unknownKey === '') return
    const wanted = unknownKey.split(',')
    let stale = false
    void Promise.all(
      wanted.map((id) =>
        lookup
          ? lookup.api.recordLabel(lookup.projectId, kind, id).catch(() => null)
          : Promise.resolve(null),
      ),
    ).then((names) => {
      if (stale) return
      setLabels((current) => {
        const next = new Map(current)
        for (const [index, id] of wanted.entries()) next.set(id, names[index] ?? null)
        return next
      })
    })
    return () => {
      stale = true
    }
  }, [lookup, kind, unknownKey])

  const text = query.trim()
  useEffect(() => {
    if (!lookup || text.length < SEARCH_MIN_LENGTH) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      lookup.api.searchRecords(lookup.projectId, kind, text, controller.signal).then(
        (hits) => {
          if (!controller.signal.aborted) setFound({ text, hits })
        },
        () => {
          if (!controller.signal.aborted) setFound({ text, hits: [] })
        },
      )
    }, SEARCH_DELAY_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [lookup, kind, text])

  // Без провайдера искать не по чему: подсказок нет, как у пустого ответа.
  const ready = !lookup || found?.text === text
  const hits = ready ? (found?.hits ?? []).filter((hit) => !ids.includes(hit.id)) : []
  const emptyText =
    text.length < SEARCH_MIN_LENGTH
      ? t('record.minLength')
      : ready
        ? t('record.notFound')
        : t('record.searching')

  const nameOf = (id: string) => {
    const label = labels.get(id)
    return label === undefined ? t('record.loading') : (label ?? t('record.unavailable'))
  }

  function choose(hit: RecordHit) {
    setLabels((current) => new Map(current).set(hit.id, hit.label))
    setQuery('')
    onChange(multiple ? [...ids, hit.id] : hit.id)
  }

  function remove(id: string) {
    const rest = ids.filter((other) => other !== id)
    onChange(multiple && rest.length > 0 ? rest : undefined)
  }

  return (
    <div className="condition-values__item">
      {/* Сначала поле поиска с подписью «Значення», под ним — выбранные записи. */}
      {!disabled && (
        <Combobox
          label={t('editor.value')}
          value={query}
          onValueChange={setQuery}
          options={hits}
          onSelect={(option) => choose({ id: option.id, label: option.label })}
          placeholder={t(multiple || ids.length === 0 ? 'record.search' : 'record.replace')}
          emptyText={emptyText}
        />
      )}
      <ValueChips
        items={ids.map((id) => ({ value: id, label: nameOf(id) }))}
        label={t('record.chosen')}
        disabled={disabled}
        onRemove={remove}
      />
    </div>
  )
}
