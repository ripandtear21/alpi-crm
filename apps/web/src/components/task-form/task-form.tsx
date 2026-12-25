import {
  MAX_TASK_LOCATION_LENGTH,
  MAX_TASK_NOTE_LENGTH,
  MAX_TASK_SUBJECT_LENGTH,
  TASK_PRIORITIES,
  todayIn,
} from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormat, useZones } from '../../format/format-provider.tsx'
import { ZoneMark } from '../../format/zone-mark.tsx'
import { ownClock, toViewer, typedInstant, type Zones } from '../../format/zones.ts'
import { useHeld } from '../../held-data.ts'
import { Button } from '../../ui/button.tsx'
import { Checkbox } from '../../ui/checkbox.tsx'
import { DialogActions } from '../../ui/dialog.tsx'
import { ExternalLink, httpsUrl } from '../../ui/external-link.tsx'
import { Progress } from '../../ui/feedback.tsx'
import { Field, Input, Select, Textarea } from '../../ui/field.tsx'
import { DateInput, finishedOnly, UNFINISHED, useDateProblem } from '../date-input/date-input.tsx'
import { FromPipedriveSection } from '../from-pipedrive/unaccepted-list.tsx'
import { useLengthLimit } from '../note-editor/use-length-limit.ts'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import { DayColumn, type DayColumnTask } from '../task-calendar/day-column.tsx'
import { TaskTypeChips } from '../task-type-chips/task-type-chips.tsx'
import { ValueListSelect } from '../value-lists/value-lists-api.tsx'
import { LinkField } from './link-field.tsx'
import {
  changedFields,
  DURATION_OPTIONS,
  draftOf,
  durationOf,
  endsBeforeStart,
  inputOf,
  newDraft,
  requestOf,
  type TaskDraft,
  withDuration,
  withStartDate,
  withStartTime,
} from './task-draft.ts'
import { useTaskErrorText } from './task-errors.ts'
import { TaskFiles } from './task-files.tsx'
import type { Task, TaskAnchor, TaskLinks, TaskOwner, TaskTypeSummary } from './tasks-api.ts'
import { tasksQueryKey, useTasksApi } from './tasks-api-context.tsx'
import { useCompleteTask } from './use-complete-task.ts'
import './task-form.css'

// Форма задачи (тикет crm-tasks/05) — одна для окна TaskDialog и вкладки «Задача» в ленте
// карточки, вид как в нашем Pipedrive: тема, тип кнопками-значками, «з — по» с тривалістю,
// важность, «вільно / зайнято», заметка, ответственный, сделка, люди, организация, «Позначити
// як виконане» с «Результат»; справа — календарь дня ответственного на выбранную дату.
// Сетка полей (тикет crm-pipedrive-look/58; Pipedrive §5.3): все поля обычной высоты, подписи
// одного стиля (task-form.css) и по одной на поле; тип — ряд чипов с «▾» (TaskTypeChips в режиме
// одного типа), время — одной строкой [дата][час] – [час][дата] под подписью «Час» (у самих
// полей — только доступные имена), «Важливість», «Показувати як» и «Тривалість» — узкими полями
// одним рядом.
// Файлы сохранённой задачи (тикет crm-pipedrive-sync/46) — под заметкой (task-files.tsx), непринятые
// значения Pipedrive (тикет crm-pipedrive-sync/45) — последними, перед «Позначити як виконане».
// Дата необязательна (тикет crm-tasks/16): «Без дати» снимает её вместе со временем, снятая отметка
// возвращает прежние дату и время; до сохранения они остаются в черновике.
// Дата и время — часами того, кто вводит (тикет crm-build/35). Пояса форма запоминает при открытии:
// сменили пояс в другой вкладке — введённое остаётся и понимается по-прежнему, пояс — в подписи.

/** Начальные значения новой задачи (окно «следующая задача», клик по сетке календаря). */
export interface TaskDefaults {
  /** Тип, если он не в архиве; иначе — первый тип со значком typeIcon, иначе первый тип. */
  typeId?: string
  /** Ключ значка типа по умолчанию (`task` — «Задача» подсказки после выигрыша). */
  typeIcon?: string
  ownerId?: string
  startDate?: string
  startTime?: string | null
  endDate?: string
  endTime?: string | null
}

