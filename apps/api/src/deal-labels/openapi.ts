import { DEAL_LABEL_COLORS } from '@alpi/shared'
import { z } from '@hono/zod-openapi'
import { requirePermission } from '../middleware/permissions.ts'
import { IdSchema, jsonContent, keyRoute } from '../openapi/openapi.ts'

// Метки сделок для ключа API (тикет crm-pipedrive-look/41): только чтение, право «угоди:
// бачити». Справочник отдаётся целиком, массивом, как типы задач (task-types/openapi.ts): в нём
// не больше 1000 меток, курсор ему не нужен. Изменение справочника ключу не открыто. Примеры —
// выдуманные.

const DealLabelSchema = z
  .object({
    id: IdSchema,
    name: z.string().openapi({ description: 'Название; уникально в проекте без учёта регистра' }),
    color: z.enum(DEAL_LABEL_COLORS).openapi({ description: 'Ключ цвета метки' }),
    position: z.number().int().openapi({ description: 'Порядок в справочнике: 1, 2, 3…' }),
  })
  .openapi('DealLabel')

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
      content: jsonContent(z.array(DealLabelSchema), [
        {
          id: '5d0c8a3e-7b21-4f6a-9e4d-2a1b3c4d5e6f',
          name: 'Призначена зустріч',
          color: 'green',
          position: 1,
        },
      ]),
    },
  },
})
