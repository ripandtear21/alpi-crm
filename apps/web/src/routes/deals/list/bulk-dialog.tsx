import type { FilterGroup, RolePermissions } from '@alpi/shared'
import { can, hasStandalone } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type ComponentType, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  projectHref,
  useProjectCode,
} from '../../../components/project-switcher/current-project.tsx'
import { useCreateAttempt } from '../../../create-attempt.ts'
import { useOfflineText } from '../../../offline.ts'
import { Button } from '../../../ui/button.tsx'
import { Dialog } from '../../../ui/dialog.tsx'
import { Notice, Progress } from '../../../ui/feedback.tsx'
import { Field, Select } from '../../../ui/field.tsx'
import { useHistoryApi } from '../../settings/history/history-api.tsx'
import { operationUndo, UndoDialog } from '../../settings/history/undo-dialog.tsx'
import {
  AmountForm,
  type BulkFormProps,
  type BulkParams,
  type BulkSources,
  CloseDateForm,
  FieldForm,
  LabelForm,
  LoseForm,
  MoveForm,
  OwnerForm,
  PlainForm,
  StageForm,
  TaskTemplateForm,
  WinForm,
} from './bulk-forms.tsx'
import { type BulkJob, type BulkStart, type ListsApi, ListsApiError } from './lists-api.ts'
import './lists.css'

// Массовая дія над вибраними угодами або над усім результатом фільтра (тикет crm-deals/12):
// дію виконує сервер фоновою задачею (каркас тикета 04), діалог показує прогрес і журнал
// записів з помилкою. Кнопки дій без права приховані; перевіряє кожен запит усе одно сервер.
// Після завершення — «Скасувати»: вікно відкату операції (тикет crm-history/07) замість цього.
// Дані дії збирає її форма (bulk-forms.tsx, тикет crm-deals/29). Запуск іде з `Idempotency-Key`:
// повторне натискання після втраченої відповіді другої операції не запускає (create-attempt.ts).

/** Дії в порядку списку та форми їхніх даних. */
const FORMS = {
  'deals.archive': PlainForm,
  'deals.unarchive': PlainForm,
  'deals.assign': OwnerForm,
  'deals.stage': StageForm,
  'deals.move': MoveForm,
  'deals.win': WinForm,
  'deals.lose': LoseForm,
  'deals.reopen': PlainForm,
  'deals.label_add': LabelForm,
  'deals.label_remove': LabelForm,
  'deals.field': FieldForm,
  'deals.amount': AmountForm,
  'deals.close_date': CloseDateForm,
  'deals.task': TaskTemplateForm,
  'deals.trash': PlainForm,
} satisfies Record<string, ComponentType<BulkFormProps>>

export type BulkActionCode = keyof typeof FORMS
export const BULK_ACTIONS = Object.keys(FORMS) as BulkActionCode[]

/** Операцію запустила попередня спроба, відповідь на яку не дійшла. */
class AlreadyStartedError extends Error {
  readonly job: BulkJob
  constructor(job: BulkJob) {
    super('Операцію запустила попередня спроба')
    this.job = job
  }
}

/** Дії, доступні правам: «масові операції» плюс право самої дії. */
export function allowedBulkActions(permissions: RolePermissions): BulkActionCode[] {
  if (!hasStandalone(permissions, 'bulk_operations')) return []
  return BULK_ACTIONS.filter((action) => {
    if (action === 'deals.trash') return can(permissions, 'deals', 'delete')
    if (action === 'deals.task') return can(permissions, 'tasks', 'create')
    if (action === 'deals.assign') {
      return can(permissions, 'deals', 'edit') && hasStandalone(permissions, 'transfer_deals')
    }
    return can(permissions, 'deals', 'edit')
  })
}

/** Як часто питати прогрес. */
const POLL_MS = 1000

