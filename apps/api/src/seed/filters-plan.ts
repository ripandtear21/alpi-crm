import { PROJECT_PRESETS } from '@alpi/db'
import type {
  BuiltinFilterKey,
  FilterOperator,
  FilterValue,
  SavedFilterVisibility,
} from '@alpi/shared'
import type { ProjectPlan } from './plan.ts'

// Сохранённые фильтры эпика crm-filters для pnpm seed (тикет crm-filters/10) — чистая функция от
// плана проекта и «сейчас», без генератора: те же люди и сделки — те же фильтры. Пишет
// filters-store.ts прямой вставкой служебной ролью, как задачи (tasks-store.ts).
//
// - Фильтры сделок всех трёх видимостей: проекта (автор — администратор seed), команды (автор —
//   тимлид команды) и личные у части менеджеров; личный фильтр тестового ключа API seed; фильтры
//   задач с видимостью «проект». Стартовые четыре фильтра создаёт сам проект (тикеты 06, 29) —
//   seed на них только ссылается: «Обране» и закреплённые.
// - Условия — языком фильтров (packages/shared/src/filters). id этапов, причин проигрыша, команд,
//   типов задач и вариантов полей появляются только в базе, поэтому в плане это ссылки SeedRef
//   (по названию или ключу плана); filters-store.ts переводит их в id и проверяет parseFilter.
//   Пользовательское поле — по коду (`custom.sql`): parseFilter сам приводит код к id.
// - «Обране» (фильтр, человек, команда) и закреплённые — у части пользователей.
// - Срок неактивности «Неактивна (днів)» — у этапов, на которых по плану есть открытые сделки
//   без движения дольше срока: «Застояні» и отметка на канбане сразу не пусты.
// - Две новые сделки первого этапа «сегодня» (freshLeads): «Новий лід сьогодні» не пуст.
//
// Названия и значения — выдуманные. Ключи (`filter-…`, `favorite-…`, `pin-…`, `rotting:…`)
// стабильны: по ним повторный запуск находит созданное (external_link, как у сделок).

const DAY = 86_400_000

/** Ссылка на запись, чей id известен только в базе. */
export type SeedRef =
  | { ref: 'stage'; pipeline: string; name: string }
  | { ref: 'lostReason'; name: string }
  | { ref: 'team'; key: string }
  | { ref: 'taskType'; name: string }
  /** Вариант пользовательского поля `field` (код) по украинскому названию. */
  | { ref: 'option'; field: string; name: string }

export type PlannedValue =
  | FilterValue
  | SeedRef
  | readonly SeedRef[]
  | { stage: SeedRef; at?: FilterValue }

export interface PlannedCondition {
  field: string
  op: FilterOperator
  value?: PlannedValue
}

export type PlannedFilterGroup = { and: PlannedFilterNode[] } | { or: PlannedFilterNode[] }
export type PlannedFilterNode = PlannedCondition | PlannedFilterGroup

export interface PlannedFilter {
  key: string
  entity: 'deals' | 'tasks'
  name: string
  visibility: SavedFilterVisibility
  /** Автор — пользователь плана (ключ) или тестовый ключ API seed. */
  owner: { userKey: string } | { apiKey: true }
  /** Команда фильтра с видимостью team (ключ плана). */
  teamKey: string | null
  conditions: PlannedFilterGroup
}

/** Фильтр плана (ключ) или стартовый фильтр проекта (builtin_key). */
export type PlannedFilterRef = { filterKey: string } | { builtin: BuiltinFilterKey }

export interface PlannedFavorite {
  key: string
  userKey: string
  target: PlannedFilterRef | { userKey: string } | { teamKey: string }
  sort: number
}

export interface PlannedPin {
  key: string
  userKey: string
  filter: PlannedFilterRef
  sort: number
}

export interface PlannedRotting {
  key: string
  pipelineCode: string
  stageName: string
  days: number
}

export interface FiltersPlan {
  filters: PlannedFilter[]
  favorites: PlannedFavorite[]
  pins: PlannedPin[]
  rotting: PlannedRotting[]
}

