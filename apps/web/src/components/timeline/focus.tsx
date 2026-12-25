import { can, type RolePermissions, todayIn, wallClockIn } from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormat, useZones } from '../../format/format-provider.tsx'
import { TaskZoneMark } from '../../format/zone-mark.tsx'
import { toViewer, type Zones } from '../../format/zones.ts'
import { TaskTypeIcon } from '../../routes/settings/task-types-page.tsx'
import { Button } from '../../ui/button.tsx'
import { cx } from '../../ui/cx.ts'
import { Menu } from '../../ui/menu.tsx'
import { useCreateWindow } from '../create-window/create-window.tsx'
import { TaskDialog } from '../task-form/task-dialog.tsx'
import { useTaskErrorText } from '../task-form/task-errors.ts'
import type { Task, TaskOwner, TaskTypeSummary } from '../task-form/tasks-api.ts'
import { tasksQueryKey, useTasksApi } from '../task-form/tasks-api-context.tsx'
import { useCompleteTask } from '../task-form/use-complete-task.ts'
import {
  canChange,
  NoteEdited,
  NoteEditForm,
  NoteText,
  NoteVersions,
  type TimelineRecord,
  timelineQueryKey,
  useErrorText,
  usePinNote,
  usePinnedNotes,
  useTimelineRights,
} from './timeline.tsx'
import type { Note, TimelineApi, TimelineEntity } from './timeline-api.ts'

// Блок «Фокус» карточки сделки, контакта и организации (тикет crm-tasks/06): над историей ленты —
// невыполненные задачи записи в охвате чтения задач, по времени начала (так их отдаёт API). У
// задачи — значок типа, тема, дата и время (просроченная — красным, сегодняшняя — зелёным),
// ответственный; галочка «виконано» (useCompleteTask), тема открывает окно изменения, меню —
// удалить в корзину. Пусто — «Немає запланованих задач» и «+ Заплануй задачу».
//
// Кнопки — по правам роли на задачи; решает всё равно сервер. Ключи кэша «Фокуса» лежат под
// корнем ленты записи: «виконано», сохранение формы и удаление сбрасывают ленту, и «Фокус»
// перечитывается вместе с историей.
//
// Закреплённые заметки (тикет crm-pipedrive-look/32; Pipedrive — docs/research/pipedrive-screens.md
// §3.4): над задачами — «N закріплених нотаток» и «Сховати всі» (сворачивает карточки до
// заголовков; выбор помнится до конца сессии вкладки), затем карточки: дата и время, автор,
// «Згорнути», «Змінити» (своя заметка при праве менять запись, чужая — при праве «удалять», тикет
// crm-deals/30), «Відкріпити» (любая заметка при праве менять запись), ниже — текст с
// форматированием и «Попередні версії». Права «Фокус» берёт у ленты (useTimelineRights). Закреплённые видны и без права на задачи:
// тогда в блоке только они, а без них блока нет.

export interface FocusProps {
  api: TimelineApi
  projectId: string
  entity: TimelineEntity
  id: string
  currentUserId: string
  /** Права роли на задачи: без «смотреть» задач в блоке нет; создать, изменить, удалить — по праву. */
  permissions: RolePermissions
}

/** Ключ sessionStorage «Сховати всі» закреплённых заметок: `'true'` — свёрнуты. */
export const PINNED_HIDDEN_KEY = 'alpi.focus.pinnedHidden'

type Due = 'overdue' | 'today' | 'future' | 'undated'

/**
 * Срок задачи: просрочена — конец прошёл (конец — дата и время конца, нет времени конца — время
 * начала; задача на день — со следующего дня после даты конца), как фильтр `overdue` API
 * (apps/api/src/tasks/list.ts); без даты — не просрочена никогда; сегодня — уже началась и не
 * просрочена; иначе — будущая. Как у сервера, время сравнивается часами проекта, а день — день
 * смотрящего (тикет crm-build/35); часы компьютера ничего не решают. `task` — как пришла из API.
 */
