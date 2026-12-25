// Формат фильтров списков и канбана (тикет crm-deals/12). Один формат для сервера и клиента:
// клиент строит дерево условий, сервер проверяет его здесь же (parseFilter) и превращает в
// параметризованный SQL (apps/api/src/filters/compile.ts). Поля и операторы — только из
// белых списков ниже: имя поля из запроса никогда не попадает в SQL, значения идут
// параметрами запроса.
//
// Дерево: группа `{ and: [...] }` или `{ or: [...] }`, внутри — условия
// `{ field, op, value }` и вложенные группы. Пример «(этап = Новий лід И создана раньше даты)
// ИЛИ ответственный пуст»:
//   { or: [ { and: [ { field: 'stage', op: 'eq', value: '<uuid>' },
//                    { field: 'createdAt', op: 'lt', value: '2026-11-01T00:00:00.000Z' } ] },
//           { field: 'owner', op: 'empty' } ] }
//
// Пользовательские поля (тикет crm-fields/07) — условия `custom.<id>` (filters/custom.ts):
// parseFilter принимает их по каталогу полей, которые пользователь видит; «следующая задача»
// (тикет crm-tasks/07) — поле `nextTask` ниже.
//
// Операторы по типам полей — как в Pipedrive (тикет crm-filters/02, таблица
// .scratch/crm-filters/spec.md «Операторы по типам полей»), у системных и пользовательских полей
// одинаково. Текст сравнивается без учёта регистра, `%`, `_` и `\` в значении — обычные символы.
// «Не …» у текста (neq, not_contains, not_starts_with) пустые значения пропускают, как в
// Pipedrive; у остальных типов «не …» (neq, not_in, not_contains) пустые значения включают.
//
// Задачи и товары сделки (тикет crm-filters/03): сводные поля задач (`nextTaskDate`,
// `lastTaskDate`, счётчики), поля задачи сделки `task.<поле>`, товар `product` и поля строки
// товара `product.<поле>`. Префикс `task.` / `product.` — поле связанной записи (ADR 0007,
// дополнение тикета 03): условие верно, если ему отвечает хотя бы одна не удалённая задача
// (строка товара) сделки, каждое условие — отдельно. Задачи считаются все, без охвата задач
// того, кто смотрит: условие отвечает «да/нет» про сделку и задачу не раскрывает.
//
// Контакт, организация и регистрации сделки (тикет crm-filters/16): `contact.<поле>` — поле
// основного контакта (участники сделки не считаются), `organization.<поле>` — организации сделки,
// `registration.<поле>` — регистраций (верно, если подходит хотя бы одна). Пользовательские
// поля контакта и организации — `contact.custom.<id>`, `organization.custom.<id>`.
//
// Статус по умолчанию: без условия на `status` списки и канбан сделок показывают открытые;
// условие на `status` в фильтре (mentionsField(filter, 'status')) снимает это умолчание — так же,
// как условие на архив снимает скрытие архивных (применяет тикет crm-filters/05).
//
// История этапов (тикет crm-filters/15): оператор этапа `was` («був») — сделка когда-либо стояла
// на одном из этапов, в том числе сейчас; поле `stageEntered` («увійшов на етап») — значение
// `{ stage, at? }`: `eq` / `neq` без `at` — входила / не входила на этап, с `at` и `lt|lte|gt|gte`
// — по времени последнего входа на этот этап, как у поля-даты (`at` — момент ISO или
// относительная дата). История — таблица deal_stage_entry (migrations/0043_deal_stage_entry.ts).
//
// Фильтры задач (тикет crm-filters/17): сущность `tasks` — поля задачи без префикса, поля её
// сделки `deal.<поле>` (поля самой сделки из фильтра сделок, без условий по задачам и без
// вложенных префиксов), любого контакта задачи `contact.<поле>` и её организации
// `organization.<поле>`; пользовательские — `deal.custom.<id>`, `contact.custom.<id>`,
// `organization.custom.<id>` (своих пользовательских полей у задачи нет). «Час неактивності» —
// только у полей сделки `deal.<поле-дата>`. Списка, выгрузки и колонок у сущности `tasks` здесь
// нет: список задач — `GET /v1/tasks` (FILTER_ENTITIES — только списки этого файла).
//
// Фильтры контактов и организаций (тикет crm-filters/22): кроме своих полей — поля связанных
// записей с теми же префиксами. У контактов: `organization.<поле>` — организация контакта,
// `deal.<поле>` — сделки, где контакт основной (участие в сделке не считается), `task.<поле>` —
// задачи контакта, `product` и `product.<поле>` — строки товаров его сделок. У организаций:
// `contact.<поле>` — люди организации, `deal.<поле>`, `task.<поле>`, `product` и `product.<поле>` —
// её сделки, задачи и строки товаров её сделок. Условие верно, если ему отвечает хотя бы одна
// связанная запись, каждое — отдельно; «порожньо» — ни у одной записи нет значения (и записей
// нет). Сделки и задачи — только в охвате того, кто смотрит (apps/api/src/filters/compile.ts).
// Пользовательские поля — `deal.custom.<id>`, `organization.custom.<id>` (у контактов),
// `contact.custom.<id>`, `deal.custom.<id>` (у организаций). Префиксы — один уровень, кроме
// регистраций сделок (тикет crm-filters/34): `deal.registration.<поле>` — поля регистраций
// фильтра сделок; верно, если подходит хотя бы одна регистрация хотя бы одной сделки (в охвате).
// Решено без владельца — подтвердить: владелец ищет регистрации в группе «Угода: …».
//
// Метки сделки (тикет crm-pipedrive-look/44): поле `labels` типа `id_set` — восемь операторов
// поля с несколькими вариантами, значение — список id меток (до FILTER_LIMITS.listValues); у
// контактов, организаций и задач — `deal.labels`. Метки — строки deal_label_link
// (packages/db/migrations/0050_deal_labels.ts), SQL — apps/api/src/filters/compile.ts.
//
// Телефон и email контакта, вебинар и UTM Content / Term заявки (тикет crm-filters/43): `phone` и
// `email` смотрят все номера и адреса контакта, `registration.webinar`, `.utmContent`, `.utmTerm` —
// любую регистрацию сделки. Контакт вне охвата чтения контактов того, кто смотрит, условиям по
// телефону и email не отвечает: иначе перебор цифр по счётчику списка восстановил бы чужой номер.

import { isCurrencyCode } from '../currencies.ts'
import { calendarDayProblem, DATE_YEAR_MAX, DATE_YEAR_MIN } from '../fields/values.ts'
import { hasNul } from '../nul.ts'
import { phoneSearchDigits } from '../phone.ts'
import { TASK_BUSY_VALUES, TASK_PRIORITIES } from '../tasks/index.ts'
import { isListValueCode, type ValueListKey } from '../value-lists/index.ts'
import {
  CUSTOM_FIELD_VIAS,
  type CustomFieldRef,
  type CustomFilterField,
  customFieldKey,
  customOperators,
  customSortable,
  findCustomField,
  hasOwnCustomFields,
  parseAnyCustomRef,
  parseCustomRef,
  RELATED_CUSTOM_RECORDS,
  type RelatedCustomRecord,
  readCustomValue,
} from './custom.ts'
import { FILTER_LIMITS, LIST_TOO_LONG } from './limits.ts'
import { RELATIVE_DATE_OPERATORS, type RelativeDate, readRelativeDate } from './relative.ts'

export * from './custom.ts'
export * from './limits.ts'
export * from './relative.ts'

/** Списки, у которых есть фильтры. */
export const FILTER_ENTITIES = ['deals', 'contacts', 'organizations'] as const
export type FilterEntity = (typeof FILTER_ENTITIES)[number]

/**
 * Сущности языка условий: списки FILTER_ENTITIES и задачи (тикет crm-filters/17). Тот же набор,
 * что `type` сохранённого фильтра (SAVED_FILTER_TYPES).
 */
