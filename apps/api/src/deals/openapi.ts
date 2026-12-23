import { NEXT_TASK_STATES, PROBLEM_CONTENT_TYPE } from '@alpi/shared'
import type { Hook } from '@hono/zod-openapi'
import { z } from '@hono/zod-openapi'
import { fail, refuse } from '../contacts/http.ts'
import {
  PipedriveIdOut,
  PipedriveIdQuery,
  UnavailableConditionsSchema,
} from '../contacts/openapi.ts'
import { requirePermission } from '../middleware/permissions.ts'
import {
  ERROR_RESPONSES,
  keyRoute,
  PageQuerySchema,
  ProblemSchema,
  pageSchema,
} from '../openapi/openapi.ts'
import { ARCHIVED_FILTERS, DEAL_INCLUDES, STATUS_FILTERS } from './board.ts'
import { MAX_LABELS_PER_DEAL } from './labels.ts'
import {
  DATE,
  DEAL_CURRENCIES,
  DEAL_STATUSES,
  MAX_AMOUNT,
  MAX_LOST_COMMENT_LENGTH,
  MAX_LOST_REASON_TEXT_LENGTH,
  MAX_TITLE_LENGTH,
} from './store.ts'

// Запросы сделок, открытые ключу API (тикет crm-api/03), в описании OpenAPI. Каждый маршрут —
// keyRoute (openapi/openapi.ts): отметка «доступно ключу» первым обработчиком и схема, которая
// и проверяет запрос, и попадает в описание `/api/v1/openapi.json`.
//
// - Те же маршруты обслуживают и сессию пользователя (apps/web): одна функция сделки на оба
//   пути. Поэтому ошибка схемы отвечает так же, как разбор тела в deals.ts, — 400 INVALID_DEAL
//   с `details.path` (dealInputHook), а не общим INVALID_INPUT: клиент apps/web читает код.
// - Схемы не строже разбора тела в deals.ts: последнее слово — за ним (существующий день в
//   дате, две цифры после запятой в сумме, форма нового контакта — по правилам контактов).
//   Схема ловит форму и типы, разбор тела — остальное, с тем же кодом ответа.
// - Параметр `id` пути — строка: сделка с id не в формате UUID отвечает 404, как раньше.
// - Примеры — только выдуманные данные.

/** Ошибка схемы запроса сделки — 400 INVALID_DEAL с путём к полю, как у разбора тела. */
// biome-ignore lint/suspicious/noExplicitAny: один обработчик для маршрутов с любыми схемами
export const dealInputHook: Hook<any, any, any, any> = (result, c) => {
  if (result.success) return
  const [issue] = result.error.issues
  const path = issue?.path.map(String) ?? []
  // Лишний ключ тела — путь к самому ключу, как у разбора тела (unknownKey).
  if (issue?.code === 'unrecognized_keys' && issue.keys[0] !== undefined) path.push(issue.keys[0])
  return fail(c, refuse(400, 'INVALID_DEAL', { path: path.join('.') }))
}

const view = requirePermission('deals', 'view')
const create = requirePermission('deals', 'create')
const edit = requirePermission('deals', 'edit')

// ---- Примеры --------------------------------------------------------------------------------

const EXAMPLE_IDS = {
  deal: '3f6b2c1e-8a4d-4e7f-9b21-5c0d7e9a1b42',
  pipeline: '0c9e5a7b-2d14-4f63-8e8a-1b7c3d5f9a20',
  stage: '6a1d4f2e-9b3c-4d8a-a7e5-2f0b8c6d4e13',
  nextStage: '9d2e7b4a-1c6f-4a3e-b8d5-7e0f2a9c6b31',
  otherPipeline: '5b8a3e1f-6d2c-4b9e-9f7a-3c1e8d0b5a64',
  contact: '2e7c9a4b-5f1d-4c8e-a3b6-8d0f1e2c7a95',
  organization: '8c4f1b6e-3a7d-4e2b-b9c5-0a6d2f8e1c37',
  lostReason: '4d0a8e2c-7b5f-4c1d-8e9a-6f3b1c7d2e58',
  owner: 'Xq7tR2mK9vLp4sWb',
  task: '7e3a9c5d-2b8f-4d1a-9c6e-4f0b7a2d8e19',
  taskType: '1a5d8f3c-6e2b-4a9d-8f7c-2b9e4d1a6c50',
  label: 'b6e1d3a9-4c7f-4e2a-9d8b-1f5c0a7e3b26',
} as const

