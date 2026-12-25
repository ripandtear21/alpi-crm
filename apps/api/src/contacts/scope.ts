import type { Database } from '@alpi/db'
import type { Scope } from '@alpi/shared'
import {
  type Expression,
  type ExpressionBuilder,
  expressionBuilder,
  type RawBuilder,
  type SqlBool,
  sql,
} from 'kysely'
import { dealColumns, dealInScope } from '../deals/scope.ts'
import { scopePredicate, type Viewer } from '../roles/scope.ts'

// Охват контактов (spec.md, раздел 4; ответ владельца, пункт 13; 13.0.5, пункт 27 — тикет
// crm-deals/30). Единственное место правила: списки, счётчики, поиск, дубли, карточка, лента,
// фильтры, выгрузка и API берут его отсюда. «Свой» контакт — тот, чей владелец — пользователь,
// основной или участник в доступной пользователю сделке либо созданный им. «Команды» — то же для
// пользователей его команд. Прежнее «владелец на охват не влияет» — отменено 2026-12-24, 13.0.5,
// тикет crm-deals/30.
//
// Охват открывает сам контакт и то, что приложено к нему (заметки, файлы, просмотры без заявки).
// Его сделки, задачи и заявки остаются под своими охватами (deals/scope.ts, tasks/scope.ts,
// registrations/scope.ts): владельцу контакта чужие не видны; карточка говорит только, что они есть
// (contacts/hidden.ts).
//
// Доступная сделка — не в корзине (или ушла в корзину вместе с контактом; контакт в корзине
// открывает и сделка, оставшаяся без него, — DEAL_RULE), её ответственный в том же охвате (свои /
// команда) или его нет (общая очередь видна всем, deals/scope.ts), а воронка открыта роли (тикет
// crm-build/33): сделка в скрытой воронке контакта не открывает. Привязать контакт к сделке можно
// только из охвата изменения контактов (deals/deals.ts, liveContact). Контакт без владельца, без
// создателя и без сделок (придёт из приёма регистраций) виден только в «все».

/** Одно правило «контакт свой»: условие на строку `contact` для охвата `scope` (не 'all'). */
export type ContactScopeRule = (
  eb: ExpressionBuilder<Database, 'contact'>,
  scope: Exclude<Scope, 'all'>,
  viewer: Viewer,
) => Expression<SqlBool>

/**
 * Контакт создан пользователем (охват «свои») или пользователем его команды («команда»). У ключа
 * API команды нет: и «свои», и «команда» — контакты, созданные этим ключом (тикет crm-api/04;
 * решено без владельца — подтвердить). Так ключ с таким охватом видит контакт, который только
 * что создал, и может создать сделку с новым контактом.
 */
export const CREATED_BY_RULE: ContactScopeRule = (eb, scope, viewer) =>
  viewer.apiKeyId === undefined
    ? scopePredicate(eb, scope, viewer, 'contact.created_by')
    : eb('contact.created_by_api_key_id', '=', viewer.apiKeyId)

/**
 * Владелец контакта (`contact.owner_id`) — пользователь (охват «свои») или участник любой из его
 * команд («команда»; тикет crm-deals/30). Владелец — всегда человек: ключу API правило ничего не
 * открывает (scopePredicate). Сменился владелец — правило действует сразу: это условие запроса.
 */
export const OWNER_RULE: ContactScopeRule = (eb, scope, viewer) =>
  scopePredicate(eb, scope, viewer, 'contact.owner_id')

/** Контакт свой сам по себе, без сделок: по владельцу или создателю. */
export const OWN_CONTACT_RULES: readonly ContactScopeRule[] = [OWNER_RULE, CREATED_BY_RULE]

/**
 * Контакт — основной или участник в сделке, доступной в том же охвате (её ответственный —
 * пользователь, его команда или никто); слитая сделка скрыта и охвата не даёт (тикет
 * crm-intake/02). Сделка не в корзине — или ушла в корзину вместе с
 * этим контактом (та же отметка deleted_at): так контакт в корзине виден тем же, кому был
 * виден до удаления, и они могут его восстановить. Для того же контакт в корзине открывает и
 * сделка, которая осталась без него и помнит его (`deal.trashed_contact_id`, тикет crm-deals/20).
 * Живого контакта сделка без контакта не открывает.
 *
 * Правило разложено на отдельные EXISTS с равенством по id контакта (тикет crm-build/24): так база
 * сама выбирает, идти ли по индексу от контакта (карточка, страница) или один раз собрать контакты
 * доступных сделок (счётчик, сортировка). Одно «основной ИЛИ участник» внутри общего EXISTS индекса
 * не давало: на каждый контакт перебирались все сделки менеджера. Условие корзины — своим EXISTS:
 * оно сравнивает отметку контакта, и вместе с ним собрать контакты заранее нельзя.
 */
export const DEAL_RULE: ContactScopeRule = (eb, scope, viewer) => {
  const primary = (state: RawBuilder<SqlBool>) => sql<SqlBool>`exists (
    select 1 from deal d
    where d.primary_contact_id = contact.id and ${state}
      and d.merged_into_id is null and ${dealInScope(dealColumns('d'), scope, viewer)}
  )`
  const participant = (state: RawBuilder<SqlBool>) => sql<SqlBool>`exists (
    select 1 from deal_participant p join deal d on d.id = p.deal_id
    where p.contact_id = contact.id and ${state}
      and d.merged_into_id is null and ${dealInScope(dealColumns('d'), scope, viewer)}
  )`
  const kept = sql<SqlBool>`exists (
    select 1 from deal d
    where d.trashed_contact_id = contact.id and d.primary_contact_id is null
      and d.merged_into_id is null and ${dealInScope(dealColumns('d'), scope, viewer)}
  )`
  const live = sql<SqlBool>`d.deleted_at is null`
  const together = sql<SqlBool>`d.deleted_at = contact.deleted_at`
  return eb.or([
    primary(live),
    participant(live),
    sql<SqlBool>`(contact.deleted_at is not null
      and (${primary(together)} or ${participant(together)} or ${kept}))`,
  ])
}

