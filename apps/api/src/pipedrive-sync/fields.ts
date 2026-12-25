import type { Database } from '@alpi/db'
import {
  calendarDayProblem,
  FIELD_NAME_MAX_LENGTH,
  type FieldEntity,
  type FieldType,
  type FieldValue,
  fieldCodeFromName,
  fieldCodeProblem,
  fieldCodeWithSuffix,
  hasOptions,
  normalizeFieldValue,
  type ProjectCurrencies,
} from '@alpi/shared'
import { type Kysely, type RawBuilder, sql, type Transaction } from 'kysely'
import type { CONTACT_INFO_KEY } from '../contacts/pipedrive-info.ts'
import { projectCurrencies } from '../currencies/store.ts'
import type { PipedriveSyncClient } from '../pipedrive-filters/client.ts'
import { inSavepoint, sqlState } from '../roles/roles.ts'
import { withSyncProject } from './context.ts'
import { groupsForNewFields } from './field-groups.ts'
import { type PendingIssues, recordErrorCode } from './issues.ts'
import {
  currentProject,
  findLinked,
  LinkTaken,
  link,
  linkedIds,
  type PipedriveEntityType,
  type PipedriveIssue,
  raiseIssue,
  resolveIssue,
} from './links.ts'
import { emptyCopies } from './routes.ts'

// Поля 1:1 как в Pipedrive (тикет crm-pipedrive-sync/08; ADR 0008; spec.md, «Поля в проект»).
//
// - Описания: `/api/v2/dealFields`, `personFields`, `organizationFields` — только
//   пользовательские поля (`is_custom_field`); системные поля Pipedrive у CRM — свои столбцы.
// - Поле заводится в проекте, где у него есть непустые значения в записях проекта
//   (заполненность считает вызывающий — `filledFieldKeys` по записям проекта, тикет 15).
//   Название, порядок, порядок вариантов, «важное», видимость по воронкам — как в Pipedrive.
//   Группу ставит таблица «поле → группа» и только новому полю (field-groups.ts, тикет 34): в
//   API Pipedrive её нет. Прежнее «все поля — в группу Pipedrive» отменено 2026-12-24, 13.0.5.
// - Ссылки: `field` — ключ-хэш поля, `field_option` — `<ключ>:<id варианта>` (десятичный).
// - Поля брони и пакетов (PURCHASE_FIELDS, ответ владельца B 2026-12-04) не заводятся: их
//   значения — в `pipedrive_unmapped`, строки товаров из них делает тикет 27. Поля оплаты
//   («Страница оплаты», «Сделка WFP»…) — обычные поля сделки.
// - Чему нет места в CRM (неподдержанный тип, поле или вариант без ссылки, значение не по
//   правилам CRM) — в `pipedrive_unmapped.data.custom_fields` записи и проблема UNMAPPED_FIELD
//   (не блокирующая). Удалённое в Pipedrive поле в CRM не удаляется — проблема FIELD_DELETED.
// - Описания опрос читает раз в час, а поле заводит по записям прохода, поэтому значение приходит
//   и раньше своего поля или варианта. Оно ждёт в `pipedrive_unmapped`: проход полей заводит поле и
//   ради него (waitingKeys) и в той же транзакции дописывает его в записи (fillWaiting; тикет 43).
// - Так же ждут деньги в валюте, которой нет в списке проекта: валюту добавили — их дописывает ночная
//   сверка (fillAddedCurrencies; тикет crm-build/41).
// - Поле, которое база не приняла (fieldFailure), пропускается с блокирующей проблемой (FIELD_FAILURES), а
//   остальные поля и записи идут дальше (тикет 48). Новое поле с такой проблемой заводится снова каждым
//   проходом полей: раз в час и ночью. Значения до тех пор ждут, как у любого поля, которого ещё нет.
// - Неверная дата — та же проблема: своё поле, «Дата брони», ожидаемая дата сделки и лида
//   (`deal_field`), срок задачи (`activity_field`). У года вне границ (DATE_YEAR_MIN–MAX) id
//   проблемы — `<ключ>:<день Pipedrive>`: исходное значение видно в самой проблеме (тикет
//   crm-pipedrive-look/87).

/** Тип поля Pipedrive → тип поля CRM. Чего здесь нет — UNMAPPED_FIELD. */
export const PD_FIELD_TYPES: Readonly<Record<string, FieldType>> = {
  varchar: 'text',
  varchar_auto: 'text',
  text: 'long_text',
  double: 'number',
  monetary: 'money',
  date: 'date',
  daterange: 'date_range',
  time: 'time',
  enum: 'single_option',
  set: 'multi_option',
  phone: 'phone',
  address: 'address',
  user: 'user',
}

export function crmFieldType(pdType: string): FieldType | null {
  return Object.hasOwn(PD_FIELD_TYPES, pdType) ? (PD_FIELD_TYPES[pdType] ?? null) : null
}

/** День брони: неверный — проблема, в отличие от остальных полей брони и пакетов. */
export const BOOKING_DATE_FIELD = 'Дата брони'
/** Ссылка `product` товара брони, который завела синхронизация; хвост ссылки строки брони (purchases.ts). */
export const BOOKING = 'booking'

/**
 * Поля сделки брони и пакетов — по названию в Pipedrive (ответ владельца B 2026-12-04;
 * docs/research/pipedrive-fields-audit.md). Ключи сверяются с отчётом пробного прогона
 * (тикет 05). Поля не заводятся, их значения — в `pipedrive_unmapped` без UNMAPPED_FIELD (кроме
 * неверной «Дати брони»).
 */
export const PURCHASE_FIELDS = ['Пакет', 'Пакет послуг', BOOKING_DATE_FIELD, 'Після броні'] as const

export function isPurchaseField(entity: FieldEntity, name: string): boolean {
  return entity === 'deal' && PURCHASE_FIELDS.some((n) => n === name.trim())
}

/** Заводится ли поле Pipedrive полем CRM: тип в CRM есть, и это не поле брони или пакета. */
export function becomesField(entity: FieldEntity, pd: { name: string; type: string }): boolean {
  return crmFieldType(pd.type) !== null && !isPurchaseField(entity, pd.name)
}

/** Проблема: значению поля нет места в CRM. */
export const UNMAPPED_FIELD = 'UNMAPPED_FIELD'
/** Проблема: связанного поля больше нет в Pipedrive; в CRM поле остаётся. */
export const FIELD_DELETED = 'FIELD_DELETED'
/**
 * Проблема: тип связанного поля в Pipedrive сменился. Тип CRM остаётся прежним, значения нового
 * вида уходят в `pipedrive_unmapped`.
 */
export const FIELD_TYPE_CHANGED = 'FIELD_TYPE_CHANGED'

/** Проблема: видимость поля по воронкам не меняется из-за правила «обязательно с этапа» в CRM. */
export const FIELD_RULE_CONFLICT = 'FIELD_RULE_CONFLICT'
/** Проблема: поле окончательно удалили в CRM, а в Pipedrive оно осталось. */
export const FIELD_PURGED = 'FIELD_PURGED'
/** Проблема: база не приняла описание, варианты или ждавшие значения поля. */
export const FIELD_REJECTED = 'FIELD_REJECTED'
/** Почему поле не записано: проблема поля открыта, пока оно не запишется. */
const FIELD_FAILURES: readonly string[] = [FIELD_RULE_CONFLICT, FIELD_PURGED, FIELD_REJECTED]

/** SQLSTATE триггеров 0016_fields и 0017_field_values: правило «с этапа» — не для видимой воронки. */
const PIPELINE_HIDDEN = 'FD003'

/**
 * Отказ базы одному полю, который повтор сам не исправит: проблема и код для итога (без текста — в нём
 * бывают данные). Другая ошибка (связь с базой, взаимная блокировка, права, Pipedrive) — null.
 */
