import {
  BULK_FILL_FIELDS,
  type BulkFillField,
  can,
  fieldName,
  type PipelineSummary,
  REQUIRABLE_SYSTEM_FIELDS,
  type RequirableSystemField,
} from '@alpi/shared'
import { useQueries } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CurrencySelect,
  useCurrencyChoice,
} from '../../../components/currencies/currencies-api.tsx'
import { useFieldLocale } from '../../../components/custom-fields/field-editor.tsx'
import {
  checkDraft,
  type FieldDraft,
  isEmptyFieldValue,
} from '../../../components/custom-fields/field-values.ts'
import { membersOf } from '../../../components/custom-fields/project-members.ts'
import {
  type Choice,
  OrganizationChoice,
} from '../../../components/custom-fields/record-choice.tsx'
import { RequiredFieldInputs } from '../../../components/custom-fields/required-field-inputs.tsx'
import {
  type RequiredFieldProblem,
  type RequiredTarget,
  requiredAt,
  requiredDrafts,
  requiredFor,
  splitByAccess,
} from '../../../components/custom-fields/required-fields.ts'
import {
  ownerChoices,
  useSystemFieldName,
} from '../../../components/custom-fields/system-fields-form.tsx'
import { DateInput, useDateProblem } from '../../../components/date-input/date-input.tsx'
import { LabelSelect } from '../../../components/deal-labels/label-picker.tsx'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import { Button } from '../../../ui/button.tsx'
import { Notice, Progress } from '../../../ui/feedback.tsx'
import { Field, Input, Select } from '../../../ui/field.tsx'
import { DEAL_AMOUNT_INPUT } from '../deals-api.ts'
import type { BulkSources } from './bulk-forms.tsx'

// Обязательные поля в окнах массовых действий, которые ставят сделку на этап или выигрывают её: перенос
// (тикет crm-fields/12), смена этапа и выигрыш (тикет crm-deals/35). Свои поля сделки, сумма с валютой,
// дата закрытия, организация, ответственный и метки — одним значением на все сделки, где поле пусто. Любое
// можно не заполнять: такие сделки останутся на месте и попадут в журнал ошибок. Прочие поля у каждой
// сделки свои: окно только называет их. Поле, закрытое для роли, — числом, без названия. Сделкам с
// товарами сумму сервер не запишет, об этом говорит подсказка под ней. Правила — из настройки воронки; у
// выигрыша воронок несколько, и поля показаны все сразу, а нужное каждой сделке выберет сервер
// (apps/api/src/deals/bulk-fill.ts).

/** Куда действие ставит сделки воронки. */
export interface FillPlace {
  pipeline: PipelineSummary
  to: RequiredTarget
}

/** `fill` параметров действия (apps/api/src/deals/deals.ts, readBulkFill). */
type BulkFill = Partial<{
  amount: number
  currency: string
  expectedCloseDate: string
  organizationId: string
  ownerId: string
  labels: string[]
}>

/** Заполненное — параметрами действия; пустого в них нет. */
interface FillParams {
  custom?: Record<string, unknown>
  fill?: BulkFill
}

export interface RequiredFill {
  /** Обязательные поля и ход их чтения; ничего не требуется — пусто. */
  view: ReactNode
  /** Правила ещё читаются: до ответа запускать рано. */
  pending: boolean
  /** Введённое; null — ошибка, она уже у поля. */
  read: () => FillParams | null
  /** Место сменили: ошибки значений — уже не о нём. */
  forgetProblems: () => void
}

/** Обязательные поля узнать не удалось: запуску это не мешает, всё проверит сервер. */
export function RequiredFailed({ busy, onRetry }: { busy: boolean; onRetry: () => void }) {
  const { t } = useTranslation('lists')
  return (
    <Notice kind="alert">
      {t('bulk.requiredFailed')}{' '}
      <Button size="sm" busy={busy} onClick={onRetry}>
        {t('bulk.retry')}
      </Button>
    </Notice>
  )
}

