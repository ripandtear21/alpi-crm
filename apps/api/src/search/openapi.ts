import { z } from '@hono/zod-openapi'
import { IdSchema, IsoTimeSchema, jsonContent, keyRoute } from '../openapi/openapi.ts'
import { GROUP_SIZE, MAX_QUERY_LENGTH, MIN_QUERY_LENGTH } from './match.ts'

// Общий поиск для ключа API (тикет crm-integrations-api/31): тот же маршрут, что у строки поиска в
// шапке. Отдельного права нет: каждая группа — по праву «смотреть» и охвату роли, поэтому без прав
// ответ пустой, а не 403. Примеры — выдуманные.

const groupSchema = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item).openapi({ description: `Не больше ${GROUP_SIZE}, более похожие — выше` }),
    hasMore: z.boolean().openapi({ description: 'Есть ещё найденное сверх показанного' }),
  })

const SearchSchema = z
  .object({
    deals: groupSchema(
      z.object({
        id: IdSchema,
        title: z.string(),
        status: z.enum(['open', 'won', 'lost']),
        archivedAt: IsoTimeSchema.nullable().openapi({ description: 'null — не в архиве' }),
        contact: z
          .object({
            firstName: z.string(),
            lastName: z.string().nullable(),
            phones: z.array(z.string()),
            emails: z.array(z.string()),
          })
          .nullable()
          .optional()
          .openapi({
            description:
              'Только с `deals_by_contact=true`: основной контакт; null — его нет или роль его не видит',
          }),
      }),
    ),
    contacts: groupSchema(
      z.object({ id: IdSchema, firstName: z.string(), lastName: z.string().nullable() }),
    ),
    organizations: groupSchema(z.object({ id: IdSchema, name: z.string() })),
  })
  .openapi('SearchResult')

export const searchRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: ['Поиск'],
  summary: 'Общий поиск',
  description:
    'Поиск строки в шапке CRM по сделкам, контактам и организациям. Строка с «@» — email ' +
    'контакта; из цифр — телефон контакта, название сделки и номер сделки Pipedrive; остальное — ' +
    'название сделки, имя контакта, название организации, и с опечаткой. Находится только то, что ' +
    'видит роль ключа: нет права «смотреть» — группа пустая. Записей в корзине нет. Точный поиск ' +
    'клиента по номеру или email — `GET /v1/contacts?phone=`.',
  request: {
    query: z.object({
      q: z
        .string()
        .optional()
        .openapi({
          description: `Что искать. Короче ${MIN_QUERY_LENGTH} символов — пустой ответ, длиннее ${MAX_QUERY_LENGTH} — 400 \`INVALID_SEARCH\``,
          example: 'Тестова',
        }),
      deals_by_contact: z
        .string()
        .optional()
        .openapi({
          description:
            '`true` — искать только сделки, в том числе по имени, телефону и email основного контакта; у ' +
            'сделки приходит `contact`, группы контактов и организаций пустые',
        }),
    }),
  },
  responses: {
    200: {
      description: 'Найденное',
      content: jsonContent(SearchSchema, {
        deals: {
          items: [
            {
              id: '3f6b2c1e-8a4d-4e7f-9b21-5c0d7e9a1b42',
              title: 'Курс англійської — Тестова Олена',
              status: 'open',
              archivedAt: null,
            },
          ],
          hasMore: false,
        },
        contacts: {
          items: [
            {
              id: '9a2e4c6f-1b3d-4f58-8c7a-5e0d2b4f6a18',
              firstName: 'Олена',
              lastName: 'Тестова',
            },
          ],
          hasMore: false,
        },
        organizations: { items: [], hasMore: false },
      }),
    },
  },
})
