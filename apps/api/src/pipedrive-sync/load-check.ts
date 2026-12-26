import { withProject } from '@alpi/db'
import type { FieldEntity } from '@alpi/shared'
import { sql } from 'kysely'
import { trashedBySomeone } from '../trash/mark.ts'
import { ARCHIVE_LISTS, type ArchiveList } from './archive.ts'
import {
  otherPersons,
  participantKey,
  participantsOf,
  participantsSettled,
} from './deal-participants.ts'
import { checkLineSum, lineLeftovers, lineRemovedInCrm, toDealProduct } from './deal-products.ts'
import { crmAmount, isOpenDeal, NO_ROUTE, UNKNOWN_CURRENCY } from './deals.ts'
import {
  type EntityResult,
  entityDef,
  idField,
  isEarlier,
  LOAD_ENTITIES,
  type LoadContext,
  type LoadEntity,
  leadsInBoth,
  ownerOf,
  recordId,
  repeats,
} from './entities.ts'
import { tableGroup } from './field-groups.ts'
import { filledFieldKeys, isPurchaseField, LABEL_FIELD_KEY, UNMAPPED_FIELD } from './fields.ts'
import { DEAL_REJECTED, PARTICIPANT_ENTITY, PENDING_LINK, REJECTED_ISSUES } from './issues.ts'
import { leadCustomFields } from './leads.ts'
import { PIPEDRIVE_SOURCE, type PipedriveEntityType } from './links.ts'
import { NOTE_TEXT_INVALID } from './notes.ts'
import { isNewer, pdTime } from './pd-schema.ts'
import { leftStubDeals } from './stub-contacts.ts'
import { type PriorityVariant, taskPriorities } from './task-priority.ts'
import { NO_OWNER } from './tasks.ts'
import { trashedBySync } from './trash-links.ts'

// Последняя сверка первичной загрузки (тикет crm-pipedrive-sync/31): у каждой записи архива есть
// след — живая запись в CRM, открытая блокирующая проблема, причина в самой записи (удалена,
// архивный лид…) или ошибка записи. Счётчикам загрузки сверка не верит: читает архив и базу
// заново. Запись без следа значит, что загрузка её потеряла.
//
// - «Записано» — живая копия: у контакта и организации — хотя бы в одном проекте загрузки (копий
//   несколько, полноту каждого проекта сверка не проверяет); у сделки — одна, в проекте маршрута её
//   воронки, у лида — в проекте по умолчанию, у задачи и заметки — в проекте их сделки
//   (WRONG_PROJECT, SEVERAL_COPIES — потери). Ссылка на копию в корзине — не
//   запись: её убрал пользователь CRM (USER_DELETED — его решение, не потеря) или синхронизация,
//   хотя в Pipedrive запись жива (SYNC_TRASHED — потеря).
// - Что значит причина, решает закрытый список REASONS: потеря (код выхода 1), случай для
//   человека (3) или справка. Незаписанная открытая сделка, её задача и заметка — всегда потеря.
//   Причина, которой в списке нет, — тоже: новая проблема не должна пройти молча.
// - Записанная с открытой PENDING_LINK (связанной записи нет) — записана и отдельно посчитана в
//   `waiting`; не записанная из-за связи — `skipped` с этим кодом. Отложенного без следа нет.
// - Повтор id в списке — та же запись: судят последнюю, прежние — в `repeated`. Лид из обоих
//   списков — тоже одна запись (leadsInBoth).
// - Поле Pipedrive записывается, только когда у него есть значения (entities.ts, filledByProject).
// - Тем же проходом считаются записанные задачи по вариантам важности (тикет 38) и записанные поля,
//   которым не нашлась группа в таблице (тикет 34), и записанные строки товаров — чего в них CRM не
//   хранит и сошлась ли их сумма с Pipedrive (тикет 36).
// - Участники (тикет 36): строка списка — сделка. Записана, когда участники её копии такие, какими их
//   записала бы загрузка; спрашивать участников у сделки с одним контактом незачем (NO_PARTICIPANTS).
// - Сделка или лид с суммой, которой CRM не хранит (crmAmount), — записаны, но с суммой 0:
//   AMOUNT_OUTSIDE называет каждую вместе с исходной суммой.
// - Итог — числа и id Pipedrive, без остальных данных записей.

/** Номеров записей в итоге на список и причину. */
const MAX_IDS = 20

/** Потеря (код выхода 1), случай для человека (3), справка с номерами (на код не влияет). */
export type CaseLevel = 'loss' | 'review' | 'note'

interface Reason {
  /** У открытой сделки, её задачи и заметки; null — только число. */
  open: CaseLevel | null
  /** У остальных записей. */
  other: CaseLevel | null
  /** Исправит ли её новая загрузка сама, без изменений в Pipedrive и в CRM. */
  retry: string
  /** Что сделать. */
  fix: string
}

export const USER_DELETED = 'удалена в CRM пользователем'
export const PARENT_DELETED = 'её запись удалил пользователь CRM'
export const SYNC_TRASHED = 'в корзине CRM, а в Pipedrive жива'
export const PIPELINE_SKIPPED = 'воронку решено не переносить'
/** Контакт, который прежняя загрузка завела сделке без контакта, ещё жив (stub-contacts.ts). */
export const STUB_LEFT = 'контакт-заглушка прежней загрузки остался'
export const NO_PRODUCT_LINES = 'товаров сделки нет в архиве'
export const NO_PARTICIPANTS = 'других участников нет'
/** Меньше 0 или больше MAX_AMOUNT: сделка или лид записаны с суммой 0 (тикет 49). */
export const AMOUNT_OUTSIDE = 'сумма вне пределов CRM, записан 0'
const DEAL_GONE = 'сделки уже нет в Pipedrive'
const DEAL_DELETED = 'сделка удалена в Pipedrive'
const SKIPPED_LIVE = 'воронку решено не переносить, а сделка уже в CRM'
const OWNER_UNLISTED = 'ответственного нет в списке пользователей'
const PIPELINE_MISSING = 'воронка не записана'
/** Поле задачи, метки персон: из справочника берутся только названия вариантов. */
const DICTIONARY_ONLY = 'только справочник'
export const WRONG_PROJECT = 'в CRM не в своём проекте'
export const SEVERAL_COPIES = 'в CRM живые копии в нескольких проектах'