export function emptyFilters(): FiltersPlan {
  return { filters: [], favorites: [], pins: [], rotting: [] }
}

export interface FiltersProfile {
  adminKey: string
  now: Date
}

/** Этапов со сроком неактивности в проекте — не больше. */
const ROTTING_STAGES = 3
/** Сделок «Новий лід», созданных сегодня (freshLeads). */
const FRESH_LEADS = 2

const stage = (pipeline: string, name: string): SeedRef => ({ ref: 'stage', pipeline, name })
const reason = (name: string): SeedRef => ({ ref: 'lostReason', name })
const team = (key: string): SeedRef => ({ ref: 'team', key })
const taskType = (name: string): SeedRef => ({ ref: 'taskType', name })
const sqlOption = (name: string): SeedRef => ({ ref: 'option', field: 'sql', name })

/** Типы задач-звонков стартового набора (task-types/starter.ts). */
const CALL_TYPES = [
  "Зв'язатися",
  'Дізнатись рішення',
  'Передзвонити',
  'Звонок 📞',
  'Исходящий звонок',
  'Повторно на вебі',
].map(taskType)

/** Причины группы «Якість ліда» пресета ALPI (packages/db/src/presets/project-preset.ts). */
const LEAD_QUALITY_REASONS = [
  'Контактні дані не вірні',
  'Не актуально',
  'Не дозвон',
  'Пенсіонер',
  'Держпрацівник',
  'Немає 18 років',
  'Агресивна поведінка',
  'Безробітні',
  'Декрет',
  'Військові',
  'Безкоштовне навчання',
  'Немає потреби',
].map(reason)

const today = { relative: 'today' } as const
const daysAgo = (n: number) => ({ relative: 'days_ago', n }) as const

