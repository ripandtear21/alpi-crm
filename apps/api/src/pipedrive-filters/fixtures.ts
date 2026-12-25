// Выдуманная выгрузка Pipedrive для тестов переноса (тикет crm-filters/09): форма ответа
// `GET /v1/filters/:id` и справочников, все имена, email, названия и id — вымышленные. Сеть в
// тестах не используется. Здесь же — справочники проектов ALPI и «Франч» для чистых тестов
// сопоставления (map.test.ts); тесты с базой берут проекты из пресетов (import.test.ts).

import type { PipedriveFiltersExport } from './export.ts'
import type { TargetCatalog } from './target.ts'

/** Пользователи Pipedrive: email и имя — для проверки, что в отчёт они не попадают. */
export const PD_USERS = [
  { id: 1, name: 'Олена Вигадана', email: 'olena@example.test', active_flag: true },
  { id: 2, name: 'Петро Вигаданий', email: 'petro@example.test', active_flag: true },
  { id: 3, name: 'Ірина Вигадана', email: 'iryna@example.test', active_flag: true },
  // Деактивирован в Pipedrive, в CRM не заведён.
  { id: 4, name: 'Колишній Працівник', email: 'gone@example.test', active_flag: false },
] as const

/** Хэш-ключ пользовательского поля Pipedrive (40 hex). */
const hash = (c: string) => c.repeat(40)

type Value = unknown
const cond = (object: string, fieldId: number, operator: string, value: Value, extra?: string) => ({
  object,
  field_id: String(fieldId),
  operator,
  value,
  extra_value: extra ?? null,
})
/** Условия фильтра в форме Pipedrive: «И» верхнего уровня, внутри группы «И» и «ИЛИ». */
const conditions = (and: unknown[], or: unknown[] = []) => ({
  glue: 'and',
  conditions: [
    { glue: 'and', conditions: and },
    { glue: 'or', conditions: or },
  ],
})

const filter = (
  id: number,
  name: string,
  userId: number,
  visibleTo: '1' | '3',
  and: unknown[],
  or: unknown[] = [],
  type = 'deals',
) => ({
  id,
  name,
  type,
  user_id: userId,
  visible_to: visibleTo,
  active_flag: true,
  conditions: conditions(and, or),
})

/** Условие и фильтр выгрузки в форме Pipedrive — для тестов со своим набором фильтров. */
export const pdCondition = cond
export const pdFilter = filter

/** id фильтров выгрузки по смыслу. */
export const F = {
  /** Все поля справки владельца, «И» и «ИЛИ»; общий, владелец Олена (ALPI). */
  allFields: 100,
  /** «Застояні»: час оновлення раніше часу неактивності; общий, владелец Ірина. */
  rotting: 101,
  /** «Етап — був», поле контакта, дата выполнения задачи, «увійшов на етап»; личный Олены. */
  related: 102,
  /** Этап воронки «Франч»; личный Ірины (она в обоих проектах). */
  franchStage: 110,
  /** Воронка ALPI; общий. */
  alpiPipeline: 111,
  /** Воронки обоих проектов; общий. */
  bothPipelines: 112,
  /** Без условий по воронке; общий. */
  generalNoPipeline: 113,
  /** Без условий по воронке; личный Петра (только «Франч»). */
  petroPersonal: 114,
  /** Личный пользователя, которого нет в CRM. */
  gonePersonal: 120,
  /** Несопоставимые условия: поле, вариант, оператор, «нет в CRM». */
  unmapped: 130,
  /** Этап «Франча» и пользовательское поле SQL (у «Франча» полей нет). */
  franchCustom: 131,
  /** Фильтр задач. */
  activity: 140,
} as const