export interface TaskFormProps {
  projectId: string
  /** Ответственный новой задачи по умолчанию — «я». */
  currentUserId: string
  /** Изменить эту задачу; без неё — новая. */
  task?: Task
  /** Новая задача из записи: сделка подставляет свой основной контакт и организацию. */
  anchor?: TaskAnchor
  /** Новая задача с привязкой этой задачи (окно «Запланувати наступну задачу»). */
  linksOf?: Pick<Task, 'dealId' | 'organizationId' | 'contactIds'>
  defaults?: TaskDefaults
  /** Задача сохранена (и, если отмечена, выполнена). */
  onSaved?: (task: Task) => void
  /** Кнопка «Скасувати»; без обработчика кнопки нет. */
  onCancel?: () => void
  /** Подпись кнопки отмены вместо «Скасувати» («Пропустити» окна следующей задачи). */
  cancelLabel?: string
  /** Человек начал: набирает текст, изменил любое поле или отправил форму как есть. */
  onEdited?: () => void
}

/** Дата и время задачи: порядок проверки перед сохранением. */
const DATE_FIELDS = ['startDate', 'startTime', 'endTime', 'endDate'] as const
type DateField = (typeof DATE_FIELDS)[number]

const NO_LINKS: TaskLinks = { deal: null, contacts: [], organization: null }

/**
 * Справочники формы: типы, ответственные и подписи привязки. Пока грузятся — индикатор. Прочитаны —
 * форма с введённым остаётся, что бы ни ответило перечитывание (held-data.ts).
 */
export function TaskForm(props: TaskFormProps) {
  const { t } = useTranslation('tasks')
  const api = useTasksApi()
  const { projectId, task, anchor, linksOf } = props
  const linksKey = tasksQueryKey(
    projectId,
    'links',
    task?.id ?? null,
    anchor ?? null,
    linksOf ? [linksOf.dealId, linksOf.organizationId, linksOf.contactIds] : null,
  )
  const typesQuery = useQuery({
    queryKey: tasksQueryKey(projectId, 'types'),
    queryFn: () => api.types(projectId),
  })
  const ownersQuery = useQuery({
    queryKey: tasksQueryKey(projectId, 'owners'),
    queryFn: () => api.owners(projectId),
  })
  const linksQuery = useQuery({
    queryKey: linksKey,
    queryFn: () => {
      const source = task ?? linksOf
      if (source) return api.linkNames(projectId, source)
      return anchor ? api.anchorLinks(projectId, anchor) : NO_LINKS
    },
    // Подписи — снимок на момент открытия формы: перечитывание не должно сбрасывать черновик.
    staleTime: Number.POSITIVE_INFINITY,
  })

  const types = useHeld(typesQuery.data, projectId)
  const owners = useHeld(ownersQuery.data, projectId)
  const links = useHeld(linksQuery.data, JSON.stringify(linksKey))
  if (!types || !owners || !links) {
    if (!typesQuery.isError && !ownersQuery.isError && !linksQuery.isError) {
      return <Progress label={t('form.loading')} />
    }
    return (
      <p className="task-form__error" role="alert">
        {t('errors.load')}
      </p>
    )
  }
  return <TaskFormBody {...props} types={types} owners={owners} links={links} />
}

