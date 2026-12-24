import type { Database } from '@alpi/db'
import { withProject } from '@alpi/db'
import {
  type DateFormat,
  DEFAULT_DATE_FORMAT,
  DEFAULT_KANBAN_SORT,
  DEFAULT_TIME_FORMAT,
  filterColumnKeys,
  type Language,
  SAVED_FILTER_TYPES,
  type SavedFilterType,
  type TimeFormat,
} from '@alpi/shared'
import { type Kysely, sql, type Transaction } from 'kysely'
import { normalizeEmail } from '../members/service.ts'
import type { PipedriveClient } from '../pipedrive-filters/client.ts'
import { MAX_LIST_COLUMNS } from '../view-settings/routes.ts'
import { findLinked } from './links.ts'
import { withDryRun } from './load.ts'
import { findAccounts } from './users.ts'

// Личные настройки вида из Pipedrive (тикет crm-pipedrive-sync/26; spec.md, «Метки, закреплённые
// заметки, личные настройки вида», решение владельца по В16 — вариант а). Разовый шаг после
// первичной загрузки: `pnpm pipedrive-sync view-settings [--dry-run]`.
//
// - Каждому пользователю Pipedrive, чья учётная запись CRM найдена (findAccounts, users.ts: по прежней
//   связи, а без неё — по email), — язык и формат даты и времени в личные настройки (таблица user_preference,
//   crm-pipedrive-look/03), только если язык и форматы в CRM ещё по умолчанию: строка бывает и из-за
//   окна следующей задачи (тикет crm-tasks/20), его перенос не меняет. Язык — `uk`/`ru`
//   из языка Pipedrive (`language.language_code`, иначе начало `locale`); другой — не задаётся
//   (null: действует язык проекта). Формат — из `locale`: `en_US` — как в Pipedrive «English
//   (US)» (`us`, 12 часов), остальные — `dmy`, 24 часа. Всё по умолчанию — строка не пишется.
// - Владельцу токена (`GET /v1/users/me`) — то, что отдаёт `GET /v1/userSettings` и имеет пару в
//   настройках вида CRM (view_setting, crm-filters/24, crm-pipedrive-look/13 и 14): колонки
//   списков и воронка канбана. В каждом проекте-зеркале, где он действующий участник, и только
//   если строки настроек вида там у него ещё нет. Остальное — в отчёт «не перенесено» (только
//   ключи, без значений).
// - Остальным пользователям настройки вида не задаются: действуют значения по умолчанию.
// - Повтор ничего не меняет: свой язык, формат и строка настроек вида не трогаются, кто бы их ни
//   записал. Исключение — язык и форматы вернули к умолчаниям: по строке это не отличить от «не
//   выбирал», повтор перенесёт их снова.
//   `dryRun` — та же запись одной транзакцией, которая откатывается (withDryRun, load.ts).
//
// Публичный API Pipedrive отдаёт колонки и выбор канбана только владельцу токена, и их ключи в
// `userSettings` документацией не описаны: имена ниже (SETTING_LISTS, PIPELINE_SETTING) —
// предположение, проверяется первым настоящим запуском — отчёт перечисляет каждый ключ
// `userSettings`, который не перенесён, и поля `/v1/users`.

/** Ключ `userSettings` с колонками списка → список CRM. Имена — предположение (см. выше). */
const SETTING_LISTS: Readonly<Record<string, SavedFilterType>> = {
  deal_list_columns: 'deals',
  person_list_columns: 'contacts',
  organization_list_columns: 'organizations',
  activity_list_columns: 'tasks',
}

/** Ключ `userSettings` с выбранной воронкой канбана (id воронки Pipedrive). */
const PIPELINE_SETTING = 'current_pipeline_id'

/**
 * Колонки Pipedrive (ключ поля) → колонка списка CRM (LIST_COLUMNS, TASK_COLUMNS @alpi/shared).
 * Колонки пользовательских полей (ключ-хэш) — `custom.<id>` по ссылке поля в проекте.
 */
