import {
  type FieldDefinitionSummary,
  fieldName,
  type LostReasonGroupSummary,
  MAX_TASK_SUBJECT_LENGTH,
  type PipelineSummary,
  type RolePermissions,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  FieldEditor,
  type FieldMember,
  useFieldLocale,
} from '../../../components/custom-fields/field-editor.tsx'
import {
  checkDraft,
  type FieldDraft,
  initialDraft,
  isEmptyFieldValue,
  problemKey,
} from '../../../components/custom-fields/field-values.ts'
import {
  type RequiredFieldProblem,
  requiredFor,
  splitByAccess,
} from '../../../components/custom-fields/required-fields.ts'
import { RequiredFieldInputs } from '../../../components/custom-fields/required-fields-form.tsx'
import { DateInput, useDateProblem } from '../../../components/date-input/date-input.tsx'
import { useDealLabels } from '../../../components/deal-labels/deal-labels-api.tsx'
import { newDraft, todayIso, toInput } from '../../../components/task-form/task-draft.ts'
import { tasksQueryKey, useTasksApi } from '../../../components/task-form/tasks-api-context.tsx'
import { TaskTypeChips } from '../../../components/task-type-chips/task-type-chips.tsx'
import { Button } from '../../../ui/button.tsx'
import { Checkbox } from '../../../ui/checkbox.tsx'
import { DialogActions } from '../../../ui/dialog.tsx'
import { Notice, Progress } from '../../../ui/feedback.tsx'
import { Field, Input, Select, Textarea } from '../../../ui/field.tsx'
import { DEAL_CURRENCIES } from '../deals-api.ts'
import { LossFields, useLossForm } from '../lost-dialog.tsx'
import { useLostReasonRequired } from '../lost-reason-required.ts'
import { MomentInput, useMomentField } from '../moment-field.tsx'
import type { ListOwner } from './lists-api.ts'

// Данные массового действия (тикет crm-deals/29): у каждого действия своя форма, поля — те же, что
// в карточке сделки. Форма отдаёт параметры операции (`params` запроса `POST /v1/bulk-jobs`),
// запускает её окно (bulk-dialog.tsx). Кнопки формы — в подвале окна.

export type BulkParams = Record<string, unknown>

/** Что формам нужно от экрана списка. */
export interface BulkSources {
  projectId: string
  permissions: RolePermissions
  /** Действующие воронки. */
  pipelines: PipelineSummary[]
  /** Кому можно передать сделку. */
  owners: ListOwner[]
  /** undefined — справочник ещё загружается. */
  lostReasons: LostReasonGroupSummary[] | undefined
  lostReasonRequired: (projectId: string) => Promise<boolean>
  /** Поля сделки, видимые роли; undefined — ещё загружаются. */
  fields: FieldDefinitionSummary[] | undefined
}

export interface BulkFormProps {
  sources: BulkSources
  busy: boolean
  /** Отказ в запуске. */
  error: string | null
  onCancel: () => void
  onStart: (params?: BulkParams) => void
}

/** Каркас формы: поля, отказ и кнопки. `read` — параметры; null — ошибка, она уже у поля. */
function BulkForm({
  busy,
  error,
  onCancel,
  onStart,
  blocked = false,
  read,
  children,
}: Omit<BulkFormProps, 'sources'> & {
  /** Обязательное ещё не выбрано. */
  blocked?: boolean
  read: () => BulkParams | undefined | null
  children?: ReactNode
}) {
  const { t } = useTranslation('lists')
  const id = useId()
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (blocked || busy) return
    const params = read()
    if (params !== null) onStart(params)
  }
  return (
    <form id={id} className="bulk-form" onSubmit={submit} noValidate>
      {children}
      {error && <Notice kind="alert">{error}</Notice>}
      <DialogActions>
        {() => (
          <>
            <Button variant="quiet" onClick={onCancel}>
              {t('bulk.cancel')}
            </Button>
            <Button type="submit" form={id} variant="primary" disabled={blocked || busy}>
              {t('bulk.start')}
            </Button>
          </>
        )}
      </DialogActions>
    </form>
  )
}