export function fieldFailure(error: unknown): { problem: string; code: string } | null {
  if (error instanceof LinkTaken) {
    return { problem: error.entityType === 'field' ? FIELD_PURGED : FIELD_REJECTED, code: 'LINKED' }
  }
  if (sqlState(error) === PIPELINE_HIDDEN) {
    return { problem: FIELD_RULE_CONFLICT, code: PIPELINE_HIDDEN }
  }
  const code = recordErrorCode(error)
  return code === null ? null : { problem: FIELD_REJECTED, code }
}

/** Поле, которое база не приняла: ключ Pipedrive и fieldFailure. */
export interface FailedField {
  key: string
  problem: string
  code: string
}

/** Ключ `pipedrive_unmapped.data` для значений пользовательских полей (mapCustomValues). */
export const CUSTOM_FIELDS_KEY = 'custom_fields'
/** Ключ `pipedrive_unmapped.data` для стандартных полей, которые не легли в CRM (тикеты 09, 11). */
export const STANDARD_FIELDS_KEY = 'standard_fields'
/**
 * Ключ `pipedrive_unmapped.data` сделки для строк её товаров: id строки Pipedrive → то, чему нет
 * места в строке CRM (скидка, налог, комментарий…; тикет 12, deal-products.ts).
 */
export const DEAL_PRODUCTS_KEY = 'deal_products'

/** Ключ `pipedrive_unmapped.data` задачи и заметки, приехавших из другого проекта (carried.ts). */
export const CARRIED_KEY = 'carried'

/** Ключ `pipedrive_unmapped.data` записи CRM с записями-ссылками её файлов (files.ts). */
export const FILES_KEY = 'files'

/** Путь описаний полей сущности CRM в API v2. */
const PD_FIELD_PATHS: Record<FieldEntity, string> = {
  deal: '/api/v2/dealFields',
  contact: '/api/v2/personFields',
  organization: '/api/v2/organizationFields',
}

/** Сущность проблемы поля (`pipedrive_issue.entity`). */
const ISSUE_ENTITY: Record<FieldEntity, string> = {
  deal: 'deal_field',
  contact: 'person_field',
  organization: 'organization_field',
}

/** Ключ поля: хэш из 40 знаков у пользовательских полей; без «:» — он разделяет ссылку варианта. */
const FIELD_KEY = /^[0-9A-Za-z_]{1,100}$/

/** Пользовательское поле Pipedrive. */
export interface PdField {
  /** Ключ-хэш (`field_code`). */
  key: string
  name: string
  /** `field_type` Pipedrive. */
  type: string
  /** Варианты в порядке Pipedrive. */
  options: { id: number; label: string }[]
  important: boolean
  /** Видимость по воронкам: во всех или id воронок Pipedrive. */
  pipelines: 'all' | number[]
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Описание поля из ответа `/api/v2/*Fields`; системное или без ключа и названия — null. */
export function readPdField(raw: unknown): PdField | null {
  if (!isObject(raw) || raw.is_custom_field !== true) return null
  const { field_code: key, field_name: name, field_type: type } = raw
  if (typeof key !== 'string' || !FIELD_KEY.test(key)) return null
  if (typeof name !== 'string' || typeof type !== 'string') return null
  const options = Array.isArray(raw.options)
    ? raw.options.flatMap((o: unknown) =>
        isObject(o) && Number.isSafeInteger(o.id) && typeof o.label === 'string'
          ? [{ id: o.id as number, label: o.label }]
          : [],
      )
    : []
  const show = isObject(raw.ui_visibility) ? raw.ui_visibility.show_in_pipelines : undefined
  const pipelines =
    isObject(show) && show.show_in_all === false && Array.isArray(show.pipeline_ids)
      ? show.pipeline_ids.filter((id: unknown): id is number => Number.isSafeInteger(id))
      : 'all'
  const important = isObject(raw.important_fields) && raw.important_fields.enabled === true
  return { key, name, type, options, important, pipelines }
}

/**
 * Пользовательские поля сущности в порядке Pipedrive. `system` — сюда же кладутся описания
 * системных полей из того же ответа (поле меток сделки, тикет 24): второй раз список не читается.
 */
export async function fetchPdFields(
  client: Pick<PipedriveSyncClient, 'getAllCursor'>,
  entity: FieldEntity,
  system?: unknown[],
): Promise<PdField[]> {
  const fields: PdField[] = []
  for await (const page of client.getAllCursor(PD_FIELD_PATHS[entity], {
    include_fields: 'ui_visibility,important_fields',
  })) {
    for (const raw of page) {
      const field = readPdField(raw)
      if (!field) system?.push(raw)
      if (field) fields.push(field)
    }
  }
  return fields
}

/** Пустое значение Pipedrive: null, пробелы, пустой список, объект без непустых частей. */
export function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  if (isObject(value)) {
    return 'value' in value ? isEmpty(value.value) : Object.values(value).every(isEmpty)
  }
  return false
}

/** `custom_fields` записи Pipedrive v2; нет — пусто. */
function customFieldsOf(record: unknown): Record<string, unknown> {
  return isObject(record) && isObject(record.custom_fields) ? record.custom_fields : {}
}

/**
 * Ключи полей с непустыми значениями в записях `records` (записи Pipedrive v2 одного проекта).
 * `into` — дополнить уже собранное (записи идут страницами).
 */
export function filledFieldKeys(
  records: Iterable<unknown>,
  into: Set<string> = new Set(),
): Set<string> {
  for (const record of records) {
    for (const [key, value] of Object.entries(customFieldsOf(record))) {
      if (!isEmpty(value)) into.add(key)
    }
  }
  return into
}

/** Что сделал проход полей в проекте: ключи Pipedrive (без названий). */
export interface FieldSyncReport {
  created: string[]
  renamed: string[]
  /** Поля, у которых добавлены варианты. */
  optionsAdded: string[]
  /** Связанные поля, которых больше нет в Pipedrive (FIELD_DELETED). */
  deleted: string[]
  /** Связанные поля, у которых в Pipedrive сменился тип (FIELD_TYPE_CHANGED). */
  retyped: string[]
  /** Поля с данными в проекте, которым нет типа в CRM (UNMAPPED_FIELD). */
  unmapped: string[]
  /** Новые поля, оставленные не в своей группе из-за прав роли (field-groups.ts). */
  groupRestricted: string[]
  /** Поля, которые база не приняла: в CRM они прежние (FIELD_FAILURES). */
  failed: FailedField[]
}

const fieldName = (name: string, fallback: string) =>
  name.trim().slice(0, FIELD_NAME_MAX_LENGTH).trim() || fallback

const optionKey = (key: string, id: number) => `${key}:${id}`

/**
 * Проход полей сущности `entity` в проекте `projectId`: заводит поля из `fields` (порядок
 * Pipedrive), у которых есть значения в проекте (`filled` и waitingKeys), обновляет уже связанные и
 * дописывает значения, которые ждали поля или варианта (fillWaiting).
 * Запись — одной транзакцией синхронизации; проблемы — после неё, своими транзакциями. База не приняла одно
 * поле (fieldFailure) — транзакция идёт ещё раз, каждое поле в своей точке сохранения: такие пропущены
 * (`failed`), остальные записаны.
 */
