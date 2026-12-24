import {
  MAX_TASK_LOCATION_LENGTH,
  MAX_TASK_NOTE_LENGTH,
  MAX_TASK_SUBJECT_LENGTH,
  NOTE_PREVIEW_LENGTH,
  TASK_BUSY_VALUES,
  TASK_PRIORITIES,
} from '@alpi/shared'
import { z } from '@hono/zod-openapi'
import { UnavailableConditionsSchema } from '../contacts/openapi.ts'
import { requirePermission } from '../middleware/permissions.ts'
import {
  IdSchema,
  IsoTimeSchema,
  jsonBody,
  jsonContent,
  keyRoute,
  PageQuerySchema,
  pageSchema,
  pathParams,
} from '../openapi/openapi.ts'
import { listValueCode } from '../value-lists/openapi.ts'

// Задачи для ключа API и сессии (тикет crm-tasks/04; .scratch/crm-tasks/spec.md, «API и
// события») в описании OpenAPI. Каждый маршрут — keyRoute (openapi/openapi.ts): отметка
// «доступно ключу», схема запроса и описание `/api/v1/openapi.json`. Те же маршруты обслуживают
// сессию apps/web; ошибка схемы — 400 INVALID_TASK с `details.path` (refusalHook), как у сделок.
//
// - Дата — YYYY-MM-DD, время — HH:MM, в часовом поясе проекта (`project.timezone`), без пояса в
//   значении — и у человека с личным поясом: его часами время показывает экран (тикет crm-build/34).
//   Без времени — задача на день; задача на несколько дней — разные даты.
// - Параметр `id` пути — строка: задача с id не в формате UUID отвечает 404.
// - Примеры — только выдуманные данные.

/** Дата YYYY-MM-DD (существующий день проверяет разбор в tasks.ts). */
export const DATE = /^\d{4}-\d{2}-\d{2}$/
/** Время HH:MM, 00:00–23:59. */
export const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/
/** Наибольшее число людей у задачи. */
export const MAX_TASK_CONTACTS = 50

export const DONE_FILTERS = ['false', 'true', 'all'] as const
/**
 * Быстрые периоды списка (экран «Задачі», тикет crm-tasks/09): сегодня, завтра, эта и следующая
 * неделя — в поясе смотрящего (у ключа — в поясе проекта), неделя с понедельника; `undated` —
 * задачи без даты (тикет crm-tasks/16).
 */
export const TASK_PERIODS = ['today', 'tomorrow', 'this_week', 'next_week', 'undated'] as const
/** Значения `include=` списка: `names` — названия связей задач (тикет crm-build/24). */
export const TASK_INCLUDES = ['names'] as const
/** Наибольшее число значений в `owner` и `type` списка (через запятую). */
export const MAX_LIST_VALUES = 50
export const OWNERS_MODES = ['write', 'filter'] as const

const view = requirePermission('tasks', 'view')
const create = requirePermission('tasks', 'create')
const edit = requirePermission('tasks', 'edit')
const remove = requirePermission('tasks', 'delete')

const TAGS = ['Задачи']

// ---- Примеры --------------------------------------------------------------------------------

const EXAMPLE_IDS = {
  task: '7d3a9e1c-4b2f-4e8a-9c6d-1f0b5a7e3c29',
  type: '3b8e1d5a-6c2f-4a9e-b7d1-0e5f9a2c4d86',
  deal: '3f6b2c1e-8a4d-4e7f-9b21-5c0d7e9a1b42',
  contact: '2e7c9a4b-5f1d-4c8e-a3b6-8d0f1e2c7a95',
  organization: '8c4f1b6e-3a7d-4e2b-b9c5-0a6d2f8e1c37',
  apiKey: '1b8d4f6a-2c9e-4a7b-9e3d-6f0a2c8e4b17',
  owner: 'Xq7tR2mK9vLp4sWb',
} as const

