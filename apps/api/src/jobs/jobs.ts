import { type Database, purgeExpiredFailedSignIns, withProject } from '@alpi/db'
import type { Kysely, Transaction } from 'kysely'
import { fromKysely, PgBoss } from 'pg-boss'
import { type BulkActionRegistry, isConcurrencyFailure } from '../bulk/registry.ts'
import { BULK_BATCH_SIZE, type BulkJobMessage, failBulkJob, runBulkJob } from '../bulk/runner.ts'
import { DEFAULT_PIPEDRIVE_BACKGROUND_SHARE, pollCron } from '../config.ts'
import { scanAllDuplicates, scanDuplicates } from '../duplicates/finder.ts'
import {
  attachDuplicateQueue,
  DUPLICATE_SCAN_QUEUE,
  type DuplicateScanMessage,
  detachDuplicateQueue,
} from '../duplicates/queue.ts'
import { deliverWebhook, failDeadDelivery, type WebhookDeliveryOptions } from '../events/deliver.ts'
import { fanoutEvent } from '../events/fanout.ts'
import {
  attachEventQueue,
  type DeliverQueueOptions,
  type DeliveryMessage,
  detachEventQueue,
  type FanoutMessage,
  WEBHOOK_DELIVER_DEAD_QUEUE,
  WEBHOOK_DELIVER_QUEUE,
  WEBHOOK_DELIVER_QUEUE_OPTIONS,
  WEBHOOK_FANOUT_QUEUE,
} from '../events/queue.ts'
import { FIELD_PURGE_BATCH_SIZE, type FieldPurgeMessage, purgeField } from '../fields/purge.ts'
import { FIELD_RETYPE_BATCH_SIZE, type FieldRetypeMessage, retypeField } from '../fields/retype.ts'
import { type InboundReplayMessage, replayInbound } from '../intake/replay.ts'
import { failInboundReplay } from '../intake/replay-status.ts'
import { purgeNotifications } from '../notifications/purge.ts'
import { sendMorningReminders, sendTaskReminders } from '../notifications/reminders.ts'
import {
  createPipedriveClient,
  createRateGate,
  type PipedriveClientOptions,
  type PipedriveSyncClient,
} from '../pipedrive-filters/client.ts'
import { guardRepeatedPages, LOAD_MAX_PAGES } from '../pipedrive-sync/entities.ts'
import { runFiles } from '../pipedrive-sync/files.ts'
import { HISTORY_CRON, HISTORY_REQUESTS_PER_SECOND, runHistory } from '../pipedrive-sync/history.ts'
import {
  newFieldCache,
  PIPEDRIVE_QUEUES,
  type RefreshMessage,
  runPoll,
  runRefresh,
  runSyncJob,
} from '../pipedrive-sync/poll.ts'
import { runReconcile } from '../pipedrive-sync/reconcile.ts'
import { NBU_TIMEZONE, todayIn } from '../rates/dates.ts'
import { loadNbuRates } from '../rates/load.ts'
import type { FileStorage } from '../storage/storage.ts'
import { purgeTrash, type TrashRegistry } from '../trash/purge.ts'
import {
  buildFieldIndex,
  FIELD_INDEX_BATCH_SIZE,
  type FieldIndexMessage,
  pendingFieldIndexes,
} from './field-index.ts'
import { purgeIdempotencyRecords } from './idempotency-purge.ts'
import { purgeInbound } from './inbound-purge.ts'
import { purgeWebhookLog } from './webhook-purge.ts'

