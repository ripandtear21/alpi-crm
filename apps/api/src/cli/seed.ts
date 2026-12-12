// Тестовые данные для разработки, ручной проверки и приёмки (тикет crm-deals/10):
//   pnpm seed [--scale <доля>] [--allow-remote]   — создать (повторный запуск досоздаёт недостающее)
//   pnpm seed --reset [--allow-remote]            — удалить только созданное этой командой
// Работает служебной ролью (владелец таблиц) из MIGRATION_DATABASE_URL, как мигратор; схему
// не мигрирует — сначала pnpm --filter @alpi/db migrate. Пользователей заводит через Better
// Auth (нужны BETTER_AUTH_SECRET и BETTER_AUTH_URL, как у API), их пароли и секреты 2FA
// печатает и пишет в .seed-credentials.json в корне репозитория (файл вне git). Функции
// приложения (приём регистраций, слияние, надсмотрщик) — ролью приложения из DATABASE_URL, как
// API: изоляцию проектов в них держит row-level security. Данные эпика
// crm-intake (тикет crm-intake/10): источники регистраций, регистрации, журнал входящих, готовые
// дубли и слияния; ключи источников — только в том же файле, в вывод не печатаются. Данные эпика
// crm-history (тикет crm-history/08): массовые операции (свежие и старше 30 дней), выполненный
// откат, тестовый ключ API «Автоматизація (тестові дані)» и серия его запросов за последние сутки — через
// исполнитель массовых операций, движок отката и запросы ключа к приложению (createApp); секрет
// ключа — только в том же файле. Курсы эпика crm-rates (тикет crm-rates/03): выдуманные EUR и USD
// за последние 30 дней без выходных, `source = 'seed'`, только на даты без курса; в сеть seed не
// ходит, `--reset` удаляет только строки 'seed' (seed/rates.ts). Задачи эпика crm-tasks (тикет
// crm-tasks/12): у сделок, контактов и организаций, выполненные с результатом, у
// seed.manager02@example.com — задача через 20 минут и неделя календаря; прямой вставкой без
// событий (seed/tasks-store.ts), `--reset` удаляет только задачи seed. Фильтры эпика
// crm-filters (тикет crm-filters/10): фильтры сделок всех видимостей, фильтр тестового ключа
// API, фильтры задач, «Обране», закреплённые и сроки неактивности этапов с застоявшимися
// сделками (seed/filters-store.ts); `--reset` удаляет только созданное seed — стартовые фильтры
// проекта и созданное людьми остаются. Эпик crm-pipedrive-look (тикет crm-pipedrive-look/38):
// владельцы контактов и организаций, заметки сделок seed.manager02 — закреплённая, с
// форматированием и с картинкой; картинка — файл сделки в хранилище STORAGE_DIR (без неё заметка
// с картинкой не создаётся), `--reset` удаляет заметки и файлы seed вместе с содержимым.
// На проде не запускается: NODE_ENV=production — отказ; нелокальная база — только с
// --allow-remote.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createDb, type Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import { parse } from 'pg-connection-string'
import { createApp } from '../app.ts'
import { type Auth, createAuth } from '../auth/auth.ts'
import { readApiEnv } from '../config.ts'
import { DUPLICATE_SCAN_QUEUE } from '../duplicates/queue.ts'
import { WEBHOOK_FANOUT_QUEUE } from '../events/queue.ts'
import { startEventQueue } from '../jobs/jobs.ts'
import { todayIn } from '../rates/dates.ts'
import { drainSeedJobs } from '../seed/drain.ts'
import { writeFilters } from '../seed/filters-store.ts'
import { SEED_API_KEY_NAME } from '../seed/history-plan.ts'
import { writeHistory } from '../seed/history-store.ts'
import { writeIntake } from '../seed/intake-store.ts'
import { seedFileStorage } from '../seed/notes-store.ts'
import { buildSeedPlan } from '../seed/plan.ts'
import { planSeedRates, resetSeedRates, writeSeedRates } from '../seed/rates.ts'
import { findSeedProject, resetProjects, writeProject } from '../seed/store.ts'
import { writeTasks } from '../seed/tasks-store.ts'
import {
  type ApiKeySecret,
  deleteSeedUsers,
  ensureUsers,
  readApiKeySecrets,
  readCredentials,
  readSourceKeys,
  type SeedCredential,
  type SourceKey,
  writeApiKeySecrets,
  writeCredentials,
  writeSourceKeys,
} from '../seed/users.ts'

const USAGE = 'Использование: pnpm seed [--scale <доля от 0 до 1>] [--reset] [--allow-remote]'

/** Файл учётных данных по умолчанию: корень репозитория (в .gitignore). */
export const DEFAULT_CREDENTIALS_FILE = fileURLToPath(
  new URL('../../../../.seed-credentials.json', import.meta.url),
)

