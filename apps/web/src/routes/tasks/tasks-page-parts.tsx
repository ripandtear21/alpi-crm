import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CreateButton } from '../../components/page-toolbar/page-toolbar.tsx'
import { projectHref } from '../../components/project-switcher/current-project.tsx'
import { tasksQueryKey, useTasksApi } from '../../components/task-form/tasks-api-context.tsx'
import { Button } from '../../ui/button.tsx'
import { Checkbox } from '../../ui/checkbox.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { Field, Select } from '../../ui/field.tsx'

// Части экрана «Задачі» (тикет crm-tasks/09): выпадающий фильтр с несколькими значениями,
// окно «Передати задачі», начало панели списка и календаря (тикет crm-pipedrive-look/52).

/** Вид экрана задач. */
export type TasksView = 'list' | 'calendar'

const TASKS_VIEWS: readonly TasksView[] = ['list', 'calendar']
const VIEW_PATH: Record<TasksView, string> = { list: '/tasks', calendar: '/tasks/calendar' }

/**
 * Начало первой строки панели задач — одно на списке и в календаре, как в Pipedrive (§5.1, §5.2):
 * сегменты «Список | Календар», заголовок экрана и зелёная «+ Задача» (вариант кнопки создания
 * панели, тикет crm-pipedrive-look/50). Виды — ссылки, текущий отмечен `aria-current`, как в
 * переключателе видов сделок. Заголовок остаётся на месте до тикета 63 (название раздела уходит
 * в верхнюю панель); без права «створювати» (`onCreate` нет) кнопки нет.
 */
export function TasksToolbarStart({
  current,
  projectCode,
  heading,
  onCreate,
}: {
  current: TasksView
  projectCode: string
  heading: ReactNode
  onCreate?: (() => void) | undefined
}) {
  const { t } = useTranslation('tasks')
  return (
    <>
      <nav className="ui-segmented tasks-switcher" aria-label={t('screen.view.label')}>
        {TASKS_VIEWS.map((view) => (
          <a
            key={view}
            href={projectHref(projectCode, VIEW_PATH[view])}
            aria-current={view === current ? 'page' : undefined}
          >
            {t(`screen.view.${view}`)}
          </a>
        ))}
      </nav>
      {heading}
      {onCreate && (
        <CreateButton aria-label={t('screen.createLabel')} onClick={onCreate}>
          <span aria-hidden="true">+</span> {t('screen.create')}
        </CreateButton>
      )}
    </>
  )
}

export interface FilterOption {
  id: string
  label: string
}

/**
 * Кнопка фильтра с выпадающим списком флажков: можно отметить несколько значений. Порядок
 * значений — порядок, в котором их отметили. Список закрывают выбор значения, щелчок вне его и
 * Esc (тикет crm-tasks/15), как остальные списки экрана; следующее значение — открыв снова.
 */
export function MultiFilter({
  label,
  legend,
  options,
  value,
  onChange,
}: {
  /** Подпись кнопки: что выбрано сейчас. */
  label: string
  legend: string
  options: FilterOption[]
  value: string[]
  onChange: (value: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const listId = useId()
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [open])

  return (
    <div className="tasks-filter" ref={root}>
      <Button
        size="sm"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((current) => !current)}
      >
        {label}
      </Button>
      {open && (
        <fieldset
          id={listId}
          className="tasks-filter__list"
          onKeyDown={(event) => {
            if (event.key === 'Escape') setOpen(false)
          }}
        >
          <legend className="visually-hidden">{legend}</legend>
          {options.map((option) => (
            <Checkbox
              key={option.id}
              label={option.label}
              checked={value.includes(option.id)}
              onChange={() => {
                setOpen(false)
                onChange(
                  value.includes(option.id)
                    ? value.filter((id) => id !== option.id)
                    : [...value, option.id],
                )
              }}
            />
          ))}
        </fieldset>
      )}
    </div>
  )
}

/**
 * «Передати задачі»: новый ответственный — из тех, кого роль может назначить
 * (`GET /v1/tasks/owners?for=write`).
 */
export function AssignDialog({
  projectId,
  count,
  busy,
  error,
  onSubmit,
  onClose,
}: {
  projectId: string
  count: number
  busy: boolean
  error: ReactNode
  onSubmit: (ownerId: string) => void
  onClose: () => void
}) {
  const { t } = useTranslation('tasks')
  const api = useTasksApi()
  const [ownerId, setOwnerId] = useState('')
  const owners = useQuery({
    queryKey: tasksQueryKey(projectId, 'owners', 'write'),
    queryFn: () => api.owners(projectId),
  })
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('screen.assign.title')}
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            {t('screen.assign.cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={ownerId === ''}
            busy={busy}
            onClick={() => onSubmit(ownerId)}
          >
            {t('screen.assign.submit')}
          </Button>
        </>
      }
    >
      <p>{t('screen.assign.count', { count })}</p>
      <Field label={t('screen.assign.owner')} error={error}>
        <Select value={ownerId} onChange={(event) => setOwnerId(event.target.value)}>
          <option value="">{t('screen.assign.choose')}</option>
          {(owners.data ?? []).map((owner) => (
            <option key={owner.id} value={owner.id}>
              {owner.name}
            </option>
          ))}
        </Select>
      </Field>
    </Dialog>
  )
}