export function pipedriveExport(): PipedriveFiltersExport {
  return {
    format: 'alpi-crm/pipedrive-filters-export',
    version: 1,
    exportedAt: '2026-12-03T12:00:00.000Z',
    source: 'https://api.pipedrive.com/v1',
    selection: { usedWithinDays: 30 },
    summary: {
      deals: {
        total: 40,
        selected: 11,
        lastUsed: { within7: 8, days8to30: 3, days31to90: 9, older: 15, never: 5, unreadable: 0 },
      },
      people: {
        total: 2,
        selected: 0,
        lastUsed: { within7: 0, days8to30: 0, days31to90: 0, older: 2, never: 0, unreadable: 0 },
      },
      org: {
        total: 0,
        selected: 0,
        lastUsed: { within7: 0, days8to30: 0, days31to90: 0, older: 0, never: 0, unreadable: 0 },
      },
      activity: {
        total: 3,
        selected: 1,
        lastUsed: { within7: 1, days8to30: 0, days31to90: 0, older: 2, never: 0, unreadable: 0 },
      },
    },
    filters: [
      filter(
        F.allFields,
        'Усі поля довідки',
        1,
        '3',
        [
          cond('deal', 1, '=', 1), // Власник
          cond('deal', 2, '=', 12), // Етап: «Був на вебінарі»
          cond('deal', 20, '>=', null, 'last_week'), // Дата реєстрації
          cond('deal', 5, '<', null, '3_months_ago'), // Створено
          cond('deal', 21, '=', '4'), // Первинний дотик
          cond('deal', 22, '=', '101'), // Відділ продажів
          cond('deal', 23, "LIKE '%$%'", 'cpc'), // UTM Medium
          cond('deal', 4, '=', 'open'), // Статус
          cond('deal', 3, '=', 1), // Воронка ALPI
          cond('deal', 8, '=', 1), // Причина програшу: «Не дозвон»
          cond('deal', 25, '=', 202), // Пакет: «Преміум»
          cond('deal', 26, "LIKE '$%'", 'https://alpi'), // URL
          cond('deal', 7, '>=', '2026-11-01'), // Час виграшу
          cond('deal', 9, "LIKE '%$%'", 'вебінар'), // Назва
          cond('deal', 27, '=', 'Анкета'), // Форма
          cond('deal', 10, '>', 1000), // Сума
          cond('deal', 28, '=', '303'), // SQL: SQL3
        ],
        [
          cond('deal', 24, '=', 'facebook'), // UTM Source
          cond('deal', 24, '=', 'instagram'),
        ],
      ),
      filter(F.rotting, 'Застояні', 3, '3', [cond('deal', 6, '<', null, 'rotting')]),
      filter(F.related, 'Були на етапі', 1, '1', [
        cond('deal', 2, 'was', 13), // Етап — був: «Сплатив бронювання»
        cond('person', 50, 'IS NOT NULL', null), // Telegram контакта
        cond('activity', 2, '>=', null, 'this_month'), // Дата выполнения задачи
        cond('activity', 1, '<', '2026-12-10'), // Срок задачи — её начало в CRM
        cond('deal', 12, '=', 11, 'this_week'), // Увійшов на етап «Новий лід» цього тижня
      ]),
      filter(F.franchStage, 'Франч: зустріч', 3, '1', [cond('deal', 2, '=', 32)]),
      filter(F.alpiPipeline, 'ALPI: воронка', 3, '3', [cond('deal', 3, '=', 1)]),
      filter(F.bothPipelines, 'Обидві воронки', 3, '3', [cond('deal', 3, 'IN', [1, 3])]),
      filter(F.generalNoPipeline, 'Курси', 3, '3', [cond('deal', 9, "LIKE '%$%'", 'курс')]),
      filter(F.petroPersonal, 'Мої тести', 2, '1', [cond('deal', 9, '=', 'Тест')]),
      filter(F.gonePersonal, 'Старий особистий', 4, '1', [cond('deal', 9, '=', 'Старе')]),
      filter(F.unmapped, 'Несумісні умови', 3, '3', [
        cond('deal', 29, '=', 'x'), // поле, которого нет в CRM-таблице
        cond('deal', 30, '=', 401), // вариант, которого нет в проекте
        cond('deal', 9, 'SOUNDS LIKE', 'x'), // оператор, которого нет в таблице
        cond('deal', 11, '>', 0), // письма — нет в CRM
      ]),
      filter(F.franchCustom, 'Франч: SQL', 3, '3', [
        cond('deal', 2, '=', 31),
        cond('deal', 28, '=', '301'),
      ]),
      filter(F.activity, 'Задачі на сьогодні', 3, '3', [], [], 'activity'),
    ],
    helpers: { operators: {}, relative_dates: {} },
    dictionaries: {
      users: [...PD_USERS],
      pipelines: [
        { id: 1, name: 'ALPI' },
        { id: 2, name: 'Платформа (допродаж)' },
        { id: 3, name: 'Франч' },
      ],
      stages: [
        { id: 11, name: 'Новий лід', pipeline_id: 1 },
        { id: 12, name: 'Був на вебінарі', pipeline_id: 1 },
        { id: 13, name: 'Сплатив бронювання', pipeline_id: 1 },
        { id: 31, name: 'Новый лид', pipeline_id: 3 },
        { id: 32, name: 'Назначена встреча', pipeline_id: 3 },
      ],
      dealFields: [
        { id: 1, key: 'user_id', name: 'Владелец', field_type: 'user' },
        { id: 2, key: 'stage_id', name: 'Этап', field_type: 'stage' },
        { id: 3, key: 'pipeline_id', name: 'Воронка', field_type: 'double' },
        {
          id: 4,
          key: 'status',
          name: 'Состояние',
          field_type: 'status',
          options: [
            { id: 'open', label: 'Открыта' },
            { id: 'won', label: 'Выиграна' },
            { id: 'lost', label: 'Проиграна' },
            { id: 'deleted', label: 'Удалена' },
          ],
        },
        { id: 5, key: 'add_time', name: 'Сделка создана', field_type: 'date' },
        { id: 6, key: 'update_time', name: 'Время обновления', field_type: 'date' },
        { id: 7, key: 'won_time', name: 'Время выигрыша', field_type: 'date' },
        {
          id: 8,
          key: 'lost_reason',
          name: 'Причина проигрыша',
          field_type: 'varchar_options',
          options: [
            { id: 1, label: 'Не дозвон' },
            { id: 2, label: 'Вигадана причина' },
          ],
        },
        { id: 9, key: 'title', name: 'Заголовок', field_type: 'varchar' },
        { id: 10, key: 'value', name: 'Стоимость', field_type: 'monetary' },
        { id: 11, key: 'email_messages_count', name: 'Письма', field_type: 'int' },
        { id: 12, key: 'entered_stage', name: 'Вошёл на этап', field_type: 'stage' },
        { id: 20, key: hash('a'), name: 'Дата регистрации', field_type: 'date' },
        { id: 21, key: hash('b'), name: 'Первичное касание', field_type: 'varchar' },
        {
          id: 22,
          key: hash('c'),
          name: 'Відділ продажів',
          field_type: 'enum',
          options: [
            { id: 101, label: 'Відділ продажів 1' },
            { id: 102, label: 'Реєстрації, які пропустили ефір' },
          ],
        },
        { id: 23, key: hash('d'), name: 'UTM Medium', field_type: 'varchar' },
        { id: 24, key: hash('e'), name: 'UTM Source', field_type: 'varchar' },
        {
          id: 25,
          key: hash('f'),
          name: 'Пакет',
          field_type: 'enum',
          options: [
            { id: 201, label: 'Базовий' },
            { id: 202, label: 'Преміум' },
          ],
        },
        { id: 26, key: hash('1'), name: 'URL', field_type: 'varchar' },
        { id: 27, key: hash('2'), name: 'Форма', field_type: 'varchar' },
        {
          id: 28,
          key: hash('3'),
          name: 'SQL',
          field_type: 'set',
          options: [
            { id: 301, label: 'SQL1' },
            { id: 302, label: 'SQL2' },
            { id: 303, label: 'SQL3' },
          ],
        },
        { id: 29, key: hash('4'), name: 'Вигадане поле', field_type: 'varchar' },
        {
          id: 30,
          key: hash('5'),
          name: 'Тип клієнта',
          field_type: 'enum',
          options: [{ id: 401, label: 'Вигаданий варіант' }],
        },
      ],
      personFields: [
        { id: 1, key: 'name', name: 'Имя', field_type: 'varchar' },
        { id: 50, key: hash('6'), name: 'Telegram', field_type: 'varchar' },
      ],
      organizationFields: [{ id: 1, key: 'name', name: 'Название', field_type: 'varchar' }],
      productFields: [],
      activityFields: [
        { id: 1, key: 'due_date', name: 'Срок', field_type: 'date' },
        { id: 2, key: 'marked_as_done_time', name: 'Дата выполнения', field_type: 'date' },
        { id: 3, key: 'done', name: 'Выполнено', field_type: 'boolean' },
      ],
      activityTypes: [{ id: 1, name: 'Дзвінок', key_string: 'call' }],
      products: [
        { id: 501, name: 'Базовий' },
        { id: 502, name: 'Преміум' },
      ],
    },
  }
}

