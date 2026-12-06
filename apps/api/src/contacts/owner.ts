import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import type { Outcome } from './http.ts'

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

export type OwnerErrorCode = 'OWNER_NOT_MEMBER'

/** Значение `ownerId` из тела запроса: undefined — поля нет, null — снять; иначе — отказ. */
export function readOwnerId(value: unknown): string | null | undefined | false {
  void value
  throw new Error('не реализовано: тикет crm-pipedrive-look/46')
}

/**
 * Владелец новой записи: переданный `requested`; без поля — `actorId` (сессия) или null (ключ
 * API, у него actorId null).
 */
export function defaultOwner(
  requested: string | null | undefined,
  actorId: string | null,
): string | null {
  void requested
  void actorId
  throw new Error('не реализовано: тикет crm-pipedrive-look/46')
}

/** Проверка владельца: null — снять; иначе — действующий участник проекта транзакции `db`. */
export async function checkOwner(
  db: Kysely<Database>,
  ownerId: string | null,
): Promise<Outcome<string | null, OwnerErrorCode>> {
  void db
  void ownerId
  throw new Error('не реализовано: тикет crm-pipedrive-look/46')
}
