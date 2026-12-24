import {
  MAX_NOTE_DEPTH,
  MAX_NOTE_INPUT_LENGTH,
  MAX_NOTE_LENGTH,
  MAX_NOTE_SPAN,
  NOTE_PREVIEW_LENGTH,
} from '@alpi/shared'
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
  ENTITY_GENITIVE,
  ENTITY_PATH,
  ENTITY_RESOURCE,
  ENTITY_TAG,
  ENTITY_TYPES,
  type EntityType,
} from '../timeline/entity.ts'

// Заметки записи, открытые ключу API (тикет crm-api/04; spec.md эпика, «Заметки по ключу»), в
// описании OpenAPI: список, создание, изменение и удаление своей заметки. Файлы — files/openapi.ts.
// Те же маршруты обслуживают сессию apps/web (кроме PUT — только сессия). Примеры —
// выдуманные.
//
// Закреплённые заметки (тикет crm-pipedrive-look/02): закрепить и открепить любую заметку записи
// (`PUT` и `DELETE .../pin`), `pinned` при создании, отбор `?pinned=` и `pinnedAt` в ответе.
//
// Длинные заметки и таблицы (тикет crm-deals/24): до MAX_NOTE_LENGTH символов очищенного HTML.
// Список отдаёт начало (notePreview) и `truncated`, весь текст — `GET .../notes/{noteId}`.

/**
 * Наибольшее тело запроса с заметкой (app.ts, hasLongText): заметка в MAX_NOTE_LENGTH украинских
 * букв, записанных в JSON как `\uXXXX` (6 байт на букву), и MAX_NOTE_INPUT_LENGTH букв в UTF-8.
 */
export const MAX_NOTE_BODY_BYTES = 1024 * 1024

const NOTE_PATH = new RegExp(
  `^/v1/(${ENTITY_TYPES.map((type) => ENTITY_PATH[type]).join('|')})/[^/]+/notes(/[^/]+)?$`,
)

/** Запись текста заметки: POST `…/notes`, PATCH и PUT `…/notes/<id>`. */
export function isNoteWrite(method: string, path: string): boolean {
  const match = NOTE_PATH.exec(path)
  if (!match) return false
  return match[2] === undefined ? method === 'POST' : method === 'PATCH' || method === 'PUT'
}

const NOTE_TEXT_DESCRIPTION =
  'HTML из белого списка, очищается сервером: p, br, b/strong, i/em, u, s/strike, ul, ol, li, ' +
  'blockquote, a (href — http, https, mailto, tel), img (src — путь файла CRM этого проекта ' +
  '`/v1/{deals|contacts|organizations}/<id>/files/<id>`, картинка JPEG, PNG, WebP или GIF по содержимому; alt). ' +
  `Таблица — table, tr, th, td с colspan и rowspan до ${MAX_NOTE_SPAN}; thead, tbody и tfoot ` +
  'снимаются, ячейки thead становятся th. Остальное удаляется, текст остаётся. Простой текст ' +
  `без тегов сохраняется экранированным, переносы строк — <br>. Не больше ${MAX_NOTE_INPUT_LENGTH} символов на входе, теги вложены не ` +
  `глубже ${MAX_NOTE_DEPTH}, не больше ${MAX_NOTE_LENGTH} символов после очистки; иначе или ` +
  'пустая после очистки — 400 INVALID_NOTE с причиной в `details.reason`: too_long (и предел ' +
  '`details.max`), too_deep или empty.'

/** Больше закреплённых заметок у одной записи нельзя — как в Pipedrive. */
export const MAX_PINNED_NOTES = 100

const EXAMPLE_IDS = {
  record: '3f6b2c1e-8a4d-4e7f-9b21-5c0d7e9a1b42',
  note: '5c1e7a3b-9d2f-4b6e-8a0c-4e7d1b9f3a26',
  apiKey: '1b8d4f6a-2c9e-4a7b-9e3d-6f0a2c8e4b17',
}