export async function syncProjectFields(
  db: Kysely<Database>,
  projectId: string,
  entity: FieldEntity,
  fields: readonly PdField[],
  filled: ReadonlySet<string>,
): Promise<FieldSyncReport> {
  const write = (apart: boolean) =>
    withSyncProject(db, projectId, (trx) =>
      writeProjectFields(trx, projectId, entity, fields, filled, apart),
    )
  let written: Awaited<ReturnType<typeof write>>
  try {
    written = await write(false)
  } catch (error) {
    if (fieldFailure(error) === null) throw error
    written = await write(true)
  }
  const { report, open } = written

  const issue = (key: string, code: string): PipedriveIssue => ({
    entity: ISSUE_ENTITY[entity],
    pipedriveId: key,
    projectId,
    code,
    blocking: false,
  })
  for (const key of report.unmapped) await raiseIssue(db, issue(key, UNMAPPED_FIELD))
  for (const key of report.deleted) await raiseIssue(db, issue(key, FIELD_DELETED))
  for (const key of report.retyped) await raiseIssue(db, issue(key, FIELD_TYPE_CHANGED))
  for (const field of report.failed) await raiseIssue(db, failedIssue(projectId, entity, field))
  // Проблема, которой в этом проходе нет, закрывается (тикет 16): поле снова есть в Pipedrive,
  // вернулось к прежнему типу, записалось, или сопоставление снято (ссылки или поля CRM больше нет).
  const still = new Set([
    ...report.deleted.map((key) => `${FIELD_DELETED}:${key}`),
    ...report.retyped.map((key) => `${FIELD_TYPE_CHANGED}:${key}`),
    ...report.failed.map(({ key, problem }) => `${problem}:${key}`),
  ])
  for (const row of open) {
    if (still.has(`${row.code}:${row.pipedrive_id}`)) continue
    await resolveIssue(db, {
      entity: ISSUE_ENTITY[entity],
      pipedriveId: row.pipedrive_id,
      projectId,
      code: row.code,
    })
  }
  return report
}

/** Проблема поля, которое база не приняла: только ключ и причина, без названия и значений. */
const failedIssue = (
  projectId: string,
  entity: FieldEntity,
  { key, problem }: FailedField,
): PipedriveIssue => ({
  entity: ISSUE_ENTITY[entity],
  pipedriveId: key,
  projectId,
  code: problem,
  blocking: true,
})

/** Ключи полей проекта с открытой проблемой FIELD_FAILURES. */
export async function failedFieldKeys(db: Kysely<Database>, projectId: string): Promise<string[]> {
  const rows = await withSyncProject(db, projectId, (trx) =>
    trx
      .selectFrom('pipedrive_issue')
      .select('pipedrive_id')
      .where('code', 'in', FIELD_FAILURES)
      .where('resolved_at', 'is', null)
      .execute(),
  )
  return rows.map((row) => row.pipedrive_id)
}

/** Запись одного поля в своей точке сохранения: его отказ (fieldFailure) — в `failed`. */
async function writeApart(
  trx: Transaction<Database>,
  key: string,
  failed: FailedField[],
  write: () => Promise<void>,
): Promise<void> {
  try {
    await inSavepoint(trx, write)
  } catch (error) {
    const failure = fieldFailure(error)
    if (failure === null) throw error
    failed.push({ key, ...failure })
  }
}

/**
 * Проход полей (syncProjectFields) в транзакции проекта. `apart` — каждое поле вместе с его ждущими
 * значениями в своей точке сохранения. `open` — проблемы полей, открытые до прохода.
 */
