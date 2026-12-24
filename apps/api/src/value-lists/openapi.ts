import { FIELD_NAME_MAX_LENGTH, type Resource, type ValueListKey } from '@alpi/shared'
import { z } from '@hono/zod-openapi'
import { requirePermission, requireStandalone } from '../middleware/permissions.ts'
import {
  IdSchema,
  IsoTimeSchema,
  jsonBody,
  jsonContent,
  keyRoute,
  pathParams,
} from '../openapi/openapi.ts'

// Справочники «результаты задач» и «языки контакта» для ключа API (тикет crm-tasks/19): чтение,
// создание и правка. Отдаются целиком, массивом, как типы задач: списки короткие. Порядок и удаление
// ключу не открыты. Примеры — выдуманные.

/** Код значения справочника в теле и ответе записи: строка, а не перечисление — список пополняется. */
export const listValueCode = (description: string, path: string) =>
  z.string().openapi({
    description: `${description}: код из справочника \`GET /v1/${path}\`. Список может пополняться: незнакомый код — новое значение проекта`,
  })

const ListValueSchema = z
  .object({
    id: IdSchema,
    code: z.string().openapi({
      description:
        'Код значения: его хранят записи и фильтры. Создаётся один раз и при переименовании не меняется',
    }),
    nameUk: z.string().openapi({ description: 'Название по-украински' }),
    nameRu: z
      .string()
      .nullable()
      .openapi({ description: 'Название по-русски; null — показывается украинское' }),
    position: z.number().int().openapi({ description: 'Порядок в списке: 1, 2, 3…' }),
    archivedAt: IsoTimeSchema.nullable().openapi({
      description:
        'Архивное значение остаётся у записей и в отборе, но новой записи не ставится; null — действует',
    }),
    used: z.boolean().openapi({
      description: 'Значение хоть раз записали: удалить его нельзя, только убрать в архив',
    }),
  })
  .openapi('ListValue')

const ListQuerySchema = z.object({
  archived: z
    .enum(['true', 'false'])
    .optional()
    .openapi({ description: 'true — вместе с архивными; по умолчанию только действующие' }),
})

const NamesInput = {
  nameUk: z
    .string()
    .openapi({ description: 'Название по-украински', maxLength: FIELD_NAME_MAX_LENGTH }),
  nameRu: z.string().nullable().optional().openapi({
    description: 'Название по-русски; null — показывать украинское',
    maxLength: FIELD_NAME_MAX_LENGTH,
  }),
}

const TEXTS: Record<
  ValueListKey,
  { all: string; one: string; field: string; example: { code: string; nameUk: string } }
> = {
  taskResults: {
    all: 'Результаты задач',
    one: 'результат задачи',
    field: '`result` задачи',
    example: { code: 'domovylys_pro_oplatu', nameUk: 'Домовились про оплату' },
  },
  contactLanguages: {
    all: 'Языки контакта',
    one: 'язык контакта',
    field: '`language` контакта',
    example: { code: 'polska', nameUk: 'Польська' },
  },
}

/** Маршруты справочника `list`, открытые ключу; читает тот, кто видит `resource`. */
export function listValueRoutes(list: ValueListKey, resource: Resource) {
  const { all, one, field, example } = TEXTS[list]
  const value = {
    id: '8e2f4a6c-1b3d-4e5f-9a7c-6d8b0e2f4a1c',
    ...example,
    nameRu: null,
    position: 8,
    archivedAt: null,
    used: false,
  }
  const settings = requireStandalone('project_settings')
  return {
    list: keyRoute({
      method: 'get',
      path: '/',
      tags: ['Справочники'],
      summary: all,
      description: `${all} проекта по порядку: значения поля ${field}. Список может пополняться. Архивные — только с \`?archived=true\`.`,
      middleware: [requirePermission(resource, 'view')],
      request: { query: ListQuerySchema },
      responses: {
        200: { description: all, content: jsonContent(z.array(ListValueSchema), [value]) },
      },
    }),
    create: keyRoute({
      method: 'post',
      path: '/',
      tags: ['Справочники'],
      summary: `Добавить ${one}`,
      description:
        'Новое значение — последним; код создаётся из названия. Название может повторяться. Право «доступ к настройкам проекта».',
      middleware: [settings],
      request: jsonBody(z.strictObject(NamesInput), { nameUk: example.nameUk }),
      responses: {
        201: { description: 'Значение добавлено', content: jsonContent(ListValueSchema, value) },
      },
    }),
    update: keyRoute({
      method: 'put',
      path: '/{id}',
      tags: ['Справочники'],
      summary: `Изменить ${one}`,
      description:
        'Переименовать, убрать в архив (`archived: true`) или вернуть. Меняются только переданные поля; код и записи остаются прежними. Право «доступ к настройкам проекта». Удалить значение ключ не может.',
      middleware: [settings],
      request: {
        params: pathParams({ id: value.id }),
        ...jsonBody(
          z.strictObject({
            ...NamesInput,
            nameUk: NamesInput.nameUk.optional(),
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
          description: 'Значение после изменения',
          content: jsonContent(ListValueSchema, {
            ...value,
            archivedAt: '2026-01-20T09:30:00.000Z',
          }),
        },
      },
    }),
  }
}
