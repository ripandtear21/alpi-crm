// Массовые операции (`/v1/bulk-jobs`): общее для сервера (apps/api/src/bulk) и экранов.

/**
 * Почему запись операции не изменена (`errors[].code`) или операция не запущена (`details.code`
 * ответа 400). Текст каждого кода — `bulk.errors` в lists.json, uk и ru: полноту сверяет
 * apps/web/src/routes/deals/list/bulk-texts.test.ts.
 */
export const BULK_RECORD_CODES = [
  // Каркас: права инициатора и сбой.
  'OUT_OF_SCOPE',
  'PERMISSION_DENIED',
  'RECORDS_BUSY',
  'INVALID_RECORD',
  'FAILED',
  'OWNER_NOT_MEMBER',
  // Сделки.
  'DEAL_NOT_FOUND',
  'DEAL_MERGED',
  'INVALID_DEAL',
  'STAGE_NOT_FOUND',
  'STAGE_DELETED',
  'STAGE_NOT_IN_PIPELINE',
  'STAGE_REQUIREMENTS_MISSING',
  'REQUIRED_FIELDS_MISSING',
  'PIPELINE_NOT_FOUND',
  'PIPELINE_ARCHIVED',
  'PIPELINE_HAS_NO_STAGES',
  'LOST_REASON_REQUIRED',
  'LOST_REASON_CONFLICT',
  'LOST_REASON_NOT_FOUND',
  'LOST_REASON_ARCHIVED',
  'DEAL_DATE_IN_FUTURE',
  'DEAL_DATE_STATUS_MISMATCH',
  'LABEL_NOT_FOUND',
  'DEAL_LABEL_LIMIT_REACHED',
  'ORGANIZATION_NOT_FOUND',
  'CURRENCY_ARCHIVED',
  'CUSTOM_FIELD_UNKNOWN',
  'CUSTOM_FIELD_READ_ONLY',
  'CUSTOM_FIELD_CONVERTING',
  'CUSTOM_FIELD_INVALID',
  // Задачи.
  'TASK_NOT_FOUND',
  'INVALID_TASK',
  'TASK_TYPE_NOT_FOUND',
  'TASK_TYPE_ARCHIVED',
  'TASK_HAS_NO_DATE',
] as const
export type BulkRecordCode = (typeof BULK_RECORD_CODES)[number]

/**
 * Почему операция остановилась целиком (`bulk_job.failure`): коды для клиента. Тексты —
 * `dialog.failures` в history.json, полноту сверяет тот же тест.
 * - ACTION_NOT_REGISTERED — действия больше нет в реестре;
 * - PERMISSION_DENIED — фильтр нечем развернуть: у инициатора нет прав на действие;
 * - INITIATOR_BANNED — учётную запись инициатора заблокировал владелец системы;
 * - PROCESSING_FAILED — задача упала после всех повторов pg-boss (в том числе процесс убит, и
 *   срок задачи истёк): её отметку ставит обработчик очереди мёртвых задач (jobs/jobs.ts);
 * - RECORDS_BUSY — то же, но последней попытке помешала одновременная транзакция: записи меняет
 *   кто-то ещё, и запустить действие можно снова (тикет crm-build/25);
 * - FILTER_UNAVAILABLE — фильтр не разворачивается правами инициатора на момент старта: поле
 *   условия с запуска ушло в архив или стало скрытым (BulkSelectionError из `select`).
 */
export const BULK_JOB_FAILURES = [
  'ACTION_NOT_REGISTERED',
  'PERMISSION_DENIED',
  'INITIATOR_BANNED',
  'PROCESSING_FAILED',
  'RECORDS_BUSY',
  'FILTER_UNAVAILABLE',
] as const
export type BulkJobFailure = (typeof BULK_JOB_FAILURES)[number]