export const DEAL_EXAMPLE = {
  id: EXAMPLE_IDS.deal,
  title: 'Курс «Англійська B1» — Тестова Олена',
  pipelineId: EXAMPLE_IDS.pipeline,
  stageId: EXAMPLE_IDS.stage,
  status: 'open',
  lostReasonId: null,
  lostReasonText: null,
  lostComment: null,
  amount: 12500,
  currency: 'UAH',
  ownerId: EXAMPLE_IDS.owner,
  primaryContactId: EXAMPLE_IDS.contact,
  organizationId: null,
  wonAt: null,
  lostAt: null,
  stageChangedAt: '2026-11-04T10:15:00.000Z',
  expectedCloseDate: '2026-12-01',
  archivedAt: null,
  deletedAt: null,
  createdBy: null,
  createdAt: '2026-11-04T10:00:00.000Z',
  updatedAt: '2026-11-04T10:15:00.000Z',
  participants: [],
  products: [],
  productsTotal: 0,
  custom: { dzherelo: 'Сайт' },
  labelIds: [EXAMPLE_IDS.label],
  pipedriveId: 12345,
}

const BOARD_DEAL_EXAMPLE = {
  id: EXAMPLE_IDS.deal,
  title: DEAL_EXAMPLE.title,
  pipelineId: EXAMPLE_IDS.pipeline,
  stageId: EXAMPLE_IDS.stage,
  amount: 12500,
  currency: 'UAH',
  ownerId: EXAMPLE_IDS.owner,
  ownerName: 'Тестовий Менеджер',
  status: 'open',
  primaryContactId: EXAMPLE_IDS.contact,
  contactName: 'Олена Тестова',
  stageChangedAt: '2026-11-04T10:15:00.000000Z',
  organizationId: null,
  organizationName: null,
  lostReasonId: null,
  lostReasonText: null,
  lostComment: null,
  createdAt: '2026-11-04T10:00:00.000Z',
  wonAt: null,
  lostAt: null,
  archivedAt: null,
  custom: { dzherelo: 'Сайт' },
  nextTask: {
    state: 'today',
    taskId: EXAMPLE_IDS.task,
    startDate: '2026-11-05',
    startTime: '10:00',
    typeId: EXAMPLE_IDS.taskType,
  },
  updatedAt: '2026-11-20T09:30:00.000Z',
  rottenSince: '2026-11-27T09:30:00.000Z',
  labelIds: [EXAMPLE_IDS.label],
  pipedriveId: 12345,
}

// ---- Схемы ----------------------------------------------------------------------------------

const Id = z.guid().openapi({ format: 'uuid' })
const IsoTime = z.string().openapi({ format: 'date-time' })
const Currency = z.enum(DEAL_CURRENCIES)
const Title = z.string().trim().min(1).max(MAX_TITLE_LENGTH)
const Amount = z.number().min(0).max(MAX_AMOUNT).openapi({
  description:
    'Сумма сделки числом JSON (например `1500.5`), не больше двух знаков после запятой. Строка, даже `"1500.00"`, не принимается — 400',
})
const CloseDate = z.string().regex(DATE).nullable().openapi({
  format: 'date',
  description: 'Ожидаемая дата закрытия (YYYY-MM-DD, год от 1800 до 2999); null — снять',
})
const OwnerId = z.string().min(1).max(100).nullable().openapi({
  description: 'Ответственный — id действующего участника проекта; null — общая очередь',
})
const Custom = z.record(z.string(), z.unknown()).openapi({
  description:
    'Значения пользовательских полей по коду. Меняются только переданные коды; null — очистить. Код скрытой для роли ключа группы — 422 CUSTOM_FIELD_UNKNOWN, группы «только чтение» — 403',
  example: { dzherelo: 'Сайт' },
})

const LabelIds = z.array(Id).openapi({
  description:
    'Метки сделки — id из справочника `GET /v1/deal-labels`, в порядке справочника; пусто — меток нет',
})

const IdParams = z.object({
  id: z.string().openapi({
    param: { name: 'id', in: 'path' },
    format: 'uuid',
    example: EXAMPLE_IDS.deal,
  }),
})

const LostReasonText = z.string().nullable().openapi({
  description:
    'Причина проигрыша свободным вводом, до 200 символов («Інша причина: …»). У проигранной сделки ровно одно из `lostReasonId` и `lostReasonText`; у открытой и выигранной оба null',
})

const LostComment = z.string().nullable().openapi({
  description: 'Комментарий к проигрышу, до 2000 символов; у открытой и выигранной — null',
})