export const CONDITION_ENTITIES = [...FILTER_ENTITIES, 'tasks'] as const
export type ConditionEntity = (typeof CONDITION_ENTITIES)[number]

/**
 * Тип поля задаёт операторы и форму значения:
 * - id — uuid записи справочника (воронка, этап, причина, организация);
 * - user — id пользователя или 'me' (тот, кто смотрит список);
 * - enum — одно из `values` или код из справочника проекта `list` (тикет crm-tasks/19): разбор
 *   проверяет только вид кода. Кода в справочнике нет — условие не падает, а не совпадает, как метка
 *   (валюту новых условий API сверяет со списком проекта, тикет crm-build/38);
 * - number — число не меньше нуля;
 * - date — момент времени ISO 8601 с часовым поясом (клиент сам переводит дату в полночь
 *   своего часового пояса); `eq` / `neq` — в этот день / не в этот день: сутки от этого момента;
 *   или относительная дата (relative.ts) — считается в часовом поясе проекта;
 * - day — день без времени 'ГГГГ-ММ-ДД' (день рождения, тикет crm-deals/23): часовой пояс его не
 *   сдвигает; операторы и значения — как у пользовательского поля «дата» (readCustomValue), в том
 *   числе `between` и относительная дата;
 * - text — текст без учёта регистра;
 * - boolean — да / нет;
 * - stage_entry — вход на этап («увійшов на етап»): значение StageEntryValue;
 * - id_set — набор записей справочника у записи (метки сделки, тикет crm-pipedrive-look/44):
 *   операторы поля с несколькими вариантами, значение — непустой список uuid без повторов;
 * - phone — телефоны контакта (тикет crm-filters/43): «содержит цифры» — хотя бы одна цифра, пробелы,
 *   скобки и «+» значения не важны; «пусто» — ни одного номера;
 * - email — адреса контакта (там же): часть адреса или адрес целиком без учёта регистра.
 */
export type FilterFieldType =
  | 'id'
  | 'user'
  | 'enum'
  | 'number'
  | 'date'
  | 'day'
  | 'text'
  | 'boolean'
  | 'stage_entry'
  | 'id_set'
  | 'phone'
  | 'email'

export interface FilterFieldSpec {
  type: FilterFieldType
  /** Поле может быть пустым: доступны операторы empty и not_empty. */
  nullable?: boolean
  /** Допустимые значения поля типа enum. */
  values?: readonly string[]
  /** Значения поля типа enum — коды справочника или валют проекта, а не `values`. */
  list?: ValueListKey | 'currencies'
  /** Операторы сверх операторов типа (у этапа — first_in_pipeline). */
  extra?: readonly FilterOperator[]
}

export const FILTER_OPERATORS = [
  'eq',
  'neq',
  'in',
  'not_in',
  'lt',
  'lte',
  'gt',
  'gte',
  'contains',
  /** Текст: не содержит; «несколько вариантов»: содержит не все указанные. */
  'not_contains',
  /** Текст начинается с. */
  'starts_with',
  'not_starts_with',
  'empty',
  'not_empty',
  /** Между [от, до] включительно (пользовательские поля). */
  'between',
  /** Дата внутри периода «з — по» (пользовательское поле «интервал дат» целиком). */
  'includes',
  /** Пользователь входит в команду: значение — id команды. */
  'in_team',
  /** Этап — первый по позиции среди не удалённых этапов своей воронки; без значения. */
  'first_in_pipeline',
  /**
   * Этап «був»: сделка когда-либо стояла на одном из этапов (в том числе сейчас); значение —
   * id этапа или список id (тикет crm-filters/15).
   */
  'was',
] as const
export type FilterOperator = (typeof FILTER_OPERATORS)[number]

/** Операторы без значения. */
export const VALUELESS_OPERATORS: readonly FilterOperator[] = [
  'empty',
  'not_empty',
  'first_in_pipeline',
]

const OPERATORS_BY_TYPE: Record<FilterFieldType, readonly FilterOperator[]> = {
  id: ['eq', 'neq', 'in', 'not_in'],
  user: ['eq', 'neq', 'in', 'not_in', 'in_team'],
  enum: ['eq', 'neq', 'in', 'not_in'],
  number: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte'],
  date: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte'],
  day: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'between'],
  text: ['eq', 'neq', 'contains', 'not_contains', 'starts_with', 'not_starts_with'],
  boolean: ['eq'],
  stage_entry: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte'],
  // Как у пользовательского поля «несколько вариантов» (customOperators): «є» — ровно этот набор,
  // «не є», «є всі», «немає всіх», «є будь-яка з», «немає жодної з».
  id_set: ['eq', 'neq', 'contains', 'not_contains', 'in', 'not_in'],
  phone: ['contains'],
  email: ['contains', 'eq'],
}

/** Операторы поля: по типу и свои, у пустого поля — ещё «пусто» и «не пусто». */
export function operatorsOf(spec: FilterFieldSpec): readonly FilterOperator[] {
  const base = [...OPERATORS_BY_TYPE[spec.type], ...(spec.extra ?? [])]
  return spec.nullable ? [...base, 'empty', 'not_empty'] : base
}

/**
 * Состояние метки следующей задачи открытой сделки (тикет crm-tasks/07): задач нет, есть только
 * задачи без даты (`undated`, тикет crm-tasks/16), ближайшая с датой — в будущем, сегодня (время ещё
 * не прошло или задача на день) или просрочена. «Сегодня» — в часовом поясе проекта. У выигранной
 * и проигранной сделки метки нет.
 */
export const NEXT_TASK_STATES = ['none', 'undated', 'future', 'today', 'overdue'] as const
export type NextTaskState = (typeof NEXT_TASK_STATES)[number]

/** Системные поля фильтра контактов; с префиксом `contact.` — поля основного контакта сделки. */
const CONTACT_FILTER_FIELDS = {
  name: { type: 'text' },
  /** Любой номер и любой адрес контакта (тикет crm-filters/43), не только основной. */
  phone: { type: 'phone', nullable: true },
  email: { type: 'email', nullable: true },
  /** Должность и день рождения (тикет crm-deals/23). */
  jobTitle: { type: 'text', nullable: true },
  birthday: { type: 'day', nullable: true },
  language: { type: 'enum', list: 'contactLanguages', nullable: true },
  organization: { type: 'id', nullable: true },
  possibleDuplicate: { type: 'boolean', extra: ['neq'] },
  /** Владелец контакта (тикет crm-pipedrive-look/46): участник проекта или пусто. */
  owner: { type: 'user', nullable: true },
  createdBy: { type: 'user', nullable: true },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' },
} as const satisfies Record<string, FilterFieldSpec>

/** Системные поля фильтра организаций; с префиксом `organization.` — организации сделки. */
const ORGANIZATION_FILTER_FIELDS = {
  name: { type: 'text' },
  address: { type: 'text', nullable: true },
  website: { type: 'text', nullable: true },
  /** Владелец организации (тикет crm-pipedrive-look/46): участник проекта или пусто. */
  owner: { type: 'user', nullable: true },
  createdBy: { type: 'user', nullable: true },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' },
} as const satisfies Record<string, FilterFieldSpec>

/** Поля `fields` с префиксом `prefix.`: поля связанной записи сделки. */
type Prefixed<P extends string, F> = { readonly [K in keyof F & string as `${P}.${K}`]: F[K] }

function prefixed<P extends string, F extends Record<string, FilterFieldSpec>>(
  prefix: P,
  fields: F,
): Prefixed<P, F> {
  return Object.fromEntries(
    Object.entries(fields).map(([field, spec]) => [`${prefix}.${field}`, spec]),
  ) as Prefixed<P, F>
}

/**
 * Поля самой сделки — без условий по задачам и связанным записям. С префиксом `deal.` — поля
 * сделки задачи в фильтре задач (тикет crm-filters/17).
 */
