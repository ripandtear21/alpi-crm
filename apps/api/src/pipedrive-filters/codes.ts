// Таблицы сопоставления Pipedrive → язык фильтров CRM (тикет crm-filters/09;
// .scratch/crm-filters/spec.md, «Перенос фильтров из Pipedrive» — «Сопоставление»).
//
// Коды операторов и относительных дат Pipedrive взяты из описания Filters API v1 и снимка
// docs/research/pipedrive-filters.md; с выгрузкой владельца (тикет 20) не сверены — файла выгрузки
// нет. Код, которого здесь нет, не угадывается: условие уходит в отчёт с причиной «неизвестный
// оператор» и самим кодом, и таблицу дополняют по отчёту пробного прогона.

import type { FilterEntity, RelativeDate } from '@alpi/shared'
import type { PdObject } from './source.ts'

/** Сущность фильтра Pipedrive → список CRM. Задачи (`activity`) — тикет 17, см. map.ts. */
export const PD_ENTITIES: Readonly<Record<string, FilterEntity>> = {
  deals: 'deals',
  people: 'contacts',
  org: 'organizations',
}

/** Объект условий самого списка: у фильтра контактов — `person`, у организаций — `organization`. */
export const OWN_OBJECT: Readonly<Record<FilterEntity, PdObject>> = {
  deals: 'deal',
  contacts: 'person',
  organizations: 'organization',
}

/** `visible_to` фильтра Pipedrive → видимость сохранённого фильтра CRM (пункт 5 решений). */
export const PD_VISIBILITY: Readonly<Record<string, 'personal' | 'project'>> = {
  '1': 'personal',
  '3': 'project',
}

/** Оператор Pipedrive в общем виде; к оператору CRM его приводит тип поля (map.ts). */
export type PdOperator =
  | 'eq'
  | 'neq'
  | 'lt'
  | 'gt'
  | 'lte'
  | 'gte'
  | 'empty'
  | 'not_empty'
  | 'contains'
  | 'not_contains'
  | 'starts_with'
  | 'not_starts_with'
  | 'in'
  | 'not_in'
  /** Этап «був» («было» в `/filters/helpers`). */
  | 'was'

/** Коды операторов в условиях Pipedrive (поле `operator`). */
export const PD_OPERATORS: Readonly<Record<string, PdOperator>> = {
  '=': 'eq',
  '!=': 'neq',
  '<': 'lt',
  '>': 'gt',
  '<=': 'lte',
  '>=': 'gte',
  'IS NULL': 'empty',
  'IS NOT NULL': 'not_empty',
  "LIKE '%$%'": 'contains',
  "NOT LIKE '%$%'": 'not_contains',
  "LIKE '$%'": 'starts_with',
  "NOT LIKE '$%'": 'not_starts_with',
  IN: 'in',
  'NOT IN': 'not_in',
  was: 'was',
}

/** Периоды, у которых код Pipedrive совпадает с правилом CRM (ADR 0007). */
const SAME_PERIODS = [
  'today',
  'yesterday',
  'tomorrow',
  'this_week',
  'last_week',
  'next_week',
  'this_month',
  'last_month',
  'next_month',
  'this_quarter',
  'last_quarter',
  'next_quarter',
  'this_year',
  'last_year',
  'next_year',
  'before_today',
  'today_or_later',
  'before_tomorrow',
  'tomorrow_or_later',
  'now',
] as const

/** «Час неактивності» (rotting) — коды Pipedrive, под которыми он может прийти. */
export const PD_ROTTING_CODES: readonly string[] = ['rotting', 'rotten_time', 'rotting_time']

const UNITS = { day: 'days', week: 'weeks', month: 'months' } as const

/**
 * Относительная дата Pipedrive (`extra_value` условия по дате) → правило CRM; не знаем — null.
 * «N днів (тижнів, місяців) тому» — `3_months_ago`, «через N» — `in_2_weeks`,
 * `2_weeks_later`, `2_weeks_from_now`.
 */
