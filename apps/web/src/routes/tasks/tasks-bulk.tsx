import { MAX_TASK_SHIFT_DAYS } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type ComponentType, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { tasksQueryKey, useTasksApi } from '../../components/task-form/tasks-api-context.tsx'
import { Field, Input, Select } from '../../ui/field.tsx'
import {
  BulkForm,
  type BulkFormProps,
  DateForm,
  PlainForm,
  WithDirectory,
} from '../deals/list/bulk-forms.tsx'
import { type BulkApi, BulkWindow } from '../deals/list/bulk-window.tsx'

// Массовые действия экрана «Задачі» (тикет crm-tasks/17): дата, сдвиг на N дней, «виконано» и
// передача. Окно, итог и отмена — общие со сделками (deals/list/bulk-window.tsx), действия выполняет
// сервер (apps/api/src/tasks/bulk.ts). Право — «задачі: змінювати», «масові операції» не нужны.

interface TaskSources {
  projectId: string
}
type FormProps = BulkFormProps<TaskSources>

/** Новый ответственный — из тех, кого роль может назначить (`GET /v1/tasks/owners?for=write`). */
function OwnerForm({ sources: { projectId }, ...form }: FormProps) {
  const { t } = useTranslation(['lists', 'tasks'])
  const api = useTasksApi()
  const [ownerId, setOwnerId] = useState('')
  const owners = useQuery({
    queryKey: tasksQueryKey(projectId, 'owners', 'write'),
    queryFn: () => api.owners(projectId),
  })
  return (
    <WithDirectory directory={owners} loading={t('tasks:screen.loading')}>
      {(people) => (
        <BulkForm {...form} blocked={ownerId === ''} read={() => ({ ownerId })}>
          <Field label={t('tasks:screen.bulk.owner')}>
            <Select value={ownerId} onChange={(event) => setOwnerId(event.target.value)}>
              <option value="">—</option>
              {people.map((owner) => (
                <option key={owner.id} value={owner.id}>
                  {owner.name}
                </option>
              ))}
            </Select>
          </Field>
        </BulkForm>
      )}
    </WithDirectory>
  )
}

function StartDateForm({ sources: _, ...form }: FormProps) {
  const { t } = useTranslation('tasks')
  return (
    <DateForm
      {...form}
      param="startDate"
      label={t('screen.bulk.date')}
      hint={t('screen.bulk.dateHint')}
      clearHint={t('screen.bulk.clearHint')}
    />
  )
}

/** Сдвиг от нынешней даты каждой задачи: число дней и направление. */
function ShiftForm({ sources: _, ...form }: FormProps) {
  const { t } = useTranslation('tasks')
  const [days, setDays] = useState('')
  const [direction, setDirection] = useState<'later' | 'earlier'>('later')
  const [invalid, setInvalid] = useState(false)
  const read = () => {
    const count = /^\d+$/.test(days.trim()) ? Number(days) : 0
    const valid = count > 0 && count <= MAX_TASK_SHIFT_DAYS
    setInvalid(!valid)
    return valid ? { days: direction === 'later' ? count : -count } : null
  }
  return (
    <BulkForm {...form} blocked={days.trim() === ''} read={read}>
      <div className="bulk-form__pair">
        <Field label={t('screen.bulk.direction')}>
          <Select
            value={direction}
            onChange={(event) => setDirection(event.target.value as 'later' | 'earlier')}
          >
            <option value="later">{t('screen.bulk.later')}</option>
            <option value="earlier">{t('screen.bulk.earlier')}</option>
          </Select>
        </Field>
        <Field
          label={t('screen.bulk.days')}
          error={invalid ? t('screen.bulk.daysInvalid', { max: MAX_TASK_SHIFT_DAYS }) : undefined}
        >
          <Input
            inputMode="numeric"
            value={days}
            onChange={(event) => {
              setDays(event.target.value)
              setInvalid(false)
            }}
          />
        </Field>
      </div>
      <p className="ui-field__hint">{t('screen.bulk.shiftHint')}</p>
    </BulkForm>
  )
}

/** Действия в порядке списка и формы их данных. */
const FORMS = {
  'tasks.date': StartDateForm,
  'tasks.shift': ShiftForm,
  'tasks.complete': PlainForm,
  'tasks.assign': OwnerForm,
} satisfies Record<string, ComponentType<FormProps>>

export type TaskBulkAction = keyof typeof FORMS
export const TASK_BULK_ACTIONS = Object.keys(FORMS) as TaskBulkAction[]

export function TasksBulkDialog({
  api,
  projectId,
  ids,
  onClose,
  onFinished,
}: {
  api: BulkApi
  projectId: string
  ids: string[]
  onClose: () => void
  onFinished: () => void
}) {
  return (
    <BulkWindow
      api={api}
      projectId={projectId}
      selection={{ ids }}
      total={String(ids.length)}
      actions={TASK_BULK_ACTIONS}
      forms={FORMS}
      sources={{ projectId }}
      onClose={onClose}
      onFinished={onFinished}
    />
  )
}