const YES = 'да'
const NO = 'нет'

const reason = (
  open: Reason['open'],
  other: Reason['other'],
  retry: string,
  fix: string,
): Reason => ({ open, other, retry, fix })
/** Так и должно быть: только число. */
const plain = reason(null, null, NO, '')
const rejected = (fix: string) => reason('loss', 'loss', NO, fix)

/** Все причины, по которым запись архива не записана (или записана не как в Pipedrive). */
export const REASONS: Record<string, Reason> = {
  [PENDING_LINK]: reason(
    'loss',
    'review',
    'только вместе со связанной записью',
    'связанной записи нет в CRM: у неё своя причина в этом списке, или её нет в Pipedrive; открыта проблема INCOMPLETE_LIST — запись ждёт полного списка, повторите загрузку',
  ),
  [UNKNOWN_CURRENCY]: reason(
    'loss',
    'review',
    NO,
    'добавьте валюту в настройках CRM (Налаштування → Валюти) и повторите загрузку; потом сделку запишет и ночная сверка',
  ),
  [NO_ROUTE]: reason(
    'loss',
    'review',
    NO,
    'задайте маршрут воронки (route set) или решите её не переносить (route skip)',
  ),
  UNKNOWN_USER: reason(
    'loss',
    'review',
    NO,
    'у ответственного в Pipedrive нет email — добавьте; email там сменили — поставьте человеку в CRM такой же, а если за ним теперь другой человек — заведите ему в Pipedrive отдельного пользователя',
  ),
  [OWNER_UNLISTED]: reason(
    'loss',
    'review',
    YES,
    'он появился в Pipedrive после выгрузки списка: новая загрузка выгрузит список заново; не помогло — смените ответственного в Pipedrive',
  ),
  [SKIPPED_LIVE]: reason(
    'loss',
    'review',
    NO,
    'верните воронке маршрут (route unskip, route set) или удалите сделку в CRM, когда зеркало снимут',
  ),
  [NO_OWNER]: reason('loss', 'review', NO, 'назначьте ответственного в Pipedrive'),
  [NOTE_TEXT_INVALID]: reason('loss', 'review', NO, 'исправьте текст заметки в Pipedrive'),
  [REJECTED_ISSUES.DL001]: rejected('этап удалён: перенесите сделку на живой этап'),
  [REJECTED_ISSUES.DL002]: rejected('верните причину проигрыша из архива CRM'),
  [REJECTED_ISSUES.DP001]: rejected('верните товар из архива CRM'),
  [DEAL_REJECTED]: rejected(
    'CRM не приняла данные сделки: код ошибки — в итоге той загрузки или в журнале `api`',
  ),
  PIPELINE_CODE_TAKEN: rejected('код воронки в проекте занят: задайте другой (route set)'),
  [PIPELINE_MISSING]: rejected('сначала должна записаться её воронка'),
  [NO_PRODUCT_LINES]: reason(
    'loss',
    'loss',
    YES,
    'Pipedrive насчитал у сделки товары, а строк не отдал: новая загрузка выгрузит их заново',
  ),
  [WRONG_PROJECT]: reason(
    'loss',
    'loss',
    YES,
    'место сделки — проект маршрута её воронки, задачи и заметки — проект их сделки: новая загрузка перенесёт; не помогло — сообщите разработчику',
  ),
  [SEVERAL_COPIES]: reason(
    'loss',
    'loss',
    YES,
    'должна быть одна: новая загрузка уберёт лишнюю; не помогло — сообщите разработчику',
  ),
  [SYNC_TRASHED]: reason(
    'loss',
    'loss',
    NO,
    'контакт, организацию, сделку и лид вернёт ночная сверка; задачу и заметку верните из корзины CRM',
  ),
  [AMOUNT_OUTSIDE]: reason(
    'review',
    'review',
    NO,
    'CRM хранит сумму от 0 до 999 999 999 999,99: исправьте её в Pipedrive и повторите загрузку, или впишите верную в CRM, когда зеркало снимут',
  ),
  [USER_DELETED]: reason('note', 'note', NO, 'загрузка её не возвращает'),
  [PARENT_DELETED]: reason('note', 'note', NO, 'сначала верните запись из корзины CRM'),
  [STUB_LEFT]: reason(
    'note',
    'note',
    NO,
    'его правили в CRM, или у сделки его уже нет: оставьте или удалите в CRM',
  ),
  [PIPELINE_SKIPPED]: plain,
  [UNMAPPED_FIELD]: plain,
  'нет маршрута': plain,
  'удалено в Pipedrive': plain,
  [DEAL_DELETED]: plain,
  'архивный лид': plain,
  'ни к чему не привязана': plain,
  'нет значений': plain,
  [DICTIONARY_ONLY]: plain,
  'пишется товарами сделки': plain,
  'у сделок нет товаров': plain,
  [NO_PARTICIPANTS]: plain,
  [DEAL_GONE]: plain,
}

const UNKNOWN_REASON = rejected(
  'причины нет в списке сверки (load-check.ts): сообщите разработчику',
)
export const reasonOf = (name: string): Reason =>
  Object.hasOwn(REASONS, name) ? (REASONS[name] as Reason) : UNKNOWN_REASON