const NOTE_EXAMPLE = {
  id: EXAMPLE_IDS.note,
  text: 'Клієнт просить передзвонити після 18:00.',
  authorId: null,
  authorApiKeyId: EXAMPLE_IDS.apiKey,
  authorName: 'Інтеграція n8n',
  createdAt: '2026-11-04T10:20:00.000Z',
  updatedAt: '2026-11-04T10:20:00.000Z',
  editedAt: null,
  editedByName: null,
  pinnedAt: null,
  truncated: false,
}

const LIST_TEXT_DESCRIPTION = `В списке заметок — начало длинной заметки: до ${NOTE_PREVIEW_LENGTH} символов HTML, теги закрыты; весь текст — \`GET /v1/<раздел>/{id}/notes/{noteId}\`.`

const PINNED_EXAMPLE = { ...NOTE_EXAMPLE, pinnedAt: '2026-11-04T10:25:00.000Z' }

export const NoteSchema = z
  .object({
    id: IdSchema,
    text: z.string().openapi({ description: `${NOTE_TEXT_DESCRIPTION} ${LIST_TEXT_DESCRIPTION}` }),
    authorId: z.string().nullable().openapi({ description: 'Автор-пользователь; null — ключ API' }),
    authorApiKeyId: IdSchema.nullable().openapi({ description: 'Автор — ключ API; иначе null' }),
    authorName: z.string().nullable().openapi({
      description: 'Имя пользователя или название ключа API',
    }),
    createdAt: IsoTimeSchema,
    updatedAt: IsoTimeSchema,
    editedAt: IsoTimeSchema.nullable().openapi({
      description:
        'Когда текст меняли последний раз; null — не меняли или последний текст пришёл из Pipedrive. Автор заметки при правке прежний',
    }),
    editedByName: z.string().nullable().openapi({
      description: 'Кто изменил текст последним: имя пользователя или название ключа API',
    }),
    pinnedAt: IsoTimeSchema.nullable().openapi({
      description: 'Закреплена с этого момента; null — не закреплена',
    }),
    truncated: z.boolean().openapi({
      description:
        'true — в `text` только начало заметки, так бывает только в списке. Не записывайте такой ' +
        'текст обратно: конец заметки потеряется',
    }),
  })
  .openapi('Note')

const NoteBody = z.strictObject({
  // Длину проверяет readNoteText: у отказа есть причина.
  text: z
    .string()
    .openapi({ description: NOTE_TEXT_DESCRIPTION, maxLength: MAX_NOTE_INPUT_LENGTH }),
})

const CreateNoteBody = NoteBody.extend({
  pinned: z
    .boolean()
    .optional()
    .openapi({
      description: `true — сразу закрепить; у записи не больше ${MAX_PINNED_NOTES} закреплённых заметок`,
    }),
})

const NotesQuery = PageQuerySchema.extend({
  pinned: z
    .enum(['true', 'false'])
    .optional()
    .openapi({ description: 'true — только закреплённые, false — только незакреплённые' }),
})

const RecordParams = pathParams({ id: EXAMPLE_IDS.record })
const NoteParams = pathParams({ id: EXAMPLE_IDS.record, noteId: EXAMPLE_IDS.note })

const noteResponse = (status: 200 | 201, description: string) => ({
  [status]: { description, content: jsonContent(NoteSchema, NOTE_EXAMPLE) },
})