interface Output {
  log(message: string): void
  error(message: string): void
}

export interface SeedDeps {
  /** Подключение служебной ролью. */
  serviceDb: Kysely<Database>
  /** Строка подключения `serviceDb`: по ней проверяется, что база локальная. */
  databaseUrl: string
  /**
   * Строка подключения ролью приложения (DATABASE_URL): им работают функции приёма, слияния и
   * надсмотрщика, им же — очередь pg-boss их задач. Тоже должна быть локальной.
   */
  appDatabaseUrl: string
  auth: Auth
  /** Публичный адрес сайта (BETTER_AUTH_URL): origin запросов включения 2FA. */
  authUrl: string
  env?: NodeJS.ProcessEnv
  credentialsFile?: string
  out?: Output
  now?: Date
}

/** Адреса локальной базы; путь (начинается с «/») — unix-сокет на этой же машине. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

/**
 * Причина отказа запускаться против этой базы; null — можно. Хост — так, как его выберет `pg`:
 * из строки подключения (в том числе `?host=`), без него — PGHOST, без него — localhost.
 * PGHOST, `hostaddr` и PGHOSTADDR проверяются и сами по себе: локальными должны быть все.
 */
export function refusal(
  env: NodeJS.ProcessEnv,
  databaseUrl: string,
  allowRemote: boolean,
): string | null {
  if (env.NODE_ENV?.trim().toLowerCase() === 'production') {
    return 'NODE_ENV=production: тестовые данные на проде не создаются и не удаляются'
  }
  if (allowRemote) return null
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse(databaseUrl)
  } catch {
    return 'строку подключения к базе не удалось разобрать'
  }
  const hosts = [
    parsed.host || env.PGHOST || 'localhost',
    env.PGHOST,
    parsed.hostaddr,
    env.PGHOSTADDR,
  ].filter((host): host is string => Boolean(host))
  const remote = hosts.find((host) => !LOCAL_HOSTS.has(host) && !host.startsWith('/'))
  if (remote !== undefined) {
    return `база на ${remote} — не локальная; если это точно база разработки, добавьте --allow-remote`
  }
  return null
}

interface SeedArgs {
  reset: boolean
  allowRemote: boolean
  scale: number
}

function parseArgs(args: string[]): SeedArgs | null {
  const parsed: SeedArgs = { reset: false, allowRemote: false, scale: 1 }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--reset') parsed.reset = true
    else if (arg === '--allow-remote') parsed.allowRemote = true
    else if (arg === '--scale') {
      const scale = Number(args[++i])
      if (!(scale > 0 && scale <= 1)) return null
      parsed.scale = scale
    } else return null
  }
  return parsed
}

/**
 * Создаёт (или с `--reset` удаляет) тестовые данные. Код выхода: 0 — готово, 1 — отказ
 * (прод, нелокальная база, чужой проект с тем же кодом), 2 — неверные аргументы.
 */
