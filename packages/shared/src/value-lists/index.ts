import { FIELD_CODE_MAX_LENGTH, type FieldNames } from '../fields/index.ts'

// Справочники проекта «код — название» (тикет crm-tasks/19; .scratch/crm-mvp/spec.md, 13.0.5,
// пункт 34): результаты задач (`task.result`) и языки контакта (`contact.language`). Раньше это были
// списки в коде и в проверках базы. Записи, фильтры и API хранят код значения; он создаётся один раз,
// переименование его не меняет. Таблицы — packages/db/migrations/0088_value_lists.ts, API —
// apps/api/src/value-lists.

export const VALUE_LIST_KEYS = ['taskResults', 'contactLanguages'] as const
export type ValueListKey = (typeof VALUE_LIST_KEYS)[number]

/** Раздел справочника в API: `/api/v1/<раздел>`. */
export const VALUE_LIST_PATHS: Record<ValueListKey, string> = {
  taskResults: 'task-results',
  contactLanguages: 'contact-languages',
}

/** Значение справочника в ответах API. */
export interface ListValue extends FieldNames {
  id: string
  /** Код значения: его хранят записи и фильтры. */
  code: string
  /** Порядок в списке: 1, 2, 3… */
  position: number
  /** Время архивации в ISO 8601; архивное значение не предлагается для новых записей. */
  archivedAt: string | null
  /** Значение хоть раз записали в контакт или задачу: удалить нельзя, только убрать в архив. */
  used: boolean
}

/** Коды отказов API справочников, вдобавок к PERMISSION_DENIED. */
export type ValueListsErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_ORDER'
  | 'NOT_FOUND'
  /** Значение уже использовали: удалить нельзя, только убрать в архив. */
  | 'VALUE_IN_USE'

const CODE = new RegExp(`^[a-z][a-z0-9_]{0,${FIELD_CODE_MAX_LENGTH - 1}}$`)

/** Похоже ли на код значения справочника (только вид: есть ли такой, знает база). */
export const isListValueCode = (value: unknown): value is string =>
  typeof value === 'string' && CODE.test(value)

type StarterValue = Pick<ListValue, 'code' | 'nameUk' | 'nameRu'>

/**
 * Начальные значения, которые получает каждый проект (их снимок — в миграции 0088): прежние списки из
 * кода. Коды `uk` и `ru` — язык общения контакта, а не язык интерфейса.
 */
export const STARTER_VALUES: Record<ValueListKey, readonly StarterValue[]> = {
  taskResults: [
    { code: 'connected', nameUk: 'Підключено', nameRu: 'Подключено' },
    { code: 'voicemail', nameUk: 'Голосове повідомлення', nameRu: 'Голосовое сообщение' },
    { code: 'no_answer', nameUk: 'Не відповідає', nameRu: 'Не отвечает' },
    { code: 'completed', nameUk: 'Завершено', nameRu: 'Завершено' },
    { code: 'rescheduled', nameUk: 'Перенесено', nameRu: 'Перенесено' },
    { code: 'no_show', nameUk: 'Неявка', nameRu: 'Неявка' },
    { code: 'cancelled', nameUk: 'Скасовано', nameRu: 'Отменено' },
  ],
  contactLanguages: [
    { code: 'uk', nameUk: 'Українська', nameRu: 'Украинский' },
    { code: 'ru', nameUk: 'Російська', nameRu: 'Русский' },
  ],
}
