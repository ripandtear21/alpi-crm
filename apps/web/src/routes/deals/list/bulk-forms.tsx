import {
  type FieldDefinitionSummary,
  fieldName,
  type LostReasonGroupSummary,
  MAX_TASK_SUBJECT_LENGTH,
  type PipelineRequiredFields,
  type PipelineSummary,
  type RolePermissions,
  todayIn,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CurrencySelect,
  useCurrencyChoice,
} from '../../../components/currencies/currencies-api.tsx'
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
import { RequiredFieldInputs } from '../../../components/custom-fields/required-field-inputs.tsx'
import {
  type RequiredFieldProblem,
  requiredDrafts,
  requiredFor,
  splitByAccess,
} from '../../../components/custom-fields/required-fields.ts'
import { DateInput, useDateProblem } from '../../../components/date-input/date-input.tsx'
import { useDealLabels } from '../../../components/deal-labels/deal-labels-api.tsx'
import { newDraft, toInput } from '../../../components/task-form/task-draft.ts'
import type { TaskOwner, TaskTypeSummary } from '../../../components/task-form/tasks-api.ts'
import { tasksQueryKey, useTasksApi } from '../../../components/task-form/tasks-api-context.tsx'
import { TaskTypeChips } from '../../../components/task-type-chips/task-type-chips.tsx'
import { useZones } from '../../../format/format-provider.tsx'
import { useZoneHint } from '../../../format/zone-mark.tsx'
import { toProject, typedInstant } from '../../../format/zones.ts'
import { Button } from '../../../ui/button.tsx'
import { Checkbox } from '../../../ui/checkbox.tsx'
import { DialogActions } from '../../../ui/dialog.tsx'
import { Notice, Progress } from '../../../ui/feedback.tsx'
import { Field, Input, Select, Textarea } from '../../../ui/field.tsx'
import { DEAL_AMOUNT_INPUT } from '../deals-api.ts'
import { LossFields, useLossForm } from '../lost-dialog.tsx'
import { useLostReasonRequired } from '../lost-reason-required.ts'
import { MomentInput, useMomentField } from '../moment-field.tsx'
import { liveFields } from './custom-values.ts'
import type { ListOwner } from './lists-api.ts'
import { useMoveFill } from './move-fill.tsx'

// Данные массового действия (тикет crm-deals/29): у каждого действия своя форма, поля — те же, что
// в карточке сделки. Форма отдаёт параметры операции (`params` запроса `POST /v1/bulk-jobs`),
// запускает её окно (bulk-window.tsx). Кнопки формы — в подвале окна. Каркас формы, дата и
// справочник с «повторить» — общие с действиями над задачами (routes/tasks/tasks-bulk.tsx).

export type BulkParams = Record<string, unknown>

/** Справочник, без которого форму не показать, — ответ useQuery. */
export interface Directory<T> {
  data: T | undefined
  isError: boolean
  isFetching: boolean
  refetch: () => unknown
}

/** Что формам нужно от экрана списка. */
export interface BulkSources {
  projectId: string
  /** Кто запускает: без права «передача сделок» ответственным ставится только он сам. */
  userId: string
  permissions: RolePermissions
  /** Обязательные поля воронки, кроме своих полей сделки, — форме переноса. */
  requiredFields: (projectId: string, pipelineId: string) => Promise<PipelineRequiredFields>
  /** Действующие воронки. */
  pipelines: PipelineSummary[]
  /** Кому можно передать сделку. */
  owners: ListOwner[]
  lostReasons: Directory<LostReasonGroupSummary[]>
  lostReasonRequired: (projectId: string) => Promise<boolean>
  /** Поля сделки, видимые роли. */
  fields: Directory<FieldDefinitionSummary[]>
}

export interface BulkFormProps<Sources = BulkSources> {
  sources: Sources
  busy: boolean
  /** Отказ в запуске. */
  error: string | null
  onCancel: () => void
  onStart: (params?: BulkParams) => void
}

