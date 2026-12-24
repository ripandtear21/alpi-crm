import {
  DEAL_LABEL_COLORS,
  MAX_DEAL_LABEL_NAME_LENGTH,
  MAX_DEAL_LABELS_PER_PROJECT,
} from '@alpi/shared'
import { z } from '@hono/zod-openapi'
import { requirePermission } from '../middleware/permissions.ts'
import { IdSchema, jsonBody, jsonContent, keyRoute, pathParams } from '../openapi/openapi.ts'

// Метки сделок для ключа API: чтение (тикет crm-pipedrive-look/41, право «угоди: бачити»), создание и
// правка (тикет crm-integrations-api/31, право «воронки»). Справочник отдаётся целиком, массивом, как
// типы задач (task-types/openapi.ts): в нём не больше 1000 меток, курсор ему не нужен. Порядок и
// удаление ключу не открыты: удаление окончательное. Примеры — выдуманные.

const DealLabelSchema = z
  .object({
    id: IdSchema,
    name: z.string().openapi({ description: 'Название; уникально в проекте без учёта регистра' }),
    color: z.enum(DEAL_LABEL_COLORS).openapi({ description: 'Ключ цвета метки' }),
    position: z.number().int().openapi({ description: 'Порядок в справочнике: 1, 2, 3…' }),
  })
  .openapi('DealLabel')

const LABEL_EXAMPLE = {
  id: '5d0c8a3e-7b21-4f6a-9e4d-2a1b3c4d5e6f',
  name: 'Призначена зустріч',
  color: 'green',
  position: 1,
}

const LabelInput = {
  name: z.string().openapi({ maxLength: MAX_DEAL_LABEL_NAME_LENGTH }),
  color: z.enum(DEAL_LABEL_COLORS),
}

const labelResponse = (description: string) => ({
  description,
  content: jsonContent(DealLabelSchema, LABEL_EXAMPLE),
})

export const createDealLabelRoute = keyRoute({
  method: 'post',
  path: '/',
  tags: ['Справочники'],
  summary: 'Добавить метку',
  description:
    'Новая метка — последней в справочнике. Название уникально в проекте без учёта регистра: ' +
    `занято — 409 \`LABEL_NAME_TAKEN\`. В проекте уже ${MAX_DEAL_LABELS_PER_PROJECT} меток — 422 ` +
    '`LABEL_LIMIT_REACHED`. Право «воронки: создавать».',
  middleware: [requirePermission('pipelines', 'create')],
  request: jsonBody(z.strictObject(LabelInput), { name: 'Призначена зустріч', color: 'green' }),
  responses: { 201: labelResponse('Метка добавлена') },
})

export const updateDealLabelRoute = keyRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Справочники'],
  summary: 'Изменить метку',
  description:
    'Название и цвет: меняются только переданные поля, у сделок метка остаётся. Право «воронки: ' +
    'изменять». Удалить метку ключ не может: удаление окончательное, его делает сотрудник.',
  middleware: [requirePermission('pipelines', 'edit')],
  request: {
    params: pathParams({ id: LABEL_EXAMPLE.id }),
    ...jsonBody(z.strictObject(LabelInput).partial(), { color: 'blue' }),
  },
  responses: { 200: labelResponse('Метка после изменения') },
})

export const listDealLabelsRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: ['Справочники'],
  summary: 'Метки сделок',
  description:
    'Метки сделок проекта по порядку (`position`). Удалённых меток нет: удаление настоящее.',
  middleware: [requirePermission('deals', 'view')],
  responses: {
    200: {
      description: 'Метки сделок',
      content: jsonContent(z.array(DealLabelSchema), [LABEL_EXAMPLE]),
    },
  },
})
