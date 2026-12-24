import {
  SAVED_FILTER_COLUMNS_MAX,
  SAVED_FILTER_NAME_MAX,
  SAVED_FILTER_QUERY_MAX,
  SAVED_FILTER_TYPES,
  SAVED_FILTER_VISIBILITIES,
  SAVED_FILTERS_LIST_LIMIT,
} from '@alpi/shared'
import { z } from '@hono/zod-openapi'
import {
  IdSchema,
  IsoTimeSchema,
  jsonBody,
  jsonContent,
  keyRoute,
  pathParams,
} from '../openapi/openapi.ts'

// Сохранённые фильтры для ключа API и сессии (тикет crm-filters/04; .scratch/crm-filters/spec.md,
// «API») в описании OpenAPI. Каждый маршрут — keyRoute (openapi/openapi.ts): отметка «доступно
// ключу», схема запроса и описание `/api/v1/openapi.json`. Те же маршруты обслуживают сессию
// apps/web; ошибка схемы — 400 INVALID_FILTER с `details.path` (refusalHook).
//
// - Право «смотреть» список своей сущности (`deals`, `contacts`, `organizations`) проверяет
//   обработчик: сущность известна только из запроса или из самого фильтра.
// - «Обране» и закреплённые — только сессия, в описание не входят (routes.ts).
// - Примеры — только выдуманные данные.

const TAGS = ['Фильтры']

const EXAMPLE_IDS = {
  filter: '5a2e7c1d-9b4f-4e3a-8d6c-2f1b0e9a7c53',
  team: '9e4b2d7a-1c6f-4a8e-b3d5-7f0c2e1a6b94',
  apiKey: '1b8d4f6a-2c9e-4a7b-9e3d-6f0a2c8e4b17',
  pipeline: '4c7e1a9b-2d5f-4b8e-a6c3-1e0f9d2b7a58',
} as const

const CONDITIONS_EXAMPLE = {
  and: [
    { field: 'pipeline', op: 'eq', value: EXAMPLE_IDS.pipeline },
    { field: 'status', op: 'eq', value: 'open' },
  ],
}

const FILTER_EXAMPLE = {
  id: EXAMPLE_IDS.filter,
  type: 'deals',
  name: 'Відкриті угоди воронки',
  visibility: 'project',
  teamId: null,
  ownerId: null,
  apiKeyId: EXAMPLE_IDS.apiKey,
  conditions: CONDITIONS_EXAMPLE,
  unavailableConditions: 0,
  columns: ['title', 'stage', 'amount', 'owner'],
  canEdit: true,
  sourcePipedriveId: null,
  createdAt: '2026-12-03T09:00:00.000Z',
  updatedAt: '2026-12-03T09:00:00.000Z',
  updatedBy: null,
  updatedByApiKeyId: null,
}

// ---- Схемы ----------------------------------------------------------------------------------

/**
 * Дерево условий (тот же формат, что параметр `filter=` списков): группа `and` или `or` из
 * условий `{ field, op, value }` и вложенных групп. Поля, операторы и значения проверяет разбор
 * (packages/shared/src/filters, parseFilter): ошибка — 400 INVALID_FILTER с путём.
 */
const ConditionsSchema = z.record(z.string(), z.unknown()).openapi('FilterConditions', {
  description:
    'Дерево условий: `{ "and": [...] }` или `{ "or": [...] }`, условие — `{ field, op, value }`. Тот же формат, что у параметра `filter` списков',
  example: CONDITIONS_EXAMPLE,
})

/**
 * Столбцы списка, сохранённые с фильтром (тикет crm-filters/23): ключи столбцов списка сущности
 * по порядку. Ключи проверяет parseFilterColumns (packages/shared/src/saved-filters/columns.ts).
 */
const ColumnsSchema = z
  .array(z.string())
  .min(1)
  .max(SAVED_FILTER_COLUMNS_MAX)
  .nullable()
  .openapi({
    description: `Набор и порядок столбцов списка, 1–${SAVED_FILTER_COLUMNS_MAX} ключей без повторов: у сделок, контактов и организаций — столбцы их списка и \`custom.<id|код>\` пользовательского поля этой сущности (в ответе — \`custom.<id>\`), у задач — столбцы экрана «Задачі». null — фильтр столбцы списка не меняет. Незнакомый ключ или столбец другой сущности — 400 INVALID_FILTER с \`path\` \`columns.<номер>\`; поле, которого роль не видит, или поле другой сущности — 422 CUSTOM_FIELD_UNKNOWN`,
    example: ['title', 'stage', 'amount', 'owner'],
  })

