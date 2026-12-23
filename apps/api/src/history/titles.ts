import { can } from '@alpi/shared'
import { sql } from 'kysely'
import type { Ctx } from '../contacts/http.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { shownName } from '../contacts/shown-name.ts'
import { dealInScope } from '../deals/scope.ts'
import { requestAccess } from '../middleware/permissions.ts'
import { requestViewer } from '../roles/scope.ts'

// Названия записей строк отчёта отката (тикет crm-build/16): сделка — название, контакт — имя
// и фамилия, организация — название. Название получает только запись, которую автор запроса
// видит сам, по тем же правилам, что корзина (trash/routes.ts): право «смотреть» её часть
// системы и охват чтения; слитая сделка и слитый контакт скрыты. Запись в корзине в охвате —
// с названием, но телефон или email в имени контакта из корзины закрыт, как в списке сделок
// (contacts/shown-name.ts, тикет crm-integrations-api/29). Удалённая окончательно, вне охвата и
// другие виды записей (заметка, файл, товар сделки) — без названия: клиент показывает начало id,
// и отчёт чужого отката (его видит администратор) не выдаёт больше, чем карточки.
// Те же названия — у связей задач (`GET /v1/tasks?include=names`, тикет crm-build/24), но только
// живых записей (`live`): карточка записи из корзины отвечает 404, и имени у неё нет ни у кого.

/** Ключ записи в карте названий. */
export const titleKey = (entityType: string, entityId: string) => `${entityType}:${entityId}`

/**
 * Названия записей `refs`, видимых автору запроса: ключ titleKey → название. `includeMerged` — и
 * слитых в том же охвате: их называет журнал слияний (audit/routes.ts, тикет crm-pipedrive-look/87).
 */
export async function recordTitles(
  c: Ctx,
  refs: readonly { entityType: string; entityId: string }[],
  { includeMerged = false, live = false }: { includeMerged?: boolean; live?: boolean } = {},
): Promise<Map<string, string>> {
  const titles = new Map<string, string>()
  const idsOf = (type: string) => [
    ...new Set(refs.filter((ref) => ref.entityType === type).map((ref) => ref.entityId)),
  ]
  const deals = idsOf('deal')
  const contacts = idsOf('contact')
  const organizations = idsOf('organization')
  if (deals.length + contacts.length + organizations.length === 0) return titles
  const access = await requestAccess(c)
  if (!access) return titles
  const { permissions } = access
  const db = c.get('db')
  const viewer = await requestViewer(db, c.get('actor'))
  const rows: { id: string; title: string }[] = []

  if (deals.length > 0 && can(permissions, 'deals', 'view')) {
    rows.push(
      ...(
        await db
          .selectFrom('deal')
          .select(['id', 'title'])
          .where('id', 'in', deals)
          .$if(!includeMerged, (qb) => qb.where('merged_into_id', 'is', null))
          .where(dealInScope(sql.ref('deal.owner_id'), permissions.scopes.deals.read, viewer))
          .$if(live, (qb) => qb.where('deleted_at', 'is', null))
          .execute()
      ).map((row) => ({ id: titleKey('deal', row.id), title: row.title })),
    )
  }
  if (contacts.length > 0 && can(permissions, 'contacts', 'view')) {
    rows.push(
      ...(
        await db
          .selectFrom('contact')
          .select(['id', 'first_name', 'last_name', 'deleted_at'])
          .where('id', 'in', contacts)
          .where((eb) =>
            contactScopePredicate(eb, permissions.scopes.contacts.read, viewer, undefined, {
              includeMerged,
            }),
          )
          .$if(live, (qb) => qb.where('deleted_at', 'is', null))
          .execute()
      ).map((row) => ({ id: titleKey('contact', row.id), title: shownName(row) })),
    )
  }
  if (organizations.length > 0 && can(permissions, 'organizations', 'view')) {
    rows.push(
      ...(
        await db
          .selectFrom('organization')
          .select(['id', 'name'])
          .where('id', 'in', organizations)
          .$if(live, (qb) => qb.where('deleted_at', 'is', null))
          .execute()
      ).map((row) => ({ id: titleKey('organization', row.id), title: row.name })),
    )
  }
  for (const row of rows) if (row.title.trim() !== '') titles.set(row.id, row.title)
  return titles
}
