// Каталог событий (тикет crm-api/05; GLOSSARY.md, «Событие»): какие события пишет CRM, что лежит
// в их теле и как тело проверяется. Один каталог для сервера (apps/api/src/events/emit.ts — тело
// проверяется перед записью), описания API (раздел `webhooks` в /api/v1/openapi.json) и тестов.
//
// Тело — «тонкое» событие по Standard Webhooks: тип, время и `data` — id события, проекта и
// сущности, неизменяемые факты изменения и автор (только тип и id). Имён, телефонов, email и
// значений пользовательских полей в теле нет: актуальное состояние автоматизация читает через
// API ключом со своими правами. Тело меняется только добавлением полей; ломающее изменение —
// новый тип события.
//
// Новый тип (регистрации, платежи, звонки, задачи — их эпики) добавляется строкой в
// EVENT_CATALOG и вызовом emitEvent в той же транзакции, что изменение.

import {
  CHANGED_FIELDS,
  type ChangedFieldsKind,
  isChangedFieldsKind,
  MAX_CHANGED_FIELDS,
} from './changed-fields.ts'

/** Наибольший размер тела события в байтах (UTF-8 JSON). */
export const EVENT_BODY_MAX_BYTES = 20 * 1024

/** Начало id события: `evt_` и UUID. Тот же id — заголовок `webhook-id` при доставке. */
export const EVENT_ID_PREFIX = 'evt_'

/**
 * Вид факта в `data`:
 * - `uuid` — id записи CRM (сделка, воронка, этап, контакт, причина проигрыша);
 * - `user_or_null` — id пользователя или null (без ответственного — общая очередь);
 * - `user` — id пользователя (ответственный задачи: у неё он есть всегда);
 * - `placement` — воронка и этап: `{ pipeline_id, stage_id }`;
 * - `text_or_null` — короткая строка (до EVENT_TEXT_MAX_LENGTH символов) или null: например,
 *   форма регистрации; не имя, не телефон и не email;
 * - `boolean` — да/нет;
 * - `uuid_or_null` — id записи CRM или null;
 * - `time_or_null` — время ISO 8601 в UTC или null;
 * - `count` — число: целое, не меньше нуля (тикет crm-history/06: сколько записей вернулось);
 * - `count_or_null` — такое же число или null;
 * - `operation_kind` — чью операцию откатили: `bulk` — массовую, `api_key` — изменения ключа API;
 * - `deal_fields`, `contact_fields`, `organization_fields`, `note_fields` — изменённые поля записи
 *   без значений (CHANGED_FIELDS): список имён, пользовательское поле — своим id; null — полей
 *   больше MAX_CHANGED_FIELDS (тикет crm-integrations-api/32).
 */
export type EventFactKind =
  | 'uuid'
  | 'user_or_null'
  | 'user'
  | 'placement'
  | 'text_or_null'
  | 'boolean'
  | 'uuid_or_null'
  | 'time_or_null'
  | 'count'
  | 'count_or_null'
  | 'operation_kind'
  | ChangedFieldsKind

/** Вид откаченной операции в событии `operation.undone`. */
export type EventOperationKind = 'bulk' | 'api_key'

export const EVENT_OPERATION_KINDS: readonly EventOperationKind[] = ['bulk', 'api_key']

/** Наибольшая длина факта `text_or_null`. */
export const EVENT_TEXT_MAX_LENGTH = 2000

/**
 * Тип сущности события. `operation` — операция истории изменений (тикет crm-history/06): у
 * `operation.undone` это откат. `task` — задача (тикет crm-tasks/04).
 */
export type EventEntity =
  | 'deal'
  | 'contact'
  | 'registration'
  | 'webinar_view'
  | 'operation'
  | 'task'
  | 'organization'
  | 'note'
  | 'file'