const TASK_EXAMPLE = {
  id: EXAMPLE_IDS.task,
  typeId: EXAMPLE_IDS.type,
  subject: 'Передзвонити щодо курсу',
  startDate: '2026-12-10',
  startTime: '10:00',
  endDate: '2026-12-10',
  endTime: '10:30',
  priority: 'high',
  busy: 'busy',
  note: 'Уточнити зручний час занять.',
  location: 'https://meet.example.com/kurs',
  ownerId: EXAMPLE_IDS.owner,
  dealId: EXAMPLE_IDS.deal,
  organizationId: null,
  contactIds: [EXAMPLE_IDS.contact],
  doneAt: null,
  doneBy: null,
  result: null,
  createdBy: null,
  createdByApiKeyId: EXAMPLE_IDS.apiKey,
  createdAt: '2026-12-03T09:00:00.000Z',
  updatedAt: '2026-12-03T09:00:00.000Z',
}

// ---- Схемы ----------------------------------------------------------------------------------

const DateValue = z.string().regex(DATE).openapi({ format: 'date', example: '2026-12-10' })
const TimeValue = z.string().regex(TIME).openapi({ description: 'HH:MM', example: '10:00' })
const Subject = z.string().max(MAX_TASK_SUBJECT_LENGTH)
const Note = z
  .string()
  .max(MAX_TASK_NOTE_LENGTH)
  .openapi({ description: `Простой текст, до ${MAX_TASK_NOTE_LENGTH} символов` })

const Location = z
  .string()
  .max(MAX_TASK_LOCATION_LENGTH)
  .openapi({
    description: `Место: адрес, комната или ссылка на встречу, до ${MAX_TASK_LOCATION_LENGTH} символов; пустое или null — не указано`,
  })

const TASK_PATH = /^\/v1\/tasks\/[^/]+$/

/** Запись задачи, которая несёт заметку: POST `/v1/tasks`, PATCH `/v1/tasks/<id>` (app.ts). */
export function isTaskWrite(method: string, path: string): boolean {
  return method === 'POST' ? path === '/v1/tasks' : method === 'PATCH' && TASK_PATH.test(path)
}

const OwnerId = z.string().min(1).max(100)
const ContactIds = z
  .array(IdSchema)
  .max(MAX_TASK_CONTACTS)
  .openapi({
    description: `Люди задачи — контакты проекта не из корзины, до ${MAX_TASK_CONTACTS}; список заменяется целиком`,
  })

export const TaskSchema = z
  .object({
    id: IdSchema,
    typeId: IdSchema,
    subject: z.string(),
    startDate: z.string().nullable().openapi({
      format: 'date',
      description:
        'null — задача без даты: тогда null и `startTime`, `endDate`, `endTime`; такая задача не просрочена и не напоминает о себе',
    }),
    startTime: z
      .string()
      .nullable()
      .openapi({ description: 'HH:MM; null — задача на день или без даты' }),
    endDate: z
      .string()
      .nullable()
      .openapi({ format: 'date', description: 'null — только вместе с `startDate`' }),
    endTime: z.string().nullable().openapi({ description: 'HH:MM; null — без времени конца' }),
    priority: z.enum(TASK_PRIORITIES).nullable().openapi({ description: 'null — не задана' }),
    busy: z.enum(TASK_BUSY_VALUES),
    note: z
      .string()
      .nullable()
      .openapi({ description: `Простой текст, до ${MAX_TASK_NOTE_LENGTH} символов` }),
    location: z.string().nullable().openapi({
      description: 'Место: адрес, комната или ссылка на встречу; null — не указано',
    }),
    ownerId: z.string().openapi({ description: 'Ответственный (id пользователя)' }),
    dealId: IdSchema.nullable(),
    organizationId: IdSchema.nullable(),
    contactIds: z.array(IdSchema),
    doneAt: IsoTimeSchema.nullable().openapi({ description: 'Когда выполнена; null — открыта' }),
    doneBy: z.string().nullable().openapi({
      description: 'Кто отметил выполненной (id пользователя); null — ключ API или открыта',
    }),
    result: listValueCode('Результат выполненной', 'task-results').nullable(),
    createdBy: z
      .string()
      .nullable()
      .openapi({ description: 'Автор-пользователь; null — ключ API' }),
    createdByApiKeyId: IdSchema.nullable().openapi({ description: 'Автор — ключ API; иначе null' }),
    createdAt: IsoTimeSchema,
    updatedAt: IsoTimeSchema,
  })
  .openapi('Task')

