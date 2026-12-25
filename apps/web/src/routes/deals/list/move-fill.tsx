import {
  BULK_FILL_FIELDS,
  type BulkFillField,
  can,
  fieldName,
  type PipelineSummary,
  type RequirableSystemField,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CurrencySelect,
  useCurrencyChoice,
} from '../../../components/currencies/currencies-api.tsx'
import { useFieldLocale } from '../../../components/custom-fields/field-editor.tsx'
import {
  type Choice,
  OrganizationChoice,
} from '../../../components/custom-fields/record-choice.tsx'
import { requiredAt } from '../../../components/custom-fields/required-fields.ts'
import {
  ownerChoices,
  useSystemFieldName,
} from '../../../components/custom-fields/system-fields-form.tsx'
import { DateInput, useDateProblem } from '../../../components/date-input/date-input.tsx'
import { LabelSelect } from '../../../components/deal-labels/label-picker.tsx'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import { Button } from '../../../ui/button.tsx'
import { Notice } from '../../../ui/feedback.tsx'
import { Field, Input, Select } from '../../../ui/field.tsx'
import { DEAL_AMOUNT_INPUT } from '../deals-api.ts'
import type { BulkSources } from './bulk-forms.tsx'

// Обязательные поля нового этапа в окне массового переноса, кроме своих полей сделки (тикет
// crm-fields/12): сумма с валютой, дата закрытия, организация, ответственный и метки — одним значением
// на все сделки, где поле пусто. Любое можно не заполнять. Прочие поля у каждой сделки свои: окно только
// называет их. Поле, закрытое для роли, — числом, без названия. Сделкам с товарами сумму сервер не
// запишет, об этом говорит подсказка под ней. Правила — из настройки воронки.

/** `fill` параметров `deals.move` (apps/api/src/deals/deals.ts, readBulkFill). */
type BulkFill = Partial<{
  amount: number
  currency: string
  expectedCloseDate: string
  organizationId: string
  ownerId: string
  labels: string[]
}>

export interface MoveFill {
  /** Поля ввода; null — вводить нечего. */
  inputs: ReactNode
  /** Что ещё требует этап и чего здесь не заполнить; null — нечего сказать. */
  rest: ReactNode
  /** Правила ещё читаются: до ответа запускать рано. */
  pending: boolean
  /** Заполненное; null — ошибка, она уже у поля. */
  collect: () => BulkFill | null
}

