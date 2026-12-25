import {
  type Resource,
  UNACCEPTED_FIELDS,
  UNACCEPTED_KINDS,
  UNACCEPTED_REASONS,
  type UnacceptedValue,
} from '@alpi/shared'
import { OpenAPIHono, z } from '@hono/zod-openapi'
import { type Ctx, fail, typed } from '../contacts/http.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { jsonContent, keyRoute, pathParams, validationHook } from '../openapi/openapi.ts'
import { taskContext, visibleTask } from '../tasks/store.ts'
import {
  ENTITY_GENITIVE,
  ENTITY_RESOURCE,
  ENTITY_TAG,
  type EntityType,
  entityFor,
} from '../timeline/entity.ts'
import { type UnacceptedOf, unacceptedOf } from './unaccepted.ts'

// Блок «Из Pipedrive» карточек сделки, контакта, организации и задачи (тикет crm-pipedrive-sync/45):
// `GET /v1/{deals|contacts|organizations|tasks}/:id/from-pipedrive`, сессией и ключом API. Только
// чтение: менять здесь нечего, значения переписывает синхронизация.
//
// - Право и охват — как у самой записи: не видна (чужой проект, закрытая воронка или контакт,
//   корзина, слитая) — тот же 404. Что из непринятого видит роль — unaccepted.ts.
// - Отдельный маршрут, а не часть записи: списки, доска и ключи API непринятое не читают.

export const UnacceptedSchema = z
  .strictObject({
    kind: z.enum(UNACCEPTED_KINDS).openapi({
      description:
        'Что это: `field` — поле записи, `custom` — своё поле, `product` — строка товара сделки, `file` — файл',
    }),
    field: z.enum(UNACCEPTED_FIELDS).nullable().openapi({
      description: 'Поле записи или строки товара; у своего поля и файла — null',
    }),
    name: z.string().nullable().openapi({
      description: 'Название своего поля, товара или файла',
      example: 'Джерело',
    }),
    nameRu: z.string().nullable().openapi({ description: 'Русское название своего поля' }),
    key: z.string().nullable().openapi({
      description:
        'Ключ поля Pipedrive, которого в CRM нет; такие значения отдаются только роли с правом «интеграции: изменять»',
    }),
    value: z.string().nullable().openapi({ description: 'Исходное значение текстом' }),
    label: z.string().nullable().openapi({
      description: 'Подпись телефона, способ налога или место хранения внешнего файла',
    }),
    reason: z.enum(UNACCEPTED_REASONS).openapi({ description: 'Почему CRM значение не приняла' }),
    url: z.string().nullable().openapi({ description: 'Адрес внешнего файла, только https' }),
    size: z.number().nullable().openapi({ description: 'Размер файла, байт' }),
  })
  .openapi('UnacceptedValue') satisfies z.ZodType<UnacceptedValue>

const NOTHING = { name: null, nameRu: null, key: null, label: null, url: null, size: null }
const EXAMPLE = [
  {
    ...NOTHING,
    kind: 'field',
    field: 'expected_close_date',
    value: '20265-01-10',
    reason: 'bad_date',
  },
  {
    ...NOTHING,
    kind: 'file',
    field: null,
    name: 'презентація.mp4',
    value: null,
    reason: 'file_too_large',
    size: 73_400_320,
  },
]

const route = (tag: string, genitive: string, resource: Resource, code: string) =>
  keyRoute({
    method: 'get',
    path: '/{id}/from-pipedrive',
    tags: [tag],
    summary: `Непринятые значения Pipedrive ${genitive}`,
    description: `Что пришло из Pipedrive и не поместилось в поля ${genitive}: исходное значение и причина. Значения полей из закрытых от роли групп не отдаются. Нечего показать — пустой список; нет самой записи или она вне охвата чтения — 404 ${code}.`,
    middleware: [requirePermission(resource, 'view')],
    request: { params: pathParams({ id: '3f6b2c1e-8a4d-4e7f-9b21-5c0d7e9a1b42' }) },
    responses: {
      200: {
        description: 'Непринятые значения',
        content: jsonContent(z.array(UnacceptedSchema), EXAMPLE),
      },
    },
  })

/** Маршрут записи вида `type`; монтируется на путь её раздела (timeline/timeline.ts). */
export function fromPipedriveRoutes(type: EntityType) {
  const app = new OpenAPIHono<PermissionsEnv>()
  app.openapi(
    route(
      ENTITY_TAG[type],
      ENTITY_GENITIVE[type],
      ENTITY_RESOURCE[type],
      `${type.toUpperCase()}_NOT_FOUND`,
    ),
    async (c) => {
      const entity = await entityFor(c, type, c.req.param('id') ?? '', 'read')
      if (!entity.ok) return typed(fail(c, entity))
      return typed(c.json(await read(c, type, entity.value.id), 200))
    },
    validationHook,
  )
  return app
}

/** Маршрут задачи; монтируется на `/v1/tasks` (tasks/tasks.ts). */
export function taskFromPipedriveRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  app.openapi(
    route('Задачи', 'задачи', 'tasks', 'TASK_NOT_FOUND'),
    async (c) => {
      const task = await visibleTask(await taskContext(c), c.req.param('id') ?? '')
      if (!task.ok) return typed(fail(c, task))
      return typed(c.json(await read(c, 'task', task.value.id), 200))
    },
    validationHook,
  )
  return app
}

const read = (c: Ctx, type: UnacceptedOf, id: string) =>
  unacceptedOf({ db: c.get('db'), permissions: c.get('access').permissions }, type, id)