/** Описание типа события в каталоге. */
export interface EventDefinition {
  /** Тип сущности; её id в `data` — факт `entityFact` (по умолчанию `<entity>_id`). */
  entity: EventEntity
  /**
   * Факт с id сущности, если он называется не `<entity>_id`: у `operation.undone` сущность —
   * откат (`undo_id`), а `operation_id` — откаченная операция, как в `reason`. Только один из
   * фактов `facts` этого типа вида `uuid` (проверка при сборке — EventEntityFactsChecked).
   */
  entityFact?: string
  /** Когда событие пишется — для описания API. */
  summary: string
  /** Факты изменения в `data`, по порядку. */
  facts: Readonly<Record<string, EventFactKind>>
}

export const EVENT_CATALOG = {
  'deal.created': {
    entity: 'deal',
    summary: 'Создана сделка; contact_id — её основной контакт или null, если сделка без контакта',
    facts: { deal_id: 'uuid', pipeline_id: 'uuid', stage_id: 'uuid', contact_id: 'uuid_or_null' },
  },
  'deal.stage_changed': {
    entity: 'deal',
    summary: 'Сменился этап сделки, в том числе при переносе в другую воронку',
    facts: { deal_id: 'uuid', from: 'placement', to: 'placement' },
  },
  'deal.won': {
    entity: 'deal',
    summary: 'Сделка выиграна',
    facts: { deal_id: 'uuid', stage_id: 'uuid' },
  },
  'deal.lost': {
    entity: 'deal',
    summary:
      'Сделка проиграна; lost_reason_id — причина из справочника, null — причина введена свободным текстом (сам текст в событие не входит) или не указана: различает их `lostReasonText` сделки',
    facts: { deal_id: 'uuid', stage_id: 'uuid', lost_reason_id: 'uuid_or_null' },
  },
  'deal.reopened': {
    entity: 'deal',
    summary: 'Выигранная или проигранная сделка открыта заново',
    facts: { deal_id: 'uuid', stage_id: 'uuid' },
  },
  'deal.owner_changed': {
    entity: 'deal',
    summary:
      'Сменился ответственный за сделку, в том числе снят (общая очередь) или сделку взяли в работу; null — без ответственного',
    facts: { deal_id: 'uuid', from_user_id: 'user_or_null', to_user_id: 'user_or_null' },
  },
  'deal.archived': {
    entity: 'deal',
    summary: 'Сделка архивирована',
    facts: { deal_id: 'uuid' },
  },
  'deal.unarchived': {
    entity: 'deal',
    summary: 'Сделка возвращена из архива',
    facts: { deal_id: 'uuid' },
  },
  'deal.merged': {
    entity: 'deal',
    summary:
      'Две сделки объединены: deal_id — оставшаяся, merged_deal_id — слитая (скрыта, запрос по её id — 404 DEAL_MERGED)',
    facts: { deal_id: 'uuid', merged_deal_id: 'uuid' },
  },
  'deal.unmerged': {
    entity: 'deal',
    summary:
      'Слияние сделок отменено: merged_deal_id снова доступна, ей вернулось то, что перешло к deal_id',
    facts: { deal_id: 'uuid', merged_deal_id: 'uuid' },
  },
  // События об изменении записей (тикет crm-integrations-api/32): одна правка — одно событие,
  // значений нет (changed-fields.ts). Пишет их events/record-events.ts по истории изменений.
  'deal.updated': {
    entity: 'deal',
    summary:
      'Изменились поля сделки: changed_fields — какие, без значений. Одна правка — одно событие, сколько бы полей она ни меняла. Этап, итог, ответственный и архив — свои события, здесь их нет',
    facts: { deal_id: 'uuid', changed_fields: 'deal_fields' },
  },
  'deal.trashed': {
    entity: 'deal',
    summary: 'Сделка убрана в корзину проекта: запрос по её id — 404',
    facts: { deal_id: 'uuid' },
  },
  'deal.restored': {
    entity: 'deal',
    summary: 'Сделка возвращена из корзины; пока она там лежала, она могла измениться',
    facts: { deal_id: 'uuid' },
  },
  'contact.created': {
    entity: 'contact',
    summary:
      'Создан контакт: все его поля, в том числе должность и день рождения, читайте через API по правам ключа, в событии их нет',
    facts: { contact_id: 'uuid' },
  },
  'contact.possible_duplicate': {
    entity: 'contact',
    summary: 'Контакт получил отметку «возможный дубль» (его email уже есть у другого контакта)',
    facts: { contact_id: 'uuid' },
  },
  'contact.merged': {
    entity: 'contact',
    summary:
      'Два контакта объединены: contact_id — оставшийся, merged_contact_id — слитый (скрыт, запрос по его id — 404 CONTACT_MERGED)',
    facts: { contact_id: 'uuid', merged_contact_id: 'uuid' },
  },
  'contact.unmerged': {
    entity: 'contact',
    summary:
      'Слияние контактов отменено: merged_contact_id снова доступен, ему вернулось то, что перешло к contact_id',
    facts: { contact_id: 'uuid', merged_contact_id: 'uuid' },
  },
  'contact.updated': {
    entity: 'contact',
    summary:
      'Изменились поля контакта: changed_fields — какие, без значений. Одна правка — одно событие. Появление отметки «возможный дубль» — своё событие contact.possible_duplicate, снятие — здесь (possibleDuplicate)',
    facts: { contact_id: 'uuid', changed_fields: 'contact_fields' },
  },
  'contact.trashed': {
    entity: 'contact',
    summary: 'Контакт убран в корзину проекта: запрос по его id — 404',
    facts: { contact_id: 'uuid' },
  },
  'contact.restored': {
    entity: 'contact',
    summary: 'Контакт возвращён из корзины; пока он там лежал, он мог измениться',
    facts: { contact_id: 'uuid' },
  },
  'organization.created': {
    entity: 'organization',
    summary: 'Создана организация',
    facts: { organization_id: 'uuid' },
  },
  'organization.updated': {
    entity: 'organization',
    summary:
      'Изменились поля организации: changed_fields — какие, без значений. Одна правка — одно событие',
    facts: { organization_id: 'uuid', changed_fields: 'organization_fields' },
  },
  'organization.trashed': {
    entity: 'organization',
    summary: 'Организация убрана в корзину проекта: запрос по её id — 404',
    facts: { organization_id: 'uuid' },
  },
  'organization.restored': {
    entity: 'organization',
    summary: 'Организация возвращена из корзины; пока она там лежала, она могла измениться',
    facts: { organization_id: 'uuid' },
  },
  'note.created': {
    entity: 'note',
    summary:
      'Добавлена заметка; deal_id, contact_id, organization_id — запись, к которой она прикреплена (заполнен один), текст читайте через API',
    facts: {
      note_id: 'uuid',
      deal_id: 'uuid_or_null',
      contact_id: 'uuid_or_null',
      organization_id: 'uuid_or_null',
    },
  },
  'note.updated': {
    entity: 'note',
    summary:
      'Изменилась заметка: changed_fields — text (текст) или pinnedAt (закрепили или открепили), без значений',
    facts: {
      note_id: 'uuid',
      deal_id: 'uuid_or_null',
      contact_id: 'uuid_or_null',
      organization_id: 'uuid_or_null',
      changed_fields: 'note_fields',
    },
  },
  'note.trashed': {
    entity: 'note',
    summary: 'Заметка удалена: запрос по её id — 404',
    facts: {
      note_id: 'uuid',
      deal_id: 'uuid_or_null',
      contact_id: 'uuid_or_null',
      organization_id: 'uuid_or_null',
    },
  },
  'note.restored': {
    entity: 'note',
    summary: 'Заметка возвращена из корзины; отмена могла вернуть ей и прежний текст',
    facts: {
      note_id: 'uuid',
      deal_id: 'uuid_or_null',
      contact_id: 'uuid_or_null',
      organization_id: 'uuid_or_null',
    },
  },
  'file.created': {
    entity: 'file',
    summary:
      'Добавлен файл или ссылка на файл; deal_id, contact_id, organization_id — запись, к которой он прикреплён (заполнен один), название читайте через API',
    facts: {
      file_id: 'uuid',
      deal_id: 'uuid_or_null',
      contact_id: 'uuid_or_null',
      organization_id: 'uuid_or_null',
    },
  },
  'file.trashed': {
    entity: 'file',
    summary: 'Файл удалён: через API он больше не доступен',
    facts: {
      file_id: 'uuid',
      deal_id: 'uuid_or_null',
      contact_id: 'uuid_or_null',
      organization_id: 'uuid_or_null',
    },
  },
  'file.restored': {
    entity: 'file',
    summary: 'Файл возвращён из корзины и снова доступен через API',
    facts: {
      file_id: 'uuid',
      deal_id: 'uuid_or_null',
      contact_id: 'uuid_or_null',
      organization_id: 'uuid_or_null',
    },
  },
  'registration.created': {
    entity: 'registration',
    summary:
      'Принята регистрация от источника (тикет crm-intake/06): в какой контакт и сделку она легла; deal_created и contact_created — созданы ли они этой регистрацией; form — форма из запроса или null',
    facts: {
      registration_id: 'uuid',
      contact_id: 'uuid',
      deal_id: 'uuid',
      source_id: 'uuid',
      form: 'text_or_null',
      deal_created: 'boolean',
      contact_created: 'boolean',
    },
  },
  'webinar.viewed': {
    entity: 'webinar_view',
    summary:
      'Пришёл просмотр вебинара от источника (тикет crm-intake/17): одно событие на просмотр, сразу при приёме. contact_id — клиент или null, если его в CRM ещё нет: появится — второго события не будет; registration_id и deal_id — регистрация на этот вебинар и её сделка или null; webinar — название, как пришло; minutes — сколько минут смотрел',
    facts: {
      webinar_view_id: 'uuid',
      contact_id: 'uuid_or_null',
      registration_id: 'uuid_or_null',
      deal_id: 'uuid_or_null',
      source_id: 'uuid',
      webinar: 'text_or_null',
      started_at: 'time_or_null',
      finished_at: 'time_or_null',
      minutes: 'count_or_null',
    },
  },
  'operation.undone': {
    entity: 'operation',
    entityFact: 'undo_id',
    summary:
      'Откат операции закончен (тикет crm-history/06): одно событие в конце отката, той же транзакцией. undo_id — откат; operation_id — откаченная операция (null — откат всех изменений ключа за период); kind — bulk (массовая операция) или api_key (изменения ключа API: api_key_id, при откате за период — period_from и period_to); reverted и skipped — сколько записей вернулось и сколько пропущено. Изменения отката приходят обычными событиями с полем reason',
    facts: {
      undo_id: 'uuid',
      operation_id: 'uuid_or_null',
      kind: 'operation_kind',
      api_key_id: 'uuid_or_null',
      period_from: 'time_or_null',
      period_to: 'time_or_null',
      reverted: 'count',
      skipped: 'count',
    },
  },
  'task.created': {
    entity: 'task',
    summary:
      'Создана задача (тикет crm-tasks/04): deal_id — сделка задачи или null, owner_id — ответственный',
    facts: { task_id: 'uuid', deal_id: 'uuid_or_null', owner_id: 'user' },
  },
  'task.updated': {
    entity: 'task',
    summary:
      'Изменены поля задачи (тема, тип, время, место, ответственный, сделка, люди, заметка…), в том числе задача снова открыта после выполнения; deal_id и owner_id — после изменения',
    facts: { task_id: 'uuid', deal_id: 'uuid_or_null', owner_id: 'user' },
  },
  'task.completed': {
    entity: 'task',
    summary: 'Задача отмечена выполненной; результат читайте через API',
    facts: { task_id: 'uuid', deal_id: 'uuid_or_null', owner_id: 'user' },
  },
  'task.deleted': {
    entity: 'task',
    summary: 'Задача удалена в корзину проекта',
    facts: { task_id: 'uuid', deal_id: 'uuid_or_null', owner_id: 'user' },
  },
} as const satisfies Record<string, EventDefinition>