const DEAL_RECORD_FIELDS = {
  pipeline: { type: 'id' },
  stage: { type: 'id', extra: ['first_in_pipeline', 'was'] },
  /**
   * «Увійшов на етап» (тикет crm-filters/15): `{ stage, at? }` — входила ли сделка на этап и
   * когда последний раз (StageEntryValue).
   */
  stageEntered: { type: 'stage_entry' },
  /** Условие на статус снимает умолчание «только открытые» (см. начало файла). */
  status: { type: 'enum', values: ['open', 'won', 'lost'] },
  /**
   * Ответственный; пусто — общая очередь («без відповідального»). Вкладка «Власники» выбирает
   * команду условием `owner in_team <команда>`.
   */
  owner: { type: 'user', nullable: true },
  /** Автор сделки; пусто — создана не пользователем (импорт, приём заявок). */
  createdBy: { type: 'user', nullable: true },
  amount: { type: 'number' },
  /** Есть ли такая валюта в проекте, проверяет API (apps/api/src/currencies). */
  currency: { type: 'enum', list: 'currencies' },
  /** Название обязательно: «пусто» у него нет. */
  title: { type: 'text' },
  organization: { type: 'id', nullable: true },
  /** Основной контакт; пусто — сделка без контакта (тикет crm-deals/20). */
  contact: { type: 'id', nullable: true },
  createdAt: { type: 'date' },
  /** «Час оновлення». */
  updatedAt: { type: 'date' },
  stageChangedAt: { type: 'date' },
  wonAt: { type: 'date', nullable: true },
  lostAt: { type: 'date', nullable: true },
  /** Ожидаемая дата закрытия — день без времени: сравнивается полночью в поясе проекта. */
  expectedCloseDate: { type: 'date', nullable: true },
  /** Когда сделка ушла в архив; условие на него, как и на `archived`, показывает архивные. */
  archivedAt: { type: 'date', nullable: true },
  lostReason: { type: 'id', nullable: true },
  /** Архив; без условия на него (или на `archivedAt`) архивные сделки скрыты. */
  archived: { type: 'boolean' },
  /**
   * «Мітки» (тикет crm-pipedrive-look/44): метки сделки (deal_label_link, migrations/0050) —
   * значение — список id меток; «порожньо» — без меток. Метка, удалённая после сохранения
   * фильтра, ни у одной сделки не стоит: условие с ней не падает, а не совпадает.
   */
  labels: { type: 'id_set', nullable: true },
} as const satisfies Record<string, FilterFieldSpec>

/**
 * Товар в строках сделки (deal_product) — связь, как контакт и организация: `eq` / `in` — есть
 * строка с одним из товаров, `neq` / `not_in` — ни одной строки с ними (и сделки без товаров),
 * `empty` — «без товарів», `not_empty` — есть хоть одна строка.
 */
const DEAL_PRODUCT_FIELD = { type: 'id', nullable: true } as const satisfies FilterFieldSpec

/**
 * Поля задачи с префиксом `task.`: у фильтра сделок — задачи сделки (тикет crm-filters/03), у
 * фильтров контактов и организаций — их задачи (тикет crm-filters/22).
 */
const TASK_LINK_FIELDS = {
  type: { type: 'id' },
  subject: { type: 'text' },
  owner: { type: 'user' },
  /** Начало и конец задачи: дата и время в поясе проекта, без времени — полночь дня; пусто — без даты. */
  startDate: { type: 'date', nullable: true },
  endDate: { type: 'date', nullable: true },
  priority: { type: 'enum', values: TASK_PRIORITIES, nullable: true },
  /** «Задача виконана»: «є» и «не є» (spec.md, «Операторы по типам полей»). */
  done: { type: 'boolean', extra: ['neq'] },
  doneAt: { type: 'date', nullable: true },
  result: { type: 'enum', list: 'taskResults', nullable: true },
  /** Автор задачи; пусто — создана ключом API. */
  createdBy: { type: 'user', nullable: true },
  createdAt: { type: 'date' },
} as const satisfies Record<string, FilterFieldSpec>

/** Поля строки товара с префиксом `product.`: верно, если подходит хотя бы одна строка. */
const PRODUCT_LINE_FIELDS = {
  name: { type: 'text' },
  quantity: { type: 'number' },
  /** Цена за единицу в валюте сделки. */
  price: { type: 'number' },
  createdAt: { type: 'date' },
} as const satisfies Record<string, FilterFieldSpec>

/**
 * Поля самой задачи в фильтре задач (тикет crm-filters/17; .scratch/crm-tasks/spec.md, «Модель
 * данных»). Задачи — только в охвате чтения задач того, кто смотрит (список задач применяет его
 * всегда).
 */
const TASK_RECORD_FIELDS = {
  type: { type: 'id' },
  subject: { type: 'text' },
  /** Ответственный есть всегда; «належить команді» — `in_team`. */
  owner: { type: 'user' },
  /** Начало и конец: дата и время в поясе проекта, задача на день — полночь своего дня; пусто — без даты. */
  startDate: { type: 'date', nullable: true },
  endDate: { type: 'date', nullable: true },
  priority: { type: 'enum', values: TASK_PRIORITIES, nullable: true },
  /** «Зайнято / вільно». */
  busy: { type: 'enum', values: TASK_BUSY_VALUES },
  /** Место (тикет crm-deals/23): адрес, комната или ссылка на встречу. */
  location: { type: 'text', nullable: true },
  /** «Задача виконана»: «є» и «не є». */
  done: { type: 'boolean', extra: ['neq'] },
  doneAt: { type: 'date', nullable: true },
  result: { type: 'enum', list: 'taskResults', nullable: true },
  /** Автор задачи; пусто — создана ключом API. */
  createdBy: { type: 'user', nullable: true },
  createdAt: { type: 'date' },
  /** Сделка задачи (id); пусто — без сделки. */
  deal: { type: 'id', nullable: true },
  /** Организация задачи (id); пусто — без организации. */
  organization: { type: 'id', nullable: true },
  /**
   * Люди задачи (`task_contact`) — связь, как товар сделки: `eq` / `in` — среди людей задачи есть
   * один из них, `neq` / `not_in` — ни одного из них (и задачи без людей), `empty` — без людей.
   */
  contact: { type: 'id', nullable: true },
} as const satisfies Record<string, FilterFieldSpec>

/**
 * Поля регистрации сделки (тикет crm-filters/16): у сделок — `registration.<поле>`, у контактов и
 * организаций — `deal.registration.<поле>` (тикет crm-filters/34). Верно, если подходит хотя бы
 * одна регистрация; «порожньо» — ни у одной регистрации нет значения (и регистраций нет).
 */
const REGISTRATION_FIELDS = {
  /** «Дата реєстрації» — момент, который прислал источник заявок. */
  registeredAt: { type: 'date', nullable: true },
  form: { type: 'text', nullable: true },
  pageUrl: { type: 'text', nullable: true },
  /** Вебинар и ещё две метки UTM (тикет crm-filters/43). */
  webinar: { type: 'text', nullable: true },
  utmSource: { type: 'text', nullable: true },
  utmMedium: { type: 'text', nullable: true },
  utmCampaign: { type: 'text', nullable: true },
  utmContent: { type: 'text', nullable: true },
  utmTerm: { type: 'text', nullable: true },
} as const satisfies Record<string, FilterFieldSpec>