export function taskDue(
  task: Pick<Task, 'startDate' | 'endDate' | 'startTime' | 'endTime'>,
  zones: Zones,
  now = new Date(),
): Due {
  if (task.startDate === null || task.endDate === null) return 'undated'
  const today = todayIn(zones.viewer, now)
  const end = task.endTime ?? task.startTime
  const clock = wallClockIn(zones.project, now)
  const overdue =
    end === null
      ? task.endDate < today
      : `${task.endDate}T${end}:00` < `${clock.date}T${clock.time}`
  if (overdue) return 'overdue'
  const { startDate } = toViewer(task, zones)
  return startDate !== null && startDate <= today ? 'today' : 'future'
}

/** Охват записи задач без состава команд: «команда» — как «все», лишнее отклонит сервер. */
function taskRight(
  permissions: RolePermissions,
  action: 'edit' | 'delete',
  task: Task,
  currentUserId: string,
): boolean {
  // shortcut: охват «команда» не проверяется (клиент не знает состава команд), переделать,
  // когда API скажет, можно ли менять задачу; до тех пор лишнее отклоняет сервер ответом 403.
  const scope = permissions.scopes.tasks.write
  return can(permissions, 'tasks', action) && (scope !== 'own' || task.ownerId === currentUserId)
}

export function Focus(props: FocusProps) {
  const { t } = useTranslation('timeline')
  const headingId = useId()
  const pinned = usePinnedNotes(props).data ?? []
  const canViewTasks = can(props.permissions, 'tasks', 'view')
  if (!canViewTasks && pinned.length === 0) return null
  return (
    <section className="focus" aria-labelledby={headingId}>
      <h2 id={headingId} className="timeline__title">
        {t('focus.title')}
      </h2>
      {pinned.length > 0 && (
        <PinnedNotes
          api={props.api}
          projectId={props.projectId}
          entity={props.entity}
          id={props.id}
          currentUserId={props.currentUserId}
          notes={pinned}
        />
      )}
      {canViewTasks && <FocusTasks {...props} />}
    </section>
  )
}

/** «Сховати всі»: включено ли, и смена; выбор живёт до конца сессии вкладки. */
function usePinnedHidden(): [boolean, (next: boolean) => void] {
  const [hidden, setHidden] = useState(() => {
    try {
      return window.sessionStorage.getItem(PINNED_HIDDEN_KEY) === 'true'
    } catch {
      return false
    }
  })
  const change = (next: boolean) => {
    setHidden(next)
    try {
      window.sessionStorage.setItem(PINNED_HIDDEN_KEY, String(next))
    } catch {
      // sessionStorage недоступен: выбор живёт до перезагрузки.
    }
  }
  return [hidden, change]
}

function PinnedNotes({
  notes,
  currentUserId,
  ...record
}: TimelineRecord & { notes: Note[]; currentUserId: string }) {
  const { t } = useTranslation('timeline')
  const [hidden, setHidden] = usePinnedHidden()
  // «Згорнути» / «Розгорнути» одной карточки поверх «Сховати всі»; его нажатие их сбрасывает.
  const [toggled, setToggled] = useState<Record<string, boolean>>({})
  const collapsed = (noteId: string) => toggled[noteId] ?? hidden
  return (
    <div className="focus__pinned">
      <div className="focus__pinned-head">
        <span>{t('focus.pinnedCount', { count: notes.length })}</span>
        <Button
          size="sm"
          variant="quiet"
          onClick={() => {
            setHidden(!hidden)
            setToggled({})
          }}
        >
          {hidden ? t('focus.showAll') : t('focus.hideAll')}
        </Button>
      </div>
      <ul className="focus__notes" aria-label={t('focus.pinnedList')}>
        {notes.map((note) => (
          <PinnedNote
            key={note.id}
            {...record}
            note={note}
            own={note.authorId !== null && note.authorId === currentUserId}
            collapsed={collapsed(note.id)}
            onToggle={() => setToggled((value) => ({ ...value, [note.id]: !collapsed(note.id) }))}
          />
        ))}
      </ul>
    </div>
  )
}

