import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import {
  projectHref,
  projectQueryKey,
  useProjectCode,
} from '../../components/project-switcher/current-project.tsx'
import './open-deals-hint.css'

// Подсказка «у клиента уже есть открытые сделки» (тикет crm-deals/17) — в окнах, откуда создаётся
// сделка: «Нова угода» и допродажа. Создать сделку она не мешает: открытых сделок у клиента в
// воронке может быть несколько. Сделки — из обычного списка `GET /v1/deals`, то есть только те,
// которые видит пользователь; о том, что есть и другие, подсказка не говорит. Список не
// загрузился — подсказки нет.

/** Сколько сделок показывает подсказка: последние изменённые. */
const SHOWN = 5

export interface OpenDeals {
  items: { id: string; title: string }[]
  /** Есть ещё страницы — показаны не все. */
  nextCursor: string | null
}

/** Запрос открытых сделок контакта в воронке, последние изменённые сверху. */
export function openDealsPath(contactId: string, pipelineId: string): string {
  const query = new URLSearchParams({
    primary_contact: contactId,
    pipeline: pipelineId,
    status: 'open',
    sort: 'updatedAt:desc',
    limit: String(SHOWN),
  })
  return `/deals?${query}`
}

export function OpenDealsHint({
  api,
  projectId,
  contactId,
  pipelineId,
}: {
  api: { openDeals(projectId: string, contactId: string, pipelineId: string): Promise<OpenDeals> }
  projectId: string
  contactId: string
  pipelineId: string
}) {
  const { t } = useTranslation('deals')
  const code = useProjectCode()
  const deals = useQuery({
    queryKey: projectQueryKey(projectId, 'deals', 'open-of-contact', contactId, pipelineId),
    queryFn: () => api.openDeals(projectId, contactId, pipelineId),
    retry: false,
  })
  if (!deals.data || deals.data.items.length === 0) return null
  return (
    <div className="ui-notice open-deals-hint" role="status">
      <span>{t('openDeals.title')}</span>
      <ul>
        {deals.data.items.map((deal) => (
          <li key={deal.id}>
            {/* Новая вкладка: введённое в окне не пропадает. */}
            <a
              href={projectHref(code, `/deals/${deal.id}`)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {deal.title}
            </a>
          </li>
        ))}
        {deals.data.nextCursor !== null && <li>{t('openDeals.more')}</li>}
      </ul>
    </div>
  )
}