export function readPdRelative(code: unknown): RelativeDate | null {
  if (typeof code !== 'string') return null
  const value = code.trim().toLowerCase()
  if ((SAME_PERIODS as readonly string[]).includes(value)) {
    return { relative: value } as RelativeDate
  }
  if (PD_ROTTING_CODES.includes(value)) return { relative: 'rotting' }
  const ago = /^(\d{1,4})_(day|week|month)s?_ago$/.exec(value)
  if (ago?.[1] && ago[2]) {
    const unit = UNITS[ago[2] as keyof typeof UNITS]
    return { relative: `${unit}_ago`, n: Number(ago[1]) } as RelativeDate
  }
  const ahead =
    /^in_(\d{1,4})_(day|week|month)s?$/.exec(value) ??
    /^(\d{1,4})_(day|week|month)s?_(?:later|from_now|ahead)$/.exec(value)
  if (ahead?.[1] && ahead[2]) {
    const unit = UNITS[ahead[2] as keyof typeof UNITS]
    return { relative: `${unit}_ahead`, n: Number(ahead[1]) } as RelativeDate
  }
  return null
}

/**
 * Как значение условия Pipedrive становится значением CRM:
 * - user — id пользователя Pipedrive → участник проекта с тем же email;
 * - pipeline, stage — по названию воронки (и этапа в ней);
 * - lost_reason, product, task_type — по названию в справочнике проекта;
 * - link — связь с записью (контакт, организация): записи не переносятся, только «пусто»;
 * - enum — значение из `values` (код Pipedrive → значение CRM);
 * - currency — тот же код из списка валют проекта, архивная тоже (тикет crm-build/38);
 * - date — момент: дата Pipedrive — полночь в поясе проекта, или относительная дата;
 * - number, text, boolean — как есть;
 * - stage_entered — «увійшов на етап»: этап и время входа;
 * - label — метки сделки (тикет crm-pipedrive-look/44): метка CRM с тем же названием.
 */
export type SystemKind =
  | 'user'
  | 'pipeline'
  | 'stage'
  | 'lost_reason'
  | 'product'
  | 'task_type'
  | 'link'
  | 'enum'
  | 'currency'
  | 'date'
  | 'number'
  | 'text'
  | 'boolean'
  | 'stage_entered'
  | 'label'

export type SystemTarget =
  | { field: string; kind: SystemKind; values?: Readonly<Record<string, string>> }
  /** Поле есть в Pipedrive, но не в модели CRM (spec.md, «Чего нет в модели CRM»). */
  | { notInCrm: string }

const MAIL = { notInCrm: 'письма' } as const

/**
 * Системные поля Pipedrive по ключу (`key` в справочнике полей) и объекту условия. Поля
 * связанных записей сделки — с префиксом `contact.`, `organization.`, `task.`, `product.`
 * (map.ts добавляет его сам по объекту условия, здесь — имя поля без префикса).
 */
