import { can, type RolePermissions } from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormat } from '../../format/format-provider.tsx'
import { TaskTypeIcon } from '../../routes/settings/task-types-page.tsx'
import { Button } from '../../ui/button.tsx'
import { cx } from '../../ui/cx.ts'
import { Menu } from '../../ui/menu.tsx'
import { TaskDialog } from '../task-form/task-dialog.tsx'
import { todayIso } from '../task-form/task-draft.ts'
import { useTaskErrorText } from '../task-form/task-errors.ts'
import type { Task, TaskOwner, TaskTypeSummary } from '../task-form/tasks-api.ts'
import { tasksQueryKey, useTasksApi } from '../task-form/tasks-api-context.tsx'
import { useCompleteTask } from '../task-form/use-complete-task.ts'
import { timelineQueryKey } from './timeline.tsx'
import { type TimelineApi, TimelineApiError, type TimelineEntity } from './timeline-api.ts'

// Блок «Фокус» карточки сделки, контакта и организации (тикет crm-tasks/06): над историей ленты —
// невыполненные задачи записи в охвате чтения задач, по времени начала (так их отдаёт API). У
// задачи — значок типа, тема, дата и время (просроченная — красным, сегодняшняя — зелёным),
// ответственный; галочка «виконано» (useCompleteTask), тема открывает окно изменения, меню —
// удалить в корзину. Пусто — «Немає запланованих задач» и «+ Заплануй задачу».
//
// Кнопки — по правам роли на задачи; решает всё равно сервер. Ключи кэша «Фокуса» лежат под
// корнем ленты записи: «виконано», сохранение формы и удаление сбрасывают ленту, и «Фокус»
// перечитывается вместе с историей.

export interface FocusProps {
  api: TimelineApi
  projectId: string
  entity: TimelineEntity
  id: string
  currentUserId: string
  /** Права роли: без «задачи: смотреть» блока нет; создать, изменить, удалить — по праву. */
  permissions: RolePermissions
}

type Due = 'overdue' | 'today' | 'future'

const pad = (value: number) => String(value).padStart(2, '0')

/**
 * Срок задачи: просрочена — конец прошёл (конец — дата и время конца, нет времени конца — время
 * начала; задача на день — со следующего дня после даты конца), как фильтр `overdue` API
 * (apps/api/src/tasks/list.ts); сегодня — уже началась и не просрочена; иначе — будущая.
 * shortcut: «сейчас» — по часам браузера, а не в часовом поясе проекта (клиент его не знает);
 * переделать, когда API отдаст часовой пояс проекта или срок задачи.
 */
export function taskDue(
  task: Pick<Task, 'startDate' | 'endDate' | 'startTime' | 'endTime'>,
  now = new Date(),
): Due {
  const today = todayIso(now)
  const end = task.endTime ?? task.startTime
  const overdue =
    end === null
      ? task.endDate < today
      : `${task.endDate}T${end}` < `${today}T${pad(now.getHours())}:${pad(now.getMinutes())}`
  if (overdue) return 'overdue'
  return task.startDate <= today ? 'today' : 'future'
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
  if (!can(props.permissions, 'tasks', 'view')) return null
  return <FocusBlock {...props} />
}

function FocusBlock({ api, projectId, entity, id, currentUserId, permissions }: FocusProps) {
  const { t } = useTranslation('timeline')
  const headingId = useId()
  const tasksApi = useTasksApi()
  const queryClient = useQueryClient()
  const root = timelineQueryKey(projectId, entity, id)
  const [dialog, setDialog] = useState<{ taskId?: string } | null>(null)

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
    <section className="focus" aria-labelledby={headingId}>
      <h2 id={headingId} className="timeline__title">
        {t('focus.title')}
      </h2>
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
              onOpen={() => setDialog({ taskId: task.id })}
              onDeleted={() => queryClient.invalidateQueries({ queryKey: root })}
            />
          ))}
        </ul>
      )}
      {can(permissions, 'tasks', 'create') && (
        <div className="timeline__actions">
          <Button size="sm" variant="quiet" onClick={() => setDialog({})}>
            {t('focus.add')}
          </Button>
        </div>
      )}
      <TaskDialog
        open={dialog !== null}
        onClose={() => setDialog(null)}
        projectId={projectId}
        currentUserId={currentUserId}
        {...(dialog?.taskId ? { taskId: dialog.taskId } : { anchor: { entity, id } })}
      />
    </section>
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
  const taskErrorText = useTaskErrorText()
  const complete = useCompleteTask(projectId)
  const remove = useMutation({
    mutationFn: () => api.deleteTask(projectId, task.id),
    onSuccess: onDeleted,
  })
  const due = taskDue(task)
  const date = format.formatDate(task.startDate)
  const error = complete.isError
    ? taskErrorText(complete.error)
    : remove.isError
      ? t(
          `errors.${remove.error instanceof TimelineApiError ? remove.error.code : ''}` as 'errors.unknown',
          { defaultValue: t('errors.unknown') },
        )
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
            {date} {task.startTime === null ? t('focus.allDay') : format.formatTime(task.startTime)}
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
