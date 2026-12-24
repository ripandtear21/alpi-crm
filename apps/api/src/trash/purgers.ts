import type { Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import { recordChanges } from '../change-log/record.ts'
import { detachContact } from '../deals/dependents.ts'
import { lockDealChains } from '../deals/store.ts'
import type { FileStorage } from '../storage/storage.ts'
import type { TrashPurger, TrashRegistry } from './purge.ts'
import { purgeOrphanUnmapped } from './unmapped.ts'

// Окончательное удаление сделок, контактов и организаций из корзины через 30 дней (тикет
// crm-deals/12, реестр тикета 04 — purge.ts). Удаляет функция базы purge_from_trash вместе с
// историей записи «было → стало»: у роли приложения нет DELETE на эти таблицы. Порядок в
// реестре важен: сначала сделки (они ссылаются на контакт), потом контакты, потом
// организации. Ни одна живая запись не меняется (ADR 0003), кроме связей с окончательно
// удалённой записью: контакта с организацией (её обнуляет внешний ключ) и сделки с основным
// контактом (тикет crm-deals/20) — обе пишутся в историю, как при удалении из корзины вручную.
//
// Заметки и файлы в корзине (тикет crm-history/02) стираются обычным DELETE роли приложения, файл —
// вместе с объектом хранилища; их функции — первыми в реестре (trashPurgers).
//
// Порядок блокировок (тикет crm-intake/12) — контакт, потом его сделки, как у окончательного
// удаления контакта вручную (contacts/contacts.ts, purgeContact: контакт FOR UPDATE, потом
// сделки — deals/dependents.ts): очистка, взявшая сделку раньше контакта, сцепилась бы с ним
// (40P01). Поэтому контакты в корзине блокируются до их сделок — и при очистке сделок
// (основные контакты в корзине), и при очистке контактов.

/** Блокирует FOR UPDATE контакты `ids` по id — до блокировки их сделок. */
async function lockContacts(trx: Transaction<Database>, ids: readonly string[]) {
  if (ids.length === 0) return
  await trx
    .selectFrom('contact')
    .select('id')
    .where('id', 'in', [...ids])
    .orderBy('id')
    .forUpdate()
    .execute()
}

async function purgeEach(
  trx: Transaction<Database>,
  type: 'deal' | 'contact' | 'organization',
  ids: readonly string[],
): Promise<number> {
  for (const id of ids) {
    await sql`select purge_from_trash(${type}, ${id}::uuid)`.execute(trx)
  }
  return ids.length
}

export const DEAL_PURGER: TrashPurger = {
  async purgeExpired(trx, cutoff) {
    // Основные контакты в корзине и контакты, которые сделка помнит (trashed_contact_id), — до
    // сделок: ручное «стереть» или «восстановить» такого контакта держит его и ждёт его сделки, а
    // очистка контактов ниже в той же транзакции возьмёт его после них.
    await trx
      .selectFrom('contact')
      .select('contact.id')
      .where('contact.deleted_at', 'is not', null)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('deal')
            .select('deal.id')
            .where((or) =>
              or.or([
                or('deal.primary_contact_id', '=', or.ref('contact.id')),
                or('deal.trashed_contact_id', '=', or.ref('contact.id')),
              ]),
            )
            .where('deal.deleted_at', '<', cutoff)
            .where('deal.merged_into_id', 'is', null),
        ),
      )
      .orderBy('contact.id')
      .forUpdate()
      .execute()
    const rows = await trx
      .selectFrom('deal')
      .select('id')
      .where('deleted_at', '<', cutoff)
      // Скрытые сделки уходят вместе с оставшейся (purge_from_trash, migrations/0026_merge.ts).
      .where('merged_into_id', 'is', null)
      .orderBy('id')
      .execute()
    const ids = rows.map((row) => row.id)
    // Сделки со слитыми в них — одним списком по id, как у отката слияния сделок (lockDeals):
    // purge_from_trash стирает цепочку и строки её слияний.
    await lockDealChains(trx, ids)
    return purgeEach(trx, 'deal', ids)
  },
}

export const CONTACT_PURGER: TrashPurger = {
  async purgeExpired(trx, cutoff) {
    // Сделки контакт в корзине не держат (тикет crm-deals/20): те, где он ещё основной
    // (удалённые позже, слитые в другие), остаются без контакта. Прежнее «контакт ждёт свои сделки,
    // скрытые стираются с ним» — отменено 2026-12-24, 13.0.5, тикет crm-deals/20.
    const rows = await trx
      .selectFrom('contact')
      .select('contact.id')
      .where('contact.deleted_at', '<', cutoff)
      .orderBy('contact.id')
      .execute()
    const found = rows.map((row) => row.id)
    if (found.length === 0) return 0
    // Контакты — до их сделок (порядок выше). Без условия «в корзине»: контакт,
    // восстановленный, пока ждали, не стирает purge_from_trash (CL001), как и раньше.
    await lockContacts(trx, found)
    // Пока ждали, откат слияния мог обновить отметку контакта (merge/contacts.ts; тикет
    // crm-pipedrive-look/82): его 30 дней начались заново, как и у его сделок.
    const locked = await trx
      .selectFrom('contact')
      .select(['id', 'project_id', 'deleted_at'])
      .where('id', 'in', found)
      .execute()
    const renewed = locked.filter((row) => row.deleted_at !== null && row.deleted_at >= cutoff)
    const ids = found.filter((id) => !renewed.some((row) => row.id === id))
    if (ids.length === 0) return 0
    // Сделки блокируются по id одним запросом, как в deals/dependents.ts (purge): и те, что
    // контакт помнят, — их обновит внешний ключ.
    const deals = await trx
      .selectFrom('deal')
      .select(['id', 'primary_contact_id'])
      .where((eb) =>
        eb.or([eb('primary_contact_id', 'in', ids), eb('trashed_contact_id', 'in', ids)]),
      )
      .orderBy('id')
      .forUpdate()
      .execute()
    for (const contact of locked) {
      if (!ids.includes(contact.id)) continue
      await detachContact(
        { db: trx, projectId: contact.project_id, actorId: null },
        contact.id,
        deals.filter((deal) => deal.primary_contact_id === contact.id).map((deal) => deal.id),
      )
    }
    return purgeEach(trx, 'contact', ids)
  },
}

