import type { Database } from '@alpi/db'
import type { Scope } from '@alpi/shared'
import { type Expression, type ExpressionBuilder, type RawBuilder, type SqlBool, sql } from 'kysely'
import { dealInScope } from '../deals/scope.ts'
import { scopePredicate, type Viewer } from '../roles/scope.ts'

// Охват контактов (spec.md, раздел 4; ответ владельца, пункт 13). У контакта нет
// ответственного: «свой» контакт — основной или участник в доступной пользователю сделке либо
// созданный им. «Команды» — то же для пользователей его команды. Доступная сделка — не в
// корзине (или ушла в корзину вместе с контактом; контакт в корзине открывает и сделка, оставшаяся
// без него, — DEAL_RULE), её ответственный в том же охвате (свои /
// команда) или его нет (общая очередь видна всем, deals/scope.ts). Привязать контакт к сделке
// можно только из охвата изменения контактов (deals/deals.ts, liveContact). Контакт без создателя и без сделок (придёт из приёма регистраций)
// виден только в «все».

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
      and d.merged_into_id is null and ${dealInScope(sql.ref('d.owner_id'), scope, viewer)}
  )`
  const participant = (state: RawBuilder<SqlBool>) => sql<SqlBool>`exists (
    select 1 from deal_participant p join deal d on d.id = p.deal_id
    where p.contact_id = contact.id and ${state}
      and d.merged_into_id is null and ${dealInScope(sql.ref('d.owner_id'), scope, viewer)}
  )`
  const kept = sql<SqlBool>`exists (
    select 1 from deal d
    where d.trashed_contact_id = contact.id and d.primary_contact_id is null
      and d.merged_into_id is null and ${dealInScope(sql.ref('d.owner_id'), scope, viewer)}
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
 * видит контакт при любой сделке.
 */
export function dealShowsPrimaryContact(scope: Scope, viewer: Viewer): RawBuilder<SqlBool> {
  if (scope === 'all') return sql<SqlBool>`true`
  return sql<SqlBool>`(deal.deleted_at is null and deal.merged_into_id is null
    and ${dealInScope(sql.ref('deal.owner_id'), scope, viewer)})`
}

/** Правила охвата контактов: контакт виден, если подходит хотя бы одно. */
export const CONTACT_SCOPE_RULES: readonly ContactScopeRule[] = [CREATED_BY_RULE, DEAL_RULE]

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
