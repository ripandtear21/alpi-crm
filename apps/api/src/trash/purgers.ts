import { afterCommit, type Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import { recordChanges } from '../change-log/record.ts'
import { detachContact } from '../deals/dependents.ts'
import { lockDealChains } from '../deals/store.ts'
import { removeOrphanObjects } from '../files/orphans.ts'
import { inSavepoint, sqlState } from '../roles/roles.ts'
import type { FileStorage } from '../storage/storage.ts'
import type { PurgeFailed, TrashPurger, TrashRegistry } from './purge.ts'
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
//
// Стирается только то, что просрочено у уже заблокированной строки (тикет crm-deals/27): пока
// очистка ждала, запись могли восстановить или удалить заново — тогда её 30 дней начались снова.

/** SQLSTATE purge_from_trash: записи нет в корзине текущего проекта (migrations/0009). */
const NOT_IN_TRASH = 'CL001'

/**
 * Блокирует по id просроченные записи `table`. После ожидания блокировки база проверяет условие
 * «просрочена» заново, по новой строке: восстановленной и удалённой заново записи в ответе нет.
 */
function lockExpired(
  trx: Transaction<Database>,
  table: 'note' | 'file' | 'task' | 'contact' | 'organization',
  cutoff: Date,
): Promise<{ id: string; project_id: string }[]> {
  return trx
    .selectFrom(table)
    .select(['id', 'project_id'])
    .where('deleted_at', '<', cutoff)
    .orderBy('id')
    .forUpdate()
    .execute()
}

/**
 * Стирает записи `records` по одной, каждую в своей точке сохранения: ошибка откатывает только её
 * изменения. Записи уже нет в корзине (CL001) — пропуск, другая ошибка — в `failed`. `purge`
 * возвращает, сколько записей стёр.
 */
async function purgeEach<T extends { id: string }>(
  trx: Transaction<Database>,
  records: readonly T[],
  failed: PurgeFailed | undefined,
  purge: (record: T) => Promise<number>,
): Promise<number> {
  let purged = 0
  for (const record of records) {
    try {
      purged += await inSavepoint(trx, () => purge(record))
    } catch (error) {
      if (sqlState(error) === NOT_IN_TRASH) continue
      if (!failed) throw error
      failed(record.id, error)
    }
  }
  return purged
}

async function purgeRecord(
  trx: Transaction<Database>,
  type: 'deal' | 'contact' | 'organization',
  id: string,
): Promise<void> {
  await sql`select purge_from_trash(${type}, ${id}::uuid)`.execute(trx)
}

/** Контакты `ids` со всеми слитыми в них по цепочке: id → он сам и его цепочка. */
async function contactChains(
  trx: Transaction<Database>,
  ids: readonly string[],
): Promise<Map<string, string[]>> {
  const { rows } = await sql<{ root: string; id: string }>`
    with recursive chain(root, id) as (
      select c.id, c.id from contact c where c.id = any (${ids}::uuid[])
      union
      select chain.root, c.id from contact c join chain on c.merged_into_id = chain.id
    )
    select root, id from chain
  `.execute(trx)
  const chains = new Map<string, string[]>()
  for (const { root, id } of rows) chains.set(root, [...(chains.get(root) ?? []), id])
  return chains
}

export const DEAL_PURGER: TrashPurger = {
  async purgeExpired(trx, cutoff, failed) {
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
    // Сделки со слитыми в них — одним списком по id, как у отката слияния сделок (lockDeals):
    // purge_from_trash стирает цепочку и строки её слияний.
    const locked = await lockDealChains(
      trx,
      rows.map((row) => row.id),
    )
    // Отметка — у заблокированной строки: пока ждали, сделку могли восстановить (crm-deals/27).
    const expired = locked.filter(
      (row) => row.merged_into_id === null && row.deleted_at !== null && row.deleted_at < cutoff,
    )
    return purgeEach(trx, expired, failed, async ({ id }) => {
      await purgeRecord(trx, 'deal', id)
      return 1
    })
  },
}

export const CONTACT_PURGER: TrashPurger = {
  async purgeExpired(trx, cutoff, failed) {
    // Сделки контакт в корзине не держат (тикет crm-deals/20): те, где он ещё основной
    // (удалённые позже, слитые в другие), остаются без контакта. Прежнее «контакт ждёт свои сделки,
    // скрытые стираются с ним» — отменено 2026-12-24, 13.0.5, тикет crm-deals/20.
    //
    // Контакты — до их сделок (порядок выше). Восстановленный, стёртый вручную и получивший от
    // отката слияния новые 30 дней (merge/contacts.ts; тикет crm-pipedrive-look/82) сюда не входит.
    const expired = await lockExpired(trx, 'contact', cutoff)
    if (expired.length === 0) return 0
    // Контакт уносит слитые в него (purge_from_trash), а они бывают просрочены и сами: их удалила
    // синхронизация с Pipedrive (тикет crm-deals/27).
    const chains = await contactChains(
      trx,
      expired.map((row) => row.id),
    )
    const ids = [...new Set([...chains.values()].flat())]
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
    const expiredIds = new Set(expired.map((row) => row.id))
    const gone = new Set<string>()
    return purgeEach(trx, expired, failed, async (contact) => {
      // Уже стёрт вместе с контактом, в который слит.
      if (gone.has(contact.id)) return 0
      const chain = (chains.get(contact.id) ?? []).filter((id) => !gone.has(id))
      for (const id of chain) {
        await detachContact(
          { db: trx, projectId: contact.project_id, actorId: null },
          id,
          deals.filter((deal) => deal.primary_contact_id === id).map((deal) => deal.id),
        )
      }
      await purgeRecord(trx, 'contact', contact.id)
      for (const id of chain) gone.add(id)
      return chain.filter((id) => expiredIds.has(id)).length
    })
  },
}

export const ORGANIZATION_PURGER: TrashPurger = {
  async purgeExpired(trx, cutoff, failed) {
    const expired = await lockExpired(trx, 'organization', cutoff)
    return purgeEach(trx, expired, failed, async (organization) => {
      const linked = await trx
        .selectFrom('contact')
        .select('id')
        .where('organization_id', '=', organization.id)
        .orderBy('id')
        .forUpdate()
        .execute()
      for (const contact of linked) {
        await recordChanges(
          { db: trx, projectId: organization.project_id, actorId: null },
          { type: 'contact', id: contact.id },
          [{ field: 'organizationId', before: organization.id, after: null }],
        )
      }
      await purgeRecord(trx, 'organization', organization.id)
      return 1
    })
  },
}

/** Очистка таблицы, строки которой стираются обычным DELETE роли приложения. */
function rowPurger(table: 'note' | 'task'): TrashPurger {
  return {
    async purgeExpired(trx, cutoff, failed) {
      return purgeEach(trx, await lockExpired(trx, table, cutoff), failed, async ({ id }) => {
        await trx.deleteFrom(table).where('id', '=', id).execute()
        return 1
      })
    },
  }
}

/** Заметки в корзине (тикет crm-history/02): строки стираются обычным DELETE роли приложения. */
export const NOTE_PURGER: TrashPurger = rowPurger('note')

/**
 * Файлы в корзине (тикет crm-history/02): строка и объект в хранилище `storage`. После фиксации —
 * уборка объектов без строки `file` (тикет crm-deals/27, files/orphans.ts).
 */
export function filePurger(storage: FileStorage): TrashPurger {
  return {
    async purgeExpired(trx, cutoff, failed) {
      return purgeEach(trx, await lockExpired(trx, 'file', cutoff), failed, async ({ id }) => {
        const { storage_key } = await trx
          .deleteFrom('file')
          .where('id', '=', id)
          .returning('storage_key')
          .executeTakeFirstOrThrow()
        // После фиксации, как у files.ts, deleteFile: очистка откатится — файлы останутся целыми.
        afterCommit(trx, () => storage.delete(storage_key))
        return 1
      })
    },
    sweep: (db, projectId, cutoff, failed) =>
      removeOrphanObjects(db, storage, projectId, cutoff, failed),
  }
}

/**
 * Задачи в корзине (тикет crm-tasks/04): строки стираются обычным DELETE роли приложения, люди
 * задачи — каскадом, история — триггером task_history_purge (migrations/0036_tasks.ts).
 */
export const TASK_PURGER: TrashPurger = rowPurger('task')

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
 * объектом хранилища. Каскад от окончательно удалённой записи объекты не трогает
 * (migrations/0012): их после фиксации убирает уборка объектов без строки (filePurger, sweep).
 */
export function trashPurgers(storage: FileStorage): TrashRegistry {
  return withPipedriveUnmapped([
    ['note', NOTE_PURGER],
    ['file', filePurger(storage)],
    ...RECORD_PURGERS,
  ])
}
