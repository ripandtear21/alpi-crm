import { OCTET_STREAM } from '@alpi/shared'
import { z } from '@hono/zod-openapi'
import { requirePermission } from '../middleware/permissions.ts'
import {
  IdSchema,
  IsoTimeSchema,
  jsonBody,
  jsonContent,
  keyRoute,
  PageQuerySchema,
  pageSchema,
  pathParams,
} from '../openapi/openapi.ts'
import {
  FILE_RECORD_GENITIVE,
  FILE_RECORD_RESOURCE,
  FILE_RECORD_TAG,
  type FileRecordType,
} from './record.ts'

// Файлы записи, открытые ключу API (тикет crm-integrations-api/30), в описании OpenAPI: список,
// скачать, приложить, добавить ссылку, убрать в корзину, вернуть. Те же маршруты обслуживают
// сессию apps/web; окончательное удаление — только сессия. Примеры — выдуманные.

/** Наибольший файл: 25 МБ (тот же предел — в таблице file). */
export const MAX_FILE_BYTES = 25 * 1024 * 1024
export const MAX_FILE_NAME_LENGTH = 255

const EXAMPLE_IDS = {
  record: '3f6b2c1e-8a4d-4e7f-9b21-5c0d7e9a1b42',
  file: '7a2d9c4e-1b8f-4c3a-9e6d-2f5b8a0c7d13',
  apiKey: '1b8d4f6a-2c9e-4a7b-9e3d-6f0a2c8e4b17',
}

const FILE_EXAMPLE = {
  id: EXAMPLE_IDS.file,
  name: 'Програма туру.pdf',
  external: false,
  url: null,
  contentType: 'application/pdf',
  size: 248_310,
  warning: false,
  authorId: null,
  authorApiKeyId: EXAMPLE_IDS.apiKey,
  authorName: 'Інтеграція n8n',
  createdAt: '2026-11-04T10:20:00.000Z',
}

const LINK_EXAMPLE = {
  ...FILE_EXAMPLE,
  name: 'Програма туру',
  external: true,
  url: 'https://drive.example.com/file/program',
  contentType: null,
  size: null,
}

export const FileSchema = z
  .object({
    id: IdSchema,
    name: z.string(),
    external: z.boolean().openapi({
      description: 'true — ссылка на файл другого сайта: через CRM он не скачивается',
    }),
    url: z.string().nullable().openapi({ description: 'Адрес ссылки; у файла CRM — null' }),
    contentType: z
      .string()
      .nullable()
      .openapi({
        description: `Вид по содержимому, а не по \`Content-Type\` запроса; не опознан — \`${OCTET_STREAM}\`. У ссылки — null`,
      }),
    size: z.number().int().nullable().openapi({ description: 'Байт; у ссылки — null' }),
    warning: z.boolean().openapi({
      description:
        'true — на экране CRM у файла предупреждение: он может запускаться на компьютере или его содержимое не то, что обещает имя. Приложить и скачать такой файл можно',
    }),
    authorId: z.string().nullable().openapi({ description: 'Автор-пользователь; null — ключ API' }),
    authorApiKeyId: IdSchema.nullable().openapi({ description: 'Автор — ключ API; иначе null' }),
    authorName: z.string().nullable().openapi({
      description: 'Имя пользователя или название ключа API',
    }),
    createdAt: IsoTimeSchema,
  })
  .openapi('File')

const FileNameSchema = z.string().openapi({
  description: `Имя файла, до ${MAX_FILE_NAME_LENGTH} символов; путь до имени отбрасывается`,
  example: FILE_EXAMPLE.name,
})

const LinkBody = z.strictObject({
  name: z.string().openapi({ maxLength: MAX_FILE_NAME_LENGTH }),
  url: z.string().openapi({ description: 'Адрес `https`' }),
})

const RecordParams = pathParams({ id: EXAMPLE_IDS.record })
const FileParams = pathParams({ id: EXAMPLE_IDS.record, fileId: EXAMPLE_IDS.file })

const BinarySchema = z.string().openapi({ format: 'binary' })

const fileResponse = (status: 200 | 201, description: string, example: object = FILE_EXAMPLE) => ({
  [status]: { description, content: jsonContent(FileSchema, example) },
})

