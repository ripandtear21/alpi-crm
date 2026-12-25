import type { Database } from '@alpi/db'
import {
  DEAL_LABEL_COLORS,
  type DealLabelColor,
  MAX_DEAL_LABEL_NAME_LENGTH,
  MAX_DEAL_LABELS_PER_PROJECT,
  MAX_LABELS_PER_DEAL,
} from '@alpi/shared'
import { type Kysely, sql, type Transaction } from 'kysely'
import { withSyncProject } from './context.ts'
import type { DealWrite } from './deals.ts'
import {
  type FailedField,
  FIELD_REJECTED,
  fieldFailure,
  fieldIssue,
  LABEL_FIELD_KEY,
  UNMAPPED_FIELD,
} from './fields.ts'
import {
  DEAL_LABEL_LIMIT,
  newIssues,
  PENDING_LABEL,
  type PendingIssues,
  withIssues,
} from './issues.ts'
import { firstAdmin, LEAD_LABEL_NAME } from './leads.ts'
import {
  currentProject,
  link,
  linkedIds,
  PIPEDRIVE_SOURCE,
  type PipedriveIssueKey,
  raiseIssue,
  resolveIssue,
} from './links.ts'
import { pdTimes, pipedriveIdSchema } from './pd-schema.ts'

// Метки сделок из Pipedrive (тикет crm-pipedrive-sync/24; spec.md, «Метки, закреплённые заметки,
// личные настройки вида»; решение владельца 2026-12-04 — «всё как в Pipedrive, настройки 1:1»).
// Модель меток — crm-pipedrive-look/41 и 42 (0050_deal_labels: deal_label, deal_label_link).
//
// - Справочник — варианты системного поля сделки «Мітка» (`/api/v2/dealFields`, ключ `label`;
//   ключ проверяет пробный прогон, тикет 05, поэтому принимается и `label_ids`). Он берётся из
//   того же ответа, что описания пользовательских полей (реестр entities.ts, сущность `field`):
//   при загрузке, сверке и раз в час при опросе (тикет 16). В каждом проекте маршрута — метка на
//   вариант: то же название, ближайший из 8 цветов CRM, порядок Pipedrive (1, 2, 3…); ссылка
//   `deal_label` — id варианта. Пишутся только изменившиеся строки; обмен названиями между
//   вариантами (А↔Б) проходит через временное название. Вариант удалён в Pipedrive — метка CRM
//   удаляется (связи со сделками уходят каскадом). Метка CRM с тем же названием без ссылки
//   получает ссылку, а не дубль. Название метки лида LEAD_LABEL_NAME (leads.ts, тикет 17: свой
//   цвет и место последней) синхронизация не берёт никогда: такую метку не заводит, не связывает
//   и в неё не переименовывает — есть метка лида в проекте или ещё нет (справочник пишется
//   раньше лидов). Не больше 1000 меток в проекте (предел API меток): варианты сверх предела,
//   варианты с названием метки лида и варианты, чьё название занято другой меткой, — проблема
//   UNMAPPED_FIELD поля `label` (не блокирующая), закрывается, когда всё легло.
// - Метки на сделке — `label_ids` сделки v2; пишутся сразу после записи сделки (реестр
//   entities.ts, сущность `deal`), поэтому их подхватывают и загрузка, и опрос, и перечитывание,
//   и сверка. Состав приводится к Pipedrive: недостающие ставятся, лишние снимаются. Больше 100 —
//   первые 100 по порядку справочника и проблема DEAL_LABEL_LIMIT (не блокирующая). Метки нет в
//   справочнике проекта (вариант появился позже часового чтения описаний, лёг вне предела) —
//   проблема PENDING_LABEL (не блокирующая): ночная сверка перепишет сделку с открытой
//   проблемой уже со свежим справочником. Версия — как у сделки: метки пишет версия не старше
//   `deal.updated_at`.
// - Автор связи (у связи он обязателен) — ответственный сделки, без него — первый
//   администратор проекта (как метка лида). Событий CRM (`webhook_event`) и строк `change_log`
//   нет: запись мимо HTTP и сервиса сделок, как у самой сделки (deals.ts).

/** Ключ системного поля меток в `/api/v2/dealFields`. */
export const LABEL_FIELD_CODES: readonly string[] = ['label', 'label_ids']

const LABEL_ISSUE_CODES = [DEAL_LABEL_LIMIT, PENDING_LABEL] as const

