import { FIELD_ENTITIES, FIELD_NAME_MAX_LENGTH, FIELD_TYPES } from '@alpi/shared'
import { z } from '@hono/zod-openapi'
import { requirePermission } from '../middleware/permissions.ts'
import {
  IdSchema,
  IsoTimeSchema,
  jsonBody,
  jsonContent,
  keyRoute,
  pathParams,
} from '../openapi/openapi.ts'

// Описания пользовательских полей и их групп для ключа API: чтение (тикет crm-integrations-api/01) и
// варианты списков — добавить, переименовать, в архив (тикет crm-integrations-api/31, право «поля:
// изменять»). Право чтения — «смотреть» сущность поля: она в запросе или у самого поля, поэтому его
// проверяет обработчик (entityReader, fields/common.ts), а не requirePermission маршрута.
// Группы, скрытые от роли, и их поля не отдаются. Изменение самих полей и групп и порядок вариантов
// ключу не открыты. Списки отдаются целиком, массивом, как их читает apps/web. Примеры — выдуманные.

const EXAMPLE_IDS = {
  group: '7c3f1a9e-5b2d-4e86-9a4c-8d0e6f2b1c75',
  field: '2e8b6d4f-1a9c-4f37-8b5e-3c7d9a0f6e12',
  option: 'b5d7f9a1-3c4e-4b68-a2d0-6e8f1c3a5b97',
  nextOption: 'f1a3c5e7-9b0d-4d24-8c6f-0a2b4d6e8f13',
}

const NAMES = {
  nameUk: z.string().openapi({ description: 'Название по-украински' }),
  nameRu: z.string().nullable().openapi({ description: 'Название по-русски; null — не задано' }),
}

const EntitySchema = z.enum(FIELD_ENTITIES).openapi({
  description: 'Сущность: сделки, контакты или организации',
  example: 'deal',
})

const FieldOptionSchema = z
  .object({
    id: IdSchema.openapi({ description: 'Его хранит значение поля в `custom`' }),
    ...NAMES,
    position: z.number().int().openapi({ description: 'Порядок в списке: 1, 2, 3…' }),
    archivedAt: IsoTimeSchema.nullable().openapi({
      description: 'Архивный вариант не предлагается для новых значений; null — действует',
    }),
  })
  .openapi('FieldOption')

const FieldRequirementSchema = z
  .object({
    mode: z.enum(['none', 'always', 'stages']),
    stages: z
      .array(
        z.object({
          pipelineId: IdSchema,
          stageId: IdSchema.nullable().openapi({ description: 'null — только при выигрыше' }),
        }),
      )
      .optional()
      .openapi({ description: 'Только у `stages`: с какого этапа воронки поле обязательно' }),
  })
  .openapi('FieldRequirement', {
    description: 'Обязательность: `none` — нет, `always` — всегда, `stages` — с этапа воронки',
  })

const FieldSchema = z
  .object({
    id: IdSchema,
    entity: EntitySchema,
    groupId: IdSchema,
    code: z.string().openapi({ description: 'Ключ значения в `custom` записи' }),
    ...NAMES,
    type: z.enum(FIELD_TYPES),
    position: z.number().int().openapi({ description: 'Порядок в группе: 1, 2, 3…' }),
    pipelines: z.union([z.literal('all'), z.array(IdSchema)]).openapi({
      description:
        'В каких воронках видно поле сделки: `all` или id воронок; у контактов и организаций — `all`',
    }),
    required: FieldRequirementSchema,
    isImportant: z.boolean().openapi({ description: '«Важное»: подсветка в карточке' }),
    isFrequentlyFiltered: z.boolean().openapi({ description: '«Часто фильтруют»' }),
    firstValueAt: IsoTimeSchema.nullable().openapi({
      description: 'Когда у поля появилось первое значение; null — значений не было',
    }),
    archivedAt: IsoTimeSchema.nullable().openapi({ description: 'null — поле действует' }),
    purgeRequestedAt: IsoTimeSchema.nullable().openapi({
      description: 'Когда запрошено окончательное удаление; null — не запрошено',
    }),
    convertingTo: z.enum(FIELD_TYPES).nullable().openapi({
      description: 'Идёт смена типа на этот, поле только для чтения; null — смены нет',
    }),
    options: z.array(FieldOptionSchema).openapi({
      description:
        'Варианты по порядку, вместе с архивными; не пусто только у `single_option` и `multi_option`',
    }),
    indexState: z.enum(['building', 'ready', 'failed']).nullable().openapi({
      description: 'Ускорение «часто фильтруют»; null — поле не отмечено',
    }),
    indexError: z.string().nullable().openapi({
      description:
        'Ключу API — всегда null: текст ошибки при `indexState` = `failed` видит только сессия',
    }),
  })
  .openapi('Field')

const FieldGroupSchema = z
  .object({
    id: IdSchema,
    entity: EntitySchema,
    ...NAMES,
    position: z.number().int().openapi({ description: 'Порядок групп сущности' }),
  })
  .openapi('FieldGroup')

