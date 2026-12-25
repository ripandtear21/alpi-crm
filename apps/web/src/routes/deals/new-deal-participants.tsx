import { MAX_NEW_DEAL_PARTICIPANTS } from '@alpi/shared'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { MAX_ROLE_LENGTH } from '../../components/participants/participants.tsx'
import { Button } from '../../ui/button.tsx'
import { Combobox } from '../../ui/combobox.tsx'
import { Input } from '../../ui/field.tsx'
import { useContactSearch } from './contact-search.ts'
import type { DealsApi } from './deals-api.ts'

// Участники новой сделки (тикет crm-deals/34) — под «Показати всі поля» окна «Нова угода»: поиск
// контакта и роль, как в карточке (components/participants), только без запросов: участники уходят
// вместе со сделкой. Основной контакт и уже выбранные в поиске не предлагаются.

export interface NewParticipant {
  contactId: string
  name: string
  role: string
}

export function NewDealParticipants({
  api,
  projectId,
  people,
  onPeople,
  errors,
  primaryContactId,
  search,
  onSearch,
  searchError,
}: {
  api: Pick<DealsApi, 'searchContacts'>
  projectId: string
  people: readonly NewParticipant[]
  onPeople: (people: NewParticipant[]) => void
  /** Ошибки по id контакта. */
  errors: Readonly<Record<string, string>>
  /** Основной контакт сделки: участником он не бывает. */
  primaryContactId: string | null
  /** Текст в поле «Знайти контакт». */
  search: string
  onSearch: (search: string) => void
  /** Создать сделку пытались, а набранный контакт из списка не выбран. */
  searchError: boolean
}) {
  const { t } = useTranslation('deal-card')
  const errorId = useId()
  const contacts = useContactSearch({ api, projectId, search })
  const taken = new Set([primaryContactId, ...people.map((person) => person.contactId)])

  return (
    <div className="participants">
      {people.length > 0 && (
        <ul className="participants__list">
          {people.map(({ contactId, name, role }) => {
            const error = errors[contactId]
            return (
              <li key={contactId} className="participants__item">
                <span className="participants__name">{name}</span>
                {/* biome-ignore lint/a11y/useSemanticElements: форма в форме недопустима */}
                <span
                  className="participants__role"
                  role="group"
                  aria-label={t('participants.roleOf', { name })}
                >
                  <Input
                    size="sm"
                    aria-label={t('participants.role')}
                    aria-describedby={error ? `${errorId}-${contactId}` : undefined}
                    aria-invalid={error ? true : undefined}
                    placeholder={t('participants.rolePlaceholder')}
                    maxLength={MAX_ROLE_LENGTH}
                    value={role}
                    onChange={(event) =>
                      onPeople(
                        people.map((person) =>
                          person.contactId === contactId
                            ? { ...person, role: event.target.value }
                            : person,
                        ),
                      )
                    }
                  />
                  <Button
                    size="sm"
                    variant="quiet"
                    aria-label={t('participants.remove', { name })}
                    title={t('participants.remove', { name })}
                    onClick={() =>
                      onPeople(people.filter((person) => person.contactId !== contactId))
                    }
                  >
                    <span aria-hidden="true">✕</span>
                  </Button>
                </span>
                {error && (
                  <span
                    id={`${errorId}-${contactId}`}
                    className="ui-field__error participants__error"
                    role="alert"
                  >
                    {error}
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {people.length < MAX_NEW_DEAL_PARTICIPANTS && (
        <Combobox
          records
          label={t('participants.search')}
          value={search}
          onValueChange={onSearch}
          options={contacts.found.filter((contact) => !taken.has(contact.id)).map(contacts.option)}
          onSelect={({ id, label }) => {
            onPeople([...people, { contactId: id, name: label, role: '' }])
            onSearch('')
          }}
          {...(searchError ? { error: t('participants.notChosen') } : {})}
          {...(contacts.answered ? { emptyText: t('participants.notFound') } : {})}
        />
      )}
    </div>
  )
}