export const DealSchema = z
  .object({
    id: Id,
    title: z.string(),
    pipelineId: Id,
    stageId: Id,
    status: z.enum(DEAL_STATUSES),
    lostReasonId: Id.nullable(),
    lostReasonText: LostReasonText,
    lostComment: LostComment,
    amount: z.number(),
    currency: Currency,
    ownerId: z.string().nullable().openapi({ description: 'null — общая очередь' }),
    primaryContactId: Id,
    organizationId: Id.nullable(),
    wonAt: IsoTime.nullable(),
    lostAt: IsoTime.nullable(),
    stageChangedAt: IsoTime,
    expectedCloseDate: z.string().nullable().openapi({ format: 'date' }),
    archivedAt: IsoTime.nullable(),
    deletedAt: IsoTime.nullable(),
    createdBy: z.string().nullable().openapi({
      description: 'Кто создал (id пользователя); null — ключ API или система',
    }),
    createdAt: IsoTime,
    updatedAt: IsoTime,
    participants: z.array(z.object({ contactId: Id, role: z.string().nullable() })),
    products: z.array(
      z.object({
        id: Id,
        productId: Id,
        name: z.string(),
        quantity: z.number(),
        unitPrice: z.number(),
        total: z.number(),
        createdAt: IsoTime.openapi({
          description:
            'Когда строку добавили; у брони это и есть дата брони. Изменение строки его не сдвигает',
        }),
      }),
    ),
    productsTotal: z.number(),
    custom: z.record(z.string(), z.unknown()).openapi({
      description: 'Значения пользовательских полей по коду; полей скрытых групп нет',
    }),
    labelIds: LabelIds,
    pipedriveId: PipedriveIdOut,
  })
  .openapi('Deal')

const NextTaskSchema = z
  .object({
    state: z.enum(NEXT_TASK_STATES).openapi({
      description:
        'none — задач нет; future — ближайшая позже сегодня; today — сегодня, время не прошло (или задача на день); overdue — просрочена. «Сегодня» — в часовом поясе проекта',
    }),
    taskId: Id.optional().openapi({ description: 'Нет, если задача вне охвата задач роли' }),
    startDate: z.string().optional().openapi({ format: 'date' }),
    startTime: z.string().nullable().optional().openapi({
      description: 'HH:MM в часовом поясе проекта; null — задача на день',
    }),
    typeId: Id.optional(),
    hidden: z.literal(true).optional().openapi({
      description: 'Ближайшая задача вне охвата задач роли: подробностей нет',
    }),
  })
  .openapi('DealNextTask')