async function writeProjectFields(
  trx: Transaction<Database>,
  projectId: string,
  entity: FieldEntity,
  fields: readonly PdField[],
  filled: ReadonlySet<string>,
  apart: boolean,
): Promise<{ report: FieldSyncReport; open: { pipedrive_id: string; code: string }[] }> {
  const report: FieldSyncReport = {
    created: [],
    renamed: [],
    optionsAdded: [],
    deleted: [],
    retyped: [],
    unmapped: [],
    groupRestricted: [],
    failed: [],
  }
  const open = await trx
    .selectFrom('pipedrive_issue')
    .select(['pipedrive_id', 'code'])
    .where('entity', '=', ISSUE_ENTITY[entity])
    .where('code', 'in', [FIELD_DELETED, FIELD_TYPE_CHANGED, ...FIELD_FAILURES])
    .where('resolved_at', 'is', null)
    .execute()
  const failedBefore = new Set(
    open.flatMap((row) => (FIELD_FAILURES.includes(row.code) ? [row.pipedrive_id] : [])),
  )
  const fieldLinks = await linkedIds(trx, 'field')
  const linkedIdsSet = [...fieldLinks.values()]
  const rows =
    linkedIdsSet.length === 0
      ? []
      : await trx
          .selectFrom('field_definition')
          .select(['id', 'code', 'type', 'name_uk', 'position', 'is_important'])
          .where('entity', '=', entity)
          .where('id', 'in', linkedIdsSet)
          .execute()
  const crmById = new Map(rows.map((r) => [r.id, r]))
  const optionLinks = await linkedIds(trx, 'field_option')
  const seenIn = entity === 'deal' ? await fieldPipelines(trx, projectId) : null
  const codes = await trx
    .selectFrom('field_definition')
    .select('code')
    .where('entity', '=', entity)
    .execute()
  const takenCodes = new Set(codes.map((r) => r.code))
  const crmField = (pd: PdField) => crmById.get(fieldLinks.get(pd.key) ?? '')
  const absent = fields.filter((pd) => !crmField(pd) && becomesField(entity, pd))
  // Поле, которое не записалось раньше, — тоже: иначе проход без его значений закрыл бы проблему.
  const wanted = (key: string) => filled.has(key) || failedBefore.has(key)
  const waiting = await waitingKeys(
    trx,
    entity,
    absent.flatMap((pd) => (wanted(pd.key) ? [] : [pd.key])),
  )
  const isNew = (pd: PdField) => absent.includes(pd) && (wanted(pd.key) || waiting.has(pd.key))
  /** Поля, которые этот проход завёл или дополнил вариантами: ключ → чем записать их значения. */
  const opened: OpenedFields = new Map()
  const { groupOf, restricted } = await groupsForNewFields(
    trx,
    projectId,
    entity,
    fields.filter(isNew),
  )
  report.groupRestricted = restricted

  const writeField = async (pd: PdField, position: number): Promise<void> => {
    if (isPurchaseField(entity, pd.name)) return
    const pdType = crmFieldType(pd.type)
    const existing = crmField(pd)
    // Тип связанного поля — его тип в CRM: смена типа в Pipedrive не переносится (база не даёт
    // вариантов полю без списка, field_option_type), значения нового вида mapCustomValues кладёт
    // в pipedrive_unmapped.
    const type = existing ? (existing.type as FieldType) : pdType
    if (existing && pdType !== type) report.retyped.push(pd.key)
    if (type === null) {
      if (filled.has(pd.key)) report.unmapped.push(pd.key)
      return
    }
    const name = fieldName(pd.name, pd.key)
    let fieldId: string
    const code = existing?.code ?? freeCode(entity, name, takenCodes)
    if (!existing) {
      const groupId = groupOf.get(pd.key)
      if (groupId === undefined) return // значений в проекте нет
      const row = await trx
        .insertInto('field_definition')
        .values({
          project_id: projectId,
          entity,
          group_id: groupId,
          code,
          name_uk: name,
          type,
          position,
          is_important: pd.important,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      fieldId = row.id
      await link(trx, 'field', fieldId, pd.key)
    } else {
      fieldId = existing.id
      if (
        existing.name_uk !== name ||
        existing.position !== position ||
        existing.is_important !== pd.important
      ) {
        await trx
          .updateTable('field_definition')
          .set({ name_uk: name, position, is_important: pd.important, updated_at: sql`now()` })
          .where('id', '=', fieldId)
          .execute()
      }
      // shortcut: смена типа поля в Pipedrive не переносится (тип CRM остаётся прежним, значения
      // нового вида уходят в pipedrive_unmapped, проблема FIELD_TYPE_CHANGED), when пробный прогон
      // или опрос покажут такие поля.
    }
    if (seenIn) await writePipelines(trx, projectId, fieldId, seenIn(pd, code))
    const added = hasOptions(type) && (await syncOptions(trx, projectId, fieldId, pd, optionLinks))
    // Тип в Pipedrive сменился — значения нового вида в CRM не пишутся (pairedField).
    if (!existing || (added && pdType === type)) {
      const field = { code, type, options: pd.options }
      if (apart) await fillWaiting(trx, entity, new Map([[pd.key, field]]))
      else opened.set(pd.key, field)
    }
    // Итог поля — когда записано всё: откат точки сохранения его не вернёт.
    takenCodes.add(code)
    if (!existing) report.created.push(pd.key)
    else if (existing.name_uk !== name) report.renamed.push(pd.key)
    if (existing && added) report.optionsAdded.push(pd.key)
  }
  for (const [index, pd] of fields.entries()) {
    if (apart) await writeApart(trx, pd.key, report.failed, () => writeField(pd, index + 1))
    else await writeField(pd, index + 1)
  }
  if (opened.size > 0) await fillWaiting(trx, entity, opened)

  const seen = new Set(fields.map((pd) => pd.key))
  for (const [key, id] of fieldLinks) {
    if (!seen.has(key) && crmById.has(id)) report.deleted.push(key)
  }
  return { report, open }
}

/** Типы записей `pipedrive_unmapped` с полями сущности: лид — сделка CRM. */
const UNMAPPED_TYPES: Record<FieldEntity, readonly PipedriveEntityType[]> = {
  deal: ['deal', 'lead'],
  contact: ['contact'],
  organization: ['organization'],
}

/** Строки `pipedrive_unmapped` (u) текущего проекта с их ссылкой (l) и записью CRM (t). */
const unmappedRecords = (entity: FieldEntity) => sql`
  pipedrive_unmapped u
  join external_link l on l.project_id = u.project_id and l.source = 'pipedrive'
    and l.entity_type = u.entity_type and l.external_id = u.entity_id
  join ${sql.table(entity)} t
    on t.id = case when l.entity_id ~ '^[0-9a-f-]{36}$' then l.entity_id::uuid end
`

/**
 * Какие из полей `keys`, которых в проекте ещё нет, ждут в нём живые записи: значение пришло раньше поля.
 * Ключи — из открытых проблем UNMAPPED_FIELD: без них `pipedrive_unmapped` не просматривается.
 */
async function waitingKeys(
  trx: Transaction<Database>,
  entity: FieldEntity,
  keys: readonly string[],
): Promise<Set<string>> {
  if (keys.length === 0) return new Set()
  const { rows } = await sql<{ key: string }>`
    select i.pipedrive_id as key from pipedrive_issue i
    where i.project_id = ${currentProject} and i.entity = ${ISSUE_ENTITY[entity]}
      and i.code = ${UNMAPPED_FIELD} and i.resolved_at is null
      and i.pipedrive_id = any(${keys}::text[])
      and exists (
        select 1 from ${unmappedRecords(entity)}
        where u.project_id = i.project_id and u.entity_type = any(${UNMAPPED_TYPES[entity]}::text[])
          and u.data -> ${CUSTOM_FIELDS_KEY}::text ? i.pipedrive_id and t.deleted_at is null
      )
  `.execute(trx)
  return new Set(rows.map((row) => row.key))
}

type OpenedFields = Map<string, { code: string; type: FieldType; options: PdField['options'] }>

/** Записей за один запрос fillWaiting. */
const FILL_BATCH = 500

/**
 * Дописывает в записи проекта значения полей `opened`, которые пришли раньше поля, варианта или валюты, и закрывает
 * проблемы UNMAPPED_FIELD, если больше ничего не ждёт. Версия и время записи не меняются. Значение, которое
 * не легло и теперь, ждёт дальше. Не пишется и больше не ждёт то, что решено позже этой версии: поле уже
 * заполнено или его правил человек (журнал CRM), либо номер Pipedrive слит в другую запись. `skipMerged` —
 * запись, слитую в другую в самой CRM, не трогать: значение ждёт и видно в оставшейся.
 */
async function fillWaiting(
  trx: Transaction<Database>,
  entity: FieldEntity,
  opened: OpenedFields,
  { skipMerged = false }: { skipMerged?: boolean } = {},
): Promise<void> {
  const keys = [...opened.keys()]
  const optionLinks = await linkedIds(trx, 'field_option')
  const currencies = await projectCurrencies(trx, { lock: true, archivedUsable: true })
  const table = sql.table(entity)
  // У организации слияния в CRM нет.
  const unmerged =
    skipMerged && entity !== 'organization' ? sql`and t.merged_into_id is null` : sql``
  for (const type of UNMAPPED_TYPES[entity]) {
    let last: string | null = ''
    while (last !== null) {
      // `updated_at` — когда записаны значения версии: правки человека до неё их не отменяют.
      const { rows } = await sql<{
        id: string
        entity_id: string
        waiting: Record<string, unknown>
        record_id: string
        custom: Record<string, unknown>
        merged: boolean
        edited: string[]
      }>`
        select u.id, u.entity_id, u.data -> ${CUSTOM_FIELDS_KEY}::text as waiting,
          t.id as record_id, t.custom,
          exists (
            select 1 from external_link o
            where o.project_id = l.project_id and o.entity_type = l.entity_type
              and o.source = l.source and o.entity_id = l.entity_id and o.created_at < l.created_at
          ) as merged,
          array(
            select c.field::text from change_log c
            where c.project_id = u.project_id and c.entity_type = ${entity} and c.entity_id = t.id
              and c.source is null and c.field like 'custom.%' and c.occurred_at > u.updated_at
          ) as edited
        from ${unmappedRecords(entity)}
        where u.project_id = ${currentProject} and u.entity_type = ${type} and u.entity_id > ${last}
          and u.data -> ${CUSTOM_FIELDS_KEY}::text ?| ${keys}::text[] ${unmerged}
        order by u.entity_id limit ${FILL_BATCH}
      `.execute(trx)
      const done: { id: string; rest: object; record: string; custom: object }[] = []
      for (const row of rows) {
        const custom: Record<string, FieldValue> = {}
        const settled = new Set<string>()
        for (const [key, field] of opened) {
          if (!Object.hasOwn(row.waiting, key)) continue
          const { code } = field
          const filled = Object.hasOwn(row.custom, code) || row.edited.includes(`custom.${code}`)
          if (!row.merged && !filled) {
            const raw = row.waiting[key]
            const { type: kind, options } = field
            const value = await convert(trx, key, kind, raw, optionLinks, options, currencies)
            if (value === null) continue
            custom[code] = value
          }
          settled.add(key)
        }
        if (settled.size === 0) continue
        const rest = Object.entries(row.waiting).filter(([key]) => !settled.has(key))
        done.push({ id: row.id, rest: Object.fromEntries(rest), record: row.record_id, custom })
      }
      if (done.length > 0) {
        const values = JSON.stringify(done)
        await sql`
          update ${table} t set custom = v.custom || t.custom
          from jsonb_to_recordset(${values}::jsonb) as v(record uuid, custom jsonb)
          where t.id = v.record and v.custom <> '{}'::jsonb
        `.execute(trx)
        await sql`
          update pipedrive_unmapped u set data = case when v.rest = '{}'::jsonb
            then u.data - ${CUSTOM_FIELDS_KEY}::text
            else jsonb_set(u.data, array[${CUSTOM_FIELDS_KEY}::text], v.rest) end
          from jsonb_to_recordset(${values}::jsonb) as v(id uuid, rest jsonb)
          where u.id = v.id
        `.execute(trx)
      }
      last = rows.length < FILL_BATCH ? null : (rows.at(-1)?.entity_id ?? null)
    }
  }
  await closeFilled(trx, sql`and i.pipedrive_id = any(${keys}::text[])`)
}

/**
 * От чего зависит, лягут ли ждущие деньги своих полей проекта (тикет crm-build/41), одной строкой: список
 * валют со временем добавления (видна и удалённая, добавленная снова), последняя отмена слияния (слитую
 * запись дописывание пропускает) и денежные поля, чей тип в Pipedrive сменился. Строка прежняя — смотреть
 * ждущие значения незачем. `fields` — описания полей Pipedrive.
 */
export async function waitingMoneyState(
  db: Kysely<Database>,
  projectId: string,
  fields: ReadonlyMap<FieldEntity, ReadonlyMap<string, PdField>>,
): Promise<string> {
  const { rows } = await withSyncProject(db, projectId, (trx) =>
    sql<{
      currencies: string | null
      undone: string | null
      money: { entity: FieldEntity; key: string }[] | null
    }>`
      select
        (select string_agg(code || ' ' || extract(epoch from created_at), ', ' order by code)
          from project_currency where project_id = ${currentProject}) as currencies,
        (select extract(epoch from max(undone_at))::text
          from merge_record where project_id = ${currentProject}) as undone,
        (select json_agg(json_build_object('entity', d.entity, 'key', l.external_id)
            order by d.entity, l.external_id)
          from field_definition d join external_link l on l.project_id = d.project_id
            and l.source = 'pipedrive' and l.entity_type = 'field' and l.entity_id = d.id::text
          where d.project_id = ${currentProject} and d.type = 'money') as money
    `.execute(trx),
  )
  const { currencies = null, undone = null, money = null } = rows[0] ?? {}
  const retyped = (money ?? []).filter(({ entity, key }) => {
    const pd = fields.get(entity)?.get(key)
    return pd && crmFieldType(pd.type) !== 'money'
  })
  return JSON.stringify([currencies, undone, retyped.map(({ entity, key }) => `${entity} ${key}`)])
}

/**
 * Дописывает в записи проекта деньги своих полей, которые ждали валюту: её добавили в список (тикет
 * crm-build/41). Поля — только с открытой проблемой UNMAPPED_FIELD; нет таких — один запрос, и
 * `pipedrive_unmapped` не просматривается. `fields` — описания полей Pipedrive: сменился тип — значение
 * нового вида ждёт дальше (pairedField). Запись, слитая в CRM, пропускается: её значение видно в
 * оставшейся (from-pipedrive/unaccepted.ts), а в скрытой оно пропало бы.
 */
export async function fillAddedCurrencies(
  db: Kysely<Database>,
  projectId: string,
  entity: FieldEntity,
  fields: ReadonlyMap<string, PdField>,
): Promise<void> {
  await withSyncProject(db, projectId, async (trx) => {
    const { rows } = await sql<{ key: string; code: string }>`
      select l.external_id as key, d.code from pipedrive_issue i
      join external_link l on l.project_id = i.project_id and l.source = 'pipedrive'
        and l.entity_type = 'field' and l.external_id = i.pipedrive_id
      join field_definition d on d.project_id = l.project_id and d.id::text = l.entity_id
      where i.project_id = ${currentProject} and i.entity = ${ISSUE_ENTITY[entity]}
        and i.code = ${UNMAPPED_FIELD} and i.resolved_at is null
        and d.entity = ${entity} and d.type = 'money'
    `.execute(trx)
    const opened: OpenedFields = new Map()
    for (const { key, code } of rows) {
      const pd = fields.get(key)
      if (pd && crmFieldType(pd.type) !== 'money') continue
      opened.set(key, { code, type: 'money', options: [] })
    }
    if (opened.size > 0) await fillWaiting(trx, entity, opened, { skipMerged: true })
  })
}

/** Код из названия, как у конструктора полей: первый свободный из base, base_2, base_3… */
function freeCode(entity: FieldEntity, name: string, taken: ReadonlySet<string>): string {
  const base = fieldCodeFromName(name)
  for (let n = 1; ; n += 1) {
    const code = n === 1 ? base : fieldCodeWithSuffix(base, n)
    if (!taken.has(code) && fieldCodeProblem(entity, code) === null) return code
  }
}

/**
 * Воронки CRM, в которых видно поле сделки, по его описанию и коду; пустой список — во всех.
 * Воронки Pipedrive, которых в проекте нет, пропускаются; не осталось ни одной — поле видно во
 * всех, а не скрыто: значения в проекте у него есть.
 *
 * В проекте есть пустые копии прежних привязок (routes.ts, `emptyCopies`) — поле могло прийти
 * сюда только с ними. Есть ли у него значения, решает база: у чистой загрузки поля без значений в
 * проекте нет, поэтому такое видно только в пустых копиях. Значениям записей этого прохода верить
 * нельзя: у опроса там одни изменённые сделки, и видимость менялась бы туда и обратно.
 */
async function fieldPipelines(
  trx: Transaction<Database>,
  projectId: string,
): Promise<(pd: PdField, code: string) => string[]> {
  const links = await linkedIds(trx, 'pipeline')
  const empty = await emptyCopies(trx, projectId)
  const valued = new Set<string>()
  if (empty.size > 0) {
    const { rows } = await sql<{ code: string }>`
      select distinct k.code from deal d cross join lateral jsonb_object_keys(d.custom) as k(code)
      where d.project_id = ${projectId} and d.deleted_at is null
    `.execute(trx)
    for (const { code } of rows) valued.add(code)
  }
  return (pd, code) => {
    const own =
      pd.pipelines === 'all' ? [] : pd.pipelines.flatMap((id) => links.get(String(id)) ?? [])
    if (empty.size === 0 || valued.has(code)) return own.filter((id) => !empty.has(id))
    const left = own.filter((id) => empty.has(id))
    return left.length > 0 ? left : [...empty]
  }
}

/**
 * Видимость полей сделки ещё раз — когда записаны сделки: проход полей идёт раньше них и значений
 * ещё не видит. Нужна только проекту с пустыми копиями воронок. Отказ одного поля — его проблема, как в
 * syncProjectFields.
 */
export async function syncFieldPipelines(
  db: Kysely<Database>,
  projectId: string,
  fields: Iterable<PdField>,
): Promise<void> {
  const failed: FailedField[] = []
  await withSyncProject(db, projectId, async (trx) => {
    if ((await emptyCopies(trx, projectId)).size === 0) return
    const seenIn = await fieldPipelines(trx, projectId)
    const links = await linkedIds(trx, 'field')
    const rows = await trx
      .selectFrom('field_definition')
      .select(['id', 'code'])
      .where('entity', '=', 'deal')
      .execute()
    const codes = new Map(rows.map((row) => [row.id, row.code]))
    for (const pd of fields) {
      const id = links.get(pd.key)
      const code = id && codes.get(id)
      if (!id || !code) continue
      await writeApart(trx, pd.key, failed, () =>
        writePipelines(trx, projectId, id, seenIn(pd, code)),
      )
    }
  })
  for (const field of failed) await raiseIssue(db, failedIssue(projectId, 'deal', field))
}

/** Видимость поля сделки: пустой список — во всех воронках. Меняет, только если отличается. */
async function writePipelines(
  trx: Transaction<Database>,
  projectId: string,
  fieldId: string,
  pipelines: readonly string[],
): Promise<void> {
  const current = await trx
    .selectFrom('field_pipeline')
    .select('pipeline_id')
    .where('field_id', '=', fieldId)
    .execute()
  const want = new Set(pipelines)
  if (current.length === want.size && current.every((r) => want.has(r.pipeline_id))) return
  await trx.deleteFrom('field_pipeline').where('field_id', '=', fieldId).execute()
  await trx
    .updateTable('field_definition')
    .set({ pipeline_visibility: want.size === 0 ? 'all' : 'selected' })
    .where('id', '=', fieldId)
    .execute()
  if (want.size === 0) return
  await trx
    .insertInto('field_pipeline')
    .values(
      [...want].map((pipelineId) => ({
        project_id: projectId,
        field_id: fieldId,
        pipeline_id: pipelineId,
      })),
    )
    .execute()
}

/**
 * Варианты поля в порядке Pipedrive: новые заводятся и связываются, связанные переименовываются
 * и встают на место. Вариант, удалённый в Pipedrive, в CRM остаётся (значения его хранят).
 * Возвращает, добавлен ли вариант.
 */
async function syncOptions(
  trx: Transaction<Database>,
  projectId: string,
  fieldId: string,
  pd: PdField,
  optionLinks: ReadonlyMap<string, string>,
): Promise<boolean> {
  const rows = await trx
    .selectFrom('field_option')
    .select(['id', 'name_uk', 'position'])
    .where('field_id', '=', fieldId)
    .execute()
  const byId = new Map(rows.map((r) => [r.id, r]))
  let added = false
  for (const [index, option] of pd.options.entries()) {
    const name = fieldName(option.label, String(option.id))
    const position = index + 1
    const linked = optionLinks.get(optionKey(pd.key, option.id))
    const row = linked === undefined ? undefined : byId.get(linked)
    if (row) {
      if (row.name_uk !== name || row.position !== position) {
        await trx
          .updateTable('field_option')
          .set({ name_uk: name, position, updated_at: sql`now()` })
          .where('id', '=', row.id)
          .execute()
      }
      continue
    }
    const created = await trx
      .insertInto('field_option')
      .values({ project_id: projectId, field_id: fieldId, name_uk: name, position })
      .returning('id')
      .executeTakeFirstOrThrow()
    await link(trx, 'field_option', created.id, optionKey(pd.key, option.id))
    added = true
  }
  return added
}

/** Значения записи Pipedrive для `custom` и поля, чьи значения ушли в `pipedrive_unmapped`. */
export interface MappedCustom {
  /** Код поля CRM → значение, как лежит в `custom`. */
  custom: Record<string, FieldValue>
  /**
   * Ключи полей Pipedrive для проблемы UNMAPPED_FIELD, у года вне границ — `<ключ>:<день>`. Из
   * полей брони и пакетов — только неверная «Дата брони».
   */
  unmappedFields: string[]
}

/** Целое из числа или десятичной строки (id Pipedrive); иначе null. */
export function pdInt(value: unknown): number | null {
  if (isObject(value)) return pdInt(value.id ?? value.value)
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof n === 'number' && Number.isSafeInteger(n) ? n : null
}

/** Строка значения: строка, число или `value` составного значения v2. */
function pdText(value: unknown): unknown {
  if (isObject(value)) return pdText(value.value)
  return typeof value === 'number' ? String(value) : value
}

function pdDate(value: unknown): unknown {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : value
}

/** День значения даты Pipedrive без времени, как записан: год — от 4 до 6 цифр; не дата — null. */
export function pdDay(value: unknown): string | null {
  const text = pdText(value)
  if (typeof text !== 'string') return null
  return /^\d{4,6}-\d{2}-\d{2}/.exec(text.trim())?.[0] ?? null
}

/** id вариантов из значения поля: число, десятичная строка, список, «1,2», `{ id }`/`{ value }`. */
export function optionIds(value: unknown): number[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap(optionIds))]
  if (isObject(value)) return optionIds(value.id ?? value.value)
  if (typeof value === 'string') {
    return value.includes(',') ? optionIds(value.split(',')) : optionIds(value.trim() || null)
  }
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? [value] : []
  return []
}

