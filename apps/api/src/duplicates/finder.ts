import { type Database, withProject } from '@alpi/db'
import { PHONE_LINK_DIGITS } from '@alpi/shared'
import { type Kysely, type RawBuilder, sql } from 'kysely'
import type { DuplicateScanMessage } from './queue.ts'

// Поиск дублей (тикет crm-intake/05; пункты 32 и 34; GLOSSARY.md, «Дубль»). Надсмотрщик только
// находит пары и показывает их людям: пишет и удаляет строки duplicate_pair и ничего больше —
// ни контактов, ни сделок, ни истории, ни событий (ADR 0003). Объединяет человек кнопкой на
// экране «Дублі» через слияние с откатом (ADR 0005).
//
// Правила пары — между живыми записями: слитые (merged_into_id) и в корзине (deleted_at) не
// считаются.
// Дубли бывают только у контактов: несколько открытых сделок контакта в воронке — не дубль (тикет
// crm-deals/17), других правил для сделок нет.
//   - phone — общий телефон: одинаковый ключ номера (phoneKey, тикет crm-deals/18: `067 123 45 67` и
//     `+380671234567` — один номер). Сильный признак;
//   - email — общий email (в базе в нижнем регистре, normalizeEmail);
//   - mark — отметка «возможный дубль» одного контакта ссылается на другой
//     (possible_duplicate_of, тикет 01);
//   - name_phone — одинаковые имя и фамилия (без учёта регистра и пробелов по краям; нет
//     фамилии у обоих — тоже одинаковые) и одинаковые последние 9 цифр разных телефонов
//     (одинаковый целиком телефон — уже причина phone). Последние 9 цифр — слабый признак
//     (`612345678` и `+34612345678`): без одинакового имени пары нет.
// Номер короче 9 цифр (внутренний, неполный) пар не даёт. Номер, который стоит больше чем у
// MAX_PHONE_CONTACTS контактов, — тоже: это общий телефон (офис, школа), а не один человек.
// Пара с отметкой «не дубль» (not_duplicate) не предлагается ни по одной причине.
//
// Пересчёт пар — одной записью SQL: найденные пары добавляются (время находки старой пары не
// меняется), пары, которые больше не совпадают, удаляются. Две области:
// - контакт (задача очереди duplicate-scan): пары контакта;
// - весь проект (ночной проход): все пары; так уходят и пары записей, удалённых окончательно.
// Изоляция — row-level security транзакции проекта (withProject): записи других проектов
// запросу не видны, одинаковый телефон в двух проектах — не пара.

export type DuplicateEntity = DuplicateScanMessage['entity']

export const DUPLICATE_REASONS = ['phone', 'email', 'mark', 'name_phone'] as const
export type DuplicateReason = (typeof DUPLICATE_REASONS)[number]

/**
 * У скольких контактов может стоять номер, чтобы давать пары. Пар у номера — n·(n−1)/2: у 10
 * контактов — 45, а у 200 (общий телефон) — почти 20 000, то есть весь MAX_PAIRS экрана «Дублі»
 * (routes.ts). Номера считаются по последним 9 цифрам: общий телефон в разных записях — один.
 */
export const MAX_PHONE_CONTACTS = 10

/** Итог пересчёта. */
export interface ScanResult {
  /** Сколько пар добавлено. */
  added: number
  /** Сколько пар удалено. */
  removed: number
  /** Сколько номеров пропущено: стоят больше чем у MAX_PHONE_CONTACTS контактов. */
  skippedPhones: number
}

const NOTHING: ScanResult = { added: 0, removed: 0, skippedPhones: 0 }

const LIVE = (alias: string) =>
  sql`${sql.ref(`${alias}.merged_into_id`)} is null and ${sql.ref(`${alias}.deleted_at`)} is null`

const NAME = (alias: string) =>
  sql`lower(btrim(${sql.ref(`${alias}.first_name`)})), lower(btrim(coalesce(${sql.ref(`${alias}.last_name`)}, '')))`

/**
 * Общие телефоны: последние 9 цифр номеров, которые стоят больше чем у MAX_PHONE_CONTACTS живых
 * контактов, — в проекте или, для пересчёта контакта, среди его номеров.
 */
function commonPhones(contactId: string | null): RawBuilder<unknown> {
  const own =
    contactId === null
      ? sql`true`
      : sql`k.phone_tail in (select phone_tail from contact_phone where contact_id = ${contactId})`
  return sql`
    select k.phone_tail
    from contact_phone k
    join contact c on c.id = k.contact_id and ${LIVE('c')}
    where char_length(k.phone_tail) = ${PHONE_LINK_DIGITS} and ${own}
    group by k.phone_tail
    having count(distinct k.contact_id) > ${MAX_PHONE_CONTACTS}
  `
}

/** Номера, которые могут дать пару: не короткие и не общие (commonPhones — `common_phone`). */
const LINKING_PHONES = sql`(
  select k.project_id, k.contact_id, k.phone_key, k.phone_tail
  from contact_phone k
  where char_length(k.phone_tail) = ${PHONE_LINK_DIGITS}
    and not exists (select 1 from common_phone p where p.phone_tail = k.phone_tail)
)`

/**
 * Пары-кандидаты (entity_type, a_id, b_id, reason) — по всем правилам. `contactId` — только
 * пары этого контакта; null — все пары проекта.
 */
