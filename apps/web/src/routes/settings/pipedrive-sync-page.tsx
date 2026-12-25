import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useCurrencyOptions } from '../../components/currencies/currencies-api.tsx'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../components/project-switcher/current-project.tsx'
import { useFormat } from '../../format/format-provider.tsx'
import { Badge } from '../../ui/badge.tsx'
import { Button } from '../../ui/button.tsx'
import { Notice, Progress, Skeleton } from '../../ui/feedback.tsx'
import { Select } from '../../ui/field.tsx'
import { ConfirmDialog } from './fields/group-dialogs.tsx'
import {
  type BackfillProgress,
  type IssueSummary,
  type LeftRecords,
  type PipedriveSyncApi,
  PipedriveSyncApiError,
  pipedriveRecordUrl,
  type ReportRow,
  type SyncIssue,
} from './pipedrive-sync-api.ts'
import type { SettingsPipeline } from './pipelines-api.ts'
import './pipedrive-sync.css'
import './settings.css'

// Настройки → «Синхронізація з Pipedrive» (тикет crm-pipedrive-sync/21): только администратору
// проекта (иначе API отвечает 403). Плашки «Дзеркало», времена опроса, сверки и вебхука,
// предупреждения (опроса не было больше часа; вебхук молчит больше суток), отчёт сверки по
// воронкам и этапам с подсветкой разницы, открытые проблемы с кодом и номером Pipedrive (ссылка на
// запись Pipedrive по номеру, без данных клиента), ход загрузки истории и файлов. Администратору
// системы — и часть аккаунта: проблемы без проекта, воронки без маршрута, неудачные записи сверки.
// Названия воронок и этапов — из справочника воронок проекта (`pipelines`), не из API синхронизации.
// Созданное в CRM осталось у прежней копии сделки (тикет 42) — сколько чего и «закрыть».

export interface PipedriveSyncPageProps {
  api: PipedriveSyncApi
  /** Воронки проекта с этапами — названия строк отчёта (этапа нет в списке — номера Pipedrive). */
  pipelines: (projectId: string) => Promise<SettingsPipeline[]>
}

export function PipedriveSyncPage(props: PipedriveSyncPageProps) {
  const { t } = useTranslation('settings')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('pipedriveSync.title')}</h1>
        <p>{t('pipedriveSync.noProject')}</p>
      </section>
    )
  }
  return <SyncStatusView key={current.id} {...props} projectId={current.id} />
}