// Фоновые задачи на pg-boss (тикет crm-deals/04). Обработчик работает в процессе API (решено без
// владельца, подтвердить; отдельный процесс — эпик эксплуатации) и ходит в базу той же ролью
// приложения, что и API: схему pgboss и её права создаёт миграция 0007_jobs_bulk под служебной
// ролью, поэтому pg-boss запускается с migrate: false и только сверяет версию схемы.
//
// Задачи:
// - bulk-job — массовая операция проекта (bulk/runner.ts), каждая порция — в withProject;
// - trash-purge — ежедневно: окончательное удаление из корзины старше 30 дней (trash/purge.ts),
//   проекты по одному, каждый в своём withProject;
// - failed-sign-in-purge — ежедневно: записи о неудачных входах старше 90 дней (служебная
//   функция базы, packages/db/src/audit.ts);
// - idempotency-purge — ежедневно: ответы для повтора по Idempotency-Key старше 24 часов
//   (idempotency-purge.ts, тикет crm-api/02), проекты по одному, каждый в своём withProject;
// - field-purge — окончательное удаление пользовательского поля по запросу администратора
//   (fields/purge.ts): ключ поля уходит из `custom` записей порциями, потом описание;
// - field-retype — смена типа поля с данными по запросу администратора (fields/retype.ts):
//   значения в `custom` переписываются порциями, потом поле получает новый тип;
// - field-index — копия значений поля с отметкой «часто фильтруют» для быстрого фильтра
//   (field-index.ts, тикет crm-fields/07). При старте задача ставится заново всем полям, у
//   которых копия строится (отмеченные служебными скриптами, потерявшие задачу).
// - webhook-fanout — рассылка события по подпискам (events/fanout.ts, тикеты crm-api/05 и 06):
//   задачу ставит запись события той же транзакцией, что изменение; обработчик создаёт доставки
//   на подписанные адреса проекта;
// - webhook-deliver — одна доставка события на адрес (events/deliver.ts, тикет crm-api/06):
//   подпись, отправка, повторы pg-boss; webhook-deliver-dead помечает failed доставку, задача
//   которой исчерпала повторы, не дойдя до итога;
// - webhook-purge — ежедневно: события, доставки и попытки старше 30 дней (webhook-purge.ts).
// - inbound-purge — ежедневно: строки журнала входящих старше 30 дней (inbound-purge.ts, тикет
//   crm-intake/06) и просмотры вебинара без клиента старше года (тикет crm-intake/17);
// - inbound-replay — «провести заново входящие с момента T» по запросу администратора
//   (intake/replay.ts): каждая строка журнала проводится той же функцией, что запрос источника;
//   inbound-replay-dead пишет итог «не завершилось» задаче, исчерпавшей повторы (тикет
//   crm-intake/07, intake/replay-status.ts).
// - duplicate-scan — пары дублей одной записи (duplicates/finder.ts, тикет crm-intake/05):
//   задачу ставит изменение записи той же транзакцией (duplicates/queue.ts);
// - duplicate-nightly — ежедневно: все пары дублей каждого проекта заново (duplicates/finder.ts).
//   Надсмотрщик пишет только пары дублей.
// - rates-nbu — дважды в день: курсы НБУ по датам (rates/load.ts, тикет crm-rates/01), от
//   последней загруженной даты до завтра: EUR и USD — каждый день, валюты из списков проектов (список —
//   в withProject) — последний курс. Курсы — общий справочник; сбой НБУ — ошибка задачи, повторится.
// - task-reminders — каждую минуту: напоминания о задачах в колокольчик
//   (notifications/reminders.ts, тикет crm-tasks/11), проекты по одному, каждый в withProject; там же —
//   утреннее, о задачах дня без времени (тикет crm-tasks/18);
// - notification-purge — ежедневно: уведомления колокольчика старше 30 дней
//   (notifications/purge.ts).
// - pipedrive-poll, pipedrive-reconcile, pipedrive-refresh — только с PIPEDRIVE_API_TOKEN (тикет
//   crm-pipedrive-sync/16): опрос изменений Pipedrive каждые PIPEDRIVE_SYNC_POLL_MINUTES минут,
//   ночная полная сверка по PIPEDRIVE_SYNC_RECONCILE_CRON и перечитывание одной записи
//   (pipedrive-sync/poll.ts, reconcile.ts). Пишут данные проектов зеркала Pipedrive — это и есть
//   исключение ADR 0008 из правила «задачи по расписанию не меняют сделки».
// - pipedrive-history — тоже только с токеном (тикет crm-pipedrive-sync/19): ночью история сделок
//   из changelog Pipedrive в пределах доли суток PIPEDRIVE_SYNC_BACKGROUND_SHARE
//   (pipedrive-sync/history.ts); сделки не меняет — только их историю и входы в этапы. В той же
//   задаче после истории — файлы Pipedrive в хранилище CRM на остаток доли (pipedrive-sync/
//   files.ts, тикет crm-pipedrive-sync/20): сделки не меняет, только их файлы.
// - Задачи, которые меняют данные проекта по запросу (bulk-job, field-purge, field-retype,
//   inbound-replay), в проекте зеркала Pipedrive не выполняются (refuseInMirror).
// Обработчики событий и доставки работают в withProject проекта из задачи.
// Задачи по расписанию трогают только корзину, журнал входов, ответы Idempotency-Key, журнал
// доставки, журнал входящих, пары дублей, курсы НБУ и уведомления и никогда не меняют сделки
// (ADR 0003).

/** Схема таблиц pg-boss; та же константа — в packages/db/migrations/0007_jobs_bulk.ts. */
export const PGBOSS_SCHEMA = 'pgboss'

