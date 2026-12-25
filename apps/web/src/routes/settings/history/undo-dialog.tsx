import {
  type FieldEntity,
  productPriceCurrency,
  UNDO_SKIP_REASONS,
  type UndoLaterEdit,
  type UndoPreview,
  type UndoPreviewField,
  type UndoReportItem,
  type UndoReportRow,
} from '@alpi/shared'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useCustomFieldName } from '../../../components/merge/custom-field-name.ts'
import {
  projectQueryKey,
  useProjectCode,
} from '../../../components/project-switcher/current-project.tsx'
import { useFormat } from '../../../format/format-provider.tsx'
import { useOfflineText } from '../../../offline.ts'
import { Button } from '../../../ui/button.tsx'
import { Dialog } from '../../../ui/dialog.tsx'
import { Notice, Progress } from '../../../ui/feedback.tsx'
import { ChangeText, CUSTOM } from './change-text.tsx'
import {
  type HistoryApi,
  HistoryApiError,
  type HistoryPerson,
  MERGE_SECTION_ENTITY,
  type UndoProgress,
  useHistoryApi,
} from './history-api.tsx'
import './history.css'

// Окно отката (тикет crm-history/07): предпросмотр «повернеться N, пропущено M» с разбивкой по
// причинам, подтверждение, прогресс фоновой задачи и итоговый отчёт по записям со ссылками на
// карточки. Окно не знает, что откатывается: предпросмотр и запуск приходят пропсом `actions`
// (массовая операция — operationUndo ниже; ключ API за период — тикет 09), прогресс и отчёт —
// общий `GET /history/undos/:id`. Строки раздела слияний (откат ключа) в списки отчёта не идут:
// их показывает `reportSection` того, кто открыл окно (тикет crm-history/09). Поля, которые
// возвращает отмена изменений ключа (тикеты 15, 16), предпросмотр показывает построчно: «було —
// стане» (change-text.tsx) или причина, почему поле останется как есть. Своё поле, скрытое от
// смотрящего, приходит без кода (`custom`) — «інше поле».

/** Предпросмотр и запуск отката одной цели. Отказ — HistoryApiError с кодом RFC 9457. */
export interface UndoActions {
  preview(): Promise<UndoPreview>
  start(): Promise<{ undoId: string }>
}

export type UndoDialogProps = {
  projectId: string
  /** Заголовок окна: что откатывается. */
  title: ReactNode
  onClose: () => void
  /** Откат закончился (готово или остановлен): экран обновляет свои списки. */
  onFinished?: () => void
  /** Свой раздел отчёта после списков — по всем загруженным строкам (слияния ключа API). */
  reportSection?: (items: UndoReportItem[]) => ReactNode
} & (
  | {
      /** Предпросмотр, подтверждение, прогресс и отчёт. */
      actions: UndoActions
    }
  | {
      /** Отчёт уже запущенного отката (прогресс, пока идёт). */
      undoId: string
    }
)

/** Как часто спрашивать прогресс отката, мс. */
const POLL_MS = 1000

/**
 * Откат массовой операции: id операции истории — `operationId` или, если известна только
 * фоновая задача (окно массовой операции, передача сделок), — найденный по `bulkJobId`. Задача
 * без операции истории (ничего не записала или сделана до выкладки эпика) — отказ
 * NOTHING_TO_UNDO (у идущей — OPERATION_IN_PROGRESS), как ответил бы API.
 */
export function operationUndo(
  api: HistoryApi,
  projectId: string,
  target: { operationId: string } | { bulkJobId: string },
): UndoActions {
  let resolved = 'operationId' in target ? target.operationId : null
  async function operationId(): Promise<string> {
    if (resolved !== null) return resolved
    const found =
      'bulkJobId' in target ? await api.operationOfJob(projectId, target.bulkJobId) : null
    if (!found?.id) throw new HistoryApiError(409, found?.reason ?? 'NOTHING_TO_UNDO')
    resolved = found.id
    return resolved
  }
  return {
    preview: async () => api.preview(projectId, await operationId()),
    start: async () => api.start(projectId, await operationId()),
  }
}

