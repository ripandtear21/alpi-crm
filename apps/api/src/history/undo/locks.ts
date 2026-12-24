import type { Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import { lockContactKeys } from '../../contacts/contacts.ts'
import { lockReturningTasks } from '../../tasks/deal-transfer.ts'
import { currentProject, type RecordRef } from './engine.ts'

// Блокировки порции отката до первой её записи (тикеты crm-history/15, 16). Порядок один на все пути:
// телефоны и email → организация → контакт → сделка → участник → задача, несколько строк — по id.
//
// - Телефоны и email — раньше строки контакта, как при его правке и в приёме регистраций
//   (contacts/contacts.ts, lockContactKeys): иначе две проверки «такой email уже есть» разошлись бы.
// - Организация — раньше контакта, как при её окончательном удалении (organizations.ts,
//   purgeOrganization: организация, потом её контакты, потом сделки). Блокировка FOR NO KEY UPDATE:
//   удалить организацию или убрать её в корзину нельзя, а правка контакта или сделки, которая на неё
//   ссылается (внешний ключ берёт FOR KEY SHARE уже после своей строки), её не ждёт — встречного
//   порядка нет.
// - Контакты — раньше сделок: откат идёт от сделок к контактам, а слияние, корзина контакта и правка
//   сделки блокируют контакт раньше сделки (deals/store.ts, lockDeals). Контакты одной группы, между
//   которыми ключ перенёс номер (units.ts), блокируются все сразу, даже из разных порций.
// - Сделки (и сделки строк товаров, заметок и файлов порции; тикет crm-build/25), участники, которым
//   вернутся записи порции, и задачи — те, что вернутся со сделками, и свои (тикет crm-build/28), —
//   tasks/deal-transfer.ts.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Прежние значения поля `field` записей `ids` в отменяемых операциях отката `undoId`. */
async function previousValues(
  trx: Transaction<Database>,
  undoId: string,
  entityType: string,
  field: string,
  ids: readonly string[],
): Promise<unknown[]> {
  if (ids.length === 0) return []
  const { rows } = await sql<{ before: unknown }>`
    select c.before from change_log c
    join history_operation o on o.id = c.operation_id and o.undone_by = ${undoId}
    where c.entity_type = ${entityType} and c.field = ${field}
      and c.entity_id = any(${[...ids]}::uuid[]) and c.source is null
  `.execute(trx)
  return rows.map((row) => row.before)
}

const strings = (values: readonly unknown[]) => [
  ...new Set(values.flat().filter((value) => typeof value === 'string')),
]

/**
 * Все сделки порции (тикет crm-build/25): её записи и сделки её строк товаров, заметок и файлов.
 * Вложения идут в порядке своих id, и `apply` брал бы их сделки вразнобой.
 */
async function portionDeals(trx: Transaction<Database>, refs: readonly RecordRef[]) {
  const idsOf = (type: string) =>
    refs.filter((ref) => ref.entityType === type).map((ref) => ref.entityId)
  const { rows } = await sql<{ id: string }>`
    select deal_id as id from deal_product where id = any(${idsOf('deal_product')}::uuid[])
    union select deal_id from note where id = any(${idsOf('note')}::uuid[]) and deal_id is not null
    union select deal_id from file where id = any(${idsOf('file')}::uuid[]) and deal_id is not null
  `.execute(trx)
  return [...new Set([...idsOf('deal'), ...rows.map((row) => row.id)])]
}

/** Блокирует всё, что откат `undoId` поменяет или проверит в записях порции `refs`. */
export async function lockPortion(
  trx: Transaction<Database>,
  undoId: string,
  refs: readonly RecordRef[],
): Promise<void> {
  const idsOf = (type: string) => refs.flatMap((r) => (r.entityType === type ? [r.entityId] : []))
  const own = idsOf('contact')
  const deals = idsOf('deal')

  const phones = strings(await previousValues(trx, undoId, 'contact', 'phones', own))
  const emails = strings(await previousValues(trx, undoId, 'contact', 'emails', own))
  if (phones.length + emails.length > 0) {
    await lockContactKeys({ db: trx, projectId: await currentProject(trx) }, phones, emails)
  }

  const organizations = [
    ...idsOf('organization'),
    ...strings(await previousValues(trx, undoId, 'deal', 'organizationId', deals)),
  ].filter((id) => UUID.test(id))
  if (organizations.length > 0) {
    await trx
      .selectFrom('organization')
      .select('id')
      .where('id', 'in', organizations)
      .orderBy('id')
      .forNoKeyUpdate()
      .execute()
  }
  // Вместе с контактами, которые вернутся основными в сделки порции (тикет crm-deals/20).
  const contacts = [
    ...own,
    ...strings(await previousValues(trx, undoId, 'deal', 'primaryContactId', deals)),
  ].filter((id) => UUID.test(id))
  if (contacts.length > 0) {
    await trx
      .selectFrom('contact')
      .select('id')
      .where('id', 'in', contacts)
      .orderBy('id')
      .forUpdate()
      .execute()
  }
  const tasks = idsOf('task')
  const owners = strings([
    ...(await previousValues(trx, undoId, 'contact', 'ownerId', contacts)),
    ...(await previousValues(trx, undoId, 'organization', 'ownerId', idsOf('organization'))),
    ...(await previousValues(trx, undoId, 'task', 'ownerId', tasks)),
  ])
  await lockReturningTasks(trx, undoId, await portionDeals(trx, refs), { owners, tasks })
}