function alpiFilters(adminKey: string): PlannedFilter[] {
  const admin = { userKey: adminKey }
  const project = (
    key: string,
    name: string,
    conditions: PlannedFilterGroup,
    entity: PlannedFilter['entity'] = 'deals',
  ): PlannedFilter => ({
    key,
    entity,
    name,
    visibility: 'project',
    owner: admin,
    teamKey: null,
    conditions,
  })
  const personal = (
    key: string,
    userKey: string,
    name: string,
    conditions: PlannedFilterGroup,
  ): PlannedFilter => ({
    key,
    entity: 'deals',
    name,
    visibility: 'personal',
    owner: { userKey },
    teamKey: null,
    conditions,
  })
  const me = { field: 'owner', op: 'eq', value: 'me' } as const
  return [
    // ---- Видимость «проект» ----
    // Первые этапы всех трёх воронок ALPI: свежие лиды seed — в «Автовебінари» (freshLeads).
    project('filter-new-lead-today', 'Новий лід сьогодні', {
      and: [
        {
          field: 'stage',
          op: 'in',
          value: [
            stage('alpi', 'Новий лід'),
            stage('platform', 'Новий лід (Д)'),
            stage('autowebinars', 'Новий лід'),
          ],
        },
        { field: 'createdAt', op: 'eq', value: today },
      ],
    }),
    project('filter-created-3-months', 'Створено 3 місяці тому або раніше', {
      and: [{ field: 'createdAt', op: 'lte', value: { relative: 'months_ago', n: 3 } }],
    }),
    project('filter-utm-facebook-7d', 'UTM Source = facebook за 7 днів', {
      and: [
        { field: 'registration.utmSource', op: 'eq', value: 'facebook' },
        { field: 'registration.registeredAt', op: 'gte', value: daysAgo(7) },
      ],
    }),
    project('filter-no-tasks-team-1', 'Без задач у Команді 1', {
      and: [
        { field: 'nextTaskDate', op: 'empty' },
        { field: 'owner', op: 'in_team', value: team('team-1') },
      ],
    }),
    project('filter-last-task-14d', 'Остання задача понад 14 днів тому', {
      and: [{ field: 'lastTaskDate', op: 'lt', value: daysAgo(14) }],
    }),
    project('filter-contact-ru', 'Контакт: мова = ru', {
      and: [{ field: 'contact.language', op: 'eq', value: 'ru' }],
    }),
    project('filter-lost-lead-quality-30d', 'Програні за 30 днів через якість ліда', {
      and: [
        { field: 'status', op: 'eq', value: 'lost' },
        { field: 'lostAt', op: 'gte', value: daysAgo(30) },
        { field: 'lostReason', op: 'in', value: LEAD_QUALITY_REASONS },
      ],
    }),
    project('filter-webinar-or-sql3', 'Був на вебінарі або SQL3 і вище', {
      or: [
        { field: 'stage', op: 'was', value: [stage('alpi', 'Був на вебінарі')] },
        {
          field: 'custom.sql',
          op: 'in',
          value: ['SQL3', 'SQL4', 'SQL5', 'SQL6', 'SQL7'].map(sqlOption),
        },
      ],
    }),
    // ---- Видимость «команда» ----
    {
      key: 'filter-team-1-this-week',
      entity: 'deals',
      name: 'Команда 1: створено цього тижня',
      visibility: 'team',
      owner: { userKey: 'manager-01' },
      teamKey: 'team-1',
      conditions: {
        and: [
          { field: 'owner', op: 'in_team', value: team('team-1') },
          { field: 'createdAt', op: 'eq', value: { relative: 'this_week' } },
        ],
      },
    },
    {
      key: 'filter-team-2-decision',
      entity: 'deals',
      name: 'Команда 2: приймають рішення',
      visibility: 'team',
      owner: { userKey: 'manager-06' },
      teamKey: 'team-2',
      conditions: {
        and: [
          { field: 'stage', op: 'eq', value: stage('alpi', '!Приймає рішення') },
          { field: 'owner', op: 'in_team', value: team('team-2') },
        ],
      },
    },
    // ---- Личные ----
    personal('filter-m02-overdue', 'manager-02', 'Мої відкриті прострочені', {
      and: [me, { field: 'nextTask', op: 'eq', value: 'overdue' }],
    }),
    personal('filter-m02-sql3', 'manager-02', 'SQL3 і вище', {
      and: [
        {
          field: 'custom.sql',
          op: 'in',
          value: ['SQL3', 'SQL4', 'SQL5', 'SQL6', 'SQL7'].map(sqlOption),
        },
      ],
    }),
    personal('filter-m02-won-year', 'manager-02', 'Мої виграні цього року', {
      and: [
        me,
        { field: 'status', op: 'eq', value: 'won' },
        { field: 'wonAt', op: 'eq', value: { relative: 'this_year' } },
      ],
    }),
    personal('filter-m03-no-tasks', 'manager-03', 'Мої без задач', {
      and: [me, { field: 'nextTaskDate', op: 'empty' }],
    }),
    personal('filter-m03-booking', 'manager-03', 'Мої зі сплаченим бронюванням', {
      and: [me, { field: 'stage', op: 'eq', value: stage('alpi', 'Сплатив бронювання') }],
    }),
    personal('filter-m07-new-3d', 'manager-07', 'Мої нові ліди за 3 дні', {
      and: [
        me,
        { field: 'stage', op: 'eq', value: stage('alpi', 'Новий лід') },
        { field: 'createdAt', op: 'gte', value: daysAgo(3) },
      ],
    }),
    personal('filter-m07-amount', 'manager-07', 'Мої з сумою від 1000', {
      and: [me, { field: 'amount', op: 'gte', value: 1000 }],
    }),
    // ---- Ключ API ----
    {
      key: 'filter-api-key-new-7d',
      entity: 'deals',
      name: 'Ключ API: нові ліди за 7 днів',
      visibility: 'personal',
      owner: { apiKey: true },
      teamKey: null,
      conditions: {
        and: [
          { field: 'stage', op: 'eq', value: stage('alpi', 'Новий лід') },
          { field: 'createdAt', op: 'gte', value: daysAgo(7) },
        ],
      },
    },
    // ---- Фильтры задач ----
    project(
      'filter-tasks-call-today',
      'Передзвонити сьогодні',
      {
        and: [
          { field: 'type', op: 'in', value: CALL_TYPES },
          { field: 'startDate', op: 'eq', value: today },
          { field: 'done', op: 'eq', value: false },
        ],
      },
      'tasks',
    ),
    project(
      'filter-tasks-handed-over',
      'Задачі угод на етапі «Передано в роботу»',
      {
        and: [
          { field: 'deal.stage', op: 'eq', value: stage('alpi', 'Передано в роботу') },
          { field: 'done', op: 'eq', value: false },
        ],
      },
      'tasks',
    ),
    project(
      'filter-tasks-team-1-overdue',
      'Прострочені задачі Команди 1',
      {
        and: [
          { field: 'owner', op: 'in_team', value: team('team-1') },
          { field: 'done', op: 'eq', value: false },
          { field: 'startDate', op: 'lt', value: today },
        ],
      },
      'tasks',
    ),
  ]
}

