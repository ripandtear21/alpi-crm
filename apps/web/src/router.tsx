import type { ProjectSummary } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  type RouterHistory,
  redirect,
  stringifySearchWith,
  useRouter,
  useRouterState,
} from '@tanstack/react-router'
import { type ReactNode, useEffect, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { type ContactsApi, createContactsApi } from './components/contact-form/contacts-api.ts'
import {
  CurrentProjectProvider,
  pickProject,
  projectHref,
  readStoredProjectId,
  useCurrentProject,
} from './components/project-switcher/current-project.tsx'
import { createProjectsApi, type ProjectsApi } from './components/project-switcher/projects-api.ts'
import { createSearchApi, type SearchApi } from './components/search-bar/search-api.ts'
import { NextTaskPromptProvider } from './components/task-form/next-task-prompt.tsx'
import { createTimelineApi, type TimelineApi } from './components/timeline/timeline-api.ts'
import { FormatProvider } from './format/format-provider.tsx'
import type { PreferencesApi } from './format/preferences-api.ts'
import { AppLayout } from './layout/app-layout.tsx'
import { DelayedNoAccess, NoAccess } from './layout/no-access.tsx'
import { RouteError } from './layout/route-error.tsx'
import { SectionPlaceholder } from './layout/section-placeholder.tsx'
import { SessionNoticeProvider } from './layout/session-notice.tsx'
import type { WebhookAlertsApi } from './layout/webhook-alerts-api.ts'
import { type AuthApi, createAuthApi } from './routes/auth/auth-api.ts'
import { ChangePasswordPage } from './routes/auth/change-password-page.tsx'
import { SignInPage } from './routes/auth/sign-in-page.tsx'
import { TwoFactorPage } from './routes/auth/two-factor-page.tsx'
import { TwoFactorSetupPage } from './routes/auth/two-factor-setup-page.tsx'
import { ContactCardPage } from './routes/contacts/$contactId/contact-card-page.tsx'
import { ContactsListPage } from './routes/contacts/contacts-list-page.tsx'
import { createDealCardApi, type DealCardApi } from './routes/deals/$dealId/deal-card-api.ts'
import { DealCardPage } from './routes/deals/$dealId/deal-card-page.tsx'
import { createDealsApi, type DealsApi } from './routes/deals/deals-api.ts'
import { KanbanPage, type KanbanSearch } from './routes/deals/kanban-page.tsx'
import { DealsListPage, type DealsListSearch } from './routes/deals/list/deals-list-page.tsx'
import type { KanbanMenuSearch, ListMenuSearch } from './routes/deals/list/list-selection.ts'
import { createListsApi, type ListsApi } from './routes/deals/list/lists-api.ts'
import { createDuplicatesApi, type DuplicatesApi } from './routes/duplicates/duplicates-api.ts'
import { DuplicatesPage } from './routes/duplicates/duplicates-page.tsx'
import { OrganizationCardPage } from './routes/organizations/$organizationId/organization-card-page.tsx'
import { OrganizationsListPage } from './routes/organizations/organizations-list-page.tsx'
import { ProfilePage } from './routes/profile/profile-page.tsx'
import { type ApiKeysApi, createApiKeysApi } from './routes/settings/api-keys-api.ts'
import { ApiKeysPage } from './routes/settings/api-keys-page.tsx'
import { type AuditApi, createAuditApi } from './routes/settings/audit-api.ts'
import { AuditPage } from './routes/settings/audit-page.tsx'
import { CurrenciesPage } from './routes/settings/currencies-page.tsx'
import {
  createFieldsSettingsApi,
  type FieldsSettingsApi,
} from './routes/settings/fields/fields-api.ts'
import { FieldsPage } from './routes/settings/fields/fields-page.tsx'
import { HistoryPage } from './routes/settings/history/history-page.tsx'
import {
  createIntakeSourcesApi,
  type IntakeSourcesApi,
} from './routes/settings/intake-sources/intake-sources-api.ts'
import { IntakeSourcesPage } from './routes/settings/intake-sources/intake-sources-page.tsx'
import { LabelsPage } from './routes/settings/labels-page.tsx'
import { LostReasonsPage } from './routes/settings/lost-reasons-page.tsx'
import { createMembersApi, type MembersApi } from './routes/settings/members-api.ts'
import { MembersPage } from './routes/settings/members-page.tsx'
import {
  createPipedriveSyncApi,
  type PipedriveSyncApi,
} from './routes/settings/pipedrive-sync-api.ts'
import { PipedriveSyncPage } from './routes/settings/pipedrive-sync-page.tsx'
import { createPipelinesApi, type PipelinesApi } from './routes/settings/pipelines-api.ts'
import { PipelinesPage } from './routes/settings/pipelines-page.tsx'
import { createProductsApi, type ProductsApi } from './routes/settings/products-api.ts'
import { ProductsPage } from './routes/settings/products-page.tsx'
import { createRolesApi, type RolesApi } from './routes/settings/roles-api.ts'
import { RolesPage } from './routes/settings/roles-page.tsx'
import { SettingsPage } from './routes/settings/settings-page.tsx'
import { createTaskTypesApi, type TaskTypesApi } from './routes/settings/task-types-api.ts'
import { TaskTypesPage } from './routes/settings/task-types-page.tsx'
import { TeamsPage } from './routes/settings/teams-page.tsx'
import { TrashPage } from './routes/settings/trash-page.tsx'
import { ValueListsPage } from './routes/settings/value-lists-page.tsx'
import { createWebhooksApi, type WebhooksApi } from './routes/settings/webhooks/webhooks-api.ts'
import { WebhooksPage } from './routes/settings/webhooks/webhooks-page.tsx'
import {
  createTaskCalendarApi,
  type TaskCalendarApi,
} from './routes/tasks/calendar/calendar-api.ts'
import { TasksCalendarPage } from './routes/tasks/calendar/tasks-calendar-page.tsx'
import { TasksPage } from './routes/tasks/tasks-page.tsx'
import { createTasksScreenApi, type TasksScreenApi } from './routes/tasks/tasks-screen-api.ts'
import type { TasksSearch } from './routes/tasks/tasks-selection.ts'
import { createSessionCache, type SessionCache, watchOtherUser } from './session-cache.ts'
import { Skeleton } from './ui/feedback.tsx'
import { ToastProvider } from './ui/toast.tsx'

export interface RouterContext {
  auth: AuthApi
  projects: ProjectsApi
  roles: RolesApi
  audit: AuditApi
  members: MembersApi
  pipelines: PipelinesApi
  /** Типы задач в настройках (тикет crm-tasks/02). */
  taskTypes: TaskTypesApi
  products: ProductsApi
  deals: DealsApi
  dealCard: DealCardApi
  timeline: TimelineApi
  contacts: ContactsApi
  lists: ListsApi
  search: SearchApi
  /** Конструктор полей в настройках (тикет crm-fields/05). */
  fields: FieldsSettingsApi
  /** Ключи API проекта в настройках (тикет crm-api/01). */
  apiKeys: ApiKeysApi
  /** Вебхуки проекта в настройках (тикет crm-api/07). */
  webhooks: WebhooksApi
  /** Источники регистраций и журнал входящих в настройках (тикет crm-intake/07). */
  intakeSources: IntakeSourcesApi
  /** Состояние синхронизации с Pipedrive в настройках (тикет crm-pipedrive-sync/21). */
  pipedriveSync: PipedriveSyncApi
  /**
   * Предупреждение в шапке об отключённых адресах событий (тикет crm-api/06). Нет — нет и
   * предупреждения: тестам маршрутов оно не нужно, браузеру его передаёт main.tsx.
   */
  webhookAlerts?: WebhookAlertsApi | undefined
  /** Экран «Дублі» (тикет crm-intake/05). */
  duplicates: DuplicatesApi
  /**
   * Счётчик дублей в шапке и пункт меню «Дублі». Нет — нет и их: тестам маршрутов они не нужны,
   * браузеру клиент передаёт main.tsx.
   */
  duplicatesCounter?: DuplicatesApi | undefined
  /**
   * Личные настройки — язык, формат дат и денег (тикет crm-pipedrive-look/04). Нет — формат по
   * умолчанию и язык браузера: тестам маршрутов они не нужны, браузеру клиент передаёт main.tsx.
   */
  preferences?: PreferencesApi | undefined
  /** Экран «Задачі»: список, быстрые фильтры, массовые действия (тикет crm-tasks/09). */
  tasksScreen: TasksScreenApi
  /** Календарь «Задачі»: день, неделя, месяц, перетаскивание (тикет crm-tasks/10). */
  taskCalendar: TaskCalendarApi
  /** Сессия и кэш TanStack Query её пользователя; экраны берут `queryClient` у appRoute. */
  sessionCache: SessionCache
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: Outlet,
})

