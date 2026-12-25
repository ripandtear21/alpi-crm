import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { Combobox } from '../../ui/combobox.tsx'
import { useSearchReady } from '../../use-settled.ts'
import { useContactsApi } from '../organization-form/contacts-api-context.tsx'
import { projectQueryKey } from '../project-switcher/current-project.tsx'

// Выбор записи поиском в формах заполнения обязательных полей (тикеты crm-fields/11 и 12).

export interface Choice {
  id: string
  name: string
}

/** Выбор записи поиском; выбранная — названием с кнопкой «Прибрати». */
export function RecordChoice({
  label,
  chosen,
  onChosen,
  text,
  onText,
  options,
  emptyText,
  error,
}: {
  label: string
  chosen: Choice | null
  /** id выбранной записи; null — убрать выбор. */
  onChosen: (id: string | null) => void
  text: string
  onText: (text: string) => void
  options: readonly { id: string; label: string; hint?: ReactNode }[]
  emptyText: string | undefined
  error: string | undefined
}) {
  const { t } = useTranslation('custom-fields')
  if (chosen) {
    return (
      <fieldset className="ui-field custom-fields__choice">
        <legend className="ui-field__label">{label}</legend>
        <span>{chosen.name}</span>
        <Button variant="quiet" size="sm" onClick={() => onChosen(null)}>
          {t('fill.clear')}
        </Button>
      </fieldset>
    )
  }
  return (
    <Combobox
      label={label}
      value={text}
      onValueChange={onText}
      options={[...options]}
      onSelect={({ id }) => onChosen(id)}
      placeholder={t('fill.search')}
      {...(emptyText === undefined ? {} : { emptyText })}
      {...(error === undefined ? {} : { error })}
    />
  )
}

/** Выбор организации проекта поиском по названию. */
export function OrganizationChoice({
  projectId,
  label,
  chosen,
  onChosen,
  onText,
  error,
}: {
  projectId: string
  label: string
  chosen: Choice | null
  onChosen: (organization: Choice | null) => void
  /** Набранное в поиске: форма, где поле можно не заполнять, спросит о невыбранном. */
  onText?: (text: string) => void
  error: string | undefined
}) {
  const { t } = useTranslation('custom-fields')
  const api = useContactsApi()
  const [text, setText] = useState('')
  const type = (next: string) => {
    setText(next)
    onText?.(next)
  }
  const query = text.trim()
  const ready = useSearchReady(query)
  const organizations = useQuery({
    queryKey: projectQueryKey(projectId, 'organizations', 'search', query),
    queryFn: () => api.searchOrganizations(projectId, query),
    enabled: chosen === null && ready && query.length >= 1,
    retry: false,
  })
  return (
    <RecordChoice
      label={label}
      chosen={chosen}
      onChosen={(id) => {
        const found = organizations.data?.find((item) => item.id === id)
        onChosen(found ? { id: found.id, name: found.name } : null)
        type('')
      }}
      text={text}
      onText={type}
      options={(organizations.data ?? []).map((item) => ({ id: item.id, label: item.name }))}
      emptyText={organizations.isSuccess ? t('fill.notFound') : undefined}
      error={error}
    />
  )
}