export function useMoveFill({
  sources: { projectId, permissions, owners, userId, requiredFields },
  pipeline,
  stageId,
}: {
  sources: BulkSources
  pipeline: PipelineSummary | undefined
  stageId: string
}): MoveFill {
  const { t } = useTranslation('lists')
  const { t: tFields } = useTranslation('custom-fields')
  const { t: tDeals } = useTranslation('deals')
  const locale = useFieldLocale()
  const name = useSystemFieldName()
  const labelsId = useId()
  const dateProblem = useDateProblem()
  const [amount, setAmount] = useState('')
  const [currency, setCurrency] = useCurrencyChoice(projectId)
  const [closeDate, setCloseDate] = useState('')
  const [organization, setOrganization] = useState<Choice | null>(null)
  const [organizationText, setOrganizationText] = useState('')
  const [ownerId, setOwnerId] = useState('')
  const [labelIds, setLabelIds] = useState<string[]>([])
  const [errors, setErrors] = useState<Partial<Record<BulkFillField, string>>>({})
  const forget = (field: BulkFillField) => setErrors(({ [field]: _, ...rest }) => rest)

  const rules = useQuery({
    queryKey: projectQueryKey(projectId, 'pipelines', 'required-fields', pipeline?.id ?? ''),
    queryFn: () => requiredFields(projectId, pipeline?.id ?? ''),
    enabled: pipeline !== undefined,
    retry: false,
  })
  const applies = (rule: { stageId: string | null }) =>
    pipeline !== undefined && requiredAt(pipeline, rule.stageId, stageId)
  const system = (rules.data?.rules ?? []).filter(applies).map((rule) => rule.field)
  // Без права смотреть организации выбрать её не из чего.
  const fillable = BULK_FILL_FIELDS.filter(
    (field) =>
      system.includes(field) &&
      (field !== 'organizationId' || can(permissions, 'organizations', 'view')),
  )
  const asked = new Set<RequirableSystemField>(fillable)
  const own = [
    ...system.filter((field) => !asked.has(field)).map(name),
    ...(rules.data?.custom ?? [])
      .filter(applies)
      .map((field) => tFields(`fill.record.${field.entity}`, { field: fieldName(field, locale) })),
  ]
  const hidden = (rules.data?.hiddenStages ?? []).filter((from) =>
    applies({ stageId: from }),
  ).length

  const people = ownerChoices({
    members: owners.map((owner) => ({ userId: owner.id, name: owner.name, disabled: false })),
    permissions,
    userId,
    me: tFields('fill.me'),
  })

  function collect(): BulkFill | null {
    const fill: BulkFill = {}
    const wrong: typeof errors = {}
    const sum = amount.trim()
    if (asked.has('amount') && sum !== '') {
      // Валюты нет, пока список валют проекта не пришёл.
      if (currency === '') wrong.amount = tFields('problems.currency')
      else if (DEAL_AMOUNT_INPUT.test(sum)) {
        fill.amount = Number(sum.replace(',', '.'))
        fill.currency = currency
      } else wrong.amount = tDeals('newDeal.amountInvalid')
    }
    if (asked.has('expectedCloseDate')) {
      const problem = dateProblem('date', closeDate)
      if (problem !== null) wrong.expectedCloseDate = problem
      else if (closeDate !== '') fill.expectedCloseDate = closeDate
    }
    if (asked.has('organizationId')) {
      if (organization) fill.organizationId = organization.id
      // Название набрали, а из списка не выбрали: молча не теряем.
      else if (organizationText.trim() !== '') wrong.organizationId = tFields('fill.choose')
    }
    if (asked.has('ownerId') && ownerId !== '') fill.ownerId = ownerId
    if (asked.has('labels') && labelIds.length > 0) fill.labels = labelIds
    setErrors(wrong)
    return Object.keys(wrong).length > 0 ? null : fill
  }

  const inputs = (
    <>
      {asked.has('amount') && (
        <>
          <div className="bulk-form__pair">
            <Field label={name('amount')} error={errors.amount}>
              <Input
                inputMode="decimal"
                value={amount}
                onChange={(event) => {
                  setAmount(event.target.value)
                  forget('amount')
                }}
              />
            </Field>
            <Field label={tDeals('newDeal.currency')}>
              <CurrencySelect
                projectId={projectId}
                value={currency}
                onChange={(event) => setCurrency(event.target.value)}
              />
            </Field>
          </div>
          <p className="ui-field__hint">{t('bulk.requiredAmountProducts')}</p>
        </>
      )}
      {asked.has('expectedCloseDate') && (
        <Field label={name('expectedCloseDate')} error={errors.expectedCloseDate}>
          <DateInput
            type="date"
            value={closeDate}
            onValue={(value) => {
              setCloseDate(value)
              forget('expectedCloseDate')
            }}
          />
        </Field>
      )}
      {asked.has('organizationId') && (
        <OrganizationChoice
          projectId={projectId}
          label={name('organizationId')}
          chosen={organization}
          onChosen={(next) => {
            setOrganization(next)
            forget('organizationId')
          }}
          onText={(text) => {
            setOrganizationText(text)
            forget('organizationId')
          }}
          error={errors.organizationId}
        />
      )}
      {asked.has('ownerId') && (
        <Field label={name('ownerId')}>
          <Select value={ownerId} onChange={(event) => setOwnerId(event.target.value)}>
            <option value="">—</option>
            {people.map((person) => (
              <option key={person.userId} value={person.userId}>
                {person.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {asked.has('labels') && (
        <div className="ui-field">
          <span id={labelsId} className="ui-field__label">
            {name('labels')}
          </span>
          <LabelSelect
            projectId={projectId}
            permissions="allowed"
            labelledBy={labelsId}
            value={labelIds}
            onChange={setLabelIds}
          />
        </div>
      )}
    </>
  )

  const rest = (
    <>
      {own.length > 0 && (
        <p className="ui-notice">{t('bulk.requiredOwn', { fields: own.join(', ') })}</p>
      )}
      {hidden > 0 && <p className="ui-notice">{t('bulk.requiredHidden', { count: hidden })}</p>}
      {rules.isError && (
        <Notice kind="alert">
          {t('bulk.requiredFailed')}{' '}
          <Button size="sm" busy={rules.isFetching} onClick={() => void rules.refetch()}>
            {t('bulk.retry')}
          </Button>
        </Notice>
      )}
    </>
  )
  return {
    inputs: asked.size > 0 ? inputs : null,
    rest: own.length + hidden > 0 || rules.isError ? rest : null,
    pending: pipeline !== undefined && rules.isPending,
    collect,
  }
}
