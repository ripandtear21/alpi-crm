import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { render, screen, waitFor } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { DealLabelsApiProvider } from '../../../components/deal-labels/deal-labels-api.tsx'
import {
  dealLabel,
  type FakeDealLabelsApi,
  fakeDealLabelsApi,
} from '../../../components/deal-labels/fake-deal-labels-api.ts'
import { CurrentProjectProvider } from '../../../components/project-switcher/current-project.tsx'
import { PROJECT_ALPI } from '../../../components/project-switcher/fake-projects-api.ts'
import type { TimelineItem } from '../../../components/timeline/timeline-api.ts'
import { createI18n, type Language } from '../../../i18n/index.ts'
import { useDescribeChange } from './deal-changes.tsx'

// Строка «було → стало» в ленте сделки для поля `labels` (тикет crm-pipedrive-look/43): API
// пишет изменение меток списками id (apps/api/src/deals/labels.ts), лента показывает названия
// из справочника проекта; id, которого в справочнике нет, — «видалена мітка».

type Change = NonNullable<TimelineItem['change']>

const VIP = dealLabel({ id: '00000000-0000-4000-9600-000000000001', name: 'VIP', position: 1 })
const MEETING = dealLabel({
  id: '00000000-0000-4000-9600-000000000002',
  name: 'Призначена зустріч',
  color: 'blue',
  position: 2,
})
const DELETED_ID = '00000000-0000-4000-9600-0000000000ff'

function Row({ change }: { change: Change }) {
  const describe = useDescribeChange({ pipelines: [], reasons: [], ownerName: () => '—' })
  return <p data-testid="change">{describe(change)}</p>
}

function setup(
  change: Change,
  {
    labels = fakeDealLabelsApi({ labels: [VIP, MEETING] }),
    language = 'uk',
  }: { labels?: FakeDealLabelsApi; language?: Language } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rootRoute = createRootRoute({
    component: () => (
      <CurrentProjectProvider projects={[PROJECT_ALPI]} code="alpi" queryClient={queryClient}>
        <Row change={change} />
      </CurrentProjectProvider>
    ),
  })
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <DealLabelsApiProvider api={labels}>
          <RouterProvider router={router} />
        </DealLabelsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return { labels }
}

const row = () => screen.findByTestId('change')
/** Строка истории дошла до текста `text`: названия меток приходят со справочником. */
const expectRow = (text: string) =>
  waitFor(() => expect(screen.getByTestId('change').textContent).toBe(text))

describe('история сделки: изменение меток', () => {
  it('показывает названия меток «було → стало» в порядке записи', async () => {
    setup({ field: 'labels', before: [VIP.id], after: [VIP.id, MEETING.id] })
    await expectRow('Мітки: VIP → VIP, Призначена зустріч')
  })

  it('пустой список — прочерк', async () => {
    setup({ field: 'labels', before: [], after: [MEETING.id] })
    await expectRow('Мітки: — → Призначена зустріч')
  })

  it('метки, которой больше нет в справочнике, — «видалена мітка»', async () => {
    setup({ field: 'labels', before: [VIP.id, DELETED_ID], after: [VIP.id] })
    await expectRow('Мітки: VIP, видалена мітка → VIP')
  })

  it('по-русски — «Метки» и «удалённая метка»', async () => {
    setup({ field: 'labels', before: [DELETED_ID], after: [] }, { language: 'ru' })
    await expectRow('Метки: удалённая метка → —')
  })

  it('пока справочник не пришёл, удалённой метку не называет', async () => {
    const labels = fakeDealLabelsApi({ labels: [VIP] })
    labels.list = () => new Promise(() => {})
    setup({ field: 'labels', before: [], after: [VIP.id] }, { labels })
    const text = (await row()).textContent ?? ''
    expect(text).toMatch(/^Мітки: /)
    expect(text).not.toContain('видалена мітка')
    expect(text).not.toContain(VIP.id)
  })

  it('строка другого поля справочник меток не запрашивает', async () => {
    const { labels } = setup({ field: 'title', before: 'Стара', after: 'Нова' })
    await expectRow('Назва: Стара → Нова')
    expect(labels.calls.filter((call) => call.method === 'list')).toEqual([])
  })
})
