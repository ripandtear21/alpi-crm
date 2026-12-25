import { assertRestrictedRole, createDb } from '@alpi/db'
import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { createAuth } from './auth/auth.ts'
import { createAddressWatch } from './auth/client-address.ts'
import type { BulkActionRegistry } from './bulk/registry.ts'
import { readApiEnv } from './config.ts'
import { DEAL_BULK_REGISTRY } from './deals/bulk.ts'
import { DEAL_CHANGE_REGISTRY } from './deals/bulk-change.ts'
import { TRANSFER_DEALS_ACTION, transferDeals } from './deals/transfer.ts'
import { UNDO_REGISTRY } from './history/bulk-undo/registry.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from './history/undo/action.ts'
import { startJobs } from './jobs/jobs.ts'
import { stopApi } from './jobs/shutdown.ts'
import { MEMBER_TRANSFER_ACTION, transferMemberRecords } from './members/transfer-records.ts'
import { removeReconcileLeftovers } from './pipedrive-sync/reconcile-files.ts'
import { localDiskStorage } from './storage/storage.ts'
import { TASK_BULK_REGISTRY } from './tasks/bulk.ts'
import { trashPurgers } from './trash/purgers.ts'

const env = readApiEnv()
const port = Number(process.env.PORT ?? 3000)
// Адрес, на котором слушает API; пусто — все (в контейнере до API добирается только Caddy).
// Локальный стенд (cli/local-stand.ts) и стенд e2e задают 127.0.0.1.
const hostname = process.env.API_HOST?.trim()

const db = createDb(env.databaseUrl)
// Под суперпользователем, ролью с BYPASSRLS или владельцем таблиц изоляция проектов
// (row-level security) не действует — с такой ролью API не запускается.
await assertRestrictedRole(db)
const auth = createAuth({
  db,
  secret: env.authSecret,
  baseURL: env.authUrl,
  secureCookies: env.secureCookies,
  trustedProxies: env.trustedProxies,
})
// Фоновые задачи — в процессе API, той же ролью приложения (apps/api/src/jobs/jobs.ts).
// Реестр массовых действий (bulk/registry.ts): код «раздел.действие» → действие.
// Действия списка сделок (тикет 12) — deals/bulk.ts.
// Обработчики отката операций истории (тикет crm-history/03, history/undo/registry.ts): один
// реестр приложения UNDO_REGISTRY (history/bulk-undo/registry.ts) — и у действия history.undo,
// и у маршрутов отката (createApp, поле undo). Части по видам записей добавляют туда тикеты
// crm-history/04 (поля сделок массовых действий) и crm-history/05 (созданное ключом).
const undoHandlers = UNDO_REGISTRY
const bulkActions: BulkActionRegistry = new Map([
  [TRANSFER_DEALS_ACTION, transferDeals],
  [MEMBER_TRANSFER_ACTION, transferMemberRecords],
  ...DEAL_BULK_REGISTRY,
  ...DEAL_CHANGE_REGISTRY,
  ...TASK_BULK_REGISTRY,
  // Откат — внутреннее действие: запускает движок отката, не POST /v1/bulk-jobs.
  [HISTORY_UNDO_ACTION, undoBulkAction(undoHandlers)],
])
// Доставка событий на адреса автоматизации (тикет crm-api/06): ключ шифрования секретов подписи
// и разрешение http/localhost (только тесты; в production API с ним не запускается, config.ts).
const webhooks = {
  secretKey: env.webhookSecretKey,
  allowInsecureUrls: env.webhookAllowInsecureUrls,
}
// Содержимое файлов: одно хранилище у маршрутов файлов и у очистки корзины.
const storage = localDiskStorage(env.storageDir)
if (webhooks.secretKey === null) {
  console.warn('WEBHOOK_SECRET_KEY не задана: адреса событий не создаются, события не отправляются')
}
// Временные файлы сверки Pipedrive, которую убили: в них данные клиентов. Убираются и без токена.
await removeReconcileLeftovers({
  db,
  databaseUrl: env.databaseUrl,
  log: (message) => console.log(message),
})
const jobs = await startJobs({
  connectionString: env.databaseUrl,
  db,
  bulkActions,
  webhooks,
  // Корзина через 30 дней — trash/purgers.ts: заметки и файлы с объектами хранилища (тикет
  // crm-history/02), сделки, контакты и организации (тикет 12).
  trashPurgers: trashPurgers(storage),
  // Опрос и ночная сверка Pipedrive (тикет crm-pipedrive-sync/16) — только с токеном.
  ...(env.pipedrive.token
    ? {
        pipedrive: {
          token: env.pipedrive.token,
          pollMinutes: env.pipedrive.pollMinutes,
          reconcileCron: env.pipedrive.reconcileCron,
          // Доля суток фоновой загрузки истории сделок (тикет crm-pipedrive-sync/19).
          backgroundShare: env.pipedrive.backgroundShare,
          minFreeMb: env.pipedrive.minFreeMb,
          // Файлы Pipedrive — в то же хранилище, что у маршрутов файлов (тикет 20).
          storage,
        },
      }
    : {}),
})
const app = createApp({
  auth,
  db,
  // Прокси настроен неверно — предупреждение в журнале процесса, а не общий счётчик молча.
  watchAddress: createAddressWatch(),
  bulk: { actions: bulkActions, enqueue: jobs.enqueueBulk },
  // Тот же реестр обработчиков, что у действия history.undo выше.
  undo: undoHandlers,
  // Окончательное удаление пользовательского поля и смена типа поля с данными — фоновые задачи
  // (fields/purge.ts, fields/retype.ts).
  fields: {
    enqueuePurge: jobs.enqueueFieldPurge,
    enqueueRetype: jobs.enqueueFieldRetype,
    enqueueIndex: jobs.enqueueFieldIndex,
    now: () => new Date(),
  },
  storage,
  webhooks,
  // «Провести заново входящие» — фоновая задача (intake/replay.ts).
  inbound: { enqueueReplay: jobs.enqueueInboundReplay },
  // Есть ли у НБУ курс добавленной валюты (currencies/rate-check.ts).
  rates: { fetch },
})

const server = serve({ fetch: app.fetch, port, ...(hostname ? { hostname } : {}) }, (info) => {
  console.log(`API слушает порт ${info.port}`)
})

// Остановка: новых запросов не берём и дожидаемся текущих, потом — текущих задач (и только
// после них отключается очередь событий), потом закрываем базу (jobs/shutdown.ts).
let stopping = false
async function shutdown(signal: string) {
  if (stopping) return
  stopping = true
  console.log(`${signal}: API останавливается`)
  await stopApi({ server, jobs, db })
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