/** Форма со справочником: пока он не прочитан — ход загрузки, а при отказе — ошибка и «повторить». */
export function WithDirectory<T>({
  directory,
  loading,
  children,
}: {
  directory: Directory<T>
  /** Подпись хода загрузки. */
  loading: string
  children: (data: T) => ReactNode
}) {
  const { t } = useTranslation('lists')
  if (directory.data !== undefined) return children(directory.data)
  if (!directory.isError) return <Progress label={loading} />
  return (
    <div className="bulk-form">
      <Notice kind="alert">{t('bulk.directoryFailed')}</Notice>
      <div>
        <Button busy={directory.isFetching} onClick={() => void directory.refetch()}>
          {t('bulk.retry')}
        </Button>
      </div>
    </div>
  )
}

/** Каркас формы: поля, отказ и кнопки. `read` — параметры; null — ошибка, она уже у поля. */
export function BulkForm({
  busy,
  error,
  onCancel,
  onStart,
  blocked = false,
  read,
  children,
}: Omit<BulkFormProps<unknown>, 'sources'> & {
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
export function PlainForm({ sources: _, ...form }: BulkFormProps<unknown>) {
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
  const wonAt = useMomentField('project')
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
  return (
    <WithDirectory directory={sources.lostReasons} loading={t('lost.loading')}>
      {(groups) => (
        <BulkForm {...form} blocked={loss.blocked} read={() => loss.read() as BulkParams | null}>
          <LossFields form={loss} groups={groups} />
        </BulkForm>
      )}
    </WithDirectory>
  )
}

export function LabelForm({ sources, ...form }: BulkFormProps) {
  const { t } = useTranslation('lists')
  const labels = useDealLabels(sources.projectId)
  const [labelId, setLabelId] = useState('')
  return (
    <WithDirectory directory={labels} loading={t('bulk.labelsLoading')}>
      {(items) => (
        <BulkForm {...form} blocked={labelId === ''} read={() => ({ labelId })}>
          <Field label={t('bulk.label')}>
            <Select value={labelId} onChange={(event) => setLabelId(event.target.value)}>
              <option value="">—</option>
              {items.map((label) => (
                <option key={label.id} value={label.id}>
                  {label.name}
                </option>
              ))}
            </Select>
          </Field>
        </BulkForm>
      )}
    </WithDirectory>
  )
}

const membersOf = (owners: readonly ListOwner[]): FieldMember[] =>
  owners.map((owner) => ({ userId: owner.id, name: owner.name, disabled: false }))

/** Своё поле: значение или «очистить». Поля групп «только чтение» не предлагаются. */
export function FieldForm(props: BulkFormProps) {
  const { t } = useTranslation('lists')
  return (
    <WithDirectory directory={props.sources.fields} loading={t('bulk.fieldsLoading')}>
      {(fields) => <FieldInputs {...props} fields={fields} />}
    </WithDirectory>
  )
}

type WithFields = BulkFormProps & { fields: FieldDefinitionSummary[] }

function FieldInputs({ sources, fields, ...form }: WithFields) {
  const { t } = useTranslation('lists')
  const { t: tFields } = useTranslation('custom-fields')
  const locale = useFieldLocale()
  const [code, setCode] = useState('')
  const [draft, setDraft] = useState<FieldDraft>('')
  const [clear, setClear] = useState(false)
  const [problem, setProblem] = useState<RequiredFieldProblem | null>(null)
  const { editable } = splitByAccess(liveFields(fields), sources.permissions)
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
            projectId={sources.projectId}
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

export function AmountForm({ sources: { projectId }, ...form }: BulkFormProps) {
  const { t } = useTranslation('lists')
  const { t: tDeals } = useTranslation('deals')
  const [amount, setAmount] = useState('')
  const [currency, setCurrency] = useCurrencyChoice(projectId)
  const [invalid, setInvalid] = useState(false)
  const read = () => {
    const sum = amount.trim()
    const valid = DEAL_AMOUNT_INPUT.test(sum)
    setInvalid(!valid)
    return valid ? { amount: Number(sum.replace(',', '.')), currency } : null
  }
  return (
    <BulkForm {...form} blocked={amount.trim() === '' || currency === ''} read={read}>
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
        <CurrencySelect
          projectId={projectId}
          value={currency}
          onChange={(event) => setCurrency(event.target.value)}
        />
      </Field>
    </BulkForm>
  )
}

export function CloseDateForm({ sources: _, ...form }: BulkFormProps) {
  const { t } = useTranslation('deals')
  return <DateForm {...form} param="expectedCloseDate" label={t('newDeal.expectedCloseDate')} />
}

/** Дата или «убрать дату» (null) — параметром `param`. */
export function DateForm({
  param,
  label,
  hint,
  clearHint,
  ...form
}: Omit<BulkFormProps<unknown>, 'sources'> & {
  param: string
  label: string
  hint?: string
  /** Что будет, когда дату убирают. */
  clearHint?: string
}) {
  const { t } = useTranslation('lists')
  const dateProblem = useDateProblem()
  const [date, setDate] = useState('')
  const [clear, setClear] = useState(false)
  const [error, setError] = useState<string>()
  const read = () => {
    if (clear) return { [param]: null }
    const problem = dateProblem('date', date)
    setError(problem ?? undefined)
    return problem === null ? { [param]: date } : null
  }
  return (
    <BulkForm {...form} blocked={!clear && date === ''} read={read}>
      {!clear && (
        <Field label={label} hint={hint} error={error}>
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
      {clear && clearHint && <p className="ui-field__hint">{clearHint}</p>}
    </BulkForm>
  )
}

/** Задача каждой сделке: короткая форма — тип, тема, начало, заметка, ответственный. */
export function TaskTemplateForm({ sources: { projectId }, ...form }: BulkFormProps) {
  const { t } = useTranslation('tasks')
  const api = useTasksApi()
  const types = useQuery({
    queryKey: tasksQueryKey(projectId, 'types'),
    queryFn: () => api.types(projectId),
  })
  const owners = useQuery({
    queryKey: tasksQueryKey(projectId, 'owners'),
    queryFn: () => api.owners(projectId),
  })
  return (
    <WithDirectory directory={types} loading={t('form.loading')}>
      {(all) => (
        <WithDirectory directory={owners} loading={t('form.loading')}>
          {(people) => <TaskTemplateInputs {...form} types={all} owners={people} />}
        </WithDirectory>
      )}
    </WithDirectory>
  )
}

function TaskTemplateInputs({
  types,
  owners,
  ...form
}: Omit<BulkFormProps, 'sources'> & { types: TaskTypeSummary[]; owners: TaskOwner[] }) {
  const { t } = useTranslation('lists')
  const { t: tTasks } = useTranslation('tasks')
  const dateProblem = useDateProblem()
  const [chosenType, setChosenType] = useState<string | null>(null)
  const [subject, setSubject] = useState('')
  // Дата и время — часами смотрящего, с которыми окно открылось (тикет crm-build/35).
  const [zones] = useState(useZones())
  const zoneHint = useZoneHint(zones)
  const [date, setDate] = useState(() => todayIn(zones.viewer))
  const [time, setTime] = useState('')
  const [note, setNote] = useState('')
  const [owner, setOwner] = useState('')
  const [problems, setProblems] = useState<{ date?: string; time?: string }>({})

  const offered = types.filter((type) => type.archivedAt === null)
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
    const typed = toInput({
      ...newDraft({
        today: date,
        typeId,
        ownerId: owner,
        links: { deal: null, contacts: [], organization: null },
        startTime: date === '' ? '' : time,
      }),
      subject,
      note,
    })
    const { startDate, startTime, endDate, endTime } = toProject(typed, zones)
    return Object.fromEntries(
      Object.entries({
        typeId,
        subject: typed.subject,
        startDate,
        startTime,
        endDate,
        endTime,
        note: typed.note,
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
        <Field
          label={tTasks('form.startTime')}
          hint={zoneHint('viewer', typedInstant(`${date}T${time}`, zones.viewer))}
          error={problems.time}
        >
          <DateInput type="time" disabled={date === ''} value={time} onValue={setTime} />
        </Field>
      </div>
      <Field label={tTasks('form.note')}>
        <Textarea rows={3} value={note} onChange={(event) => setNote(event.target.value)} />
      </Field>
      <Field label={tTasks('form.owner')}>
        <Select value={owner} onChange={(event) => setOwner(event.target.value)}>
          <option value="">{t('bulk.taskOwner')}</option>
          {owners.map((item) => (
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
 * Перенос в воронку. Обязательные поля нового этапа — в форме (системные — move-fill.tsx): значение
 * получат сделки, у которых поле пустое; оставили пустым — такие сделки останутся на месте и попадут в
 * журнал ошибок, остальные перенесутся.
 */
export function MoveForm(props: BulkFormProps) {
  const { t } = useTranslation('lists')
  return (
    <WithDirectory directory={props.sources.fields} loading={t('bulk.fieldsLoading')}>
      {(fields) => <MoveInputs {...props} fields={fields} />}
    </WithDirectory>
  )
}

function MoveInputs({ sources, fields, ...form }: WithFields) {
  const { t } = useTranslation('lists')
  const { t: tCard } = useTranslation('deal-card')
  const { pipelines, permissions } = sources
  const [pipelineId, setPipelineId] = useState('')
  const [stageId, setStageId] = useState('')
  const [edited, setEdited] = useState<Record<string, FieldDraft>>({})
  const [problems, setProblems] = useState<Record<string, RequiredFieldProblem>>({})
  const pipeline = pipelines.find((item) => item.id === pipelineId)
  const { editable, readOnly } = splitByAccess(
    pipeline ? requiredFor(fields, pipeline, { stageId }) : [],
    permissions,
  )
  const drafts = { ...requiredDrafts(editable), ...edited }
  const fill = useMoveFill({ sources, pipeline, stageId })

  const read = () => {
    const custom: Record<string, unknown> = {}
    const wrong: Record<string, RequiredFieldProblem> = {}
    for (const field of editable) {
      const checked = checkDraft(field, drafts[field.code] ?? '')
      if (!checked.ok) wrong[field.code] = checked.problem
      else if (!isEmptyFieldValue(checked.value)) custom[field.code] = checked.value
    }
    setProblems(wrong)
    const filled = fill.collect()
    if (Object.keys(wrong).length > 0 || filled === null) return null
    return {
      pipelineId,
      stageId,
      ...(Object.keys(custom).length > 0 ? { custom } : {}),
      ...(Object.keys(filled).length > 0 ? { fill: filled } : {}),
    }
  }
  return (
    <BulkForm {...form} blocked={stageId === '' || fill.pending} read={read}>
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
      {fill.pending && <Progress label={t('bulk.requiredLoading')} />}
      {(editable.length + readOnly.length > 0 || fill.inputs || fill.rest) && (
        <fieldset className="bulk-form__required">
          <legend className="ui-field__label">{t('bulk.required')}</legend>
          {(editable.length > 0 || fill.inputs) && (
            <p className="ui-field__hint">{t('bulk.requiredHint')}</p>
          )}
          {fill.inputs}
          <RequiredFieldInputs
            projectId={sources.projectId}
            fields={editable}
            readOnly={readOnly}
            drafts={drafts}
            onDraft={(code, draft) => {
              setEdited((current) => ({ ...current, [code]: draft }))
              setProblems({})
            }}
            problems={problems}
            members={membersOf(sources.owners)}
          />
          {fill.rest}
        </fieldset>
      )}
    </BulkForm>
  )
}