/** id проблемы неверной даты поля `key`: у года вне границ — вместе с днём Pipedrive. */
function dateIssueId(key: string, raw: unknown): string {
  const days = (isObject(raw) ? [raw.value, raw.until] : [raw]).map(pdDay)
  const day = days.find((d) => calendarDayProblem(d) === 'year')
  return day ? `${key}:${day}` : key
}

/** Значение Pipedrive в вид CRM до проверки правилами типа (без вариантов и пользователей). */
function candidate(type: FieldType, raw: unknown): unknown {
  switch (type) {
    case 'number': {
      const value = pdText(raw)
      return typeof value === 'string' && value.trim() !== '' ? Number(value) : value
    }
    case 'money': {
      if (!isObject(raw)) return raw
      const amount = Number(raw.value)
      return { amount: Math.round(amount * 100) / 100, currency: raw.currency }
    }
    case 'date':
      return pdDate(pdText(raw))
    case 'date_range':
      return isObject(raw) ? { from: pdDate(raw.value), to: pdDate(raw.until) } : raw
    case 'time': {
      const value = pdText(raw)
      const m = typeof value === 'string' ? /^(\d{2}:\d{2})(:\d{2})?$/.exec(value) : null
      return m ? m[1] : value
    }
    default:
      return pdText(raw)
  }
}