/** Маршруты файлов записи вида `type` для `openapi()`. */
export function fileRoutes(type: FileRecordType) {
  const resource = FILE_RECORD_RESOURCE[type]
  const tags = [FILE_RECORD_TAG[type]]
  const record = FILE_RECORD_GENITIVE[type]
  return {
    list: keyRoute({
      method: 'get',
      path: '/{id}/files',
      tags,
      summary: `Файлы ${record}`,
      description: 'Новые сверху; курсорная выдача. Файлы в корзине не видны.',
      middleware: [requirePermission(resource, 'view')],
      request: { params: RecordParams, query: PageQuerySchema },
      responses: {
        200: {
          description: 'Страница файлов',
          content: jsonContent(pageSchema(FileSchema), { data: [FILE_EXAMPLE], next_cursor: null }),
        },
      },
    }),
    upload: keyRoute({
      method: 'post',
      path: '/{id}/files',
      tags,
      summary: `Приложить файл ${record}`,
      description: `Тело запроса целиком — содержимое файла, без \`multipart/form-data\`; имя — в \`?name=\`. До ${MAX_FILE_BYTES / 1024 / 1024} МБ: больше — 413 \`FILE_TOO_LARGE\`, пустое тело — 422 \`FILE_EMPTY\`. Автор файла — ключ запроса. Повтор с тем же \`Idempotency-Key\` и тем же файлом второй файл не создаёт; отказы 4xx у этого маршрута не сохраняются, и такой запрос можно повторить с прежним значением.`,
      middleware: [requirePermission(resource, 'edit')],
      request: {
        params: RecordParams,
        query: z.object({ name: FileNameSchema }),
        body: { required: true, content: { [OCTET_STREAM]: { schema: BinarySchema } } },
      },
      responses: fileResponse(201, 'Файл приложен'),
    }),
    link: keyRoute({
      method: 'post',
      path: '/{id}/files/link',
      tags,
      summary: `Добавить ${record} ссылку на файл`,
      description:
        'Название и адрес файла на другом сайте. Содержимое CRM не читает и не хранит, по адресу не ходит.',
      middleware: [requirePermission(resource, 'edit')],
      request: {
        params: RecordParams,
        ...jsonBody(LinkBody, { name: LINK_EXAMPLE.name, url: LINK_EXAMPLE.url }),
      },
      responses: fileResponse(201, 'Ссылка добавлена', LINK_EXAMPLE),
    }),
    download: keyRoute({
      method: 'get',
      path: '/{id}/files/{fileId}',
      tags,
      summary: `Скачать файл ${record}`,
      description:
        'Содержимое файла вложением. У ссылки содержимого в CRM нет — 409 `FILE_IS_LINK`, адрес — в поле `url` списка.',
      middleware: [requirePermission(resource, 'view')],
      request: { params: FileParams },
      responses: {
        200: {
          description: 'Содержимое; тип — `contentType` файла',
          content: { [OCTET_STREAM]: { schema: BinarySchema } },
        },
      },
    }),
    // Право «изменять» или «удалять» — по автору файла: проверка в deleteFile.
    remove: keyRoute({
      method: 'delete',
      path: '/{id}/files/{fileId}',
      tags,
      summary: `Убрать файл ${record} в корзину`,
      description:
        'Файл этого ключа — с правом «изменять» запись, чужой — с правом «удалять». Из корзины его возвращает `…/restore`; через 30 дней корзина стирает его.',
      middleware: [requirePermission(resource, 'view')],
      request: { params: FileParams },
      responses: { 204: { description: 'Файл в корзине' } },
    }),
    restore: keyRoute({
      method: 'post',
      path: '/{id}/files/{fileId}/restore',
      tags,
      summary: `Вернуть файл ${record} из корзины`,
      description:
        'Право «корзина: изменять» и запись в охвате изменения. Файла нет в корзине этой записи — 404 `FILE_NOT_FOUND`.',
      middleware: [requirePermission('trash', 'edit')],
      request: { params: FileParams },
      responses: fileResponse(200, 'Файл снова у записи'),
    }),
  }
}