/**
 * Имя участника по id: из `GET /deals/owners`. shortcut: участники вне видимости менеджера
 * («свои») и отключённые там не отдаются — у них «інший користувач»; заменить, когда у API
 * появится справочник имён участников проекта без ограничения охватом.
 */
export function usePersonName(projectId: string): (id: string | null) => string | null {
  const api = useHistoryApi()
  const people = useQuery({
    queryKey: projectQueryKey(projectId, 'history-people'),
    queryFn: () => api.people(projectId),
    enabled: projectId !== '',
    retry: false,
    staleTime: 60_000,
  })
  const byId = new Map((people.data ?? []).map((p: HistoryPerson) => [p.id, p.name]))
  return (id) => (id === null ? null : (byId.get(id) ?? null))
}

/** Дата и время по личным настройкам формата. */
export function useFormatWhen(): (iso: string) => string {
  const format = useFormat()
  return (iso) => format.formatDateTime(iso)
}

/** Текст отказа API отката. */
function useErrorText(): (error: unknown) => string {
  const { t } = useTranslation('history')
  const offlineText = useOfflineText()
  return (error) =>
    error instanceof HistoryApiError && error.code !== ''
      ? t(`dialog.errors.${error.code}` as 'dialog.errors.unknown', {
          defaultValue: t('dialog.errors.unknown'),
        })
      : (offlineText(error) ?? t('dialog.errors.unknown'))
}

const finished = (progress: UndoProgress | undefined) =>
  progress?.status === 'done' || progress?.status === 'failed'