function franchFilters(adminKey: string): PlannedFilter[] {
  const admin = { userKey: adminKey }
  const project = (
    key: string,
    name: string,
    conditions: PlannedFilterGroup,
    entity: PlannedFilter['entity'] = 'deals',
  ): PlannedFilter => ({
    key,
    entity,
    name,
    visibility: 'project',
    owner: admin,
    teamKey: null,
    conditions,
  })
  const me = { field: 'owner', op: 'eq', value: 'me' } as const
  return [
    project('filter-new-lead-today', 'Новый лид сегодня', {
      and: [
        { field: 'stage', op: 'eq', value: stage('franch', 'Новый лид') },
        { field: 'createdAt', op: 'eq', value: today },
      ],
    }),
    project('filter-created-3-months', 'Создано 3 месяца назад или раньше', {
      and: [{ field: 'createdAt', op: 'lte', value: { relative: 'months_ago', n: 3 } }],
    }),
    project('filter-contact-ru', 'Контакт: язык = ru', {
      and: [{ field: 'contact.language', op: 'eq', value: 'ru' }],
    }),
    project('filter-org-website', 'Организация с сайтом', {
      and: [{ field: 'organization.website', op: 'not_empty' }],
    }),
    project('filter-first-contact-or-amount', 'Был на «Первый контакт» или сумма от 1000 €', {
      or: [
        { field: 'stage', op: 'was', value: [stage('franch', 'Первый контакт')] },
        { field: 'amount', op: 'gte', value: 1000 },
      ],
    }),
    project('filter-lost-reasons', 'Проигранные: нецелевой или другое', {
      and: [
        { field: 'status', op: 'eq', value: 'lost' },
        { field: 'lostReason', op: 'in', value: [reason('Нецелевой'), reason('Другое')] },
      ],
    }),
    {
      key: 'filter-m02-mine',
      entity: 'deals',
      name: 'Мои открытые',
      visibility: 'personal',
      owner: { userKey: 'manager-02' },
      teamKey: null,
      conditions: { and: [me] },
    },
    {
      key: 'filter-m07-no-tasks',
      entity: 'deals',
      name: 'Мои без задач',
      visibility: 'personal',
      owner: { userKey: 'manager-07' },
      teamKey: null,
      conditions: { and: [me, { field: 'nextTaskDate', op: 'empty' }] },
    },
    {
      key: 'filter-api-key-meetings',
      entity: 'deals',
      name: 'Ключ API: назначенные встречи',
      visibility: 'personal',
      owner: { apiKey: true },
      teamKey: null,
      conditions: {
        and: [{ field: 'stage', op: 'eq', value: stage('franch', 'Назначена встреча') }],
      },
    },
    project(
      'filter-tasks-today',
      'На сегодня и просроченные',
      {
        and: [
          { field: 'done', op: 'eq', value: false },
          {
            or: [
              { field: 'startDate', op: 'eq', value: today },
              { field: 'startDate', op: 'lt', value: today },
            ],
          },
        ],
      },
      'tasks',
    ),
    project(
      'filter-tasks-overdue',
      'Просроченные задачи',
      {
        and: [
          { field: 'done', op: 'eq', value: false },
          { field: 'startDate', op: 'lt', value: today },
        ],
      },
      'tasks',
    ),
  ]
}

