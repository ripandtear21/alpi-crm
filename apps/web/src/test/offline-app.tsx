import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, render, screen } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { fakeContactsApi } from '../components/contact-form/fake-contacts-api.ts'
import { DealLabelsApiProvider } from '../components/deal-labels/deal-labels-api.tsx'
import { dealLabel, fakeDealLabelsApi } from '../components/deal-labels/fake-deal-labels-api.ts'
import { ContactsApiProvider } from '../components/organization-form/contacts-api-context.tsx'
import { fakeProjectsApi } from '../components/project-switcher/fake-projects-api.ts'
import { fakeTasksApi } from '../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../components/task-form/tasks-api-context.tsx'
import { createI18n, type Language } from '../i18n/index.ts'
import { createAppRouter } from '../router.tsx'
import { fakeAuthApi } from '../routes/auth/fake-auth-api.ts'
import { fakeDeal, fakeDealsApi } from '../routes/deals/fake-deals-api.ts'
import { fakeContactRow, fakeDealRow, fakeListsApi } from '../routes/deals/list/fake-lists-api.ts'
import { fakeApiKeysApi } from '../routes/settings/fake-api-keys-api.ts'
import { fakePipelinesApi } from '../routes/settings/fake-pipelines-api.ts'
import { fakeProductsApi } from '../routes/settings/fake-products-api.ts'
import { fakeTaskTypesApi } from '../routes/settings/fake-task-types-api.ts'
import { fakeFieldsApi } from '../routes/settings/fields/fake-fields-api.ts'
import { fakeIntakeSourcesApi } from '../routes/settings/intake-sources/fake-intake-sources-api.ts'
import { fakeWebhooksApi } from '../routes/settings/webhooks/fake-webhooks-api.ts'
import { overNetwork, settled } from './network.ts'

// Настоящее дерево маршрутов на подставных API, запросы которых идут через сеть теста
// (test/network.ts): для тестов об обрыве связи (тикет crm-pipedrive-look/83).

export function setup() {
  const lists = fakeListsApi({
    deals: [fakeDealRow({ title: 'Альфа', amount: 1000, currency: 'EUR' })],
    contacts: [fakeContactRow({ firstName: 'Ірина', lastName: 'Вигадана' })],
  })
  lists.savedColumns.deals = ['title', 'stage', 'amount']
  return {
    lists,
    deals: fakeDealsApi([fakeDeal({ title: 'Альфа' })]),
    contacts: fakeContactsApi({ contacts: [] }),
    pipelines: fakePipelinesApi(),
    labels: fakeDealLabelsApi({ labels: [dealLabel({ name: 'Гаряча' })] }),
  }
}

export type Apis = ReturnType<typeof setup>

export async function renderAt(path: string, apis: Apis, language: Language = 'uk') {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    lists: overNetwork(apis.lists),
    deals: overNetwork(apis.deals),
    pipelines: overNetwork(apis.pipelines),
    products: overNetwork(fakeProductsApi()),
    taskTypes: overNetwork(fakeTaskTypesApi()),
    apiKeys: overNetwork(fakeApiKeysApi()),
    webhooks: overNetwork(fakeWebhooksApi()),
    intakeSources: overNetwork(fakeIntakeSourcesApi()),
    fields: fakeFieldsApi(),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <ContactsApiProvider api={overNetwork(apis.contacts)}>
          <TasksApiProvider api={fakeTasksApi()}>
            <DealLabelsApiProvider api={overNetwork(apis.labels)}>
              <RouterProvider router={router} />
            </DealLabelsApiProvider>
          </TasksApiProvider>
        </ContactsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
}

/** Человек вернулся во вкладку: TanStack Query перечитывает запросы экрана; ждёт их ответов. */
export async function focusTab(): Promise<void> {
  act(() => {
    window.dispatchEvent(new Event('visibilitychange'))
  })
  await settled()
}