const Name = z
  .string()
  .trim()
  .min(1)
  .max(SAVED_FILTER_NAME_MAX)
  .openapi({ description: `Название, 1–${SAVED_FILTER_NAME_MAX} символов` })

const Visibility = z.enum(SAVED_FILTER_VISIBILITIES).openapi({
  description:
    'personal — только автор (пользователь или ключ); team — команда (ключу недоступна); project — весь проект',
})

export const SavedFilterSchema = z
  .object({
    id: IdSchema,
    type: z.enum(SAVED_FILTER_TYPES),
    name: z.string(),
    visibility: z.enum(SAVED_FILTER_VISIBILITIES),
    teamId: IdSchema.nullable().openapi({ description: 'Команда фильтра с видимостью team' }),
    ownerId: z.string().nullable().openapi({ description: 'Автор-пользователь; иначе null' }),
    apiKeyId: IdSchema.nullable().openapi({ description: 'Автор — ключ API; иначе null' }),
    conditions: ConditionsSchema,
    unavailableConditions: z.number().int().openapi({
      description:
        'Сколько условий не применяется: поле в архиве, удалено или скрыто от роли, воронка закрыта для роли (в `conditions` их нет)',
    }),
    columns: ColumnsSchema.openapi({
      description:
        'Столбцы списка, сохранённые с фильтром, по порядку — без столбцов полей, которых тот, кто спрашивает, не видит; null — фильтр столбцы не меняет',
    }),
    canEdit: z
      .boolean()
      .openapi({ description: 'Может ли тот, кто спрашивает, изменить и удалить' }),
    favorite: z.boolean().optional().openapi({ description: 'В «Обране» (только у сессии)' }),
    pinned: z.boolean().optional().openapi({ description: 'Закреплён (только у сессии)' }),
    sourcePipedriveId: z.number().int().nullable().openapi({
      description: 'id фильтра в Pipedrive у перенесённых',
    }),
    createdAt: IsoTimeSchema,
    updatedAt: IsoTimeSchema,
    updatedBy: z
      .string()
      .nullable()
      .openapi({ description: 'Кто изменил последним: пользователь' }),
    updatedByApiKeyId: IdSchema.nullable().openapi({
      description: 'Кто изменил последним: ключ API',
    }),
  })
  .openapi('SavedFilter')

const ListQuerySchema = z.object({
  type: z.enum(SAVED_FILTER_TYPES).openapi({
    description:
      'Сущность списка: deals, contacts, organizations, tasks (фильтры задач — условия по задаче, её сделке `deal.*`, людям `contact.*` и организации `organization.*`). Нужно право «смотреть» этот список',
    example: 'deals',
  }),
  q: z.string().max(SAVED_FILTER_QUERY_MAX).optional().openapi({
    description: 'Поиск по названию (без учёта регистра)',
    example: 'воронк',
  }),
  // Верхнюю границу проверяет обработчик (routes.ts): у схемы — только цифры, как у PipedriveIdQuery.
  pipedrive_id: z
    .string()
    .regex(/^\d{1,16}$/)
    .optional()
    .openapi({
      description:
        'id фильтра в Pipedrive (`sourcePipedriveId` в ответе): 0 или 1 видимый фильтр сущности `type`; вместе с `q` — через «І». Значение — целое число от 1 до 2^31 − 1, иначе 400. Ищутся только фильтры своего проекта',
      example: '735',
    }),
})

const CreateBodySchema = z.strictObject({
  type: z.enum(SAVED_FILTER_TYPES),
  name: Name,
  visibility: Visibility,
  teamId: IdSchema.optional().openapi({
    description:
      'Только у видимости team; по умолчанию — первая из своих команд (`teamId` пользователя). Чужая команда — с правом «общие фильтры» и охватом сделок «все»',
  }),
  conditions: ConditionsSchema,
  columns: ColumnsSchema.optional(),
})

