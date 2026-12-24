import { isPhoneIncomplete, phoneKey, phoneLinks } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Field, Input } from '../../ui/field.tsx'
import type { ContactsApi, PhoneMatch } from '../contact-form/contacts-api.ts'
import {
  projectHref,
  projectQueryKey,
  useProjectCode,
} from '../project-switcher/current-project.tsx'
import './phone-field.css'

// Поле телефона контакта и подсказки к нему (тикет crm-deals/19; решение владельца 2026-12-24,
// spec.md MVP, 13.0.5): номер сохраняется любой, а поле сразу говорит, что он похож на неполный или
// уже есть у другого клиента. Подсказки ничего не запрещают и второго нажатия не просят. Клиент вне
// доступа — без имени и ссылки, только менеджер его открытой сделки: так отвечает сервер
// (apps/api/src/contacts/phones.ts). Поиск не удался — подсказки нет.

/** Пауза в наборе: до неё номер ещё дописывают — ни подсказки, ни запроса на каждую цифру. */
const HINT_DELAY_MS = 300
/** Скольких клиентов называет подсказка; остальные — «та інші». */
const NAMES_SHOWN = 3

/** Кто спрашивает сервер, у кого ещё есть номер. */
export type PhoneHoldersApi = Pick<ContactsApi, 'phoneHolders'>

/** «Такий номер уже є у клієнта …»: ссылки — в новой вкладке, введённое в окне не пропадает. */
export function PhoneMatchText({ match }: { match: Omit<PhoneMatch, 'phone'> }) {
  const { t } = useTranslation('contact-card')
  const code = useProjectCode()
  const { contacts, outOfScope } = match
  const shown = contacts.slice(0, NAMES_SHOWN)
  const more = match.hasMore || contacts.length > shown.length
  return (
    <span role="status" className="phone-hint">
      {shown.length > 0 && (
        <span>
          {t('phoneHint.taken', { count: contacts.length })}{' '}
          {shown.map((contact, index) => (
            <span key={contact.id}>
              {index > 0 && ', '}
              <a
                href={projectHref(code, `/contacts/${contact.id}`)}
                target="_blank"
                rel="noopener noreferrer"
              >
                {[contact.firstName, contact.lastName].filter(Boolean).join(' ')}
              </a>
            </span>
          ))}
          {more && ` ${t('phoneHint.more')}`}.
        </span>
      )}
      {outOfScope && (
        <span>
          {outOfScope.managerName === null
            ? t('phoneHint.takenHidden')
            : t('phoneHint.takenHiddenBy', { name: outOfScope.managerName })}
        </span>
      )}
    </span>
  )
}

/** `value` после паузы; пока ждём — прежнее. */
function useSettled(value: string): string {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), HINT_DELAY_MS)
    return () => clearTimeout(timer)
  }, [value])
  return settled
}

/** «Схоже, номер неповний»; номер ещё набирают или он полный — null. */
function useIncompleteText(value: string): string | null {
  const { t } = useTranslation('contact-card')
  return useSettled(value) === value && isPhoneIncomplete(value) ? t('phoneHint.incomplete') : null
}

/** Та же подсказка у своего поля типа «телефон». */
export function PhoneIncompleteHint({ value }: { value: string }) {
  const text = useIncompleteText(value)
  if (text === null) return null
  return (
    <span role="status" className="ui-field__hint">
      {text}
    </span>
  )
}

/**
 * Подсказка под номером `value`: похож на неполный — или у кого он уже есть. `contactId` — контакт,
 * чей номер правят: сам себе он не «другой клиент». Подсказывать нечего — undefined.
 */
function usePhoneHint({
  api,
  projectId,
  contactId,
  value,
}: {
  api: PhoneHoldersApi
  projectId: string
  contactId: string | undefined
  value: string
}): ReactNode {
  const incomplete = useIncompleteText(value)
  const key = phoneKey(value) ?? ''
  const settled = useSettled(value)
  // Короткий номер двух клиентов не связывает — то же правило, что у сервера.
  const known = phoneLinks(key) && phoneKey(settled) === key
  const holders = useQuery({
    queryKey: projectQueryKey(projectId, 'phone-holders', key),
    queryFn: () => api.phoneHolders(projectId, settled),
    enabled: known,
    retry: false,
  })
  if (incomplete !== null) return <span role="status">{incomplete}</span>
  if (!known || !holders.data) return undefined
  const contacts = holders.data.contacts.filter((contact) => contact.id !== contactId)
  const { outOfScope } = holders.data
  if (contacts.length === 0 && !outOfScope) return undefined
  return <PhoneMatchText match={{ contacts, hasMore: false, outOfScope }} />
}

/** Поле номера с подсказками; ошибка (`error`) показывается вместо них. */
export function PhoneField({
  api,
  projectId,
  contactId,
  label,
  error,
  size,
  value,
  onChange,
  autoFocus,
}: {
  api: PhoneHoldersApi
  projectId: string
  contactId?: string | undefined
  label: string
  error?: ReactNode
  size?: 'sm'
  value: string
  onChange: (value: string) => void
  autoFocus?: boolean
}) {
  const hint = usePhoneHint({ api, projectId, contactId, value })
  return (
    <Field label={label} error={error} hint={hint}>
      <Input
        type="tel"
        {...(size ? { size } : {})}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        autoFocus={autoFocus}
      />
    </Field>
  )
}