/** Этапы-кандидаты на срок неактивности по порядку: воронка, этап, дней. */
const ROTTING_CANDIDATES: Record<string, readonly [string, string, number][]> = {
  alpi: [
    ['alpi', 'Передано в роботу', 14],
    ['alpi', '!Приймає рішення', 7],
    ['alpi', 'Виставили рахунок', 5],
    ['alpi', 'Був на вебінарі', 10],
    ['alpi', 'Не вийшов на звязок', 21],
    ['alpi', 'Новий лід', 30],
  ],
  franch: [
    ['franch', 'Первый контакт', 14],
    ['franch', 'Назначена встреча', 7],
    ['franch', 'Прошёл квалификацию', 10],
    ['franch', 'Новый лид', 30],
  ],
}

/**
 * Этапы со сроком неактивности: первые кандидаты, на которых по плану есть открытая неархивная
 * сделка, не двигавшаяся дольше срока.
 */
function rottingOf(plan: ProjectPlan, now: Date): PlannedRotting[] {
  const pipelines = PROJECT_PRESETS[plan.preset].pipelines
  const result: PlannedRotting[] = []
  for (const [pipelineCode, stageName, days] of ROTTING_CANDIDATES[plan.code] ?? []) {
    if (result.length >= ROTTING_STAGES) break
    const stageIndex = pipelines.find((p) => p.code === pipelineCode)?.stages.indexOf(stageName)
    if (stageIndex === undefined || stageIndex < 0) continue
    const stale = plan.deals.some(
      (d) =>
        d.pipelineCode === pipelineCode &&
        d.stageIndex === stageIndex &&
        d.status === 'open' &&
        !d.archived &&
        d.stageChangedAt.getTime() < now.getTime() - days * DAY,
    )
    if (stale) {
      result.push({
        key: `rotting:${days}:${pipelineCode}:${stageName}`,
        pipelineCode,
        stageName,
        days,
      })
    }
  }
  return result
}

/**
 * Свежие лиды «сегодня»: FRESH_LEADS новых открытых сделок на первом этапе воронки
 * `pipelineCode`, созданных за несколько секунд до «сейчас», без ответственного (общая очередь).
 * Сделки плана созданы не позже вчерашнего дня, а время приёма заявок сдвинуто в прошлое
 * (intake-store.ts), и без них «Новий лід сьогодні» был бы пуст. Человек — контакт плана без
 * сделки в этой воронке (правило базы: одна открытая сделка у человека в воронке). Ключ —
 * `fresh-deal-N`, не `deal-…`: объёмы сделок плана в тестах seed не меняются.
 *
 * В ALPI — воронка «Автовебінари», не основная: приёмка e2e/acceptance.spec.ts (шаг 7)
 * архивирует все «Новий лід» воронки ALPI, созданные до сегодня, и ждёт пустую колонку.
 */
function freshLeads(plan: ProjectPlan, pipelineCode: string, title: string, now: Date): void {
  const busy = new Set(
    plan.deals.filter((d) => d.pipelineCode === pipelineCode).map((d) => d.contactKey),
  )
  const people = plan.contacts
    .filter((c) => c.key.startsWith('contact-') && !busy.has(c.key))
    .slice(0, FRESH_LEADS)
  people.forEach((contact, i) => {
    const at = new Date(now.getTime() - (i + 1) * 10_000)
    plan.deals.push({
      key: `fresh-deal-${i + 1}`,
      title: `${contact.firstName} ${contact.lastName} — ${title}`,
      pipelineCode,
      stageIndex: 0,
      status: 'open',
      lostReasonIndex: null,
      amount: 0,
      currency: 'EUR',
      ownerKey: null,
      contactKey: contact.key,
      organizationKey: contact.organizationKey,
      createdAt: at,
      stageChangedAt: at,
      closedAt: null,
      archived: false,
      lines: [],
      participants: [],
      custom: {},
    })
  })
}