/** Записи одного списка с одной причиной. */
export interface CheckCase {
  level: CaseLevel
  reason: string
  count: number
  /** Первые MAX_IDS номеров; `reason` NO_PRODUCT_LINES — номера сделок. */
  ids: string[]
  /** Только у AMOUNT_OUTSIDE: все записи с суммой Pipedrive, без предела числа. */
  amounts?: PdAmount[]
}

/** Сумма записи `id` в Pipedrive. */
export interface PdAmount {
  id: string
  amount: number
  currency: string | null
}

export interface ListCheck {
  list: ArchiveList
  /** Строк в архиве = written + failed + repeated + missing + сумма skipped. */
  records: number
  /** Живых в CRM. */
  written: number
  /** Из `written`: открыта PENDING_LINK — связанной записи в CRM ещё нет. */
  waiting: number
  /** Не записано с причиной: код проблемы или слова → число. */
  skipped: Record<string, number>
  failed: number
  repeated: number
  missing: number
  missingIds: string[]
  /** Причины, о которых надо сказать с номерами (REASONS). */
  cases: CheckCase[]
}

/** Открытые сделки воронки без маршрута: `skipped` — её решено не переносить. */
export interface PipelineCheck {
  id: number
  open: number
  skipped: boolean
}

/** Записанные строки товаров против Pipedrive (deal-products.ts). */
export interface LineCheck {
  /** Чего строка CRM не хранит (lineLeftovers) → строк. */
  leftovers: Record<string, number>
  /** Строк, у которых Pipedrive назвал сумму, и из них с другой суммой в CRM. */
  compared: number
  differing: number
  /** Разница этих строк по модулю, в копейках: валюта → сумма. */
  cents: Record<string, number>
  /** Из `differing`: сошлись бы по другому правилу скидки суммой; без налога. */
  otherDiscount: number
  untaxed: number
  /** Первые MAX_IDS сделок таких строк. */
  deals: string[]
}

export interface LoadCheck {
  lists: ListCheck[]
  /** null — товары сделок не записаны. */
  lines: LineCheck | null
  /** Сделок, за участниками которых ходили в Pipedrive. */
  asked: number
  /** Воронки из списка «не переносить» — все; остальные без маршрута — с открытыми сделками. */
  pipelines: PipelineCheck[]
  /** Записанных задач по вариантам важности Pipedrive; null — задачи не записаны. */
  priorities: PriorityCheck[] | null
  /** Записанные поля без пары в таблице групп (field-groups.ts): ключи Pipedrive. */
  ungrouped: { entity: FieldEntity; keys: string[] }[]
}

/** Вариант важности из справочника или из задач и сколько с ним записанных задач. */
export type PriorityCheck = PriorityVariant & { tasks: number }

type Verdict = 'written' | 'failed' | 'missing' | { skipped: string }
type Raw = Record<string, unknown>

/** Списки записей: тип ссылки, сущность проблем, сущность загрузки. */
const RECORDS = {
  organizations: { link: 'organization', issue: 'organization', entity: 'organization' },
  persons: { link: 'contact', issue: 'person', entity: 'contact' },
  deals: { link: 'deal', issue: 'deal', entity: 'deal' },
  leads: { link: 'lead', issue: 'lead', entity: 'lead' },
  archived_leads: { link: 'lead', issue: 'lead', entity: 'lead' },
  activities: { link: 'task', issue: 'activity', entity: 'task' },
  notes: { link: 'note', issue: 'note', entity: 'note' },
} as const satisfies Partial<
  Record<ArchiveList, { link: PipedriveEntityType; issue: string; entity: LoadEntity }>
>

/** Таблица записей со ссылкой этого типа. */
const TABLES = {
  organization: 'organization',
  contact: 'contact',
  deal: 'deal',
  lead: 'deal',
  task: 'task',
  note: 'note',
  // Своей корзины у строки товара и участника нет: они там же, где их сделка.
  deal_product: 'deal',
  deal_participant: 'deal',
} as const
type CopyLink = keyof typeof TABLES
type RecordLink = Exclude<CopyLink, 'deal_product' | 'deal_participant'>

const FIELD_ISSUES = {
  deal_fields: ['deal', 'deal_field'],
  person_fields: ['contact', 'person_field'],
  organization_fields: ['organization', 'organization_field'],
} as const

const has = <K extends string>(record: Record<K, unknown>, key: string): key is K =>
  Object.hasOwn(record, key)

/** Причина в самой записи: такую загрузка и не пишет. */
function ownReason(list: ArchiveList, raw: Raw): string | null {
  if (raw.is_deleted === true || raw.status === 'deleted' || raw.active_flag === false) {
    return 'удалено в Pipedrive'
  }
  if (list === 'archived_leads' || raw.is_archived === true) {
    return list === 'leads' || list === 'archived_leads' ? 'архивный лид' : null
  }
  const attached = ['deal_id', 'lead_id', 'person_id', 'org_id'].some((key) => raw[key])
  return list === 'notes' && !attached ? 'ни к чему не привязана' : null
}

/** Строк ответа базы за раз: 600 тысяч задач одним ответом — сотни мегабайт. */
const PAGE_ROWS = 10_000

/** Ключ записи в наборе: номера — числами, иначе набор задач в несколько раз больше. */
const idKey = (id: string): string | number => (/^[1-9]\d{0,14}$/.test(id) ? Number(id) : id)

/** Номер записи списка: у поля — ключ, у поля v2 — код; нет — «0». */
const listId = (raw: Raw): string => String(raw.id ?? raw.key ?? raw.field_code ?? 0)

/** Страницы `read` по возрастанию `id`; пустая или неполная — последняя. */
async function* byPages<T extends { id: string }>(
  read: (after: string) => Promise<T[]>,
): AsyncGenerator<T> {
  for (let after = ''; ; ) {
    const rows = await read(after)
    yield* rows
    const last = rows.at(-1)
    if (!last || rows.length < PAGE_ROWS) return
    after = last.id
  }
}

