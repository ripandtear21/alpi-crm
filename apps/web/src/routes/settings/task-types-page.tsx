import { type TaskTypeIcon as IconKey, TASK_TYPE_ICONS } from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../components/project-switcher/current-project.tsx'
import { StaleNotice } from '../../components/stale-notice/stale-notice.tsx'
import { TaskTypeIcon } from '../../components/task-type-icon/task-type-icon.tsx'
import { loadFailed, useOfflineText } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import {
  ArchiveButton,
  moved,
  type Notice,
  NoticeLine,
  OrderButtons,
  RenameForm,
} from './directory-controls.tsx'
import { RolesApiError } from './roles-api.ts'
import { RightsFailed, useSectionRights } from './section-rights.tsx'
import type { TaskTypeChange, TaskTypeSummary, TaskTypesApi } from './task-types-api.ts'
import './task-types.css'

// Налаштування → Типи задач (тикет crm-tasks/02): список со значком, перестановка кнопками,
// добавление, переименование, выбор значка из набора, архив и возврат. Типы не удаляются:
// архивный не предлагается для новых задач, но остаётся у старых. Читать — право «задачі:
// бачити», менять — «воронки та етапи», как причины проигрыша: без него — список без кнопок.
// Список — компактная таблица, как в Pipedrive (тикет crm-tasks/15): одна строка на тип —
// значок, название, «↑ ↓» и «В архів».

// Значок типа живёт в components/task-type-icon (тикет crm-pipedrive-look/35). Реэкспорт — для
// форм, ленты и «Фокусу», которые пока импортируют его отсюда.
// shortcut: два пути к одному значку, убрать реэкспорт, когда эти импорты переведут на модуль.
export { TaskTypeIcon }

export function TaskTypesPage({ api }: { api: TaskTypesApi }) {
  const { t } = useTranslation('settings')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('taskTypes.title')}</h1>
        <p>{t('taskTypes.noProject')}</p>
      </section>
    )
  }
  return <TaskTypesEditor key={current.id} api={api} projectId={current.id} />
}

/** Текст отказа API: свои коды типов задач, затем общие коды справочников. */
function useErrorText() {
  const { t } = useTranslation('settings')
  const offlineText = useOfflineText()
  return (error: unknown) => {
    const offline = offlineText(error)
    if (offline) return offline
    const code = error instanceof RolesApiError ? error.code : ''
    return t(`taskTypes.errors.${code}`, {
      defaultValue: t(`directory.errors.${code}`, { defaultValue: t('roles.errors.unknown') }),
    })
  }
}