/** Действие без данных. */
export function PlainForm({ sources: _, ...form }: BulkFormProps) {
  return <BulkForm {...form} read={() => undefined} />
}

export function OwnerForm({ sources, ...form }: BulkFormProps) {
  const { t } = useTranslation('lists')
  const [owner, setOwner] = useState('')
  return (
    <BulkForm
      {...form}
      blocked={owner === ''}
      read={() => ({ ownerId: owner === 'queue' ? null : owner })}
    >
      <Field label={t('bulk.owner')}>
        <Select value={owner} onChange={(event) => setOwner(event.target.value)}>
          <option value="">—</option>
          <option value="queue">{t('bulk.queue')}</option>
          {sources.owners.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </Select>
      </Field>
    </BulkForm>
  )
}

export function StageForm({ sources, ...form }: BulkFormProps) {
  const { t } = useTranslation('lists')
  const [stage, setStage] = useState('')
  return (
    <BulkForm {...form} blocked={stage === ''} read={() => ({ stageId: stage })}>
      <Field label={t('bulk.stage')}>
        <Select value={stage} onChange={(event) => setStage(event.target.value)}>
          <option value="">—</option>
          {sources.pipelines.map((pipeline) => (
            <optgroup key={pipeline.id} label={pipeline.name}>
              {pipeline.stages.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </optgroup>
          ))}
        </Select>
      </Field>
    </BulkForm>
  )
}

export function WinForm({ sources: _, ...form }: BulkFormProps) {
  const { t } = useTranslation('deal-card')
  const wonAt = useMomentField()
  const read = () => {
    const at = wonAt.read()
    return at === null ? null : at === '' ? {} : { wonAt: at }
  }
  return (
    <BulkForm {...form} read={read}>
      <MomentInput label={t('fields.wonAt')} field={wonAt} />
    </BulkForm>
  )
}

export function LoseForm({ sources, ...form }: BulkFormProps) {
  const { t } = useTranslation('deals')
  const required = useLostReasonRequired(sources.projectId, sources.lostReasonRequired)
  const loss = useLossForm(required.data === true)
  if (sources.lostReasons === undefined) return <Progress label={t('lost.loading')} />
  return (
    <BulkForm {...form} blocked={loss.blocked} read={() => loss.read() as BulkParams | null}>
      <LossFields form={loss} groups={sources.lostReasons} />
    </BulkForm>
  )
}

export function LabelForm({ sources, ...form }: BulkFormProps) {
  const { t } = useTranslation('lists')
  const labels = useDealLabels(sources.projectId)
  const [labelId, setLabelId] = useState('')
  return (
    <BulkForm {...form} blocked={labelId === ''} read={() => ({ labelId })}>
      <Field label={t('bulk.label')}>
        <Select value={labelId} onChange={(event) => setLabelId(event.target.value)}>
          <option value="">—</option>
          {labels.data?.map((label) => (
            <option key={label.id} value={label.id}>
              {label.name}
            </option>
          ))}
        </Select>
      </Field>
    </BulkForm>
  )
}

const membersOf = (owners: readonly ListOwner[]): FieldMember[] =>
  owners.map((owner) => ({ userId: owner.id, name: owner.name, disabled: false }))

const live = (fields: readonly FieldDefinitionSummary[]) =>
  fields.filter((field) => field.archivedAt === null && field.purgeRequestedAt === null)

/** Своё поле: значение или «очистить». Поля групп «только чтение» не предлагаются. */
export function FieldForm({ sources, ...form }: BulkFormProps) {
  const { t } = useTranslation('lists')
  const { t: tFields } = useTranslation('custom-fields')
  const locale = useFieldLocale()
  const [code, setCode] = useState('')
  const [draft, setDraft] = useState<FieldDraft>('')
  const [clear, setClear] = useState(false)
  const [problem, setProblem] = useState<RequiredFieldProblem | null>(null)
  const { editable } = splitByAccess(live(sources.fields ?? []), sources.permissions)
  const field = editable.find((item) => item.code === code)

  const read = () => {
    if (!field) return null
    if (clear) return { custom: { [code]: null } }
    const checked = checkDraft(field, draft)
    const found = !checked.ok
      ? checked.problem
      : isEmptyFieldValue(checked.value)
        ? 'required'
        : null
    setProblem(found)
    return checked.ok && found === null ? { custom: { [code]: checked.value } } : null
  }
  if (sources.fields === undefined) return <Progress label={t('bulk.fieldsLoading')} />
  const name = field ? fieldName(field, locale) : ''
  return (
    <BulkForm {...form} blocked={!field} read={read}>
      <Field label={t('bulk.field')}>
        <Select
          value={code}
          onChange={(event) => {
            const next = editable.find((item) => item.code === event.target.value)
            setCode(event.target.value)
            setDraft(next ? initialDraft(next.type, undefined) : '')
            setProblem(null)
          }}
        >
          <option value="">—</option>
          {editable.map((item) => (
            <option key={item.id} value={item.code}>
              {fieldName(item, locale)}
            </option>
          ))}
        </Select>
      </Field>
      {field && !clear && (
        <Field
          label={t('bulk.fieldValue')}
          error={
            problem === null
              ? undefined
              : problem === 'required'
                ? t('bulk.fieldEmpty')
                : tFields(`problems.${problemKey(field.type, problem)}`)
          }
        >
          <FieldEditor
            field={field}
            label={name}
            draft={draft}
            onDraft={(next) => {
              setDraft(next)
              setProblem(null)
            }}
            value={undefined}
            members={membersOf(sources.owners)}
            invalid={problem !== null}
          />
        </Field>
      )}
      {field && (
        <Checkbox
          label={t('bulk.fieldClear')}
          checked={clear}
          onChange={(event) => setClear(event.target.checked)}
        />
      )}
    </BulkForm>
  )
}

/** Сумма API: до 12 цифр и две после запятой (new-deal-dialog.tsx). */
const AMOUNT = /^\d{1,12}([.,]\d{1,2})?$/

export function AmountForm({ sources: _, ...form }: BulkFormProps) {
  const { t } = useTranslation('lists')
  const { t: tDeals } = useTranslation('deals')
  const [amount, setAmount] = useState('')
  const [currency, setCurrency] = useState<string>(DEAL_CURRENCIES[0])
  const [invalid, setInvalid] = useState(false)
  const read = () => {
    const sum = amount.trim()
    const valid = AMOUNT.test(sum)
    setInvalid(!valid)
    return valid ? { amount: Number(sum.replace(',', '.')), currency } : null
  }
  return (
    <BulkForm {...form} blocked={amount.trim() === ''} read={read}>
      <Field
        label={tDeals('newDeal.amount')}
        hint={t('bulk.amountHint')}
        error={invalid ? tDeals('newDeal.amountInvalid') : undefined}
      >
        <Input
          inputMode="decimal"
          value={amount}
          onChange={(event) => {
            setAmount(event.target.value)
            setInvalid(false)
          }}
        />
      </Field>
      <Field label={tDeals('newDeal.currency')}>
        <Select value={currency} onChange={(event) => setCurrency(event.target.value)}>
          {DEAL_CURRENCIES.map((code) => (
            <option key={code} value={code}>
              {code}
            </option>
          ))}
        </Select>
      </Field>
    </BulkForm>
  )
}

export function CloseDateForm({ sources: _, ...form }: BulkFormProps) {
  const { t } = useTranslation('lists')
  const { t: tDeals } = useTranslation('deals')
  const dateProblem = useDateProblem()
  const [date, setDate] = useState('')
  const [clear, setClear] = useState(false)
  const [error, setError] = useState<string>()
  const read = () => {
    if (clear) return { expectedCloseDate: null }
    const problem = dateProblem('date', date)
    setError(problem ?? undefined)
    return problem === null ? { expectedCloseDate: date } : null
  }
  return (
    <BulkForm {...form} blocked={!clear && date === ''} read={read}>
      {!clear && (
        <Field label={tDeals('newDeal.expectedCloseDate')} error={error}>
          <DateInput
            type="date"
            value={date}
            onValue={(value) => {
              setDate(value)
              setError(undefined)
            }}
          />
        </Field>
      )}
      <Checkbox
        label={t('bulk.dateClear')}
        checked={clear}
        onChange={(event) => setClear(event.target.checked)}
      />
    </BulkForm>
  )
}

/** Задача каждой сделке: короткая форма — тип, тема, начало, заметка, ответственный. */
export function TaskTemplateForm({ sources, ...form }: BulkFormProps) {
  const { t } = useTranslation('lists')
  const { t: tTasks } = useTranslation('tasks')
  const api = useTasksApi()
  const { projectId } = sources
  const types = useQuery({
    queryKey: tasksQueryKey(projectId, 'types'),
    queryFn: () => api.types(projectId),
  })
  const owners = useQuery({
    queryKey: tasksQueryKey(projectId, 'owners'),
    queryFn: () => api.owners(projectId),
  })
  const dateProblem = useDateProblem()
  const [chosenType, setChosenType] = useState<string | null>(null)
  const [subject, setSubject] = useState('')
  const [date, setDate] = useState(() => todayIso())
  const [time, setTime] = useState('')
  const [note, setNote] = useState('')
  const [owner, setOwner] = useState('')
  const [problems, setProblems] = useState<{ date?: string; time?: string }>({})
  if (types.isError || owners.isError) return <Notice kind="alert">{tTasks('errors.load')}</Notice>
  if (!types.data || !owners.data) return <Progress label={tTasks('form.loading')} />

  const offered = types.data.filter((type) => type.archivedAt === null)
  const typeId = chosenType ?? offered[0]?.id ?? ''
  const read = () => {
    const wrongDate = dateProblem('date', date)
    const wrongTime = date === '' ? null : dateProblem('time', time)
    setProblems({
      ...(wrongDate === null ? {} : { date: wrongDate }),
      ...(wrongTime === null ? {} : { time: wrongTime }),
    })
    if (wrongDate !== null || wrongTime !== null) return null
    // Конец задачи на время — через полчаса, как в форме задачи.
    const input = toInput({
      ...newDraft({
        typeId,
        ownerId: owner,
        links: { deal: null, contacts: [], organization: null },
        startDate: date,
        startTime: date === '' ? '' : time,
      }),
      subject,
      note,
    })
    const { startDate, startTime, endDate, endTime } = input
    return Object.fromEntries(
      Object.entries({
        typeId,
        subject: input.subject,
        startDate,
        startTime,
        endDate,
        endTime,
        note: input.note,
        ownerId: owner === '' ? null : owner,
      }).filter(([, value]) => value !== null),
    )
  }
  return (
    <BulkForm {...form} blocked={typeId === ''} read={read}>
      <Field label={tTasks('form.subject')}>
        <Input
          value={subject}
          maxLength={MAX_TASK_SUBJECT_LENGTH}
          placeholder={offered.find((type) => type.id === typeId)?.name ?? ''}
          onChange={(event) => setSubject(event.target.value)}
        />
      </Field>
      <TaskTypeChips
        single
        legend={tTasks('form.type')}
        legendClassName="ui-field__label"
        types={offered}
        value={[typeId]}
        onChange={(value) => setChosenType(value[0] ?? null)}
      />
      <div className="bulk-form__pair">
        <Field label={tTasks('form.startDate')} error={problems.date}>
          <DateInput type="date" value={date} onValue={setDate} />
        </Field>
        <Field label={tTasks('form.startTime')} error={problems.time}>
          <DateInput type="time" disabled={date === ''} value={time} onValue={setTime} />
        </Field>
      </div>
      <Field label={tTasks('form.note')}>
        <Textarea rows={3} value={note} onChange={(event) => setNote(event.target.value)} />
      </Field>
      <Field label={tTasks('form.owner')}>
        <Select value={owner} onChange={(event) => setOwner(event.target.value)}>
          <option value="">{t('bulk.taskOwner')}</option>
          {owners.data.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </Select>
      </Field>
    </BulkForm>
  )
}

/**
 * Перенос в воронку. Обязательные поля нового этапа — в форме: значение получат сделки, у которых
 * поле пустое; оставили пустым — такие сделки попадут в журнал ошибок, остальные перенесутся.
 */
export function MoveForm({ sources, ...form }: BulkFormProps) {
  const { t } = useTranslation('lists')
  const { t: tCard } = useTranslation('deal-card')
  const { pipelines, permissions } = sources
  const [pipelineId, setPipelineId] = useState('')
  const [stageId, setStageId] = useState('')
  const [drafts, setDrafts] = useState<Record<string, FieldDraft>>({})
  const [problems, setProblems] = useState<Record<string, RequiredFieldProblem>>({})
  const pipeline = pipelines.find((item) => item.id === pipelineId)
  const { editable, readOnly } = splitByAccess(
    pipeline ? requiredFor(sources.fields ?? [], pipeline, { stageId }) : [],
    permissions,
  )
  const draftOf = (field: FieldDefinitionSummary) =>
    drafts[field.code] ?? initialDraft(field.type, undefined)

  const read = () => {
    const custom: Record<string, unknown> = {}
    const wrong: Record<string, RequiredFieldProblem> = {}
    for (const field of editable) {
      const checked = checkDraft(field, draftOf(field))
      if (!checked.ok) wrong[field.code] = checked.problem
      else if (!isEmptyFieldValue(checked.value)) custom[field.code] = checked.value
    }
    setProblems(wrong)
    if (Object.keys(wrong).length > 0) return null
    return { pipelineId, stageId, ...(Object.keys(custom).length > 0 ? { custom } : {}) }
  }
  if (sources.fields === undefined) return <Progress label={t('bulk.fieldsLoading')} />
  return (
    <BulkForm {...form} blocked={stageId === ''} read={read}>
      <Field label={tCard('move.pipeline')}>
        <Select
          value={pipelineId}
          onChange={(event) => {
            const next = pipelines.find((item) => item.id === event.target.value)
            setPipelineId(event.target.value)
            setStageId(next?.stages[0]?.id ?? '')
            setProblems({})
          }}
        >
          <option value="">—</option>
          {pipelines.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </Select>
      </Field>
      {pipeline && (
        <Field label={tCard('move.stage')}>
          <Select
            value={stageId}
            onChange={(event) => {
              setStageId(event.target.value)
              setProblems({})
            }}
          >
            {pipeline.stages.map((stage) => (
              <option key={stage.id} value={stage.id}>
                {stage.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {editable.length + readOnly.length > 0 && (
        <fieldset className="bulk-form__required">
          <legend className="ui-field__label">{t('bulk.required')}</legend>
          <p className="ui-field__hint">{t('bulk.requiredHint')}</p>
          <RequiredFieldInputs
            fields={editable}
            readOnly={readOnly}
            drafts={Object.fromEntries(editable.map((field) => [field.code, draftOf(field)]))}
            onDraft={(code, draft) => {
              setDrafts((current) => ({ ...current, [code]: draft }))
              setProblems({})
            }}
            problems={problems}
            members={membersOf(sources.owners)}
          />
        </fieldset>
      )}
    </BulkForm>
  )
}