/** uuid для справочников проектов в чистых тестах. */
export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

export const ALPI_IDS = {
  project: uuid(1),
  pipeline: uuid(10),
  platform: uuid(11),
  stageNew: uuid(20),
  stageWebinar: uuid(21),
  stagePaid: uuid(22),
  lostReason: uuid(30),
  product: uuid(40),
  taskType: uuid(50),
  pervynnyiDotyk: uuid(60),
  option4: uuid(61),
  viddil: uuid(62),
  viddil1: uuid(63),
  sql: uuid(64),
  sql1: uuid(65),
  sql3: uuid(66),
  typKliienta: uuid(67),
  telegram: uuid(68),
} as const

export function alpiTarget(): TargetCatalog {
  const id = ALPI_IDS
  return {
    projectId: id.project,
    code: 'alpi',
    timezone: 'Europe/Kyiv',
    // Ірина — первой: владелец личного фильтра ищется по email, а не берётся первый участник.
    members: [
      { userId: 'u-iryna', email: 'iryna@example.test' },
      { userId: 'u-olena', email: 'olena@example.test' },
    ],
    pipelines: [
      {
        id: id.pipeline,
        name: 'ALPI',
        stages: [
          { id: id.stageNew, name: 'Новий лід' },
          { id: id.stageWebinar, name: 'Був на вебінарі' },
          { id: id.stagePaid, name: 'Сплатив бронювання' },
        ],
      },
      { id: id.platform, name: 'Платформа (допродаж)', stages: [] },
    ],
    lostReasons: [{ id: id.lostReason, name: 'Не дозвон' }],
    products: [{ id: id.product, name: 'Преміум' }],
    taskTypes: [{ id: id.taskType, name: 'Дзвінок' }],
    currencies: ['EUR', 'UAH', 'USD'],
    labels: [],
    customFields: [
      {
        id: id.pervynnyiDotyk,
        code: 'pervynnyi_dotyk',
        entity: 'deal',
        type: 'single_option',
        options: [{ id: id.option4, nameUk: '4', nameRu: null }],
      },
      {
        id: id.viddil,
        code: 'viddil_prodazhiv',
        entity: 'deal',
        type: 'single_option',
        options: [{ id: id.viddil1, nameUk: 'Відділ продажів 1', nameRu: null }],
      },
      {
        id: id.sql,
        code: 'sql',
        entity: 'deal',
        type: 'single_option',
        options: [
          { id: id.sql1, nameUk: 'SQL1', nameRu: null },
          { id: id.sql3, nameUk: 'SQL3', nameRu: null },
        ],
      },
      {
        id: id.typKliienta,
        code: 'typ_kliienta',
        entity: 'deal',
        type: 'single_option',
        options: [{ id: uuid(69), nameUk: 'Середній бізнес', nameRu: null }],
      },
      { id: id.telegram, code: 'telegram', entity: 'contact', type: 'text', options: [] },
    ],
    links: noLinks(),
  }
}

export const FRANCH_IDS = {
  project: uuid(2),
  pipeline: uuid(100),
  stageNew: uuid(101),
  stageMeeting: uuid(102),
} as const

export function franchTarget(): TargetCatalog {
  const id = FRANCH_IDS
  return {
    projectId: id.project,
    code: 'franch',
    timezone: 'Europe/Kyiv',
    members: [
      { userId: 'u-petro', email: 'petro@example.test' },
      { userId: 'u-iryna', email: 'iryna@example.test' },
    ],
    pipelines: [
      {
        id: id.pipeline,
        name: 'Франч',
        stages: [
          { id: id.stageNew, name: 'Новый лид' },
          { id: id.stageMeeting, name: 'Назначена встреча' },
        ],
      },
    ],
    lostReasons: [],
    products: [],
    taskTypes: [],
    currencies: ['EUR', 'UAH', 'USD'],
    labels: [],
    customFields: [],
    links: noLinks(),
  }
}

/** Проект без ссылок синхронизации Pipedrive: сопоставление — только по таблице и email. */
export function noLinks(): TargetCatalog['links'] {
  return { fields: new Map(), options: new Map(), users: new Map() }
}