/**
 * Строка списка задач (тикет crm-pipedrive-look/36): задача и то, что показывает экран «Задачі»,
 * — основные телефон и email человека задачи (тикет 48: первого по порядку contactIds, которого
 * роль видит и у которого они есть) и признак просрочки по времени проекта.
 */
export const TaskListItemSchema = TaskSchema.extend({
  note: z
    .string()
    .nullable()
    .openapi({
      description: `Начало заметки — до ${NOTE_PREVIEW_LENGTH} символов; вся заметка — \`GET /v1/tasks/{id}\``,
    }),
  noteTruncated: z.boolean().openapi({
    description:
      'true — в `note` только начало заметки. Не записывайте его обратно: конец заметки потеряется',
  }),
  contactPhone: z.string().nullable().openapi({
    description:
      'Основной телефон человека задачи, как введён (нет основного — первый по алфавиту). Человек один на contactPhone и contactEmail: первый по порядку contactIds, которого роль видит и у которого есть телефон или email. null — у него нет телефона, нет права «контакты: смотреть» или ни один человек задачи не в охвате контактов роли',
  }),
  contactEmail: z.string().nullable().openapi({
    description: 'Основной email того же человека, что у contactPhone; null — у него email нет',
  }),
  overdue: z.boolean().openapi({
    description:
      'Просрочена: открыта и её конец прошёл по времени проекта (как `overdue=true` запроса)',
  }),
  names: z
    .object({
      deal: z.string().nullable(),
      organization: z.string().nullable(),
      contacts: z.array(z.string().nullable()).openapi({ description: 'По порядку contactIds' }),
    })
    .optional()
    .openapi({
      description:
        'Названия связей: сделки, организации и людей задачи. Есть только с `include=names`; null — связи нет, у роли нет права смотреть запись, запись вне её охвата, в корзине или слита с другой',
    }),
}).openapi('TaskListItem')

const TASK_LIST_ITEM_EXAMPLE = {
  ...TASK_EXAMPLE,
  noteTruncated: false,
  contactPhone: '+380670000001',
  contactEmail: 'client@example.com',
  overdue: false,
}

/** Строка запроса «значения через запятую»: каждое — по схеме `item`, до MAX_LIST_VALUES. */
function CommaList(item: z.ZodType<string>) {
  return z
    .string()
    .refine((value) => {
      const parts = value.split(',')
      return parts.length <= MAX_LIST_VALUES && parts.every((part) => item.safeParse(part).success)
    })
    .openapi({ type: 'string' })
}

const TaskOwnerSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    disabled: z.literal(true).optional().openapi({
      description: 'Участие отключено; бывает только с withDisabled=true',
    }),
  })
  .openapi('TaskOwner', { description: 'Участник проекта' })