export type EventType = keyof typeof EVENT_CATALOG

/** Имя факта с id сущности события `T`: `entityFact` из каталога, иначе `<entity>_id`. */
export type EventEntityFact<T extends EventType> = (typeof EVENT_CATALOG)[T] extends {
  entityFact: infer F extends string
}
  ? F
  : `${(typeof EVENT_CATALOG)[T]['entity']}_id`

/** Только `true`: иначе — ошибка сборки в EventEntityFactsChecked. */
type AssertTrue<Ok extends true> = Ok

/**
 * Проверка каталога при сборке: факт сущности каждого типа — его факт вида `uuid` (id сущности
 * пишется в webhook_event.entity_id). Опечатка в `entityFact` — ошибка tsc здесь.
 */
export type EventEntityFactsChecked = AssertTrue<
  {
    [T in EventType]: EventEntityFact<T> extends infer F extends
      keyof (typeof EVENT_CATALOG)[T]['facts']
      ? (typeof EVENT_CATALOG)[T]['facts'][F] extends 'uuid'
        ? true
        : false
      : false
  }[EventType]
>

/** Имя факта с id сущности события `type` (EventEntityFact). */
export function eventEntityFact<T extends EventType>(type: T): EventEntityFact<T> {
  const definition: EventDefinition = EVENT_CATALOG[type]
  return (definition.entityFact ?? `${definition.entity}_id`) as EventEntityFact<T>
}