const BoardDealSchema = z
  .object({
    id: Id,
    title: z.string(),
    pipelineId: Id,
    stageId: Id,
    amount: z.number(),
    currency: Currency,
    ownerId: z.string().nullable(),
    ownerName: z.string().nullable(),
    status: z.enum(DEAL_STATUSES),
    primaryContactId: Id,
    contactName: z.string().nullable().openapi({
      description:
        'Имя и фамилия основного контакта; у контакта в корзине имя, в котором есть телефон или email, — «Без імені». null — контакт вне охвата контактов роли',
    }),
    stageChangedAt: IsoTime,
    organizationId: Id.nullable(),
    organizationName: z.string().nullable(),
    lostReasonId: Id.nullable(),
    lostReasonText: LostReasonText,
    lostComment: LostComment,
    createdAt: IsoTime,
    wonAt: IsoTime.nullable(),
    lostAt: IsoTime.nullable(),
    archivedAt: IsoTime.nullable(),
    custom: z.record(z.string(), z.unknown()),
    nextTask: NextTaskSchema.nullable().openapi({
      description: 'Метка следующей задачи; у выигранной и проигранной сделки — null',
    }),
    updatedAt: IsoTime.openapi({
      description:
        '«Час оновлення»: последняя активность — правка, метка, строка товара, заметка, файл, ' +
        'выполненная задача',
    }),
    rottenSince: IsoTime.nullable().openapi({
      description:
        'С какого момента сделка застоялась: «Час оновлення» плюс срок неактивности этапа ' +
        '(rottingDays этапа) в календарных днях пояса проекта. null — у этапа нет срока, ' +
        'сделка не открыта или ещё не застоялась',
    }),
    labelIds: LabelIds,
    pipedriveId: PipedriveIdOut,
    contactPhone: z.string().nullable().optional().openapi({
      description:
        'Колонка `contact.phone`: основной телефон основного контакта (нет основного — первый по алфавиту). Есть, только когда колонка в `columns`; null — телефона нет, контакт в корзине, контакт вне охвата контактов роли или у роли нет права смотреть контакты',
    }),
    contactEmail: z.string().nullable().optional().openapi({
      description:
        'Колонка `contact.email`: основной email основного контакта. Есть, только когда колонка в `columns`; null — email нет, контакт в корзине, контакт вне охвата контактов роли или у роли нет права смотреть контакты',
    }),
    contactCustom: z.record(z.string(), z.unknown()).optional().openapi({
      description:
        'Колонки `contact.custom.<код>`: значения пользовательских полей основного контакта по коду — только запрошенные в `columns`. Есть, когда запрошено хоть одно; `{}` — контакт вне охвата контактов роли. У контакта в корзине полей типов «телефон» и «email» нет',
    }),
    organizationAddress: z.string().nullable().optional().openapi({
      description:
        'Колонка `organization.address`: адрес организации сделки. Есть, только когда колонка в `columns`; null — адреса или организации нет, у роли нет права смотреть организации',
    }),
    organizationWebsite: z.string().nullable().optional().openapi({
      description:
        'Колонка `organization.website`: сайт организации сделки. Есть, только когда колонка в `columns`; null — как у organizationAddress',
    }),
    organizationCustom: z.record(z.string(), z.unknown()).optional().openapi({
      description:
        'Колонки `organization.custom.<код>`: значения пользовательских полей организации сделки по коду — только запрошенные в `columns`; `{}` — организации нет',
    }),
    contact: z
      .object({
        id: Id,
        name: z.string(),
        phones: z.array(
          z.object({ phone: z.string().openapi({ description: 'E.164' }), isPrimary: z.boolean() }),
        ),
        emails: z.array(z.object({ email: z.string(), isPrimary: z.boolean() })),
      })
      .nullable()
      .optional()
      .openapi({
        description:
          'Основной контакт сделки со всеми телефонами и email, основные — первыми. Есть, только с `include=contact`; null — у роли нет права смотреть контакты, контакт вне её охвата контактов, в корзине или слит с другим',
        example: {
          id: EXAMPLE_IDS.contact,
          name: 'Олена Тестова',
          phones: [
            { phone: '+380670000001', isPrimary: true },
            { phone: '+380500000001', isPrimary: false },
          ],
          emails: [{ email: 'olena@example.com', isPrimary: true }],
        },
      }),
  })
  .openapi('DealListItem')

const ListQuerySchema = PageQuerySchema.extend({
  pipeline: Id.optional().openapi({ description: 'Воронка' }),
  stage: Id.optional().openapi({ description: 'Этап' }),
  contact: Id.optional().openapi({ description: 'Контакт: основной или участник' }),
  primary_contact: Id.optional().openapi({
    description:
      'Основной контакт: сделки, где человек только участник, не попадают. Вместе с `contact` — оба условия',
  }),
  organization: Id.optional().openapi({ description: 'Организация' }),
  status: z.enum(STATUS_FILTERS).optional().openapi({
    description:
      'По умолчанию у ключа API — any: открытые, выигранные и проигранные, как `GET /deals` Pipedrive (только открытые — `status=open`). Удалённые сделки не отдаются никогда, архивные — по `archived`. У сессии пользователя умолчание — open, а если в `filter` или в сохранённом фильтре `filter_id` есть условие по полю status — any',
  }),
  archived: z.enum(ARCHIVED_FILTERS).optional().openapi({ description: 'По умолчанию false' }),
  owner: z.string().min(1).max(100).optional().openapi({
    description: 'id ответственного; none — общая очередь. Значения me у ключа нет — 400',
  }),
  filter: z.string().optional().openapi({
    description:
      'Фильтр JSON: `{"and": [{"field": "amount", "op": "gte", "value": 1000}]}`; пользовательские поля — `custom.<код>`. Значения me у ключа нет — 400. Поле lostReason — причина из справочника (`lostReasonId`): сделку, проигранную со свободной причиной (`lostReasonText`), не находит ни одно значение справочника, и условие «пусто» (empty) её тоже не находит',
  }),
  filter_id: Id.optional().openapi({
    description:
      'id сохранённого фильтра сделок (`GET /v1/filters?type=deals`). Фильтр, не видимый ключу (личный или командный фильтр пользователя, фильтр другого ключа или проекта), — 404 FILTER_NOT_FOUND; фильтр контактов, организаций или задач — 422 FILTER_TYPE_MISMATCH. Вместе с `filter` — оба условия через «и». Охват роли ключа действует всегда: фильтр его не расширяет. Условие с me у ключа — 400; условие по полю, скрытому от роли ключа, не применяется — его число в `unavailableConditions` ответа',
  }),
  pipedrive_id: PipedriveIdQuery(
    'id сделки в Pipedrive: 0 или 1 сделка в охвате чтения роли. Без `status` и `archived` ищутся сделки любого статуса, в архиве и нет; переданные — действуют. Сделка в корзине и слитая не находятся.',
  ),
  columns: z.string().optional().openapi({
    description:
      'Колонки списка через запятую, как у выгрузки: значения полей основного контакта и организации сделки отдаются только для перечисленных — `contact.phone`, `contact.email`, `organization.address`, `organization.website`, `contact.custom.<код>`, `organization.custom.<код>` (свойства contactPhone, contactEmail, contactCustom, organizationAddress, organizationWebsite, organizationCustom). Остальные свойства сделки отдаются всегда. Незнакомая колонка — 400; поле, которого роль не видит (скрытая группа, архив, нет права смотреть контакты или организации), — 422 CUSTOM_FIELD_UNKNOWN. Сортировки по этим колонкам нет',
  }),
  include: z.enum(DEAL_INCLUDES).optional().openapi({
    description:
      '`contact` — у каждой сделки поле `contact`: основной контакт со всеми телефонами и email. Без параметра поля нет; другое значение — 400',
  }),
  sort: z.string().optional().openapi({
    description:
      '`поле:asc|desc`, по умолчанию `stageChangedAt:desc`. Поля: title, pipeline, stage, status, amount, currency, owner (имя ответственного), contact (имя основного контакта), organization, createdAt, updatedAt, stageChangedAt, wonAt, lostAt, lostReason, archivedAt, expectedCloseDate, nextTask (начало ближайшей задачи), doneTaskCount, openTaskCount, productCount, пользовательское поле `custom.<код>` (кроме «несколько вариантов»). Пустые значения — в конце при обоих направлениях, равные — по id; `next_cursor` действует только с той же сортировкой',
  }),
})