export const QUEUES = {
  bulk: 'bulk-job',
  /**
   * Очередь мёртвых задач bulk-job: сюда pg-boss кладёт копию задачи, которая провалила все
   * попытки — и упав с ошибкой, и когда процесс убит, а срок задачи истёк (тот же путь в
   * pg-boss). Её обработчик помечает операцию failed, чтобы она не осталась «идёт» навсегда.
   */
  bulkDead: 'bulk-job-dead',
  trashPurge: 'trash-purge',
  signInPurge: 'failed-sign-in-purge',
  idempotencyPurge: 'idempotency-purge',
  webhookPurge: 'webhook-purge',
  fieldPurge: 'field-purge',
  fieldRetype: 'field-retype',
  fieldIndex: 'field-index',
  inboundPurge: 'inbound-purge',
  inboundReplay: 'inbound-replay',
  /**
   * Очередь мёртвых задач inbound-replay (тикет crm-intake/07): копия задачи, провалившей все
   * попытки (сбой или истёк срок). Обработчик пишет итог с признаком сбоя, чтобы запуск не
   * выглядел идущим вечно.
   */
  inboundReplayDead: 'inbound-replay-dead',
  duplicateNightly: 'duplicate-nightly',
  /** Курсы НБУ по датам (rates/load.ts, тикет crm-rates/01): дважды в день по расписанию. */
  ratesNbu: 'rates-nbu',
  /** Напоминания о задачах в колокольчик (notifications/reminders.ts, тикет crm-tasks/11). */
  taskReminders: 'task-reminders',
  /** Очистка колокольчика: уведомления старше 30 дней (notifications/purge.ts). */
  notificationPurge: 'notification-purge',
} as const

/** Время расписания — киевское; очистки — ночью, когда в CRM никто не работает. */
const TIMEZONE = 'Europe/Kyiv'
const TRASH_PURGE_CRON = '0 3 * * *'
const SIGN_IN_PURGE_CRON = '30 3 * * *'
const IDEMPOTENCY_PURGE_CRON = '45 3 * * *'
const WEBHOOK_PURGE_CRON = '0 4 * * *'
const INBOUND_PURGE_CRON = '15 4 * * *'
const DUPLICATE_NIGHTLY_CRON = '30 4 * * *'
const NOTIFICATION_PURGE_CRON = '50 4 * * *'
/** Напоминания — каждую минуту: окно напоминания — минута после начала задачи. */
const TASK_REMINDERS_CRON = '* * * * *'
/**
 * Курсы НБУ: в 16:30 — после того как НБУ установил курс на следующий рабочий день, в 09:00 —
 * повтор, если вчерашняя загрузка не удалась. Два расписания одной очереди различает ключ.
 */
const RATES_NBU_SCHEDULES = [
  { key: 'afternoon', cron: '30 16 * * *' },
  { key: 'morning', cron: '0 9 * * *' },
] as const

/**
 * Доставок одновременно в процессе: медленный адрес (до 15 с на попытку) не задерживает
 * остальные.
 */
const WEBHOOK_DELIVER_CONCURRENCY = 5

/** Повторов «провести заново» после сбоя: повтор проводит строки снова, безопасно по event_id. */
const INBOUND_REPLAY_RETRY_LIMIT = 3

/**
 * Повторов массовой операции после сбоя: каждая продолжает с первой необработанной записи.
 * shortcut: предел — на всю операцию, а не на порцию; пересмотреть, если операция на много порций
 * остановится с RECORDS_BUSY, хотя порции проходили со второго раза.
 */
const BULK_RETRY_LIMIT = 5
/** Пауза перед первым повтором, с; дальше растёт (retryBackoff). */
const BULK_RETRY_DELAY = 30

export interface JobsOptions {
  /** Строка подключения ролью приложения (та же DATABASE_URL, что у API). */
  connectionString: string
  /** Подключение ролью приложения: задачи данных проекта идут через withProject. */
  db: Kysely<Database>
  bulkActions: BulkActionRegistry
  trashPurgers: TrashRegistry
  bulkBatchSize?: number
  /** Записей в порции окончательного удаления поля; по умолчанию FIELD_PURGE_BATCH_SIZE. */
  fieldPurgeBatchSize?: number
  /** Записей в порции смены типа поля; по умолчанию FIELD_RETYPE_BATCH_SIZE. */
  fieldRetypeBatchSize?: number
  /** Записей в порции копии «часто фильтруют»; по умолчанию FIELD_INDEX_BATCH_SIZE. */
  fieldIndexBatchSize?: number
  /** Повторов массовой операции; по умолчанию BULK_RETRY_LIMIT. Тесты ставят 0. */
  bulkRetryLimit?: number
  /** Повторов «провести заново»; по умолчанию INBOUND_REPLAY_RETRY_LIMIT. Тесты ставят 0. */
  inboundReplayRetryLimit?: number
  /** Как часто опрашивать очередь, с; по умолчанию — как у pg-boss. Тесты ставят 0.5. */
  pollingIntervalSeconds?: number
  /** Ставить расписание и выполнять задачи по нему; по умолчанию да. */
  schedule?: boolean
  /** Сколько остановка ждёт текущих задач, мс. */
  stopTimeoutMs?: number
  /**
   * Доставка событий: ключ шифрования секретов, разрешение http/localhost (только тесты), часы.
   * Без неё доставки не отправляются (нет ключа) и повторяются.
   */
  webhooks?: WebhookDeliveryOptions
  /** Повторы доставки; по умолчанию WEBHOOK_DELIVER_QUEUE_OPTIONS. Тесты укорачивают паузы. */
  webhookQueue?: DeliverQueueOptions
  /**
   * fetch загрузки курсов НБУ (задача rates-nbu); по умолчанию глобальный. Тесты подставляют свой:
   * сеть в тестах не ходит.
   */
  ratesFetch?: typeof fetch
  /**
   * Синхронизация с Pipedrive (тикет crm-pipedrive-sync/16). Не задана (нет PIPEDRIVE_API_TOKEN) —
   * очередей опроса, сверки и перечитывания нет и расписания тоже.
   */
  pipedrive?: PipedriveJobsOptions
}

