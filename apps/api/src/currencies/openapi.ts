import { z } from '@hono/zod-openapi'
import { IsoTimeSchema, jsonContent, keyRoute } from '../openapi/openapi.ts'

// Валюты проекта для ключа API (тикет crm-build/38): только чтение. Отдаются целиком, массивом, как
// другие справочники: список короткий.

/** Код валюты в теле и ответе: строка, а не перечисление — список проекта пополняется. */
export const currencyCode = (description: string) =>
  z.string().openapi({
    description: `${description}: код ISO 4217 из списка валют проекта \`GET /v1/currencies\`. Список может пополняться`,
    example: 'EUR',
  })

const ProjectCurrencySchema = z
  .object({
    code: z.string().openapi({ description: 'Код ISO 4217: его хранят записи и фильтры' }),
    position: z.number().int().openapi({ description: 'Порядок в списке: 1, 2, 3…' }),
    isDefault: z.boolean().openapi({
      description: 'Валюта новой сделки, для которой её не назвали; она одна и не бывает в архиве',
    }),
    archivedAt: IsoTimeSchema.nullable().openapi({
      description:
        'Архивная валюта остаётся у записей и в отборе, но для новой суммы её не выбрать; null — действует',
    }),
    used: z.boolean().openapi({
      description: 'Валюту хоть раз записали: удалить её нельзя, только убрать в архив',
    }),
  })
  .openapi('ProjectCurrency')

const example = { code: 'EUR', position: 1, isDefault: true, archivedAt: null, used: true }

export const listCurrenciesRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: ['Справочники'],
  summary: 'Валюты проекта',
  description:
    'Валюты сделок и денежных полей проекта по порядку. Список может пополняться. Архивные — только с `?archived=true`. Отдельного права не нужно; менять список ключ не может.',
  request: {
    query: z.object({
      archived: z
        .enum(['true', 'false'])
        .optional()
        .openapi({ description: 'true — вместе с архивными; по умолчанию только действующие' }),
    }),
  },
  responses: {
    200: {
      description: 'Валюты проекта',
      content: jsonContent(z.array(ProjectCurrencySchema), [example]),
    },
  },
})
