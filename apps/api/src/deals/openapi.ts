import {
  DEAL_COPY_PARTS,
  MAX_LABELS_PER_DEAL,
  MAX_LINE_COMMENT_LENGTH,
  MAX_NEW_DEAL_LINES,
  MAX_NEW_DEAL_PARTICIPANTS,
  NEXT_TASK_STATES,
} from '@alpi/shared'
import type { Hook } from '@hono/zod-openapi'
import { z } from '@hono/zod-openapi'
import { fail, refuse } from '../contacts/http.ts'
import {
  PipedriveIdOut,
  PipedriveIdQuery,
  UnavailableConditionsSchema,
} from '../contacts/openapi.ts'
import { currencyCode } from '../currencies/openapi.ts'
import { requirePermission } from '../middleware/permissions.ts'
import { keyRoute, PageQuerySchema, pageSchema, pathParams } from '../openapi/openapi.ts'
import { ARCHIVED_FILTERS, DEAL_INCLUDES, STATUS_FILTERS } from './board.ts'
import { DiscountTypeSchema, NewLineSchema, TaxMethodSchema } from './line-schema.ts'
import {
  DATE,
  DEAL_STATUSES,
  MAX_AMOUNT,
  MAX_LOST_COMMENT_LENGTH,
  MAX_LOST_REASON_TEXT_LENGTH,
  MAX_ROLE_LENGTH,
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

/**
 * Наибольшее тело создания сделки (app.ts): MAX_NEW_DEAL_LINES строк с самыми длинными примечаниями,
 * записанными в JSON как `\uXXXX` (6 байт на букву), до 500 байт на остальные поля строки; столько же
 * участников с самой длинной ролью, до 100 байт на остальное; и ещё 100 КБ на саму сделку, как у
 * обычного запроса (app.ts, MAX_BODY_BYTES).
 */
export const MAX_NEW_DEAL_BODY_BYTES =
  MAX_NEW_DEAL_LINES * (MAX_LINE_COMMENT_LENGTH * 6 + 500) +
  MAX_NEW_DEAL_PARTICIPANTS * (MAX_ROLE_LENGTH * 6 + 100) +
  100 * 1024

/** Создание сделки — единственный её запрос, который несёт сразу много строк товаров (app.ts). */
export const isDealCreate = (method: string, path: string): boolean =>
  method === 'POST' && path === '/v1/deals'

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
  participant: '4b9d1f7e-2a6c-4e3b-8f5d-0c7a9e2b6d18',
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
  expectedCloseDate: '2026-12-01',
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
const Currency = currencyCode('Валюта сделки')
const CURRENCY_RULES =
  'Валюты нет в списке проекта — 400 INVALID_DEAL, она в архиве — 422 CURRENCY_ARCHIVED'
const Title = z.string().trim().min(1).max(MAX_TITLE_LENGTH)
const AMOUNT_NUMBER =
  'Сумма сделки числом JSON (например `1500.5`), не больше двух знаков после запятой. Строка, даже `"1500.00"`, не принимается — 400.'
const Amount = z.number().min(0).max(MAX_AMOUNT)
const CloseDate = z.string().regex(DATE).nullable().openapi({
  format: 'date',
  description: 'Ожидаемая дата закрытия (YYYY-MM-DD, год от 1800 до 2999); null — снять',
})
/** Дата сделки в запросе: разбор и границы — deals/dates.ts. */
const Moment = (what: string) =>
  z.string().openapi({
    format: 'date-time',
    description: `${what} — ISO 8601 с часовым поясом, например \`2026-12-23T14:30:00+02:00\`; без пояса, null или год вне 1800–2999 — 400 INVALID_DEAL, позже «сейчас» (запас 5 минут) — 422 DEAL_DATE_IN_FUTURE`,
  })
const CreatedAt = Moment('Дата создания')
const WonAt = Moment('Дата выигрыша')
const LostAt = Moment('Дата проигрыша')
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
    'Причина проигрыша свободным вводом, до 200 символов («Інша причина: …»). У проигранной сделки не больше одного из `lostReasonId` и `lostReasonText`: оба null — причина не указана; у открытой и выигранной оба null',
})

const LostComment = z.string().nullable().openapi({
  description: 'Комментарий к проигрышу, до 2000 символов; у открытой и выигранной — null',
})