export interface PipedriveJobsOptions {
  /** Токен API Pipedrive: только в клиент, в журнал и ошибки задач не попадает. */
  token: string
  /** Опрос каждые N минут (PIPEDRIVE_SYNC_POLL_MINUTES). */
  pollMinutes: number
  /** Расписание ночной сверки (PIPEDRIVE_SYNC_RECONCILE_CRON), по Киеву. */
  reconcileCron: string
  /**
   * Доля дневного бюджета Pipedrive на фоновую загрузку истории сделок, %
   * (PIPEDRIVE_SYNC_BACKGROUND_SHARE; тикет crm-pipedrive-sync/19). Не задана — 50 (В5).
   */
  backgroundShare?: number
  /** Сколько места ночная сверка оставляет на диске, МБ (PIPEDRIVE_SYNC_MIN_FREE_MB). Не задано — 2048. */
  minFreeMb?: number
  /**
   * Хранилище содержимого файлов — то же, что у маршрутов файлов: перенос файлов Pipedrive
   * (тикет crm-pipedrive-sync/20) кладёт в него скачанное. Не задано — файлы не переносятся.
   */
  storage?: FileStorage
  /** fetch клиента Pipedrive; по умолчанию глобальный. Тесты подставляют поддельный Pipedrive. */
  fetch?: typeof fetch
  /** Пауза клиента; подменяется в тестах. */
  sleep?: (ms: number) => Promise<void>
  /** Журнал задач; по умолчанию console. Строки — без токена. */
  log?: (message: string) => void
}

export interface Jobs {
  boss: PgBoss
  /** Ставит массовую операцию в очередь той же транзакцией проекта, что создала bulk_job. */
  enqueueBulk(trx: Transaction<Database>, message: BulkJobMessage): Promise<void>
  /** Ставит окончательное удаление поля в очередь той же транзакцией проекта, что его запросила. */
  enqueueFieldPurge(trx: Transaction<Database>, message: FieldPurgeMessage): Promise<void>
  /** Ставит смену типа поля с данными в очередь той же транзакцией проекта, что её запросила. */
  enqueueFieldRetype(trx: Transaction<Database>, message: FieldRetypeMessage): Promise<void>
  /** Ставит построение копии «часто фильтруют» той же транзакцией проекта, что отметила поле. */
  enqueueFieldIndex(trx: Transaction<Database>, message: FieldIndexMessage): Promise<void>
  /** Ставит «провести заново входящие» той же транзакцией проекта, что пишет запуск в журнал. */
  enqueueInboundReplay(trx: Transaction<Database>, message: InboundReplayMessage): Promise<void>
  /** Перестаёт брать задачи и дожидается текущих (не дольше stopTimeoutMs). Повторный вызов — тот же. */
  stop(): Promise<void>
}

