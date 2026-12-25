import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormat } from '../../format/format-provider.tsx'
import { loadFailed } from '../../offline.ts'
import { FileLine, FilePicker } from '../timeline/file-parts.tsx'
import { taskRight } from './task-right.ts'
import type { Task, TaskFile } from './tasks-api.ts'
import { tasksQueryKey, useTasksApi } from './tasks-api-context.tsx'

// Файлы задачи в её форме (тикет crm-pipedrive-sync/46): список, скачать, приложить, убрать в корзину.
// Только у сохранённой задачи: у новой ещё нет id. Файл уходит сразу, без «Зберегти»: черновик
// задачи он не трогает. Права — как у файлов карточки: приложить и убрать свой — право менять задачу,
// чужой — право удалять задачи; решает всё равно сервер.

export function TaskFiles({
  projectId,
  task,
  currentUserId,
}: {
  projectId: string
  task: Pick<Task, 'id' | 'ownerId'>
  currentUserId: string
}) {
  const { t } = useTranslation('tasks')
  const { t: timeline } = useTranslation('timeline')
  const format = useFormat()
  const api = useTasksApi()
  const queryClient = useQueryClient()
  const headingId = useId()
  // Ключ прав — свой, не общий ключ экранов: у каждого клиента он отдельный (layout/quick-add.tsx).
  const access = useQuery({
    queryKey: tasksQueryKey(projectId, 'access'),
    queryFn: () => api.access(projectId),
    retry: false,
  })
  const key = tasksQueryKey(projectId, 'files', task.id)
  const files = useQuery({ queryKey: key, queryFn: () => api.files(projectId, task.id) })
  const refresh = () => queryClient.invalidateQueries({ queryKey: key })
  const may = (action: 'edit' | 'delete') =>
    access.data !== undefined && taskRight(access.data.permissions, action, task, currentUserId)
  const author = ({ authorId, authorName }: TaskFile) =>
    authorId === null
      ? timeline('apiKeyActor', { name: authorName ?? '' })
      : (authorName ?? timeline('outsider'))
  const failed = loadFailed(files)
  const shown = failed ? [] : (files.data ?? [])

  if (!failed && shown.length === 0 && !may('edit')) return null
  return (
    <section className="task-form__files" aria-labelledby={headingId}>
      <h3 id={headingId} className="task-form__label">
        {t('files.title')}
      </h3>
      {failed && (
        <p className="task-form__error" role="alert">
          {t('files.loadFailed')}
        </p>
      )}
      {shown.length > 0 && (
        <ul className="task-form__file-list" aria-labelledby={headingId}>
          {shown.map((file) => (
            <li key={file.id}>
              <FileLine
                file={file}
                download={() => api.downloadFile(projectId, task.id, file.id)}
                onDelete={
                  may(file.authorId === currentUserId ? 'edit' : 'delete')
                    ? () => api.deleteFile(projectId, task.id, file.id)
                    : null
                }
                onDeleted={refresh}
              />
              <p className="timeline__meta">
                <time dateTime={file.createdAt}>{format.formatDateTime(file.createdAt)}</time>
                <span>{author(file)}</span>
              </p>
            </li>
          ))}
        </ul>
      )}
      {may('edit') && (
        <FilePicker
          upload={(file) => api.uploadFile(projectId, task.id, file)}
          onAdded={refresh}
        />
      )}
    </section>
  )
}