// Экраны входа — без каркаса интерфейса.
const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sign-in',
  component: SignInPage,
})

const twoFactorRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sign-in/two-factor',
  component: TwoFactorPage,
})

// Первый вход с временным паролем: сначала смена пароля, потом настройка 2FA.
const changePasswordRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/change-password',
  beforeLoad: async ({ context }) => {
    const session = await context.sessionCache.read()
    if (!session) throw redirect({ to: '/sign-in' })
    if (!session.user.mustChangePassword) throw redirect({ to: '/' })
  },
  component: ChangePasswordPage,
})

const twoFactorSetupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/two-factor-setup',
  beforeLoad: async ({ context }) => {
    const session = await context.sessionCache.read()
    if (!session) throw redirect({ to: '/sign-in' })
    if (session.user.mustChangePassword) throw redirect({ to: '/change-password' })
    // Уже включена — на главную; сессию без второго фактора оттуда отправят на вход.
    if (session.user.twoFactorEnabled) throw redirect({ to: '/' })
  },
  component: TwoFactorSetupPage,
})

// Всё остальное — в каркасе и только после входа с 2FA: без сессии — на экран входа,
// с сессией без 2FA — на её настройку (API без 2FA всё равно отвечает 403). Сессия, открытая
// по одному паролю до включения 2FA, — как без входа: API отвечает ей 401.
const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'app',
  beforeLoad: async ({ context }) => {
    const { session, queryClient, cacheKey } = await context.sessionCache.open()
    if (!session) throw redirect({ to: '/sign-in' })
    if (session.user.mustChangePassword) throw redirect({ to: '/change-password' })
    if (!session.user.twoFactorEnabled) throw redirect({ to: '/two-factor-setup' })
    if (!session.session.twoFactorVerified) throw redirect({ to: '/sign-in' })
    // Проекты пользователя — для переключателя в шапке.
    const projects = await queryClient.ensureQueryData({
      queryKey: ['projects', session.user.id],
      queryFn: () => context.projects.list(),
    })
    return { session, projects, queryClient, cacheKey }
  },
  component: AppShell,
})