/**
 * Сделка строки `deal` сама открывает свой основной контакт не в корзине — DEAL_RULE для одной
 * уже прочитанной сделки. Верно — остальные сделки контакта искать не нужно; неверно — контакт
 * ещё может быть виден иначе, решает contactScopePredicate (фильтр сделок по контакту,
 * filters/compile.ts). Слитый контакт скрыт при любом охвате: его отсекает вызывающий. Охват «все»
 * видит контакт при любой сделке, и в скрытой от роли воронке тоже.
 */
export function dealShowsPrimaryContact(scope: Scope, viewer: Viewer): RawBuilder<SqlBool> {
  if (scope === 'all') return sql<SqlBool>`true`
  return sql<SqlBool>`(deal.deleted_at is null and deal.merged_into_id is null
    and ${dealInScope(dealColumns(), scope, viewer)})`
}

const SCOPE_WIDTH: Record<Scope, number> = { own: 0, team: 1, all: 2 }

/**
 * Охват контактов `contacts` не уже охвата сделок `deals`: тогда каждая видимая сделка сама
 * открывает свой основной контакт (dealShowsPrimaryContact), и проверять его отдельно не нужно.
 */
export const dealsShowTheirContacts = (deals: Scope, contacts: Scope): boolean =>
  SCOPE_WIDTH[contacts] >= SCOPE_WIDTH[deals]

/** Правила охвата контактов: контакт виден, если подходит хотя бы одно. */
export const CONTACT_SCOPE_RULES: readonly ContactScopeRule[] = [...OWN_CONTACT_RULES, DEAL_RULE]

/**
 * Контакт с id `id` — в охвате `scope` по тем же правилам, что CONTACT_SCOPE_RULES у контакта не в
 * корзине; корзину и слитые записи отсекает вызывающий. Правила сложены в один набор id (тикет
 * crm-build/26): когда проверяемых строк много — все сделки проекта, — база один раз собирает набор,
 * а не читает сделки каждого контакта; когда их мало, ищет по индексам, как прежде.
 */
export function liveContactInScope(
  id: RawBuilder<unknown>,
  scope: Scope,
  viewer: Viewer,
): RawBuilder<SqlBool> {
  if (scope === 'all') return sql<SqlBool>`true`
  return sql<SqlBool>`(exists (select 1 from (${openContactIds(scope, viewer)}) seen(id)
    where seen.id = ${id}) is true)`
}

/** Id контактов, которые открывают их владелец, создатель и сделки не в корзине; с повторами. */
function openContactIds(scope: Exclude<Scope, 'all'>, viewer: Viewer): RawBuilder<unknown> {
  const eb = expressionBuilder<Database, 'contact'>()
  const own = eb.or(OWN_CONTACT_RULES.map((rule) => rule(eb, scope, viewer)))
  const deals = sql`d.deleted_at is null and d.merged_into_id is null
    and ${dealInScope(dealColumns('d'), scope, viewer)}`
  return sql`
    select contact.id from contact where ${own}
    union all
    select d.primary_contact_id from deal d where ${deals}
    union all
    select p.contact_id from deal_participant p join deal d on d.id = p.deal_id where ${deals}`
}

/**
 * То же условие на строку `contact`, что contactScopePredicate, для запроса, который берёт контакты
 * всех сделок сразу (сортировка по контакту, deals/board.ts; тикет crm-build/26). `id in (набор)`
 * база превращает в соединение и собирает набор один раз. Правила с EXISTS она в таком запросе
 * проверяла по индексам у каждого контакта: сколько раз он понадобится, из них не видно.
 * Правила корзины сравнивают отметку самого контакта, поэтому контакты в корзине проверяются ими.
 */
export function contactSetPredicate(scope: Scope, viewer: Viewer): RawBuilder<SqlBool> {
  if (scope === 'all') return sql<SqlBool>`contact.merged_into_id is null`
  const eb = expressionBuilder<Database, 'contact'>()
  const rules = eb.or(CONTACT_SCOPE_RULES.map((rule) => rule(eb, scope, viewer)))
  return sql<SqlBool>`(contact.merged_into_id is null and contact.id in (
    ${openContactIds(scope, viewer)}
    union all
    select contact.id from contact where contact.deleted_at is not null and ${rules}
  ))`
}

/**
 * Условие WHERE охвата контактов:
 *   .where((eb) => contactScopePredicate(eb, scope, viewer))
 *
 * Контакт, слитый с другим (тикет crm-intake/01, `merged_into_id`), скрыт при любом охвате: его
 * нет в списках, поиске, корзине и выборках охвата. Его самого ищет только слияние и откат —
 * `includeMerged` (merge/).
 */
export function contactScopePredicate(
  eb: ExpressionBuilder<Database, 'contact'>,
  scope: Scope,
  viewer: Viewer,
  rules: readonly ContactScopeRule[] = CONTACT_SCOPE_RULES,
  { includeMerged = false }: { includeMerged?: boolean } = {},
): Expression<SqlBool> {
  const inScope =
    scope === 'all' ? sql<SqlBool>`true` : eb.or(rules.map((rule) => rule(eb, scope, viewer)))
  return includeMerged ? inScope : eb.and([eb('contact.merged_into_id', 'is', null), inScope])
}
