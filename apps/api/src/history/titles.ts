import { can, FIELD_ENTITY_RESOURCE, type UndoRowTrash } from '@alpi/shared'
import type { Ctx } from '../contacts/http.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { shownName } from '../contacts/shown-name.ts'
import { dealColumns, dealInScope } from '../deals/scope.ts'
import { fieldVisible } from '../fields/access.ts'
import { requestAccess } from '../middleware/permissions.ts'
import { requestViewer } from '../roles/scope.ts'
import { taskReadPredicate } from '../tasks/scope.ts'
import { attachedTask } from '../trash/attached.ts'
import { selectListValues, VALUE_LISTS } from '../value-lists/value-lists.ts'

// Названия записей строк отчёта отката (тикет crm-build/16) и записей с ошибкой массовой операции
// (тикет crm-tasks/17): сделка — название, контакт — имя и фамилия, организация — название, задача —
// тема. Название получает только запись, которую автор запроса
// видит сам, по тем же правилам, что корзина (trash/routes.ts): право «смотреть» её часть
// системы и охват чтения; слитая сделка и слитый контакт скрыты. Запись в корзине в охвате —
// с названием, но телефон или email в имени контакта из корзины закрыт, как в списке сделок
// (contacts/shown-name.ts, тикет crm-integrations-api/29). Удалённая окончательно, вне охвата и
// другие виды записей (заметка, файл, товар сделки) — без названия: клиент показывает начало id,
// и отчёт чужого отката (его видит администратор) не выдаёт больше, чем карточки.
// Справочники (тикет crm-integrations-api/31): товар — с правом «товары: смотреть», метка — «сделки:
// смотреть», вариант списка — если роль видит сущность и группу его поля, результат задачи и язык
// контакта (тикет crm-tasks/19) — с правом «задачи: смотреть» и «контакты: смотреть».
// Те же названия — у связей задач (`GET /v1/tasks?include=names`, тикет crm-build/24), но только
// живых записей (`live`): карточка записи из корзины отвечает 404, и имени у неё нет ни у кого.

/** Ключ записи в карте названий. */
export const titleKey = (entityType: string, entityId: string) => `${entityType}:${entityId}`

/**
 * Какие из записей `refs` сейчас в корзине (тикет crm-history/16): только те, что автор запроса видит, —
 * у них есть название в `titles`; заметку и файл — если видит запись, к которой они прикреплены.
 */
export async function recordsInTrash(
  c: Ctx,
  refs: readonly { entityType: string; entityId: string }[],
  titles: ReadonlyMap<string, string>,
): Promise<Map<string, UndoRowTrash>> {
  const found = new Map<string, UndoRowTrash>()
  const idsOf = (type: string) =>
    refs.flatMap((ref) => (ref.entityType === type ? [ref.entityId] : []))
  for (const type of ['deal', 'contact', 'organization', 'task'] as const) {
    const ids = idsOf(type).filter((id) => titles.has(titleKey(type, id)))
    if (ids.length === 0) continue
    const rows = await c
      .get('db')
      .selectFrom(type)
      .select('id')
      .where('id', 'in', ids)
      .where('deleted_at', 'is not', null)
      .execute()
    for (const row of rows) found.set(titleKey(type, row.id), { parent: null })
  }
  const attached: { key: string; parent: { entityType: string; entityId: string } }[] = []
  for (const type of ['note', 'file'] as const) {
    const ids = idsOf(type)
    if (ids.length === 0) continue
    // Столбцы у note и file одинаковые: тип запроса — по note.
    const rows = await c
      .get('db')
      .selectFrom(type as 'note')
      .select(['id', 'deal_id', 'contact_id', 'organization_id'])
      .select(attachedTask(type))
      .where('id', 'in', ids)
      .where('deleted_at', 'is not', null)
      .execute()
    for (const row of rows) {
      const parents = {
        deal: row.deal_id,
        contact: row.contact_id,
        organization: row.organization_id,
        task: row.task_id,
      }
      for (const [entityType, entityId] of Object.entries(parents)) {
        if (entityId !== null) {
          attached.push({ key: titleKey(type, row.id), parent: { entityType, entityId } })
        }
      }
    }
  }
  const parentTitles = await recordTitles(
    c,
    attached.map(({ parent }) => parent),
  )
  for (const { key, parent } of attached) {
    const title = parentTitles.get(titleKey(parent.entityType, parent.entityId))
    if (title !== undefined) found.set(key, { parent: { ...parent, title } })
  }
  return found
}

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
  const tasks = idsOf('task')
  const products = idsOf('product')
  const labels = idsOf('deal_label')
  const options = idsOf('field_option')
  const values = Object.values(VALUE_LISTS).map((list) => ({ ...list, ids: idsOf(list.table) }))
  const lists = [
    deals,
    contacts,
    organizations,
    tasks,
    products,
    labels,
    options,
    ...values.map(({ ids }) => ids),
  ]
  if (lists.every((ids) => ids.length === 0)) return titles
  const access = await requestAccess(c)
  if (!access) return titles
  const { permissions } = access
  const db = c.get('db')
  const viewer = await requestViewer(db, c.get('actor'), permissions.pipelines)
  const rows: { id: string; title: string }[] = []

  if (deals.length > 0 && can(permissions, 'deals', 'view')) {
    rows.push(
      ...(
        await db
          .selectFrom('deal')
          .select(['id', 'title'])
          .where('id', 'in', deals)
          .$if(!includeMerged, (qb) => qb.where('merged_into_id', 'is', null))
          .where(dealInScope(dealColumns(), permissions.scopes.deals.read, viewer))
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
  if (tasks.length > 0) {
    rows.push(
      ...(
        await db
          .selectFrom('task')
          .select(['id', 'subject'])
          .where('id', 'in', tasks)
          .where(taskReadPredicate({ permissions, viewer }))
          .$if(live, (qb) => qb.where('deleted_at', 'is', null))
          .execute()
      ).map((row) => ({ id: titleKey('task', row.id), title: row.subject })),
    )
  }
  if (products.length > 0 && can(permissions, 'products', 'view')) {
    const found = await db
      .selectFrom('product')
      .select(['id', 'name'])
      .where('id', 'in', products)
      .execute()
    rows.push(...found.map((row) => ({ id: titleKey('product', row.id), title: row.name })))
  }
  if (labels.length > 0 && can(permissions, 'deals', 'view')) {
    const found = await db
      .selectFrom('deal_label')
      .select(['id', 'name'])
      .where('id', 'in', labels)
      .execute()
    rows.push(...found.map((row) => ({ id: titleKey('deal_label', row.id), title: row.name })))
  }
  if (options.length > 0) {
    const found = await db
      .selectFrom('field_option as o')
      .innerJoin('field_definition as f', 'f.id', 'o.field_id')
      .select(['o.id', 'o.name_uk', 'f.entity', 'f.group_id'])
      .where('o.id', 'in', options)
      .execute()
    for (const { id, name_uk, entity, group_id } of found) {
      const visible =
        can(permissions, FIELD_ENTITY_RESOURCE[entity], 'view') &&
        fieldVisible(permissions, { groupId: group_id, entity })
      if (visible) rows.push({ id: titleKey('field_option', id), title: name_uk })
    }
  }
  for (const { table, resource, ids } of values) {
    if (ids.length === 0 || !can(permissions, resource, 'view')) continue
    const found = await selectListValues(db, table).where('id', 'in', ids).execute()
    rows.push(...found.map((row) => ({ id: titleKey(table, row.id), title: row.name_uk })))
  }
  for (const row of rows) if (row.title.trim() !== '') titles.set(row.id, row.title)
  return titles
}
