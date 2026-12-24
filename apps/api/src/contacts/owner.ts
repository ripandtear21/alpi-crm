import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import { isDisabledMember } from '../members/active-member.ts'
import { type Outcome, ok, refuse } from './http.ts'

// Владелец контакта и организации (тикет crm-pipedrive-look/46; GLOSSARY.md — «Владелец
// контакта», «Владелец организации»): менеджер, за которым числится запись, как «Владелец»
// персоны и организации в Pipedrive. На охват видимости не влияет.
//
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

/** Наибольшая длина id пользователя (как у ответственного сделки, deals/deals.ts). */
const MAX_USER_ID = 100

/** Значение `ownerId` из тела запроса: undefined — поля нет, null — снять; не годится — false. */
export function readOwnerId(value: unknown): string | null | undefined | false {
  if (value === undefined || value === null) return value
  return typeof value === 'string' && value !== '' && value.length <= MAX_USER_ID ? value : false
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

export const WITHOUT_DISABLED_OWNER: NewOwner = { ownerId: null, warnings: ['OWNER_DISABLED'] }

/** Владелец новой записи: `requested` из запроса автора `actorId` (null — ключ API). */
export async function checkNewOwner(
  db: Kysely<Database>,
  requested: string | null | undefined,
  actorId: string | null,
): Promise<Outcome<NewOwner, OwnerErrorCode>> {
  const owner = await checkOwner(db, defaultOwner(requested, actorId), undefined)
  if (owner.ok) return ok({ ownerId: owner.value })
  return actorId === null && requested && (await isDisabledMember(db, requested))
    ? ok(WITHOUT_DISABLED_OWNER)
    : owner
}