function candidates(contactId: string | null): RawBuilder<unknown> {
  // Пары ключей: в области контакта — его ключи с чужими, в проекте — каждая пара один раз.
  const keyPair = (left: string, right: string) =>
    contactId === null
      ? sql`${sql.ref(`${left}.contact_id`)} < ${sql.ref(`${right}.contact_id`)}`
      : sql`${sql.ref(`${left}.contact_id`)} = ${contactId} and ${sql.ref(`${right}.contact_id`)} <> ${contactId}`
  const keyRule = (
    keys: RawBuilder<unknown>,
    column: 'phone_key' | 'email',
    reason: DuplicateReason,
  ) => sql`
    select 'contact'::text as entity_type,
      least(k1.contact_id, k2.contact_id) as a_id,
      greatest(k1.contact_id, k2.contact_id) as b_id,
      ${reason}::text as reason
    from ${keys} k1
    join ${keys} k2
      on k2.project_id = k1.project_id and ${sql.ref(`k2.${column}`)} = ${sql.ref(`k1.${column}`)}
    join contact c1 on c1.id = k1.contact_id and ${LIVE('c1')}
    join contact c2 on c2.id = k2.contact_id and ${LIVE('c2')}
    where ${keyPair('k1', 'k2')}
  `
  const markScope =
    contactId === null ? sql`true` : sql`(c.id = ${contactId} or o.id = ${contactId})`
  return sql`
    ${keyRule(LINKING_PHONES, 'phone_key', 'phone')}
    union all
    ${keyRule(sql`contact_email`, 'email', 'email')}
    union all
    select 'contact'::text, least(c.id, o.id), greatest(c.id, o.id), 'mark'::text
    from contact c
    join contact o on o.id = c.possible_duplicate_of and o.id <> c.id and ${LIVE('o')}
    where c.possible_duplicate and ${LIVE('c')} and ${markScope}
    union all
    select 'contact'::text, least(k1.contact_id, k2.contact_id),
      greatest(k1.contact_id, k2.contact_id), 'name_phone'::text
    from ${LINKING_PHONES} k1
    join ${LINKING_PHONES} k2
      on k2.project_id = k1.project_id and k2.phone_tail = k1.phone_tail
        and k2.phone_key <> k1.phone_key
    join contact c1 on c1.id = k1.contact_id and ${LIVE('c1')}
    join contact c2 on c2.id = k2.contact_id and ${LIVE('c2')}
      and (${NAME('c2')}) = (${NAME('c1')})
    where ${keyPair('k1', 'k2')}
  `
}

/** Пары, которые пересчёт заменяет: пары контакта или все пары проекта. */
function pairScope(contactId: string | null): RawBuilder<unknown> {
  if (contactId === null) return sql`true`
  return sql`(p.entity_type = 'contact' and (p.a_id = ${contactId} or p.b_id = ${contactId}))`
}

/**
 * Пересчитывает пары в транзакции проекта `trx` (withProject): контакта `contactId` или, при
 * null, всего проекта. Пишет только duplicate_pair. Номер стал общим при пересчёте одного контакта —
 * прежние пары остальных его контактов снимет ночной проход.
 */
export async function syncDuplicatePairs(
  trx: Kysely<Database>,
  projectId: string,
  contactId: string | null,
): Promise<ScanResult> {
  const { rows } = await sql<ScanResult>`
    with common_phone as (${commonPhones(contactId)}),
    candidate as (${candidates(contactId)}),
    fresh as (
      select distinct c.entity_type, c.a_id, c.b_id, c.reason
      from candidate c
      where not exists (
        select 1 from not_duplicate n
        where n.entity_type = c.entity_type and n.a_id = c.a_id and n.b_id = c.b_id
      )
    ),
    removed as (
      delete from duplicate_pair p
      where ${pairScope(contactId)}
        and not exists (
          select 1 from fresh f
          where f.entity_type = p.entity_type and f.a_id = p.a_id and f.b_id = p.b_id
            and f.reason = p.reason
        )
      returning 1
    ),
    added as (
      insert into duplicate_pair (project_id, entity_type, a_id, b_id, reason)
      select ${projectId}::uuid, entity_type, a_id, b_id, reason from fresh
      on conflict do nothing
      returning 1
    )
    select (select count(*) from added)::int as added, (select count(*) from removed)::int as removed,
      (select count(*) from common_phone)::int as "skippedPhones"
  `.execute(trx)
  return rows[0] ?? NOTHING
}

/** Задача очереди duplicate-scan: пары контакта из сообщения. */
export async function scanDuplicates(
  db: Kysely<Database>,
  message: DuplicateScanMessage,
): Promise<ScanResult> {
  // Задачи сделок очередь держала до тикета crm-deals/17; оставшиеся ничего не считают.
  if (message.entity !== 'contact') return NOTHING
  return withProject(db, message.projectId, (trx) =>
    syncDuplicatePairs(trx, message.projectId, message.id),
  )
}

/**
 * Ночной проход: все пары каждого проекта заново; итог остаётся у задачи очереди (jobs.ts).
 * Проекты — по одному, каждый в своём withProject; сбой одного проекта не останавливает остальные,
 * после обхода пробрасывается, и задача повторится (как jobs/webhook-purge.ts).
 */
export async function scanAllDuplicates(db: Kysely<Database>): Promise<ScanResult> {
  const projects = await db.selectFrom('project').select('id').orderBy('id').execute()
  const failures: unknown[] = []
  const total: ScanResult = { ...NOTHING }
  for (const { id } of projects) {
    try {
      const result = await withProject(db, id, (trx) => syncDuplicatePairs(trx, id, null))
      total.added += result.added
      total.removed += result.removed
      total.skippedPhones += result.skippedPhones
    } catch (error) {
      console.error(`дубли проекта ${id} не пересчитаны`, error)
      failures.push(error)
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `дубли не пересчитаны в ${failures.length} проектах`)
  }
  return total
}