function TaskTypesEditor({ api, projectId }: { api: TaskTypesApi; projectId: string }) {
  const { t } = useTranslation('settings')
  const errorText = useErrorText()
  const queryClient = useQueryClient()
  const key = projectQueryKey(projectId, 'task-types')
  const types = useQuery({ queryKey: key, queryFn: () => api.list(projectId), retry: false })
  const rights = useSectionRights(projectId, api.access)
  const allowed = rights.actions('pipelines')
  const [notice, setNotice] = useState<Notice>(null)

  const change = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onSuccess: () => setNotice({ kind: 'status', text: t('directory.saved') }),
    onError: (error) => setNotice({ kind: 'alert', text: errorText(error) }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  })

  if (types.isPending || (rights.pending && !types.isError)) return <p>{t('taskTypes.loading')}</p>
  if (loadFailed(types)) {
    const denied = types.error instanceof RolesApiError && types.error.status === 403
    return (
      <section>
        <h1>{t('taskTypes.title')}</h1>
        <p className="ui-notice" role="alert">
          {denied ? t('taskTypes.noAccess') : t('roles.errors.unknown')}
        </p>
      </section>
    )
  }

  /** Выполняет изменение; true — API принял его (форма добавления очищается только тогда). */
  const run = (action: () => Promise<unknown>): Promise<boolean> => {
    setNotice(null)
    return change.mutateAsync(action).then(
      () => true,
      // Отказ уже показан сообщением (onError).
      () => false,
    )
  }
  const ids = types.data.map((type) => type.id)

  return (
    <section className="directory">
      <h1>{t('taskTypes.title')}</h1>
      <p className="directory__hint">{t('taskTypes.hint')}</p>
      <RightsFailed rights={rights} />
      <NoticeLine notice={notice} />
      <StaleNotice queryKey={key} />
      {types.data.length === 0 && <p>{t('taskTypes.empty')}</p>}
      {types.data.length > 0 && (
        <div className="ui-table-wrap">
          <table className="ui-table task-types" aria-label={t('taskTypes.title')}>
            <thead>
              <tr>
                <th scope="col">{t('taskTypes.icon')}</th>
                <th scope="col">{t('taskTypes.name')}</th>
                {allowed.edit && <th scope="col">{t('taskTypes.actions')}</th>}
              </tr>
            </thead>
            <tbody>
              {types.data.map((type, index) => (
                <TypeRow
                  key={`${type.id}|${type.name}`}
                  type={type}
                  index={index}
                  count={types.data.length}
                  editable={allowed.edit}
                  pending={change.isPending}
                  onChange={(value) => run(() => api.update(projectId, type.id, value))}
                  onMove={(delta) => run(() => api.reorder(projectId, moved(ids, index, delta)))}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {allowed.create && (
        <CreateForm
          pending={change.isPending}
          onCreate={(name, icon) => run(() => api.create(projectId, { name, icon }))}
        />
      )}
    </section>
  )
}

function IconSelect({
  label,
  value,
  disabled,
  onChange,
  name,
}: {
  label: string
  value?: IconKey
  disabled?: boolean
  onChange?: (icon: IconKey) => void
  name?: string
}) {
  const { t } = useTranslation('settings')
  return (
    <select
      className="ui-select ui-select--sm"
      aria-label={label}
      name={name}
      disabled={disabled}
      {...(value === undefined ? { defaultValue: 'task' } : { value })}
      onChange={(event) => {
        const icon = TASK_TYPE_ICONS.find((key) => key === event.target.value)
        if (icon && onChange) onChange(icon)
      }}
    >
      {TASK_TYPE_ICONS.map((icon) => (
        <option key={icon} value={icon}>
          {t(`taskTypes.icons.${icon}`)}
        </option>
      ))}
    </select>
  )
}

function TypeRow({
  type,
  index,
  count,
  editable,
  pending,
  onChange,
  onMove,
}: {
  type: TaskTypeSummary
  index: number
  count: number
  editable: boolean
  pending: boolean
  onChange: (change: TaskTypeChange) => void
  onMove: (delta: -1 | 1) => void
}) {
  const { t } = useTranslation('settings')
  const archived = type.archivedAt !== null
  return (
    <tr aria-label={type.name} className={archived ? 'task-types__row--archived' : undefined}>
      <td>
        <span className="task-types__icon">
          <TaskTypeIcon icon={type.icon} />
          {editable ? (
            <IconSelect
              label={t('taskTypes.iconOf', { name: type.name })}
              value={type.icon}
              disabled={pending}
              onChange={(icon) => onChange({ icon })}
            />
          ) : (
            t(`taskTypes.icons.${type.icon}`)
          )}
        </span>
      </td>
      <td className="task-types__name">
        {editable ? (
          <RenameForm
            label={t('taskTypes.nameOf', { name: type.name })}
            value={type.name}
            submitLabel={t('taskTypes.rename')}
            pending={pending}
            onSubmit={(name) => onChange({ name })}
          />
        ) : (
          type.name
        )}{' '}
        {archived && <span className="directory__mark">{t('directory.archivedMark')}</span>}
      </td>
      {editable && (
        <td>
          <span className="task-types__actions">
            <OrderButtons
              name={type.name}
              index={index}
              count={count}
              pending={pending}
              onMove={onMove}
            />
            <ArchiveButton
              archived={archived}
              pending={pending}
              onChange={(value) => onChange({ archived: value })}
            />
          </span>
        </td>
      )}
    </tr>
  )
}

function CreateForm({
  pending,
  onCreate,
}: {
  pending: boolean
  onCreate: (name: string, icon: IconKey) => Promise<boolean>
}) {
  const { t } = useTranslation('settings')
  return (
    <form
      className="directory__card directory__settings"
      aria-label={t('taskTypes.new')}
      onSubmit={async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        const element = event.currentTarget
        const data = new FormData(element)
        const name = String(data.get('name') ?? '').trim()
        const icon = TASK_TYPE_ICONS.find((key) => key === data.get('icon')) ?? 'task'
        // Очищается только после ответа API: при отказе введённое остаётся.
        if (name !== '' && (await onCreate(name, icon))) element.reset()
      }}
    >
      <h2>{t('taskTypes.new')}</h2>
      <label>
        {t('taskTypes.name')}{' '}
        <input className="ui-input ui-input--sm" name="name" maxLength={80} required />
      </label>
      <IconSelect label={t('taskTypes.icon')} name="icon" />
      <Button size="sm" type="submit" variant="primary" disabled={pending}>
        {t('taskTypes.create')}
      </Button>
    </form>
  )
}