/** Системные поля фильтров по спискам и задачам. */
export const FILTER_FIELDS = {
  deals: {
    ...DEAL_RECORD_FIELDS,
    nextTask: { type: 'enum', values: NEXT_TASK_STATES },
    // ---- Задачи сделки (тикет crm-filters/03): все не удалённые, без охвата задач ----
    /**
     * Начало следующей задачи — невыполненной, с самым ранним началом (та же задача, что у метки
     * `nextTask`); задача на день — конец её дня в поясе проекта. Пусто — нет невыполненной
     * задачи с датой: задач нет вовсе или все без даты (тикет crm-tasks/16); различает их `nextTask`
     * («немає задач» и «є задача без дати»).
     */
    nextTaskDate: { type: 'date', nullable: true },
    /** Когда выполнена последняя выполненная задача (`done_at`); пусто — выполненных нет. */
    lastTaskDate: { type: 'date', nullable: true },
    /** Число задач сделки: всех, выполненных, невыполненных. */
    taskCount: { type: 'number' },
    doneTaskCount: { type: 'number' },
    openTaskCount: { type: 'number' },
    // Поля задачи сделки: верно, если подходит хотя бы одна задача.
    ...prefixed('task', TASK_LINK_FIELDS),
    // ---- Товары сделки (строки deal_product) ----
    product: DEAL_PRODUCT_FIELD,
    // Поля строки товара: верно, если подходит хотя бы одна строка.
    ...prefixed('product', PRODUCT_LINE_FIELDS),
    // ---- Контакт, организация и регистрации сделки (тикет crm-filters/16) ----
    // Поля основного контакта (`contact.*`) и организации (`organization.*`) — те же, что у
    // фильтров их списков. Пользовательские — `contact.custom.<id|код>`,
    // `organization.custom.<id|код>` (filters/custom.ts).
    ...prefixed('contact', CONTACT_FILTER_FIELDS),
    ...prefixed('organization', ORGANIZATION_FILTER_FIELDS),
    ...prefixed('registration', REGISTRATION_FIELDS),
  },
  // ---- Связанные записи контакта и организации (тикет crm-filters/22) ----
  // Сделки — поля самой сделки (без условий по её задачам, товарам и связанным записям) и её
  // регистраций (`deal.registration.*`, тикет crm-filters/34); товары сделок — своим префиксом
  // `product`, как у фильтра сделок.
  contacts: {
    ...CONTACT_FILTER_FIELDS,
    ...prefixed('organization', ORGANIZATION_FILTER_FIELDS),
    ...prefixed('deal', DEAL_RECORD_FIELDS),
    ...prefixed('deal', prefixed('registration', REGISTRATION_FIELDS)),
    ...prefixed('task', TASK_LINK_FIELDS),
    product: DEAL_PRODUCT_FIELD,
    ...prefixed('product', PRODUCT_LINE_FIELDS),
  },
  organizations: {
    ...ORGANIZATION_FILTER_FIELDS,
    ...prefixed('contact', CONTACT_FILTER_FIELDS),
    ...prefixed('deal', DEAL_RECORD_FIELDS),
    ...prefixed('deal', prefixed('registration', REGISTRATION_FIELDS)),
    ...prefixed('task', TASK_LINK_FIELDS),
    product: DEAL_PRODUCT_FIELD,
    ...prefixed('product', PRODUCT_LINE_FIELDS),
  },
  tasks: {
    ...TASK_RECORD_FIELDS,
    // Поля сделки задачи: верно, если сделка задачи в охвате чтения сделок того, кто смотрит, и
    // подходит под условие; сделка вне охвата — как сделки нет (apps/api/src/filters/compile.ts).
    ...prefixed('deal', { ...DEAL_RECORD_FIELDS, product: DEAL_PRODUCT_FIELD }),
    // Любой контакт задачи (`task_contact`) и организация задачи — поля их списков.
    ...prefixed('contact', CONTACT_FILTER_FIELDS),
    ...prefixed('organization', ORGANIZATION_FILTER_FIELDS),
  },
} as const satisfies Record<ConditionEntity, Record<string, FilterFieldSpec>>

export type FilterField<E extends ConditionEntity> = keyof (typeof FILTER_FIELDS)[E] & string

/**
 * Поле самой сделки — с «часом неактивності» (срок этапа сделки): у фильтра сделок — без
 * префикса, у задач, контактов и организаций — `deal.<поле>` без вложенного префикса (не
 * `deal.registration.*`, тикет crm-filters/34).
 */
export function isOwnDealField(entity: ConditionEntity, field: string): boolean {
  const own = entity === 'deals' ? field : field.startsWith('deal.') ? field.slice(5) : null
  return own !== null && !own.includes('.')
}

/**
 * Значение «увійшов на етап»: этап и, у сравнений по времени, момент ISO или относительная дата.
 * `eq` / `neq` без `at` — входила / не входила на этап; с `at` — последний вход в этот день
 * (период) / не в него, как «є» и «не є» у даты; `lt|lte|gt|gte` — `at` обязателен.
 */
export interface StageEntryValue {
  stage: string
  at?: string | RelativeDate
}

export type FilterValue =
  | string
  | number
  | boolean
  | readonly string[]
  | readonly number[]
  | RelativeDate
  | StageEntryValue

export interface FilterCondition {
  field: string
  op: FilterOperator
  /** Нет у empty / not_empty; список — у in / not_in. */
  value?: FilterValue
}

export type FilterGroup = { and: FilterNode[] } | { or: FilterNode[] }
export type FilterNode = FilterCondition | FilterGroup

/** Пустой фильтр: все записи (архивные сделки скрыты). */
export const EMPTY_FILTER: FilterGroup = { and: [] }

export interface FilterError {
  path: string
  message: string
  /**
   * Условие по пользовательскому полю, которого нет в каталоге: неизвестный код, поле скрытой
   * группы, архивное. API отвечает на это 422 CUSTOM_FIELD_UNKNOWN, как на запись в такое поле.
   */
  unknownCustomField?: string
  /** В списке значений условия больше, чем можно (FILTER_LIMITS.listValues): сам предел. */
  listLimit?: number
}

export type FilterParseResult =
  | { ok: true; filter: FilterGroup }
  | { ok: false; error: FilterError }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Момент ISO 8601 с поясом; группы — день и часы пояса. */
const ISO_TIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-](\d{2}):\d{2})$/
/** Пояса дальше ±15:59 PostgreSQL не принимает, хотя Date их разбирает. */
const MAX_OFFSET_HOURS = 15
const MAX_USER_ID = 100

// Границы года — те же, что у дня, и сутки запаса: полночь 01.01.1800 по Киеву в UTC — ещё 1799 год.
const DAY_MS = 24 * 60 * 60 * 1000
const MOMENT_MIN = Date.UTC(DATE_YEAR_MIN, 0, 1) - DAY_MS
const MOMENT_MAX = Date.UTC(DATE_YEAR_MAX + 1, 0, 1) + DAY_MS

/**
 * Что не так с точной датой условия по системному полю — моментом ISO 8601 с поясом; null —
 * годится. `format` — база его не примет, `year` — год вне границ (DATE_YEAR_MIN–DATE_YEAR_MAX).
 */
export function filterMomentProblem(value: unknown): 'format' | 'year' | null {
  const parts = typeof value === 'string' ? ISO_TIME.exec(value) : null
  if (typeof value !== 'string' || !parts) return 'format'
  // Date переносит 30 февраля на март и принимает любой пояс; база ответила бы ошибкой.
  if (calendarDayProblem(parts[1]) === 'format') return 'format'
  if (Number(parts[2] ?? 0) > MAX_OFFSET_HOURS) return 'format'
  const time = new Date(value).getTime()
  if (Number.isNaN(time)) return 'format'
  return time < MOMENT_MIN || time >= MOMENT_MAX ? 'year' : null
}

