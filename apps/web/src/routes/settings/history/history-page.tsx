import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  projectQueryKey,
  useCurrentProject,
} from '../../../components/project-switcher/current-project.tsx'
import { Badge, type BadgeTone } from '../../../ui/badge.tsx'
import { Button } from '../../../ui/button.tsx'
import { EmptyState, Notice, Skeleton } from '../../../ui/feedback.tsx'
import { dropMovedTasks } from '../../deals/$dealId/handed-over.tsx'
import { type BulkJobStatus, type HistoryOperation, useHistoryApi } from './history-api.tsx'
import { operationUndo, UndoDialog, useFormatWhen, usePersonName } from './undo-dialog.tsx'
import '../settings.css'
import './history.css'

// «Налаштування → Історія операцій» (тикет crm-history/07): массовые операции и откаты за 30
// дней из `GET /history/operations` — действие, кто, когда, сколько записей, статус. У операции,
// которую можно откатить, — «Скасувати» (окно отката, undo-dialog.tsx); у нельзя — причина. Откат
// — с пометкой, что он откатывает, без кнопки (пункт 7). Кого показывать — решает API:
// администратору — все, остальным — свои.

const STATUS_TONE: Record<BulkJobStatus, BadgeTone> = {
  queued: 'neutral',
  running: 'accent',
  done: 'win',
  failed: 'danger',
}

/** Что открыто в окне: откат операции или отчёт готового отката. */
type Open = { operation: HistoryOperation } | { undoId: string; title: string }

export function HistoryPage({ user }: { user: { id: string; name: string } }) {
  const { t } = useTranslation('history')
  const api = useHistoryApi()
  const queryClient = useQueryClient()
  const projectId = useCurrentProject().current?.id ?? ''
  const name = usePersonName(projectId)
  const when = useFormatWhen()
  const [open, setOpen] = useState<Open | null>(null)
  const listKey = projectQueryKey(projectId, 'history-operations')

  const list = useInfiniteQuery({
    queryKey: listKey,
    queryFn: ({ pageParam }) => api.operations(projectId, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: projectId !== '',
    retry: false,
  })
  const items = list.data?.pages.flatMap((page) => page.items) ?? []
  const byId = new Map(items.flatMap((item) => (item.id === null ? [] : [[item.id, item]])))

  const action = (code: string) =>
    t(`actions.${code}` as 'actions.deals.archive', { defaultValue: code })
  const who = (id: string) =>
    id === user.id ? `${user.name} (${t('you')})` : (name(id) ?? t('someone'))
  const undoLabel = (operation: HistoryOperation) =>
    t('undoLabel', { action: action(operation.action), date: when(operation.createdAt) })

  /** Что откатывает откат. */
  function undoes(operation: HistoryOperation): string {
    if (operation.undoOf === null) return t('undoesKey')
    const target = byId.get(operation.undoOf)
    return target
      ? t('undoesOperation', { action: action(target.action), date: when(target.createdAt) })
      : t('undoesUnknown')
  }

  return (
    <section className="history">
      <h1>{t('title')}</h1>
      <p className="history__intro">{t('intro')}</p>
      {list.isPending ? (
        <Skeleton label={t('loading')} />
      ) : list.isError ? (
        <Notice kind="alert">{t('loadFailed')}</Notice>
      ) : items.length === 0 ? (
        <EmptyState title={t('empty')} />
      ) : (
        <ul className="history__list" aria-label={t('listLabel')}>
          {items.map((operation) => {
            const report = operation.kind === 'undo' ? operation.id : (operation.undoneBy ?? null)
            return (
              <li key={operation.bulkJobId} className="history__item">
                <div className="history__main">
                  <p className="history__action">
                    {operation.kind === 'undo' && (
                      <Badge tone="ask" className="history__mark">
                        {t('undoMark')}
                      </Badge>
                    )}
                    <span>
                      {operation.kind === 'undo' ? undoes(operation) : action(operation.action)}
                    </span>
                  </p>
                  <p className="history__meta">
                    <span>{who(operation.initiatorId)}</span>
                    <time dateTime={operation.createdAt}>{when(operation.createdAt)}</time>
                    <span>
                      {operation.total === null
                        ? t('recordsUnknown')
                        : t('records', { total: operation.total })}
                    </span>
                    <Badge tone={STATUS_TONE[operation.status]}>
                      {t(`status.${operation.status}`)}
                    </Badge>
                  </p>
                </div>
                <div className="history__side">
                  {operation.undoable && operation.id !== null ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={undoLabel(operation)}
                      onClick={() => setOpen({ operation })}
                    >
                      {t('undo')}
                    </Button>
                  ) : (
                    operation.kind === 'bulk' &&
                    operation.reason !== null && (
                      <p className="history__reason">{t(`reasons.${operation.reason}`)}</p>
                    )
                  )}
                  {report !== null && (
                    <Button
                      size="sm"
                      variant="quiet"
                      onClick={() =>
                        setOpen({
                          undoId: report,
                          title: `${t('dialog.reportTitle')}: ${
                            operation.kind === 'undo' ? undoes(operation) : action(operation.action)
                          }`,
                        })
                      }
                    >
                      {t('openReport')}
                    </Button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
      {list.hasNextPage && (
        <Button
          variant="secondary"
          disabled={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        >
          {t('more')}
        </Button>
      )}
      {open !== null && (
        <UndoDialog
          projectId={projectId}
          onClose={() => setOpen(null)}
          onFinished={() => {
            // Отмена передачи сделок возвращает и их задачи.
            dropMovedTasks(queryClient, projectId)
            void queryClient.invalidateQueries({ queryKey: listKey })
          }}
          {...('operation' in open
            ? {
                title: undoLabel(open.operation),
                actions: operationUndo(api, projectId, { operationId: open.operation.id ?? '' }),
              }
            : { title: open.title, undoId: open.undoId })}
        />
      )}
    </section>
  )
}
