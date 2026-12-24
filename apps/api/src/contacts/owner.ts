import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import { isDisabledMember, isUserId } from '../members/active-member.ts'
import { type Outcome, ok, refuse } from './http.ts'

// Владелец контакта и организации (тикет crm-pipedrive-look/46; GLOSSARY.md — «Владелец
// контакта», «Владелец организации»): менеджер, за которым числится запись, как «Владелец»
// персоны и организации в Pipedrive.
//
// - Владелец контакта видит и меняет его по охвату «свои», его команда — по охвату «команда»
//   (contacts/scope.ts, OWNER_RULE; тикет crm-deals/30): смена владельца сразу меняет видимость, а
//   сменить его может только тот, кто контакт уже видит и вправе менять. Сделок контакта владение не
//   открывает. Прежнее «на охват видимости не влияет» — отменено 2026-12-24, 13.0.5, тикет
//   crm-deals/30. У организации охвата нет: владелец видимости не меняет.
// - Владелец — действующий участник проекта (project_member без disabled_at), как ответственный
//   сделки (deals/deals.ts, resolveOwner); иначе 422 OWNER_NOT_MEMBER. Участник другого проекта
//   не виден: project_member под row-level security, и составной ключ (project_id, owner_id)
//   миграции 0053 не пустит его и в обход API.
// - Особого права, как «передача сделок» у ответственного, нет: владельца ставит и меняет тот,
//   кто может изменять запись (решение тикета: право «контакты / организации: изменять»).
// - При создании без поля: сессией — тот, кто создаёт; ключом API — без владельца
//   (defaultOwner).
// - Ключ API создаёт запись с отключённым участником (тикет crm-build/28): запись создаётся без
//   владельца, в ответе `warnings: ["OWNER_DISABLED"]`. Человека отключили, а автоматизация о нём
//   ещё помнит, — заявка из-за этого не теряется. Сессии и правке существующей записи — отказ.

export type OwnerErrorCode = 'OWNER_NOT_MEMBER'

/** Значение `ownerId` из тела запроса: undefined — поля нет, null — снять; не годится — false. */
export function readOwnerId(value: unknown): string | null | undefined | false {
  if (value === undefined || value === null) return value
  return isUserId(value) ? value : false
}

/**
 * Владелец новой записи: переданный `requested`; без поля — `actorId` (сессия) или null (ключ
 * API, у него actorId null).
 */
export function defaultOwner(
  requested: string | null | undefined,
  actorId: string | null,
): string | null {
  return requested === undefined ? actorId : requested
}

/**
 * Проверка владельца `requested` вместо `current` (undefined — запись создаётся). Тот же, что
 * был, проходит без проверки, как у ответственного сделки: отключённый после назначения
 * владелец не мешает правке других полей. Иначе null — снять, id — действующий участник
 * проекта транзакции `db` (project_member под row-level security: участник другого проекта
 * не найдётся).
 */
export async function checkOwner(
  db: Kysely<Database>,
  requested: string | null,
  current: string | null | undefined,
): Promise<Outcome<string | null, OwnerErrorCode>> {
  if (requested === current || requested === null) return ok(requested)
  const member = await db
    .selectFrom('project_member')
    .select('user_id')
    .where('user_id', '=', requested)
    .where('disabled_at', 'is', null)
    .executeTakeFirst()
  return member ? ok(requested) : refuse(422, 'OWNER_NOT_MEMBER')
}

/** Предупреждение ответа о созданной записи; нет — всё как в запросе. */
export interface OwnerWarnings {
  warnings?: ['OWNER_DISABLED']
}

/** Владелец новой записи и предупреждение о нём. */
export interface NewOwner extends OwnerWarnings {
  ownerId: string | null
}

/**
 * Владелец или ответственный новой записи по итогу проверки `owner`. Ключ API (`actorId` null) назвал
 * отключённого `requested` — запись без него и предупреждение: заявка не теряется.
 */
export async function newOwner<E extends { ok: false; code: string }>(
  db: Kysely<Database>,
  owner: { ok: true; value: string | null } | E,
  requested: string | null | undefined,
  actorId: string | null,
): Promise<{ ok: true; value: NewOwner } | E> {
  if (owner.ok) return ok({ ownerId: owner.value })
  const disabled =
    owner.code === 'OWNER_NOT_MEMBER' &&
    actorId === null &&
    !!requested &&
    (await isDisabledMember(db, requested))
  return disabled ? ok({ ownerId: null, warnings: ['OWNER_DISABLED'] }) : owner
}

/** Владелец новой записи: `requested` из запроса автора `actorId` (null — ключ API). */
export async function checkNewOwner(
  db: Kysely<Database>,
  requested: string | null | undefined,
  actorId: string | null,
): Promise<Outcome<NewOwner, OwnerErrorCode>> {
  const owner = await checkOwner(db, defaultOwner(requested, actorId), undefined)
  return newOwner(db, owner, requested, actorId)
}