/** Точная дата условия по системному полю, которую примет фильтр. */
export function isFilterMoment(value: unknown): value is string {
  return filterMomentProblem(value) === null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isFilterGroup(node: FilterNode): node is FilterGroup {
  return 'and' in node || 'or' in node
}

/** Условия группы и её связка. */
export function groupParts(group: FilterGroup): { op: 'and' | 'or'; items: FilterNode[] } {
  return 'and' in group ? { op: 'and', items: group.and } : { op: 'or', items: group.or }
}

/** Есть ли в дереве условие на поле `field`. */
export function mentionsField(node: FilterNode, field: string): boolean {
  if (!isFilterGroup(node)) return node.field === field
  return groupParts(node).items.some((item) => mentionsField(item, field))
}

/** Одиночное значение поля типа `spec`: null — не годится. */
function readScalar(spec: FilterFieldSpec, value: unknown): string | number | boolean | null {
  switch (spec.type) {
    case 'id':
    case 'id_set':
      // У id_set — один элемент списка значения (метка сделки).
      return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null
    case 'user':
      return typeof value === 'string' &&
        value !== '' &&
        value.length <= MAX_USER_ID &&
        !hasNul(value)
        ? value
        : null
    case 'enum':
      if (spec.list === 'currencies') return isCurrencyCode(value) ? value : null
      if (spec.list) return isListValueCode(value) ? value : null
      return typeof value === 'string' && (spec.values ?? []).includes(value) ? value : null
    case 'number':
      return typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= 0 &&
        value <= FILTER_LIMITS.number
        ? value
        : null
    case 'date':
      return isFilterMoment(value) ? value : null
    case 'text':
    case 'email':
    case 'phone': {
      if (typeof value !== 'string') return null
      const text = value.trim()
      // Телефон ищется по цифрам: без них условие подошло бы любому номеру.
      if (spec.type === 'phone' && phoneSearchDigits(text) === '') return null
      return text !== '' && text.length <= FILTER_LIMITS.text && !hasNul(text) ? text : null
    }
    case 'boolean':
      return typeof value === 'boolean' ? value : null
    case 'day':
      // Значение дня читает readDay: у него бывает пара «между».
      return null
    case 'stage_entry':
      // Значение — объект StageEntryValue, его читает readStageEntry.
      return null
  }
}

type ValueRead<T> =
  | { ok: true; value: T }
  | { ok: false; path: string; message: string; listLimit?: number }

/**
 * Значение поля «день» — как у пользовательского поля «дата»: день, пара «между» или относительная
 * дата. «Час неактивності» — срок этапа сделки, у дня его нет: правило читается как у контакта.
 */
function readDay(op: FilterOperator, value: unknown): ValueRead<FilterValue> {
  if (RELATIVE_DATE_OPERATORS.includes(op) && isPlainObject(value)) {
    return readRelativeDate('contacts', op, value)
  }
  const read = readCustomValue('date', op, value)
  return read.ok && read.value !== undefined
    ? { ok: true, value: read.value }
    : { ok: false, path: '', message: read.ok ? 'ожидается дата' : read.message }
}

/** Значение оператора `was`: id этапа или непустой список id (без повторов, в нижнем регистре). */
function readStageList(value: unknown): ValueRead<string | string[]> {
  const id = { type: 'id' } as const
  if (!Array.isArray(value)) {
    const one = readScalar(id, value)
    return typeof one === 'string'
      ? { ok: true, value: one }
      : { ok: false, path: '', message: 'ожидается id этапа или список id' }
  }
  if (value.length === 0) {
    return { ok: false, path: '', message: 'ожидается непустой список этапов' }
  }
  if (value.length > FILTER_LIMITS.listValues) return { ok: false, path: '', ...LIST_TOO_LONG }
  const read: string[] = []
  for (const item of value) {
    const one = readScalar(id, item)
    if (typeof one !== 'string') return { ok: false, path: '', message: 'значение не той формы' }
    read.push(one)
  }
  return { ok: true, value: [...new Set(read)] }
}

/**
 * Значение «увійшов на етап» с оператором `op`: `{ stage, at? }`; `at` — момент ISO или
 * относительная дата (без «час неактивності»), обязателен у `lt|lte|gt|gte`. `path` ошибки — от
 * значения условия.
 */
function readStageEntry(
  entity: ConditionEntity,
  op: FilterOperator,
  value: unknown,
): ValueRead<StageEntryValue> {
  if (!isPlainObject(value)) return { ok: false, path: '', message: 'ожидается { stage, at }' }
  for (const key of Object.keys(value)) {
    if (key !== 'stage' && key !== 'at') {
      return { ok: false, path: `.${key}`, message: 'неизвестное поле значения' }
    }
  }
  const stage = readScalar({ type: 'id' }, value.stage)
  if (typeof stage !== 'string') return { ok: false, path: '.stage', message: 'ожидается id этапа' }
  const { at } = value
  if (at === undefined) {
    return op === 'eq' || op === 'neq'
      ? { ok: true, value: { stage } }
      : { ok: false, path: '.at', message: 'у сравнения по времени нужно время входа' }
  }
  if (isPlainObject(at)) {
    const relative = readRelativeDate(entity, op, at)
    if (!relative.ok) return { ok: false, path: `.at${relative.path}`, message: relative.message }
    // «Час неактивності» — срок текущего этапа сделки, ко входу на этап он не относится.
    if (relative.value.relative === 'rotting') {
      return { ok: false, path: '.at.relative', message: '«час неактивності» — не у входа на этап' }
    }
    return { ok: true, value: { stage, at: relative.value } }
  }
  const moment = readScalar({ type: 'date' }, at)
  return typeof moment === 'string'
    ? { ok: true, value: { stage, at: moment } }
    : { ok: false, path: '.at', message: 'ожидается дата и время ISO или относительная дата' }
}

/**
 * Проверяет фильтр списка `entity`, пришедший снаружи (параметр запроса, тело, сохранённый
 * фильтр), и приводит к единому виду: id в нижнем регистре, текст без пробелов по краям,
 * списки без повторов. Неизвестное поле, оператор не своего типа или значение не той формы —
 * ошибка с путём, а не молча отброшенное условие.
 */
export function parseFilter(
  entity: ConditionEntity,
  input: unknown,
  custom: readonly CustomFilterField[] = [],
): FilterParseResult {
  const fields: Record<string, FilterFieldSpec> = FILTER_FIELDS[entity]
  const vias: readonly string[] = CUSTOM_FIELD_VIAS[entity]
  let conditions = 0
  let error: FilterError | null = null
  const fail = (path: string, message: string, listLimit?: number) => {
    error ??= { path, message, ...(listLimit === undefined ? {} : { listLimit }) }
    return null
  }

  function node(value: unknown, path: string, depth: number): FilterNode | null {
    if (!isPlainObject(value)) return fail(path, 'ожидается условие или группа')
    if ('and' in value || 'or' in value) return group(value, path, depth)
    return condition(value, path)
  }

  function group(value: Record<string, unknown>, path: string, depth: number): FilterGroup | null {
    const keys = Object.keys(value)
    const op = keys[0]
    if (keys.length !== 1 || (op !== 'and' && op !== 'or')) {
      return fail(path, 'группа — ровно одно поле and или or')
    }
    if (depth > FILTER_LIMITS.depth) return fail(path, 'слишком глубокая вложенность групп')
    const items = value[op]
    if (!Array.isArray(items)) return fail(`${path}.${op}`, 'ожидается список')
    const parsed: FilterNode[] = []
    for (const [index, item] of items.entries()) {
      const child = node(item, `${path}.${op}.${index}`, depth + 1)
      if (!child) return null
      parsed.push(child)
    }
    return op === 'and' ? { and: parsed } : { or: parsed }
  }

  function condition(value: Record<string, unknown>, path: string): FilterCondition | null {
    for (const key of Object.keys(value)) {
      if (key !== 'field' && key !== 'op' && key !== 'value') {
        return fail(`${path}.${key}`, 'неизвестное поле условия')
      }
    }
    conditions += 1
    if (conditions > FILTER_LIMITS.conditions) return fail(path, 'слишком много условий')
    const { field, op } = value
    const ref = typeof field === 'string' ? parseAnyCustomRef(field) : null
    // Пользовательские поля связанных записей — только у сущностей, где они есть (CUSTOM_FIELD_VIAS:
    // контакт и организация сделки — тикет crm-filters/16; сделка, контакт и организация задачи —
    // тикет 17); своих пользовательских полей у задачи нет.
    if (ref && (ref.via ? !vias.includes(ref.via) : !hasOwnCustomFields(entity))) {
      return fail(`${path}.field`, 'неизвестное поле')
    }
    if (ref) {
      const found = findCustomField(custom, ref.key, ref.via)
      if (!found) {
        error ??= {
          path: `${path}.field`,
          message: 'неизвестное поле',
          unknownCustomField: String(field),
        }
        return null
      }
      const operator = op as FilterOperator
      if (typeof op !== 'string' || !customOperators(found.type, ref.part).includes(operator)) {
        return fail(`${path}.op`, 'оператор не подходит к полю')
      }
      const canonical = customFieldKey(found.id, ref.part, ref.via)
      // Дата и начало или конец интервала дат принимают и относительную дату.
      const dated = found.type === 'date' || (found.type === 'date_range' && ref.part !== undefined)
      if (dated && RELATIVE_DATE_OPERATORS.includes(operator) && isPlainObject(value.value)) {
        // Поле сделки задачи (`deal.custom.…`) — как поле фильтра сделок: «час неактивності» есть.
        const relative = readRelativeDate(
          ref.via === 'deal' ? 'deals' : entity,
          operator,
          value.value,
        )
        if (!relative.ok) return fail(`${path}.value${relative.path}`, relative.message)
        return { field: canonical, op: operator, value: relative.value }
      }
      const read = readCustomValue(found.type, operator, value.value)
      if (!read.ok) return fail(`${path}.value`, read.message, read.listLimit)
      return read.value === undefined
        ? { field: canonical, op: operator }
        : { field: canonical, op: operator, value: read.value }
    }
    if (typeof field !== 'string' || !Object.hasOwn(fields, field)) {
      return fail(`${path}.field`, 'неизвестное поле')
    }
    const spec = fields[field] as FilterFieldSpec
    if (typeof op !== 'string' || !operatorsOf(spec).includes(op as FilterOperator)) {
      return fail(`${path}.op`, 'оператор не подходит к полю')
    }
    const operator = op as FilterOperator
    if (VALUELESS_OPERATORS.includes(operator)) {
      if (value.value !== undefined) return fail(`${path}.value`, 'у оператора нет значения')
      return { field, op: operator }
    }
    if (operator === 'in_team') {
      // Значение — id команды, а не пользователя: «я» и чужие строки не годятся.
      const team = readScalar({ type: 'id' }, value.value)
      return typeof team === 'string'
        ? { field, op: operator, value: team }
        : fail(`${path}.value`, 'ожидается id команды')
    }
    if (operator === 'was') {
      const stages = readStageList(value.value)
      if (!stages.ok) {
        return fail(`${path}.value${stages.path}`, stages.message, stages.listLimit)
      }
      return { field, op: operator, value: stages.value }
    }
    if (spec.type === 'stage_entry') {
      const entry = readStageEntry(entity, operator, value.value)
      if (!entry.ok) return fail(`${path}.value${entry.path}`, entry.message)
      return { field, op: operator, value: entry.value }
    }
    if (spec.type === 'day') {
      const day = readDay(operator, value.value)
      return day.ok
        ? { field, op: operator, value: day.value }
        : fail(`${path}.value${day.path}`, day.message)
    }
    // Список значений: «є серед» / «немає серед» и все операторы набора (id_set — метки сделки:
    // eq / neq — ровно этот набор, contains / not_contains — все указанные).
    if (operator === 'in' || operator === 'not_in' || spec.type === 'id_set') {
      const list = value.value
      if (!Array.isArray(list) || list.length === 0) {
        return fail(`${path}.value`, 'ожидается непустой список значений')
      }
      if (list.length > FILTER_LIMITS.listValues) {
        return fail(`${path}.value`, LIST_TOO_LONG.message, LIST_TOO_LONG.listLimit)
      }
      const read: string[] = []
      for (const item of list) {
        const scalar = readScalar(spec, item)
        if (typeof scalar !== 'string') return fail(`${path}.value`, 'значение не той формы')
        read.push(scalar)
      }
      return { field, op: operator, value: [...new Set(read)] }
    }
    if (spec.type === 'date' && isPlainObject(value.value)) {
      // «Час неактивності» — срок этапа самой сделки: у полей задачи, строки товара, контакта и
      // организации его нет; у полей сделки (`deal.<поле>`) фильтров задач, контактов и
      // организаций — есть.
      const ownDealField = isOwnDealField(entity, field)
      const relative = readRelativeDate(ownDealField ? 'deals' : entity, operator, value.value)
      if (!relative.ok) return fail(`${path}.value${relative.path}`, relative.message)
      if (relative.value.relative === 'rotting' && !ownDealField) {
        return fail(`${path}.value.relative`, '«час неактивності» — только у полей самой сделки')
      }
      return { field, op: operator, value: relative.value }
    }
    const scalar = readScalar(spec, value.value)
    if (scalar === null) return fail(`${path}.value`, 'значение не той формы')
    return { field, op: operator, value: scalar }
  }

  if (!isPlainObject(input)) return { ok: false, error: { path: '', message: 'ожидается группа' } }
  const root = group(input, '', 1)
  if (!root) {
    return { ok: false, error: error ?? { path: '', message: 'ожидается группа' } }
  }
  return { ok: true, filter: root }
}

// ---- Колонки и сортировка списков -------------------------------------------------------------

/**
 * Стандартные поля основного контакта и организации сделки — колонки списка сделок (тикет
 * crm-pipedrive-look/16, как «Телефон (Person)» в Pipedrive). Свои поля этих записей — колонки
 * `contact.custom.<id>`, `organization.custom.<id>` (поля каталога сделок с отметкой `via`).
 * Сортировки по ним нет.
 */
export const DEAL_RELATED_COLUMNS = [
  'contact.phone',
  'contact.email',
  'organization.address',
  'organization.website',
] as const

export type DealRelatedStandardColumn = (typeof DEAL_RELATED_COLUMNS)[number]

/**
 * Колонка списка сделок по полю основного контакта или организации сделки: стандартное поле
 * (`field`) или своё поле записи (`custom` — id или код, как в ключе колонки).
 */
export type DealRelatedColumn =
  | { record: 'contact'; field: 'phone' | 'email' }
  | { record: 'organization'; field: 'address' | 'website' }
  | { record: RelatedCustomRecord; custom: string }

/**
 * Разбор ключа колонки списка сделок `contact.phone`, `contact.email`, `organization.address`,
 * `organization.website`, `contact.custom.<id|код>`, `organization.custom.<id|код>`; другая
 * колонка — null.
 */
export function parseDealRelatedColumn(column: string): DealRelatedColumn | null {
  if (Object.hasOwn(DEAL_RELATED_STANDARD, column)) {
    return DEAL_RELATED_STANDARD[column as DealRelatedStandardColumn]
  }
  const ref = relatedColumnRef('deals', column)
  if (!ref || ref.part !== undefined) return null
  return { record: ref.via as RelatedCustomRecord, custom: ref.key }
}

const DEAL_RELATED_STANDARD: Record<DealRelatedStandardColumn, DealRelatedColumn> = {
  'contact.phone': { record: 'contact', field: 'phone' },
  'contact.email': { record: 'contact', field: 'email' },
  'organization.address': { record: 'organization', field: 'address' },
  'organization.website': { record: 'organization', field: 'website' },
}

/**
 * Ссылка колонки списка `entity` на своё поле основного контакта или организации сделки
 * (`contact.custom.<id|код>`, `organization.custom.<id|код>`, с `via`): только у сделок; другая
 * колонка — null.
 */
export function relatedColumnRef(entity: FilterEntity, column: string): CustomFieldRef | null {
  if (entity !== 'deals') return null
  const ref = parseAnyCustomRef(column)
  const records: readonly string[] = RELATED_CUSTOM_RECORDS
  return ref?.via !== undefined && records.includes(ref.via) ? ref : null
}

/** Поля последней заявки сделки, которые показывает список сделок (тикет crm-filters/43). */
export const DEAL_REGISTRATION_FIELDS = [
  'webinar',
  'utmSource',
  'utmMedium',
  'utmCampaign',
  'utmContent',
  'utmTerm',
] as const
export type DealRegistrationField = (typeof DEAL_REGISTRATION_FIELDS)[number]
export type DealRegistrationColumn = `registration.${DealRegistrationField}`

/** Колонки последней заявки сделки: `registration.<поле>`, как у условий фильтра. Сортировки нет. */
export const DEAL_REGISTRATION_COLUMNS: readonly DealRegistrationColumn[] =
  DEAL_REGISTRATION_FIELDS.map((field) => `registration.${field}` as const)

/** Поле заявки колонки списка сделок `registration.<поле>`; другая колонка — null. */
export function dealRegistrationField(column: string): DealRegistrationField | null {
  return DEAL_REGISTRATION_FIELDS.find((field) => column === `registration.${field}`) ?? null
}

/** Товары сделки в списке (тикет crm-filters/43): разные названия по порядку строк и число строк. */
export interface DealProductSummary {
  names: string[]
  lines: number
}

/** Ячейка «Товари» — одна на экран и выгрузку: «Курс А, Курс Б (3)»; без товаров — пусто. */
export const dealProductsText = ({ names, lines }: DealProductSummary): string =>
  lines === 0 ? '' : `${names.join(', ')} (${lines})`

/** Колонки списков: ключ — для выбора колонок, сортировки и выгрузки CSV. */
export const LIST_COLUMNS = {
  deals: [
    'title',
    'pipeline',
    'stage',
    'status',
    'amount',
    'currency',
    'owner',
    'contact',
    'organization',
    'createdAt',
    'stageChangedAt',
    'wonAt',
    'lostAt',
    'lostReason',
    'archivedAt',
    'nextTask',
    // Ожидаемая дата закрытия, «Час оновлення» и товары (тикет crm-filters/43).
    'expectedCloseDate',
    'updatedAt',
    'products',
    // «Мітки» (тикет crm-pipedrive-look/27): метки сделки чипами; сортировки по ней нет.
    'labels',
    // Поля основного контакта и организации (тикет crm-pipedrive-look/16), без сортировки.
    ...DEAL_RELATED_COLUMNS,
    // Вебинар и UTM последней заявки (тикет crm-filters/43), без сортировки.
    ...DEAL_REGISTRATION_COLUMNS,
  ],
  contacts: [
    'name',
    'phone',
    'email',
    'organization',
    'language',
    'possibleDuplicate',
    'createdAt',
    'updatedAt',
    // Как в Pipedrive (тикет crm-pipedrive-look/19): число закрытых (выигранных и проигранных) и
    // открытых сделок не в архиве, где контакт основной, дата ближайшей невыполненной задачи
    // контакта — по сделкам и задачам в охвате того, кто смотрит; «Власник» — имя владельца.
    'closedDeals',
    'openDeals',
    'nextTaskDate',
    'owner',
    // Должность и день рождения (тикет crm-deals/23), без сортировки, как телефон и язык.
    'jobTitle',
    'birthday',
  ],
  // «Власник» — имя владельца организации (тикет crm-pipedrive-look/46).
  organizations: ['name', 'address', 'website', 'owner', 'createdAt', 'updatedAt'],
} as const satisfies Record<FilterEntity, readonly string[]>

export type ListColumn<E extends FilterEntity> = (typeof LIST_COLUMNS)[E][number]

/** Колонки по умолчанию, пока пользователь не выбрал свои. */
export const DEFAULT_LIST_COLUMNS: { [E in FilterEntity]: readonly ListColumn<E>[] } = {
  deals: ['title', 'stage', 'status', 'amount', 'owner', 'contact', 'createdAt'],
  // Набор и порядок Pipedrive (тикет crm-pipedrive-look/19, ответ владельца D).
  contacts: [
    'name',
    'organization',
    'email',
    'phone',
    'closedDeals',
    'openDeals',
    'nextTaskDate',
    'owner',
  ],
  // «Власник» — в конце, как «Владелец» в Pipedrive (тикет crm-pipedrive-look/46).
  organizations: ['name', 'address', 'website', 'createdAt', 'owner'],
}

/**
 * Поля сортировки сделок, которых нет среди колонок списка: их предлагает «Сортувати за»
 * канбана (тикет crm-filters/24, как в нашем Pipedrive).
 */
const DEAL_SORT_EXTRA = ['doneTaskCount', 'openTaskCount', 'productCount'] as const

/**
 * Колонки списка сделок без сортировки: «Мітки» и товары — набор, а не одно значение (тикет 27; по
 * числу товаров — `productCount`); поля контакта и организации (тикет crm-pipedrive-look/16) и
 * последней заявки — сортировки по ним нет, как в `crm-filters/24`.
 */
const DEAL_UNSORTED = [
  'labels',
  'products',
  ...DEAL_RELATED_COLUMNS,
  ...DEAL_REGISTRATION_COLUMNS,
] as const
type DealUnsorted = (typeof DEAL_UNSORTED)[number]
const DEAL_SORTED_COLUMNS = LIST_COLUMNS.deals.filter(
  (column): column is Exclude<ListColumn<'deals'>, DealUnsorted> =>
    !(DEAL_UNSORTED as readonly string[]).includes(column),
)

/**
 * Колонки, по которым список сортируется. У сделок — каждая колонка списка, кроме «Мітки»
 * (DEAL_UNSORTED), и поля «Сортувати за» канбана (тикет crm-filters/24). Пустые значения (нет
 * организации, не выиграна, без задач) — в конце при обоих направлениях, равные — по id:
 * курсор (значение и id последней строки) однозначен и с пустыми значениями
 * (apps/api/src/deals/board.ts).
 */
export const SORTABLE_COLUMNS = {
  deals: [...DEAL_SORTED_COLUMNS, ...DEAL_SORT_EXTRA],
  // «Власник» контакта — по имени владельца (тикет crm-pipedrive-look/19).
  contacts: ['name', 'owner', 'createdAt', 'updatedAt'],
  organizations: ['name', 'owner', 'createdAt', 'updatedAt'],
} as const satisfies {
  deals: readonly (Exclude<ListColumn<'deals'>, DealUnsorted> | (typeof DEAL_SORT_EXTRA)[number])[]
  contacts: readonly ListColumn<'contacts'>[]
  organizations: readonly ListColumn<'organizations'>[]
}

export type SortableColumn<E extends FilterEntity> = (typeof SORTABLE_COLUMNS)[E][number]
/** Колонка пользовательского поля: `custom.<id>`. */
export type CustomColumn = `custom.${string}`
export type SortDirection = 'asc' | 'desc'

export interface ListSort<E extends FilterEntity> {
  column: SortableColumn<E> | CustomColumn
  direction: SortDirection
}

/**
 * Сортировка из параметра `sort=<колонка>:<asc|desc>`; null — не годится. Пользовательское поле
 * (`custom.<id|код>`) — из каталога `custom`, кроме «несколько вариантов» (customSortable);
 * в ответе — `custom.<id>`.
 */
export function parseSort<E extends FilterEntity>(
  entity: E,
  raw: string,
  custom: readonly CustomFilterField[] = [],
): ListSort<E> | null {
  const [column, direction, ...rest] = raw.split(':')
  if (rest.length > 0 || (direction !== 'asc' && direction !== 'desc')) return null
  if (column === undefined) return null
  const ref = parseCustomRef(column)
  if (ref) {
    const found = findCustomField(custom, ref.key)
    if (!found || ref.part || !customSortable(found.type)) return null
    return { column: customFieldKey(found.id) as CustomColumn, direction }
  }
  const columns: readonly string[] = SORTABLE_COLUMNS[entity]
  if (!columns.includes(column)) return null
  return { column: column as SortableColumn<E>, direction }
}

/**
 * Варианты «Сортувати за» канбана сделок в порядке меню — как в нашем Pipedrive (ответ
 * владельца 2026-12-03, .scratch/crm-filters/spec.md, ответ 13): наступна задача, назва, сума,
 * контакт, організація, очікувана дата закриття, створено, час оновлення, виконані задачі,
 * задачі до виконання, кількість товарів, відповідальний. Письма — после эпика почты.
 * Список повторён проверкой базы (packages/db/migrations/0045_view_settings.ts).
 */
export const KANBAN_SORT_COLUMNS = [
  'nextTask',
  'title',
  'amount',
  'contact',
  'organization',
  'expectedCloseDate',
  'createdAt',
  'updatedAt',
  'doneTaskCount',
  'openTaskCount',
  'productCount',
  'owner',
] as const satisfies readonly SortableColumn<'deals'>[]

export type KanbanSortColumn = (typeof KANBAN_SORT_COLUMNS)[number]

export interface KanbanSort {
  column: KanbanSortColumn
  direction: SortDirection
}

/** Сортировка канбана, пока пользователь не выбрал свою: «Створено», новые сверху. */
export const DEFAULT_KANBAN_SORT: KanbanSort = { column: 'createdAt', direction: 'desc' }

/** Выбор «Сортувати за» из тела запроса `{ column, direction }`; null — не годится. */
export function parseKanbanSort(raw: unknown): KanbanSort | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const { column, direction } = raw as Record<string, unknown>
  if (direction !== 'asc' && direction !== 'desc') return null
  const columns: readonly unknown[] = KANBAN_SORT_COLUMNS
  if (!columns.includes(column)) return null
  return { column: column as KanbanSortColumn, direction }
}