export const EVENT_TYPES = Object.keys(EVENT_CATALOG) as EventType[]

/** Воронка и этап сделки. */
export interface EventPlacement {
  pipeline_id: string
  stage_id: string
}

type FactValue<K> = K extends 'uuid'
  ? string
  : K extends 'user_or_null'
    ? string | null
    : K extends 'user'
      ? string
      : K extends 'placement'
        ? EventPlacement
        : K extends 'text_or_null'
          ? string | null
          : K extends 'boolean'
            ? boolean
            : K extends 'uuid_or_null'
              ? string | null
              : K extends 'time_or_null'
                ? string | null
                : K extends 'count'
                  ? number
                  : K extends 'count_or_null'
                    ? number | null
                    : K extends 'operation_kind'
                      ? EventOperationKind
                      : K extends ChangedFieldsKind
                        ? readonly string[] | null
                        : never

/** Факты изменения события `T` — то, что передаёт вызывающий. */
export type EventFacts<T extends EventType> = {
  -readonly [F in keyof (typeof EVENT_CATALOG)[T]['facts']]: FactValue<
    (typeof EVENT_CATALOG)[T]['facts'][F]
  >
}

/**
 * Автор события: пользователь (id Better Auth), ключ API (uuid) или источник регистраций (uuid,
 * тикет crm-intake/03 — изменения приёма регистраций). Без имени.
 */
