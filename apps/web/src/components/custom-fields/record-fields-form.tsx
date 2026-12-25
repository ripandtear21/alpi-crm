import {
  CONTACT_FILL_FIELDS,
  type ContactFillField,
  MAX_JOB_TITLE_LENGTH,
  type MissingRecordField,
  ORGANIZATION_FILL_FIELDS,
  type OrganizationFillField,
  type RequiredRecord,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { Field, Input, Select } from '../../ui/field.tsx'
import { DateInput, useDateProblem } from '../date-input/date-input.tsx'
import { useContactsApi } from '../organization-form/contacts-api-context.tsx'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import { ValueListSelect } from '../value-lists/value-lists-api.tsx'
import { fieldsQueryKey } from './custom-field-groups.tsx'
import { type CustomValues, useCustomFieldsApi } from './custom-fields-api.tsx'
import type { FieldMember } from './field-editor.tsx'
import { type FieldDraft, isEmptyFieldValue } from './field-values.ts'
import { type Choice, OrganizationChoice } from './record-choice.tsx'
import { RequiredFieldInputs } from './required-field-inputs.tsx'
import { collectRequired, type RequiredFieldProblem, requiredDrafts } from './required-fields.ts'

// Обязательные поля основного контакта и организации сделки в форме заполнения (тикет crm-fields/12):
// системные и свои. Значения уходят в `fill` вместе с действием над сделкой, сервер пишет их самой
// записи. Запись выбирают этой же формой — сначала читаем её: спрашиваем только то, чего у выбранной
// нет, заполненное не меняем.

type RecordCode = ContactFillField | OrganizationFillField

/** Поля контакта или организации в запросе действия (apps/api/src/deals/deals.ts, `fill`). */
export type RecordFill = Partial<Record<RecordCode, string>> & {
  contactCustom?: CustomValues
  organizationCustom?: CustomValues
}

const NAMES: Readonly<Record<RecordCode, string>> = {
  ...CONTACT_FILL_FIELDS,
  ...ORGANIZATION_FILL_FIELDS,
}

/** Наибольшая длина текста — как в форме контакта и организации. */
const MAX_LENGTH: Partial<Record<RecordCode, number>> = {
  contactLastName: 100,
  contactJobTitle: MAX_JOB_TITLE_LENGTH,
  organizationAddress: 500,
  organizationWebsite: 500,
}

const NO_VALUES: CustomValues = {}

export function useRecordFieldsForm({
  projectId,
  entity,
  codes,
  own,
  picked,
  label,
  owners,
  members,
}: {
  projectId: string
  entity: RequiredRecord
  /** Недостающие системные поля записи, которые человек вправе заполнить. */
  codes: readonly RecordCode[]
  /** То же — свои поля записи. */
  own: readonly MissingRecordField[]
  /** Запись выбирают этой формой: её id, null — ещё не выбрана; undefined — она у сделки уже есть. */
  picked: string | null | undefined
  /** Подпись обязательного поля. */
  label: (code: RecordCode) => string
  /** Кого можно поставить владельцем. */
  owners: readonly FieldMember[]
  members: readonly FieldMember[]
}): { inputs: ReactNode; collect: () => RecordFill | null } {
  const { t } = useTranslation('custom-fields')
  const contactsApi = useContactsApi()
  const fieldsApi = useCustomFieldsApi()
  const dateProblem = useDateProblem()
  const [texts, setTexts] = useState<Partial<Record<RecordCode, string>>>({})
  const [organization, setOrganization] = useState<Choice | null>(null)
  const [errors, setErrors] = useState<Partial<Record<RecordCode, string>>>({})
  const [edited, setEdited] = useState<Record<string, FieldDraft>>({})
  const [problems, setProblems] = useState<Record<string, RequiredFieldProblem>>({})

  const needed = codes.length + own.length > 0
  const chosen = useQuery({
    queryKey: projectQueryKey(projectId, 'deals', 'fill-record', entity, picked ?? ''),
    queryFn: async (): Promise<Record<string, unknown>> => ({
      ...(entity === 'contact'
        ? await contactsApi.contact(projectId, picked ?? '')
        : await contactsApi.organization(projectId, picked ?? '')),
    }),
    enabled: needed && picked != null,
    retry: false,
  })
  const definitions = useQuery({
    queryKey: fieldsQueryKey(projectId, entity),
    queryFn: () => fieldsApi.fields(projectId, entity),
    enabled: own.length > 0,
    retry: false,
  })

  const waiting = needed && picked != null && chosen.data === undefined
  const ready = needed && picked !== null && !waiting
  const record = picked == null ? undefined : chosen.data
  const values = (record?.custom as CustomValues | undefined) ?? NO_VALUES
  const asked = ready ? codes.filter((code) => isEmptyFieldValue(record?.[NAMES[code]])) : []
  const ownAsked = ready ? own.filter((field) => isEmptyFieldValue(values[field.code])) : []
  const fields = (definitions.data ?? []).filter((field) =>
    ownAsked.some((item) => item.code === field.code),
  )
  const drafts = { ...requiredDrafts(fields), ...edited }

  const change = (code: RecordCode, value: string) => {
    setTexts((current) => ({ ...current, [code]: value }))
    setErrors(({ [code]: _, ...rest }) => rest)
  }

  function collect(): RecordFill | null {
    if (!needed) return {}
    // Запись ещё не выбрана — об этом скажет поле выбора; не прочитана — строка под ним.
    if (!ready || (ownAsked.length > 0 && definitions.data === undefined)) return null
    const fill: RecordFill = {}
    const wrong: typeof errors = {}
    for (const code of asked) {
      const value =
        code === 'contactOrganizationId' ? (organization?.id ?? '') : (texts[code] ?? '').trim()
      const problem = code === 'contactBirthday' ? dateProblem('date', value) : null
      if (problem !== null) wrong[code] = problem
      else if (value === '') {
        const choose = code === 'contactOrganizationId' || code.endsWith('OwnerId')
        wrong[code] = choose ? t('fill.choose') : t('fill.required')
      } else fill[code] = value
    }
    const collected = collectRequired(fields, drafts)
    setErrors(wrong)
    setProblems(collected.ok ? {} : collected.problems)
    if (Object.keys(wrong).length > 0 || !collected.ok) return null
    if (fields.length > 0) {
      fill[entity === 'contact' ? 'contactCustom' : 'organizationCustom'] = collected.custom
    }
    return fill
  }

  const input = (code: RecordCode) => {
    const value = texts[code] ?? ''
    if (code === 'contactOrganizationId') {
      return (
        <OrganizationChoice
          key={code}
          projectId={projectId}
          label={label(code)}
          chosen={organization}
          onChosen={(next) => {
            setOrganization(next)
            setErrors(({ contactOrganizationId: _, ...rest }) => rest)
          }}
          error={errors.contactOrganizationId}
        />
      )
    }
    return (
      <Field key={code} label={label(code)} error={errors[code]}>
        {code === 'contactBirthday' ? (
          <DateInput type="date" value={value} onValue={(next) => change(code, next)} />
        ) : code === 'contactLanguage' ? (
          <ValueListSelect
            projectId={projectId}
            list="contactLanguages"
            current={null}
            emptyLabel={t('value.none')}
            value={value}
            onChange={(event) => change(code, event.target.value)}
          />
        ) : code === 'contactOwnerId' || code === 'organizationOwnerId' ? (
          <Select value={value} onChange={(event) => change(code, event.target.value)}>
            <option value="">{t('value.none')}</option>
            {owners.map((member) => (
              <option key={member.userId} value={member.userId}>
                {member.name}
              </option>
            ))}
          </Select>
        ) : (
          <Input
            value={value}
            maxLength={MAX_LENGTH[code]}
            onChange={(event) => change(code, event.target.value)}
          />
        )}
      </Field>
    )
  }

  const loading = waiting || (ownAsked.length > 0 && definitions.data === undefined)
  const failed = waiting ? chosen : definitions
  const inputs = (
    <>
      {asked.map(input)}
      <RequiredFieldInputs
        fields={fields}
        drafts={drafts}
        onDraft={(code, draft) => {
          setEdited((current) => ({ ...current, [code]: draft }))
          setProblems(({ [code]: _, ...rest }) => rest)
        }}
        problems={problems}
        members={members}
        labelOf={(name) => t(`fill.record.${entity}`, { field: name })}
      />
      {loading &&
        (failed.isError ? (
          <p className="ui-notice" role="alert">
            {t('fill.recordFailed')}{' '}
            <Button size="sm" busy={failed.isFetching} onClick={() => void failed.refetch()}>
              {t('fill.retry')}
            </Button>
          </p>
        ) : (
          <p className="ui-field__hint" role="status">
            {t('fill.recordLoading')}
          </p>
        ))}
    </>
  )
  return { inputs: needed ? inputs : null, collect }
}
