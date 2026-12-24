import { type Action, can, type Resource } from '@alpi/shared'
import { sql } from 'kysely'
import { type Ctx, type Outcome, ok, refuse, UUID } from '../contacts/http.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { dealAllowed, dealColumns, dealInScope } from '../deals/scope.ts'
import { requestViewer } from '../roles/scope.ts'

// Запись, к которой относятся заметки, файлы и лента (тикет crm-deals/07): сделка, контакт или
// организация. Права — права на саму запись: читать — право «смотреть» её часть системы и
// запись в охвате чтения; добавлять и менять — право «изменять» и запись в охвате изменения.
// Вне охвата чтения или в корзине — 404, как несуществующая; в охвате чтения, но не изменения —
// 403 (как у сделок и контактов). У организаций охвата нет.

export const ENTITY_TYPES = ['deal', 'contact', 'organization'] as const
export type EntityType = (typeof ENTITY_TYPES)[number]

/** Часть системы, права на которую — права на заметки, файлы и ленту записи. */
export const ENTITY_RESOURCE = {
  deal: 'deals',
  contact: 'contacts',
  organization: 'organizations',
} as const satisfies Record<EntityType, Resource>

/** Путь раздела в `/v1/...`. */
export const ENTITY_PATH = {
  deal: 'deals',
  contact: 'contacts',
  organization: 'organizations',
} as const satisfies Record<EntityType, string>

/** Столбец ссылки на запись в note и file. */
export const ENTITY_COLUMN = {
  deal: 'deal_id',
  contact: 'contact_id',
  organization: 'organization_id',
} as const satisfies Record<EntityType, string>

/** Раздел записи в описании API и её название в родительном падеже. */
export const ENTITY_TAG = {
  deal: 'Сделки',
  contact: 'Контакты',
  organization: 'Организации',
} as const satisfies Record<EntityType, string>
export const ENTITY_GENITIVE = {
  deal: 'сделки',
  contact: 'контакта',
  organization: 'организации',
} as const satisfies Record<EntityType, string>

const NOT_FOUND = {
  deal: 'DEAL_NOT_FOUND',
  contact: 'CONTACT_NOT_FOUND',
  organization: 'ORGANIZATION_NOT_FOUND',
} as const satisfies Record<EntityType, string>

export type EntityErrorCode = (typeof NOT_FOUND)[EntityType] | 'PERMISSION_DENIED'

/** Запись, доступ к которой проверен. */
export interface EntityRef {
  type: EntityType
  id: string
}

/** Значения ссылок note и file на запись `entity`: одна заполнена, остальные null. */
export function targetValues(entity: EntityRef) {
  return {
    deal_id: entity.type === 'deal' ? entity.id : null,
    contact_id: entity.type === 'contact' ? entity.id : null,
    organization_id: entity.type === 'organization' ? entity.id : null,
  }
}

/** Роль пользователя разрешает действие `action` с частью системы записей вида `type`. */
export function entityCan(c: Ctx, type: EntityType, action: Action): boolean {
  return can(c.get('access').permissions, ENTITY_RESOURCE[type], action)
}

/**
 * Запись `id` вида `type` для чтения (`need: 'read'`) или изменения (`'write'`). Право на действие
 * с частью системы проверяет requirePermission на маршруте; здесь — существование, корзина и
 * охват. `lock: false` — проверка изменения без блокировки строки сделки или контакта: загрузка
 * файла берёт её только перед записью строки файла, а не на весь поток тела (files.ts).
 */
export async function entityFor(
  c: Ctx,
  type: EntityType,
  id: string,
  need: 'read' | 'write',
  { lock = need === 'write' }: { lock?: boolean } = {},
): Promise<Outcome<EntityRef, EntityErrorCode>> {
  const notFound = refuse(404, NOT_FOUND[type])
  if (!UUID.test(id)) return notFound
  const db = c.get('db')
  const ref: EntityRef = { type, id: id.toLowerCase() }
  if (type === 'organization') {
    const row = await db
      .selectFrom('organization')
      .select('id')
      .where('id', '=', ref.id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    return row ? ok(ref) : notFound
  }
  // Автор запроса — участник или ключ API (тикет crm-api/04): сессии у ключа нет.
  const { permissions } = c.get('access')
  const viewer = await requestViewer(db, c.get('actor'), permissions.pipelines)
  if (type === 'deal') {
    const scope = permissions.scopes.deals
    // Слитая сделка скрыта (тикет crm-intake/02). Для изменения строка блокируется FOR NO KEY
    // UPDATE до конца транзакции. Одновременное слияние (FOR UPDATE обеих сделок) переносит
    // только то, что нашло при планировании, — заметка или файл, добавленные к второй сделке во
    // время слияния, ждут его и потом получают 404, а не остаются у скрытой сделки. Режим не
    // FOR SHARE: новая заметка или файл сделки сдвигает её updated_at триггером deal_touch
    // (тикет crm-filters/21, миграция 0040), которому нужна та же FOR NO KEY UPDATE. Две
    // записи к одной сделке под FOR SHARE обе ждали бы её друг у друга (40P01); так вторая ждёт
    // первую. Цена — правка и удаление заметок и файлов одной сделки идут по очереди.
    const query = db
      .selectFrom('deal')
      .select(['owner_id', 'pipeline_id'])
      .where('id', '=', ref.id)
      .where('deleted_at', 'is', null)
      .where('merged_into_id', 'is', null)
      .where(dealInScope(dealColumns(), scope.read, viewer))
    const row = await (lock ? query.forNoKeyUpdate() : query).executeTakeFirst()
    if (!row) return notFound
    if (need === 'write' && !dealAllowed(row, scope.write, viewer)) {
      return refuse(403, 'PERMISSION_DENIED')
    }
    return ok(ref)
  }
  const scope = permissions.scopes.contacts
  const contactIn = (contactScope: typeof scope.read, share = false) => {
    const query = db
      .selectFrom('contact')
      .select('id')
      .where('id', '=', ref.id)
      .where('deleted_at', 'is', null)
      .where((eb) => contactScopePredicate(eb, contactScope, viewer))
    return (share ? query.forShare() : query).executeTakeFirst()
  }
  // Слитый контакт скрыт (тикет crm-intake/01; contactScopePredicate). Для изменения строка
  // блокируется FOR SHARE, как сделка выше: заметка или файл, добавленные ко второму контакту во
  // время слияния (FOR UPDATE обоих контактов), ждут его и потом получают 404, а не остаются у
  // скрытого контакта.
  if (!(await contactIn(scope.read, lock))) return notFound
  if (need === 'write' && scope.write !== scope.read && !(await contactIn(scope.write))) {
    return refuse(403, 'PERMISSION_DENIED')
  }
  return ok(ref)
}