function AppShell() {
  const {
    session,
    projects,
    queryClient,
    cacheKey,
    search,
    webhookAlerts,
    duplicatesCounter,
    preferences,
    sessionCache,
  } = appRoute.useRouteContext()
  const router = useRouter()
  const userId = session.user.id
  const viewer = useSyncExternalStore(sessionCache.subscribe, sessionCache.viewer)
  // В другой вкладке вошёл другой человек: сначала снять экраны прежнего (flushSync — до запросов),
  // потом перечитать сессию — и экраны с кэшем станут его.
  useEffect(
    () =>
      watchOtherUser(userId, () => {
        flushSync(() => sessionCache.leave())
        void router.invalidate()
      }),
    [userId, router, sessionCache],
  )
  // Код проекта — из адреса (`/p/<код>/…`); шапке он нужен так же, как экрану.
  const code = useRouterState({
    select: (state) =>
      (
        state.matches.find((match) => match.routeId === projectRoute.id)?.params as
          | { code?: string }
          | undefined
      )?.code,
  })
  // Личные настройки (тикет crm-pipedrive-look/04) — с проектом из адреса: его язык получает
  // тот, кто свой не выбирал; моменты времени экранов — в его часовом поясе (тикет 48).
  const project = projects.find((candidate) => candidate.code === code)
  const projectId = project?.id
  // Вошёл другой человек, а его проектов ещё нет: ни экрана, ни шапки, ни окон и меню прежнего
  // (тикет crm-pipedrive-look/77) — их дерево снято вместе с введённым.
  if (viewer !== undefined && viewer !== userId) {
    return (
      <main className="app-layout__main">
        <Skeleton />
      </main>
    )
  }
  // Кэш — вошедшего пользователя (session-cache.ts). Сменился кэш — каркас рисуется заново:
  // в состоянии экранов тоже данные прежнего пользователя.
  return (
    <QueryClientProvider key={cacheKey} client={queryClient}>
      <FormatProvider
        api={preferences}
        userId={userId}
        projectId={projectId}
        timeZone={project?.timezone}
      >
        <ToastProvider>
          <CurrentProjectProvider projects={projects} code={code} queryClient={queryClient}>
            {/* Окно «Запланувати наступну задачу» после «виконано» (тикет crm-tasks/08). */}
            <NextTaskPromptProvider>
              <AppLayout
                search={search}
                webhookAlerts={webhookAlerts}
                duplicates={duplicatesCounter}
              >
                <Outlet />
              </AppLayout>
            </NextTaskPromptProvider>
          </CurrentProjectProvider>
        </ToastProvider>
      </FormatProvider>
    </QueryClientProvider>
  )
}

// Адрес без проекта (старые ссылки, «/» после входа) — тот же экран в проекте, открытом
// в прошлый раз, или в первом доступном. Адрес `/p/…`, которому нет экрана, остаётся:
// показывается «немає доступу».
function toProjectAddress({
  context,
  location,
}: {
  context: { projects: ProjectSummary[] }
  location: { pathname: string; searchStr: string; hash: string }
}) {
  if (location.pathname === '/p' || location.pathname.startsWith('/p/')) return
  const project = pickProject(context.projects, readStoredProjectId())
  if (!project) return
  const path = location.pathname === '/' ? '' : location.pathname
  const hash = location.hash ? `#${location.hash}` : ''
  throw redirect({
    href: projectHref(project.code, `${path}${location.searchStr}${hash}`),
    replace: true,
  })
}

const legacyIndexRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/',
  beforeLoad: toProjectAddress,
  component: NoProjectsPage,
})

const legacyRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '$',
  beforeLoad: toProjectAddress,
  component: NoProjectsPage,
})

/** Полоса «сессия не читается» — вне экранов: до первого из них сессия тоже может не читаться. */
function WithSessionNotice({ children }: { children: ReactNode }) {
  const { sessionCache } = useRouter().options.context
  return <SessionNoticeProvider sessionCache={sessionCache}>{children}</SessionNoticeProvider>
}

/** Сюда приводит адрес без проекта, когда проектов нет, или `/p/…` без экрана. */
function NoProjectsPage() {
  const { t } = useTranslation('layout')
  const { projects } = useCurrentProject()
  if (projects.length > 0) return <NoAccess />
  return (
    <section>
      <h1>{t('project.none')}</h1>
      <p>{t('project.noneHint')}</p>
    </section>
  )
}

// Экраны проекта: `/p/<код проекта>/…`. Код, которого нет среди проектов пользователя (не
// участник или такого проекта нет), — нейтральный экран «немає доступу».
const projectRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/p/$code',
  component: function ProjectScreen() {
    const { current } = useCurrentProject()
    return current ? <Outlet /> : <DelayedNoAccess />
  },
})

// Стартовый экран проекта — канбан (тикет crm-pipedrive-look/07): после входа и по логотипу
// менеджер попадает на него, канбан сам открывает последнюю воронку.
const indexRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/p/$code/deals', params: { code: params.code }, replace: true })
  },
})

/**
 * Адрес без JSON-кавычек (тикет crm-filters/38; spec.md: `?closed=1`): роутер по умолчанию пишет
 * строку, похожую на JSON или число, в кавычках (`closed="1"`, `q="[…]"`). Здесь строки пишутся
 * как есть, объекты и массивы — JSON; значения адреса читаются строками (разбор — у
 * `validateSearch` маршрута). Старые ссылки, где значение в JSON-кавычках, открываются так же.
 */
export const stringifySearch = stringifySearchWith(JSON.stringify)

export function parseSearch(searchStr: string): Record<string, unknown> {
  const search: Record<string, string> = {}
  for (const [key, value] of new URLSearchParams(searchStr)) search[key] = unquoted(value)
  return search
}

/** `"1"` → `1`, `"[…]"` → `[…]`; не JSON-строка — как есть. */
function unquoted(value: string): string {
  if (!value.startsWith('"')) return value
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === 'string' ? parsed : value
  } catch {
    return value
  }
}

/** Строковый параметр адреса: всё остальное отбрасывается. */
function stringParam(search: Record<string, unknown>, name: string): Record<string, string> {
  const value = search[name]
  return typeof value === 'string' ? { [name]: value } : {}
}

/**
 * Параметр с JSON (`filter` — условия, `q` — быстрые условия): из адреса приходит строкой
 * (parseSearch), из ссылки или перехода в коде — объектом или массивом (ссылка канбана «Список»)
 * — вернём вид строки.
 */
function jsonParam(search: Record<string, unknown>, name: 'filter' | 'q'): Record<string, string> {
  const value = search[name]
  if (typeof value === 'string') return { [name]: value }
  return typeof value === 'object' && value !== null ? { [name]: JSON.stringify(value) } : {}
}

/**
 * Выбор меню «Фільтр» в адресе списка и канбана сделок (тикет crm-filters/08; тикет 12 —
 * `pipeline`, `filter`, `owner`): сохранённый фильтр, владелец, команда, воронка, быстрые условия
 * и условия редактора. Значения проверяет экран (list-selection.ts) — здесь только строки.
 */
function menuParams(search: Record<string, unknown>): ListMenuSearch {
  return {
    ...stringParam(search, 'filter_id'),
    ...stringParam(search, 'owner'),
    ...stringParam(search, 'team'),
    ...stringParam(search, 'pipeline'),
    ...jsonParam(search, 'q'),
    ...jsonParam(search, 'filter'),
  }
}

/**
 * «Показати закриті угоди» (`closed`) канбана и списка сделок (тикеты crm-filters/08,
 * crm-pipedrive-look/37 и 48): из адреса — строка `1`, из перехода в коде — и число 1. Другое
 * значение — не выбор: явный undefined перекрывает сырое значение адреса (роутер кладёт в поиск
 * маршрута и параметры, которые validateSearch не вернул), и экран берёт выбор из памяти браузера.
 */
function closedParam(search: Record<string, unknown>): { closed: '1' } | { closed?: undefined } {
  return search.closed === 1 || search.closed === '1' ? { closed: '1' } : { closed: undefined }
}