/** Предупреждения ответа об ответственном (contacts/owner.ts, deals/owner-access.ts). */
const DealWarningsOut = z
  .array(z.enum(['OWNER_DISABLED', 'OWNER_PIPELINE_HIDDEN']))
  .optional()
  .openapi({
    description:
      'Только в ответе на создание и смену ответственного. OWNER_DISABLED — участник из `ownerId` отключён, сделка создана ключом без ответственного. OWNER_PIPELINE_HIDDEN — роли ответственного закрыта воронка сделки: он назначен, но сделки не увидит',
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
    warnings: DealWarningsOut,
    primaryContactId: Id.nullable().openapi({
      description: 'Основной контакт; null — у сделки нет контакта',
    }),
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
        discount: z.number().openapi({
          description: 'Скидка: процент или сумма в валюте сделки, по `discountType`; 0 — нет',
        }),
        discountType: DiscountTypeSchema,
        tax: z.number().openapi({ description: 'Ставка налога в процентах; 0 — нет' }),
        taxMethod: TaxMethodSchema,
        comment: z.string().nullable().openapi({ description: 'Примечание строки' }),
        total: z.number().openapi({
          description:
            'Сумма строки: цена × количество, минус скидка, плюс налог при `taxMethod: exclusive`; округлена до копейки',
        }),
        createdAt: IsoTime.openapi({
          description:
            'Когда строку добавили; у брони это и есть дата брони. Изменение строки его не сдвигает',
        }),
      }),
    ),
    productsTotal: z.number().openapi({
      description: 'Сумма `total` всех строк, со скидками и налогом; `amount` она не меняет',
    }),
    custom: z.record(z.string(), z.unknown()).openapi({
      description: 'Значения пользовательских полей по коду; полей скрытых групп нет',
    }),
    labelIds: LabelIds,
    pipedriveId: PipedriveIdOut,
  })
  .openapi('Deal')

/** Новая сделка из другой — копия или допродажа (тикет crm-deals/32). */
const CopiedDealSchema = DealSchema.extend({
  notCopied: z.array(z.enum(DEAL_COPY_PARTS)).openapi({
    description:
      'Чего в новую сделку не попало, видом данных — без названий и значений; пусто — попало всё. `pipeline`, `stage` — прежняя воронка в архиве или этап удалён, сделка стоит на другом месте; `contact`, `organization`, `participants` — запись в корзине или вне прав; `owner` — прежнего ответственного поставить нельзя, сделка на вас, у ключа — в общей очереди; `products` — товар в архиве или нет права «сделки: изменять»; `fields` — поля, которых роль не видит или не меняет, архивные или меняющие тип; `fieldValues` — архивные варианты и отключённые участники',
  }),
}).openapi('CopiedDeal')

const COPIED_DEAL_EXAMPLE = { ...DEAL_EXAMPLE, notCopied: [] }