const PD_COLUMNS: Readonly<Record<SavedFilterType, Readonly<Record<string, string>>>> = {
  deals: {
    title: 'title',
    value: 'amount',
    currency: 'currency',
    pipeline_id: 'pipeline',
    stage_id: 'stage',
    status: 'status',
    user_id: 'owner',
    person_id: 'contact',
    org_id: 'organization',
    add_time: 'createdAt',
    stage_change_time: 'stageChangedAt',
    won_time: 'wonAt',
    lost_time: 'lostAt',
    lost_reason: 'lostReason',
    archive_time: 'archivedAt',
    next_activity_date: 'nextTask',
    label: 'labels',
    label_ids: 'labels',
  },
  contacts: {
    name: 'name',
    phone: 'phone',
    email: 'email',
    org_id: 'organization',
    add_time: 'createdAt',
    update_time: 'updatedAt',
    closed_deals_count: 'closedDeals',
    open_deals_count: 'openDeals',
    next_activity_date: 'nextTaskDate',
    owner_id: 'owner',
  },
  organizations: {
    name: 'name',
    address: 'address',
    owner_id: 'owner',
    add_time: 'createdAt',
    update_time: 'updatedAt',
  },
  tasks: {
    done: 'done',
    subject: 'subject',
    type: 'type',
    deal_id: 'deal',
    person_id: 'contact',
    org_id: 'organization',
    due_date: 'start',
    duration: 'duration',
    user_id: 'owner',
    marked_as_done_time: 'doneAt',
    priority: 'priority',
    note: 'note',
    add_time: 'createdAt',
  },
}

/** Сущность полей CRM списка; у задач своих полей нет. */
const LIST_FIELD_ENTITY: Readonly<
  Record<SavedFilterType, 'deal' | 'contact' | 'organization' | null>
> = { deals: 'deal', contacts: 'contact', organizations: 'organization', tasks: null }

/** Ключ пользовательского поля Pipedrive: 40 шестнадцатеричных знаков. */
const CUSTOM_FIELD_KEY = /^[0-9a-f]{40}$/

/** Пользователь Pipedrive: только то, что нужно настройкам. */
export interface PdUserLocale {
  id: number
  /** Нормализованный email; null — пустой или не email. */
  email: string | null
  language: Language | null
  dateFormat: DateFormat
  timeFormat: TimeFormat
}

export interface ViewSettingsResult {
  /** Пользователей в `/v1/users`. */
  users: number
  /** Получили язык и формат. */
  preferencesSet: number
  /** Уже со своими настройками в CRM — не тронуты. */
  preferencesKept: number
  /** Всё как по умолчанию CRM — писать нечего. */
  preferencesDefault: number
  /** Без учётной записи CRM (нет email или такой учётной записи, email связанного сменили в Pipedrive). */
  unmatched: number
  /** Поля объектов `/v1/users` (имена, по алфавиту) — для отчёта о проверке API. */
  userFields: string[]
  /** Ключи `/v1/userSettings` (по алфавиту). */
  settingKeys: string[]
  /** Что записано владельцу токена: строка на проект. */
  ownerWritten: string[]
  /** Не перенесено: причина строкой, без значений. */
  notTransferred: string[]
}