/** Поля, обязательные в `places`; пусто — места ещё не выбрали. */
export function useRequiredFill({
  sources: { projectId, permissions, owners, userId, requiredFields, fields },
  places,
}: {
  sources: BulkSources
  places: readonly FillPlace[]
}): RequiredFill {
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
  const [edited, setEdited] = useState<Record<string, FieldDraft>>({})
  const [problems, setProblems] = useState<Record<string, RequiredFieldProblem>>({})

  // Свои поля сделки: в порядке справочника, требуемые хотя бы в одном месте.
  const dealFields = (fields.data ?? []).filter((field) =>
    places.some(({ pipeline, to }) => requiredFor([field], pipeline, to).length > 0),
  )
  const { editable, readOnly } = splitByAccess(dealFields, permissions)
  const drafts = { ...requiredDrafts(editable), ...edited }

  const rules = useQueries({
    queries: places.map(({ pipeline }) => ({
      queryKey: projectQueryKey(projectId, 'pipelines', 'required-fields', pipeline.id),
      queryFn: () => requiredFields(projectId, pipeline.id),
      retry: false,
    })),
  })
  const required = places.map(({ pipeline, to }, index) => {
    const data = rules[index]?.data
    const applies = (from: string | null) => requiredAt(pipeline, from, to)
    return {
      system: (data?.rules ?? []).filter((rule) => applies(rule.stageId)),
      custom: (data?.custom ?? []).filter((rule) => applies(rule.stageId)),
      hidden: (data?.hiddenStages ?? []).filter(applies).length,
    }
  })
  const needed = new Set(required.flatMap((place) => place.system.map((rule) => rule.field)))
  const system = REQUIRABLE_SYSTEM_FIELDS.filter((field) => needed.has(field))
  // Без права смотреть организации выбрать её не из чего.
  const fillable = BULK_FILL_FIELDS.filter(
    (field) =>
      system.includes(field) &&
      (field !== 'organizationId' || can(permissions, 'organizations', 'view')),
  )
  const asked = new Set<RequirableSystemField>(fillable)
  // Одно поле могут требовать несколько воронок: называется один раз.
  const records = new Map(
    required.flatMap((place) => place.custom.map((field) => [field.fieldId, field] as const)),
  )
  const own = [
    ...system.filter((field) => !asked.has(field)).map(name),
    ...[...records.values()].map((field) =>
      tFields(`fill.record.${field.entity}`, { field: fieldName(field, locale) }),
    ),
  ]
  // Закрытые поля воронок не сложить: не видно, одни они или разные. Число — наибольшее из воронок.
  const hidden = Math.max(0, ...required.map((place) => place.hidden))

  const members = membersOf(owners)
  const people = ownerChoices({
    members,
    permissions,
    userId,
    me: tFields('fill.me'),
  })

  function read(): FillParams | null {
    const custom: Record<string, unknown> = {}
    const unfit: typeof problems = {}
    for (const field of editable) {
      const checked = checkDraft(field, drafts[field.code] ?? '')
      if (!checked.ok) unfit[field.code] = checked.problem
      else if (!isEmptyFieldValue(checked.value)) custom[field.code] = checked.value
    }
    setProblems(unfit)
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
    if (Object.keys(unfit).length + Object.keys(wrong).length > 0) return null
    return {
      ...(Object.keys(custom).length > 0 ? { custom } : {}),
      ...(Object.keys(fill).length > 0 ? { fill } : {}),
    }
  }

  // Свои поля не прочитались — о них тоже неизвестно; место не выбрано — спрашивать ещё не о чем.
  const fieldsFailed = fields.data === undefined && fields.isError
  const failed = places.length > 0 && (fieldsFailed || rules.some((rule) => rule.isError))
  const pending =
    places.length > 0 &&
    ((fields.data === undefined && !fields.isError) || rules.some((rule) => rule.isPending))
  const won = places.some(({ to }) => 'won' in to)
  function retry() {
    if (fieldsFailed) fields.refetch()
    for (const rule of rules) if (rule.isError) void rule.refetch()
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

  const enters = editable.length + asked.size > 0
  const shown = enters || readOnly.length + own.length + hidden > 0 || failed
  const view = (
    <>
      {pending && <Progress label={t('bulk.requiredLoading')} />}
      {shown && (
        <fieldset className="bulk-form__required">
          <legend className="ui-field__label">
            {t(won ? 'bulk.requiredWin' : 'bulk.required')}
          </legend>
          {enters && (
            <p className="ui-field__hint">
              {t(won ? 'bulk.requiredWinHint' : 'bulk.requiredHint')}
            </p>
          )}
          {asked.size > 0 && inputs}
          <RequiredFieldInputs
            projectId={projectId}
            fields={editable}
            readOnly={readOnly}
            drafts={drafts}
            onDraft={(code, draft) => {
              setEdited((current) => ({ ...current, [code]: draft }))
              setProblems({})
            }}
            problems={problems}
            members={members}
          />
          {own.length > 0 && (
            <p className="ui-notice">{t('bulk.requiredOwn', { fields: own.join(', ') })}</p>
          )}
          {hidden > 0 && <p className="ui-notice">{t('bulk.requiredHidden', { count: hidden })}</p>}
          {failed && (
            <RequiredFailed
              busy={fields.isFetching || rules.some((rule) => rule.isFetching)}
              onRetry={retry}
            />
          )}
        </fieldset>
      )}
    </>
  )
  return { view, pending, read, forgetProblems: () => setProblems({}) }
}