const NextTaskSchema = z
  .object({
    state: z.enum(NEXT_TASK_STATES).openapi({
      description:
        'none — задач нет; undated — открытые задачи есть, но все без даты; future — ближайшая позже сегодня; today — сегодня, время не прошло (или задача на день); overdue — просрочена. «Сегодня» у ключа — в часовом поясе проекта, у человека — в его личном, если он выбран',
    }),
    taskId: Id.optional().openapi({ description: 'Нет, если задача вне охвата задач роли' }),
    startDate: z.string().nullable().optional().openapi({
      format: 'date',
      description: 'null — задача без даты (`state` — undated)',
    }),
    startTime: z.string().nullable().optional().openapi({
      description: 'HH:MM в часовом поясе проекта; null — задача на день или без даты',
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
    primaryContactId: Id.nullable().openapi({
      description: 'Основной контакт; null — у сделки нет контакта',
    }),
    contactName: z.string().nullable().openapi({
      description:
        'Имя и фамилия основного контакта; у контакта в корзине имя, в котором есть телефон или email, — «Без імені». null — у сделки нет контакта (`primaryContactId` тоже null) или контакт вне охвата контактов роли',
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
    expectedCloseDate: z.string().nullable().openapi({
      format: 'date',
      description: 'Ожидаемая дата закрытия, ГГГГ-ММ-ДД; null — не указана',
    }),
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
    productSummary: z
      .object({
        names: z.array(z.string()).openapi({
          description: 'Названия товаров по порядку строк, без повторов',
        }),
        lines: z.number().int().min(0).openapi({ description: 'Число строк товаров' }),
      })
      .optional()
      .openapi({
        description:
          'Колонка `products`: товары сделки. Есть, только когда колонка в `columns`; товаров нет — `names` пуст, `lines` 0',
      }),
    lastRegistration: z.record(z.string(), z.string().nullable()).nullable().optional().openapi({
      description:
        'Колонки `registration.<поле>`: запрошенные поля последней заявки сделки (webinar, utmSource, utmMedium, utmCampaign, utmContent, utmTerm). Есть, когда запрошена хоть одна; null — заявок нет',
    }),
    contact: z
      .object({
        id: Id,
        name: z.string(),
        phones: z.array(
          z.object({
            phone: z.string().openapi({
              description:
                'Как введён: может быть без «+» и кода страны; один номер бывает у нескольких клиентов',
            }),
            isPrimary: z.boolean(),
          }),
        ),
        emails: z.array(z.object({ email: z.string(), isPrimary: z.boolean() })),
      })
      .nullable()
      .optional()
      .openapi({
        description:
          'Основной контакт сделки со всеми телефонами и email, основные — первыми. Есть, только с `include=contact`; null — у сделки нет контакта, у роли нет права смотреть контакты, контакт вне её охвата контактов, в корзине или слит с другим',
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
      'Фильтр JSON: `{"and": [{"field": "amount", "op": "gte", "value": 1000}]}`; пользовательские поля — `custom.<код>`. Значения me у ключа нет — 400. Поле lostReason — причина из справочника (`lostReasonId`): сделку, проигранную со свободной причиной (`lostReasonText`), не находит ни одно значение справочника, и условие «пусто» (empty) её тоже не находит. «Пусто» — причины нет: проигранные без причины и все открытые и выигранные, поэтому добавляйте условие `status`. Поля `contact.phone` («contains» — номер или его часть, важны только цифры) и `contact.email` («contains», «eq») смотрят все номера и адреса основного контакта; контакт в корзине или вне охвата контактов роли им не отвечает. `registration.webinar`, `registration.utmContent`, `registration.utmTerm` смотрят любую заявку сделки. У всех этих полей есть «empty» и «not_empty»',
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
      'Колонки списка через запятую, как у выгрузки: значения полей основного контакта и организации сделки отдаются только для перечисленных — `contact.phone`, `contact.email`, `organization.address`, `organization.website`, `contact.custom.<код>`, `organization.custom.<код>` (свойства contactPhone, contactEmail, contactCustom, organizationAddress, organizationWebsite, organizationCustom). Так же, только для перечисленных, — товары `products` (productSummary) и последняя заявка `registration.webinar`, `registration.utmSource`, `registration.utmMedium`, `registration.utmCampaign`, `registration.utmContent`, `registration.utmTerm` (lastRegistration). Остальные свойства сделки отдаются всегда. Незнакомая колонка — 400 с её названием; поле, которого роль не видит (скрытая группа, архив, нет права смотреть контакты или организации), — 422 CUSTOM_FIELD_UNKNOWN. Сортировки по этим колонкам нет',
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
    'Новый контакт — как тело создания контакта: firstName (обязательно), lastName, jobTitle, birthday (`ГГГГ-ММ-ДД`), language (код из `GET /v1/contact-languages`), phones, emails, organizationId (организация сделки сама контакту не ставится), custom. Телефон, который есть у другого клиента, созданию не мешает. Нужно право «контакты: создавать»',
  example: { firstName: 'Олена', lastName: 'Тестова', phones: ['+380670000001'] },
})

/** Причина и комментарий проигрыша в запросе — «проиграть» и создание проигранной. */
const LOSS_FIELDS = {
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
}

/** Отказ действий с `fill`: он держит контакт и сделку вместе (deals.ts, filling). */
const FILL_BUSY =
  'Сделку или её контакт из `fill` всё время меняет кто-то ещё — 503 RECORDS_BUSY: не изменилось ничего, повторите запрос с тем же Idempotency-Key.'

const Role = z.string().max(MAX_ROLE_LENGTH).nullable().openapi({
  description: 'Кем приходится сделке; null — не указано',
})

/** Участник в запросе: добавление к сделке и создание сделки с участниками. */
const ParticipantSchema = z.strictObject({ contactId: Id, role: Role.optional() })

/** Поле основного контакта или организации в `fill`. */
const recordField = (description: string) => z.string().optional().openapi({ description })

/** Поля, которые бывают обязательными на этапе (тикеты crm-fields/11 и 12), вместе с действием. */
const Fill = z
  .strictObject({
    amount: Amount.nullable()
      .optional()
      .openapi({
        description: `${AMOUNT_NUMBER} 0 — тоже заполненная сумма. null — сумма не указана: поле не заполняется, прежняя сумма остаётся`,
      }),
    expectedCloseDate: z.string().optional().openapi({ format: 'date' }),
    organizationId: Id.optional(),
    primaryContactId: Id.optional(),
    ownerId: z.string().optional().openapi({
      description:
        'Права — как у действия «сменить ответственного», предупреждение в `warnings` тоже',
    }),
    products: z.array(NewLineSchema).max(MAX_NEW_DEAL_LINES).optional().openapi({
      description: 'Новые строки товаров; прежние остаются',
    }),
    contactPhone: z.string().optional().openapi({
      description:
        'Телефон основному контакту сделки, к имеющимся; нужно право «контакты: изменять»',
    }),
    contactEmail: z.string().optional().openapi({
      description: 'Email основному контакту сделки, к имеющимся; то же право',
    }),
    labels: z.array(Id).optional().openapi({
      description: 'id меток, которые добавляются к имеющимся',
    }),
    participants: z.array(ParticipantSchema).max(MAX_NEW_DEAL_PARTICIPANTS).optional().openapi({
      description:
        'Участники, которые добавляются к имеющимся; права — как у `POST …/participants`',
    }),
    contactLastName: recordField('Фамилия основного контакта; право «контакты: изменять»'),
    contactJobTitle: recordField('Должность основного контакта'),
    contactBirthday: recordField('День рождения основного контакта, `ГГГГ-ММ-ДД`'),
    contactLanguage: recordField('Язык основного контакта — код из `GET /v1/contact-languages`'),
    contactOrganizationId: Id.optional().openapi({
      description: 'Организация основного контакта (не сделки)',
    }),
    contactOwnerId: recordField('Владелец основного контакта — участник проекта'),
    contactCustom: Custom.optional().openapi({
      description: 'Свои поля основного контакта: «код → значение»',
    }),
    organizationAddress: recordField('Адрес организации сделки; право «организации: изменять»'),
    organizationWebsite: recordField('Сайт организации сделки'),
    organizationOwnerId: recordField('Владелец организации сделки — участник проекта'),
    organizationCustom: Custom.optional().openapi({
      description: 'Свои поля организации сделки: «код → значение»',
    }),
  })
  .openapi({
    description:
      'Поля, которых требует этап, кроме своих полей сделки, — под теми же именами, что в `errors[].field`: поля сделки, её метки и участники, поля основного контакта и организации. Пишутся вместе с действием: отказ любой части не меняет ничего. Снять ими значение нельзя: null или пустое — 400, у `amount` null — как не переданное поле',
  })

const CreateBodySchema = z.strictObject({
  title: Title,
  pipelineId: Id,
  stageId: Id.optional().openapi({ description: 'По умолчанию — первый этап воронки' }),
  contactId: Id.nullable().optional().openapi({
    description:
      'Существующий контакт; или contactId, или contact. Ни того, ни другого (или null) — сделка без контакта',
  }),
  contact: NewContactSchema.optional(),
  organizationId: Id.nullable().optional(),
  amount: Amount.nullable()
    .optional()
    .openapi({
      description: `${AMOUNT_NUMBER} Не передана или null — не указана: в ответе 0, но обязательную на этапе сумму она не заполняет; 0 — заполняет`,
    }),
  currency: currencyCode(
    `Валюта сделки; без неё — валюта проекта по умолчанию. ${CURRENCY_RULES}`,
  ).optional(),
  ownerId: OwnerId.optional().openapi({
    description:
      'Ответственный; по умолчанию у ключа — общая очередь. Назначить кого-то — право «передача сделок». Участник отключён — сделка создаётся в общей очереди, в ответе `warnings: ["OWNER_DISABLED"]`; роли участника закрыта эта воронка — он назначен, в ответе `warnings: ["OWNER_PIPELINE_HIDDEN"]`; не участник проекта — 422 OWNER_NOT_MEMBER',
  }),
  expectedCloseDate: CloseDate.optional(),
  custom: Custom.optional(),
  labelIds: z
    .array(Id)
    .optional()
    .openapi({
      description: `Метки новой сделки — id из справочника \`GET /v1/deal-labels\`, не больше ${MAX_LABELS_PER_DEAL} (больше — 422 DEAL_LABEL_LIMIT_REACHED); повтор id считается один раз. Метки нет в справочнике проекта — 404 LABEL_NOT_FOUND, сделка не создаётся`,
    }),
  products: z
    .array(NewLineSchema)
    .max(MAX_NEW_DEAL_LINES)
    .optional()
    .openapi({
      description: `Строки товаров по порядку, не больше ${MAX_NEW_DEAL_LINES}; поля и проверки — как у \`POST /v1/deals/{id}/products\`, \`amount\` они не меняют. Не подошла одна — сделка не создаётся, \`errors[].field\` называет строку (с нуля) и поле: \`products.1.discount\``,
    }),
  participants: z
    .array(ParticipantSchema)
    .max(MAX_NEW_DEAL_PARTICIPANTS)
    .optional()
    .openapi({
      description: `Участники по порядку, не больше ${MAX_NEW_DEAL_PARTICIPANTS}; права и проверки — как у \`POST /v1/deals/{id}/participants\`: контакт вне охвата чтения или другого проекта — 404 CONTACT_NOT_FOUND, контакт, который видно, но нельзя менять, — 403 PERMISSION_DENIED, основной контакт этой же сделки — 409 CONTACT_IS_PRIMARY, один контакт дважды — 409 PARTICIPANT_EXISTS. Не подошёл один — сделка не создаётся, \`errors[].field\` называет его (с нуля): \`participants.1.contactId\``,
    }),
  createdAt: CreatedAt.optional(),
  status: z.enum(DEAL_STATUSES).optional().openapi({
    description:
      'По умолчанию open. won или lost — сделка создаётся и сразу выигрывается или проигрывается, с теми же проверками, что у действий',
  }),
  wonAt: WonAt.optional(),
  lostAt: LostAt.optional(),
  ...LOSS_FIELDS,
})

const PatchBodySchema = z.strictObject({
  title: Title.optional(),
  amount: Amount.nullable()
    .optional()
    .openapi({
      description: `${AMOUNT_NUMBER} null — стереть: в ответе 0, и обязательная на этапе сумма снова не заполнена; 0 — указанный ноль, он её заполняет`,
    }),
  currency: currencyCode(
    `Валюта сделки. ${CURRENCY_RULES}; нынешнюю валюту сделки, даже архивную, прислать можно`,
  ).optional(),
  expectedCloseDate: CloseDate.optional(),
  organizationId: Id.nullable().optional(),
  primaryContactId: Id.nullable().optional().openapi({
    description: 'Основной контакт; null — убрать контакт из сделки',
  }),
  createdAt: CreatedAt.optional(),
  wonAt: WonAt.optional(),
  lostAt: LostAt.optional(),
  custom: Custom.optional(),
})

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

/** Действие над сделкой: POST /deals/{id}/<name>; ответ — сделка после действия. */
function action(
  name: string,
  summary: string,
  description: string,
  schema: z.ZodType,
  example: unknown,
  required: boolean,
) {
  return keyRoute({
    method: 'post',
    path: `/{id}/${name}`,
    tags: ['Сделки'],
    summary,
    description,
    middleware: [edit],
    request: { params: IdParams, ...body(schema, example, required) },
    responses: dealResponse('Сделка после действия'),
  })
}

export const listDealsRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: ['Сделки'],
  summary: 'Список сделок',
  description:
    'Сделки в охвате чтения роли ключа: охват «свои» или «команда» у ключа — только сделки общей очереди. Курсорная выдача. Сохранённый фильтр — `filter_id` (как `GET /v1/deals?filter_id=` Pipedrive): невидимый ключу — 404 FILTER_NOT_FOUND, другой сущности — 422 FILTER_TYPE_MISMATCH.\n\nОткрытые сделки контакта в воронке: `GET /v1/contacts?phone=` (или `email=`) → `GET /v1/deals?primary_contact=<id контакта>&pipeline=<id воронки>&status=open&sort=updatedAt:desc` — их бывает несколько (архивные не считаются), первая — последняя изменённая: в неё же кладёт заявку приём регистраций, если источник настроен «в открытую сделку» (источник «всегда новая сделка» открытые не ищет). Нужна сделка по другому признаку — выбирайте среди строк ответа (название, этап, поля). Без `sort` порядок другой: сначала те, что позже перешли на этап. Пустая страница — открытых сделок нет или они вне охвата чтения роли ключа; `POST /v1/deals` этого не различит и создаст ещё одну.',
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
    'Обязательны название и воронка. Основной контакт — существующий (`contactId`), новый (`contact`) или никакого: сделка бывает на компанию (`organizationId`) или только с названием. У контакта может быть несколько открытых сделок в одной воронке: запрос всегда создаёт новую и об уже открытых не предупреждает — нужна прежняя, сначала найдите её через `GET /v1/deals?primary_contact=`. Этап с обязательными полями — 422 STAGE_REQUIREMENTS_MISSING со списком в `errors`; значения передаются в том же запросе: свои поля — в `custom`, системные — в полях тела (`contactPhone` и `contactEmail` — телефон и email основного контакта). Сделку можно создать задним числом (`createdAt`) и сразу закрытой (`status` won или lost): `wonAt` и `lostAt` — дата, без неё — сейчас; дата не того статуса — 422 DEAL_DATE_STATUS_MISMATCH, причина не у проигранной — 400. Проверки те же, что у «выиграть» и «проиграть», события — deal.created, затем deal.won или deal.lost. Сделка, новый контакт, строки товаров (`products`) и участники (`participants`) пишутся вместе: не прошла одна часть — не создано ничего. Отдельного deal.updated об участниках новой сделки нет, и в теле deal.created их нет: прочитайте сделку по deal.created. С участниками сделка держит несколько контактов сразу: их всё время меняет кто-то ещё — 503 RECORDS_BUSY, не создано ничего, повторите запрос с тем же Idempotency-Key. Для `createdAt`, закрытого статуса, `products` и `participants` нужно и право «сделки: изменять».',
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
  },
})

export const patchDealRoute = keyRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Сделки'],
  summary: 'Изменить поля сделки',
  description:
    'Название, сумма, валюта, ожидаемая дата закрытия, организация, основной контакт, даты создания, выигрыша и проигрыша, пользовательские поля. Контакт ставится из охвата изменения контактов роли (вне охвата чтения — 404 CONTACT_NOT_FOUND) и не может быть уже участником сделки (409 CONTACT_IS_PARTICIPANT); `primaryContactId: null` убирает его из сделки, сам контакт остаётся. Даты: `createdAt` — у любой сделки, `wonAt` — у выигранной, `lostAt` — у проигранной (иначе 422 DEAL_DATE_STATUS_MISMATCH); очистить их нельзя, правка даты даёт событие deal.updated, а не второй выигрыш или проигрыш, дни на этапах не меняет. Этап, статус, ответственного и архив этот запрос не меняет (у них свои действия), сумма ничего не двигает. `amount: null` стирает сумму; обязательные поля проверяет только переход, поэтому стереть её можно и на этапе, где она обязательна.',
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
  `Этап своей воронки. Статус не меняется, сумма — только из \`fill\`. Этап с обязательными полями — 422 STAGE_REQUIREMENTS_MISSING со списком в \`errors\`, сделка остаётся на месте. Недостающее передаётся тем же запросом: свои поля — в \`custom\` (\`errors[].field\` — \`custom.<код>\`), остальные — в \`fill\` (\`errors[].field\` — имя поля, например \`amount\`; своё поле контакта — \`contactCustom.<код>\`). ${FILL_BUSY}`,
  z.strictObject({ stageId: Id, custom: Custom.optional(), fill: Fill.optional() }),
  { stageId: EXAMPLE_IDS.nextStage, custom: { byudzhet: '15 000' } },
  true,
)

export const ownerRoute = action(
  'owner',
  'Сменить ответственного',
  'Назначить, сменить или снять (null — общая очередь) ответственного ключом — только с правом «передача сделок», в том числе на сделке общей очереди. Без этого права свою сделку другому участнику передаёт только пользователь, который за неё отвечает; у ключа своих сделок нет. Ответственный — действующий участник проекта, иначе 422 OWNER_NOT_MEMBER. Роли участника закрыта воронка сделки — он назначен, но сделки не увидит; в ответе `warnings: ["OWNER_PIPELINE_HIDDEN"]`. Сделку или её задачи всё время меняет кто-то ещё — 503 RECORDS_BUSY: не изменилось ничего, повторите запрос с тем же Idempotency-Key.',
  z.strictObject({ ownerId: OwnerId }),
  { ownerId: EXAMPLE_IDS.owner },
  true,
)

export const winRoute = action(
  'win',
  'Выиграть',
  `Статус won; этап не меняется. Обязательные поля «при выигрыше» и «с этапа» — 422 со списком в \`errors\`; недостающее — в \`custom\` и \`fill\`, как у смены этапа. \`wonAt\` — дата выигрыша, без неё — сейчас; у уже выигранной меняется только она. ${FILL_BUSY}`,
  z.strictObject({ custom: Custom.optional(), fill: Fill.optional(), wonAt: WonAt.optional() }),
  { custom: { nomer_dohovoru: 'Д-0001' }, wonAt: '2026-11-20T12:30:00+02:00' },
  false,
)

export const loseRoute = action(
  'lose',
  'Проиграть',
  'Причина необязательна: из справочника своего проекта, не архивная (`lostReasonId`), или свободным вводом (`lostReasonText`); обе — 422 LOST_REASON_CONFLICT. Проект может требовать причину (настройка в CRM, «Причины проигрыша»): тогда без неё — 422 LOST_REASON_REQUIRED; на уже проигранные без причины сделки требование не действует. Комментарий `lostComment` необязателен. Проигранной сделке можно сменить причину и комментарий: новая причина заменяет прежнюю, непереданное остаётся прежним, null снимает. `lostAt` — дата проигрыша, без неё — сейчас, а у уже проигранной — прежняя. Этап не меняется. Открыть заново и выиграть очищают причину и комментарий.',
  z.strictObject({ ...LOSS_FIELDS, lostAt: LostAt.optional() }),
  { lostReasonId: EXAMPLE_IDS.lostReason, lostComment: 'Обрали курс у конкурента' },
  false,
)

export const reopenRoute = action(
  'reopen',
  'Открыть заново',
  'Статус open, причина (из справочника или свободная) и комментарий проигрыша снимаются; этап не меняется.',
  z.strictObject({}),
  {},
  false,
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
  'Снимает отметку архива.',
  z.strictObject({}),
  {},
  false,
)

export const moveRoute = action(
  'move',
  'Перенести в другую воронку',
  `Воронка своего проекта, её этап (по умолчанию первый). Обязательные поля этапа — 422 со списком в \`errors\`; недостающее — в \`custom\` и \`fill\`, как у смены этапа. ${FILL_BUSY}`,
  z.strictObject({
    pipelineId: Id,
    stageId: Id.optional(),
    custom: Custom.optional(),
    fill: Fill.optional(),
  }),
  { pipelineId: EXAMPLE_IDS.otherPipeline },
  true,
)

export const upsellRoute = keyRoute({
  method: 'post',
  path: '/{id}/upsell',
  tags: ['Сделки'],
  summary: 'Создать допродажу',
  description: `Новая открытая сделка из любой — открытой, выигранной или проигранной: те же контакт и организация, воронка допродаж проекта (или \`pipelineId\`), её первый этап (или \`stageId\`), название по умолчанию — имя клиента и «допродаж». \`withProducts: true\` переносит строки товаров со скидкой, налогом и примечанием, валюта новой сделки тогда — как у исходной; нужно ещё право «сделки: изменять». Право — «сделки: создавать» и исходная сделка в охвате чтения; её контакт — в охвате изменения контактов, иначе 404 \`CONTACT_NOT_FOUND\` или 403. Организация в корзине — сделка создаётся без неё, это названо в \`notCopied\`. Сумма новой сделки — 0, если её нет в \`fill\`. Обязательные поля её этапа — в \`custom\` и \`fill\`, как у смены этапа. Исходная сделка не меняется. Созданная ключом — без ответственного, в общей очереди. Воронки допродаж нет — 422 \`UPSELL_PIPELINE_MISSING\`. ${FILL_BUSY}`,
  middleware: [create],
  request: {
    params: IdParams,
    ...body(
      z.strictObject({
        pipelineId: Id.optional(),
        stageId: Id.optional(),
        title: Title.optional(),
        custom: Custom.optional(),
        fill: Fill.optional(),
        withProducts: z.boolean().optional().openapi({
          description: 'Перенести строки товаров исходной сделки; по умолчанию — нет',
        }),
      }),
      { title: 'Літній табір — Тестова Олена', withProducts: true },
      false,
    ),
  },
  responses: {
    201: {
      description: 'Сделка создана',
      content: json(CopiedDealSchema, { ...COPIED_DEAL_EXAMPLE, amount: 0 }),
    },
  },
})

export const duplicateRoute = keyRoute({
  method: 'post',
  path: '/{id}/duplicate',
  tags: ['Сделки'],
  summary: 'Скопировать сделку',
  description:
    'Новая открытая сделка с теми же названием, контактом, организацией, участниками, ответственным, суммой, валютой, ожидаемой датой закрытия, своими полями, метками, товарами, воронкой и этапом. Заметки, файлы, задачи, заявки, просмотры вебинаров, история, итог и связь с Pipedrive не копируются. Право «сделки: создавать» и сделка в охвате чтения; участники и товары — ещё и «сделки: изменять», контакт и участники — из охвата изменения контактов. Чего ключ поставить не может, того в копии нет — это названо в `notCopied`. Обязательные поля этапа копию не останавливают. Исходная сделка не меняется.',
  middleware: [create],
  request: { params: IdParams, ...body(z.strictObject({}), {}, false) },
  responses: {
    201: { description: 'Копия создана', content: json(CopiedDealSchema, COPIED_DEAL_EXAMPLE) },
  },
})

export const trashDealRoute = keyRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Сделки'],
  summary: 'Убрать сделку в корзину',
  description:
    'Право «сделки: удалять» и сделка в охвате изменения. Контакт и организация остаются. Из корзины сделку возвращает `…/restore`; через 30 дней корзина стирает её.',
  middleware: [requirePermission('deals', 'delete')],
  request: { params: IdParams },
  responses: { 204: { description: 'Сделка в корзине' } },
})