export function UndoDialog(props: UndoDialogProps) {
  const { projectId, title, onClose } = props
  const { t } = useTranslation('history')
  const api = useHistoryApi()
  const errorText = useErrorText()
  const key = useId()
  // Действия — из первого рендера: родитель может создавать их заново на каждый.
  const [actions] = useState(() => ('actions' in props ? props.actions : null))
  const [undoId, setUndoId] = useState<string | null>('undoId' in props ? props.undoId : null)
  const [startError, setStartError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  const preview = useQuery({
    queryKey: projectQueryKey(projectId, 'undo-preview', key),
    queryFn: () => (actions ? actions.preview() : Promise.reject(new Error('no actions'))),
    enabled: actions !== null && undoId === null,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  })

  const progress = useInfiniteQuery({
    queryKey: projectQueryKey(projectId, 'undo', undoId),
    queryFn: ({ pageParam }) => api.undo(projectId, undoId ?? '', pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: undoId !== null,
    retry: false,
    refetchInterval: (query) => (finished(query.state.data?.pages[0]) ? false : POLL_MS),
  })
  const first = progress.data?.pages[0]
  const done = finished(first)
  const items = progress.data?.pages.flatMap((page) => page.items) ?? []

  // Сообщить родителю о конце отката один раз.
  const onFinished = useRef(props.onFinished)
  onFinished.current = props.onFinished
  const reported = useRef(false)
  useEffect(() => {
    if (done && !reported.current) {
      reported.current = true
      onFinished.current?.()
    }
  }, [done])

  async function start() {
    if (!actions) return
    setPending(true)
    setStartError(null)
    try {
      const started = await actions.start()
      setUndoId(started.undoId)
    } catch (error) {
      setStartError(errorText(error))
    } finally {
      setPending(false)
    }
  }

  const canConfirm =
    undoId === null && preview.data !== undefined && preview.data.records.reverted > 0 && !pending

  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      className="undo-dialog"
      footer={
        undoId === null ? (
          <>
            <Button variant="quiet" onClick={onClose}>
              {t('dialog.close')}
            </Button>
            {preview.data && (
              <Button variant="danger" disabled={!canConfirm} onClick={() => void start()}>
                {t('dialog.confirm')}
              </Button>
            )}
          </>
        ) : (
          <Button variant={done ? 'primary' : 'quiet'} onClick={onClose}>
            {t('dialog.close')}
          </Button>
        )
      }
    >
      {undoId === null ? (
        <div className="undo-dialog__body">
          {preview.isPending && <p role="status">{t('dialog.previewLoading')}</p>}
          {preview.isError && <Notice kind="alert">{errorText(preview.error)}</Notice>}
          {preview.data && <Preview projectId={projectId} counts={preview.data} />}
          {startError && <Notice kind="alert">{startError}</Notice>}
        </div>
      ) : (
        <div className="undo-dialog__body">
          {progress.isError ? (
            <Notice kind="alert">{errorText(progress.error)}</Notice>
          ) : (
            <RunState progress={first} />
          )}
          {done && <Report projectId={projectId} items={items} />}
          {done && props.reportSection?.(items)}
          {done && progress.hasNextPage && (
            <Button
              size="sm"
              variant="secondary"
              disabled={progress.isFetchingNextPage}
              onClick={() => void progress.fetchNextPage()}
            >
              {t('dialog.more')}
            </Button>
          )}
        </div>
      )}
    </Dialog>
  )
}

/** Предпросмотр: сколько записей вернётся, почему остальные пропущены и поля «було — стане». */
function Preview({ projectId, counts }: { projectId: string; counts: UndoPreview }) {
  const { t } = useTranslation('history')
  const reasons = UNDO_SKIP_REASONS.filter((reason) => counts.skipped[reason] > 0)
  const fields = counts.fields.reverted + counts.fields.skipped
  return (
    <>
      <p>
        {t('dialog.preview', {
          reverted: counts.records.reverted,
          skipped: counts.records.skipped,
        })}
      </p>
      {fields > 0 && (
        <p className="undo-dialog__hint">
          {t('dialog.previewFields', {
            reverted: counts.fields.reverted,
            skipped: counts.fields.skipped,
          })}
        </p>
      )}
      {reasons.length > 0 && (
        <section aria-label={t('dialog.skippedTitle')}>
          <h3 className="undo-dialog__subtitle">{t('dialog.skippedTitle')}</h3>
          <ul className="undo-dialog__reasons">
            {reasons.map((reason) => (
              <li key={reason}>
                {t('dialog.skippedCount', {
                  reason: t(`dialog.skipReasons.${reason}`),
                  count: counts.skipped[reason],
                })}
              </li>
            ))}
          </ul>
        </section>
      )}
      {counts.changes && (
        <PreviewChanges projectId={projectId} changes={counts.changes} fields={fields} />
      )}
      {counts.records.reverted === 0 ? (
        <Notice kind="status">{t('dialog.nothingToRevert')}</Notice>
      ) : (
        <p className="undo-dialog__hint">{t('dialog.warning')}</p>
      )}
    </>
  )
}

/**
 * Поля предпросмотра: что вернётся («було — стане») и что останется как есть, с причиной. `fields` —
 * сколько полей в предпросмотре всего: этапа, ответственного и других прежних полей в строках нет,
 * они только в числах.
 */
function PreviewChanges({
  projectId,
  changes: { total, rows },
  fields,
}: {
  projectId: string
  changes: NonNullable<UndoPreview['changes']>
  fields: number
}) {
  const { t } = useTranslation('history')
  // Строка без поля — запись целиком: в числе полей её нет. Такие строки API отдаёт первыми.
  const listed = total - rows.filter((row) => row.field === null).length
  return (
    <>
      <RowList
        projectId={projectId}
        title={t('dialog.changesTitle')}
        items={rows.filter((row) => row.outcome === 'reverted')}
      />
      <RowList
        projectId={projectId}
        title={t('dialog.keptTitle')}
        items={rows.filter((row) => row.outcome === 'skipped')}
      />
      {total > rows.length && (
        <p className="undo-dialog__hint">
          {t('dialog.changesShown', { shown: rows.length, total })}
        </p>
      )}
      {fields > listed && (
        <p className="undo-dialog__hint">{t('dialog.otherFields', { count: fields - listed })}</p>
      )}
    </>
  )
}

/** Ход отката и итог. */
function RunState({ progress }: { progress: UndoProgress | undefined }) {
  const { t } = useTranslation('history')
  const known = progress?.total !== null && progress?.total !== undefined
  return (
    <>
      <Progress
        label={t('dialog.progressLabel')}
        {...(known && progress
          ? { value: progress.processed, max: Math.max(progress.total ?? 0, 1) }
          : {})}
      />
      {(!progress || progress.status === 'queued' || progress.status === 'running') && (
        <p role="status">
          {known && progress
            ? t('dialog.running', { processed: progress.processed, total: progress.total })
            : t('dialog.preparing')}
        </p>
      )}
      {progress?.status === 'done' && (
        <Notice kind="status">
          {t('dialog.done', {
            reverted: progress.counts.records.reverted,
            skipped: progress.counts.records.skipped,
          })}
        </Notice>
      )}
      {progress?.status === 'failed' && (
        <Notice kind="alert">
          {t('dialog.failed', {
            reason: t(`dialog.failures.${progress.failure}` as 'dialog.failures.RECORDS_BUSY', {
              defaultValue: progress.failure ?? '',
            }),
          })}
        </Notice>
      )}
    </>
  )
}

/** Отчёт: что вернулось и что пропущено, по записям со ссылками на карточки. */
function Report({ projectId, items }: { projectId: string; items: UndoReportRow[] }) {
  const { t } = useTranslation('history')
  const records = items.filter((item) => item.entityType !== MERGE_SECTION_ENTITY)
  return (
    <>
      <RowList
        projectId={projectId}
        title={t('dialog.skippedListTitle')}
        items={records.filter((item) => item.outcome === 'skipped')}
      />
      <RowList
        projectId={projectId}
        title={t('dialog.revertedTitle')}
        items={records.filter((item) => item.outcome === 'reverted')}
      />
    </>
  )
}

/** Строка отчёта или предпросмотра: у предпросмотра — ещё и значения поля. */
type Row = UndoReportRow & Partial<Pick<UndoPreviewField, 'change'>>

/** Раздел со строками по записям; без строк раздела нет. */
function RowList({ projectId, title, items }: { projectId: string; title: string; items: Row[] }) {
  const name = usePersonName(projectId)
  const when = useFormatWhen()
  if (items.length === 0) return null
  return (
    <section aria-label={title}>
      <h3 className="undo-dialog__subtitle">{title}</h3>
      <ul className="undo-dialog__report">
        {keyed(items).map(({ key, item }) => (
          <ReportRow
            key={key}
            projectId={projectId}
            item={item}
            record={items.filter((row) => row.entityId === item.entityId)}
            name={name}
            when={when}
          />
        ))}
      </ul>
    </section>
  )
}

/** Строки с ключами: у скрытых своих полей одной записи имя одно, поэтому в ключе есть и номер. */
function keyed(items: Row[]): { key: string; item: Row }[] {
  const seen = new Map<string, number>()
  return items.map((item) => {
    const row = `${item.entityType}:${item.entityId}:${item.field ?? ''}`
    const number = seen.get(row) ?? 0
    seen.set(row, number + 1)
    return { key: `${row}:${number}`, item }
  })
}

/**
 * Поле строки отчёта — как на экране записи: у сделки — подписи её карточки, у контакта и
 * организации — подписи их ленты, у цены товара — её валюта, у пользовательского — название из
 * настроек полей (тикет crm-pipedrive-look/87). Имени нет (поле удалено или скрыто) — «інше поле», а
 * не код.
 */
function FieldName({
  projectId,
  entityType,
  field,
}: {
  projectId: string
  entityType: string
  field: string
}) {
  const { t } = useTranslation(['history', 'deal-card', 'timeline'])
  const unknown = t('dialog.unknownField')
  if (field.startsWith(CUSTOM)) {
    return (
      <CustomName
        projectId={projectId}
        entity={entityType as FieldEntity}
        code={field.slice(CUSTOM.length)}
        unknown={unknown}
      />
    )
  }
  const currency = entityType === 'product' ? productPriceCurrency(field) : null
  if (currency !== null) return t('dialog.fields.price', { currency })
  if (entityType === 'contact' || entityType === 'organization') {
    return t(`timeline:fields.${field}` as 'timeline:fields.name', { defaultValue: unknown })
  }
  return t(
    [`dialog.fields.${field}`, `deal-card:fields.${field}`] as unknown as 'dialog.fields.stageId',
    { defaultValue: unknown },
  )
}

function CustomName({
  projectId,
  entity,
  code,
  unknown,
}: {
  projectId: string
  entity: FieldEntity
  code: string
  unknown: string
}) {
  return useCustomFieldName(projectId, entity)(code) ?? unknown
}

function ReportRow({
  projectId,
  item,
  record,
  name,
  when,
}: {
  projectId: string
  item: Row
  /** Строки той же записи в этом списке. */
  record: Row[]
  name: (id: string | null) => string | null
  when: (iso: string) => string
}) {
  const { t } = useTranslation('history')
  const entity = t(`dialog.entity.${item.entityType}` as 'dialog.entity.deal', {
    defaultValue: t('dialog.entity.other'),
  })
  // Название — только то, что API отдал смотрящему (тикет crm-build/16); нет названия (удалена
  // окончательно, вне доступа, заметка или файл) — начало id, как раньше.
  const label =
    item.title !== null
      ? t('dialog.titled', { entity, title: item.title })
      : `${entity} ${item.entityId.slice(0, 8)}`
  // Причина отказа без своего текста не показывается: «Відмова» понятнее, чем код.
  const refused =
    item.reason === 'REFUSED' && item.detail !== null
      ? t(`dialog.refused.${item.detail}` as 'dialog.refused.STAGE_DELETED', { defaultValue: '' })
      : ''
  return (
    <li>
      <EntityLink type={item.entityType} id={item.entityId}>
        {label}
      </EntityLink>
      {item.field !== null && (
        <span className="undo-dialog__field">
          {' · '}
          <span className="undo-dialog__field-name">
            <FieldName projectId={projectId} entityType={item.entityType} field={item.field} />
          </span>
        </span>
      )}
      {item.reason === null && item.change !== undefined && (
        <span>
          {' — '}
          <ChangeText
            projectId={projectId}
            item={{ ...item, change: item.change }}
            record={record}
            name={name}
          />
        </span>
      )}
      {item.reason !== null && (
        <span className="undo-dialog__reason">
          {' — '}
          {t(`dialog.skipReasons.${item.reason}`)}
          {refused !== '' && `: ${refused}`}
          {item.laterEdit !== null &&
            ` (${t('dialog.laterEdit', {
              who: laterWho(item.laterEdit, name, t),
              when: when(item.laterEdit.at),
            })})`}
          {item.reason === 'MERGED' && item.mergedIntoId !== null && (
            <>
              {' · '}
              <EntityLink type={item.entityType} id={item.mergedIntoId}>
                {t('dialog.mergedInto')}
              </EntityLink>
            </>
          )}
          {item.trash && ` · ${t('dialog.inTrash')}`}
          {item.trash?.parent && (
            <>
              {': '}
              <EntityLink type={item.trash.parent.entityType} id={item.trash.parent.entityId}>
                {t('dialog.titled', {
                  entity: t(
                    `dialog.entity.${item.trash.parent.entityType}` as 'dialog.entity.deal',
                  ),
                  title: item.trash.parent.title,
                })}
              </EntityLink>
            </>
          )}
        </span>
      )}
    </li>
  )
}

/** Кто менял после операции: участник, ключ API, источник регистраций или система. */
function laterWho(
  edit: UndoLaterEdit,
  name: (id: string | null) => string | null,
  t: ReturnType<typeof useTranslation<'history'>>['t'],
): string {
  if (edit.actorId !== null) return name(edit.actorId) ?? t('dialog.laterWho.unknown')
  if (edit.apiKeyId !== null) return t('dialog.laterWho.apiKey')
  if (edit.intakeSourceId !== null) return t('dialog.laterWho.intakeSource')
  return t('dialog.laterWho.system')
}

/** Ссылка на карточку сделки, контакта или организации; у остальных видов — просто текст. */
function EntityLink({ type, id, children }: { type: string; id: string; children: ReactNode }) {
  const code = useProjectCode()
  switch (type) {
    case 'deal':
      return (
        <Link to="/p/$code/deals/$dealId" params={{ code, dealId: id }}>
          {children}
        </Link>
      )
    case 'contact':
      return (
        <Link to="/p/$code/contacts/$contactId" params={{ code, contactId: id }}>
          {children}
        </Link>
      )
    case 'organization':
      return (
        <Link to="/p/$code/organizations/$organizationId" params={{ code, organizationId: id }}>
          {children}
        </Link>
      )
    default:
      return <span>{children}</span>
  }
}