export const PD_SYSTEM_FIELDS: Readonly<Record<PdObject, Readonly<Record<string, SystemTarget>>>> =
  {
    deal: {
      user_id: { field: 'owner', kind: 'user' },
      creator_user_id: { field: 'createdBy', kind: 'user' },
      pipeline_id: { field: 'pipeline', kind: 'pipeline' },
      stage_id: { field: 'stage', kind: 'stage' },
      // «Увійшов на етап» (тикет 15): значение — этап, `extra_value` — время входа.
      entered_stage: { field: 'stageEntered', kind: 'stage_entered' },
      status: {
        field: 'status',
        kind: 'enum',
        values: { open: 'open', won: 'won', lost: 'lost' },
      },
      currency: { field: 'currency', kind: 'currency' },
      title: { field: 'title', kind: 'text' },
      value: { field: 'amount', kind: 'number' },
      add_time: { field: 'createdAt', kind: 'date' },
      update_time: { field: 'updatedAt', kind: 'date' },
      stage_change_time: { field: 'stageChangedAt', kind: 'date' },
      won_time: { field: 'wonAt', kind: 'date' },
      lost_time: { field: 'lostAt', kind: 'date' },
      expected_close_date: { field: 'expectedCloseDate', kind: 'date' },
      archive_time: { field: 'archivedAt', kind: 'date' },
      is_archived: { field: 'archived', kind: 'boolean' },
      lost_reason: { field: 'lostReason', kind: 'lost_reason' },
      org_id: { field: 'organization', kind: 'link' },
      person_id: { field: 'contact', kind: 'link' },
      next_activity_date: { field: 'nextTaskDate', kind: 'date' },
      last_activity_date: { field: 'lastTaskDate', kind: 'date' },
      activities_count: { field: 'taskCount', kind: 'number' },
      done_activities_count: { field: 'doneTaskCount', kind: 'number' },
      undone_activities_count: { field: 'openTaskCount', kind: 'number' },
      product_id: { field: 'product', kind: 'product' },
      email_messages_count: MAIL,
      last_incoming_mail_time: MAIL,
      last_outgoing_mail_time: MAIL,
      origin: { notInCrm: 'источник происхождения' },
      origin_id: { notInCrm: 'источник происхождения' },
      channel: { notInCrm: 'канал происхождения' },
      channel_id: { notInCrm: 'канал происхождения' },
      probability: { notInCrm: 'вероятность' },
      // Метки сделки (тикет crm-pipedrive-look/44): `label` — одна метка (старый вид), `label_ids`
      // — несколько; у людей и организаций меток в CRM нет.
      label: { field: 'labels', kind: 'label' },
      label_ids: { field: 'labels', kind: 'label' },
      visible_to: { notInCrm: 'видимость сделки' },
    },
    person: {
      name: { field: 'name', kind: 'text' },
      org_id: { field: 'organization', kind: 'link' },
      creator_user_id: { field: 'createdBy', kind: 'user' },
      add_time: { field: 'createdAt', kind: 'date' },
      update_time: { field: 'updatedAt', kind: 'date' },
      email_messages_count: MAIL,
      last_incoming_mail_time: MAIL,
      last_outgoing_mail_time: MAIL,
      label: { notInCrm: 'метка' },
      label_ids: { notInCrm: 'метка' },
    },
    organization: {
      name: { field: 'name', kind: 'text' },
      address: { field: 'address', kind: 'text' },
      creator_user_id: { field: 'createdBy', kind: 'user' },
      add_time: { field: 'createdAt', kind: 'date' },
      update_time: { field: 'updatedAt', kind: 'date' },
      email_messages_count: MAIL,
      label: { notInCrm: 'метка' },
      label_ids: { notInCrm: 'метка' },
    },
    product: {
      product_id: { field: 'product', kind: 'product' },
      name: { field: 'name', kind: 'text' },
      quantity: { field: 'quantity', kind: 'number' },
      item_price: { field: 'price', kind: 'number' },
      add_time: { field: 'createdAt', kind: 'date' },
    },
    activity: {
      type: { field: 'type', kind: 'task_type' },
      subject: { field: 'subject', kind: 'text' },
      user_id: { field: 'owner', kind: 'user' },
      // «Срок» задачи Pipedrive — её начало в CRM; «дата выполнения» — когда отмечена выполненной.
      due_date: { field: 'startDate', kind: 'date' },
      marked_as_done_time: { field: 'doneAt', kind: 'date' },
      done: { field: 'done', kind: 'boolean' },
      add_time: { field: 'createdAt', kind: 'date' },
      created_by_user_id: { field: 'createdBy', kind: 'user' },
    },
  }

/**
 * Префикс поля связанной записи по сущности фильтра и объекту условия Pipedrive: у сделок —
 * контакт, организация, задачи и товары сделки; у контактов (тикет crm-filters/22) — организация,
 * сделки, где контакт основной, задачи и товары его сделок; у организаций — люди, сделки, задачи
 * и товары её сделок. Нет префикса — условие по такой записи не переносится.
 */
export const RELATED_PREFIX: Readonly<
  Record<FilterEntity, Readonly<Partial<Record<PdObject, string>>>>