const NewContactSchema = z.record(z.string(), z.unknown()).openapi({
  description:
    'Новый контакт — как тело создания контакта: firstName (обязательно), lastName, language (uk | ru), phones, emails, organizationId, custom. Нужно право «контакты: создавать»',
  example: { firstName: 'Олена', lastName: 'Тестова', phones: ['+380670000001'] },
})

const CreateBodySchema = z.strictObject({
  title: Title,
  pipelineId: Id,
  stageId: Id.optional().openapi({ description: 'По умолчанию — первый этап воронки' }),
  contactId: Id.optional().openapi({
    description: 'Существующий контакт; или contactId, или contact',
  }),
  contact: NewContactSchema.optional(),
  organizationId: Id.nullable().optional(),
  amount: Amount.optional(),
  currency: Currency.optional().openapi({ description: 'По умолчанию EUR' }),
  ownerId: OwnerId.optional().openapi({
    description:
      'Ответственный; по умолчанию у ключа — общая очередь. Назначить кого-то — право «передача сделок»',
  }),
  expectedCloseDate: CloseDate.optional(),
  custom: Custom.optional(),
  labelIds: z
    .array(Id)
    .optional()
    .openapi({
      description: `Метки новой сделки — id из справочника \`GET /v1/deal-labels\`, не больше ${MAX_LABELS_PER_DEAL} (больше — 422 DEAL_LABEL_LIMIT_REACHED); повтор id считается один раз. Метки нет в справочнике проекта — 404 LABEL_NOT_FOUND, сделка не создаётся`,
    }),
})

const PatchBodySchema = z.strictObject({
  title: Title.optional(),
  amount: Amount.optional(),
  currency: Currency.optional(),
  expectedCloseDate: CloseDate.optional(),
  organizationId: Id.nullable().optional(),
  custom: Custom.optional(),
})

const CustomOnlySchema = z.strictObject({ custom: Custom.optional() })

// ---- Маршруты -------------------------------------------------------------------------------

const json = <T extends z.ZodType>(schema: T, example: unknown) => ({
  'application/json': { schema, example },
})

function body<T extends z.ZodType>(schema: T, example: unknown, required: boolean) {
  return { body: { required, content: json(schema, example) } }
}

const dealResponse = (description: string) => ({
  200: { description, content: json(DealSchema, DEAL_EXAMPLE) },
})