function PinnedNote({
  note,
  own,
  collapsed,
  onToggle,
  ...record
}: TimelineRecord & { note: Note; own: boolean; collapsed: boolean; onToggle: () => void }) {
  const { t } = useTranslation('timeline')
  const format = useFormat()
  const errorText = useErrorText()
  const queryClient = useQueryClient()
  const rights = useTimelineRights()
  const unpin = usePinNote(record, note.id)
  const [editing, setEditing] = useState(false)
  const author = note.authorApiKeyId
    ? t('apiKeyActor', { name: note.authorName ?? '' })
    : (note.authorName ?? t(note.authorId === null ? 'system' : 'outsider'))
  return (
    <li>
      <article className="focus__note" aria-label={t('focus.pinnedNote')}>
        <div className="focus__note-head">
          <p className="focus__meta">
            <time dateTime={note.createdAt}>{format.formatDateTime(note.createdAt)}</time>
            <span>{author}</span>
            <NoteEdited note={note} />
          </p>
          <div className="timeline__actions">
            <Button size="sm" variant="quiet" aria-expanded={!collapsed} onClick={onToggle}>
              {collapsed ? t('focus.expand') : t('focus.collapse')}
            </Button>
            {canChange(own, rights) && !editing && (
              <Button size="sm" variant="quiet" onClick={() => setEditing(true)}>
                {t('note.edit')}
              </Button>
            )}
            {rights.canWrite && (
              <Button
                size="sm"
                variant="quiet"
                busy={unpin.isPending}
                onClick={() => unpin.mutate(false)}
              >
                {t('note.unpin')}
              </Button>
            )}
          </div>
        </div>
        {editing ? (
          <NoteEditForm
            {...record}
            noteId={note.id}
            note={note}
            onSaved={() => {
              setEditing(false)
              queryClient.invalidateQueries({
                queryKey: timelineQueryKey(record.projectId, record.entity, record.id),
              })
            }}
            onCancel={() => setEditing(false)}
          />
        ) : (
          !collapsed && (
            <>
              <NoteText {...record} noteId={note.id} note={note} />
              <NoteVersions {...record} noteId={note.id} note={note} />
            </>
          )
        )}
        {unpin.isError && (
          <p className="ui-notice" role="alert">
            {errorText(unpin.error)}
          </p>
        )}
      </article>
    </li>
  )
}

function FocusTasks({ api, projectId, entity, id, currentUserId, permissions }: FocusProps) {
  const { t } = useTranslation('timeline')
  const tasksApi = useTasksApi()
  const queryClient = useQueryClient()
  const root = timelineQueryKey(projectId, entity, id)
  const [openTaskId, setOpenTaskId] = useState<string | null>(null)
  const planning = useCreateWindow()

  const open = useQuery({
    queryKey: [...root, 'focus'],
    queryFn: () => api.openTasks(projectId, entity, id),
  })
  const hasTasks = (open.data?.length ?? 0) > 0
  // Типы — тем же ключом, что форма задачи: один запрос на проект.
  const types = useQuery({
    queryKey: tasksQueryKey(projectId, 'types'),
    queryFn: () => tasksApi.types(projectId),
    enabled: hasTasks,
  })
  const owners = useQuery({
    queryKey: tasksQueryKey(projectId, 'owners', 'filter'),
    queryFn: () => api.taskOwners(projectId),
    enabled: hasTasks,
  })

  return (
    <>
      {open.isPending && <p className="timeline__empty">{t('focus.loading')}</p>}
      {open.isError && (
        <p className="ui-notice" role="alert">
          {t('focus.error')}
        </p>
      )}
      {open.data?.length === 0 && <p className="focus__empty">{t('focus.empty')}</p>}
      {hasTasks && (
        <ul className="focus__list">
          {open.data?.map((task) => (
            <FocusItem
              key={task.id}
              task={task}
              type={types.data?.find((type) => type.id === task.typeId)}
              owner={owners.data?.find((owner) => owner.id === task.ownerId)}
              api={api}
              projectId={projectId}
              canEdit={taskRight(permissions, 'edit', task, currentUserId)}
              canDelete={taskRight(permissions, 'delete', task, currentUserId)}
              onOpen={() => setOpenTaskId(task.id)}
              onDeleted={() => queryClient.invalidateQueries({ queryKey: root })}
            />
          ))}
        </ul>
      )}
      {can(permissions, 'tasks', 'create') && (
        <div className="timeline__actions">
          <Button
            size="sm"
            variant="quiet"
            onClick={() =>
              planning.show(
                <TaskDialog
                  open
                  onClose={() => planning.show(null)}
                  projectId={projectId}
                  currentUserId={currentUserId}
                  anchor={{ entity, id }}
                />,
              )
            }
          >
            {t('focus.add')}
          </Button>
        </div>
      )}
      {planning.own}
      {openTaskId !== null && (
        <TaskDialog
          open
          onClose={() => setOpenTaskId(null)}
          projectId={projectId}
          currentUserId={currentUserId}
          taskId={openTaskId}
        />
      )}
    </>
  )
}