/** Разбор перечня колонок (parseColumns). */
export type ColumnsResult =
  | { ok: true; columns: string[] }
  | { ok: false; unknownCustomField?: string; unknownColumn?: string }

/**
 * Колонки списка из перечня `raw` (выгрузка: `columns=a,b,c`): системные — из LIST_COLUMNS,
 * пользовательские — `custom.<id|код>` из каталога `custom` (в ответе — `custom.<id>`), у сделок —
 * ещё свои поля контакта и организации `contact.custom.<id|код>`, `organization.custom.<id|код>`
 * (поля каталога с `via`, в ответе — с id; тикет crm-pipedrive-look/16).
 * Повторы убираются. Пустой перечень — `{ ok: false }`, незнакомая колонка — ещё и
 * `unknownColumn` (API называет её в отказе, тикет crm-filters/43); пользовательское поле не из
 * каталога — `unknownCustomField` (API отвечает 422, как на неизвестный код).
 */
export function parseColumns(
  entity: FilterEntity,
  raw: readonly string[],
  custom: readonly CustomFilterField[] = [],
): ColumnsResult {
  const known: readonly string[] = LIST_COLUMNS[entity]
  const columns: string[] = []
  for (const column of raw) {
    const ref = parseCustomRef(column) ?? relatedColumnRef(entity, column)
    const found = ref && !ref.part ? findCustomField(custom, ref.key, ref.via) : undefined
    if (ref && !found) return { ok: false, unknownCustomField: column }
    if (!ref && !known.includes(column)) return { ok: false, unknownColumn: column }
    const key = found ? customFieldKey(found.id, undefined, ref?.via) : column
    if (!columns.includes(key)) columns.push(key)
  }
  return columns.length === 0 ? { ok: false } : { ok: true, columns }
}