export interface EventActor {
  type: 'user' | 'api_key' | 'intake_source'
  id: string
}

/**
 * Причина изменения (тикет crm-history/06): есть только у событий, записанных откатом операции
 * истории изменений; у остальных поля `reason` в `data` нет. `operation_id` — откатываемая
 * операция, null — откат всех изменений ключа API за период (операций много: ключ и период — в
 * `operation.undone`); `undo_id` — сам откат, тот же, что в его `operation.undone`.
 */
export interface EventReason {
  type: 'undo'
  operation_id: string | null
  undo_id: string
}

/** Тело события, как его получает адрес автоматизации. */
export interface EventBody<T extends EventType = EventType> {
  type: T
  /** Время события, ISO 8601 в UTC. */
  timestamp: string
  data: { event_id: string; project_id: string } & EventFacts<T> & {
      actor: EventActor
      reason?: EventReason
    }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const EVENT_ID = /^evt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** id пользователя Better Auth — 32 символа; с запасом, как MAX_USER_ID в API. */
const MAX_USER_ID = 100
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/

/** Длина строки в байтах UTF-8 (без TextEncoder: пакет общий для сервера и клиента). */
function utf8Length(text: string): number {
  let bytes = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return bytes
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isUuid = (value: unknown) => typeof value === 'string' && UUID.test(value)

const isUserId = (value: unknown) =>
  typeof value === 'string' && value !== '' && value.length <= MAX_USER_ID

/** Ключи объекта — ровно `keys` (порядок не важен); иначе — первый лишний или недостающий. */
function keysProblem(value: Record<string, unknown>, keys: readonly string[], path: string) {
  const extra = Object.keys(value).find((key) => !keys.includes(key))
  if (extra !== undefined) return `${path}.${extra}: лишнее поле`
  const missing = keys.find((key) => !(key in value))
  return missing === undefined ? null : `${path}.${missing}: нет поля`
}

/** `changed_fields`: непустой список без повторов из имён CHANGED_FIELDS и id полей или null. */
function changedFieldsProblem(kind: ChangedFieldsKind, value: unknown, path: string) {
  if (value === null) return null
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CHANGED_FIELDS) {
    return `${path}: ожидается список из 1–${MAX_CHANGED_FIELDS} полей или null`
  }
  if (new Set(value).size !== value.length) return `${path}: поле названо дважды`
  const names: readonly string[] = CHANGED_FIELDS[kind]
  // Заметка пользовательских полей не имеет.
  const known = (field: unknown) =>
    names.includes(field as string) || (kind !== 'note_fields' && isUuid(field))
  return value.every(known) ? null : `${path}: неизвестное поле`
}

function factProblem(kind: EventFactKind, value: unknown, path: string): string | null {
  if (isChangedFieldsKind(kind)) return changedFieldsProblem(kind, value, path)
  switch (kind) {
    case 'uuid':
      return isUuid(value) ? null : `${path}: ожидается uuid`
    case 'user_or_null':
      return value === null || isUserId(value)
        ? null
        : `${path}: ожидается id пользователя или null`
    case 'user':
      return isUserId(value) ? null : `${path}: ожидается id пользователя`
    case 'placement': {
      if (!isObject(value)) return `${path}: ожидается { pipeline_id, stage_id }`
      return (
        keysProblem(value, ['pipeline_id', 'stage_id'], path) ??
        (isUuid(value.pipeline_id) ? null : `${path}.pipeline_id: ожидается uuid`) ??
        (isUuid(value.stage_id) ? null : `${path}.stage_id: ожидается uuid`)
      )
    }
    case 'text_or_null':
      return value === null || (typeof value === 'string' && value.length <= EVENT_TEXT_MAX_LENGTH)
        ? null
        : `${path}: ожидается строка до ${EVENT_TEXT_MAX_LENGTH} символов или null`
    case 'boolean':
      return typeof value === 'boolean' ? null : `${path}: ожидается true или false`
    case 'uuid_or_null':
      return value === null || isUuid(value) ? null : `${path}: ожидается uuid или null`
    case 'time_or_null':
      return value === null || (typeof value === 'string' && ISO_UTC.test(value))
        ? null
        : `${path}: ожидается время ISO 8601 в UTC или null`
    case 'count':
      return Number.isSafeInteger(value) && (value as number) >= 0
        ? null
        : `${path}: ожидается целое число от 0`
    case 'count_or_null':
      return value === null || factProblem('count', value, path) === null
        ? null
        : `${path}: ожидается целое число от 0 или null`
    case 'operation_kind':
      return EVENT_OPERATION_KINDS.includes(value as EventOperationKind)
        ? null
        : `${path}: ожидается ${EVENT_OPERATION_KINDS.join(' или ')}`
  }
}

/** Причина изменения (EventReason): ровно type, operation_id и undo_id. */
function reasonProblem(value: unknown): string | null {
  if (!isObject(value)) return 'data.reason: ожидается { type, operation_id, undo_id }'
  return (
    keysProblem(value, ['type', 'operation_id', 'undo_id'], 'data.reason') ??
    (value.type === 'undo' ? null : 'data.reason.type: ожидается undo') ??
    factProblem('uuid_or_null', value.operation_id, 'data.reason.operation_id') ??
    factProblem('uuid', value.undo_id, 'data.reason.undo_id')
  )
}

function actorProblem(value: unknown): string | null {
  if (!isObject(value)) return 'data.actor: ожидается { type, id }'
  const keys = keysProblem(value, ['type', 'id'], 'data.actor')
  if (keys) return keys
  if (value.type === 'user') return isUserId(value.id) ? null : 'data.actor.id: ожидается id'
  if (value.type === 'api_key' || value.type === 'intake_source') {
    return isUuid(value.id) ? null : 'data.actor.id: ожидается uuid'
  }
  return 'data.actor.type: ожидается user, api_key или intake_source'
}

/**
 * Проверка тела события по схеме его типа: ровно поля каталога, без лишних (так в тело не
 * попадёт ни имя, ни телефон), и не больше EVENT_BODY_MAX_BYTES. null — тело годится, иначе —
 * текст первой ошибки с путём поля.
 */
export function eventBodyProblem(body: unknown): string | null {
  if (!isObject(body)) return 'тело: ожидается объект'
  const keys = keysProblem(body, ['type', 'timestamp', 'data'], 'тело')
  if (keys) return keys
  const type = body.type
  if (typeof type !== 'string' || !Object.hasOwn(EVENT_CATALOG, type)) {
    return 'type: неизвестный тип события'
  }
  const definition: EventDefinition = EVENT_CATALOG[type as EventType]
  if (typeof body.timestamp !== 'string' || !ISO_UTC.test(body.timestamp)) {
    return 'timestamp: ожидается время ISO 8601 в UTC'
  }
  const data = body.data
  if (!isObject(data)) return 'data: ожидается объект'
  const factNames = Object.keys(definition.facts)
  // reason — необязательное поле любого типа: есть только у событий, записанных откатом.
  const reasonKeys = 'reason' in data ? ['reason'] : []
  const dataKeys = keysProblem(
    data,
    ['event_id', 'project_id', ...factNames, 'actor', ...reasonKeys],
    'data',
  )
  if (dataKeys) return dataKeys
  if (typeof data.event_id !== 'string' || !EVENT_ID.test(data.event_id)) {
    return 'data.event_id: ожидается evt_ и uuid'
  }
  if (!isUuid(data.project_id)) return 'data.project_id: ожидается uuid'
  for (const [name, kind] of Object.entries(definition.facts)) {
    const problem = factProblem(kind, data[name], `data.${name}`)
    if (problem) return problem
  }
  const actor = actorProblem(data.actor)
  if (actor) return actor
  if ('reason' in data) {
    const reason = reasonProblem(data.reason)
    if (reason) return reason
  }
  const size = utf8Length(JSON.stringify(body))
  return size <= EVENT_BODY_MAX_BYTES ? null : `тело: ${size} байт, больше ${EVENT_BODY_MAX_BYTES}`
}

// ---- JSON Schema для описания API ------------------------------------------------------------

/** Схема JSON (OpenAPI 3.1 — JSON Schema 2020-12), без зависимостей от библиотек. */
export type JsonSchema = Record<string, unknown>

const UUID_SCHEMA = { type: 'string', format: 'uuid' } as const

/** Схема `changed_fields`: имена полей записи и id пользовательских полей. */
function changedFieldsSchema(kind: ChangedFieldsKind): JsonSchema {
  const names = { type: 'string', enum: [...CHANGED_FIELDS[kind]] }
  return {
    type: ['array', 'null'],
    minItems: 1,
    maxItems: MAX_CHANGED_FIELDS,
    uniqueItems: true,
    items: kind === 'note_fields' ? names : { anyOf: [names, UUID_SCHEMA] },
    description:
      kind === 'note_fields'
        ? 'Изменённые поля, как в ответе API, без значений'
        : `Изменённые поля без значений: имя — как в ответе API, пользовательское поле — своим id. null — полей больше ${MAX_CHANGED_FIELDS}: прочитайте запись целиком`,
  }
}

function factSchema(kind: EventFactKind): JsonSchema {
  if (isChangedFieldsKind(kind)) return changedFieldsSchema(kind)
  switch (kind) {
    case 'uuid':
      return UUID_SCHEMA
    case 'user_or_null':
      return { type: ['string', 'null'], description: 'id пользователя; null — без ответственного' }
    case 'user':
      return { type: 'string', description: 'id пользователя' }
    case 'placement':
      return {
        type: 'object',
        required: ['pipeline_id', 'stage_id'],
        properties: { pipeline_id: UUID_SCHEMA, stage_id: UUID_SCHEMA },
      }
    case 'text_or_null':
      return { type: ['string', 'null'], maxLength: EVENT_TEXT_MAX_LENGTH }
    case 'boolean':
      return { type: 'boolean' }
    case 'uuid_or_null':
      return { type: ['string', 'null'], format: 'uuid' }
    case 'time_or_null':
      return { type: ['string', 'null'], format: 'date-time' }
    case 'count':
      return { type: 'integer', minimum: 0 }
    case 'count_or_null':
      return { type: ['integer', 'null'], minimum: 0 }
    case 'operation_kind':
      return { type: 'string', enum: [...EVENT_OPERATION_KINDS] }
  }
}

/**
 * Схема причины изменения `data.reason` (EventReason) — общая для всех типов; поле
 * необязательное: есть только у событий, записанных откатом.
 */
export const EVENT_REASON_SCHEMA: JsonSchema = {
  type: 'object',
  description:
    'Причина изменения: есть только у событий, записанных откатом операции истории изменений. operation_id — откатываемая операция (null — откат всех изменений ключа API за период); undo_id — откат, тот же, что в его событии operation.undone',
  required: ['type', 'operation_id', 'undo_id'],
  properties: {
    type: { type: 'string', const: 'undo' },
    operation_id: { type: ['string', 'null'], format: 'uuid' },
    undo_id: UUID_SCHEMA,
  },
}

/** Схема автора события — общая для всех типов. */
export const EVENT_ACTOR_SCHEMA: JsonSchema = {
  type: 'object',
  description:
    'Кто сделал изменение: пользователь, ключ API или источник регистраций. Только тип и id, без имени',
  required: ['type', 'id'],
  properties: {
    type: { type: 'string', enum: ['user', 'api_key', 'intake_source'] },
    id: {
      type: 'string',
      description: 'id пользователя, id ключа API (uuid) или id источника регистраций (uuid)',
    },
  },
}

/**
 * Схема тела события `type` для описания API. Лишние поля в ней не запрещены: тело меняется
 * добавлением полей, и проверка на стороне автоматизации не должна от этого ломаться. Строгая
 * проверка (ровно поля каталога) — eventBodyProblem, на стороне CRM.
 */
export function eventBodySchema(type: EventType, actorSchema: JsonSchema = EVENT_ACTOR_SCHEMA) {
  const definition: EventDefinition = EVENT_CATALOG[type]
  const facts = Object.entries(definition.facts)
  return {
    type: 'object',
    description: definition.summary,
    required: ['type', 'timestamp', 'data'],
    properties: {
      type: { type: 'string', const: type },
      timestamp: { type: 'string', format: 'date-time', description: 'Время события, UTC' },
      data: {
        type: 'object',
        required: ['event_id', 'project_id', ...facts.map(([name]) => name), 'actor'],
        properties: {
          event_id: {
            type: 'string',
            pattern: '^evt_[0-9a-f-]{36}$',
            description: 'id события; тот же в заголовке webhook-id при каждой попытке доставки',
          },
          project_id: UUID_SCHEMA,
          ...Object.fromEntries(facts.map(([name, kind]) => [name, factSchema(kind)])),
          actor: actorSchema,
          reason: EVENT_REASON_SCHEMA,
        },
      },
    },
  } satisfies JsonSchema
}

export * from './changed-fields.ts'
export * from './webhooks.ts'