function FocusItem({
  task,
  type,
  owner,
  api,
  projectId,
  canEdit,
  canDelete,
  onOpen,
  onDeleted,
}: {
  task: Task
  type: TaskTypeSummary | undefined
  owner: TaskOwner | undefined
  api: TimelineApi
  projectId: string
  canEdit: boolean
  canDelete: boolean
  onOpen: () => void
  onDeleted: () => void
}) {
  const { t } = useTranslation('timeline')
  const format = useFormat()
  const errorText = useErrorText()
  const taskErrorText = useTaskErrorText()
  const complete = useCompleteTask(projectId)
  const remove = useMutation({
    mutationFn: () => api.deleteTask(projectId, task.id),
    onSuccess: onDeleted,
  })
  const zones = useZones()
  const due = taskDue(task, zones)
  const seen = toViewer(task, zones)
  const when =
    seen.startDate === null
      ? t('focus.undated')
      : `${format.formatDate(seen.startDate)} ${
          seen.startTime === null ? t('focus.allDay') : format.formatTime(seen.startTime)
        }`
  const error = complete.isError
    ? taskErrorText(complete.error)
    : remove.isError
      ? errorText(remove.error)
      : null

  return (
    <li className="focus__item">
      <input
        type="checkbox"
        className="focus__check"
        checked={false}
        disabled={!canEdit || complete.isPending}
        aria-label={t('focus.complete', { subject: task.subject })}
        onChange={() => complete.mutate({ taskId: task.id, result: null })}
      />
      <span className="focus__type" title={type?.name}>
        {type && <TaskTypeIcon icon={type.icon} />}
      </span>
      <div className="focus__body">
        {canEdit ? (
          <button type="button" className="focus__subject" onClick={onOpen}>
            {task.subject}
          </button>
        ) : (
          <span className="focus__subject">{task.subject}</span>
        )}
        <p className="focus__meta">
          <span className={cx('focus__when', `focus__when--${due}`)} data-due={due}>
            {when}
            <TaskZoneMark task={seen} />
          </span>
          {owner && <span>{owner.name}</span>}
        </p>
        {error && (
          <p className="ui-notice" role="alert">
            {error}
          </p>
        )}
      </div>
      {canDelete && (
        <Menu
          label={t('focus.actions', { subject: task.subject })}
          icon="⋯"
          variant="quiet"
          size="sm"
          align="end"
          items={[
            {
              id: 'delete',
              label: t('focus.delete'),
              danger: true,
              disabled: remove.isPending,
              onSelect: () => remove.mutate(),
            },
          ]}
        />
      )}
    </li>
  )
}