const ListQuerySchema = PageQuerySchema.extend({
  from: DateValue.optional().openapi({
    description: 'Начало периода (включительно): задачи, чей период пересекает период запроса',
  }),
  to: DateValue.optional().openapi({ description: 'Конец периода (включительно)' }),
  owner: CommaList(OwnerId)
    .optional()
    .openapi({
      description: `id ответственного; несколько — через запятую (до ${MAX_LIST_VALUES})`,
    }),
  type: CommaList(IdSchema)
    .optional()
    .openapi({
      description: `Тип задачи; несколько — через запятую (до ${MAX_LIST_VALUES})`,
    }),
  period: z.enum(TASK_PERIODS).optional().openapi({
    description:
      'Быстрый период по времени проекта (неделя — с понедельника): today, tomorrow, this_week, next_week; задача попадает, если её период пересекается с ним. undated — только задачи без даты: в остальные периоды и в `from`/`to` они не попадают. Вместе с `from`/`to` — оба условия',
  }),
  deal: IdSchema.optional().openapi({ description: 'Сделка' }),
  contact: IdSchema.optional().openapi({ description: 'Человек задачи' }),
  organization: IdSchema.optional().openapi({ description: 'Организация' }),
  done: z.enum(DONE_FILTERS).optional().openapi({
    description:
      'false — открытые, true — выполненные, all — все. Без `done` — все задачи, открытые и выполненные, и с `filter_id`, и без него; явный `done` применяется всегда (с `filter_id` и `filter` — ещё одно условие через «и»)',
  }),
  overdue: z.enum(['true', 'false']).optional().openapi({
    description:
      'true — только просроченные открытые (конец задачи прошёл по времени проекта; задача на день — со следующего дня), false — без просроченных',
  }),
  filter: z.string().optional().openapi({
    description:
      'Фильтр JSON: `{"and": [{"field": "type", "op": "eq", "value": "<id типа>"}, {"field": "deal.stage", "op": "eq", "value": "<id этапа>"}]}`. Поля задачи (type, subject, owner, startDate, endDate, priority, busy, location, done, doneAt, result, createdBy, createdAt, deal, organization, contact), её сделки — `deal.<поле>`, любого человека задачи — `contact.<поле>`, организации — `organization.<поле>`; пользовательские поля — `deal.custom.<код>`, `contact.custom.<код>`, `organization.custom.<код>`. Условие по сделке вне охвата сделок роли, по человеку вне охвата контактов или по организации без права смотреть организации задачу не находит. Значения me у ключа нет — 400',
  }),
  filter_id: IdSchema.optional().openapi({
    description:
      'id сохранённого фильтра задач (`GET /v1/filters?type=tasks`). Фильтр, не видимый ключу (личный или командный фильтр пользователя, фильтр другого ключа или проекта), — 404 FILTER_NOT_FOUND; фильтр сделок, контактов или организаций — 422 FILTER_TYPE_MISMATCH. Вместе с `filter` и остальными параметрами — все условия через «и». Охват задач роли действует всегда: фильтр его не расширяет. Условие с me у ключа — 400; условие по полю, скрытому от роли ключа, не применяется — его число в `unavailableConditions` ответа',
  }),
  include: z.enum(TASK_INCLUDES).optional().openapi({
    description: 'names — вместе с задачами отдать названия их связей (`names`)',
  }),
})

const OwnersQuerySchema = z.object({
  for: z.enum(OWNERS_MODES).openapi({
    description:
      'write — кого можно назначить ответственным (все действующие участники проекта); filter — чьи задачи видны (охват чтения задач)',
  }),
  withDisabled: z.enum(['true', 'false']).optional().openapi({
    description:
      'true — вместе с отключёнными участниками, за которыми ещё есть записи (отметка disabled); только с for=filter',
  }),
})

