import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { tasksQueryKey, useTasksApi } from '../../components/task-form/tasks-api-context.tsx'
import { Button } from '../../ui/button.tsx'
import { Checkbox } from '../../ui/checkbox.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { Field, Select } from '../../ui/field.tsx'
import { TASK_COLUMNS, type TaskColumn } from './task-columns.ts'

// Части экрана «Задачі» (тикет crm-tasks/09): выпадающий фильтр с несколькими значениями,
// выбор колонок и окно «Передати задачі».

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

/** Выбор колонок: флажки, «Застосувати» и «За замовчуванням». */
export function ColumnsDialog({
  value,
  label,
  onApply,
  onReset,
  onClose,
}: {
  value: readonly TaskColumn[]
  label: (column: TaskColumn) => string
  onApply: (columns: TaskColumn[]) => void
  onReset: () => void
  onClose: () => void
}) {
  const { t } = useTranslation('tasks')
  const [chosen, setChosen] = useState(() => new Set(value))
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('screen.columns.title')}
      className="tasks-columns"
      footer={
        <>
          <Button variant="quiet" onClick={onReset}>
            {t('screen.columns.reset')}
          </Button>
          <Button
            variant="primary"
            disabled={chosen.size === 0}
            onClick={() => onApply(TASK_COLUMNS.filter((column) => chosen.has(column)))}
          >
            {t('screen.columns.apply')}
          </Button>
        </>
      }
    >
      <div className="list-columns">
        {TASK_COLUMNS.map((column) => (
          <Checkbox
            key={column}
            label={label(column)}
            checked={chosen.has(column)}
            onChange={() =>
              setChosen((current) => {
                const next = new Set(current)
                if (next.has(column)) next.delete(column)
                else next.add(column)
                return next
              })
            }
          />
        ))}
      </div>
    </Dialog>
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