export async function runSeed(deps: SeedDeps, args: string[]): Promise<number> {
  const out = deps.out ?? console
  const parsed = parseArgs(args)
  if (!parsed) {
    out.error(USAGE)
    return 2
  }
  const env = deps.env ?? process.env
  const refused = [deps.databaseUrl, deps.appDatabaseUrl]
    .map((url) => refusal(env, url, parsed.allowRemote))
    .find((reason) => reason !== null)
  if (refused !== undefined) {
    out.error(`seed не запущен: ${refused}`)
    return 1
  }
  const started = performance.now()
  const credentialsFile = deps.credentialsFile ?? DEFAULT_CREDENTIALS_FILE
  const plan = buildSeedPlan({ scale: parsed.scale, now: deps.now })
  // Хранилище файлов API (STORAGE_DIR): картинка заметки seed (тикет crm-pipedrive-look/38).
  const storage = seedFileStorage(env)

  if (parsed.reset) {
    const projects = await resetProjects(deps.serviceDb, storage)
    const users = await deleteSeedUsers(
      deps.serviceDb,
      plan.users.map((u) => u.email),
    )
    const known = await readCredentials(credentialsFile)
    await writeCredentials(
      credentialsFile,
      known.filter((c) => !users.deleted.includes(c.email)),
    )
    // Ключи удалённых источников больше не нужны.
    const keys = await readSourceKeys(credentialsFile)
    const left =
      keys.length === 0
        ? new Set<string>()
        : new Set(
            (
              await deps.serviceDb
                .selectFrom('intake_source')
                .select('id')
                .where(
                  'id',
                  'in',
                  keys.map((k) => k.sourceId),
                )
                .execute()
            ).map((r) => r.id),
          )
    await writeSourceKeys(
      credentialsFile,
      keys.filter((k) => left.has(k.sourceId)),
    )
    // И секреты удалённых тестовых ключей API.
    const apiKeys = await readApiKeySecrets(credentialsFile)
    const keptKeys =
      apiKeys.length === 0
        ? new Set<string>()
        : new Set(
            (
              await deps.serviceDb
                .selectFrom('api_key')
                .select('id')
                .where(
                  'id',
                  'in',
                  apiKeys.map((k) => k.apiKeyId),
                )
                .execute()
            ).map((r) => r.id),
          )
    await writeApiKeySecrets(
      credentialsFile,
      apiKeys.filter((k) => keptKeys.has(k.apiKeyId)),
    )
    const rates = await resetSeedRates(deps.serviceDb)
    const d = projects.deleted
    out.log(`Удалено тестовых курсов НБУ: ${rates}`)
    out.log(
      `Удалено: фильтров ${d.filters}, задач ${d.tasks}, сделок ${d.deals}, контактов ${d.contacts}, организаций ${d.organizations}, товаров ${d.products}, пользователей ${users.deleted.length}`,
    )
    const k = projects.kept
    if (k.deal + k.contact + k.organization + k.product > 0) {
      out.log(
        `Оставлены записи seed, на которые ссылаются записи, созданные руками: сделок ${k.deal}, контактов ${k.contact}, организаций ${k.organization}, товаров ${k.product}`,
      )
    }
    if (projects.deletedProjects.length > 0) {
      out.log(`Проекты удалены целиком: ${projects.deletedProjects.join(', ')}`)
    }
    if (projects.keptProjects.length > 0) {
      out.log(
        `Проекты оставлены (в них есть записи, созданные не командой seed): ${projects.keptProjects.join(', ')}`,
      )
    }
    if (users.kept.length > 0) {
      out.log(`Пользователи оставлены (на них ссылаются другие записи): ${users.kept.join(', ')}`)
    }
    out.log(`Готово за ${seconds(started)} с`)
    return 0
  }

  // Чужой проект с тем же кодом — отказ до любых записей.
  try {
    for (const project of plan.projects) await findSeedProject(deps.serviceDb, project.code)
  } catch (error) {
    out.error(`seed не запущен: ${(error as Error).message}`)
    return 1
  }

  // Курсы — по «сегодня» Киева (часовой пояс проектов seed): итоги в гривнах работают сразу.
  const rates = await writeSeedRates(
    deps.serviceDb,
    planSeedRates(todayIn('Europe/Kyiv', deps.now ?? new Date())),
  )
  out.log(`Тестовые курсы НБУ (EUR, USD): создано ${rates}`)

  const users = await ensureUsers(
    deps.serviceDb,
    deps.auth,
    deps.authUrl,
    plan.users,
    await readCredentials(credentialsFile),
    // Файл дописывается после каждого пользователя: при сбое пароли созданных не теряются.
    (credentials) => writeCredentials(credentialsFile, credentials),
  )
  out.log(`Пользователи: создано ${users.created}, всего ${plan.users.length}`)

  const adminId = users.ids.get(plan.adminKey)
  if (!adminId) throw new Error('нет администратора seed')
  const knownKeys = await readSourceKeys(credentialsFile)
  let sourceKeys: SourceKey[] = knownKeys.filter(
    (k) => !plan.projects.some((p) => p.code === k.project),
  )
  const knownApiKeys = await readApiKeySecrets(credentialsFile)
  let apiKeys: ApiKeySecret[] = knownApiKeys.filter(
    (k) => !plan.projects.some((p) => p.code === k.project),
  )
  // Роль приложения и очередь pg-boss: приём регистраций и слияние ставят задачи событий и
  // поиска дублей той же транзакцией. Выполняет их сам seed в конце (seed/drain.ts): фоновый
  // процесс API берёт задачу очереди раз в опрос, и хвост seed задержал бы живые вебхуки.
  const appDb = createDb(deps.appDatabaseUrl)
  const queue = await startEventQueue(deps.appDatabaseUrl)
  // Приложение API в процессе seed: запросы тестового ключа идут тем же путём, что снаружи.
  const app = createApp({ auth: deps.auth, db: appDb })
  try {
    for (const project of plan.projects) {
      const counts = await writeProject(deps.serviceDb, project, users.ids, plan.adminKey, storage)
      out.log(
        `«${project.name}»: создано товаров ${counts.products}, организаций ${counts.organizations}, контактов ${counts.contacts}, сделок ${counts.deals}` +
          (counts.skippedDeals > 0
            ? `; пропущено сделок ${counts.skippedDeals} (у человека уже есть открытая сделка в воронке)`
            : ''),
      )
      const n = counts.notes
      out.log(
        `«${project.name}»: создано заметок сделок ${n.notes}, картинок ${n.images}` +
          (n.skippedImages > 0
            ? `; заметок с картинкой пропущено ${n.skippedImages} (не задана STORAGE_DIR)`
            : ''),
      )
      const intake = await writeIntake(deps.serviceDb, appDb, project, adminId, knownKeys)
      sourceKeys = [...sourceKeys, ...intake.keys]
      // Ключи — в файл сразу: при сбое следующего проекта ключи этого не теряются.
      await writeSourceKeys(credentialsFile, sourceKeys)
      const c = intake.counts
      out.log(
        `«${project.name}»: создано источников ${c.sources}, регистраций ${c.registrations}, строк журнала входящих ${c.inbound}, слияний ${c.merges}; пар дублей в проекте ${c.pairs}`,
      )
      const history = await writeHistory(
        deps.serviceDb,
        appDb,
        app,
        project,
        users.ids,
        adminId,
        deps.authUrl,
        knownApiKeys,
      )
      if (history.key) apiKeys = [...apiKeys, history.key]
      // Секрет — в файл сразу: при сбое следующего проекта секрет этого не теряется.
      await writeApiKeySecrets(credentialsFile, apiKeys)
      const hc = history.counts
      out.log(
        `«${project.name}»: создано массовых операций ${hc.operations}, откатов ${hc.undos}, ручных правок ${hc.edits}, запросов тестового ключа API ${hc.keyRequests}` +
          (history.key
            ? ''
            : `; ключ «${SEED_API_KEY_NAME}» уже создан не командой seed — его запросы пропущены`),
      )
      const tasks = await writeTasks(deps.serviceDb, project, users.ids)
      out.log(
        `«${project.name}»: создано задач ${tasks.open + tasks.done} (невыполненных ${tasks.open}, выполненных ${tasks.done})`,
      )
      const filters = await writeFilters(deps.serviceDb, project, users.ids)
      out.log(
        `«${project.name}»: создано фильтров ${filters.filters}, «Обране» ${filters.favorites}, закреплённых ${filters.pins}, сроков неактивности этапов ${filters.rotting}` +
          (filters.skipped > 0
            ? `; пропущено ${filters.skipped} (нет этапа, команды, автора или ключа API)`
            : ''),
      )
    }
    // До остановки очереди событий: рассылка ставит через неё доставки адресам проекта.
    const drained = await drainSeedJobs(deps.appDatabaseUrl, appDb)
    out.log(
      `Фоновые задачи seed выполнены: рассылок событий ${drained.done[WEBHOOK_FANOUT_QUEUE]}, поисков дублей ${drained.done[DUPLICATE_SCAN_QUEUE]}` +
        (drained.failed > 0 ? `; с ошибкой ${drained.failed} (повторит фоновый процесс API)` : ''),
    )
  } finally {
    await queue.stop()
    await appDb.destroy()
  }

  printCredentials(out, users.credentials, credentialsFile)
  out.log(`Ключи источников регистраций — только в ${credentialsFile} (в вывод не печатаются)`)
  out.log(
    `Секрет тестового ключа API «${SEED_API_KEY_NAME}» — только в ${credentialsFile} (в вывод не печатается)`,
  )
  if (users.unknown.length > 0) {
    out.log(
      `Пароль неизвестен (нет в ${credentialsFile}): ${users.unknown.join(', ')} — pnpm seed --reset и заново`,
    )
  }
  out.log(`Готово за ${seconds(started)} с`)
  return 0
}

function seconds(started: number): string {
  return ((performance.now() - started) / 1000).toFixed(1)
}

function printCredentials(out: Output, credentials: SeedCredential[], file: string) {
  if (credentials.length === 0) return
  out.log(`Вход (тот же список — в ${file}):`)
  for (const c of credentials) {
    out.log(`  ${c.email}  ${c.role}  пароль ${c.password}  секрет 2FA ${c.totpSecret}`)
  }
}

function isMain(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  const url = process.env.MIGRATION_DATABASE_URL
  if (!url) {
    console.error('Не задана переменная окружения MIGRATION_DATABASE_URL (служебная роль)')
    process.exit(1)
  }
  const env = readApiEnv()
  const db = createDb(url)
  try {
    const auth = createAuth({
      db,
      secret: env.authSecret,
      baseURL: env.authUrl,
      secureCookies: env.secureCookies,
    })
    process.exitCode = await runSeed(
      {
        serviceDb: db,
        databaseUrl: url,
        appDatabaseUrl: env.databaseUrl,
        auth,
        authUrl: env.authUrl,
      },
      process.argv.slice(2),
    )
  } finally {
    await db.destroy()
  }
}