const CreateBodySchema = z.strictObject({
  typeId: IdSchema.openapi({ description: 'Тип задачи; архивный — 422 TASK_TYPE_ARCHIVED' }),
  subject: Subject.nullable().optional().openapi({
    description: 'Тема; пустая или нет — название типа',
  }),
  startDate: DateValue.nullable().optional().openapi({
    description:
      'Дата начала; нет или null — задача без даты. Без неё `endDate`, `startTime` и `endTime` тоже не передаются (или null), иначе 400: с `endDate` — path `startDate` (пустая дата из двух), со временем — `startTime` или `endTime`',
  }),
  startTime: TimeValue.nullable().optional(),
  endDate: DateValue.nullable().optional().openapi({
    description:
      'По умолчанию — startDate; null — только без startDate, иначе 400 с path `endDate`',
  }),
  endTime: TimeValue.nullable().optional().openapi({ description: 'Только вместе с startTime' }),
  priority: z.enum(TASK_PRIORITIES).nullable().optional(),
  busy: z.enum(TASK_BUSY_VALUES).optional().openapi({ description: 'По умолчанию busy' }),
  note: Note.nullable().optional(),
  location: Location.nullable().optional(),
  ownerId: OwnerId.optional().openapi({
    description:
      'Ответственный — любой действующий участник проекта, охват задач роли выбор не сужает. По умолчанию — сам пользователь; ключу API — обязательно',
  }),
  dealId: IdSchema.nullable().optional().openapi({
    description: 'Сделка в охвате сделок роли (чтение и изменение), иначе 403',
  }),
  organizationId: IdSchema.nullable().optional(),
  contactIds: ContactIds.optional(),
})

/**
 * Данные задачи без её связей: одна и та же задача на каждую сделку массового действия (тикет
 * crm-deals/29, deals/bulk-change.ts) — сделку подставляет оно.
 */
export const TaskTemplateSchema = CreateBodySchema.omit({
  dealId: true,
  organizationId: true,
  contactIds: true,
})

const PatchBodySchema = z.strictObject({
  typeId: IdSchema.optional(),
  subject: Subject.nullable().optional(),
  startDate: DateValue.nullable().optional().openapi({
    description:
      'null — снять дату: вместе с ней снимаются конец и время. Дату можно поставить и позже — задаче без даты',
  }),
  startTime: TimeValue.nullable().optional().openapi({
    description: 'null — без времени; время без даты — 400 с path `startTime`',
  }),
  endDate: DateValue.nullable().optional().openapi({
    description:
      'Одна дата из двух не бывает пустой, 400 называет пустую: null у задачи с датой — path `endDate`, дата у задачи без startDate — path `startDate`',
  }),
  endTime: TimeValue.nullable().optional(),
  priority: z.enum(TASK_PRIORITIES).nullable().optional(),
  busy: z.enum(TASK_BUSY_VALUES).optional(),
  note: Note.nullable().optional(),
  location: Location.nullable().optional(),
  ownerId: OwnerId.optional().openapi({
    description:
      'Передать задачу: новый ответственный — любой действующий участник проекта; задача может уйти из охвата того, кто её передал',
  }),
  dealId: IdSchema.nullable().optional(),
  organizationId: IdSchema.nullable().optional(),
  contactIds: ContactIds.optional(),
})

const CompleteBodySchema = z.strictObject({
  result: z.string().nullable().optional().openapi({
    description:
      'Результат: код из справочника `GET /v1/task-results`. Кода нет — 400 INVALID_TASK, значение в архиве — 422 TASK_RESULT_ARCHIVED',
  }),
})

const IdParams = pathParams({ id: EXAMPLE_IDS.task })

const taskResponse = (status: 200 | 201, description: string) => ({
  [status]: { description, content: jsonContent(TaskSchema, TASK_EXAMPLE) },
})

// ---- Маршруты -------------------------------------------------------------------------------

export const listTasksRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: TAGS,
  summary: 'Список задач',
  description:
    'Задачи в охвате чтения задач роли, без корзины, по началу (дата, время; задача на день — раньше задач со временем того же дня). Курсорная выдача. У ключа с охватом «свои» или «команда» задач нет. Сохранённый фильтр — `filter_id`: невидимый ключу — 404 FILTER_NOT_FOUND, другой сущности — 422 FILTER_TYPE_MISMATCH; ответ с `filter_id` несёт `unavailableConditions`.',
  middleware: [view],
  request: { query: ListQuerySchema },
  responses: {
    200: {
      description: 'Страница задач',
      content: jsonContent(
        pageSchema(TaskListItemSchema).extend({
          unavailableConditions: UnavailableConditionsSchema,
        }),
        { data: [TASK_LIST_ITEM_EXAMPLE], next_cursor: null },
      ),
    },
  },
})