> = {
  deals: {
    person: 'contact.',
    organization: 'organization.',
    activity: 'task.',
    product: 'product.',
  },
  contacts: {
    organization: 'organization.',
    deal: 'deal.',
    activity: 'task.',
    product: 'product.',
  },
  organizations: { person: 'contact.', deal: 'deal.', activity: 'task.', product: 'product.' },
}

/**
 * Пользовательские поля Pipedrive, ставшие системными полями CRM (docs/setup/alpi-start-fields.md,
 * «Не заводится»: данные регистрации — поля регистрации сделки; «Пакет» — товар сделки). Ключ —
 * название поля Pipedrive (normalizeName).
 */
export const PD_NAMED_SYSTEM_FIELDS: Readonly<Record<string, SystemTarget>> = {
  'дата регистрации': { field: 'registration.registeredAt', kind: 'date' },
  'дата реєстрації': { field: 'registration.registeredAt', kind: 'date' },
  форма: { field: 'registration.form', kind: 'text' },
  url: { field: 'registration.pageUrl', kind: 'text' },
  'utm source': { field: 'registration.utmSource', kind: 'text' },
  'utm medium': { field: 'registration.utmMedium', kind: 'text' },
  'utm campaign': { field: 'registration.utmCampaign', kind: 'text' },
  пакет: { field: 'product', kind: 'product' },
}

/**
 * Пользовательские поля Pipedrive → код поля CRM: столбцы «Поле Pipedrive» и «Код» таблицы
 * docs/setup/alpi-start-fields.md, раздел 1 (сверку держит codes.test.ts). Поля «Франча» в CRM
 * пока не заведены (`packages/db/src/presets/project-preset.ts`, пресет franch) — их условия уходят
 * в отчёт с причиной «нет поля».
 */
export const PD_CUSTOM_FIELD_CODES: ReadonlyArray<{
  object: 'deal' | 'person'
  name: string
  code: string
}> = [
  { object: 'deal', name: 'Score', code: 'score' },
  { object: 'deal', name: 'Пріоритет', code: 'priorytet' },
  { object: 'deal', name: 'SQL', code: 'sql' },
  { object: 'deal', name: 'Якість ліда', code: 'yakist_lida' },
  { object: 'deal', name: 'Купівельний намір', code: 'kupivelnyi_namir' },
  { object: 'deal', name: "Бар'єр", code: 'barier' },
  { object: 'deal', name: 'Тип клієнта', code: 'typ_kliienta' },
  { object: 'deal', name: 'Рід діяльності', code: 'rid_diialnosti' },
  { object: 'deal', name: 'ТИПАЖ ЦА', code: 'typazh_tsa' },
  { object: 'deal', name: 'Головний мотив в AI', code: 'holovnyi_motyv_v_ai' },
  { object: 'deal', name: 'Професія клієнта', code: 'profesiia_kliienta' },
  { object: 'deal', name: 'Взятий в роботу', code: 'vziatyi_v_robotu' },
  { object: 'deal', name: 'Після броні', code: 'pislia_broni' },
  { object: 'deal', name: 'Деталізація закриття', code: 'detalizatsiia_zakryttia' },
  { object: 'deal', name: 'Тип закриття', code: 'typ_zakryttia' },
  { object: 'deal', name: 'Потік', code: 'potik' },
  { object: 'deal', name: 'Менеджер саппорту', code: 'menedzher_sapportu' },
  { object: 'deal', name: 'Первичное касание', code: 'pervynnyi_dotyk' },
  { object: 'deal', name: 'Відділ продажів', code: 'viddil_prodazhiv' },
  { object: 'person', name: 'Telegram', code: 'telegram' },
]

/**
 * Название для сравнения: без пробелов по краям и повторных, нижний регистр, апострофы ’ ʼ ` — как
 * «'».
 */
export function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').replace(/[’ʼ`]/g, "'").toLowerCase()
}

/** Ответы «да/нет» вариантов Pipedrive («Так / Ні») для полей CRM типа «да/нет». */
export const BOOLEAN_LABELS: Readonly<Record<string, boolean>> = {
  так: true,
  да: true,
  yes: true,
  ні: false,
  нет: false,
  no: false,
}
