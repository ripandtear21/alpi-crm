import type { FilterGroup } from '@alpi/shared'
import { type QueryClient, QueryObserver, useQuery, useQueryClient } from '@tanstack/react-query'
import { type ComponentType, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useCreateAttempt } from '../../../create-attempt.ts'
import { useOfflineText } from '../../../offline.ts'
import { Button } from '../../../ui/button.tsx'
import { Dialog } from '../../../ui/dialog.tsx'
import { Notice, Progress } from '../../../ui/feedback.tsx'
import { Field, Select } from '../../../ui/field.tsx'
import { useHistoryApi } from '../../settings/history/history-api.tsx'
import { operationUndo, UndoDialog } from '../../settings/history/undo-dialog.tsx'
import type { BulkFormProps, BulkParams } from './bulk-forms.tsx'
import { type BulkJob, type BulkStart, type ListsApi, ListsApiError } from './lists-api.ts'
import './lists.css'

// Окно массового действия (тикет crm-deals/12): действие выполняет сервер фоновой задачей (каркас
// crm-deals/04), окно показывает прогресс и журнал записей с ошибкой. После завершения —
// «Скасувати дію»: окно отмены операции (тикет crm-history/07) вместо этого. Данные действия собирает
// его форма (bulk-forms.tsx, тикет crm-deals/29). Запуск идёт с `Idempotency-Key`: повторное нажатие
// после потерянного ответа второй операции не запускает (create-attempt.ts). Окно можно закрыть до
// конца операции: за ней следит followJob, и экран всё равно узнаёт, что она закончилась.
// Окно одно у сделок (bulk-dialog.tsx) и у задач (routes/tasks/tasks-bulk.tsx, тикет crm-tasks/17):
// действия, их формы и ссылку на запись даёт экран.

/** Запуск операции и её ход — часть клиента списков. */
export type BulkApi = Pick<ListsApi, 'startBulk' | 'bulkJob'>

/** Операцию запустила предыдущая попытка, ответ на которую не дошёл. */
class AlreadyStartedError extends Error {
  readonly job: BulkJob
  constructor(job: BulkJob) {
    super('Операцию запустила предыдущая попытка')
    this.job = job
  }
}

/** Как часто спрашивать прогресс. */
const POLL_MS = 1000

const jobQuery = (api: BulkApi, projectId: string, jobId: string) => ({
  queryKey: ['bulk-job', projectId, jobId],
  queryFn: () => api.bulkJob(projectId, jobId),
  retry: false,
})

const isFinished = (job: BulkJob | undefined) => job?.status === 'done' || job?.status === 'failed'

/**
 * Спрашивает ход операции, пока она не закончится, — и когда окно закрыли; тогда же — `onFinished`.
 * Сбой связи и сервера — ждём дальше; отказ (вышли из системы, операции не видно) — перестаём.
 */
function followJob(
  queryClient: QueryClient,
  query: ReturnType<typeof jobQuery>,
  onFinished: () => void,
) {
  const observer = new QueryObserver(queryClient, { ...query, refetchInterval: POLL_MS })
  const stop = observer.subscribe(({ data, error }) => {
    if (isFinished(data)) {
      stop()
      onFinished()
    } else if (error instanceof ListsApiError && [401, 403, 404].includes(error.status)) stop()
  })
}

/** Причина отказа словами; у незнакомого кода — общий текст, а не код. */
function useBulkErrorText(): (code: string) => string {
  const { t } = useTranslation('lists')
  return (code) =>
    t(`bulk.errors.${code}` as 'bulk.errors.FAILED', { defaultValue: t('bulk.errors.FAILED') })
}