/** Вариант метки Pipedrive. */
export interface PdLabelOption {
  id: number
  label: string
  color: string | null
}

/** Поле меток в архиве (список `deal_labels`): только ключ и варианты. */
export interface PdLabelField {
  field_code: string
  options: PdLabelOption[]
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Варианты поля меток; вариант не той формы пропускается (как варианты полей, fields.ts). */
function readOptions(value: unknown): PdLabelOption[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((o: unknown) =>
    isObject(o) && pipedriveIdSchema.safeParse(o.id).success && typeof o.label === 'string'
      ? [
          {
            id: o.id as number,
            label: o.label,
            color: typeof o.color === 'string' ? o.color : null,
          },
        ]
      : [],
  )
}

/** Поле меток из описания поля `/api/v2/dealFields` (или из архива); не оно — null. */
export function readLabelField(raw: unknown): PdLabelField | null {
  if (!isObject(raw)) return null
  const code = raw.field_code
  if (typeof code !== 'string' || !LABEL_FIELD_CODES.includes(code)) return null
  return { field_code: code, options: readOptions(raw.options) }
}

/**
 * Поле меток среди системных полей ответа `/api/v2/dealFields` (их собирает fetchPdFields, тот же
 * запрос, что у пользовательских полей): список из одного поля или пустой — поля нет (тогда
 * справочник меток не трогается, syncLabelDictionary).
 */
export function labelFieldList(system: Iterable<unknown>): PdLabelField[] {
  for (const raw of system) {
    const field = readLabelField(raw)
    if (field) return [field]
  }
  return []
}

/** Названия меток персон по полю меток из архива (список `person_labels`): id → название. */
export function personLabels(list: readonly unknown[]): ReadonlyMap<number, string> {
  return new Map(
    list.flatMap((raw) => readLabelField(raw)?.options ?? []).map((o) => [o.id, o.label]),
  )
}

// ─── Цвет и название ─────────────────────────────────────────────────────────────────────────

/** Опорные цвета CRM (RGB) для выбора ближайшего к цвету Pipedrive, заданному кодом. */
const COLOR_RGB: Readonly<Record<DealLabelColor, readonly [number, number, number]>> = {
  green: [8, 167, 66],
  blue: [49, 122, 226],
  red: [249, 72, 57],
  yellow: [255, 204, 0],
  orange: [255, 138, 0],
  purple: [155, 81, 224],
  pink: [232, 67, 147],
  gray: [143, 151, 158],
}

/** Имена цветов Pipedrive, которых нет среди 8 цветов CRM, → ближайший цвет CRM. */
const COLOR_ALIASES: ReadonlyMap<string, DealLabelColor> = new Map([
  ['grey', 'gray'],
  ['dark-gray', 'gray'],
  ['dark-grey', 'gray'],
  ['light-gray', 'gray'],
  ['light-grey', 'gray'],
  ['silver', 'gray'],
  ['black', 'gray'],
  ['white', 'gray'],
  ['brown', 'orange'],
  ['amber', 'orange'],
  ['gold', 'yellow'],
  ['lime', 'green'],
  ['olive', 'green'],
  ['dark-green', 'green'],
  ['light-green', 'green'],
  ['teal', 'blue'],
  ['turquoise', 'blue'],
  ['cyan', 'blue'],
  ['aqua', 'blue'],
  ['navy', 'blue'],
  ['sky', 'blue'],
  ['light-blue', 'blue'],
  ['dark-blue', 'blue'],
  ['violet', 'purple'],
  ['lilac', 'purple'],
  ['magenta', 'pink'],
  ['fuchsia', 'pink'],
  ['rose', 'pink'],
  ['crimson', 'red'],
  ['dark-red', 'red'],
])

/** Цвет по коду `#rgb` / `#rrggbb` (решётка необязательна); не код — null. */
function rgbOf(value: string): [number, number, number] | null {
  const hex = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/.exec(value)?.[1]
  if (!hex) return null
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex
  return [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16)) as [number, number, number]
}

/**
 * Ближайший из 8 цветов CRM (DEAL_LABEL_COLORS) к цвету варианта Pipedrive: то же имя, имя-синоним
 * (COLOR_ALIASES) или ближайший по RGB к коду цвета; ничего из этого — серый.
 */
