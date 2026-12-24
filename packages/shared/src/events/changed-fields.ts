// Факт `changed_fields` событий `<запись>.updated` (тикет crm-integrations-api/32): какие поля
// изменила правка — без значений, ни прежних, ни новых. Имена — из ответа API этой записи, список
// закрытый; пользовательское поле — своим id (`GET /api/v1/fields`), и когда его группа скрыта
// от роли: по id значения не узнать.

export const CHANGED_FIELDS = {
  /** Воронка, этап, итог, ответственный и архив — свои события, здесь их нет. */
  deal_fields: [
    'title',
    'amount',
    'currency',
    'primaryContactId',
    'organizationId',
    'expectedCloseDate',
    'createdAt',
    'wonAt',
    'lostAt',
    'lostReasonId',
    'lostReasonText',
    'lostComment',
    'participants',
    'products',
    'labelIds',
  ],
  contact_fields: [
    'firstName',
    'lastName',
    'jobTitle',
    'birthday',
    'language',
    'organizationId',
    'phones',
    'emails',
    'ownerId',
    'possibleDuplicate',
  ],
  organization_fields: ['name', 'address', 'website', 'ownerId'],
  note_fields: ['text', 'pinnedAt'],
} as const satisfies Record<string, readonly string[]>

/** Вид факта `changed_fields`: чьи поля. */
export type ChangedFieldsKind = keyof typeof CHANGED_FIELDS

/** Наибольшее число полей в `changed_fields`: 400 id — около 16 КБ, тело не больше 20 КБ. */
export const MAX_CHANGED_FIELDS = 400

export const isChangedFieldsKind = (kind: string): kind is ChangedFieldsKind =>
  Object.hasOwn(CHANGED_FIELDS, kind)