/** Записи Pipedrive (idKey) со ссылкой типа `type` в проектах загрузки. */
async function linked(ctx: LoadContext, type: PipedriveEntityType): Promise<Set<string | number>> {
  const found = new Set<string | number>()
  for (const projectId of ctx.projects) {
    const rows = byPages((after) =>
      withProject(ctx.db, projectId, (trx) =>
        trx
          .selectFrom('external_link')
          .select('external_id as id')
          .where('source', '=', PIPEDRIVE_SOURCE)
          .where('entity_type', '=', type)
          .where('external_id', '>', after)
          .orderBy('external_id')
          .limit(PAGE_ROWS)
          .execute(),
      ),
    )
    for await (const row of rows) found.add(idKey(row.id))
  }
  return found
}

/**
 * Что с копиями записи во всех проектах — по лучшей: живая одна — номер её проекта в projectsOf (от
 * нуля), живых несколько, удалил пользователь CRM, в корзине синхронизации. Числом: задач 600 тысяч.
 */
type CopyState = number
const SEVERAL = -1
const BY_USER = -2
const BY_SYNC = -3
const isLive = (state: CopyState | undefined) => state !== undefined && state >= SEVERAL
const projectsOf = (ctx: LoadContext) => [...ctx.projects].sort()

/**
 * Копии записей со ссылкой типа `link`: idKey → состояние; строки нет — нет и копии. Но заметка,
 * которую удалил пользователь, а корзина уже стёрла, помнит об этом в ссылке (removed_version, 0087):
 * версии таких собирает `removed`.
 */
async function copyStates(
  ctx: LoadContext,
  link: CopyLink,
  removed = new Map<string | number, Date>(),
): Promise<Map<string | number, CopyState>> {
  const table = TABLES[link]
  const record =
    link === 'deal_product' || link === 'deal_participant'
      ? sql`left join ${sql.table(link)} p on p.id = l.entity_id::uuid left join deal t on t.id = p.deal_id`
      : sql`left join ${sql.table(table)} t on t.id = l.entity_id::uuid`
  // Ключ API до миграции 0086 автора не оставлял: такое удаление выдаёт журнал (trashedBySync). У задач и
  // заметок автор был и тогда.
  const unsigned =
    table === 'task' || table === 'note'
      ? sql`false`
      : sql`t.deleted_at is not null and not ${trashedBySync(table, 't')}`
  const found = new Map<string | number, CopyState>()
  for (const [at, projectId] of projectsOf(ctx).entries()) {
    const rows = byPages((after) =>
      withProject(ctx.db, projectId, async (trx) => {
        // Страница ссылок — до соединения: иначе каждая перечитывала бы всю таблицу записей.
        const page = await sql<{
          id: string
          live: boolean | null
          deleted_by: string | null
          deleted_by_api_key_id: string | null
          unsigned: boolean | null
          purged: Date | null
        }>`
          select l.external_id as id,
            case when t.id is not null then t.deleted_at is null end as live,
            t.deleted_by, t.deleted_by_api_key_id, ${unsigned} as unsigned,
            case when t.id is null then l.removed_version end as purged
          from (
            select external_id, entity_id, removed_version from external_link
            where project_id = ${projectId} and source = ${PIPEDRIVE_SOURCE}
              and entity_type = ${link} and external_id > ${after}
            order by external_id
            limit ${PAGE_ROWS}
          ) l
          ${record}
          order by l.external_id
        `.execute(trx)
        return page.rows
      }),
    )
    for await (const { id, live, purged, ...trash } of rows) {
      const key = idKey(id)
      const other = removed.get(key)
      if (purged !== null && (other === undefined || purged > other)) removed.set(key, purged)
      if (live === null) continue
      const known = found.get(key)
      if (live) found.set(key, isLive(known) ? SEVERAL : at)
      else {
        const by = trashedBySomeone(trash) || trash.unsigned ? BY_USER : BY_SYNC
        found.set(key, Math.max(known ?? BY_SYNC, by))
      }
    }
  }
  return found
}

/** Копия в проекте `projectId` новее версии `raw` из архива: её с тех пор переписал опрос. */
async function newerThanArchive(
  ctx: LoadContext,
  projectId: string,
  link: RecordLink,
  raw: Raw,
): Promise<boolean> {
  const version = pdTime(typeof raw.update_time === 'string' ? raw.update_time : null)
  const { rows } = await withProject(ctx.db, projectId, (trx) =>
    sql<{ updated_at: Date }>`
      select t.updated_at from external_link l
      join ${sql.table(TABLES[link])} t on t.id = l.entity_id::uuid
      where l.source = ${PIPEDRIVE_SOURCE} and l.entity_type = ${link}
        and l.external_id = ${String(raw.id)}
    `.execute(trx),
  )
  return version !== null && rows[0] !== undefined && isNewer(rows[0].updated_at, version)
}

/** Сумма сделки или лида в Pipedrive, если CRM такую не хранит; иначе null. */
function outsideAmount(list: ArchiveList, raw: Raw): Omit<PdAmount, 'id'> | null {
  if (list !== 'deals' && list !== 'leads') return null
  const { amount, currency } =
    list === 'deals'
      ? { amount: raw.value, currency: raw.currency }
      : ((raw.value ?? {}) as { amount?: unknown; currency?: unknown })
  if (typeof amount !== 'number' || crmAmount(amount).outside === null) return null
  return { amount, currency: typeof currency === 'string' ? currency : null }
}

/** У живой копии записи в CRM всё ещё сумма 0: верную туда никто не вписал. */
async function amountIsZero(ctx: LoadContext, link: 'deal' | 'lead', id: string): Promise<boolean> {
  for (const projectId of ctx.projects) {
    const { rows } = await withProject(ctx.db, projectId, (trx) =>
      sql`
        select 1 from external_link l
        join ${sql.table(TABLES[link])} d on d.id = l.entity_id::uuid
        where l.source = ${PIPEDRIVE_SOURCE} and l.entity_type = ${link} and l.external_id = ${id}
          and d.deleted_at is null and d.amount = 0
      `.execute(trx),
    )
    if (rows.length > 0) return true
  }
  return false
}

