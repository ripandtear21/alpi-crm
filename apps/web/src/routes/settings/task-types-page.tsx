import { type TaskTypeIcon as IconKey, TASK_TYPE_ICONS } from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../components/project-switcher/current-project.tsx'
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
import type { TaskTypeChange, TaskTypeSummary, TaskTypesApi } from './task-types-api.ts'
import './task-types.css'

// Налаштування → Типи задач (тикет crm-tasks/02): список со значком, перестановка кнопками,
// добавление, переименование, выбор значка из набора, архив и возврат. Типы не удаляются:
// архивный не предлагается для новых задач, но остаётся у старых. Читать — право «задачі:
// бачити», менять — «воронки та етапи», как причины проигрыша.
// Список — компактная таблица, как в Pipedrive (тикет crm-tasks/15): одна строка на тип —
// значок, название, «↑ ↓» и «В архів».

/**
 * Значок типа по ключу icon_key Pipedrive: ближайшая линейная иконка (24×24, линия 1.5,
 * currentColor — как иконки интерфейса в docs/design/actum-design-system.md). Набора иконок в
 * клиенте нет, поэтому фигуры — здесь; их возьмут и форма задачи, и список задач.
 */
const ICON_PATHS: Record<IconKey, string[]> = {
  call: [
    'M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z',
  ],
  meeting: [
    'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2',
    'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
    'M23 21v-2a4 4 0 0 0-3-3.9',
    'M16 3.1a4 4 0 0 1 0 7.8',
  ],
  task: ['M9 11l3 3L22 4', 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11'],
  deadline: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 6v6l4 2'],
  email: [
    'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
    'M22 6l-10 7L2 6',
  ],
  lunch: [
    'M18 8h1a4 4 0 0 1 0 8h-1',
    'M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8z',
    'M6 1v3',
    'M10 1v3',
    'M14 1v3',
  ],
  bell: ['M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9', 'M13.7 21a2 2 0 0 1-3.4 0'],
  tool: [
    'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9l-3.8 3.8z',
  ],
  finish: ['M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z', 'M4 22v-7'],
  suitcase: [
    'M4 7h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2z',
    'M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16',
  ],
  bubble: [
    'M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5z',
  ],
  linegraph: ['M23 6l-9.5 9.5-5-5L1 18', 'M17 6h6v6'],
}

/** Значок типа задачи; подпись — у соседнего текста, сам значок декоративный. */
export function TaskTypeIcon({ icon, size = 18 }: { icon: IconKey; size?: number }) {
  return (
    <svg
      data-icon={icon}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {ICON_PATHS[icon].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
}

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
  return (error: unknown) => {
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
  const [notice, setNotice] = useState<Notice>(null)

  const change = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onSuccess: () => setNotice({ kind: 'status', text: t('directory.saved') }),
    onError: (error) => setNotice({ kind: 'alert', text: errorText(error) }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  })

  if (types.isPending) return <p>{t('taskTypes.loading')}</p>
  if (types.isError) {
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
      <NoticeLine notice={notice} />
      {types.data.length === 0 && <p>{t('taskTypes.empty')}</p>}
      {types.data.length > 0 && (
        <div className="ui-table-wrap">
          <table className="ui-table task-types" aria-label={t('taskTypes.title')}>
            <thead>
              <tr>
                <th scope="col">{t('taskTypes.icon')}</th>
                <th scope="col">{t('taskTypes.name')}</th>
                <th scope="col">{t('taskTypes.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {types.data.map((type, index) => (
                <TypeRow
                  key={`${type.id}|${type.name}`}
                  type={type}
                  index={index}
                  count={types.data.length}
                  pending={change.isPending}
                  onChange={(value) => run(() => api.update(projectId, type.id, value))}
                  onMove={(delta) => run(() => api.reorder(projectId, moved(ids, index, delta)))}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      <CreateForm
        pending={change.isPending}
        onCreate={(name, icon) => run(() => api.create(projectId, { name, icon }))}
      />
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
  pending,
  onChange,
  onMove,
}: {
  type: TaskTypeSummary
  index: number
  count: number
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
          <IconSelect
            label={t('taskTypes.iconOf', { name: type.name })}
            value={type.icon}
            disabled={pending}
            onChange={(icon) => onChange({ icon })}
          />
        </span>
      </td>
      <td className="task-types__name">
        <RenameForm
          label={t('taskTypes.nameOf', { name: type.name })}
          value={type.name}
          submitLabel={t('taskTypes.rename')}
          pending={pending}
          onSubmit={(name) => onChange({ name })}
        />
        {archived && <span className="directory__mark">{t('directory.archivedMark')}</span>}
      </td>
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