/** Добавляет в план проекта фильтры, «Обране», закреплённые и сроки неактивности этапов. */
export function addFilters(plan: ProjectPlan, profile: FiltersProfile): void {
  const { adminKey, now } = profile
  if (plan.code === 'alpi') {
    freshLeads(plan, 'autowebinars', 'автовебінар', now)
    plan.filters = {
      filters: alpiFilters(adminKey),
      favorites: [
        {
          key: 'favorite-m02-utm',
          userKey: 'manager-02',
          target: { filterKey: 'filter-utm-facebook-7d' },
          sort: 0,
        },
        {
          key: 'favorite-m02-m03',
          userKey: 'manager-02',
          target: { userKey: 'manager-03' },
          sort: 1,
        },
        {
          key: 'favorite-m02-team-1',
          userKey: 'manager-02',
          target: { teamKey: 'team-1' },
          sort: 2,
        },
        {
          key: 'favorite-m01-team-1',
          userKey: 'manager-01',
          target: { teamKey: 'team-1' },
          sort: 0,
        },
        {
          key: 'favorite-m01-m04',
          userKey: 'manager-01',
          target: { userKey: 'manager-04' },
          sort: 1,
        },
        {
          key: 'favorite-m01-no-tasks',
          userKey: 'manager-01',
          target: { filterKey: 'filter-no-tasks-team-1' },
          sort: 2,
        },
        {
          key: 'favorite-admin-lost',
          userKey: adminKey,
          target: { filterKey: 'filter-lost-lead-quality-30d' },
          sort: 0,
        },
        { key: 'favorite-admin-team-2', userKey: adminKey, target: { teamKey: 'team-2' }, sort: 1 },
      ],
      pins: [
        {
          key: 'pin-m02-overdue',
          userKey: 'manager-02',
          filter: { filterKey: 'filter-m02-overdue' },
          sort: 0,
        },
        {
          key: 'pin-m02-new-lead',
          userKey: 'manager-02',
          filter: { filterKey: 'filter-new-lead-today' },
          sort: 1,
        },
        { key: 'pin-m02-stale', userKey: 'manager-02', filter: { builtin: 'stale' }, sort: 2 },
        {
          key: 'pin-m01-team-week',
          userKey: 'manager-01',
          filter: { filterKey: 'filter-team-1-this-week' },
          sort: 0,
        },
        {
          key: 'pin-m01-no-tasks',
          userKey: 'manager-01',
          filter: { builtin: 'open_without_tasks' },
          sort: 1,
        },
        { key: 'pin-admin-stale', userKey: adminKey, filter: { builtin: 'stale' }, sort: 0 },
        {
          key: 'pin-admin-contact-ru',
          userKey: adminKey,
          filter: { filterKey: 'filter-contact-ru' },
          sort: 1,
        },
        {
          key: 'pin-admin-call-today',
          userKey: adminKey,
          filter: { filterKey: 'filter-tasks-call-today' },
          sort: 0,
        },
      ],
      rotting: rottingOf(plan, now),
    }
    return
  }
  if (plan.code === 'franch') {
    freshLeads(plan, 'franch', 'франшиза', now)
    plan.filters = {
      filters: franchFilters(adminKey),
      favorites: [
        {
          key: 'favorite-m02-contact-ru',
          userKey: 'manager-02',
          target: { filterKey: 'filter-contact-ru' },
          sort: 0,
        },
        {
          key: 'favorite-m02-m03',
          userKey: 'manager-02',
          target: { userKey: 'manager-03' },
          sort: 1,
        },
        {
          key: 'favorite-admin-lost',
          userKey: adminKey,
          target: { filterKey: 'filter-lost-reasons' },
          sort: 0,
        },
      ],
      pins: [
        {
          key: 'pin-m02-mine',
          userKey: 'manager-02',
          filter: { filterKey: 'filter-m02-mine' },
          sort: 0,
        },
        { key: 'pin-m02-stale', userKey: 'manager-02', filter: { builtin: 'stale' }, sort: 1 },
        {
          key: 'pin-m07-no-tasks',
          userKey: 'manager-07',
          filter: { filterKey: 'filter-m07-no-tasks' },
          sort: 0,
        },
        {
          key: 'pin-m07-new-lead',
          userKey: 'manager-07',
          filter: { filterKey: 'filter-new-lead-today' },
          sort: 1,
        },
      ],
      rotting: rottingOf(plan, now),
    }
    return
  }
  plan.filters = emptyFilters()
}
