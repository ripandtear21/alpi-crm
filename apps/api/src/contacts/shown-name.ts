import { hasPhoneOrEmail, NAMELESS } from '@alpi/shared'

// Имя контакта в ответе рядом с другой записью: в списке сделок, «Дублях», отчёте отката,
// слияниях (тикеты crm-integrations-api/22, 29). У контакта в корзине имя, в котором есть телефон
// или email, закрыто для всех, как и сами телефон и email; вместо него — «Без імені». Обычное имя
// и любое имя живого контакта — без изменений. Сама корзина (trash/routes.ts) показывает имя как
// есть: по нему выбирают, кого восстановить. То же правило в SQL, для сортировки сделок по
// контакту, — deals/board.ts, sortableContactName.

interface NameRow {
  first_name: string
  last_name: string | null
  deleted_at: Date | string | null
}

const fullName = (row: NameRow) => [row.first_name, row.last_name].filter(Boolean).join(' ')

// Имя и фамилия — вместе: номер бывает разделён между ними.
const isClosed = (row: NameRow) => row.deleted_at !== null && hasPhoneOrEmail(fullName(row))

/** Имя и фамилия одной строкой. */
export const shownName = (row: NameRow): string => (isClosed(row) ? NAMELESS : fullName(row))

/** Имя и фамилия отдельно, как в ответе контакта. */
export const shownNameParts = (row: NameRow): { firstName: string; lastName: string | null } =>
  isClosed(row)
    ? { firstName: NAMELESS, lastName: null }
    : { firstName: row.first_name, lastName: row.last_name }
