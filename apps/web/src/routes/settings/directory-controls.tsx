import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useOfflineText } from '../../offline.ts'
import { RolesApiError } from './roles-api.ts'
import './directory.css'
import './settings.css'
import { Button } from '../../ui/button.tsx'

// Общие части экранов «Воронки» и «Причины проигрыша» (тикет crm-deals/02): переименование,
// перестановка кнопками «выше / ниже», добавление по названию и текст ошибки API.

/** Наибольшая длина названия — как в API (MAX_DIRECTORY_NAME_LENGTH). */
const MAX_NAME_LENGTH = 80

/**
 * Сообщение экрана: успех — role="status", отказ — role="alert". `reveal` — прокрутить к нему: действие
 * начали в конце списка, а сообщение стоит над ним и на телефоне остаётся выше экрана.
 */
export type Notice = { kind: 'status' | 'alert'; text: string; reveal?: boolean } | null

export function NoticeLine({ notice }: { notice: Notice }) {
  const line = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    // В середину, а не к краю: сверху — закреплённая шапка, на телефоне в три строки. Фокус остаётся
    // в поле. `?.` — в тестах scrollIntoView может не быть.
    if (notice?.reveal) line.current?.scrollIntoView?.({ block: 'center' })
  }, [notice])
  if (!notice) return null
  return (
    <p ref={line} className="ui-notice" role={notice.kind}>
      {notice.text}
    </p>
  )
}

/** Текст отказа API по коду: свои коды справочников, иначе — общие тексты настроек. */
export function useDirectoryErrorText() {
  const { t } = useTranslation('settings')
  const offlineText = useOfflineText()
  return (error: unknown) => {
    const offline = offlineText(error)
    if (offline) return offline
    const code = error instanceof RolesApiError ? error.code : ''
    return t(`directory.errors.${code}`, { defaultValue: t('roles.errors.unknown') })
  }
}

/** Список id после переноса элемента `index` на `delta` позиций (−1 — выше, +1 — ниже). */
export function moved(ids: string[], index: number, delta: -1 | 1): string[] {
  const next = [...ids]
  const target = index + delta
  const [item] = next.splice(index, 1)
  if (item === undefined || target < 0 || target > ids.length - 1) return ids
  next.splice(target, 0, item)
  return next
}

export function OrderButtons({
  name,
  index,
  count,
  pending,
  onMove,
}: {
  name: string
  index: number
  count: number
  pending: boolean
  onMove: (delta: -1 | 1) => void
}) {
  const { t } = useTranslation('settings')
  return (
    <span className="directory__order">
      <Button
        size="sm"
        type="button"
        aria-label={t('directory.up', { name })}
        title={t('directory.up', { name })}
        disabled={pending || index === 0}
        onClick={() => onMove(-1)}
      >
        ↑
      </Button>
      <Button
        size="sm"
        type="button"
        aria-label={t('directory.down', { name })}
        title={t('directory.down', { name })}
        disabled={pending || index === count - 1}
        onClick={() => onMove(1)}
      >
        ↓
      </Button>
    </span>
  )
}

/** Поле с названием и кнопкой: отправляет новое название, если оно изменилось. */
export function RenameForm({
  label,
  value,
  submitLabel,
  pending,
  onSubmit,
}: {
  label: string
  value: string
  submitLabel: string
  pending: boolean
  onSubmit: (name: string) => void
}) {
  const [name, setName] = useState(value)
  return (
    <form
      className="directory__rename"
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        const trimmed = name.trim()
        if (trimmed !== '' && trimmed !== value) onSubmit(trimmed)
      }}
    >
      <input
        className="ui-input ui-input--sm"
        aria-label={label}
        value={name}
        maxLength={MAX_NAME_LENGTH}
        required
        onChange={(event) => setName(event.target.value)}
      />
      <Button size="sm" type="submit" disabled={pending}>
        {submitLabel}
      </Button>
    </form>
  )
}

/** Новый элемент списка по названию. */
export function AddForm({
  label,
  pending,
  suggestions,
  onAdd,
}: {
  label: string
  pending: boolean
  /** Подсказки под полем: значение и пояснение к нему; ввести можно и другое. */
  suggestions?: readonly { value: string; label: string }[]
  /** true — добавлено: поле очищается; при отказе введённое остаётся. */
  onAdd: (name: string) => Promise<boolean>
}) {
  const { t } = useTranslation('settings')
  const listId = useId()
  return (
    <form
      className="directory__rename"
      onSubmit={async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        const element = event.currentTarget
        const name = String(new FormData(element).get('name') ?? '').trim()
        if (name !== '' && (await onAdd(name))) element.reset()
      }}
    >
      <input
        className="ui-input ui-input--sm"
        name="name"
        aria-label={label}
        placeholder={label}
        maxLength={MAX_NAME_LENGTH}
        required
        {...(suggestions ? { list: listId } : {})}
      />
      {suggestions && (
        <datalist id={listId}>
          {suggestions.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </datalist>
      )}
      <Button size="sm" type="submit" disabled={pending}>
        {t('directory.add')}
      </Button>
    </form>
  )
}

/** Кнопка «В архив» / «Вернуть из архива». */
export function ArchiveButton({
  archived,
  pending,
  onChange,
}: {
  archived: boolean
  pending: boolean
  onChange: (archived: boolean) => void
}) {
  const { t } = useTranslation('settings')
  return (
    <Button size="sm" type="button" disabled={pending} onClick={() => onChange(!archived)}>
      {archived ? t('directory.restore') : t('directory.archive')}
    </Button>
  )
}