export async function startJobs(options: JobsOptions): Promise<Jobs> {
  const schedule = options.schedule ?? true
  const boss = new PgBoss({
    connectionString: options.connectionString,
    schema: PGBOSS_SCHEMA,
    application_name: 'alpi-api-jobs',
    max: 4,
    migrate: false,
    createSchema: false,
    schedule,
  })
  boss.on('error', (error) => {
    console.error('pg-boss:', error)
  })
  await boss.start()

  const polling =
    options.pollingIntervalSeconds === undefined
      ? {}
      : { pollingIntervalSeconds: options.pollingIntervalSeconds }

  // shortcut: одна операция ждёт не дольше часа — потом pg-boss считает задачу зависшей и
  // повторяет её с той же записи; поднять срок, если операции на сотни тысяч записей станут нормой.
  await boss.createQueue(QUEUES.bulkDead, { retryLimit: 5, retryDelay: 60 })
  await boss.createQueue(QUEUES.bulk, {
    retryLimit: options.bulkRetryLimit ?? BULK_RETRY_LIMIT,
    retryDelay: BULK_RETRY_DELAY,
    retryBackoff: true,
    expireInSeconds: 60 * 60,
    deadLetter: QUEUES.bulkDead,
  })
  await boss.createQueue(QUEUES.trashPurge, { retryLimit: 3, retryDelay: 15 * 60 })
  await boss.createQueue(QUEUES.signInPurge, { retryLimit: 3, retryDelay: 15 * 60 })
  await boss.createQueue(QUEUES.idempotencyPurge, { retryLimit: 3, retryDelay: 15 * 60 })
  await boss.createQueue(QUEUES.fieldPurge, { retryLimit: 5, retryDelay: 60, retryBackoff: true })
  await boss.createQueue(QUEUES.fieldRetype, { retryLimit: 5, retryDelay: 60, retryBackoff: true })
  // Ошибку построения задача пишет полю сама (failed) и не повторяется.
  await boss.createQueue(QUEUES.fieldIndex, { retryLimit: 2, retryDelay: 60 })
  await boss.createQueue(QUEUES.webhookPurge, { retryLimit: 3, retryDelay: 15 * 60 })
  await boss.createQueue(QUEUES.inboundPurge, { retryLimit: 3, retryDelay: 15 * 60 })
  // Повтор после сбоя проводит строки снова: безопасно по event_id. Час на задачу — как у
  // массовой операции. Очередь уже есть у баз до тикета crm-intake/07 — createQueue её не
  // меняет, поэтому updateQueue приводит настройки (и очередь мёртвых задач) к нужным.
  await boss.createQueue(QUEUES.inboundReplayDead, { retryLimit: 5, retryDelay: 60 })
  const inboundReplayQueue = {
    retryLimit: options.inboundReplayRetryLimit ?? INBOUND_REPLAY_RETRY_LIMIT,
    retryDelay: 60,
    expireInSeconds: 60 * 60,
    deadLetter: QUEUES.inboundReplayDead,
  }
  await boss.createQueue(QUEUES.inboundReplay, inboundReplayQueue)
  await boss.updateQueue(QUEUES.inboundReplay, inboundReplayQueue)
  // Ночной проход по 100 тыс. контактов — секунды (duplicates/nightly.test.ts); час — с запасом.
  await boss.createQueue(QUEUES.duplicateNightly, {
    retryLimit: 3,
    retryDelay: 15 * 60,
    expireInSeconds: 60 * 60,
  })
  // Очереди событий: рассылку ставит запись события (events/emit.ts), доставки — рассылка и
  // ручной повтор. Очередь поиска дублей ставят изменения контактов, приём и слияние.
  // Первый запуск — 64 запроса EUR и USD (32 даты × 2 валюты) и до 11 на каждую другую валюту списков
  // проектов; запрос — до 10 с, но не ответивший прекращает всю загрузку. Полчаса — с запасом.
  await boss.createQueue(QUEUES.ratesNbu, {
    retryLimit: 3,
    retryDelay: 15 * 60,
    expireInSeconds: 30 * 60,
  })
  await boss.createQueue(QUEUES.notificationPurge, { retryLimit: 3, retryDelay: 15 * 60 })
  // Напоминания без повторов: следующий запуск через минуту сделает то же самое, а пропущенное
  // начало вне окна повтор всё равно бы не застал. Срок — меньше минуты, чтобы зависший запуск
  // не копил очередь.
  await boss.createQueue(QUEUES.taskReminders, { retryLimit: 0, expireInSeconds: 50 })
  await attachEventQueue(boss, options.webhookQueue ?? WEBHOOK_DELIVER_QUEUE_OPTIONS)
  await attachDuplicateQueue(boss)
  const webhooks: WebhookDeliveryOptions = options.webhooks ?? {
    secretKey: null,
    allowInsecureUrls: false,
  }

  await boss.work<BulkJobMessage>(QUEUES.bulk, polling, async (batch) => {
    for (const job of batch) {
      await refuseInMirror(options.db, job.data.projectId)
      await runBulkJob(options.db, options.bulkActions, job.data, {
        batchSize: options.bulkBatchSize ?? BULK_BATCH_SIZE,
        signal: job.signal,
      })
    }
  })
  const bulkDeadWork = { ...polling, includeMetadata: true as const }
  await boss.work<BulkJobMessage, void, typeof bulkDeadWork>(
    QUEUES.bulkDead,
    bulkDeadWork,
    async (batch) => {
      for (const job of batch) {
        // Ошибка последней попытки — в копии задачи: помешала ли одновременная транзакция.
        const failure = isConcurrencyFailure(job.sourceOutput)
          ? 'RECORDS_BUSY'
          : 'PROCESSING_FAILED'
        await withProject(options.db, job.data.projectId, (trx) =>
          failBulkJob(trx, job.data.bulkJobId, failure),
        )
      }
    },
  )
  await boss.work(QUEUES.trashPurge, polling, async () => {
    await purgeTrash(options.db, options.trashPurgers)
  })
  await boss.work(QUEUES.signInPurge, polling, async () => {
    await purgeExpiredFailedSignIns(options.db)
  })
  await boss.work(QUEUES.idempotencyPurge, polling, async () => {
    await purgeIdempotencyRecords(options.db)
  })
  await boss.work<FieldPurgeMessage>(QUEUES.fieldPurge, polling, async (batch) => {
    for (const job of batch) {
      await refuseInMirror(options.db, job.data.projectId)
      await purgeField(options.db, job.data, options.fieldPurgeBatchSize ?? FIELD_PURGE_BATCH_SIZE)
    }
  })
  await boss.work<FieldRetypeMessage>(QUEUES.fieldRetype, polling, async (batch) => {
    for (const job of batch) {
      await refuseInMirror(options.db, job.data.projectId)
      await retypeField(
        options.db,
        job.data,
        options.fieldRetypeBatchSize ?? FIELD_RETYPE_BATCH_SIZE,
      )
    }
  })
  await boss.work<FieldIndexMessage>(QUEUES.fieldIndex, polling, async (batch) => {
    for (const job of batch) {
      await buildFieldIndex(
        options.db,
        job.data,
        options.fieldIndexBatchSize ?? FIELD_INDEX_BATCH_SIZE,
      )
    }
  })
  await boss.work<FanoutMessage>(WEBHOOK_FANOUT_QUEUE, polling, async (batch) => {
    for (const job of batch) {
      await fanoutEvent(options.db, job.data)
    }
  })
  const deliverWork = {
    ...polling,
    includeMetadata: true as const,
    localConcurrency: WEBHOOK_DELIVER_CONCURRENCY,
  }
  await boss.work<DeliveryMessage, void, typeof deliverWork>(
    WEBHOOK_DELIVER_QUEUE,
    deliverWork,
    async ([job]) => {
      if (job) await deliverWebhook(options.db, webhooks, job)
    },
  )
  await boss.work<DeliveryMessage>(WEBHOOK_DELIVER_DEAD_QUEUE, polling, async (batch) => {
    for (const job of batch) {
      await failDeadDelivery(options.db, job.data)
    }
  })
  await boss.work(QUEUES.webhookPurge, polling, async () => {
    await purgeWebhookLog(options.db)
  })
  await boss.work(QUEUES.inboundPurge, polling, async () => {
    await purgeInbound(options.db)
  })
  await boss.work<InboundReplayMessage>(QUEUES.inboundReplay, polling, async (batch) => {
    for (const job of batch) {
      await refuseInMirror(options.db, job.data.projectId)
      await replayInbound(options.db, job.data)
    }
  })
  await boss.work<InboundReplayMessage>(QUEUES.inboundReplayDead, polling, async (batch) => {
    for (const job of batch) {
      await failInboundReplay(options.db, job.data)
    }
  })
  await boss.work<DuplicateScanMessage>(DUPLICATE_SCAN_QUEUE, polling, async (batch) => {
    for (const job of batch) {
      await scanDuplicates(options.db, job.data)
    }
  })
  await boss.work(QUEUES.duplicateNightly, polling, async () => {
    // Итог (пары и пропущенные общие телефоны) pg-boss хранит в `output` задачи.
    const result = await scanAllDuplicates(options.db)
    if (result.skippedPhones > 0) {
      console.info(`дубли: общих телефонов пропущено ${result.skippedPhones}`)
    }
    return result
  })
  const ratesFetch = options.ratesFetch ?? fetch
  await boss.work(QUEUES.ratesNbu, polling, async (batch) => {
    for (const job of batch) {
      await loadNbuRates(options.db, {
        fetch: ratesFetch,
        today: todayIn(NBU_TIMEZONE),
        signal: job.signal,
      })
    }
  })
  await boss.work(QUEUES.taskReminders, polling, async () => {
    // Сбой одного вида не отменяет другой.
    try {
      await sendTaskReminders(options.db)
    } finally {
      await sendMorningReminders(options.db)
    }
  })
  await boss.work(QUEUES.notificationPurge, polling, async () => {
    await purgeNotifications(options.db)
  })
  for (const message of await pendingFieldIndexes(options.db)) {
    await boss.send(QUEUES.fieldIndex, message, { singletonKey: message.fieldId })
  }
  if (options.pipedrive)
    await startPipedriveJobs(boss, options, options.pipedrive, polling, schedule)
  if (schedule) {
    await boss.schedule(QUEUES.trashPurge, TRASH_PURGE_CRON, null, { tz: TIMEZONE })
    await boss.schedule(QUEUES.signInPurge, SIGN_IN_PURGE_CRON, null, { tz: TIMEZONE })
    await boss.schedule(QUEUES.idempotencyPurge, IDEMPOTENCY_PURGE_CRON, null, { tz: TIMEZONE })
    await boss.schedule(QUEUES.webhookPurge, WEBHOOK_PURGE_CRON, null, { tz: TIMEZONE })
    await boss.schedule(QUEUES.inboundPurge, INBOUND_PURGE_CRON, null, { tz: TIMEZONE })
    await boss.schedule(QUEUES.duplicateNightly, DUPLICATE_NIGHTLY_CRON, null, { tz: TIMEZONE })
    await boss.schedule(QUEUES.notificationPurge, NOTIFICATION_PURGE_CRON, null, { tz: TIMEZONE })
    await boss.schedule(QUEUES.taskReminders, TASK_REMINDERS_CRON, null, { tz: TIMEZONE })
    for (const { key, cron } of RATES_NBU_SCHEDULES) {
      await boss.schedule(QUEUES.ratesNbu, cron, null, { tz: TIMEZONE, key })
    }
  }

  return {
    boss,
    async enqueueBulk(trx, message) {
      await boss.send(QUEUES.bulk, message, {
        db: fromKysely(trx),
        singletonKey: message.bulkJobId,
      })
    },
    async enqueueFieldPurge(trx, message) {
      await boss.send(QUEUES.fieldPurge, message, {
        db: fromKysely(trx),
        singletonKey: message.fieldId,
      })
    },
    async enqueueFieldRetype(trx, message) {
      await boss.send(QUEUES.fieldRetype, message, {
        db: fromKysely(trx),
        singletonKey: message.fieldId,
      })
    },
    async enqueueFieldIndex(trx, message) {
      await boss.send(QUEUES.fieldIndex, message, {
        db: fromKysely(trx),
        singletonKey: message.fieldId,
      })
    },
    async enqueueInboundReplay(trx, message) {
      await boss.send(QUEUES.inboundReplay, message, { db: fromKysely(trx) })
    },
    async stop() {
      // Очередь событий отключается только после остановки: штатная остановка дожидается
      // текущих обработчиков, а они пишут события (массовая операция, передача сделок) и
      // ставят доставки (рассылка). Отключить раньше — их записи падали бы и навсегда уходили
      // в журнал ошибок операции. Текущие доставки остановка тоже дожидается (попытка — до
      // 15 с); не дождалась — сигнал задачи обрывает запрос, доставка повторится.
      try {
        await boss.stop({ graceful: true, timeout: options.stopTimeoutMs ?? 30_000 })
      } finally {
        detachEventQueue(boss)
        detachDuplicateQueue(boss)
      }
    },
  }
}