export const restoreDealRoute = keyRoute({
  method: 'post',
  path: '/{id}/restore',
  tags: ['Сделки'],
  summary: 'Вернуть сделку из корзины',
  description:
    'Право «корзина: изменять» и сделка в охвате изменения. Основной контакт в корзине — 409 `CONTACT_IN_TRASH`: сначала верните его. Сделка не в корзине — 409 `NOT_IN_TRASH`.',
  middleware: [requirePermission('trash', 'edit')],
  request: { params: IdParams },
  responses: dealResponse('Сделка после возврата'),
})

// ---- Участники ------------------------------------------------------------------------------

const ParticipantParams = pathParams({
  id: EXAMPLE_IDS.deal,
  contactId: EXAMPLE_IDS.participant,
})
const PARTICIPANT_EXAMPLE = {
  ...DEAL_EXAMPLE,
  participants: [{ contactId: EXAMPLE_IDS.participant, role: 'Бухгалтер' }],
}

export const addParticipantRoute = keyRoute({
  method: 'post',
  path: '/{id}/participants',
  tags: ['Сделки'],
  summary: 'Добавить участника сделки',
  description:
    'Контакт из охвата изменения контактов роли (вне охвата чтения — 404 `CONTACT_NOT_FOUND`). Он уже основной контакт — 409 `CONTACT_IS_PRIMARY`, уже участник — 409 `PARTICIPANT_EXISTS`. Участники сделки — в поле `participants` ответа `GET /v1/deals/{id}`; основной контакт меняет `PATCH /v1/deals/{id}`.',
  middleware: [edit],
  request: {
    params: IdParams,
    ...body(ParticipantSchema, { contactId: EXAMPLE_IDS.participant, role: 'Бухгалтер' }, true),
  },
  responses: {
    201: { description: 'Участник добавлен', content: json(DealSchema, PARTICIPANT_EXAMPLE) },
  },
})

export const updateParticipantRoute = keyRoute({
  method: 'put',
  path: '/{id}/participants/{contactId}',
  tags: ['Сделки'],
  summary: 'Сменить роль участника',
  description: 'Контакт не участник сделки — 404 `PARTICIPANT_NOT_FOUND`.',
  middleware: [edit],
  request: {
    params: ParticipantParams,
    ...body(z.strictObject({ role: Role }), { role: 'Керівник' }, true),
  },
  responses: {
    200: { description: 'Сделка', content: json(DealSchema, PARTICIPANT_EXAMPLE) },
  },
})

export const removeParticipantRoute = keyRoute({
  method: 'delete',
  path: '/{id}/participants/{contactId}',
  tags: ['Сделки'],
  summary: 'Убрать участника сделки',
  description: 'Сам контакт остаётся. Он не участник сделки — 404 `PARTICIPANT_NOT_FOUND`.',
  middleware: [edit],
  request: { params: ParticipantParams },
  responses: { 204: { description: 'Участник убран' } },
})