export function BulkDialog({
  api,
  projectId,
  selection,
  total,
  actions,
  sources,
  onClose,
  onFinished,
}: {
  api: ListsApi
  projectId: string
  selection: { ids: string[] } | { filter: FilterGroup }
  /** Скільки записів вибрано, текстом: за фільтром — лічильник списку («10 000+»). */
  total: string
  actions: BulkActionCode[]
  sources: BulkSources
  onClose: () => void
  onFinished: () => void
}) {
  const { t } = useTranslation('lists')
  const { t: tHistory } = useTranslation('history')
  const offlineText = useOfflineText()
  const history = useHistoryApi()
  const code = useProjectCode()
  const [action, setAction] = useState<BulkActionCode>(actions[0] ?? 'deals.archive')
  const attempt = useCreateAttempt<BulkStart, BulkJob>((job) => new AlreadyStartedError(job))
  const [earlier, setEarlier] = useState(false)
  const [jobId, setJobId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [undoing, setUndoing] = useState(false)

  const job = useQuery({
    queryKey: ['bulk-job', projectId, jobId],
    queryFn: async () => {
      const current = await api.bulkJob(projectId, jobId ?? '')
      if (current.status === 'done' || current.status === 'failed') onFinished()
      return current
    },
    enabled: jobId !== null,
    refetchInterval: (query) => {
      const status = (query.state.data as BulkJob | undefined)?.status
      return status === 'done' || status === 'failed' ? false : POLL_MS
    },
    retry: false,
  })

  /** Чому операцію не запущено. */
  function refusalText(caught: unknown): string {
    if (!(caught instanceof ListsApiError)) return offlineText(caught) ?? t('bulk.startFailed')
    if (caught.status === 403) return t('bulk.noAccess')
    const reason = caught.details.code
    if (typeof reason !== 'string') return t('bulk.startFailed')
    return t('bulk.refused', {
      reason: t(`bulk.errors.${reason}` as 'bulk.errors.FAILED', { defaultValue: reason }),
    })
  }

  async function start(params?: BulkParams) {
    setBusy(true)
    setError(null)
    try {
      const started = await attempt.create(
        { action, selection, ...(params ? { params } : {}) },
        (input, key) => api.startBulk(projectId, input, key),
      )
      setJobId(started.id)
    } catch (caught) {
      if (caught instanceof AlreadyStartedError) {
        setEarlier(true)
        setJobId(caught.job.id)
      } else setError(refusalText(caught))
    } finally {
      setBusy(false)
    }
  }

  const ActionForm = FORMS[action]
  const current = job.data
  const finished = current?.status === 'done' || current?.status === 'failed'
  // Откатывать есть что, только если хоть одна запись изменена.
  const undoable = finished && current !== undefined && current.processed > current.failed

  if (undoing && jobId !== null) {
    return (
      <UndoDialog
        projectId={projectId}
        title={tHistory('dialog.titleOf', {
          action: tHistory(`actions.${(current?.action ?? action) as BulkActionCode}`),
        })}
        actions={operationUndo(history, projectId, { bulkJobId: jobId })}
        onClose={onClose}
        onFinished={onFinished}
      />
    )
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('bulk.title')}
      footer={
        jobId === null ? undefined : (
          <>
            {undoable && (
              <Button variant="secondary" onClick={() => setUndoing(true)}>
                {tHistory('undo')}
              </Button>
            )}
            <Button variant={finished ? 'primary' : 'quiet'} onClick={onClose}>
              {t('bulk.close')}
            </Button>
          </>
        )
      }
    >
      {jobId === null ? (
        <div className="bulk-form">
          <p>
            {'ids' in selection
              ? t('bulk.scopeIds', { count: total })
              : t('bulk.scopeFilter', { total })}
          </p>
          <Field label={t('bulk.action')}>
            <Select
              value={action}
              onChange={(event) => {
                setAction(event.target.value as BulkActionCode)
                setError(null)
              }}
            >
              {actions.map((code) => (
                <option key={code} value={code}>
                  {t(`bulk.actions.${code}`)}
                </option>
              ))}
            </Select>
          </Field>
          <ActionForm
            key={action}
            sources={sources}
            busy={busy}
            error={error}
            onCancel={onClose}
            onStart={(params) => void start(params)}
          />
        </div>
      ) : (
        <div className="bulk-progress">
          {earlier && <Notice kind="status">{t('bulk.earlier')}</Notice>}
          <Progress
            label={t('bulk.progressLabel')}
            {...(current?.total ? { value: current.processed, max: current.total } : {})}
          />
          {current && !finished && (
            <p role="status">
              {t('bulk.progress', { processed: current.processed, total: current.total ?? '…' })}
            </p>
          )}
          {current?.status === 'done' && (
            <Notice kind="status">
              {t('bulk.done', { processed: current.processed, failed: current.failed })}
            </Notice>
          )}
          {current?.status === 'failed' && (
            <Notice kind="alert">
              {t('bulk.failedWhole', {
                reason: tHistory(
                  `dialog.failures.${current.failure}` as 'dialog.failures.RECORDS_BUSY',
                  { defaultValue: current.failure ?? '' },
                ),
              })}
            </Notice>
          )}
          {finished && (current?.errors?.length ?? 0) > 0 && (
            <section aria-label={t('bulk.errorsTitle')}>
              <h3>{t('bulk.errorsTitle')}</h3>
              <ul className="bulk-errors">
                {current?.errors?.slice(0, 50).map((e) => (
                  <li key={e.position}>
                    <a href={projectHref(code, `/deals/${e.recordId}`)}>{e.recordId.slice(0, 8)}</a>
                    {' — '}
                    {t(`bulk.errors.${e.code}` as 'bulk.errors.FAILED', { defaultValue: e.code })}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </Dialog>
  )
}