const OpenDealExistsSchema = ProblemSchema.extend({
  code: z.literal('OPEN_DEAL_EXISTS'),
  details: z
    .union([
      z.strictObject({
        dealId: Id.openapi({ description: 'Мешающая открытая сделка: она видна ключу' }),
      }),
      z.strictObject({
        managerName: z.string().openapi({
          description:
            'Имя ответственного мешающей сделки: она вне охвата чтения роли ключа, её id не отдаётся',
        }),
      }),
    ])
    .optional()
    .openapi({
      description:
        'Ровно одно из `dealId` и `managerName`. Нет вовсе — мешающую сделку закрыли, пока выполнялся запрос: его можно повторить с новым `Idempotency-Key` (с прежним вернётся сохранённый ответ 409)',
    }),
}).openapi('OpenDealExistsProblem', {
  description: 'У человека уже есть открытая сделка в этой воронке',
})

/** Ответ 409 действий, которые могли бы дать вторую открытую сделку (store.ts, openDealExists). */
const OPEN_DEAL_CONFLICT = {
  409: {
    description: `${ERROR_RESPONSES[409].description}. OPEN_DEAL_EXISTS — у человека уже есть открытая сделка в этой воронке: \`details.dealId\`, если она видна ключу, иначе только \`details.managerName\``,
    content: {
      [PROBLEM_CONTENT_TYPE]: {
        schema: z.union([OpenDealExistsSchema, ProblemSchema]),
        examples: {
          visible: {
            summary: 'Мешающая сделка видна ключу',
            value: {
              type: 'about:blank',
              title: 'Conflict',
              status: 409,
              code: 'OPEN_DEAL_EXISTS',
              details: { dealId: EXAMPLE_IDS.deal },
            },
          },
          outOfScope: {
            summary: 'Мешающая сделка вне охвата ключа',
            value: {
              type: 'about:blank',
              title: 'Conflict',
              status: 409,
              code: 'OPEN_DEAL_EXISTS',
              details: { managerName: 'Тестовий Менеджер' },
            },
          },
        },
      },
    },
  },
}

/** Действие над сделкой: POST /deals/{id}/<name>; ответ — сделка после действия. */
function action(
  name: string,
  summary: string,
  description: string,
  schema: z.ZodType,
  example: unknown,
  required: boolean,
  conflict: Partial<typeof OPEN_DEAL_CONFLICT> = {},
) {
  return keyRoute({
    method: 'post',
    path: `/{id}/${name}`,
    tags: ['Сделки'],
    summary,
    description,
    middleware: [edit],
    request: { params: IdParams, ...body(schema, example, required) },
    responses: { ...dealResponse('Сделка после действия'), ...conflict },
  })
}

export const listDealsRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: ['Сделки'],
  summary: 'Список сделок',
  description:
    'Сделки в охвате чтения роли ключа: охват «свои» или «команда» у ключа — только сделки общей очереди. Курсорная выдача. Сохранённый фильтр — `filter_id` (как `GET /v1/deals?filter_id=` Pipedrive): невидимый ключу — 404 FILTER_NOT_FOUND, другой сущности — 422 FILTER_TYPE_MISMATCH.\n\nОткрытая сделка контакта в воронке: `GET /v1/contacts?phone=` (или `email=`) → `GET /v1/deals?primary_contact=<id контакта>&pipeline=<id воронки>&status=open` — не больше одной строки: открытая сделка у человека в воронке одна (архивные не считаются). Пустая страница — открытой сделки нет или она вне охвата чтения роли ключа; во втором случае `POST /v1/deals` ответит 409 OPEN_DEAL_EXISTS с `details.managerName`.',
  middleware: [view],
  request: { query: ListQuerySchema },
  responses: {
    200: {
      description: 'Страница сделок',
      content: json(
        pageSchema(BoardDealSchema).extend({ unavailableConditions: UnavailableConditionsSchema }),
        { data: [BOARD_DEAL_EXAMPLE], next_cursor: null },
      ),
    },
  },
})

/** Параметры счётчика — те же, что у выдачи, без страницы, курсора, колонок и include. */
const CountQuerySchema = ListQuerySchema.omit({
  limit: true,
  cursor: true,
  columns: true,
  include: true,
})

const ListCountSchema = z
  .object({
    count: z.number().int().min(0).openapi({
      description: 'Число сделок выдачи; с `approximate: true` — нижняя граница: сделок не меньше',
    }),
    approximate: z.boolean().openapi({
      description:
        'true — сосчитать все сделки быстро не удалось: `count` равен 10 000, сделок не меньше. Обычно число точное (false) и выше 10 000',
    }),
    unavailableConditions: UnavailableConditionsSchema,
  })
  .openapi('DealCount')

