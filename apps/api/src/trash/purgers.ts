import type { Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import { recordChanges } from '../change-log/record.ts'
import { purgeDealsLeft } from '../deals/dependents.ts'
import { lockDealChains } from '../deals/store.ts'
import { PIPEDRIVE_SOURCE } from '../pipedrive-sync/links.ts'
import type { FileStorage } from '../storage/storage.ts'
import type { TrashPurger, TrashRegistry } from './purge.ts'

// Окончательное удаление сделок, контактов и организаций из корзины через 30 дней (тикет
// crm-deals/12, реестр тикета 04 — purge.ts). Удаляет функция базы purge_from_trash вместе с
// историей записи «было → стало»: у роли приложения нет DELETE на эти таблицы. Порядок в
// реестре важен: сначала сделки (они ссылаются на контакт), потом контакты, потом
// организации. Ни одна живая запись не меняется (ADR 0003), кроме связи контакта с
// окончательно удалённой организацией — её обнуляет внешний ключ, а здесь она пишется в
// историю контакта, как при удалении из корзины вручную.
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
    // Основные контакты в корзине — до сделок: ручное «стереть» такого контакта держит его и
    // ждёт его сделки, а очистка контактов ниже в той же транзакции возьмёт его после них.
    await trx
      .selectFrom('contact')
      .select('contact.id')
      .where('contact.deleted_at', 'is not', null)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('deal')
            .select('deal.id')
            .whereRef('deal.primary_contact_id', '=', 'contact.id')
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
    // Контакт, на который ещё ссылается сделка как на основной (сделку удалили позже или
    // восстановили), ждёт: сделка без основного контакта невозможна. Скрытые сделки контакта
    // (слитые в другие, тикет crm-intake/02) не ждут: из корзины они не возвращаются и
    // стираются вместе с контактом, как при окончательном удалении вручную
    // (deals/dependents.ts), — иначе такой контакт лежал бы в корзине вечно.
    const rows = await trx
      .selectFrom('contact')
      .select('contact.id')
      .where('contact.deleted_at', '<', cutoff)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('deal')
              .select('deal.id')
              .whereRef('deal.primary_contact_id', '=', 'contact.id')
              .where('deal.merged_into_id', 'is', null),
          ),
        ),
      )
      .orderBy('contact.id')
      .execute()
    const ids = rows.map((row) => row.id)
    if (ids.length === 0) return 0
    // Контакты — до их скрытых сделок (порядок выше). Без условия «в корзине»: контакт,
    // восстановленный, пока ждали, не стирает purge_from_trash (CL001), как и раньше.
    await lockContacts(trx, ids)
    // Скрытые сделки блокируются по id, как в deals/dependents.ts; каждая уносит и слитые в
    // неё, так что сделку, которую уже унесла другая, второй раз не стирать (purgeDealsLeft).
    const hidden = await trx
      .selectFrom('deal')
      .select('id')
      .where('primary_contact_id', 'in', ids)
      .where('merged_into_id', 'is not', null)
      .orderBy('id')
      .forUpdate()
      .execute()
    await purgeDealsLeft(
      trx,
      hidden.map((row) => row.id),
    )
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
 * Значения Pipedrive, которым нет места в CRM (`pipedrive_unmapped`: телефоны, email, имена,
 * пользовательские поля — тикеты crm-pipedrive-sync/08, 09, 11), окончательно стёртых записей
 * типов `types` (тикет crm-pipedrive-sync/28). Строка ключена (тип, id Pipedrive); запись CRM
 * за ней — по ссылке Pipedrive (`external_link`) того же типа в проекте. Ссылка после стирания
 * записи остаётся (её держит синхронизация: pipedrive-sync/contacts.ts, trashLinked), так что
 * стёртая запись — это ссылка, у которой записи уже нет. Ссылка, переведённая объединением на
 * другую живую копию (relink, mergeLinked), ведёт на живую запись — её строка остаётся. Тип —
 * имя таблицы записи (`external_link.entity_type`, как в SOURCE_TIMES миграции 0059).
 *
 * Один крючок на весь реестр, последним: в той же транзакции проекта (withProject, RLS), после
 * всех purger — и записей, которые стёр не свой purger (скрытые сделки уходят с контактом).
 * Строки записей, стёртых вручную («стереть» в корзине) или до этого тикета, уходят при
 * ближайшей очистке.
 */
function pipedriveUnmappedPurger(types: readonly string[]): TrashPurger {
  return {
    async purgeExpired(trx) {
      let deleted = 0
      for (const type of types) {
        const { rows } = await sql<{ id: string }>`
          delete from pipedrive_unmapped u
          using external_link l
          where u.entity_type = ${type}
            and l.project_id = u.project_id
            and l.entity_type = u.entity_type
            and l.source = ${PIPEDRIVE_SOURCE}
            and l.external_id = u.entity_id
            and not exists (select from ${sql.table(type)} r where r.id::text = l.entity_id)
          returning u.id
        `.execute(trx)
        deleted += rows.length
      }
      return deleted
    },
  }
}

/** Реестр из `purgers` и крючка pipedrive_unmapped по их типам — последним. */
function withPipedriveUnmapped(purgers: ReadonlyArray<[string, TrashPurger]>): TrashRegistry {
  const types = purgers.map(([type]) => type)
  return new Map([...purgers, [PIPEDRIVE_UNMAPPED_PURGE, pipedriveUnmappedPurger(types)]])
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