/** Задача данных проекта, который в зеркале Pipedrive: не выполняется. */
export class ProjectInMirror extends Error {
  override name = 'ProjectInMirror'
}

/**
 * Гонка включения зеркала (тикет crm-pipedrive-sync/16; долг тикета 15): запрос проверил флаг
 * зеркала до его включения, а задачу поставил после того, как загрузка посчитала очередь. Поэтому
 * задача, которая меняет данные проекта (массовая операция, удаление и смена типа поля, повтор
 * входящих), сама проверяет флаг перед работой: проект в зеркале — ошибка PROJECT_MIRROR_READ_ONLY
 * (pg-boss повторяет, потом очередь мёртвых задач помечает операцию неудавшейся). Задачу, которая
 * уже шла, когда зеркало включили, загрузка видит в очереди (`active`) и не начинает запись.
 */
async function refuseInMirror(db: Kysely<Database>, projectId: string): Promise<void> {
  const row = await db
    .selectFrom('project')
    .select('pipedrive_mirror')
    .where('id', '=', projectId)
    .executeTakeFirst()
  if (row?.pipedrive_mirror === true) {
    throw new ProjectInMirror(
      `PROJECT_MIRROR_READ_ONLY: проект ${projectId} в зеркале Pipedrive — задача не выполняется`,
    )
  }
}