/**
 * Фильтр без условий по пользовательским полям, которых нет в каталоге `custom` (поле в архиве,
 * удалено или скрыто от того, кто открыл фильтр): так открывается сохранённый фильтр —
 * условие не применяется, интерфейс показывает «умова недоступна» (решено без владельца,
 * подтвердить). Так же — условия о воронках, этапах и сделках `closed`, закрытых роли (тикет
 * crm-build/33); из списка значений уходят только они. `removed` — сколько условий убрано.
 */
export function withoutUnavailable(
  filter: FilterGroup,
  custom: readonly CustomFilterField[],
  closed: ReadonlySet<string>,
): { filter: FilterGroup; removed: number } {
  let removed = 0
  const isClosed = (value: unknown) => typeof value === 'string' && closed.has(value.toLowerCase())
  /** Условие без закрытых значений; undefined — кроме них, в нём ничего нет. */
  const open = (item: FilterCondition): FilterCondition | undefined => {
    const { value } = item
    if (Array.isArray(value)) {
      const left = value.filter((one) => !isClosed(one))
      if (left.length === value.length) return item
      return left.length === 0 ? undefined : { ...item, value: left as FilterValue }
    }
    const names = typeof value === 'object' ? Object.values(value) : [value]
    return names.some(isClosed) ? undefined : item
  }
  const keep = (group: FilterGroup): FilterGroup => {
    const { op, items } = groupParts(group)
    const kept: FilterNode[] = []
    for (const item of items) {
      if (isFilterGroup(item)) {
        // Вложенная группа, у которой убрали все условия, уходит целиком: пустая группа
        // в базе — «истина», и внутри «или» она расширила бы выборку до всех записей.
        const before = removed
        const child = keep(item)
        if (removed === before || groupParts(child).items.length > 0) kept.push(child)
        continue
      }
      const ref = parseAnyCustomRef(item.field)
      const shown = ref && !findCustomField(custom, ref.key, ref.via) ? undefined : open(item)
      if (shown) kept.push(shown)
      else removed += 1
    }
    return op === 'and' ? { and: kept } : { or: kept }
  }
  const result = keep(filter)
  return { filter: result, removed }
}