export const countDealsRoute = keyRoute({
  method: 'get',
  path: '/count',
  tags: ['Сделки'],
  summary: 'Число сделок',
  description:
    'Сколько сделок вернёт `GET /v1/deals` с теми же параметрами: тот же охват чтения роли ключа, те же `status`, `archived`, `filter`, `filter_id` и `pipedrive_id` (невидимый ключу фильтр — 404 FILTER_NOT_FOUND, другой сущности — 422 FILTER_TYPE_MISMATCH). Число точное; если сосчитать все сделки быстро не удалось, `count` — 10 000 и `approximate: true`: сделок не меньше.',
  middleware: [view],
  request: { query: CountQuerySchema },
  responses: {
    200: {
      description: 'Число сделок',
      content: json(ListCountSchema, { count: 42, approximate: false }),
    },
  },
})

export const getDealRoute = keyRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Сделки'],
  summary: 'Сделка',
  description:
    'Сделка вне охвата чтения отвечает 404, как несуществующая. Сделка, слитая с другой, — 404 DEAL_MERGED: `details.merged_into_id` — оставшаяся сделка (последняя в цепочке слияний), если она видна ключу, иначе 404 DEAL_NOT_FOUND.',
  middleware: [view],
  request: { params: IdParams },
  responses: dealResponse('Сделка'),
})

export const createDealRoute = keyRoute({
  method: 'post',
  path: '/',
  tags: ['Сделки'],
  summary: 'Создать сделку',
  description:
    'Основной контакт — существующий (`contactId`) или новый (`contact`). У человека в воронке — одна открытая сделка: вторая — 409 OPEN_DEAL_EXISTS (`details.dealId`, если сделка видна ключу, иначе только `details.managerName`). Этап с обязательными полями — 422 STAGE_REQUIREMENTS_MISSING со списком в `errors`; значения передаются в `custom` того же запроса.',
  middleware: [create],
  request: body(
    CreateBodySchema,
    {
      title: DEAL_EXAMPLE.title,
      pipelineId: EXAMPLE_IDS.pipeline,
      contact: { firstName: 'Олена', lastName: 'Тестова', phones: ['+380670000001'] },
      amount: 12500,
      currency: 'UAH',
      custom: { dzherelo: 'Сайт' },
    },
    true,
  ),
  responses: {
    201: { description: 'Сделка создана', content: json(DealSchema, DEAL_EXAMPLE) },
    ...OPEN_DEAL_CONFLICT,
  },
})

export const patchDealRoute = keyRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Сделки'],
  summary: 'Изменить поля сделки',
  description:
    'Название, сумма, валюта, ожидаемая дата закрытия, организация, пользовательские поля. Этап, статус, ответственного и архив этот запрос не меняет (у них свои действия), сумма ничего не двигает.',
  middleware: [edit],
  request: {
    params: IdParams,
    ...body(PatchBodySchema, { amount: 14000, expectedCloseDate: '2026-12-15' }, true),
  },
  responses: dealResponse('Сделка после изменения'),
})

const LabelParams = IdParams.extend({
  labelId: z.string().openapi({
    param: { name: 'labelId', in: 'path' },
    format: 'uuid',
    example: EXAMPLE_IDS.label,
  }),
})

const LABEL_RULES = `Метка — из справочника \`GET /v1/deal-labels\` своего проекта, иначе 404 LABEL_NOT_FOUND. Право — «сделки: изменять» и сделка в охвате изменения роли ключа (вне охвата чтения — 404). Изменение видно в истории сделки (поле \`labels\`) и сдвигает «Час оновлення»; набор меток не заменяется — только эта метка.`

export const putDealLabelRoute = keyRoute({
  method: 'put',
  path: '/{id}/labels/{labelId}',
  tags: ['Сделки'],
  summary: 'Поставить метку',
  description: `Ставит сделке одну метку, остальные не трогает. Уже стоит — тот же ответ, без записи в историю. У сделки уже ${MAX_LABELS_PER_DEAL} меток — 422 DEAL_LABEL_LIMIT_REACHED. ${LABEL_RULES}`,
  middleware: [edit],
  request: { params: LabelParams },
  responses: dealResponse('Сделка с меткой'),
})

export const deleteDealLabelRoute = keyRoute({
  method: 'delete',
  path: '/{id}/labels/{labelId}',
  tags: ['Сделки'],
  summary: 'Снять метку',
  description: `Снимает со сделки одну метку, остальные не трогает. Не стояла — 200 с той же сделкой, без записи в историю. ${LABEL_RULES}`,
  middleware: [edit],
  request: { params: LabelParams },
  responses: dealResponse('Сделка без метки'),
})