/** Параметры канбана, которые сам канбан пока не пишет (тикет crm-filters/19 начнёт). */
function keptKanbanParams(search: KanbanSearch): KanbanSearch {
  const { filter_id, team, q, sort, closed, deal } = search
  return {
    ...(deal === undefined ? {} : { deal }),
    ...(filter_id === undefined ? {} : { filter_id }),
    ...(team === undefined ? {} : { team }),
    ...(q === undefined ? {} : { q }),
    ...(sort === undefined ? {} : { sort }),
    ...(closed === undefined ? {} : { closed }),
  }
}

// Разделы левого меню; у кого ещё нет экрана — временная страница-заглушка.
const dealsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'deals',
  // Воронка, фильтр и ответственный канбана — в адресе: ссылка и возврат из карточки сделки
  // открывают тот же вид (тикеты crm-deals/15, crm-filters/12).
  // Тикет crm-filters/08 добавил выбор меню «Фільтр», сортировку и «закрытые» (`closed=1`);
  // их читает канбан тикета 19.
  validateSearch: (search: Record<string, unknown>): KanbanSearch & KanbanMenuSearch => ({
    ...menuParams(search),
    ...stringParam(search, 'sort'),
    ...closedParam(search),
    // Сделка в боковой панели (тикет crm-pipedrive-look/09); id проверяет API карточки.
    ...stringParam(search, 'deal'),
  }),
  component: function DealsRoute() {
    const { deals, dealCard, timeline, session, queryClient } = dealsRoute.useRouteContext()
    const search = dealsRoute.useSearch()
    const navigate = dealsRoute.useNavigate()
    const router = useRouter()
    return (
      <KanbanPage
        api={deals}
        userId={session.user.id}
        queryClient={queryClient}
        search={search}
        // Канбан до тикета crm-filters/19 пишет только воронку, фильтр и ответственного: выбор
        // меню «Фільтр» из списка (тикет crm-filters/08), сортировка и «закрытые» сохраняются.
        onSearchChange={(next) =>
          void navigate({
            search: (prev) => ({ ...keptKanbanParams(prev), ...next }),
            replace: true,
          })
        }
        panel={{ api: dealCard, timeline, user: session.user }}
        // Открытие — новая запись истории («назад» закрывает панель); стрелки и закрытие — нет;
        // панель, открытая нажатием в этой вкладке, закрывается шагом назад.
        onOpenDeal={(dealId, how) => {
          if (how === 'back') {
            router.history.back()
            return
          }
          void navigate({
            search: ({ deal: _, ...prev }) =>
              dealId === undefined ? prev : { ...prev, deal: dealId },
            replace: how === 'replace',
          })
        }}
      />
    )
  },
})

// Списки сделок, контактов и организаций (тикет crm-deals/12).
const dealsListRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'deals/list',
  validateSearch: (search: Record<string, unknown>): DealsListSearch => ({
    ...menuParams(search),
    ...stringParam(search, 'stage'),
    ...stringParam(search, 'sort'),
    // «Закрытые» — тем же разбором, что у канбана (тикет crm-pipedrive-look/48).
    ...closedParam(search),
  }),
  component: function DealsListRoute() {
    const { lists, deals, session, queryClient } = dealsListRoute.useRouteContext()
    const search = dealsListRoute.useSearch()
    const navigate = dealsListRoute.useNavigate()
    return (
      <DealsListPage
        api={lists}
        // Окно «Нова угода» кнопки «+ Угода» (тикет crm-pipedrive-look/12).
        dealsApi={deals}
        userId={session.user.id}
        queryClient={queryClient}
        search={search}
        // Фильтр и сортировка — в адресе с заменой записи истории (тикет crm-filters/12).
        onSearchChange={(next) => void navigate({ search: next, replace: true })}
      />
    )
  },
})

const contactsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'contacts',
  component: function ContactsRoute() {
    const { lists, session, queryClient } = contactsRoute.useRouteContext()
    return <ContactsListPage api={lists} userId={session.user.id} queryClient={queryClient} />
  },
})

const organizationsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'organizations',
  component: function OrganizationsRoute() {
    const { lists, session, queryClient } = organizationsRoute.useRouteContext()
    return <OrganizationsListPage api={lists} userId={session.user.id} queryClient={queryClient} />
  },
})

const tasksRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'tasks',
  // Выбор меню «Фільтр» экрана «Задачі» (тикет crm-filters/18): сохранённый фильтр, владелец
  // («me», «all» или id), команда, быстрые условия и условия редактора; день — из ссылки утреннего
  // напоминания (тикет crm-tasks/18). Значения проверяет экран
  // (tasks-selection.ts) — здесь только строки. Календарь (`tasks/calendar`) их не читает.
  validateSearch: (search: Record<string, unknown>): TasksSearch => ({
    ...stringParam(search, 'filter_id'),
    ...stringParam(search, 'owner'),
    ...stringParam(search, 'team'),
    ...jsonParam(search, 'q'),
    ...jsonParam(search, 'filter'),
    ...stringParam(search, 'day'),
  }),
  component: function TasksRoute() {
    const { tasksScreen, session } = tasksRoute.useRouteContext()
    const search = tasksRoute.useSearch()
    const navigate = tasksRoute.useNavigate()
    const { current } = useCurrentProject()
    return current ? (
      <TasksPage
        key={current.id}
        api={tasksScreen}
        projectId={current.id}
        projectCode={current.code}
        userId={session.user.id}
        search={search}
        // Выбор — в адресе с заменой записи истории, как у списка сделок.
        onSearchChange={(next) => void navigate({ search: next, replace: true })}
      />
    ) : null
  },
})

// Календарь — соседний адрес списка, а не вложенный: экран списка не рисует Outlet.
const tasksCalendarRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'tasks/calendar',
  component: function TasksCalendarRoute() {
    const { taskCalendar, session } = tasksCalendarRoute.useRouteContext()
    const { current } = useCurrentProject()
    return current ? (
      <TasksCalendarPage
        api={taskCalendar}
        projectId={current.id}
        projectCode={current.code}
        userId={session.user.id}
      />
    ) : null
  },
})

const reportsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'reports',
  component: () => <SectionPlaceholder title="nav.reports" />,
})

const settingsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings',
  component: function SettingsRoute() {
    const { fields, apiKeys } = settingsRoute.useRouteContext()
    return <SettingsPage access={fields.access} isAdmin={(id) => apiKeys.isAdmin(id)} />
  },
})

const rolesRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/roles',
  component: function RolesRoute() {
    const { roles } = rolesRoute.useRouteContext()
    return <RolesPage api={roles} />
  },
})

const auditRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/audit',
  component: function AuditRoute() {
    const { audit } = auditRoute.useRouteContext()
    return <AuditPage api={audit} />
  },
})

const membersRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/users',
  component: function MembersRoute() {
    const { members, roles, apiKeys } = membersRoute.useRouteContext()
    return <MembersPage api={members} roles={roles} keys={apiKeys} />
  },
})

const teamsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/teams',
  component: function TeamsRoute() {
    const { members } = teamsRoute.useRouteContext()
    return <TeamsPage api={members} />
  },
})

const pipelinesRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/pipelines',
  component: function PipelinesRoute() {
    const { pipelines } = pipelinesRoute.useRouteContext()
    return <PipelinesPage api={pipelines} />
  },
})

const lostReasonsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/lost-reasons',
  component: function LostReasonsRoute() {
    const { pipelines } = lostReasonsRoute.useRouteContext()
    return <LostReasonsPage api={pipelines} />
  },
})

// Налаштування → Мітки (тикет crm-pipedrive-look/25): клиент меток — из контекста
// (components/deal-labels), права — тем же запросом, что у списка настроек.
const labelsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/labels',
  component: function LabelsRoute() {
    const { fields } = labelsRoute.useRouteContext()
    return <LabelsPage access={fields.access} />
  },
})

// Налаштування → Списки значень (тикет crm-tasks/19): клиент — из контекста (components/value-lists).
const valueListsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/value-lists',
  component: function ValueListsRoute() {
    const { fields } = valueListsRoute.useRouteContext()
    return <ValueListsPage access={fields.access} />
  },
})

// Налаштування → Валюти (тикет crm-build/38): клиент — из контекста (components/currencies).
const currenciesRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/currencies',
  component: function CurrenciesRoute() {
    const { fields } = currenciesRoute.useRouteContext()
    return <CurrenciesPage access={fields.access} />
  },
})

// Налаштування → Типи задач (тикет crm-tasks/02).
const taskTypesRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/task-types',
  component: function TaskTypesRoute() {
    const { taskTypes } = taskTypesRoute.useRouteContext()
    return <TaskTypesPage api={taskTypes} />
  },
})

const productsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/products',
  component: function ProductsRoute() {
    const { products } = productsRoute.useRouteContext()
    return <ProductsPage api={products} />
  },
})

// Налаштування → Ключі API (тикет crm-api/01).
const apiKeysRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/api-keys',
  component: function ApiKeysRoute() {
    const { apiKeys } = apiKeysRoute.useRouteContext()
    return <ApiKeysPage api={apiKeys} />
  },
})

// Дублі (тикет crm-intake/05): группы похожих контактов и сделок.
const duplicatesRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'duplicates',
  component: function DuplicatesRoute() {
    const { duplicates } = duplicatesRoute.useRouteContext()
    return <DuplicatesPage api={duplicates} />
  },
})

// «Особисті налаштування» из меню аватара (тикет crm-pipedrive-look/06): в адресе проекта, как
// у Pipedrive, хотя настройки общие для всех проектов пользователя.
const profileRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'profile',
  component: function ProfileRoute() {
    const { session, members } = profileRoute.useRouteContext()
    return <ProfilePage user={session.user} members={members} />
  },
})