interface OpenIssue {
  entity: string
  pipedrive_id: string
  code: string
  blocking: boolean
}

type Codes = ReadonlyMap<string, boolean>

/** Открытые проблемы проектов загрузки и аккаунта: `сущность:id` → код → блокирующая ли. */
async function openIssues(ctx: LoadContext): Promise<Map<string, Codes>> {
  const found = new Map<string, Codes>()
  // Разных наборов кодов — единицы: набор хранится один на все записи с ним.
  const shared = new Map<string, Codes>()
  const put = ({ entity, pipedrive_id, code, blocking }: OpenIssue) => {
    const key = `${entity}:${pipedrive_id}`
    const codes = new Map(found.get(key))
    codes.set(code, blocking || codes.get(code) === true)
    const name = [...codes].join(' ')
    const same = shared.get(name) ?? codes
    shared.set(name, same)
    found.set(key, same)
  }
  for (const projectId of ctx.projects) {
    const own = await withProject(ctx.db, projectId, (trx) =>
      trx
        .selectFrom('pipedrive_issue')
        .select(['entity', 'pipedrive_id', 'code', 'blocking'])
        .where('resolved_at', 'is', null)
        .execute(),
    )
    for (const row of own) put(row)
  }
  const account = await sql<OpenIssue>`
    select entity, pipedrive_id, code, blocking from pipedrive_account_issues()
    where resolved_at is null
  `.execute(ctx.db)
  for (const row of account.rows) put(row)
  return found
}

/**
 * Записи, на которых держится задача или заметка: сделка, а без неё — лид, а без него — любая из
 * персон (у задачи и участники) и организация.
 */
function parentsOf(raw: Raw): [RecordLink, string | number][] {
  const ref = (link: RecordLink, key: string): [RecordLink, string | number][] =>
    raw[key] ? [[link, idKey(String(raw[key]))]] : []
  const own = [ref('deal', 'deal_id'), ref('lead', 'lead_id')].find((r) => r.length > 0)
  if (own) return own
  const participants = Array.isArray(raw.participants) ? raw.participants : []
  const persons = participants.flatMap((p) => idField(p, 'person_id') ?? [])
  return [
    ...ref('contact', 'person_id'),
    ...persons.map((id): [RecordLink, number] => ['contact', id]),
    ...ref('organization', 'org_id'),
  ]
}

/**
 * Сверяет списки архива записанных сущностей (`state.written`) с базой. Списки читаются по
 * записи, в памяти — наборы id; `state.results` — сохранённые ошибки записи.
 */
