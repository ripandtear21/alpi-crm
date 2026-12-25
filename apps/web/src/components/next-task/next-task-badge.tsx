import type { NextTaskState } from '@alpi/shared'
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormat, useZones } from '../../format/format-provider.tsx'
import { TaskZoneMark } from '../../format/zone-mark.tsx'
import { startForViewer } from '../../format/zones.ts'
import { useOfflineText } from '../../offline.ts'
import { TaskTypeIcon } from '../../routes/settings/task-types-page.tsx'
import { Button } from '../../ui/button.tsx'
import { Checkbox } from '../../ui/checkbox.tsx'
import { cx } from '../../ui/cx.ts'
import { Dialog } from '../../ui/dialog.tsx'
import { Skeleton } from '../../ui/feedback.tsx'
import { useCreateWindow } from '../create-window/create-window.tsx'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import { TaskDialog } from '../task-form/task-dialog.tsx'
import { tasksQueryKey, useTasksApi } from '../task-form/tasks-api-context.tsx'
import { useCompleteTask } from '../task-form/use-complete-task.ts'
import './next-task.css'

// Метка следующей задачи сделки (тикет crm-tasks/07) на карточке канбана и в колонке списка
// «Наступна задача»: жёлтый ⚠ — задач нет, серая с пунктиром — есть только задачи без даты (тикет
// crm-tasks/16), серая — будущая, зелёная — сегодня, красная —
// просрочена; значок — тип ближайшей задачи. По клику — окно: ближайшая задача (тема, время,
// «Виконано» через useCompleteTask) и «+ Заплануй задачу» (TaskDialog со сделкой). Задача вне
// охвата задач — «задача поза вашим охопленням», без темы. Состояние считает сервер
// (apps/api/src/deals/next-task.ts); после изменения задачи кэш канбана и списка сбрасывается.

/** Метка следующей задачи — как её отдаёт выдача сделок (BoardDeal.nextTask). */
export interface NextTaskLabel {
  state: NextTaskState
  /** Ближайшая задача — только если она в охвате задач пользователя. */
  taskId?: string
  /** YYYY-MM-DD в часовом поясе проекта; null — задача без даты. */
  startDate?: string | null
  /** HH:MM; null — задача на день. */
  startTime?: string | null
  typeId?: string
  /** Ближайшая задача вне охвата задач пользователя. */
  hidden?: true
}

export interface NextTaskBadgeProps {
  /** null — сделка выиграна или проиграна: метки нет. */
  nextTask: NextTaskLabel | null
  projectId: string
  currentUserId: string
  deal: { id: string; title: string }
}

/** Цвет метки: жёлтый, серый, зелёный, красный (next-task.css). */
const TONES: Record<NextTaskState, 'warn' | 'muted' | 'ok' | 'danger'> = {
  none: 'warn',
  undated: 'muted',
  future: 'muted',
  today: 'ok',
  overdue: 'danger',
}

/**
 * Сбросить кэш выдачи канбана и списка сделок проекта: метка следующей задачи считается при
 * чтении, и после изменения задачи её надо перечитать.
 */
export function invalidateDealLabels(queryClient: QueryClient, projectId: string) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'deals') }),
    queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'lists', 'deals') }),
  ])
}

export function NextTaskBadge({ nextTask, projectId, currentUserId, deal }: NextTaskBadgeProps) {
  const { t } = useTranslation('deals')
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const planning = useCreateWindow()
  if (!nextTask) return null
  const label = t('nextTask.badge', { state: t(`nextTask.state.${nextTask.state}`) })
  return (
    <>
      <button
        type="button"
        className={cx('next-task', `next-task--${TONES[nextTask.state]}`)}
        data-state={nextTask.state}
        data-tone={TONES[nextTask.state]}
        aria-label={label}
        title={label}
        onClick={() => setOpen(true)}
      >
        {nextTask.typeId ? (
          <TypeIcon projectId={projectId} typeId={nextTask.typeId} />
        ) : (
          <span aria-hidden="true">{nextTask.state === 'none' ? '⚠' : '●'}</span>
        )}
      </button>
      {open && (
        <Dialog
          open
          onClose={() => setOpen(false)}
          title={t('nextTask.title')}
          className="next-task-dialog"
        >
          <NextTaskDetails
            nextTask={nextTask}
            projectId={projectId}
            onDone={() => setOpen(false)}
            onPlan={() => {
              setOpen(false)
              planning.show(
                <TaskDialog
                  open
                  onClose={() => planning.show(null)}
                  projectId={projectId}
                  currentUserId={currentUserId}
                  anchor={{ entity: 'deals', id: deal.id }}
                  onSaved={() => void invalidateDealLabels(queryClient, projectId)}
                />,
              )
            }}
          />
        </Dialog>
      )}
      {planning.own}
    </>
  )
}