// Налаштування → Вебхуки (тикет crm-api/07).
const webhooksRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/webhooks',
  component: function WebhooksRoute() {
    const { webhooks } = webhooksRoute.useRouteContext()
    return <WebhooksPage api={webhooks} />
  },
})

// Налаштування → Джерела (тикет crm-intake/07).
const intakeSourcesRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/intake-sources',
  component: function IntakeSourcesRoute() {
    const { intakeSources } = intakeSourcesRoute.useRouteContext()
    return <IntakeSourcesPage api={intakeSources} />
  },
})

// Налаштування → Синхронізація з Pipedrive (тикет crm-pipedrive-sync/21): только администратору
// проекта; названия воронок и этапов отчёта — из справочника воронок.
const pipedriveSyncRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/pipedrive-sync',
  component: function PipedriveSyncRoute() {
    const { pipedriveSync, pipelines } = pipedriveSyncRoute.useRouteContext()
    return <PipedriveSyncPage api={pipedriveSync} pipelines={(id) => pipelines.list(id)} />
  },
})

// Налаштування → Поля (тикет crm-fields/05).
const fieldsSettingsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/fields',
  component: function FieldsSettingsRoute() {
    const { fields } = fieldsSettingsRoute.useRouteContext()
    return <FieldsPage api={fields} />
  },
})

// Налаштування → Історія операцій (тикет crm-history/07): клиент — из HistoryApiProvider.
const historyRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/history',
  component: function HistoryRoute() {
    const { session } = historyRoute.useRouteContext()
    return <HistoryPage user={session.user} />
  },
})

const trashRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'settings/trash',
  component: function TrashRoute() {
    const { lists, queryClient } = trashRoute.useRouteContext()
    return <TrashPage api={lists} queryClient={queryClient} />
  },
})

// Карточка сделки (тикет crm-deals/13).
const dealCardRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'deals/$dealId',
  component: function DealCardRoute() {
    const { dealCard, timeline, session } = dealCardRoute.useRouteContext()
    const { dealId } = dealCardRoute.useParams()
    return <DealCardPage api={dealCard} timeline={timeline} dealId={dealId} user={session.user} />
  },
})

// Карточки контакта и организации (тикет crm-deals/14).
const contactCardRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'contacts/$contactId',
  component: function ContactCardRoute() {
    const { contacts, deals, timeline, session } = contactCardRoute.useRouteContext()
    const { contactId } = contactCardRoute.useParams()
    return (
      <ContactCardPage
        api={contacts}
        deals={deals}
        timeline={timeline}
        contactId={contactId}
        user={session.user}
      />
    )
  },
})

const organizationCardRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'organizations/$organizationId',
  component: function OrganizationCardRoute() {
    const { contacts, timeline, session } = organizationCardRoute.useRouteContext()
    const { organizationId } = organizationCardRoute.useParams()
    return (
      <OrganizationCardPage
        api={contacts}
        timeline={timeline}
        organizationId={organizationId}
        user={session.user}
      />
    )
  },
})

const routeTree = rootRoute.addChildren([
  signInRoute,
  twoFactorRoute,
  twoFactorSetupRoute,
  changePasswordRoute,
  appRoute.addChildren([
    legacyIndexRoute,
    legacyRoute,
    projectRoute.addChildren([
      indexRoute,
      dealsRoute,
      dealsListRoute,
      contactsRoute,
      duplicatesRoute,
      organizationsRoute,
      tasksRoute,
      tasksCalendarRoute,
      reportsRoute,
      profileRoute,
      settingsRoute,
      rolesRoute,
      auditRoute,
      membersRoute,
      teamsRoute,
      pipelinesRoute,
      lostReasonsRoute,
      labelsRoute,
      valueListsRoute,
      currenciesRoute,
      taskTypesRoute,
      productsRoute,
      fieldsSettingsRoute,
      apiKeysRoute,
      webhooksRoute,
      intakeSourcesRoute,
      pipedriveSyncRoute,
      historyRoute,
      trashRoute,
      dealCardRoute,
      contactCardRoute,
      organizationCardRoute,
    ]),
  ]),
])