/**
 * Поле CRM, в которое ложится значение поля Pipedrive `key` (ссылка `field` текущего проекта):
 * `purchase` — поле брони и пакетов (значения — строками товаров, тикет 27); null — пары нет
 * (нет ссылки или тип в Pipedrive сменился — FIELD_TYPE_CHANGED: значение нового вида в CRM не
 * пишется).
 */
function pairedField(
  entity: FieldEntity,
  key: string,
  fields: ReadonlyMap<string, PdField>,
  fieldLinks: ReadonlyMap<string, string>,
  crmFields: ReadonlyMap<string, { code: string; type: string }>,
): { code: string; type: FieldType } | 'purchase' | null {
  const pd = fields.get(key)
  if (pd && isPurchaseField(entity, pd.name)) return 'purchase'
  const linkedId = fieldLinks.get(key)
  const crm = linkedId === undefined ? undefined : crmFields.get(linkedId)
  if (!crm || (pd && crmFieldType(pd.type) !== crm.type)) return null
  return { code: crm.code, type: crm.type as FieldType }
}

/** Значение одного поля в виде CRM: код поля и значение (null — пусто, undefined — не ложится). */
export interface CustomValue {
  code: string
  value: FieldValue | null | undefined
}

/**
 * Одно значение поля Pipedrive в вид CRM без записи `pipedrive_unmapped` — для истории сделок
 * (тикет 19: «было → стало» changelog). Ссылки полей и вариантов текущего проекта (транзакция
 * `trx`) читаются один раз на функцию. null — у поля нет пары в CRM (как у mapCustomValues, и
 * поля брони и пакетов); `value: null` — пустое значение; `value: undefined` — значение не
 * ложится в поле CRM (вариант без ссылки, не по правилам типа).
 */
export function customValueMapper(
  trx: Transaction<Database>,
  entity: FieldEntity,
  fields: ReadonlyMap<string, PdField>,
): (key: string, raw: unknown) => Promise<CustomValue | null> {
  const load = async () => ({
    fieldLinks: await linkedIds(trx, 'field'),
    crmFields: new Map(
      (
        await trx
          .selectFrom('field_definition')
          .select(['id', 'code', 'type'])
          .where('entity', '=', entity)
          .execute()
      ).map((r) => [r.id, r]),
    ),
    optionLinks: await linkedIds(trx, 'field_option'),
    currencies: await projectCurrencies(trx, { archivedUsable: true }),
  })
  let links: ReturnType<typeof load> | null = null
  return async (key, raw) => {
    links ??= load()
    const { fieldLinks, crmFields, optionLinks, currencies } = await links
    const crm = pairedField(entity, key, fields, fieldLinks, crmFields)
    if (crm === null || crm === 'purchase') return null
    if (isEmpty(raw)) return { code: crm.code, value: null }
    const options = fields.get(key)?.options ?? []
    const value = await convert(trx, key, crm.type, raw, optionLinks, options, currencies)
    return { code: crm.code, value: value ?? undefined }
  }
}