/** Значок типа ближайшей задачи; типы — из кэша формы задачи (тот же ключ). */
function TypeIcon({ projectId, typeId }: { projectId: string; typeId: string }) {
  const api = useTasksApi()
  const types = useQuery({
    queryKey: tasksQueryKey(projectId, 'types'),
    queryFn: () => api.types(projectId),
    staleTime: 5 * 60_000,
  })
  const type = types.data?.find((item) => item.id === typeId)
  if (!type) return <span aria-hidden="true">●</span>
  return <TaskTypeIcon icon={type.icon} size={16} />
}

/** Содержимое окна метки: ближайшая задача (или почему её нет) и «+ Заплануй задачу». */
function NextTaskDetails({
  nextTask,
  projectId,
  onDone,
  onPlan,
}: {
  nextTask: NextTaskLabel
  projectId: string
  onDone: () => void
  onPlan: () => void
}) {
  const { t } = useTranslation('deals')
  return (
    <div className="next-task-dialog__body">
      {nextTask.taskId ? (
        <NearestTask
          nextTask={nextTask}
          taskId={nextTask.taskId}
          projectId={projectId}
          onDone={onDone}
        />
      ) : (
        <p className="next-task-dialog__note">
          {nextTask.hidden ? t('nextTask.hidden') : t('nextTask.empty')}
        </p>
      )}
      <Button variant="secondary" size="sm" onClick={onPlan}>
        {t('nextTask.plan')}
      </Button>
    </div>
  )
}

function NearestTask({
  nextTask,
  taskId,
  projectId,
  onDone,
}: {
  nextTask: NextTaskLabel
  taskId: string
  projectId: string
  onDone: () => void
}) {
  const { t } = useTranslation('deals')
  const format = useFormat()
  const zones = useZones()
  const api = useTasksApi()
  const queryClient = useQueryClient()
  const offlineText = useOfflineText()
  const complete = useCompleteTask(projectId)
  // Тот же ключ, что у окна задачи (TaskDialog): задача грузится один раз.
  const task = useQuery({
    queryKey: tasksQueryKey(projectId, 'task', taskId),
    queryFn: () => api.get(projectId, taskId),
  })
  if (task.isPending) return <Skeleton lines={2} />
  if (task.isError) {
    return (
      <p className="next-task-dialog__note" role="alert">
        {t('nextTask.loadFailed')}
      </p>
    )
  }
  const start =
    nextTask.startDate === undefined
      ? task.data
      : { startDate: nextTask.startDate, startTime: nextTask.startTime ?? null }
  // Часами смотрящего (тикет crm-build/35). «01.12.2026, 09:30» / «Dec 1, 2026, 9:30 AM».
  const seen = startForViewer(start, zones)
  const { startDate: date, startTime: time } = seen
  const when =
    date === null
      ? t('nextTask.undated')
      : `${format.formatDate(date)}, ${time ? format.formatTime(time) : t('nextTask.allDay')}`
  return (
    <div className="next-task-dialog__task">
      <p className="next-task-dialog__subject">{task.data.subject}</p>
      <p className="next-task-dialog__when">
        {when}
        <TaskZoneMark task={seen} />
      </p>
      <Checkbox
        label={t('nextTask.done')}
        checked={task.data.doneAt !== null}
        disabled={complete.isPending || task.data.doneAt !== null}
        onChange={() =>
          complete.mutate(
            { taskId, result: null },
            {
              onSuccess: async () => {
                await invalidateDealLabels(queryClient, projectId)
                onDone()
              },
            },
          )
        }
      />
      {complete.isError && (
        <p className="next-task-dialog__note" role="alert">
          {offlineText(complete.error) ?? t('nextTask.completeFailed')}
        </p>
      )}
    </div>
  )
}
