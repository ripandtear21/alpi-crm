import { TASK_TYPE_ICONS } from '@alpi/shared'
import { z } from '@hono/zod-openapi'
import { requirePermission } from '../middleware/permissions.ts'
import { IdSchema, IsoTimeSchema, jsonContent, keyRoute } from '../openapi/openapi.ts'

// Типы задач для ключа API (тикет crm-tasks/02): только чтение, право «задачі: бачити».
// Справочник отдаётся целиком, массивом, как причины проигрыша (pipelines/openapi.ts): он
// короткий, курсор ему не нужен. Изменение типов ключу не открыто. Примеры — выдуманные.

const TaskTypeSchema = z
  .object({
    id: IdSchema,
    name: z.string().openapi({ description: 'Название; эмодзи — часть названия' }),
    icon: z.enum(TASK_TYPE_ICONS).openapi({ description: 'Ключ значка — как icon_key Pipedrive' }),
    position: z.number().int().openapi({ description: 'Порядок в списке: 1, 2, 3…' }),
    archivedAt: IsoTimeSchema.nullable().openapi({
      description:
        'Архивный тип не предлагается для новых задач, но остаётся у старых; null — действует',
    }),
  })
  .openapi('TaskType')

const ListQuerySchema = z.object({
  archived: z
    .enum(['true', 'false'])
    .optional()
    .openapi({ description: 'true — вместе с архивными; по умолчанию только действующие' }),
})

export const listTaskTypesRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: ['Справочники'],
  summary: 'Типы задач',
  description: 'Типы задач проекта по порядку; архивные — только с `?archived=true`.',
  middleware: [requirePermission('tasks', 'view')],
  request: { query: ListQuerySchema },
  responses: {
    200: {
      description: 'Типы задач',
      content: jsonContent(z.array(TaskTypeSchema), [
        {
          id: '3b8e1d5a-6c2f-4a9e-b7d1-0e5f9a2c4d86',
          name: 'Передзвонити',
          icon: 'call',
          position: 1,
          archivedAt: null,
        },
      ]),
    },
  },
})