/** Маршруты заметок записи вида `type` для `openapi()`. */
export function noteRoutes(type: EntityType) {
  const resource = ENTITY_RESOURCE[type]
  const tags = [ENTITY_TAG[type]]
  const record = ENTITY_GENITIVE[type]
  return {
    list: keyRoute({
      method: 'get',
      path: '/{id}/notes',
      tags,
      summary: `Заметки ${record}`,
      description: `Новые сверху; курсорная выдача. \`?pinned=\` — отбор закреплённых или незакреплённых, порядок тот же. Заметка длиннее ${NOTE_PREVIEW_LENGTH} символов приходит началом, с \`truncated: true\`. Запись вне охвата чтения — 404.`,
      middleware: [requirePermission(resource, 'view')],
      request: { params: RecordParams, query: NotesQuery },
      responses: {
        200: {
          description: 'Страница заметок',
          content: jsonContent(pageSchema(NoteSchema), { data: [NOTE_EXAMPLE], next_cursor: null }),
        },
      },
    }),
    get: keyRoute({
      method: 'get',
      path: '/{id}/notes/{noteId}',
      tags,
      summary: `Заметка ${record}`,
      description:
        'Весь текст заметки, с теми же правами, что список. Заметка в корзине или другой записи — 404 `NOTE_NOT_FOUND`.',
      middleware: [requirePermission(resource, 'view')],
      request: { params: NoteParams },
      responses: noteResponse(200, 'Заметка'),
    }),
    create: keyRoute({
      method: 'post',
      path: '/{id}/notes',
      tags,
      summary: `Добавить заметку ${record}`,
      description:
        'Автор заметки — ключ запроса. Нужно право «изменять» и запись в охвате изменения. Заметку ключом создают только этим маршрутом, у своей записи: общего `POST /v1/notes` для ключа нет — 403 `API_KEY_NOT_ALLOWED`.',
      middleware: [requirePermission(resource, 'edit')],
      request: {
        params: RecordParams,
        ...jsonBody(CreateNoteBody, { text: NOTE_EXAMPLE.text, pinned: true }),
      },
      responses: noteResponse(201, 'Заметка создана'),
    }),
    update: keyRoute({
      method: 'patch',
      path: '/{id}/notes/{noteId}',
      tags,
      summary: `Изменить заметку ${record}`,
      description:
        'Только свою заметку (автор — этот ключ), с правом «изменять» запись; чужую — 403. Прежний текст остаётся в истории заметки.',
      middleware: [requirePermission(resource, 'view')],
      request: { params: NoteParams, ...jsonBody(NoteBody, { text: 'Передзвонити завтра.' }) },
      responses: noteResponse(200, 'Заметка после изменения'),
    }),
    remove: keyRoute({
      method: 'delete',
      path: '/{id}/notes/{noteId}',
      tags,
      summary: `Удалить заметку ${record}`,
      description:
        'Только свою заметку (автор — этот ключ), с правом «изменять» запись; чужую — 403. Заметка уходит в корзину и через 30 дней стирается.',
      middleware: [requirePermission(resource, 'view')],
      request: { params: NoteParams },
      responses: { 204: { description: 'Заметка в корзине' } },
    }),
    pin: keyRoute({
      method: 'put',
      path: '/{id}/notes/{noteId}/pin',
      tags,
      summary: `Закрепить заметку ${record}`,
      description: `Любую заметку записи, не только свою: право «изменять» и запись в охвате изменения. Повтор ничего не меняет. Заметка в корзине — 404 \`NOTE_NOT_FOUND\`; у записи уже ${MAX_PINNED_NOTES} закреплённых — 422 \`PIN_LIMIT_REACHED\`. «Час оновлення» сделки не сдвигает.`,
      middleware: [requirePermission(resource, 'edit')],
      request: { params: NoteParams },
      responses: {
        200: { description: 'Заметка', content: jsonContent(NoteSchema, PINNED_EXAMPLE) },
      },
    }),
    unpin: keyRoute({
      method: 'delete',
      path: '/{id}/notes/{noteId}/pin',
      tags,
      summary: `Открепить заметку ${record}`,
      description:
        'Любую заметку записи, с теми же правами, что закрепление. Повтор ничего не меняет. Заметка в корзине — 404 `NOTE_NOT_FOUND`.',
      middleware: [requirePermission(resource, 'edit')],
      request: { params: NoteParams },
      responses: noteResponse(200, 'Заметка'),
    }),
  }
}