export const ORGANIZATION_PURGER: TrashPurger = {
  async purgeExpired(trx, cutoff) {
    const rows = await trx
      .selectFrom('organization')
      .select(['id', 'project_id'])
      .where('deleted_at', '<', cutoff)
      .orderBy('id')
      .execute()
    for (const organization of rows) {
      const linked = await trx
        .selectFrom('contact')
        .select('id')
        .where('organization_id', '=', organization.id)
        .forUpdate()
        .execute()
      for (const contact of linked) {
        await recordChanges(
          { db: trx, projectId: organization.project_id, actorId: null },
          { type: 'contact', id: contact.id },
          [{ field: 'organizationId', before: organization.id, after: null }],
        )
      }
    }
    return purgeEach(
      trx,
      'organization',
      rows.map((row) => row.id),
    )
  },
}

/** Заметки в корзине (тикет crm-history/02): строки стираются обычным DELETE роли приложения. */
export const NOTE_PURGER: TrashPurger = {
  async purgeExpired(trx, cutoff) {
    const rows = await trx
      .deleteFrom('note')
      .where('deleted_at', '<', cutoff)
      .returning('id')
      .execute()
    return rows.length
  },
}

/** Файлы в корзине (тикет crm-history/02): строка и объект в хранилище `storage`. */
export function filePurger(storage: FileStorage): TrashPurger {
  return {
    async purgeExpired(trx, cutoff) {
      const rows = await trx
        .deleteFrom('file')
        .where('deleted_at', '<', cutoff)
        .returning('storage_key')
        .execute()
      // shortcut: объекты удаляются до фиксации транзакции очистки; если фиксация сорвётся,
      // файлы останутся в корзине без содержимого (вернуть такой — скачивание 500), а следующий
      // запуск сотрёт строки (удаление объекта повторять можно). Перенести на «после фиксации»,
      // когда у транзакции проекта (withProject) появится такой крючок — как у files.ts, deleteFile.
      for (const row of rows) await storage.delete(row.storage_key)
      return rows.length
    },
  }
}

/**
 * Задачи в корзине (тикет crm-tasks/04): строки стираются обычным DELETE роли приложения, люди
 * задачи — каскадом, история — триггером task_history_purge (migrations/0036_tasks.ts).
 */
export const TASK_PURGER: TrashPurger = {
  async purgeExpired(trx, cutoff) {
    const rows = await trx
      .deleteFrom('task')
      .where('deleted_at', '<', cutoff)
      .returning('id')
      .execute()
    return rows.length
  },
}

/** Ключ крючка pipedrive_unmapped в реестре корзины (последний, после всех записей). */
export const PIPEDRIVE_UNMAPPED_PURGE = 'pipedrive_unmapped'

/**
 * Реестр из `purgers` и крючка pipedrive_unmapped по их типам — последним (тикет
 * crm-pipedrive-sync/28; что стирает крючок — unmapped.ts, purgeOrphanUnmapped). Один крючок на
 * весь реестр: в той же транзакции проекта (withProject), после всех purger — и записей, которые
 * стёр не свой purger (слитые сделки уходят с оставшейся). Строки, оставшиеся от записей,
 * стёртых до этого тикета или мимо purgeFromTrash, уходят при ближайшей очистке.
 */
function withPipedriveUnmapped(purgers: ReadonlyArray<[string, TrashPurger]>): TrashRegistry {
  const types = purgers.map(([type]) => type)
  const hook: TrashPurger = { purgeExpired: (trx) => purgeOrphanUnmapped(trx, types) }
  return new Map([...purgers, [PIPEDRIVE_UNMAPPED_PURGE, hook]])
}

/**
 * Записи в корзине: задачи (раньше сделок: окончательно удалённая сделка уносит и свои задачи,
 * а здесь они считаются своим типом), потом сделки, контакты, организации — в этом порядке.
 */
const RECORD_PURGERS: ReadonlyArray<[string, TrashPurger]> = [
  ['task', TASK_PURGER],
  ['deal', DEAL_PURGER],
  ['contact', CONTACT_PURGER],
  ['organization', ORGANIZATION_PURGER],
]

/** Записи в корзине (RECORD_PURGERS) и крючок pipedrive_unmapped. */
export const TRASH_PURGERS: TrashRegistry = withPipedriveUnmapped(RECORD_PURGERS)

/**
 * Реестр корзины API: заметки и файлы (тикет crm-history/02), потом записи (RECORD_PURGERS),
 * потом крючок pipedrive_unmapped. Вложения — раньше записей: файл из корзины уходит вместе с
 * объектом хранилища, а каскад от окончательно удалённой записи объекты не трогает
 * (migrations/0012).
 */
export function trashPurgers(storage: FileStorage): TrashRegistry {
  return withPipedriveUnmapped([
    ['note', NOTE_PURGER],
    ['file', filePurger(storage)],
    ...RECORD_PURGERS,
  ])
}