export function nearestLabelColor(color: string | null | undefined): DealLabelColor {
  const key = (color ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
  const named = DEAL_LABEL_COLORS.find((c) => c === key) ?? COLOR_ALIASES.get(key)
  if (named) return named
  const rgb = rgbOf(key)
  if (!rgb) return 'gray'
  let best: DealLabelColor = 'gray'
  let bestDistance = Number.POSITIVE_INFINITY
  for (const candidate of DEAL_LABEL_COLORS) {
    const ref = COLOR_RGB[candidate]
    const distance = ref.reduce((sum, v, i) => sum + (v - (rgb[i] ?? 0)) ** 2, 0)
    if (distance < bestDistance) {
      best = candidate
      bestDistance = distance
    }
  }
  return best
}

/** Название метки по правилам CRM (1–50 знаков без пробелов по краям); пустое — `Pipedrive <id>`. */
export function labelName(option: Pick<PdLabelOption, 'id' | 'label'>): string {
  const trimmed = option.label.trim()
  return (trimmed === '' ? `Pipedrive ${option.id}` : trimmed)
    .slice(0, MAX_DEAL_LABEL_NAME_LENGTH)
    .trimEnd()
}

// ─── Справочник ──────────────────────────────────────────────────────────────────────────────

export interface LabelDictionaryReport {
  created: number
  updated: number
  deleted: number
  /** Вариантов, которым не нашлось метки (предел 100, название занято). */
  unmapped: number
}

const emptyReport = (): LabelDictionaryReport => ({
  created: 0,
  updated: 0,
  deleted: 0,
  unmapped: 0,
})

interface LabelRow {
  id: string
  name: string
  color: string
  position: number
}

/** Снимает ссылку варианта `optionId` в проекте транзакции. */
async function unlinkOption(trx: Transaction<Database>, optionId: string): Promise<void> {
  await trx
    .deleteFrom('external_link')
    .where('entity_type', '=', 'deal_label')
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('external_id', '=', optionId)
    .execute()
}

/** Метка лида LEAD_LABEL_NAME (leads.ts)? Названия меток уникальны без учёта регистра. */
const isLeadLabel = (name: string) => name.toLowerCase() === LEAD_LABEL_NAME.toLowerCase()

/** Временное название метки на время обмена названиями: уникально (uuid), не длиннее 50. */
const swapName = (labelId: string) => `~${labelId}`

/**
 * Обмен названиями между вариантами Pipedrive (А↔Б, цикл А→Б→В→А): каждое переименование по
 * ссылке мешает другому, и без этого шага все остались бы с прежними названиями и UNMAPPED_FIELD.
 * Переименования, которым мешают только такие же переименования (название держит метка, которая
 * сама переименовывается), освобождают свои названия через временное; дальше основной проход
 * ставит окончательные. Переименование, упирающееся в метку, которая своё название не отдаёт
 * (чужая метка, метка лида, переименование, которое само не пройдёт), и переименование в
 * название метки лида временного названия не получают — их заберёт проблема UNMAPPED_FIELD
 * основного прохода.
 *
 * Возвращает названия (без учёта регистра), закреплённые за оставшимися переименованиями: метка →
 * своё новое название. Основной проход отдаёт такое название только ей — иначе вариант, стоящий в
 * списке раньше, занял бы его, и метка осталась бы с временным названием навсегда.
 */
async function freeSwappedNames(
  trx: Transaction<Database>,
  field: PdLabelField,
  links: ReadonlyMap<string, string>,
  byId: ReadonlyMap<string, LabelRow>,
  nameOwner: Map<string, string>,
): Promise<ReadonlyMap<string, string>> {
  // Метка → новое название (без учёта регистра другое); на одно название — первый вариант.
  const moves = new Map<string, string>()
  const claimed = new Set<string>()
  for (const option of field.options) {
    const labelId = links.get(String(option.id))
    const row = labelId === undefined ? undefined : byId.get(labelId)
    if (!row) continue
    const key = labelName(option).toLowerCase()
    if (key === row.name.toLowerCase() || claimed.has(key) || isLeadLabel(key)) continue
    claimed.add(key)
    moves.set(row.id, key)
  }
  // Оставить только переименования, чьё название свободно или его держит другое такое же.
  for (let changed = true; changed; ) {
    changed = false
    for (const [id, key] of moves) {
      const holder = nameOwner.get(key)
      if (holder !== undefined && holder !== id && !moves.has(holder)) {
        moves.delete(id)
        changed = true
      }
    }
  }
  const wanted = new Set(moves.values())
  for (const id of moves.keys()) {
    const row = byId.get(id)
    if (!row || !wanted.has(row.name.toLowerCase())) continue
    const temp = swapName(id)
    await trx.updateTable('deal_label').set({ name: temp }).where('id', '=', id).execute()
    nameOwner.delete(row.name.toLowerCase())
    nameOwner.set(temp.toLowerCase(), id)
    row.name = temp
  }
  return new Map([...moves].map(([id, key]) => [key, id]))
}

/** Справочник меток проекта транзакции по вариантам `field`. */
async function syncProjectLabels(
  trx: Transaction<Database>,
  projectId: string,
  field: PdLabelField,
): Promise<LabelDictionaryReport> {
  const report = emptyReport()
  // Та же блокировка, что у создания метки в API (deal-labels.ts): предел меток проекта считается без гонки.
  await sql`select pg_advisory_xact_lock(hashtextextended(${`deal_label:${projectId}`}, 0))`.execute(
    trx,
  )
  const links = await linkedIds(trx, 'deal_label')
  const firstWrite = links.size === 0
  const rows = await trx
    .selectFrom('deal_label')
    .select(['id', 'name', 'color', 'position'])
    .execute()
  const byId = new Map<string, LabelRow>(rows.map((r) => [r.id, r]))
  const options = new Set(field.options.map((o) => String(o.id)))

  // Вариант удалён в Pipedrive — метка удаляется (связи со сделками — каскадом); ссылка на метку,
  // которой уже нет, снимается.
  for (const [optionId, labelId] of links) {
    if (options.has(optionId) && byId.has(labelId)) continue
    if (byId.has(labelId)) {
      await trx.deleteFrom('deal_label').where('id', '=', labelId).execute()
      byId.delete(labelId)
      report.deleted += 1
    }
    await unlinkOption(trx, optionId)
    links.delete(optionId)
  }

  const nameOwner = new Map([...byId.values()].map((r) => [r.name.toLowerCase(), r.id]))
  const linkedLabels = new Set(links.values())
  const update = async (row: LabelRow, values: Omit<LabelRow, 'id'>) => {
    if (
      row.name === values.name &&
      row.color === values.color &&
      row.position === values.position
    ) {
      return
    }
    await trx
      .updateTable('deal_label')
      .set({ ...values, updated_at: sql`now()` })
      .where('id', '=', row.id)
      .execute()
    if (nameOwner.get(row.name.toLowerCase()) === row.id) nameOwner.delete(row.name.toLowerCase())
    nameOwner.set(values.name.toLowerCase(), row.id)
    Object.assign(row, values)
    report.updated += 1
  }

  const reserved = await freeSwappedNames(trx, field, links, byId, nameOwner)

  for (const [index, option] of field.options.entries()) {
    const name = labelName(option)
    const key = name.toLowerCase()
    const color = nearestLabelColor(option.color)
    const position = index + 1
    const holder = nameOwner.get(key)
    // Название закреплено за переименованием другой метки (обмен названиями) — не для этого варианта.
    const taken = reserved.has(key) && reserved.get(key) !== links.get(String(option.id))
    const labelId = links.get(String(option.id))
    const own = labelId === undefined ? undefined : byId.get(labelId)
    if (own) {
      // Название занято другой меткой, закреплено за переименованием другой или это название
      // метки лида — прежнее название остаётся, проблема поля.
      const free = !isLeadLabel(name) && !taken && (holder === undefined || holder === own.id)
      if (!free) report.unmapped += 1
      await update(own, { name: free ? name : own.name, color, position })
      continue
    }
    // Метки с названием метки лида синхронизация не заводит и не связывает: её заводит запись лида
    // (leads.ts, тикет 17) — своим цветом и последней.
    if (isLeadLabel(name) || taken) {
      report.unmapped += 1
      continue
    }
    if (holder !== undefined) {
      const row = byId.get(holder)
      // Два варианта Pipedrive с одним названием (без учёта регистра) — второму метки нет.
      if (!row || linkedLabels.has(holder)) {
        report.unmapped += 1
        continue
      }
      // Метка CRM с тем же названием без ссылки — получает ссылку, а не дубль.
      await link(trx, 'deal_label', holder, option.id)
      linkedLabels.add(holder)
      await update(row, { name, color, position })
      continue
    }
    if (byId.size >= MAX_DEAL_LABELS_PER_PROJECT) {
      report.unmapped += 1
      continue
    }
    const row = await trx
      .insertInto('deal_label')
      .values({ project_id: currentProject, name, color, position, created_by: null })
      .returning(['id', 'name', 'color', 'position'])
      .executeTakeFirstOrThrow()
    await link(trx, 'deal_label', row.id, option.id)
    byId.set(row.id, row)
    nameOwner.set(name.toLowerCase(), row.id)
    linkedLabels.add(row.id)
    report.created += 1
  }

  // Лид без контакта загрузка по частям (`--entities deal,lead`) пишет и до справочника меток: метка
  // лида уже есть, и с первой записью справочника она становится последней, как при загрузке целиком.
  const leadLabel = [...byId.values()].find((row) => isLeadLabel(row.name))
  if (firstWrite && leadLabel) {
    const { name, color } = leadLabel
    const others = [...byId.values()].filter((row) => row !== leadLabel).map((row) => row.position)
    const last = Math.max(0, ...others)
    if (leadLabel.position <= last) await update(leadLabel, { name, color, position: last + 1 })
  }
  return report
}

/**
 * Справочник меток в проектах `projectIds` (проекты маршрутов загрузки, опроса или сверки) по
 * списку `deal_labels` (fetchDealLabelField). Список пуст — поля меток нет в ответе Pipedrive:
 * справочник не трогается. Каждый проект — своя транзакция `withSyncProject`, затем проблема
 * UNMAPPED_FIELD поля `label`: открывается, если вариант не лёг, иначе закрывается. База не приняла
 * справочник (fieldFailure) — он остаётся прежним с проблемой FIELD_REJECTED и отказом в `failed`, проход
 * идёт дальше.
 */
export async function syncLabelDictionary(
  db: Kysely<Database>,
  projectIds: Iterable<string>,
  list: readonly unknown[],
): Promise<LabelDictionaryReport & { failed: FailedField[] }> {
  const total = { ...emptyReport(), failed: [] as FailedField[] }
  const field = list.map(readLabelField).find((f) => f !== null)
  if (!field) return total
  for (const projectId of projectIds) {
    let report: LabelDictionaryReport
    const rejected = fieldIssue(projectId, 'deal', LABEL_FIELD_KEY, FIELD_REJECTED)
    try {
      report = await withSyncProject(db, projectId, (trx) =>
        syncProjectLabels(trx, projectId, field),
      )
    } catch (error) {
      const failure = fieldFailure(error)
      if (failure === null) throw error
      await raiseIssue(db, rejected)
      total.failed.push({ key: LABEL_FIELD_KEY, ...failure })
      continue
    }
    await resolveIssue(db, rejected)
    const unmapped = fieldIssue(projectId, 'deal', LABEL_FIELD_KEY, UNMAPPED_FIELD)
    if (report.unmapped > 0) await raiseIssue(db, unmapped)
    else await resolveIssue(db, unmapped)
    total.created += report.created
    total.updated += report.updated
    total.deleted += report.deleted
    total.unmapped += report.unmapped
  }
  return total
}

// ─── Метки на сделке ─────────────────────────────────────────────────────────────────────────

/** Метки сделки Pipedrive v2: id, версия и `label_ids` (каждый id — один раз). */
interface PdDealLabels {
  pipedriveId: number
  updatedAt: Date
  labelIds: number[]
}

/** id меток из `label_ids` сделки, каждый — один раз; не список — меток нет. */
export function pdLabelIds(value: unknown): number[] {
  const ids: unknown[] = Array.isArray(value) ? value : []
  return [...new Set(ids.filter((v): v is number => pipedriveIdSchema.safeParse(v).success))]
}

function readDealLabels(raw: unknown): PdDealLabels | null {
  if (!isObject(raw)) return null
  const id = pipedriveIdSchema.safeParse(raw.id)
  if (!id.success) return null
  const time = (value: unknown) => (typeof value === 'string' ? value : null)
  const { updatedAt } = pdTimes('deal', id.data, time(raw.add_time), time(raw.update_time))
  return { pipedriveId: id.data, updatedAt, labelIds: pdLabelIds(raw.label_ids) }
}

/** Исходы, после которых в проекте живая копия этой версии или новее. */
const WRITTEN: ReadonlySet<DealWrite['outcome']> = new Set(['created', 'updated', 'unchanged'])

const labelKey = (projectId: string, pipedriveId: number, code: string): PipedriveIssueKey => ({
  entity: 'deal',
  pipedriveId,
  projectId,
  code,
})

/**
 * Метки сделки `dealId` проекта транзакции — к составу Pipedrive. Возвращает, менялись ли связи.
 * Сделки нет или она в корзине — проблемы меток закрываются; копия новее версии — не трогается.
 */
async function setDealLabels(
  trx: Transaction<Database>,
  projectId: string,
  dealId: string,
  pd: PdDealLabels,
  issues: PendingIssues,
): Promise<boolean> {
  const key = (code: string) => labelKey(projectId, pd.pipedriveId, code)
  const deal = await trx
    .selectFrom('deal')
    .select(['id', 'updated_at', 'deleted_at', 'owner_id'])
    .where('id', '=', dealId)
    .forUpdate()
    .executeTakeFirst()
  if (!deal || deal.deleted_at !== null) {
    for (const code of LABEL_ISSUE_CODES) issues.resolve.push(key(code))
    return false
  }
  // Более новая версия сделки уже в CRM: её метки и её проблемы.
  if (new Date(deal.updated_at).getTime() > pd.updatedAt.getTime()) return false

  const links = await linkedIds(trx, 'deal_label')
  const wanted = new Set<string>()
  let pending = false
  for (const id of pd.labelIds) {
    const labelId = links.get(String(id))
    if (labelId === undefined) pending = true
    else wanted.add(labelId)
  }
  const ordered =
    wanted.size === 0
      ? []
      : await trx
          .selectFrom('deal_label')
          .select('id')
          .where('id', 'in', [...wanted])
          .orderBy('position')
          .orderBy('id')
          .execute()
  if (ordered.length < wanted.size) pending = true
  const keep = new Set(ordered.slice(0, MAX_LABELS_PER_DEAL).map((r) => r.id))

  const current = await trx
    .selectFrom('deal_label_link')
    .select('label_id')
    .where('deal_id', '=', deal.id)
    .execute()
  const present = new Set(current.map((r) => r.label_id))
  const remove = [...present].filter((id) => !keep.has(id))
  const add = [...keep].filter((id) => !present.has(id))
  if (remove.length > 0) {
    await trx
      .deleteFrom('deal_label_link')
      .where('deal_id', '=', deal.id)
      .where('label_id', 'in', remove)
      .execute()
  }
  let added = false
  if (add.length > 0) {
    const author = deal.owner_id ?? (await firstAdmin(trx))
    if (author === null) {
      pending = true
    } else {
      await trx
        .insertInto('deal_label_link')
        .values(
          add.map((labelId) => ({
            project_id: currentProject,
            deal_id: deal.id,
            label_id: labelId,
            created_by: author,
          })),
        )
        .onConflict((oc) => oc.columns(['deal_id', 'label_id']).doNothing())
        .execute()
      added = true
    }
  }

  const flag = (code: string, on: boolean) => {
    if (on) issues.raise.push({ ...key(code), blocking: false })
    else issues.resolve.push(key(code))
  }
  flag(DEAL_LABEL_LIMIT, ordered.length > MAX_LABELS_PER_DEAL)
  flag(PENDING_LABEL, pending)
  return added || remove.length > 0
}

/**
 * Метки сделки Pipedrive `raw` после её записи (`writes` — итог upsertDeal, deals.ts): в проекте,
 * где копия записана или не изменилась, — состав меток как в Pipedrive. Где копия ушла (корзина,
 * перенос, объединение), проблемы меток закрывает сама сделка: их коды — среди её кодов
 * (DEAL_ISSUE_CODES, deals.ts), и так же на путях без записи сделки (trashLinked, mergeLinked).
 * Своя транзакция на проект, проблемы — в ней. Возвращает исход `labels`, если связи менялись.
 */
export async function writeDealLabels(
  db: Kysely<Database>,
  raw: unknown,
  writes: readonly DealWrite[],
): Promise<string[]> {
  const pd = readDealLabels(raw)
  if (!pd) return []
  const outcomes: string[] = []
  for (const write of writes) {
    const { projectId, id } = write
    if (projectId === null || id === null || !WRITTEN.has(write.outcome)) continue
    const issues = newIssues(pd.updatedAt)
    const changed = await withSyncProject(db, projectId, (trx) =>
      withIssues(trx, issues, () => setDealLabels(trx, projectId, id, pd, issues)),
    )
    if (changed) outcomes.push('labels')
  }
  return outcomes
}
