import type { IntakeSourceSummary, UnlinkedViewItem } from '@alpi/shared'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import { useFormat } from '../../../format/format-provider.tsx'
import { Button } from '../../../ui/button.tsx'
import { Skeleton } from '../../../ui/feedback.tsx'
import type { IntakeSourcesApi } from './intake-sources-api.ts'
import { useDateFormat, useErrorText } from './intake-sources-format.ts'

// «Перегляди без клієнта» над журналом входящих источника (тикет crm-intake/17): просмотры вебинара,
// для которых клиента нет или их несколько, — с телефоном и email как пришли. Журнал хранит запрос
// 30 дней, просмотр ждёт клиента год. Права — те же, что у журнала.

export function UnlinkedViews({
  api,
  projectId,
  source,
}: {
  api: IntakeSourcesApi
  projectId: string
  source: IntakeSourceSummary
}) {
  const { t } = useTranslation('intake-sources')
  const errorText = useErrorText()
  const list = useInfiniteQuery({
    queryKey: [...projectQueryKey(projectId, 'intake-sources'), source.id, 'unlinked-views'],
    queryFn: ({ pageParam }) => api.unlinkedViews(projectId, source.id, pageParam || undefined),
    initialPageParam: '',
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    retry: false,
  })
  const views = list.data?.pages.flatMap((page) => page.data) ?? []
  return (
    <section className="intake-sources__log" aria-label={t('unlinked.title')}>
      <h3>{t('unlinked.title')}</h3>
      <p className="directory__hint">{t('unlinked.hint')}</p>
      {list.isPending && <Skeleton />}
      {list.isError && (
        <p className="ui-notice" role="alert">
          {errorText(list.error)}
        </p>
      )}
      {list.isSuccess && views.length === 0 && <p>{t('unlinked.empty')}</p>}
      {views.length > 0 && (
        <ul className="intake-sources__requests">
          {views.map((view) => (
            <UnlinkedView key={view.id} view={view} />
          ))}
        </ul>
      )}
      {list.hasNextPage && (
        <div className="directory__row">
          <Button
            size="sm"
            busy={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
          >
            {t('journal.loadMore')}
          </Button>
        </div>
      )}
    </section>
  )
}

function UnlinkedView({ view }: { view: UnlinkedViewItem }) {
  const { t } = useTranslation(['intake-sources', 'timeline'])
  const date = useDateFormat()
  const format = useFormat()
  return (
    <li className="intake-sources__request">
      <div className="intake-sources__request-head">
        <span className="intake-sources__request-time">{date(view.receivedAt)}</span>
        <b>{view.webinar}</b>
      </div>
      <div className="intake-sources__request-meta">
        {view.phone && <span>{[view.dialCode, view.phone].filter(Boolean).join(' ')}</span>}
        {view.email && <span>{view.email}</span>}
        {view.startedAt && (
          <span>{t('timeline:webinarView.started', { at: date(view.startedAt) })}</span>
        )}
        {view.finishedAt && (
          <span>{t('timeline:webinarView.finished', { at: date(view.finishedAt) })}</span>
        )}
        {view.minutes !== null && (
          <span>{t('timeline:webinarView.minutes', { n: format.formatNumber(view.minutes) })}</span>
        )}
        {view.eventId && <code>{view.eventId}</code>}
      </div>
    </li>
  )
}
