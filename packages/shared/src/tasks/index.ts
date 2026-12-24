// Задачи и типы задач (эпик crm-tasks, тикет 01; .scratch/crm-tasks/spec.md, «Модель данных»):
// допустимые значения столбцов task и task_type — общие для API (тикеты 02, 04) и экранов
// (тикеты 05, 09, 10). Те же списки стоят в проверках таблиц migrations/0036_tasks.ts пакета
// @alpi/db: значение не из списка отклоняет база. Меняются вместе — новой миграцией.

/** Важность задачи (`task.priority`); null — не задана. */
export const TASK_PRIORITIES = ['low', 'medium', 'high'] as const
export type TaskPriority = (typeof TASK_PRIORITIES)[number]

/** «Зайнято / вільно» в календаре (`task.busy`). */
export const TASK_BUSY_VALUES = ['busy', 'free'] as const
export type TaskBusy = (typeof TASK_BUSY_VALUES)[number]

/** Значение `task.busy` по умолчанию. */
export const DEFAULT_TASK_BUSY: TaskBusy = 'busy'

/**
 * «Результат» выполненной задачи (`task.result`, пункт 3 решений владельца); null — не указан.
 * Підключено, Голосове повідомлення, Не відповідає, Завершено, Перенесено, Неявка, Скасовано.
 * Список фиксированный, в настройках не меняется.
 */
export const TASK_RESULTS = [
  'connected',
  'voicemail',
  'no_answer',
  'completed',
  'rescheduled',
  'no_show',
  'cancelled',
] as const
export type TaskResult = (typeof TASK_RESULTS)[number]

/**
 * Значок типа задачи (`task_type.icon`) — ключ `icon_key` Pipedrive (spec.md, «Стартовые типы
 * задач» и «Решено без владельца — подтвердить»). Иконку для ключа выбирает клиент.
 */
export const TASK_TYPE_ICONS = [
  'call',
  'meeting',
  'task',
  'deadline',
  'email',
  'lunch',
  'bell',
  'tool',
  'finish',
  'suitcase',
  'bubble',
  'linegraph',
] as const
export type TaskTypeIcon = (typeof TASK_TYPE_ICONS)[number]

/** Наибольшая длина названия типа задачи (не пустое). */
export const MAX_TASK_TYPE_NAME_LENGTH = 80

/** На сколько дней самое большее сдвигает срок массовое действие (тикет crm-tasks/17): 10 лет. */
export const MAX_TASK_SHIFT_DAYS = 3650

/** Наибольшая длина темы задачи (не пустая). */
export const MAX_TASK_SUBJECT_LENGTH = 255

/** Наибольшая длина заметки задачи — как у заметки к записи (база — миграция 0071). */
export const MAX_TASK_NOTE_LENGTH = 100_000

/** Наибольшая длина места: адрес, комната или ссылка на встречу (миграция 0079). */
export const MAX_TASK_LOCATION_LENGTH = 1000
