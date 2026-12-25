import {
  CHANGED_FIELDS,
  EVENT_ACTOR_SCHEMA,
  EVENT_CATALOG,
  EVENT_ID_PREFIX,
  EVENT_TYPES,
  type EventDefinition,
  type EventFactKind,
  type EventType,
  eventBodySchema,
  isChangedFieldsKind,
} from '@alpi/shared'

// Раздел `webhooks` описания API (OpenAPI 3.1; тикет crm-api/05): тело каждого типа события из
// каталога packages/shared/src/events — тот же каталог, по которому сервер проверяет тело перед
// записью (events/emit.ts), поэтому описание не расходится с тем, что уходит на адрес.

const ACTOR_REF = { $ref: '#/components/schemas/EventActor' }

/** Имя схемы тела в components: deal.stage_changed → EventDealStageChanged. */
export function eventSchemaName(type: EventType): string {
  return `Event${type
    .split(/[._]/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')}`
}

const DELIVERY = `Тело запроса POST на адрес автоматизации. Подпись и заголовки webhook-id, webhook-timestamp, webhook-signature — по Standard Webhooks. Тело «тонкое»: id и неизменяемые факты изменения, без имён, телефонов, email и значений пользовательских полей; актуальное состояние читайте через API ключом. События приходят о сделках всех воронок проекта, даже закрытых роли ключа: такую сделку API ключу не отдаст (404). Телефон контакта там — как его ввели: он может быть без «+» и кода страны, и один номер бывает у нескольких клиентов. Тело меняется только добавлением полей.`

/** Предупреждение у событий об изменении полей (тикет crm-integrations-api/32). */
const LOOP_WARNING =
  'Осторожно, петля: сервис, который по этому событию правит ту же запись, получит событие о своей правке и поправит её снова. Свои правки узнавайте по data.actor (type: api_key, id — ваш ключ) и пропускайте или меняйте запись, только когда значение действительно другое: правка без изменений события не даёт.'

/** Выдуманные id примеров: последние цифры — номер. */
const exampleId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

/** Выдуманное значение факта вида `kind`; `n` — номер факта в событии. */
function exampleFact(kind: EventFactKind, n: number): unknown {
  if (isChangedFieldsKind(kind)) {
    // Поле записи и пользовательское поле — своим id.
    return kind === 'note_fields' ? ['text'] : [CHANGED_FIELDS[kind][0], exampleId(90)]
  }
  switch (kind) {
    case 'uuid':
    case 'uuid_or_null':
      return exampleId(n)
    case 'user':
    case 'user_or_null':
      return `user-${n}`
    case 'placement':
      return { pipeline_id: exampleId(n * 10), stage_id: exampleId(n * 10 + 1) }
    case 'text_or_null':
      return 'form-1'
    case 'boolean':
      return true
    case 'time_or_null':
      return '2026-12-24T09:00:00.000Z'
    case 'count':
    case 'count_or_null':
      return n
    case 'operation_kind':
      return 'bulk'
  }
}

/** Заметка и файл прикреплены к одной записи: в примере — к сделке. */
const ATTACHED_TO_DEAL = { contact_id: null, organization_id: null }
const FILE_OF_DEAL = { ...ATTACHED_TO_DEAL, task_id: null }

/** Пример тела события `type` на выдуманных данных. */
export function eventExample(type: EventType) {
  const { entity, facts }: EventDefinition = EVENT_CATALOG[type]
  return {
    type,
    timestamp: '2026-12-24T09:30:00.000Z',
    data: {
      event_id: `${EVENT_ID_PREFIX}${exampleId(1)}`,
      project_id: exampleId(2),
      ...Object.fromEntries(
        Object.entries(facts).map(([name, kind], i) => [name, exampleFact(kind, i + 3)]),
      ),
      ...(entity === 'note' ? ATTACHED_TO_DEAL : {}),
      ...(entity === 'file' ? FILE_OF_DEAL : {}),
      actor: { type: 'api_key', id: exampleId(80) },
    },
  }
}

/** Схемы тел событий для components.schemas и раздел webhooks со ссылками на них. */
export function eventWebhooks() {
  const schemas: Record<string, unknown> = { EventActor: EVENT_ACTOR_SCHEMA }
  const webhooks: Record<string, unknown> = {}
  for (const type of EVENT_TYPES) {
    const name = eventSchemaName(type)
    const schema = eventBodySchema(type, ACTOR_REF)
    schemas[name] = schema
    webhooks[type] = {
      post: {
        summary: schema.description,
        description: type.endsWith('.updated') ? `${DELIVERY} ${LOOP_WARNING}` : DELIVERY,
        operationId: `event_${type.replace('.', '_')}`,
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: `#/components/schemas/${name}` },
              example: eventExample(type),
            },
          },
        },
        responses: {
          '2XX': { description: 'Событие принято' },
        },
      },
    }
  }
  return { schemas, webhooks }
}