export interface AppRouterOptions {
  /** Только в тестах: история в памяти. В браузере — обычная история. */
  history?: RouterHistory
  /** Только в тестах: подставной клиент входа. В браузере — запросы к API. */
  auth?: AuthApi
  /** Только в тестах: подставной клиент проектов. В браузере — запросы к API. */
  projects?: ProjectsApi
  /** Только в тестах: подставной клиент ролей. В браузере — запросы к API. */
  roles?: RolesApi
  /** Только в тестах: подставной клиент журнала. В браузере — запросы к API. */
  audit?: AuditApi
  /** Только в тестах: подставной клиент участников и команд. В браузере — запросы к API. */
  members?: MembersApi
  /** Только в тестах: подставной клиент воронок и причин проигрыша. В браузере — запросы к API. */
  pipelines?: PipelinesApi
  /** Только в тестах: подставной клиент типов задач. В браузере — запросы к API. */
  taskTypes?: TaskTypesApi
  /** Только в тестах: подставной клиент каталога товаров. В браузере — запросы к API. */
  products?: ProductsApi
  /** Только в тестах: подставной клиент канбана сделок. В браузере — запросы к API. */
  deals?: DealsApi
  /** Только в тестах: подставной клиент карточки сделки. В браузере — запросы к API. */
  dealCard?: DealCardApi
  /** Только в тестах: подставной клиент ленты записи. В браузере — запросы к API. */
  timeline?: TimelineApi
  /** Только в тестах: подставной клиент карточек контакта и организации. В браузере — запросы к API. */
  contacts?: ContactsApi
  /** Только в тестах: подставной клиент списков, массовых действий и корзины. В браузере — запросы к API. */
  lists?: ListsApi
  /** Только в тестах: подставной клиент быстрого поиска. В браузере — запросы к API. */
  search?: SearchApi
  /** Только в тестах: подставной клиент конструктора полей. В браузере — запросы к API. */
  fields?: FieldsSettingsApi
  /** Только в тестах: подставной клиент ключей API. В браузере — запросы к API. */
  apiKeys?: ApiKeysApi
  /** Только в тестах: подставной клиент вебхуков. В браузере — запросы к API. */
  webhooks?: WebhooksApi
  /** Только в тестах: подставной клиент экрана «Джерела». В браузере — запросы к API. */
  intakeSources?: IntakeSourcesApi
  /** Только в тестах: подставной клиент экрана «Синхронізація з Pipedrive». В браузере — запросы к API. */
  pipedriveSync?: PipedriveSyncApi
  /** Только в тестах: подставной клиент экрана «Задачі». В браузере — запросы к API. */
  tasksScreen?: TasksScreenApi
  /** Только в тестах: подставной клиент календаря «Задачі». В браузере — запросы к API. */
  taskCalendar?: TaskCalendarApi
  /** Предупреждение об отключённых адресах событий; в тестах маршрутов — нет. */
  webhookAlerts?: WebhookAlertsApi
  /** Только в тестах: подставной клиент экрана «Дублі». В браузере — запросы к API. */
  duplicates?: DuplicatesApi
  /** Счётчик дублей в шапке и пункт меню; в тестах маршрутов — нет. */
  duplicatesCounter?: DuplicatesApi
  /** Личные настройки; в тестах маршрутов — нет (формат по умолчанию). */
  preferences?: PreferencesApi
  /** Кэш первого вошедшего: в браузере — из main.tsx; в тестах — новый на каждый роутер. */
  queryClient?: QueryClient
}

export function createAppRouter({
  history,
  auth = createAuthApi(),
  projects = createProjectsApi(),
  roles = createRolesApi(),
  audit = createAuditApi(),
  members = createMembersApi(),
  pipelines = createPipelinesApi(),
  taskTypes = createTaskTypesApi(),
  products = createProductsApi(),
  deals = createDealsApi(),
  dealCard = createDealCardApi(),
  timeline = createTimelineApi(),
  contacts = createContactsApi(),
  lists = createListsApi(),
  search = createSearchApi(),
  fields = createFieldsSettingsApi(),
  apiKeys = createApiKeysApi(),
  webhooks = createWebhooksApi(),
  intakeSources = createIntakeSourcesApi(),
  pipedriveSync = createPipedriveSyncApi(),
  webhookAlerts,
  duplicates = createDuplicatesApi(),
  duplicatesCounter,
  preferences,
  tasksScreen = createTasksScreenApi(),
  taskCalendar = createTaskCalendarApi(),
  queryClient = new QueryClient(),
}: AppRouterOptions = {}) {
  const sessionCache = createSessionCache(auth, queryClient)
  const context: RouterContext = {
    auth,
    projects,
    roles,
    audit,
    members,
    pipelines,
    taskTypes,
    products,
    deals,
    dealCard,
    timeline,
    contacts,
    lists,
    search,
    fields,
    apiKeys,
    webhooks,
    intakeSources,
    pipedriveSync,
    webhookAlerts,
    duplicates,
    duplicatesCounter,
    preferences,
    tasksScreen,
    taskCalendar,
    sessionCache,
  }
  const options = {
    routeTree,
    context,
    parseSearch,
    stringifySearch,
    defaultErrorComponent: RouteError,
    InnerWrap: WithSessionNotice,
  }
  return createRouter(history ? { ...options, history } : options)
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>
  }
}