/**
 * Значения записи Pipedrive v2 (`pdRecord.custom_fields`) в `custom` CRM по ссылкам полей и
 * вариантов текущего проекта (транзакция `withSyncProject`). Чему нет места — в
 * `pipedrive_unmapped` записи (`entity_type` — сущность CRM, `entity_id` — id Pipedrive),
 * ключ `custom_fields` строки заменяется целиком. `fields` — описания полей сущности (ключ →
 * поле): по ним узнаются поля брони и пакетов. Проблемы UNMAPPED_FIELD поднимает вызывающий
 * после своей транзакции (`raiseUnmappedFields`). Пользуются тикеты 09 и 11. `unmappedAs` —
 * запись `pipedrive_unmapped`, когда она не `entity` с числовым id записи (лид — тип ссылки
 * `lead` и id-uuid, тикет 17). `currencies` — валюты, которые годятся деньгам, если вызывающий их уже
 * прочитал (deals.ts, leads.ts); нет — список проекта.
 */
export async function mapCustomValues(
  trx: Transaction<Database>,
  entity: FieldEntity,
  pdRecord: unknown,
  fields: ReadonlyMap<string, PdField>,
  {
    unmappedAs,
    currencies: known,
  }: {
    unmappedAs?: CustomCopy['unmappedAs']
    currencies?: ProjectCurrencies
  } = {},
): Promise<MappedCustom> {
  const pdId = isObject(pdRecord) ? pdInt(pdRecord.id) : null
  if (pdId === null && !unmappedAs) throw new Error('запись Pipedrive без id')
  const values = Object.entries(customFieldsOf(pdRecord)).filter(([, v]) => !isEmpty(v))

  // shortcut: ссылки полей и вариантов читаются на каждую запись (три запроса), when первичная
  // загрузка (тикет 15) упрётся во время — читать их один раз на проход.
  const fieldLinks = values.length === 0 ? new Map<string, string>() : await linkedIds(trx, 'field')
  const ids = values.flatMap(([key]) => fieldLinks.get(key) ?? [])
  const crmFields = new Map(
    (ids.length === 0
      ? []
      : await trx
          .selectFrom('field_definition')
          .select(['id', 'code', 'type'])
          .where('entity', '=', entity)
          .where('id', 'in', ids)
          .execute()
    ).map((r) => [r.id, r]),
  )
  const optionLinks =
    values.length === 0 ? new Map<string, string>() : await linkedIds(trx, 'field_option')
  const hasMoney = [...crmFields.values()].some((field) => field.type === 'money')
  const currencies =
    known ??
    (hasMoney ? await projectCurrencies(trx, { lock: true, archivedUsable: true }) : new Map())

  const custom: Record<string, FieldValue> = {}
  const unmapped: Record<string, unknown> = {}
  const unmappedFields: string[] = []
  for (const [key, raw] of values) {
    const crm = pairedField(entity, key, fields, fieldLinks, crmFields)
    if (crm === 'purchase') {
      unmapped[key] = raw
      const isBookingDate = fields.get(key)?.name.trim() === BOOKING_DATE_FIELD
      if (isBookingDate && calendarDayProblem(pdDay(raw)) !== null) {
        unmappedFields.push(dateIssueId(key, raw))
      }
      continue
    }
    const options = fields.get(key)?.options ?? []
    const value = crm
      ? await convert(trx, key, crm.type, raw, optionLinks, options, currencies)
      : null
    if (crm && value !== null) {
      custom[crm.code] = value
    } else {
      unmapped[key] = raw
      const isDate = crm?.type === 'date' || crm?.type === 'date_range'
      unmappedFields.push(isDate ? dateIssueId(key, raw) : key)
    }
  }

  await writeUnmappedSection(
    trx,
    unmappedAs?.entityType ?? entity,
    unmappedAs?.id ?? String(pdId),
    CUSTOM_FIELDS_KEY,
    unmapped,
  )
  return { custom, unmappedFields }
}

/** Копия записи Pipedrive в CRM, чьи пользовательские поля пишутся: `unmappedAs` — mapCustomValues. */
export interface CustomCopy {
  projectId: string
  id: string
  entity: FieldEntity
  unmappedAs?: { entityType: PipedriveEntityType; id: string } | undefined
}

/**
 * Та же версия записи `raw`, а значение, которое раньше не легло в своё поле, теперь ложится:
 * вернулся тип поля, появился пользователь (новое поле и вариант дописывает fillWaiting) — из
 * `pipedrive_unmapped` в `custom` копии (spec.md, «Новое поле или вариант в Pipedrive»). Значений,
 * которым есть поле, нет — один запрос и ничего больше.
 */
export async function fillCustomValues(
  trx: Transaction<Database>,
  copy: CustomCopy,
  raw: unknown,
  fields: ReadonlyMap<string, PdField>,
  issues: PendingIssues,
): Promise<void> {
  const { entity, unmappedAs } = copy
  const pdId = unmappedAs?.id ?? (isObject(raw) ? String(raw.id) : '')
  const { rows } = await sql<{ ready: boolean }>`
    select exists (
      select 1 from pipedrive_unmapped u
      cross join lateral jsonb_object_keys(u.data -> ${CUSTOM_FIELDS_KEY}::text) as k(key)
      join external_link l on l.project_id = u.project_id and l.source = 'pipedrive'
        and l.entity_type = 'field' and l.external_id = k.key
      where u.project_id = ${currentProject}
        and u.entity_type = ${unmappedAs?.entityType ?? entity} and u.entity_id = ${pdId}
    ) as ready
  `.execute(trx)
  if (!rows[0]?.ready) return
  const mapped = await mapCustomValues(trx, entity, raw, fields, { unmappedAs })
  issues.raise.push(...unmappedFieldIssues(copy.projectId, entity, mapped.unmappedFields))
  await sql`
    update ${sql.table(entity)} set custom = custom || ${JSON.stringify(mapped.custom)}::jsonb
    where id = ${copy.id} and not custom @> ${JSON.stringify(mapped.custom)}::jsonb
  `.execute(trx)
}

/**
 * Закрывает в проекте UNMAPPED_FIELD полей, которые уже заведены и чьих значений в
 * `pipedrive_unmapped` не осталось (fillCustomValues). Просматривает все строки
 * `pipedrive_unmapped` проекта — раз за загрузку.
 */
export async function closeFilledFields(db: Kysely<Database>, projectId: string): Promise<void> {
  await withSyncProject(db, projectId, (trx) => closeFilled(trx))
}

/** closeFilledFields в транзакции проекта; `only` — условие на проблему `i`: какие поля смотреть. */
async function closeFilled(trx: Transaction<Database>, only: RawBuilder<unknown> = sql``) {
  await sql`
    update pipedrive_issue i set resolved_at = now()
    where i.project_id = ${currentProject} and i.code = ${UNMAPPED_FIELD}
      and i.resolved_at is null ${only}
      and exists (
        select 1 from external_link l
        where l.project_id = i.project_id and l.source = 'pipedrive'
          and l.entity_type = 'field' and l.external_id = i.pipedrive_id
      )
      and not exists (
        select 1 from pipedrive_unmapped u
        where u.project_id = i.project_id
          and u.data -> ${CUSTOM_FIELDS_KEY}::text ? i.pipedrive_id
      )
  `.execute(trx)
}