export const stageRoute = action(
  'stage',
  'Сменить этап',
  'Этап своей воронки. Статус и сумма не меняются. Этап с обязательными полями — 422 STAGE_REQUIREMENTS_MISSING со списком в `errors`, сделка остаётся на месте.',
  z.strictObject({ stageId: Id, custom: Custom.optional() }),
  { stageId: EXAMPLE_IDS.nextStage, custom: { byudzhet: '15 000' } },
  true,
)

export const ownerRoute = action(
  'owner',
  'Сменить ответственного',
  'Назначить, сменить или снять (null — общая очередь) ответственного ключом — только с правом «передача сделок», в том числе на сделке общей очереди. Без этого права свою сделку другому участнику передаёт только пользователь, который за неё отвечает; у ключа своих сделок нет. Ответственный — действующий участник проекта, иначе 422 OWNER_NOT_MEMBER.',
  z.strictObject({ ownerId: OwnerId }),
  { ownerId: EXAMPLE_IDS.owner },
  true,
)

export const winRoute = action(
  'win',
  'Выиграть',
  'Статус won; этап не меняется. Обязательные поля «при выигрыше» и «с этапа» — 422 со списком в `errors`.',
  CustomOnlySchema,
  { custom: { nomer_dohovoru: 'Д-0001' } },
  false,
)

export const loseRoute = action(
  'lose',
  'Проиграть',
  'Причина обязательна, ровно одна: из справочника своего проекта, не архивная (`lostReasonId`), или свободным вводом (`lostReasonText`). Ни одной — 422 LOST_REASON_REQUIRED, обе — 422 LOST_REASON_CONFLICT. Комментарий `lostComment` необязателен; не прислан — у проигранной сделки остаётся прежний. Проигранной сделке можно сменить причину и комментарий: новая причина заменяет прежнюю. Этап не меняется. Открыть заново и выиграть очищают причину и комментарий.',
  z.strictObject({
    lostReasonId: Id.nullable().optional().openapi({
      description:
        'Причина из справочника проекта; вместе с `lostReasonText` — 422 LOST_REASON_CONFLICT',
    }),
    lostReasonText: z
      .string()
      .trim()
      .max(MAX_LOST_REASON_TEXT_LENGTH)
      .nullable()
      .optional()
      .openapi({
        description: `Причина свободным вводом, до ${MAX_LOST_REASON_TEXT_LENGTH} символов без пробелов по краям (они обрезаются); пустая — 400 INVALID_DEAL`,
      }),
    lostComment: z
      .string()
      .trim()
      .max(MAX_LOST_COMMENT_LENGTH)
      .nullable()
      .optional()
      .openapi({
        description: `Комментарий к проигрышу, до ${MAX_LOST_COMMENT_LENGTH} символов без пробелов по краям (они обрезаются); null или пустая строка — убрать`,
      }),
  }),
  { lostReasonId: EXAMPLE_IDS.lostReason, lostComment: 'Обрали курс у конкурента' },
  true,
)

export const reopenRoute = action(
  'reopen',
  'Открыть заново',
  'Статус open, причина (из справочника или свободная) и комментарий проигрыша снимаются; этап не меняется. Вторая открытая сделка человека в воронке — 409 OPEN_DEAL_EXISTS.',
  z.strictObject({}),
  {},
  false,
  OPEN_DEAL_CONFLICT,
)

export const archiveRoute = action(
  'archive',
  'В архив',
  'Отметка архива; статус и этап не меняются.',
  z.strictObject({}),
  {},
  false,
)

export const unarchiveRoute = action(
  'unarchive',
  'Из архива',
  'Снимает отметку архива. Вторая открытая сделка человека в воронке — 409 OPEN_DEAL_EXISTS.',
  z.strictObject({}),
  {},
  false,
  OPEN_DEAL_CONFLICT,
)

export const moveRoute = action(
  'move',
  'Перенести в другую воронку',
  'Воронка своего проекта, её этап (по умолчанию первый). Обязательные поля этапа — 422 со списком в `errors`; вторая открытая сделка человека в новой воронке — 409 OPEN_DEAL_EXISTS.',
  z.strictObject({ pipelineId: Id, stageId: Id.optional(), custom: Custom.optional() }),
  { pipelineId: EXAMPLE_IDS.otherPipeline },
  true,
  OPEN_DEAL_CONFLICT,
)