export function BulkWindow<Sources, Action extends string>({
  api,
  projectId,
  selection,
  total,
  actions,
  forms,
  sources,
  recordHref,
  onClose,
  onFinished,
}: {
  api: BulkApi
  projectId: string
  selection: { ids: string[] } | { filter: FilterGroup }
  /** Сколько записей выбрано, текстом: по фильтру — счётчик списка («10 000+»). */
  total: string
  /** Действия, доступные правам, по порядку списка; хотя бы одно. */
  actions: readonly Action[]
  /** Форма данных каждого действия. */
  forms: Readonly<Record<Action, ComponentType<BulkFormProps<Sources>>>>
  sources: Sources
  /** Адрес записи с ошибкой; нет — названия без ссылок. */
  recordHref?: (id: string) => string
  /** `launched` — действие запускали, даже если ответа ещё нет: выбор записей отработал. */
  onClose: (launched: boolean) => void
  /** Операция (или её отмена) закончилась — в том числе после закрытия окна. */
  onFinished: () => void
}) {
  const { t } = useTranslation('lists')
  const { t: tHistory } = useTranslation('history')
  const offlineText = useOfflineText()
  const errorText = useBulkErrorText()
  const history = useHistoryApi()
  const [action, setAction] = useState<Action>(actions[0] as Action)
  const attempt = useCreateAttempt<BulkStart, BulkJob>((job) => new AlreadyStartedError(job))
  const [earlier, setEarlier] = useState(false)
  const [jobId, setJobId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [undoing, setUndoing] = useState(false)

  const queryClient = useQueryClient()
  // Ход спрашивает followJob, окно только показывает прочитанное.
  const job = useQuery({ ...jobQuery(api, projectId, jobId ?? ''), enabled: false })

  function follow(id: string) {
    setJobId(id)
    followJob(queryClient, jobQuery(api, projectId, id), onFinished)
  }
  const close = () => onClose(busy || jobId !== null)

  /** Почему операция не запущена. */
  function refusalText(caught: unknown): string {
    if (!(caught instanceof ListsApiError)) return offlineText(caught) ?? t('bulk.startFailed')
    if (caught.status === 403) return t('bulk.noAccess')
    const reason = caught.details.code
    if (typeof reason !== 'string') return t('bulk.startFailed')
    return t('bulk.refused', { reason: errorText(reason) })
  }

  async function start(params?: BulkParams) {
    setBusy(true)
    setError(null)
    try {
      const started = await attempt.create(
        { action, selection, ...(params ? { params } : {}) },
        (input, key) => api.startBulk(projectId, input, key),
      )
      follow(started.id)
    } catch (caught) {
      if (caught instanceof AlreadyStartedError) {
        setEarlier(true)
        follow(caught.job.id)
      } else setError(refusalText(caught))
    } finally {
      setBusy(false)
    }
  }

  const ActionForm: ComponentType<BulkFormProps<Sources>> = forms[action]
  const current = job.data
  const finished = isFinished(current)
  // Отменять есть что, только если изменена хоть одна запись.
  const undoable = finished && current !== undefined && current.processed > current.failed

  if (undoing && jobId !== null) {
    return (
      <UndoDialog
        projectId={projectId}
        title={tHistory('dialog.titleOf', {
          action: tHistory(`actions.${current?.action ?? action}` as 'actions.deals.archive'),
        })}
        actions={operationUndo(history, projectId, { bulkJobId: jobId })}
        onClose={close}
        onFinished={onFinished}
      />
    )
  }

  return (
    <Dialog
      open
      onClose={close}
      title={t('bulk.title')}
      footer={
        jobId === null ? undefined : (
          <>
            {undoable && (
              <Button variant="secondary" onClick={() => setUndoing(true)}>
                {t('bulk.undo')}
              </Button>
            )}
            <Button variant={finished ? 'primary' : 'quiet'} onClick={close}>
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
                setAction(event.target.value as Action)
                setError(null)
              }}
            >
              {actions.map((code) => (
                <option key={code} value={code}>
                  {t(`bulk.actions.${code}` as 'bulk.actions.deals.archive')}
                </option>
              ))}
            </Select>
          </Field>
          <ActionForm
            key={action}
            sources={sources}
            busy={busy}
            error={error}
            onCancel={close}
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
                  { defaultValue: t('bulk.errors.FAILED') },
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
                    {e.title === null ? (
                      t('bulk.hiddenRecord')
                    ) : recordHref ? (
                      <a href={recordHref(e.recordId)}>{e.title}</a>
                    ) : (
                      e.title
                    )}
                    {' — '}
                    {errorText(e.code)}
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