function SyncStatusView({
  api,
  pipelines,
  projectId,
}: PipedriveSyncPageProps & { projectId: string }) {
  const { t } = useTranslation('settings')
  const format = useFormat()
  const status = useQuery({
    queryKey: projectQueryKey(projectId, 'pipedrive-sync', 'status'),
    queryFn: () => api.status(projectId),
    retry: false,
  })
  const names = useQuery({
    queryKey: projectQueryKey(projectId, 'pipedrive-sync', 'pipelines'),
    queryFn: () => pipelines(projectId),
    retry: false,
  })

  if (status.isPending) {
    return (
      <section className="pipedrive-sync">
        <h1>{t('pipedriveSync.title')}</h1>
        <Skeleton label={t('pipedriveSync.loading')} />
      </section>
    )
  }
  if (status.isError) {
    const denied = status.error instanceof PipedriveSyncApiError && status.error.status === 403
    return (
      <section className="pipedrive-sync">
        <h1>{t('pipedriveSync.title')}</h1>
        <p role="alert">{denied ? t('pipedriveSync.noAccess') : t('pipedriveSync.failed')}</p>
      </section>
    )
  }
  const state = status.data
  const when = (value: string | null) =>
    value === null ? t('pipedriveSync.never') : format.formatDateTime(value)
  const stageName = stageNames(names.data ?? [])

  return (
    <section className="pipedrive-sync">
      <h1>{t('pipedriveSync.title')}</h1>
      {state.warnings.map((warning) => (
        <Notice key={warning} kind="alert">
          {t(`pipedriveSync.warnings.${warning}`)}
        </Notice>
      ))}
      <dl className="pipedrive-sync__facts">
        <div className="pipedrive-sync__fact">
          <dt>{t('pipedriveSync.mirror')}</dt>
          <dd>
            <Badge tone={state.mirror ? 'accent' : 'neutral'}>
              {state.mirror ? t('pipedriveSync.yes') : t('pipedriveSync.no')}
            </Badge>
          </dd>
        </div>
        <div className="pipedrive-sync__fact">
          <dt>{t('pipedriveSync.lastPoll')}</dt>
          <dd>{when(state.lastPollAt)}</dd>
        </div>
        <div className="pipedrive-sync__fact">
          <dt>{t('pipedriveSync.lastReconcile')}</dt>
          <dd>{when(state.lastReconcileAt)}</dd>
        </div>
        <div className="pipedrive-sync__fact">
          <dt>{t('pipedriveSync.lastWebhook')}</dt>
          <dd>{when(state.lastWebhookAt)}</dd>
        </div>
      </dl>

      <IssueCounts title={t('pipedriveSync.issuesTitle')} summary={state.issues} />
      <IssueList api={api} projectId={projectId} summary={state.issues} />

      <h2>{t('pipedriveSync.reportTitle')}</h2>
      {state.report === null ? (
        <p>{t('pipedriveSync.noReport')}</p>
      ) : (
        <>
          <p>
            {t('pipedriveSync.reportAt', { at: format.formatDateTime(state.report.at) })}{' '}
            {state.report.differences === 0
              ? t('pipedriveSync.noDifferences')
              : t('pipedriveSync.differences', { count: state.report.differences })}
          </p>
          <ReportTable
            projectId={projectId}
            caption={t('pipedriveSync.reportCaption')}
            rows={state.report.rows}
            stageName={stageName}
          />
        </>
      )}

      <h2>{t('pipedriveSync.backfillTitle')}</h2>
      <BackfillLine label={t('pipedriveSync.history')} progress={state.backfill.history} />
      <BackfillLine label={t('pipedriveSync.files')} progress={state.backfill.files} />

      {state.account && (
        <section className="pipedrive-sync__account" aria-labelledby={`${projectId}-account`}>
          <h2 id={`${projectId}-account`}>{t('pipedriveSync.accountTitle')}</h2>
          <p>{t('pipedriveSync.accountHint')}</p>
          <IssueCounts title={t('pipedriveSync.accountIssues')} summary={state.account.issues} />
          {state.account.unroutedRows.length > 0 && (
            <ReportTable
              projectId={projectId}
              caption={t('pipedriveSync.unroutedCaption')}
              rows={state.account.unroutedRows}
              stageName={stageName}
            />
          )}
          <h3>{t('pipedriveSync.failedTitle', { count: state.account.failedTotal })}</h3>
          {state.account.failed.length === 0 ? (
            <p>{t('pipedriveSync.noFailed')}</p>
          ) : (
            <ul className="pipedrive-sync__failed">
              {state.account.failed.map((f) => (
                <li key={`${f.entity}:${f.id}:${f.code}`}>
                  <PipedriveNumber entity={f.entity} pipedriveId={f.id} /> — <code>{f.code}</code>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </section>
  )
}

/** Названия этапов по id CRM: «Воронка → Етап». */
function stageNames(pipelines: SettingsPipeline[]): (row: ReportRow) => string | null {
  const byStage = new Map<string, string>()
  for (const pipeline of pipelines) {
    for (const stage of pipeline.stages) byStage.set(stage.id, `${pipeline.name} → ${stage.name}`)
  }
  return (row) => (row.crmStageId === null ? null : (byStage.get(row.crmStageId) ?? null))
}

/** Перевод по ключу из ответа API (код, сущность): типы i18next такие ключи не знают. */
function useDynamicT() {
  const { t } = useTranslation('settings')
  return t as unknown as (key: string, options?: Record<string, unknown>) => string
}

/** Код проблемы словами и сам код; неизвестный код — только код. */
function IssueLabel({ code }: { code: string }) {
  const tx = useDynamicT()
  const text = tx(`pipedriveSync.codes.${code}`, { defaultValue: '' })
  return (
    <>
      {text && <span>{text}</span>} <code>{code}</code>
    </>
  )
}

function IssueCounts({ title, summary }: { title: string; summary: IssueSummary }) {
  const { t } = useTranslation('settings')
  return (
    <>
      <h2>{title}</h2>
      <p>
        {t('pipedriveSync.openIssues', { count: summary.open })}{' '}
        <Badge tone={summary.blocking > 0 ? 'danger' : 'win'}>
          {t('pipedriveSync.blockingIssues', { count: summary.blocking })}
        </Badge>
      </p>
      {summary.codes.length > 0 && (
        <ul className="pipedrive-sync__codes">
          {summary.codes.map((c) => (
            <li key={c.code}>
              <IssueLabel code={c.code} />: {c.open}
              {c.blocking > 0 && (
                <>
                  {' '}
                  <Badge tone="danger">
                    {t('pipedriveSync.blockingIssues', { count: c.blocking })}
                  </Badge>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

/** Команда, которой человек подтверждает удаление (CONFIRM_DELETIONS, reconcile.ts в API). */
const CONFIRM_DELETIONS = 'pnpm --filter @alpi/api pipedrive-sync reconcile --confirm-deletions'

/** Неполный список: сколько записей не пришло и что делать, если их и правда удалили. */
function MissingRecords({ missing }: { missing: number }) {
  const { t } = useTranslation('settings')
  const format = useFormat()
  return (
    <p>
      {t('pipedriveSync.missingRecords', { missing: format.formatNumber(missing) })}{' '}
      <code>{CONFIRM_DELETIONS}</code>
    </p>
  )
}

const LEFT_KINDS = ['notes', 'tasks', 'files', 'products', 'participants', 'fields'] as const

const CRM_RECORDS_LEFT = 'CRM_RECORDS_LEFT'

/**
 * Созданное в CRM, что осталось у прежней копии сделки: только числа — и кнопка «закрыть». `left` —
 * null, если копии уже нет: закрыть строку всё равно можно.
 */
function LeftAtOldCopy({ left, onClose }: { left: LeftRecords | null; onClose: () => void }) {
  const { t } = useTranslation('settings')
  const format = useFormat()
  const items = LEFT_KINDS.flatMap((kind) =>
    left && left[kind] > 0
      ? [`${t(`pipedriveSync.left.${kind}`)}: ${format.formatNumber(left[kind])}`]
      : [],
  )
  return (
    <>
      {items.length > 0 && <p>{items.join(', ')}</p>}
      <p>{t(left ? 'pipedriveSync.left.hint' : 'pipedriveSync.left.gone')}</p>
      <Button type="button" size="sm" onClick={onClose}>
        {t('pipedriveSync.left.close')}
      </Button>
    </>
  )
}

/** Номер записи Pipedrive — ссылкой, если у сущности есть страница в Pipedrive; null — номера нет. */
function PipedriveNumber({ entity, pipedriveId }: Pick<SyncIssue, 'entity' | 'pipedriveId'>) {
  const { t } = useTranslation('settings')
  const tx = useDynamicT()
  const url = pipedriveRecordUrl(entity, pipedriveId)
  const name = tx(`pipedriveSync.entities.${entity}`, { defaultValue: entity })
  // Диск сервера (NO_DISK_SPACE) — не запись Pipedrive, номера у него нет.
  const text =
    entity === 'disk'
      ? name
      : pipedriveId === null
        ? t('pipedriveSync.recordNoNumber', { entity: name })
        : t('pipedriveSync.record', { entity: name, id: pipedriveId })
  return url === null ? (
    <span>{text}</span>
  ) : (
    <a href={url} target="_blank" rel="noopener noreferrer">
      {text}
    </a>
  )
}

function IssueList({
  api,
  projectId,
  summary,
}: {
  api: PipedriveSyncApi
  projectId: string
  summary: IssueSummary
}) {
  const { t } = useTranslation('settings')
  const format = useFormat()
  const [code, setCode] = useState('')
  const [closing, setClosing] = useState<SyncIssue | null>(null)
  const queryClient = useQueryClient()
  const filterId = useId()
  const pages = useInfiniteQuery({
    queryKey: projectQueryKey(projectId, 'pipedrive-sync', 'issues', code),
    queryFn: ({ pageParam }) =>
      api.issues(projectId, {
        ...(code ? { code } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    initialPageParam: '',
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    retry: false,
  })
  const items: SyncIssue[] = pages.data?.pages.flatMap((page) => page.data) ?? []

  async function close(issue: SyncIssue): Promise<string | null> {
    try {
      await api.closeIssue(projectId, issue.id)
    } catch {
      return t('pipedriveSync.left.failed')
    }
    setClosing(null)
    // Кода в счётчиках может больше не быть: отбор по нему показал бы пустой список.
    setCode('')
    await queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'pipedrive-sync') })
    return null
  }

  return (
    <>
      {summary.codes.length > 1 && (
        <p className="pipedrive-sync__filter">
          <label htmlFor={filterId}>{t('pipedriveSync.codeFilter')}</label>{' '}
          <Select id={filterId} size="sm" value={code} onChange={(e) => setCode(e.target.value)}>
            <option value="">{t('pipedriveSync.allCodes')}</option>
            {summary.codes.map((c) => (
              <option key={c.code} value={c.code}>
                {c.code}
              </option>
            ))}
          </Select>
        </p>
      )}
      {pages.isError ? (
        <p role="alert">{t('pipedriveSync.failed')}</p>
      ) : (
        <div className="ui-table-wrap">
          <table className="ui-table pipedrive-sync__issues">
            <caption>{t('pipedriveSync.issuesCaption')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('pipedriveSync.columns.code')}</th>
                <th scope="col">{t('pipedriveSync.columns.record')}</th>
                <th scope="col">{t('pipedriveSync.columns.blocking')}</th>
                <th scope="col">{t('pipedriveSync.columns.lastSeen')}</th>
              </tr>
            </thead>
            <tbody>
              {items.length === 0 && !pages.isPending ? (
                <tr>
                  <td colSpan={4}>{t('pipedriveSync.noIssues')}</td>
                </tr>
              ) : (
                items.map((issue) => (
                  <tr key={issue.id}>
                    <td>
                      <IssueLabel code={issue.code} />
                      {issue.account && (
                        <>
                          {' '}
                          <Badge>{t('pipedriveSync.accountBadge')}</Badge>
                        </>
                      )}
                      {typeof issue.missing === 'number' && (
                        <MissingRecords missing={issue.missing} />
                      )}
                      {issue.code === CRM_RECORDS_LEFT && (
                        <LeftAtOldCopy
                          left={issue.left ?? null}
                          onClose={() => setClosing(issue)}
                        />
                      )}
                    </td>
                    <td>
                      <PipedriveNumber entity={issue.entity} pipedriveId={issue.pipedriveId} />
                    </td>
                    <td>
                      {issue.blocking ? (
                        <Badge tone="danger">{t('pipedriveSync.blocking')}</Badge>
                      ) : (
                        t('pipedriveSync.notBlocking')
                      )}
                    </td>
                    <td>{format.formatDateTime(issue.lastSeenAt)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
      {pages.hasNextPage && (
        <Button
          type="button"
          size="sm"
          disabled={pages.isFetchingNextPage}
          onClick={() => void pages.fetchNextPage()}
        >
          {t('pipedriveSync.more')}
        </Button>
      )}
      {closing && (
        <ConfirmDialog
          title={
            closing.pipedriveId === null
              ? t('pipedriveSync.left.confirmTitleNoNumber')
              : t('pipedriveSync.left.confirmTitle', { id: closing.pipedriveId })
          }
          text={t(closing.left ? 'pipedriveSync.left.confirmText' : 'pipedriveSync.left.gone')}
          confirmLabel={t('pipedriveSync.left.close')}
          onConfirm={() => close(closing)}
          onClose={() => setClosing(null)}
        />
      )}
    </>
  )
}

function ReportTable({
  projectId,
  caption,
  rows,
  stageName,
}: {
  projectId: string
  caption: string
  rows: ReportRow[]
  stageName: (row: ReportRow) => string | null
}) {
  const { t } = useTranslation('settings')
  const format = useFormat()
  const currencies = useCurrencyOptions(projectId)
  // Валюта строки отчёта — как в Pipedrive: бывает пустой (сделки без суммы) или не из валют проекта
  // (UNKNOWN_CURRENCY); Intl на таком коде бросает RangeError — сумма тогда просто числом.
  const money = (cents: number, currency: string) =>
    currencies.some(({ value }) => value === currency)
      ? format.formatMoney(cents / 100, currency)
      : format.formatNumber(cents / 100, { maximumFractionDigits: 2 })
  const totals = (count: number, cents: number, currency: string) =>
    `${format.formatNumber(count)} · ${money(cents, currency)}`
  return (
    <div className="ui-table-wrap">
      <table className="ui-table pipedrive-sync__report">
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{t('pipedriveSync.columns.stage')}</th>
            <th scope="col">{t('pipedriveSync.columns.currency')}</th>
            <th scope="col" className="ui-table__num">
              {t('pipedriveSync.columns.pipedrive')}
            </th>
            <th scope="col" className="ui-table__num">
              {t('pipedriveSync.columns.crm')}
            </th>
            <th scope="col" className="ui-table__num">
              {t('pipedriveSync.columns.diff')}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={5}>{t('pipedriveSync.noRows')}</td>
            </tr>
          ) : (
            rows.map((row) => (
              <tr
                key={`${row.pipelineId}:${row.stageId}:${row.currency}`}
                className={row.diff ? 'pipedrive-sync__row--diff' : undefined}
              >
                <th scope="row">
                  {stageName(row) ??
                    t('pipedriveSync.stageNumber', {
                      pipeline: row.pipelineId ?? '—',
                      stage: row.stageId,
                    })}
                </th>
                <td>{row.currency || '—'}</td>
                <td className="ui-table__num">
                  {totals(row.pipedrive.count, row.pipedrive.cents, row.currency)}
                </td>
                <td className="ui-table__num">
                  {totals(row.crm.count, row.crm.cents, row.currency)}
                </td>
                <td className="ui-table__num">
                  {row.diff === null ? (
                    t('pipedriveSync.same')
                  ) : (
                    <strong>
                      {t('pipedriveSync.diff', {
                        deals: format.formatNumber(row.diff.count),
                        sum: money(row.diff.cents, row.currency),
                      })}
                    </strong>
                  )}
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  )
}

function BackfillLine({ label, progress }: { label: string; progress: BackfillProgress | null }) {
  const { t } = useTranslation('settings')
  const format = useFormat()
  if (progress === null) {
    return (
      <p>
        {label}: {t('pipedriveSync.notStarted')}
      </p>
    )
  }
  return (
    <div className="pipedrive-sync__backfill">
      <p>
        {label}:{' '}
        {t('pipedriveSync.progress', {
          done: format.formatNumber(progress.done),
          total: format.formatNumber(progress.total),
        })}
      </p>
      <Progress label={label} value={progress.done} max={Math.max(progress.total, 1)} />
    </div>
  )
}