export const taskOwnersRoute = keyRoute({
  method: 'get',
  path: '/owners',
  tags: TAGS,
  summary: 'Ответственные задач',
  description:
    'Действующие участники проекта: `for=write` — кого роль может назначить ответственным, `for=filter` — чьи задачи она видит. Охват — задач, а не сделок.',
  middleware: [view],
  request: { query: OwnersQuerySchema },
  responses: {
    200: {
      description: 'Участники по имени',
      content: jsonContent(z.array(TaskOwnerSchema), [
        { id: EXAMPLE_IDS.owner, name: 'Тестовий Менеджер' },
      ]),
    },
  },
})

export const getTaskRoute = keyRoute({
  method: 'get',
  path: '/{id}',
  tags: TAGS,
  summary: 'Задача',
  description: 'Задача вне охвата чтения и задача в корзине отвечают 404, как несуществующая.',
  middleware: [view],
  request: { params: IdParams },
  responses: taskResponse(200, 'Задача'),
})

export const createTaskRoute = keyRoute({
  method: 'post',
  path: '/',
  tags: TAGS,
  summary: 'Создать задачу',
  description:
    'Сделка вне охвата сделок — 403 PERMISSION_DENIED (`details.path`); ответственный — любой действующий участник проекта, иначе 422 OWNER_NOT_MEMBER; организации или человека нет в проекте — 404.',
  middleware: [create],
  request: jsonBody(CreateBodySchema, {
    typeId: EXAMPLE_IDS.type,
    subject: TASK_EXAMPLE.subject,
    startDate: '2026-12-10',
    startTime: '10:00',
    endTime: '10:30',
    ownerId: EXAMPLE_IDS.owner,
    dealId: EXAMPLE_IDS.deal,
    contactIds: [EXAMPLE_IDS.contact],
  }),
  responses: taskResponse(201, 'Задача создана'),
})

export const patchTaskRoute = keyRoute({
  method: 'patch',
  path: '/{id}',
  tags: TAGS,
  summary: 'Изменить задачу',
  description:
    'Меняются только переданные поля; `contactIds` заменяет людей целиком. Задача в охвате чтения, но не изменения — 403. Передача (`ownerId`) — новый ответственный любой действующий участник проекта (иначе 422 OWNER_NOT_MEMBER). Выполнение и повторное открытие — свои действия.',
  middleware: [edit],
  request: {
    params: IdParams,
    ...jsonBody(PatchBodySchema, { startTime: '15:00', endTime: '15:30' }),
  },
  responses: taskResponse(200, 'Задача после изменения'),
})

export const deleteTaskRoute = keyRoute({
  method: 'delete',
  path: '/{id}',
  tags: TAGS,
  summary: 'Удалить задачу в корзину',
  description:
    'Задача уходит в корзину проекта: восстановить или удалить окончательно — на экране «Кошик»; через 30 дней удаляется сама.',
  middleware: [remove],
  request: { params: IdParams },
  responses: { 204: { description: 'Задача в корзине' } },
})

export const completeTaskRoute = keyRoute({
  method: 'post',
  path: '/{id}/complete',
  tags: TAGS,
  summary: 'Отметить выполненной',
  description:
    'Время выполнения — сейчас. Уже выполненная остаётся как есть; переданный `result` заменяет прежний.',
  middleware: [edit],
  request: { params: IdParams, ...jsonBody(CompleteBodySchema, { result: 'connected' }, false) },
  responses: taskResponse(200, 'Задача после действия'),
})

export const reopenTaskRoute = keyRoute({
  method: 'post',
  path: '/{id}/reopen',
  tags: TAGS,
  summary: 'Открыть снова',
  description: 'Снимает выполнение и результат; событие task.updated. Открытая остаётся как есть.',
  middleware: [edit],
  request: { params: IdParams, ...jsonBody(z.strictObject({}), {}, false) },
  responses: taskResponse(200, 'Задача после действия'),
})
