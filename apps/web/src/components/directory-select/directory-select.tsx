import { type ComponentProps, useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { Select } from '../../ui/field.tsx'

/** Пункт выбора из справочника проекта. */
export interface DirectoryOption {
  value: string
  label: string
}

/**
 * Выбор из справочника проекта: значения (ValueListSelect) и валюты (CurrencySelect). Пока справочника
 * нет, под полем сказано, что он загружается или не загрузился, с повтором: иначе короткий список
 * приняли бы за полный.
 */
export function DirectorySelect({
  options,
  emptyLabel,
  query: { data, isError, refetch },
  ...props
}: {
  options: readonly DirectoryOption[]
  /** Пункт «не выбрано»; нет — выбор обязателен. */
  emptyLabel?: string
  /** Запрос справочника. */
  query: { data: unknown; isError: boolean; refetch: () => unknown }
} & Omit<ComponentProps<typeof Select>, 'children' | 'ref' | 'aria-describedby'>) {
  const { t } = useTranslation()
  const noteId = useId()
  const select = useRef<HTMLSelectElement>(null)
  const loaded = data !== undefined
  return (
    <>
      <Select ref={select} aria-describedby={loaded ? undefined : noteId} {...props}>
        {emptyLabel !== undefined && <option value="">{emptyLabel}</option>}
        {options.map(({ value, label }) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </Select>
      {!loaded && !isError && (
        <span id={noteId} className="ui-field__hint" role="status">
          {t('ui.loading')}
        </span>
      )}
      {!loaded && isError && (
        <span>
          <span id={noteId} className="ui-field__error" role="alert">
            {t('valueList.loadFailed')}
          </span>{' '}
          <Button
            variant="quiet"
            size="sm"
            // Кнопка исчезает после нажатия. Фокус остаётся у поля: уйди он из ячейки списка, она
            // сохранилась бы и закрылась (inline-cell.tsx).
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              select.current?.focus()
              void refetch()
            }}
          >
            {t('valueList.retry')}
          </Button>
        </span>
      )}
    </>
  )
}