export interface ViewSettingsOptions {
  db: Kysely<Database>
  client: PipedriveClient
  dryRun?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Ключ из Pipedrive для отчёта: строкой, не длиннее 80 знаков. */
const shown = (key: string) => JSON.stringify(key.length > 80 ? `${key.slice(0, 80)}…` : key)

/** `ru_RU`, `ru-RU`, `RU` → `ru`; не строка или пусто — null. */
function languagePart(value: unknown): string | null {
  return typeof value === 'string' ? value.trim().toLowerCase().split(/[_-]/)[0] || null : null
}

/** Язык и формат пользователя Pipedrive из `language` и `locale` (объект `/v1/users`). */
export function localeOf(item: Record<string, unknown>): Omit<PdUserLocale, 'id' | 'email'> {
  const code =
    (isRecord(item.language) ? languagePart(item.language.language_code) : null) ??
    languagePart(item.locale)
  const language: Language | null = code === 'uk' || code === 'ru' ? code : null
  const locale = typeof item.locale === 'string' ? item.locale.trim().replace('-', '_') : ''
  const us = locale.toLowerCase() === 'en_us'
  return {
    language,
    dateFormat: us ? 'us' : DEFAULT_DATE_FORMAT,
    timeFormat: us ? '12h' : DEFAULT_TIME_FORMAT,
  }
}

/** Пользователь Pipedrive → язык и формат; без целого id — ошибка, а не тихий пропуск. */
function parseUser(item: unknown, index: number): PdUserLocale {
  const id = isRecord(item) ? item.id : undefined
  if (!isRecord(item) || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Pipedrive: у пользователя №${index} нет целого id`)
  }
  return { id, email: normalizeEmail(item.email), ...localeOf(item) }
}

/** Список колонок из значения настройки: массив строк, массив `{ key }` или строка через запятую. */
function columnKeys(value: unknown): string[] | null {
  const items = typeof value === 'string' ? value.split(',') : value
  if (!Array.isArray(items)) return null
  const keys: string[] = []
  for (const item of items) {
    const key = typeof item === 'string' ? item : isRecord(item) ? item.key : undefined
    if (typeof key !== 'string') return null
    if (key.trim()) keys.push(key.trim())
  }
  return keys
}

/** Что владельцу токена записать: колонки по спискам (ключи Pipedrive) и воронка. */
interface OwnerSettings {
  lists: Partial<Record<SavedFilterType, string[]>>
  pipelineId: number | null
}

/** userSettings → то, что имеет пару в CRM; остальные ключи — в `notTransferred`. */
function ownerSettingsOf(settings: Record<string, unknown>, notTransferred: Set<string>) {
  const result: OwnerSettings = { lists: {}, pipelineId: null }
  for (const [key, value] of Object.entries(settings)) {
    const list = Object.hasOwn(SETTING_LISTS, key) ? SETTING_LISTS[key] : undefined
    if (list !== undefined) {
      const keys = columnKeys(value)
      if (keys === null) notTransferred.add(`userSettings.${key}: значение не той формы`)
      else if (keys.length > 0) result.lists[list] = keys
      continue
    }
    if (key === PIPELINE_SETTING) {
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
        result.pipelineId = value
      } else if (value !== null && value !== 0) {
        notTransferred.add(`userSettings.${key}: значение не той формы`)
      }
      continue
    }
    notTransferred.add(`userSettings.${shown(key)}: нет пары в настройках вида CRM`)
  }
  return result
}

/**
 * Колонки списка `list` в проекте транзакции: ключи Pipedrive → ключи CRM по порядку, без
 * повторов. Нет пары — в `notTransferred`.
 */
async function crmColumns(
  trx: Transaction<Database>,
  projectCode: string,
  list: SavedFilterType,
  keys: readonly string[],
  notTransferred: Set<string>,
): Promise<string[]> {
  const known = filterColumnKeys(list)
  const entity = LIST_FIELD_ENTITY[list]
  const columns: string[] = []
  for (const key of keys) {
    let column: string | null = null
    if (Object.hasOwn(PD_COLUMNS[list], key)) {
      column = PD_COLUMNS[list][key] ?? null
    } else if (entity !== null && CUSTOM_FIELD_KEY.test(key)) {
      const fieldId = await findLinked(trx, 'field', key)
      const field =
        fieldId === null
          ? undefined
          : await trx
              .selectFrom('field_definition')
              .select('id')
              .where('id', '=', fieldId)
              .where('entity', '=', entity)
              .where('archived_at', 'is', null)
              .executeTakeFirst()
      if (field) column = `custom.${field.id}`
      else {
        notTransferred.add(
          `проект ${projectCode}, колонка списка ${list} ${shown(key)}: поле не перенесено в проект`,
        )
        continue
      }
    }
    if (column === null || !(column.startsWith('custom.') || known.includes(column))) {
      notTransferred.add(`колонка списка ${list} ${shown(key)}: нет такой колонки в CRM`)
      continue
    }
    if (!columns.includes(column)) columns.push(column)
  }
  if (columns.length > MAX_LIST_COLUMNS) {
    notTransferred.add(
      `колонки списка ${list}: больше ${MAX_LIST_COLUMNS} — перенесены первые ${MAX_LIST_COLUMNS}`,
    )
  }
  return columns.slice(0, MAX_LIST_COLUMNS)
}

/** Язык и формат всем сопоставленным пользователям; свой язык или формат не трогается. */
async function writePreferences(
  db: Kysely<Database>,
  users: readonly PdUserLocale[],
  accounts: ReadonlyMap<number, string>,
  result: ViewSettingsResult,
): Promise<void> {
  for (const user of users) {
    const userId = accounts.get(user.id)
    if (userId === undefined) {
      result.unmatched += 1
      continue
    }
    if (
      user.language === null &&
      user.dateFormat === DEFAULT_DATE_FORMAT &&
      user.timeFormat === DEFAULT_TIME_FORMAT
    ) {
      result.preferencesDefault += 1
      continue
    }
    const locale = {
      language: user.language,
      date_format: user.dateFormat,
      time_format: user.timeFormat,
    }
    const written = await db
      .insertInto('user_preference')
      .values({ user_id: userId, ...locale })
      .onConflict((oc) =>
        oc
          .column('user_id')
          .doUpdateSet({ ...locale, updated_at: sql`now()` })
          .where('user_preference.language', 'is', null)
          .where('user_preference.date_format', '=', DEFAULT_DATE_FORMAT)
          .where('user_preference.time_format', '=', DEFAULT_TIME_FORMAT),
      )
      .returning('user_id')
      .executeTakeFirst()
    if (written) result.preferencesSet += 1
    else result.preferencesKept += 1
  }
}

/** Настройки вида владельца токена в проектах-зеркалах, где он действующий участник. */
async function writeOwnerSettings(
  db: Kysely<Database>,
  ownerId: string,
  settings: OwnerSettings,
  result: ViewSettingsResult,
  notTransferred: Set<string>,
): Promise<void> {
  if (Object.keys(settings.lists).length === 0 && settings.pipelineId === null) return
  const projects = await db
    .selectFrom('project')
    .select(['id', 'code'])
    .where('pipedrive_mirror', '=', true)
    .orderBy('code')
    .execute()
  const route =
    settings.pipelineId === null
      ? undefined
      : await db
          .selectFrom('pipedrive_route')
          .select('project_id')
          .where('pipedrive_pipeline_id', '=', settings.pipelineId)
          .executeTakeFirst()
  if (settings.pipelineId !== null && route === undefined) {
    notTransferred.add(`воронка канбана: у воронки Pipedrive нет маршрута в проект`)
  }
  for (const project of projects) {
    await withProject(db, project.id, async (trx) => {
      const member = await trx
        .selectFrom('project_member')
        .select('id')
        .where('project_id', '=', project.id)
        .where('user_id', '=', ownerId)
        .where('disabled_at', 'is', null)
        .executeTakeFirst()
      if (!member) {
        notTransferred.add(`проект ${project.code}: владелец токена — не действующий участник`)
        return
      }
      const lists: Partial<Record<SavedFilterType, string[]>> = {}
      for (const list of SAVED_FILTER_TYPES) {
        const keys = settings.lists[list]
        if (keys === undefined) continue
        const columns = await crmColumns(trx, project.code, list, keys, notTransferred)
        if (columns.length > 0) lists[list] = columns
      }
      let pipelineId: string | null = null
      if (route?.project_id === project.id && settings.pipelineId !== null) {
        pipelineId = await findLinked(trx, 'pipeline', settings.pipelineId)
        if (pipelineId === null) {
          notTransferred.add(`проект ${project.code}, воронка канбана: воронка не перенесена`)
        }
      }
      if (Object.keys(lists).length === 0 && pipelineId === null) return
      // Строка уже есть — пользователь (или прошлый запуск) настроил вид сам: не трогается.
      const inserted = await trx
        .insertInto('view_setting')
        .values({
          project_id: project.id,
          user_id: ownerId,
          deal_kanban_sort_column: DEFAULT_KANBAN_SORT.column,
          deal_kanban_sort_direction: DEFAULT_KANBAN_SORT.direction,
          deal_kanban_pipeline_id: pipelineId,
          list_columns: JSON.stringify(lists),
        })
        .onConflict((oc) => oc.columns(['project_id', 'user_id']).doNothing())
        .returning('user_id')
        .executeTakeFirst()
      if (!inserted) {
        notTransferred.add(
          `проект ${project.code}: у владельца токена уже есть свои настройки вида — не тронуты`,
        )
        return
      }
      const parts = Object.entries(lists).map(([list, columns]) => `${list}: ${columns.length}`)
      if (pipelineId !== null) parts.push('воронка канбана')
      result.ownerWritten.push(`проект ${project.code}: ${parts.join(', ')}`)
    })
  }
}

/**
 * Перенос личных настроек: сначала чтение Pipedrive (`/users`, `/users/me`, `/userSettings`),
 * потом запись. `dryRun` — запись откатывается.
 */
export async function runViewSettings(options: ViewSettingsOptions): Promise<ViewSettingsResult> {
  const { client } = options
  const rawUsers = await client.get('/users')
  if (!Array.isArray(rawUsers)) throw new Error('Pipedrive: ответ /users — не список')
  const users = rawUsers.map(parseUser)
  const rawMe = await client.get('/users/me')
  if (!isRecord(rawMe)) throw new Error('Pipedrive: ответ /users/me — не объект')
  const me = parseUser(rawMe, 0)
  const rawSettings = await client.get('/userSettings')
  const settings = isRecord(rawSettings) ? rawSettings : {}

  const notTransferred = new Set<string>()
  const ownerSettings = ownerSettingsOf(settings, notTransferred)
  const result: ViewSettingsResult = {
    users: users.length,
    preferencesSet: 0,
    preferencesKept: 0,
    preferencesDefault: 0,
    unmatched: 0,
    userFields: [...new Set(rawUsers.flatMap((u) => (isRecord(u) ? Object.keys(u) : [])))].sort(),
    settingKeys: Object.keys(settings).sort(),
    ownerWritten: [],
    notTransferred: [],
  }
  const write = async (db: Kysely<Database>) => {
    const accounts = await db
      .transaction()
      .execute((trx) => findAccounts(trx, [...users.filter(({ id }) => id !== me.id), me]))
    await writePreferences(db, users, accounts, result)
    const ownerId = accounts.get(me.id)
    if (ownerId === undefined) {
      if (Object.keys(ownerSettings.lists).length > 0 || ownerSettings.pipelineId !== null) {
        notTransferred.add('настройки вида: владелец токена не найден в CRM')
      }
    } else {
      await writeOwnerSettings(db, ownerId, ownerSettings, result, notTransferred)
    }
  }
  if (options.dryRun) await withDryRun(options.db, write)
  else await write(options.db)
  result.notTransferred = [...notTransferred].sort()
  return result
}

/** Итог для вывода: числа и ключи, без email и значений настроек. */
export function viewSettingsSummary(result: ViewSettingsResult): string[] {
  return [
    `Пользователей Pipedrive: ${result.users}; без учётной записи CRM: ${result.unmatched}`,
    `Язык и формат: записано ${result.preferencesSet}, уже свои в CRM — не тронуты ${result.preferencesKept}, по умолчанию ${result.preferencesDefault}`,
    `Поля /v1/users: ${result.userFields.join(', ') || '—'}`,
    `Ключи /v1/userSettings: ${result.settingKeys.join(', ') || '—'}`,
    ...(result.ownerWritten.length > 0
      ? result.ownerWritten.map((line) => `Настройки вида владельца токена — ${line}`)
      : ['Настройки вида владельца токена: ничего не записано']),
    ...(result.notTransferred.length > 0
      ? ['Не перенесено:', ...result.notTransferred.map((line) => `  - ${line}`)]
      : ['Не перенесено: —']),
  ]
}