function TaskFormBody({
  projectId,
  currentUserId,
  task,
  defaults,
  onSaved,
  onCancel,
  cancelLabel,
  onEdited,
  types,
  owners,
  links,
}: TaskFormProps & { types: TaskTypeSummary[]; owners: TaskOwner[]; links: TaskLinks }) {
  const { t } = useTranslation('tasks')
  const api = useTasksApi()
  const queryClient = useQueryClient()
  const complete = useCompleteTask(projectId)
  const errorText = useTaskErrorText()
  const formId = useId()
  const [zones] = useState(useZones())
  // Сохранённая задача, как её видит этот человек.
  const [shown] = useState(() => task && toViewer(task, zones))
  // Архивный тип не предлагается; у старой задачи её тип остаётся кнопкой.
  const offered = types.filter((type) => type.archivedAt === null || type.id === task?.typeId)
  const [draft, setDraft] = useState<TaskDraft>(() =>
    shown
      ? draftOf(shown, links)
      : newDraft({
          today: todayIn(zones.viewer),
          typeId:
            (
              offered.find((type) => type.id === defaults?.typeId) ??
              offered.find((type) => type.icon === defaults?.typeIcon) ??
              offered[0]
            )?.id ?? '',
          ownerId: defaults?.ownerId ?? currentUserId,
          links,
          startDate: defaults?.startDate,
          startTime: defaults?.startTime,
          endDate: defaults?.endDate,
          endTime: defaults?.endTime,
        }),
  )
  const [invalid, setInvalid] = useState<string | null>(null)
  const [badDate, setBadDate] = useState<DateField | null>(null)
  const dateProblem = useDateProblem()
  // Последние дописанные дата и время начала: от них считается конец, пока начало переписывают.
  const wholeStart = useRef({ startDate: draft.startDate, startTime: draft.startTime })
  // Уже сохранённая задача: повтор после отказа «виконано» не создаёт вторую такую же.
  const [stored, setStored] = useState<Task | undefined>(task)

  const save = useMutation({
    mutationFn: async (value: TaskDraft) => {
      const input = requestOf(value, stored, zones)
      let saved: Task
      if (stored) {
        const change = changedFields(inputOf(stored), input)
        saved =
          Object.keys(change).length > 0 ? await api.update(projectId, stored.id, change) : stored
      } else {
        saved = await api.create(projectId, input)
      }
      setStored(saved)
      const result = value.result === '' ? null : value.result
      if (value.done && (saved.doneAt === null || saved.result !== result)) {
        // Смена «Результату» уже выполненной задачи — не новое «виконано»: окна следующей нет.
        saved = await complete.mutateAsync({
          taskId: saved.id,
          result,
          offerNext: saved.doneAt === null,
        })
      } else if (!value.done && saved.doneAt !== null) {
        saved = await api.reopen(projectId, saved.id)
      }
      setStored(saved)
      return saved
    },
    onSuccess: async (saved) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId) }),
        queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'timeline') }),
      ])
      onSaved?.(saved)
    },
  })

  const update = (next: TaskDraft) => {
    setInvalid(null)
    setBadDate(null)
    setDraft(next)
    onEdited?.()
  }
  const set = <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) =>
    update({ ...draft, [key]: value })
  // Недописанное начало конец задачи не трогает: допишут — длительность останется прежней.
  const setStart = (key: 'startDate' | 'startTime', value: string) => {
    // Дату убрали: конец и время — прежние, но не видны и не сохраняются, пока её не вернут.
    if (value === UNFINISHED || (key === 'startDate' && value === '')) return set(key, value)
    const moved = (key === 'startDate' ? withStartDate : withStartTime)(
      { ...draft, ...wholeStart.current },
      value,
    )
    wholeStart.current = { ...wholeStart.current, [key]: value }
    update({ ...moved, startDate: draft.startDate, startTime: draft.startTime, [key]: value })
  }

  const undated = draft.startDate === ''
  // Без maxLength у поля: оно молча обрезает вставленный текст (тикет crm-deals/24).
  const noteLimit = useLengthLimit(draft.note.trim().length, MAX_TASK_NOTE_LENGTH, 'text')

  const locationLimit = useLengthLimit(
    draft.location.trim().length,
    MAX_TASK_LOCATION_LENGTH,
    'text',
  )
  const locationUrl = httpsUrl(draft.location)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    onEdited?.()
    if (draft.typeId === '') return setInvalid(t('errors.typeRequired'))
    for (const field of undated ? [] : DATE_FIELDS) {
      const type = field === 'startDate' || field === 'endDate' ? 'date' : 'time'
      const problem = dateProblem(type, draft[field], shown?.[field])
      if (problem !== null) {
        setBadDate(field)
        return setInvalid(t('errors.dateField', { field: t(`form.${field}`), problem }))
      }
    }
    if (endsBeforeStart(draft)) return setInvalid(t('errors.endBeforeStart'))
    if (noteLimit.error) return setInvalid(`${t('form.note')}: ${noteLimit.error}`)
    if (locationLimit.error) return setInvalid(`${t('form.location')}: ${locationLimit.error}`)
    save.mutate(draft)
  }

  const duration = durationOf(draft)
  const durations: number[] = [...DURATION_OPTIONS]
  if (duration !== null && duration > 0 && !durations.includes(duration)) {
    durations.push(duration)
    durations.sort((a, b) => a - b)
  }
  const durationText = (minutes: number) => {
    const h = Math.floor(minutes / 60)
    const m = minutes % 60
    if (h === 0) return t('duration.minutes', { m })
    return m === 0 ? t('duration.hours', { h }) : t('duration.hoursMinutes', { h, m })
  }
  const ownerOptions = owners.some((owner) => owner.id === draft.ownerId)
    ? owners
    : [...owners, { id: draft.ownerId, name: t('form.hidden') }]
  const error = invalid ?? (save.isError ? errorText(save.error) : null)
  const title = task ? t('form.edit') : t('form.new')
  const typeName = types.find((type) => type.id === draft.typeId)?.name ?? ''

  return (
    <div className="task-form">
      <form
        id={formId}
        className="task-form__fields"
        aria-label={title}
        onSubmit={submit}
        // Недописанная дата и текст поиска привязки в черновик не попадают, но уже введены.
        onInput={onEdited}
        noValidate
      >
        <Field label={t('form.subject')}>
          <Input
            value={draft.subject}
            maxLength={MAX_TASK_SUBJECT_LENGTH}
            placeholder={typeName}
            onChange={(event) => set('subject', event.target.value)}
          />
        </Field>
        <TaskTypeChips
          single
          legend={t('form.type')}
          legendClassName="task-form__label"
          types={offered}
          value={[draft.typeId]}
          onChange={(value) => set('typeId', value[0] ?? '')}
        />
        <fieldset className="task-form__group">
          <legend className="task-form__label">{t('form.time')}</legend>
          <div className="task-form__time">
            <div className="task-form__time-pair">
              <DateInput
                type="date"
                aria-label={t('form.startDate')}
                aria-invalid={badDate === 'startDate' || undefined}
                value={draft.startDate}
                onValue={(value) => setStart('startDate', value)}
              />
              <DateInput
                type="time"
                aria-label={t('form.startTime')}
                aria-invalid={badDate === 'startTime' || undefined}
                disabled={undated}
                value={undated ? '' : draft.startTime}
                onValue={(value) => setStart('startTime', value)}
              />
            </div>
            <span className="task-form__time-dash" aria-hidden="true">
              –
            </span>
            <div className="task-form__time-pair task-form__time-pair--end">
              <DateInput
                type="time"
                aria-label={t('form.endTime')}
                aria-invalid={badDate === 'endTime' || undefined}
                disabled={undated || draft.startTime === ''}
                value={undated ? '' : draft.endTime}
                onValue={(value) => set('endTime', value)}
              />
              <DateInput
                type="date"
                aria-label={t('form.endDate')}
                aria-invalid={badDate === 'endDate' || undefined}
                disabled={undated}
                min={finishedOnly(draft.startDate)}
                value={undated ? '' : draft.endDate}
                onValue={(value) => set('endDate', value)}
              />
            </div>
          </div>
          {!undated && <FormZoneMark draft={draft} zones={zones} />}
          <Checkbox
            className="task-form__undated"
            label={t('form.undated')}
            checked={undated}
            onChange={(event) =>
              setStart(
                'startDate',
                event.target.checked ? '' : wholeStart.current.startDate || todayIn(zones.viewer),
              )
            }
          />
        </fieldset>
        <div className="task-form__row">
          <Field label={t('form.priority')} className="task-form__narrow">
            <Select
              value={draft.priority}
              onChange={(event) =>
                set('priority', TASK_PRIORITIES.find((value) => value === event.target.value) ?? '')
              }
            >
              <option value="">{t('form.priorityNone')}</option>
              {TASK_PRIORITIES.map((value) => (
                <option key={value} value={value}>
                  {t(`priority.${value}`)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('form.busy')} className="task-form__narrow">
            <Select
              value={draft.busy}
              onChange={(event) => set('busy', event.target.value === 'free' ? 'free' : 'busy')}
            >
              <option value="busy">{t('busy.busy')}</option>
              <option value="free">{t('busy.free')}</option>
            </Select>
          </Field>
          <Field label={t('form.duration')} className="task-form__narrow">
            <Select
              disabled={undated || draft.startTime === ''}
              value={duration !== null && duration > 0 ? String(duration) : ''}
              onChange={(event) => update(withDuration(draft, Number(event.target.value)))}
            >
              <option value="" disabled>
                {t('form.durationNone')}
              </option>
              {durations.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {durationText(minutes)}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <div className="task-form__location">
          <Field label={t('form.location')} {...locationLimit}>
            <Input
              value={draft.location}
              onChange={(event) => set('location', event.target.value)}
            />
          </Field>
          {locationUrl && (
            <ExternalLink href={locationUrl.href}>
              {t('form.openLocation', { site: locationUrl.hostname })}
            </ExternalLink>
          )}
        </div>
        <Field label={t('form.note')} {...noteLimit}>
          <Textarea
            rows={3}
            value={draft.note}
            onChange={(event) => set('note', event.target.value)}
          />
        </Field>
        {task && <TaskFiles projectId={projectId} task={task} currentUserId={currentUserId} />}
        <Field label={t('form.owner')}>
          <Select value={draft.ownerId} onChange={(event) => set('ownerId', event.target.value)}>
            {ownerOptions.map((owner) => (
              <option key={owner.id} value={owner.id}>
                {owner.name}
              </option>
            ))}
          </Select>
        </Field>
        <LinkField
          projectId={projectId}
          kind="deal"
          legend={t('form.deal')}
          searchLabel={t('form.searchDeal')}
          items={draft.deal ? [draft.deal] : []}
          multiple={false}
          onChange={(items) => set('deal', items[0] ?? null)}
        />
        <LinkField
          projectId={projectId}
          kind="contact"
          legend={t('form.contacts')}
          searchLabel={t('form.searchContact')}
          items={draft.contacts}
          multiple
          onChange={(items) => set('contacts', items)}
        />
        <LinkField
          projectId={projectId}
          kind="organization"
          legend={t('form.organization')}
          searchLabel={t('form.searchOrganization')}
          items={draft.organization ? [draft.organization] : []}
          multiple={false}
          onChange={(items) => set('organization', items[0] ?? null)}
        />
        {task && (
          <FromPipedriveSection
            projectId={projectId}
            entity="tasks"
            id={task.id}
            heading="h3"
            headingClassName="task-form__label"
          />
        )}
        <div className="task-form__row">
          <Checkbox
            label={t('form.done')}
            checked={draft.done}
            onChange={(event) => set('done', event.target.checked)}
          />
          {draft.done && (
            <Field label={t('form.result')}>
              <ValueListSelect
                projectId={projectId}
                list="taskResults"
                current={task?.result ?? null}
                emptyLabel={t('form.resultNone')}
                value={draft.result}
                onChange={(event) => set('result', event.target.value)}
              />
            </Field>
          )}
        </div>
        {error && (
          <p className="task-form__error" role="alert">
            {error}
          </p>
        )}
        {/* В окне задачи кнопки уходят в подвал окна (всегда виден): «Скасувати» — вторичная
            слева, «Зберегти» — основная, обе обычной высоты; во вкладке ленты — маленькие здесь. */}
        <DialogActions className="task-form__actions">
          {(inFooter) => (
            <>
              {onCancel && (
                <Button
                  size={inFooter ? 'md' : 'sm'}
                  variant={inFooter ? 'secondary' : 'quiet'}
                  onClick={onCancel}
                >
                  {cancelLabel ?? t('form.cancel')}
                </Button>
              )}
              <Button
                type="submit"
                form={formId}
                variant="primary"
                size={inFooter ? 'md' : 'sm'}
                busy={save.isPending}
              >
                {t('form.save')}
              </Button>
            </>
          )}
        </DialogActions>
      </form>
      {undated ? (
        <section className="task-form__day" aria-label={t('day.title')}>
          <h3 className="task-form__day-title">{t('day.undated')}</h3>
          <p className="task-form__day-note">{t('day.undatedNote')}</p>
        </section>
      ) : (
        <OwnerDay
          projectId={projectId}
          draft={{
            ...draft,
            startDate: finishedOnly(draft.startDate),
            startTime: finishedOnly(draft.startTime),
            endDate: finishedOnly(draft.endDate),
            endTime: finishedOnly(draft.endTime),
          }}
          draftId={task?.id ?? 'draft'}
          zones={zones}
          subject={draft.subject.trim() || typeName || t('day.untitled')}
          ownerName={ownerOptions.find((owner) => owner.id === draft.ownerId)?.name ?? ''}
        />
      )}
    </div>
  )
}

/**
 * Чьими часами понимается введённое время. Человеку, у которого часы те же, что у проекта, подписи
 * нет; пояс сменили, пока форма открыта, — есть.
 */
function FormZoneMark({ draft, zones }: { draft: TaskDraft; zones: Zones }) {
  const current = useZones()
  if (!ownClock(zones) && zones.viewer === current.viewer) return null
  // Дату дописывают — подпись по сегодняшнему дню.
  const at = typedInstant(`${draft.startDate}T${draft.startTime}`, zones.viewer) ?? new Date()
  return (
    <p className="task-form__zone">
      <ZoneMark whose="viewer" at={at} zones={zones} />
    </p>
  )
}

/** Календарь дня ответственного справа: его задачи на дату начала и сама задача формы. */
function OwnerDay({
  projectId,
  draft,
  draftId,
  zones,
  subject,
  ownerName,
}: {
  projectId: string
  draft: TaskDraft
  draftId: string
  /** Пояса формы: день и задачи — её часами. */
  zones: Zones
  subject: string
  ownerName: string
}) {
  const { t } = useTranslation('tasks')
  const format = useFormat()
  const api = useTasksApi()
  const date = draft.startDate
  const isDay = /^\d{4}-\d{2}-\d{2}$/.test(date)
  const day = useQuery({
    queryKey: tasksQueryKey(projectId, 'day', draft.ownerId, date),
    queryFn: () => api.list(projectId, { from: date, to: date, owner: draft.ownerId, done: 'all' }),
    enabled: isDay,
  })
  const own: DayColumnTask = {
    id: draftId,
    subject,
    startDate: draft.startDate,
    startTime: draft.startTime === '' ? null : draft.startTime,
    endDate: draft.endDate || draft.startDate,
    endTime: draft.startTime === '' || draft.endTime === '' ? null : draft.endTime,
    busy: draft.busy,
    doneAt: null,
  }
  // Сохранённая копия этой задачи заменяется черновиком — его и подсвечиваем.
  const others = (day.data ?? []).filter((task) => task.id !== draftId)
  const tasks = [...others.map((task) => toViewer(task, zones)), own]
  // Дата — модулем формата (тикет crm-pipedrive-look/39): «10 груд.» / «Dec 10». Недописанная
  // дата из поля — как есть.
  const dateText = isDay ? format.formatDayMonth(date) : date
  return (
    <section className="task-form__day" aria-label={t('day.title')}>
      <h3 className="task-form__day-title">{dateText}</h3>
      <DayColumn
        date={date}
        tasks={tasks}
        highlightId={draftId}
        label={t('day.label', { owner: ownerName, date: dateText })}
        loading={day.isPending && day.fetchStatus !== 'idle'}
      />
    </section>
  )
}