/**
 * Опрос, ночная сверка и перечитывание записи Pipedrive (тикет crm-pipedrive-sync/16). Очереди
 * опроса и сверки — `exclusive` (одна задача в очереди или в работе: повтор расписания, пока идёт
 * прошлая, не ставится), перечитывания — `stately` с ключом записи. Без проекта в зеркале задачи
 * ничего не читают и не пишут (runPoll, runReconcile). Клиент Pipedrive — новый на каждую задачу
 * (свой счёт расхода, тикет 01), но порядок запросов и признак `429` у клиентов процесса общие
 * (pipedriveClients); описания полей опрос держит час (FieldCache процесса).
 */
async function startPipedriveJobs(
  boss: PgBoss,
  { db, connectionString }: Pick<JobsOptions, 'db' | 'connectionString'>,
  pd: PipedriveJobsOptions,
  polling: { pollingIntervalSeconds?: number },
  schedule: boolean,
): Promise<void> {
  const log = pd.log ?? ((message: string) => console.log(message))
  const fieldCache = newFieldCache()
  const client = pipedriveClients(pd)
  const sync = () => ({ db, client: client(), now: () => new Date(), log })
  await boss.createQueue(PIPEDRIVE_QUEUES.poll, {
    policy: 'exclusive',
    retryLimit: 0,
    expireInSeconds: 60 * 60,
  })
  await boss.createQueue(PIPEDRIVE_QUEUES.reconcile, {
    policy: 'exclusive',
    retryLimit: 1,
    retryDelay: 30 * 60,
    expireInSeconds: 6 * 60 * 60,
  })
  // Перечитывание ждёт, пока идёт опрос или сверка (SyncBusy): повторы с растущей паузой.
  await boss.createQueue(PIPEDRIVE_QUEUES.refresh, {
    policy: 'stately',
    retryLimit: 10,
    retryDelay: 60,
    retryBackoff: true,
  })
  await boss.work(PIPEDRIVE_QUEUES.poll, polling, async () => {
    await runSyncJob('pipedrive-poll', () => runPoll({ ...sync(), fieldCache }), pd.token, log)
  })
  await boss.work(PIPEDRIVE_QUEUES.reconcile, polling, async () => {
    await runSyncJob(
      'pipedrive-reconcile',
      () => runReconcile({ ...sync(), minFreeMb: pd.minFreeMb, databaseUrl: connectionString }),
      pd.token,
      log,
    )
  })
  await boss.work<RefreshMessage>(PIPEDRIVE_QUEUES.refresh, polling, async (batch) => {
    for (const job of batch) {
      await runSyncJob(
        'pipedrive-refresh',
        () => runRefresh({ ...sync(), fieldCache }, job.data),
        pd.token,
        log,
      )
    }
  })
  // История сделок (тикет crm-pipedrive-sync/19): ночью, пока не израсходована доля суток; свой
  // клиент с пределом токенов и половиной общего всплеска — опрос и сверка, идущие одновременно,
  // получают остальное.
  await boss.createQueue(PIPEDRIVE_QUEUES.history, {
    policy: 'exclusive',
    retryLimit: 0,
    expireInSeconds: 12 * 60 * 60,
  })
  await boss.work(PIPEDRIVE_QUEUES.history, polling, async () => {
    const background = {
      db,
      client: (maxTokens: number) =>
        client({ requestsPerSecond: HISTORY_REQUESTS_PER_SECOND, maxTokens }),
      share: pd.backgroundShare ?? DEFAULT_PIPEDRIVE_BACKGROUND_SHARE,
      now: () => new Date(),
      log,
    }
    // Файлы (тикет crm-pipedrive-sync/20) — после истории, в той же задаче: доля суток общая, и
    // файлы берут остаток. Сбой истории файлы не отменяет; ошибка задачи — первая из двух.
    let failure: unknown = null
    await runSyncJob('pipedrive-history', () => runHistory(background), pd.token, log).catch(
      (error: unknown) => {
        failure = error
      },
    )
    if (pd.storage) {
      const storage = pd.storage
      await runSyncJob(
        'pipedrive-files',
        () => runFiles({ ...background, storage }),
        pd.token,
        log,
      ).catch((error: unknown) => {
        failure ??= error
      })
    }
    if (failure !== null) throw failure
  })
  if (schedule) {
    await boss.schedule(PIPEDRIVE_QUEUES.poll, pollCron(pd.pollMinutes), null, { tz: TIMEZONE })
    await boss.schedule(PIPEDRIVE_QUEUES.reconcile, pd.reconcileCron, null, { tz: TIMEZONE })
    await boss.schedule(PIPEDRIVE_QUEUES.history, HISTORY_CRON, null, { tz: TIMEZONE })
  }
}