/**
 * Счётчик результатов: точное число, а если считать всё долго — нижняя граница
 * (`approximate: true`): `count` равен EXACT_COUNT_LIMIT, записей не меньше, интерфейс показывает
 * «10 000+» (тикет crm-build/24).
 */
export interface ListCount {
  count: number
  approximate: boolean
}

/** До скольких строк счётчик точный всегда, сколько бы ни длился подсчёт. */
export const EXACT_COUNT_LIMIT = 10_000

// ---- Сохранённые фильтры ----------------------------------------------------------------------

/** Кто видит сохранённый фильтр: только автор, команда автора, весь проект. */
export const SAVED_FILTER_VISIBILITIES = ['personal', 'team', 'project'] as const
export type SavedFilterVisibility = (typeof SAVED_FILTER_VISIBILITIES)[number]

/** Сохранённый фильтр в ответах API (`GET /v1/saved-filters`). */
export interface SavedFilterSummary {
  id: string
  entity: FilterEntity
  name: string
  visibility: SavedFilterVisibility
  /** Команда фильтра с видимостью team. */
  teamId: string | null
  ownerId: string
  /** Условия, которые пользователь может применить (withoutUnavailable). */
  filter: FilterGroup
  /** Сколько условий не применяется: поле в архиве, удалено или скрыто — «умова недоступна». */
  unavailableConditions: number
  /** Может ли пользователь удалить фильтр. */
  canDelete: boolean
  createdAt: string
}

// ---- Карточка канбана -------------------------------------------------------------------------

/**
 * Сколько пользовательских полей показывает карточка канбана (тикеты crm-fields/07 и 10; было 3).
 * Больше не примет и база: место поля 1…7 (packages/db/migrations/0074_seven_card_fields.ts).
 */
export const KANBAN_CARD_FIELDS_LIMIT = 7

/**
 * Поля сделки на карточке канбана воронки (`/v1/pipelines/:id/card-fields`): id по порядку.
 * В ответе — только действующие поля, видимые в воронке и роли того, кто спрашивает.
 */
export interface KanbanCardFields {
  fieldIds: string[]
}