/** Значение поля CRM типа `type` из значения Pipedrive; не ложится — null. */
async function convert(
  trx: Transaction<Database>,
  key: string,
  type: FieldType,
  raw: unknown,
  optionLinks: ReadonlyMap<string, string>,
  order: PdField['options'],
  currencies: ProjectCurrencies,
): Promise<FieldValue | null> {
  if (type === 'single_option') {
    const id = pdInt(raw)
    return id === null ? null : (optionLinks.get(optionKey(key, id)) ?? null)
  }
  if (type === 'multi_option') {
    const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [raw]
    const pdIds: number[] = []
    for (const item of list) {
      const id = pdInt(typeof item === 'string' ? item.trim() : item)
      if (id === null || !optionLinks.has(optionKey(key, id))) return null
      if (!pdIds.includes(id)) pdIds.push(id)
    }
    // Порядок — порядок вариантов поля (у CRM он тот же, что в Pipedrive), как у
    // normalizeFieldValue: тот же набор всегда даёт то же значение.
    const rank = (id: number) => {
      const i = order.findIndex((o) => o.id === id)
      return i === -1 ? order.length : i
    }
    pdIds.sort((a, b) => rank(a) - rank(b))
    const ids = pdIds.map((id) => optionLinks.get(optionKey(key, id)) ?? '')
    return ids.length === 0 ? null : ids
  }
  if (type === 'user') {
    const id = pdInt(raw)
    return id === null ? null : findLinked(trx, 'user', id)
  }
  const result = normalizeFieldValue({ type }, candidate(type, raw), { currencies })
  return result.ok ? result.value : null
}

/** Разделы `pipedrive_unmapped.data`: только эти ключи, имя раздела не приходит извне. */
export type UnmappedSection =
  | typeof CUSTOM_FIELDS_KEY
  | typeof STANDARD_FIELDS_KEY
  | typeof DEAL_PRODUCTS_KEY
  | typeof CARRIED_KEY
  /** Метки и мессенджеры персоны (ContactPipedriveInfo): их показывает карточка контакта. */
  | typeof CONTACT_INFO_KEY

/**
 * Раздел `key` в `pipedrive_unmapped.data` записи Pipedrive `pdId` типа `entity` (тип ссылки,
 * `external_link.entity_type`) в проекте транзакции: заменяет его целиком, другие разделы не
 * трогает; пусто — убирает раздел. Пишется в транзакции записи копии, рядом с её ссылкой:
 * очистка корзины стирает строки без живой ссылки (тикет 28). Неверная стандартная дата
 * (STANDARD_DATES) здесь же поднимает проблему UNMAPPED_FIELD.
 */
export async function writeUnmappedSection(
  trx: Transaction<Database>,
  entity: PipedriveEntityType,
  pdId: string,
  key: UnmappedSection,
  unmapped: Record<string, unknown>,
): Promise<void> {
  if (Object.keys(unmapped).length === 0) {
    await trx
      .updateTable('pipedrive_unmapped')
      .set({ data: sql`data - ${key}::text` })
      .where('entity_type', '=', entity)
      .where('entity_id', '=', pdId)
      .where(sql<boolean>`data ? ${key}::text`)
      .execute()
    return
  }
  await trx
    .insertInto('pipedrive_unmapped')
    .values({
      project_id: currentProject,
      entity_type: entity,
      entity_id: pdId,
      data: JSON.stringify({ [key]: unmapped }),
    })
    .onConflict((oc) =>
      oc
        .columns(['project_id', 'entity_type', 'entity_id'])
        .doUpdateSet({
          data: sql`pipedrive_unmapped.data || excluded.data`,
          // Время строки — запись значений полей (fillWaiting): другой раздел его не сдвигает, иначе
          // правка человека покажется старше их.
          updated_at: sql`case when ${key === CUSTOM_FIELDS_KEY}::boolean then now()
            else pipedrive_unmapped.updated_at end`,
        })
        // Прежний другой раздел (товары сделки пишутся каждую ночь) строку не переписывает.
        .where(
          sql<boolean>`${key === CUSTOM_FIELDS_KEY}::boolean
            or pipedrive_unmapped.data || excluded.data <> pipedrive_unmapped.data`,
        ),
    )
    .execute()
  if (key === STANDARD_FIELDS_KEY) await raiseStandardDate(trx, entity, unmapped)
}

/**
 * writeUnmappedSection, если раздел стал другим: повтор той же версии записи раздел не переписывает.
 */
export async function replaceUnmappedSection(
  trx: Transaction<Database>,
  entity: PipedriveEntityType,
  pdId: string,
  key: UnmappedSection,
  unmapped: Record<string, unknown>,
): Promise<void> {
  const row = await trx
    .selectFrom('pipedrive_unmapped')
    .select(
      sql<boolean>`coalesce(data -> ${key}::text, '{}'::jsonb) = ${JSON.stringify(unmapped)}::jsonb`.as(
        'same',
      ),
    )
    .where('entity_type', '=', entity)
    .where('entity_id', '=', pdId)
    .executeTakeFirst()
  if (row?.same ?? Object.keys(unmapped).length === 0) return
  await writeUnmappedSection(trx, entity, pdId, key, unmapped)
}

/**
 * Стандартные даты записей Pipedrive: ключ поля и сущность его проблемы. `personal` — сама дата в
 * проблему не идёт, только ключ: проблемы — без данных людей.
 */
const STANDARD_DATES: Partial<
  Record<PipedriveEntityType, { key: string; entity: string; personal?: true }>
> = {
  deal: { key: 'expected_close_date', entity: ISSUE_ENTITY.deal },
  lead: { key: 'expected_close_date', entity: ISSUE_ENTITY.deal },
  task: { key: 'due_date', entity: 'activity_field' },
  contact: { key: 'birthday', entity: ISSUE_ENTITY.contact, personal: true },
}

/**
 * Проблема UNMAPPED_FIELD даты, которая не легла в запись. В транзакции записи, а не после неё
 * (raiseIssue): вместе с исходным значением в `pipedrive_unmapped`.
 */
async function raiseStandardDate(
  trx: Transaction<Database>,
  entity: PipedriveEntityType,
  unmapped: Record<string, unknown>,
): Promise<void> {
  const date = STANDARD_DATES[entity]
  if (!date || !(date.key in unmapped)) return
  await trx
    .insertInto('pipedrive_issue')
    .values({
      project_id: currentProject,
      entity: date.entity,
      pipedrive_id: date.personal ? date.key : dateIssueId(date.key, unmapped[date.key]),
      code: UNMAPPED_FIELD,
      blocking: false,
    })
    .onConflict((oc) =>
      oc
        .columns(['entity', 'pipedrive_id', 'code', 'project_id'])
        .where('resolved_at', 'is', null)
        .doUpdateSet({ last_seen_at: sql`now()` }),
    )
    .execute()
}

/**
 * Проблемы UNMAPPED_FIELD (не блокирующие) по ключам полей `keys` (результат mapCustomValues),
 * каждый ключ — один раз. Запись копии кладёт их в `PendingIssues.raise` (issues.ts).
 */
export function unmappedFieldIssues(
  projectId: string,
  entity: FieldEntity,
  keys: readonly string[],
): PipedriveIssue[] {
  return [...new Set(keys)].map((key) => ({
    entity: ISSUE_ENTITY[entity],
    pipedriveId: key,
    projectId,
    code: UNMAPPED_FIELD,
    blocking: false,
  }))
}

/** Проблемы UNMAPPED_FIELD по ключам полей (unmappedFieldIssues) — своими транзакциями. */
export async function raiseUnmappedFields(
  db: Kysely<Database>,
  projectId: string,
  entity: FieldEntity,
  keys: readonly string[],
): Promise<void> {
  for (const issue of unmappedFieldIssues(projectId, entity, keys)) await raiseIssue(db, issue)
}