/**
 * Клиенты Pipedrive задач синхронизации одного токена (тикет crm-pipedrive-sync/19): у каждого
 * свой счёт расхода, а порядок запросов и признак `429` — общие (createRateGate): опрос, сверка,
 * перечитывание и история вместе — не больше 10 запросов в секунду, `403` после `429` любого из
 * них — блокировка для всех. Сверке нужен весь список заметок v1 (как первичной загрузке).
 */
export function pipedriveClients(
  pd: Pick<PipedriveJobsOptions, 'token' | 'fetch' | 'sleep'>,
): (
  extra?: Pick<PipedriveClientOptions, 'requestsPerSecond' | 'maxTokens'>,
) => PipedriveSyncClient {
  const gate = createRateGate()
  return (extra = {}) =>
    guardRepeatedPages(
      createPipedriveClient({
        token: pd.token,
        ...(pd.fetch ? { fetch: pd.fetch } : {}),
        ...(pd.sleep ? { sleep: pd.sleep } : {}),
        maxPages: LOAD_MAX_PAGES,
        gate,
        ...extra,
      }),
    )
}

/**
 * pg-boss только для постановки задач событий и поиска дублей, без обработчиков и расписания:
 * для процессов без фоновых задач (тесты API, testing/api-harness.ts). Остановка отключает обе
 * очереди.
 */
export async function startEventQueue(
  connectionString: string,
): Promise<{ stop(): Promise<void> }> {
  const boss = new PgBoss({
    connectionString,
    schema: PGBOSS_SCHEMA,
    application_name: 'alpi-api-events',
    max: 2,
    migrate: false,
    createSchema: false,
    schedule: false,
    supervise: false,
  })
  boss.on('error', (error) => {
    console.error('pg-boss (события):', error)
  })
  await boss.start()
  await attachEventQueue(boss)
  await attachDuplicateQueue(boss)
  return {
    async stop() {
      try {
        await boss.stop({ graceful: false, timeout: 5_000 })
      } finally {
        detachEventQueue(boss)
        detachDuplicateQueue(boss)
      }
    },
  }
}