const PatchBodySchema = z.strictObject({
  name: Name.optional(),
  visibility: Visibility.optional(),
  teamId: IdSchema.optional().openapi({ description: 'Только у видимости team' }),
  conditions: ConditionsSchema.optional(),
  columns: ColumnsSchema.optional().openapi({
    description: 'Новые столбцы фильтра; null — снять столбцы',
  }),
})

const IdParams = pathParams({ id: EXAMPLE_IDS.filter })

const filterResponse = (status: 200 | 201, description: string) => ({
  [status]: { description, content: jsonContent(SavedFilterSchema, FILTER_EXAMPLE) },
})

// ---- Маршруты -------------------------------------------------------------------------------

export const listFiltersRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: TAGS,
  summary: 'Сохранённые фильтры',
  description: `Видимые фильтры одной сущности: встроенные первыми, затем по названию; до ${SAVED_FILTERS_LIST_LIMIT}. Ключ видит фильтры проекта и свои; личные и командные фильтры пользователей — нет. Нужно право «смотреть» список сущности.`,
  request: { query: ListQuerySchema },
  responses: {
    200: {
      description: 'Фильтры',
      content: jsonContent(z.array(SavedFilterSchema), [FILTER_EXAMPLE]),
    },
  },
})

export const getFilterRoute = keyRoute({
  method: 'get',
  path: '/{id}',
  tags: TAGS,
  summary: 'Сохранённый фильтр',
  description: 'Невидимый фильтр отвечает 404 FILTER_NOT_FOUND, как несуществующий.',
  request: { params: IdParams },
  responses: filterResponse(200, 'Фильтр'),
})

export const createFilterRoute = keyRoute({
  method: 'post',
  path: '/',
  tags: TAGS,
  summary: 'Сохранить фильтр',
  description:
    'personal — каждый, кто видит список; team и project — с правом «общие фильтры»: team — для любой своей команды, для чужой — ещё и с охватом сделок «все»; project у пользователя — только администратор проекта, остальным (и руководителю) — 403 PERMISSION_DENIED. Ключ сохраняет personal (только для себя) и project — с «общими фильтрами» и охватом сделок «все»; team — 422 NO_TEAM. Значение «я» в условиях ключа — 400. Условие или столбец по полю, которого роль не видит, — 422 CUSTOM_FIELD_UNKNOWN. `columns` — столбцы списка, которые выбор фильтра ставит в списке (прав не добавляет).',
  request: jsonBody(CreateBodySchema, {
    type: 'deals',
    name: FILTER_EXAMPLE.name,
    visibility: 'personal',
    conditions: CONDITIONS_EXAMPLE,
    columns: FILTER_EXAMPLE.columns,
  }),
  responses: filterResponse(201, 'Фильтр сохранён'),
})

export const patchFilterRoute = keyRoute({
  method: 'patch',
  path: '/{id}',
  tags: TAGS,
  summary: 'Изменить фильтр',
  description:
    'Меняются только переданные поля. Менять может автор (личный — всегда, общий — пока у него есть право «общие фильтры») и администратор проекта; стартовый фильтр без автора — пользователь с «общими фильтрами», администратор и ключ API с «общими фильтрами» и охватом сделок «все». Видимость project у пользователя ставит и снимает только администратор проекта, остальным (и руководителю) — 403 PERMISSION_DENIED; название и условия такого фильтра при прежней видимости меняет каждый, кто может менять фильтр. Ключ ставит и снимает project с «общими фильтрами» и охватом сделок «все». Если новой видимости (personal, team) нужен автор, а у фильтра его нет, автором становится тот, кто меняет.',
  request: {
    params: IdParams,
    ...jsonBody(PatchBodySchema, { name: 'Відкриті угоди (новий набір)' }),
  },
  responses: filterResponse(200, 'Фильтр после изменения'),
})

export const deleteFilterRoute = keyRoute({
  method: 'delete',
  path: '/{id}',
  tags: TAGS,
  summary: 'Удалить фильтр',
  description:
    'Окончательно, без корзины; права — как у изменения. Фильтр уходит и из «Обране» и закреплённых.',
  request: { params: IdParams },
  responses: { 204: { description: 'Фильтр удалён' } },
})