const FIELD_EXAMPLE = {
  id: EXAMPLE_IDS.field,
  entity: 'deal',
  groupId: EXAMPLE_IDS.group,
  code: 'format_navchannia',
  nameUk: 'Формат навчання',
  nameRu: 'Формат обучения',
  type: 'single_option',
  position: 1,
  pipelines: 'all',
  required: { mode: 'none' },
  isImportant: false,
  isFrequentlyFiltered: false,
  firstValueAt: '2026-01-15T09:30:00.000Z',
  archivedAt: null,
  purgeRequestedAt: null,
  convertingTo: null,
  options: [
    {
      id: EXAMPLE_IDS.option,
      nameUk: 'Групові',
      nameRu: 'Групповые',
      position: 1,
      archivedAt: null,
    },
    {
      id: EXAMPLE_IDS.nextOption,
      nameUk: 'Індивідуальні',
      nameRu: null,
      position: 2,
      archivedAt: null,
    },
  ],
  indexState: null,
  indexError: null,
}

export const listFieldsRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: ['Справочники'],
  summary: 'Пользовательские поля',
  description:
    'Описания пользовательских полей сущности: порядок — группа, потом поле. Поля групп, скрытых ' +
    'от роли ключа, не отдаются. Системных полей (название, сумма, этап…) здесь нет: их ' +
    'описывает схема записи. Без права «смотреть» сущность — 403.',
  request: {
    query: z.object({
      entity: EntitySchema,
      includeArchived: z
        .enum(['true', 'false'])
        .optional()
        .openapi({ description: 'true — вместе с архивными; по умолчанию только действующие' }),
    }),
  },
  responses: {
    200: { description: 'Поля', content: jsonContent(z.array(FieldSchema), [FIELD_EXAMPLE]) },
  },
})

export const getFieldRoute = keyRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Справочники'],
  summary: 'Пользовательское поле',
  description:
    'Описание одного поля, в том числе архивного. Поля нет в проекте или его группа скрыта от ' +
    'роли ключа — 404 `NOT_FOUND`. Без права «смотреть» сущность поля — 403.',
  request: { params: pathParams({ id: EXAMPLE_IDS.field }) },
  responses: {
    200: { description: 'Поле', content: jsonContent(FieldSchema, FIELD_EXAMPLE) },
  },
})

const OptionInput = {
  nameUk: z
    .string()
    .openapi({ description: 'Название по-украински', maxLength: FIELD_NAME_MAX_LENGTH }),
  nameRu: z
    .string()
    .nullable()
    .optional()
    .openapi({
      description: 'Название по-русски; null — убрать',
      maxLength: FIELD_NAME_MAX_LENGTH,
    }),
}

const OPTION_EXAMPLE = {
  id: EXAMPLE_IDS.nextOption,
  nameUk: 'Індивідуальні',
  nameRu: null,
  position: 2,
  archivedAt: null,
}

const OPTION_REFUSALS =
  'Поля нет в проекте или его группа скрыта от роли — 404 `NOT_FOUND`; у поля не список — 422 ' +
  '`FIELD_OPTIONS_NOT_ALLOWED`; поле ждёт окончательного удаления — 409 `FIELD_PURGE_PENDING`. ' +
  'Право «поля: изменять».'

export const createFieldOptionRoute = keyRoute({
  method: 'post',
  path: '/{id}/options',
  tags: ['Справочники'],
  summary: 'Добавить вариант списка',
  description:
    'Новый вариант поля `single_option` или `multi_option` — последним. Название может ' +
    `повторяться. ${OPTION_REFUSALS}`,
  middleware: [requirePermission('fields', 'edit')],
  request: {
    params: pathParams({ id: EXAMPLE_IDS.field }),
    ...jsonBody(z.strictObject(OptionInput), { nameUk: 'Індивідуальні' }),
  },
  responses: {
    201: {
      description: 'Вариант добавлен',
      content: jsonContent(FieldOptionSchema, OPTION_EXAMPLE),
    },
  },
})

export const updateFieldOptionRoute = keyRoute({
  method: 'put',
  path: '/{id}/options/{optionId}',
  tags: ['Справочники'],
  summary: 'Изменить вариант списка',
  description:
    'Переименовать, убрать в архив (`archived: true`) или вернуть. Меняются только переданные ' +
    `поля; у записей значение остаётся: они хранят id варианта. ${OPTION_REFUSALS}`,
  middleware: [requirePermission('fields', 'edit')],
  request: {
    params: pathParams({ id: EXAMPLE_IDS.field, optionId: EXAMPLE_IDS.nextOption }),
    ...jsonBody(
      z.strictObject({
        ...OptionInput,
        nameUk: OptionInput.nameUk.optional(),
        archived: z
          .boolean()
          .optional()
          .openapi({ description: 'true — в архив, false — вернуть из архива' }),
      }),
      { archived: true },
    ),
  },
  responses: {
    200: {
      description: 'Вариант после изменения',
      content: jsonContent(FieldOptionSchema, {
        ...OPTION_EXAMPLE,
        archivedAt: '2026-01-20T09:30:00.000Z',
      }),
    },
  },
})

export const listFieldGroupsRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: ['Справочники'],
  summary: 'Группы пользовательских полей',
  description:
    'Группы полей сущности по порядку; скрытые от роли ключа не отдаются. Без права «смотреть» ' +
    'сущность — 403.',
  request: { query: z.object({ entity: EntitySchema }) },
  responses: {
    200: {
      description: 'Группы полей',
      content: jsonContent(z.array(FieldGroupSchema), [
        {
          id: EXAMPLE_IDS.group,
          entity: 'deal',
          nameUk: 'Навчання',
          nameRu: 'Обучение',
          position: 1,
        },
      ]),
    },
  },
})