export async function checkLists(
  ctx: LoadContext,
  state: {
    written: ReadonlySet<LoadEntity>
    results: ReadonlyMap<LoadEntity, EntityResult>
  },
): Promise<LoadCheck> {
  const issues = await openIssues(ctx)
  const routes = await ctx.routes()
  const skippedPipelines = await ctx.skippedPipelines()
  const listedUsers = new Set((await ctx.list('users')).map(recordId))
  /** Блокирующий код проблемы; их несколько — первый по алфавиту. */
  const blockingCode = (key: string) =>
    [...(issues.get(key) ?? [])]
      .filter(([, blocking]) => blocking)
      .map(([code]) => code)
      .sort()[0]
  // Копии задач и заметок нужны только своим спискам: остальные ссылаются на прочие.
  const states = new Map<RecordLink, ReturnType<typeof copyStates>>()
  const copies = (link: RecordLink, removed?: Map<string | number, Date>) => {
    const known = states.get(link) ?? copyStates(ctx, link, removed)
    if (link !== 'task' && link !== 'note') states.set(link, known)
    return known
  }

  // Что решают сделки, персоны и лиды для других списков: собирается, пока они читаются.
  const deletedDeals = new Set<number>()
  const openDeals = new Set<number>()
  const skippedDeals = new Set<number>()
  /** Сделки, у которых по Pipedrive есть товары, а строк в архиве ещё не встретилось. */
  const withoutLines = new Set<number>()
  const pipelines = new Map<number, PipelineCheck>()
  for (const id of skippedPipelines) pipelines.set(id, { id, open: 0, skipped: true })
  const filled = { deal: new Set<string>(), contact: new Set<string>(), organization: new Set() }
  let productsWanted = false
  const dealFields = state.written.has('field') ? await ctx.fields('deal') : null
  const note = (list: ArchiveList, raw: Raw) => {
    const fields = (entity: keyof typeof filled, record: unknown) => {
      if (dealFields) filledFieldKeys([record], filled[entity] as Set<string>)
    }
    if (list === 'persons') fields('contact', raw)
    if (list === 'organizations') fields('organization', raw)
    if (list === 'leads' && dealFields)
      fields('deal', { custom_fields: leadCustomFields(raw, dealFields) })
    if (list !== 'deals') return
    const id = recordId(raw)
    const pipeline = idField(raw, 'pipeline_id') ?? 0
    const deleted = ownReason(list, raw) !== null
    if (deleted && id !== null) deletedDeals.add(id)
    if (id !== null && isOpenDeal(raw) && !openDeals.has(id)) {
      openDeals.add(id)
      if (!routes.has(pipeline)) {
        const row = pipelines.get(pipeline) ?? { id: pipeline, open: 0, skipped: false }
        pipelines.set(pipeline, { ...row, open: row.open + 1 })
      }
    }
    if (id !== null && skippedPipelines.has(pipeline)) skippedDeals.add(id)
    if (!routes.has(pipeline)) return
    fields('deal', raw)
    if (!deleted && raw.products_count !== 0) productsWanted = true
    if (!deleted && id !== null && Number(raw.products_count) > 0) withoutLines.add(id)
  }

  /** Открытая сделка, её задача или заметка. */
  const ofOpenDeal = (list: ArchiveList, raw: Raw): boolean =>
    list === 'deals'
      ? isOpenDeal(raw)
      : (list === 'activities' || list === 'notes') && openDeals.has(idField(raw, 'deal_id') ?? 0)

  /** Как судить запись списка: её номер и след. Ссылки читаются один раз на список. */
  async function judge(
    list: ArchiveList,
  ): Promise<(raw: Raw, id: string) => Verdict | Promise<Verdict>> {
    if (has(RECORDS, list)) {
      const { link, issue, entity } = RECORDS[list]
      const removed = new Map<string | number, Date>()
      const own = await copies(link, removed)
      /** Стёртую заметку удалил пользователь: её версия не старше архива (как deletedByUser). */
      const removedByUser = (raw: Raw, id: string) => {
        const at = removed.get(idKey(id))
        const time = raw.update_time ?? raw.add_time
        const version = pdTime(typeof time === 'string' ? time : null)
        return at !== undefined && !(version !== null && isNewer(version, at))
      }
      const dependent = list === 'activities' || list === 'notes'
      const parents = new Map<RecordLink, Awaited<ReturnType<typeof copyStates>>>()
      if (dependent) {
        for (const type of ['deal', 'lead', 'contact', 'organization'] as const) {
          parents.set(type, await copies(type))
        }
      }
      const parentDeleted = (raw: Raw) => {
        if (!dependent) return false
        const found = parentsOf(raw).map(([type, id]) => parents.get(type)?.get(id))
        return found.includes(BY_USER) && !found.some(isLive)
      }
      const projects = projectsOf(ctx)
      const fallback = list === 'leads' ? await ctx.defaultProject() : ''
      /** Номер проекта, где записи место; null — его ничто не задаёт. */
      const placeOf = (raw: Raw): number | null => {
        if (list === 'leads') return projects.indexOf(fallback)
        if (list === 'deals') {
          return projects.indexOf(routes.get(idField(raw, 'pipeline_id') ?? 0) ?? '')
        }
        const [parent] = dependent ? parentsOf(raw) : []
        if (parent?.[0] !== 'deal' && parent?.[0] !== 'lead') return null
        return parents.get(parent[0])?.get(parent[1]) ?? null
      }
      /** Живая запись: на месте ли она. */
      const placed = async (raw: Raw, copy: CopyState): Promise<Verdict> => {
        if (link === 'contact' || link === 'organization') return 'written'
        if (copy === SEVERAL) return { skipped: SEVERAL_COPIES }
        const place = placeOf(raw)
        if (place === null || place < 0 || place === copy) return 'written'
        const newer = await newerThanArchive(ctx, projects[copy] ?? '', link, raw)
        return newer ? 'written' : { skipped: WRONG_PROJECT }
      }
      const named = (code: string, raw: Raw) => {
        if (code === 'UNKNOWN_USER' && !listedUsers.has(ownerOf(entity, raw) ?? 0)) {
          return OWNER_UNLISTED
        }
        const skipped = list === 'deals' && skippedDeals.has(recordId(raw) ?? 0)
        return code === NO_ROUTE && skipped ? SKIPPED_LIVE : code
      }
      return (raw, id) => {
        const key = `${issue}:${id}`
        const copy = own.get(idKey(id))
        const code = blockingCode(key)
        const alive = isLive(copy)
        // Копия задачи или заметки могла остаться живой: новую версию держит та же корзина.
        const waits = code === PENDING_LINK || (code === undefined && !alive)
        if (waits && parentDeleted(raw)) return { skipped: PARENT_DELETED }
        if (code !== undefined) return { skipped: named(code, raw) }
        if (copy !== undefined && alive) return placed(raw, copy)
        const why = ownReason(list, raw)
        if (why !== null) return { skipped: why }
        if (copy === BY_USER || removedByUser(raw, id)) return { skipped: USER_DELETED }
        if (copy !== undefined) return { skipped: SYNC_TRASHED }
        const deal = list === 'deals' ? recordId(raw) : dependent ? idField(raw, 'deal_id') : null
        if (skippedDeals.has(deal ?? 0)) return { skipped: PIPELINE_SKIPPED }
        // Без сопоставленного ответственного запись не пишется, а проблема — у пользователя.
        const owner = ownerOf(entity, raw)
        const unknown = owner === null ? undefined : blockingCode(`user:${owner}`)
        return unknown === undefined ? 'missing' : { skipped: named(unknown, raw) }
      }
    }
    if (list === 'deal_products') {
      const lines = await copyStates(ctx, 'deal_product')
      const deals = await copies('deal')
      return async (raw, id) => {
        if (isLive(lines.get(idKey(id)))) return 'written'
        const deal = idField(raw, 'deal_id') ?? 0
        if (deals.get(deal) === BY_USER) return { skipped: PARENT_DELETED }
        const code = blockingCode(`deal_product:${deal}`)
        if (code !== undefined) return { skipped: code }
        if (skippedDeals.has(deal)) return { skipped: PIPELINE_SKIPPED }
        if (deletedDeals.has(deal)) return { skipped: DEAL_DELETED }
        return (await lineRemovedInCrm(ctx.db, raw)) ? { skipped: USER_DELETED } : 'missing'
      }
    }
    if (list === 'deal_participants') {
      const rows = await copyStates(ctx, PARTICIPANT_ENTITY)
      const deals = await copies('deal')
      const projects = projectsOf(ctx)
      return async (raw, id) => {
        const record = participantsOf(raw)
        if (!record) return 'missing'
        if (record.participants === null) return { skipped: DEAL_GONE }
        const persons = otherPersons(record)
        if (persons.length === 0) return { skipped: NO_PARTICIPANTS }
        const deal = deals.get(record.id)
        if (deal === BY_USER) return { skipped: PARENT_DELETED }
        const code = blockingCode(`${PARTICIPANT_ENTITY}:${id}`)
        if (code !== undefined) return { skipped: code }
        if (skippedDeals.has(record.id)) return { skipped: PIPELINE_SKIPPED }
        if (deletedDeals.has(record.id)) return { skipped: DEAL_DELETED }
        if (persons.every((person) => isLive(rows.get(participantKey(record.id, person))))) {
          return 'written'
        }
        // Не все строки свои: участника слили с другим, добавили или убрали в CRM.
        if (deal === undefined || !isLive(deal)) return 'missing'
        if (deal === SEVERAL) return 'written'
        const settled = await participantsSettled(ctx.db, projects[deal] ?? '', record)
        return settled ? 'written' : 'missing'
      }
    }
    if (list === 'users') {
      const rows = await ctx.db.selectFrom('user').select('email').execute()
      const emails = new Set(rows.map((row) => row.email.toLowerCase()))
      return (raw, id) => {
        if (typeof raw.email === 'string' && emails.has(raw.email.toLowerCase())) return 'written'
        const code = blockingCode(`user:${id}`)
        return code === undefined ? 'missing' : { skipped: code }
      }
    }
    if (has(FIELD_ISSUES, list)) {
      const [entity, issue] = FIELD_ISSUES[list]
      const links = await linked(ctx, 'field')
      return (raw, id) => {
        if (links.has(idKey(id))) return 'written'
        if (isPurchaseField(entity, String(raw.name))) return { skipped: 'пишется товарами сделки' }
        if (issues.get(`${issue}:${id}`)?.has(UNMAPPED_FIELD)) return { skipped: UNMAPPED_FIELD }
        return filled[entity].has(id) ? 'missing' : { skipped: 'нет значений' }
      }
    }
    if (list === 'deal_labels') {
      const links = await linked(ctx, 'deal_label')
      return (raw) => {
        const options = Array.isArray(raw.options) ? raw.options : []
        if (options.every((o) => links.has(idKey(String((o as Raw).id))))) return 'written'
        const known = issues.get(`deal_field:${LABEL_FIELD_KEY}`)?.has(UNMAPPED_FIELD)
        return known ? { skipped: UNMAPPED_FIELD } : 'missing'
      }
    }
    if (list === 'activity_fields' || list === 'person_labels') {
      return () => ({ skipped: DICTIONARY_ONLY })
    }
    if (list === 'activity_types') {
      const links = await linked(ctx, 'task_type')
      return (_raw, id) => (links.has(idKey(id)) ? 'written' : 'missing')
    }
    if (list === 'products') {
      const links = await linked(ctx, 'product')
      return (_raw, id) => {
        if (links.has(idKey(id))) return 'written'
        return productsWanted ? 'missing' : { skipped: 'у сделок нет товаров' }
      }
    }
    const written = await linked(ctx, 'pipeline')
    const stages = list === 'stages' ? await linked(ctx, 'stage') : null
    return (raw, id) => {
      if ((stages ?? written).has(idKey(id))) return 'written'
      const why = ownReason(list, raw)
      if (why !== null) return { skipped: why }
      const pipeline = stages ? idField(raw, 'pipeline_id') : Number(id)
      if (!routes.has(pipeline ?? 0)) return { skipped: 'нет маршрута' }
      if (stages)
        return written.has(idKey(String(pipeline))) ? 'missing' : { skipped: PIPELINE_MISSING }
      const code = blockingCode(`pipeline:${id}`)
      return code === undefined ? 'missing' : { skipped: code }
    }
  }

  const rule = taskPriorities(await ctx.list('activity_fields'))
  const priorities = new Map(
    rule.variants.map((v): [string, PriorityCheck] => [v.id, { ...v, tasks: 0 }]),
  )
  const countPriority = (value: unknown) => {
    const variant = rule.find(value)
    if (variant === null) return
    const known = priorities.get(variant.id) ?? { ...variant, tasks: 0 }
    known.tasks += 1
    priorities.set(variant.id, known)
  }

  const ungrouped = new Map<FieldEntity, string[]>()

  const lines: LineCheck = {
    leftovers: {},
    compared: 0,
    differing: 0,
    cents: {},
    otherDiscount: 0,
    untaxed: 0,
    deals: [],
  }
  const checkLine = (raw: Raw) => {
    for (const kind of lineLeftovers(toDealProduct(raw))) {
      lines.leftovers[kind] = (lines.leftovers[kind] ?? 0) + 1
    }
    const sum = checkLineSum(raw)
    if (sum === null) return
    lines.compared += 1
    if (sum.cents === null) return
    lines.differing += 1
    const currency = typeof raw.currency === 'string' ? raw.currency : 'без валюты'
    lines.cents[currency] = (lines.cents[currency] ?? 0) + Math.abs(sum.cents)
    if (sum.hint === 'discount') lines.otherDiscount += 1
    if (sum.hint === 'tax') lines.untaxed += 1
    const deal = String(raw.deal_id)
    if (lines.deals.length < MAX_IDS && !lines.deals.includes(deal)) lines.deals.push(deal)
  }
  let asked = 0

  const both = state.written.has('lead') ? await leadsInBoth(ctx) : new Map<string, ArchiveList>()
  /** Записи списка; `old` — о том же номере есть запись новее, судят её. */
  async function* entries(list: ArchiveList) {
    const left = await repeats(ctx.items(list), (item) => {
      const id = listId((item ?? {}) as Raw)
      return id === '0' ? null : idKey(id)
    })
    for await (const item of ctx.items(list)) {
      const raw = (typeof item === 'object' && item !== null ? item : {}) as Raw
      const id = listId(raw)
      yield { raw, id, old: isEarlier(left, idKey(id)) || (both.get(id) ?? list) !== list }
    }
  }

  async function check(list: ArchiveList, entity: LoadEntity): Promise<ListCheck> {
    const out: ListCheck = {
      list,
      records: 0,
      written: 0,
      waiting: 0,
      skipped: {},
      failed: 0,
      repeated: 0,
      missing: 0,
      missingIds: [],
      cases: [],
    }
    const addCase = (name: string, open: boolean, id: string, amount?: Omit<PdAmount, 'id'>) => {
      const level = reasonOf(name)[open ? 'open' : 'other']
      if (level === null) return
      const known = out.cases.find((c) => c.reason === name && c.level === level)
      const found = known ?? { level, reason: name, count: 0, ids: [] }
      if (!known) out.cases.push(found)
      found.count += 1
      if (found.ids.length < MAX_IDS) found.ids.push(id)
      if (amount) {
        found.amounts ??= []
        found.amounts.push({ id, ...amount })
      }
    }
    const result = state.results.get(entity)
    // Отказ справочнику меток сделок — под ключом `label`; такой же ключ у поля меток контактов не о нём.
    const failures = list === 'person_labels' ? [] : (result?.failed ?? [])
    const failed = new Set(failures.map((f) => String(f.id)))
    const verdictOf = await judge(list)
    const waits = (id: string) =>
      has(RECORDS, list) && issues.get(`${RECORDS[list].issue}:${id}`)?.has(PENDING_LINK) === true
    for await (const { raw, id, old } of entries(list)) {
      if (list === 'deal_products') withoutLines.delete(idField(raw, 'deal_id') ?? 0)
      if (list === 'deal_participants' && raw.asked === true) asked += 1
      out.records += 1
      if (old) {
        out.repeated += 1
        continue
      }
      note(list, raw)
      // Ошибка строки товара — под номером её сделки; справочника меток — под одним ключом, а поле
      // меток Pipedrive называет и `label`, и `label_ids` (LABEL_FIELD_CODES, labels.ts).
      const recordKey = list === 'deal_labels' ? LABEL_FIELD_KEY : id
      const failedId = list === 'deal_products' ? String(raw.deal_id) : recordKey
      const verdict = failed.has(failedId) ? 'failed' : await verdictOf(raw, id)
      if (typeof verdict === 'object') {
        out.skipped[verdict.skipped] = (out.skipped[verdict.skipped] ?? 0) + 1
        addCase(verdict.skipped, ofOpenDeal(list, raw), id)
        continue
      }
      out[verdict] += 1
      const outside = verdict === 'written' ? outsideAmount(list, raw) : null
      if (outside && (await amountIsZero(ctx, list === 'deals' ? 'deal' : 'lead', id))) {
        addCase(AMOUNT_OUTSIDE, ofOpenDeal(list, raw), id, outside)
      }
      if (verdict === 'written' && list === 'activities') countPriority(raw.priority)
      if (verdict === 'written' && list === 'deal_products') checkLine(raw)
      if (verdict === 'written' && has(FIELD_ISSUES, list)) {
        const [owner] = FIELD_ISSUES[list]
        const field = { name: String(raw.name), type: String(raw.type) }
        if (tableGroup(owner, field) === null) {
          ungrouped.set(owner, [...(ungrouped.get(owner) ?? []), id])
        }
      }
      if (verdict === 'written' && waits(id)) out.waiting += 1
      if (verdict === 'missing' && out.missingIds.length < MAX_IDS) out.missingIds.push(id)
    }
    if (list === 'deal_products') {
      for (const id of withoutLines) addCase(NO_PRODUCT_LINES, false, String(id))
    }
    if (list === 'deals') {
      for (const projectId of ctx.projects) {
        const ids = await withProject(ctx.db, projectId, leftStubDeals)
        for (const id of ids) addCase(STUB_LEFT, false, id)
      }
    }
    // Ошибки прежних запусков, чьи id состояние не сохранило (load.ts, MAX_SAVED_FAILED).
    const unlisted = Math.min(out.missing, result?.unlisted ?? 0)
    out.missing -= unlisted
    out.failed += unlisted
    if (out.missing === 0) out.missingIds = []
    return out
  }

  const entityOf = new Map<ArchiveList, LoadEntity>()
  for (const name of LOAD_ENTITIES) {
    if (state.written.has(name)) for (const list of entityDef(name).lists) entityOf.set(list, name)
  }
  // Списки, по которым судят другие, — первыми; из них нужны и те, что сами не сверяются.
  const wanted = new Set<ArchiveList>()
  const byDeals: LoadEntity[] = [
    'dictionary',
    'field',
    'deal_product',
    'deal_participant',
    'task',
    'note',
  ]
  if (byDeals.some((name) => state.written.has(name))) wanted.add('deals')
  if (dealFields) for (const l of ['persons', 'organizations', 'leads'] as const) wanted.add(l)
  const checks = new Map<ArchiveList, ListCheck>()
  for (const list of ['organizations', 'persons', 'deals', 'leads', ...ARCHIVE_LISTS] as const) {
    const entity = entityOf.get(list)
    if (entity !== undefined && !checks.has(list)) checks.set(list, await check(list, entity))
    else if (entity === undefined && wanted.delete(list)) {
      for await (const { raw, old } of entries(list)) if (!old) note(list, raw)
    }
  }
  return {
    lists: ARCHIVE_LISTS.flatMap((list) => checks.get(list) ?? []),
    lines: state.written.has('deal_product') ? lines : null,
    asked,
    pipelines: [...pipelines.values()].sort((a, b) => a.id - b.id),
    priorities: state.written.has('task') ? [...priorities.values()] : null,
    ungrouped: [...ungrouped].map(([entity, keys]) => ({ entity, keys })),
  }
}
