// Настройки API из переменных окружения (образец — .env.example в корне репозитория).
import { isIP } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface ApiEnv {
  databaseUrl: string
  authSecret: string
  authUrl: string
  /** Secure у cookie: везде, кроме NODE_ENV=development. */
  secureCookies: boolean
  /** Доверенные прокси перед API (TRUSTED_PROXIES): адреса и подсети CIDR через запятую. */
  trustedProxies: string[]
  /** Каталог файлов на локальном диске (STORAGE_DIR): абсолютный путь вне каталога приложения. */
  storageDir: string
  /**
   * Ключ AES-256-GCM, которым в базе зашифрованы секреты подписи адресов событий
   * (WEBHOOK_SECRET_KEY: base64 от 32 байт). null — не задан: адреса событий не создаются и
   * события не отправляются (ответ 500 и ошибка в журнале процесса).
   */
  webhookSecretKey: Buffer | null
  /**
   * WEBHOOK_ALLOW_INSECURE_URLS=1 — только для автотестов и разработки: адреса событий по
   * `http://` и на loopback (localhost, 127.0.0.1, ::1). С NODE_ENV=production API не запускается.
   */
  webhookAllowInsecureUrls: boolean
  /** Синхронизация с Pipedrive (тикет crm-pipedrive-sync/16). */
  pipedrive: PipedriveSyncEnv
}

/** Настройки опроса и сверки Pipedrive; все переменные необязательные. */
export interface PipedriveSyncEnv {
  /**
   * Токен API Pipedrive (PIPEDRIVE_API_TOKEN) — секрет владельца: только в окружении, в журнал и
   * ошибки не попадает. null — не задан: задачи опроса и сверки не ставятся.
   */
  token: string | null
  /** Опрос каждые N минут (PIPEDRIVE_SYNC_POLL_MINUTES, 1–60; по умолчанию 10). */
  pollMinutes: number
  /** Расписание ночной сверки — cron из пяти полей по Киеву (PIPEDRIVE_SYNC_RECONCILE_CRON). */
  reconcileCron: string
  /**
   * Доля суток для фоновой загрузки истории и файлов, % (PIPEDRIVE_SYNC_BACKGROUND_SHARE, 1–100;
   * по умолчанию 50 — решение владельца по В5). Её читают тикеты 19 и 20.
   */
  backgroundShare: number
  /** Сколько места ночная сверка оставляет на диске, МБ (PIPEDRIVE_SYNC_MIN_FREE_MB). */
  minFreeMb: number
}

/** Опрос Pipedrive по умолчанию — каждые 10 минут (spec.md, «Поток изменений»). */
export const DEFAULT_PIPEDRIVE_POLL_MINUTES = 10
/** Ночная сверка по умолчанию — в 02:00 по Киеву, до очистки корзины (03:00). */
export const DEFAULT_PIPEDRIVE_RECONCILE_CRON = '0 2 * * *'
/** Доля фоновой загрузки по умолчанию, % (В5). */
export const DEFAULT_PIPEDRIVE_BACKGROUND_SHARE = 50
/** Сколько места ночная сверка оставляет на диске по умолчанию, МБ (тикет crm-pipedrive-sync/40). */
export const DEFAULT_PIPEDRIVE_MIN_FREE_MB = 2048

/** Короче ключ подписи cookie и шифрования секретов 2FA не принимаем. */
const MIN_SECRET_LENGTH = 32

/**
 * Каталог приложения: apps/api при запуске из исходников, /app в образе (код — в dist). Его
 * заменяет каждая сборка и выкладка — файлы пользователей там не хранятся.
 */
const APP_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/** Читает и проверяет окружение; при ошибке бросает исключение с перечнем проблем. */
export function readApiEnv(env: NodeJS.ProcessEnv = process.env, appDir = APP_DIR): ApiEnv {
  const problems: string[] = []
  const databaseUrl = env.DATABASE_URL ?? ''
  const authSecret = env.BETTER_AUTH_SECRET ?? ''
  const authUrl = env.BETTER_AUTH_URL ?? ''
  if (!databaseUrl) problems.push('не задана DATABASE_URL')
  if (authSecret.length < MIN_SECRET_LENGTH) {
    problems.push(`BETTER_AUTH_SECRET не задана или короче ${MIN_SECRET_LENGTH} символов`)
  }
  if (!URL.canParse(authUrl)) problems.push('BETTER_AUTH_URL не задана или не адрес URL')
  const trustedProxies = (env.TRUSTED_PROXIES ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  const badProxies = trustedProxies.filter((entry) => !isAddressOrCidr(entry))
  if (badProxies.length > 0) {
    problems.push(`TRUSTED_PROXIES: не адрес и не подсеть CIDR: ${badProxies.join(', ')}`)
  }
  const storageDir = env.STORAGE_DIR ?? ''
  if (!path.isAbsolute(storageDir)) {
    problems.push('STORAGE_DIR не задана или не абсолютный путь')
  } else if (isInside(storageDir, appDir)) {
    problems.push(`STORAGE_DIR внутри каталога приложения ${appDir}: его заменяет каждая сборка`)
  }
  const webhookSecretKey = readWebhookSecretKey(env.WEBHOOK_SECRET_KEY)
  if (webhookSecretKey === undefined) {
    problems.push('WEBHOOK_SECRET_KEY: ожидается base64 от 32 байт (openssl rand -base64 32)')
  }
  const insecure = env.WEBHOOK_ALLOW_INSECURE_URLS ?? ''
  if (!['', '0', '1'].includes(insecure)) {
    problems.push('WEBHOOK_ALLOW_INSECURE_URLS: ожидается 1 или 0')
  }
  const webhookAllowInsecureUrls = insecure === '1'
  if (webhookAllowInsecureUrls && env.NODE_ENV === 'production') {
    problems.push('WEBHOOK_ALLOW_INSECURE_URLS=1 запрещена при NODE_ENV=production')
  }
  const pipedrive = readPipedriveSync(env, problems)
  if (problems.length > 0) {
    throw new Error(`Окружение API не настроено: ${problems.join('; ')}`)
  }
  return {
    databaseUrl,
    authSecret,
    authUrl,
    secureCookies: env.NODE_ENV !== 'development',
    trustedProxies,
    storageDir: path.resolve(storageDir),
    webhookSecretKey: webhookSecretKey ?? null,
    webhookAllowInsecureUrls,
    pipedrive,
  }
}

/** Целое из строки в пределах; пусто — `fallback`, не целое или вне пределов — undefined. */
function readInteger(value: string | undefined, min: number, max: number, fallback: number) {
  const text = value?.trim() ?? ''
  if (text === '') return fallback
  if (!/^\d{1,4}$/.test(text)) return undefined
  const n = Number(text)
  return n >= min && n <= max ? n : undefined
}

/** PIPEDRIVE_SYNC_MIN_FREE_MB; не число в границах — undefined. */
export const readMinFreeMb = (env: NodeJS.ProcessEnv) =>
  readInteger(env.PIPEDRIVE_SYNC_MIN_FREE_MB, 1, 9999, DEFAULT_PIPEDRIVE_MIN_FREE_MB)
export const MIN_FREE_MB_WRONG =
  'PIPEDRIVE_SYNC_MIN_FREE_MB: ожидается целое число мегабайт от 1 до 9999'

/** Часть поля cron: `*`, число или диапазон, с шагом или без (`*\/15`, `1-5`, `30`). */
const CRON_PART = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/

/** Пределы полей cron по порядку: минута, час, день месяца, месяц, день недели (0 и 7 — вс). */
const CRON_RANGES: readonly (readonly [number, number])[] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
]

/**
 * Поле cron — список частей через запятую (`0,30`); числа — в пределах поля, начало диапазона
 * не больше конца, шаг от 1 до верхнего предела (`*\/0`, `61`, `25` в часах — ошибка).
 */
function validCronField(field: string, [min, max]: readonly [number, number]): boolean {
  return field.split(',').every((part) => {
    const match = CRON_PART.exec(part)
    if (!match) return false
    const [, from, to, step] = match
    const within = (value: string | undefined) =>
      value === undefined || (Number(value) >= min && Number(value) <= max)
    if (!within(from) || !within(to)) return false
    if (from !== undefined && to !== undefined && Number(from) > Number(to)) return false
    return step === undefined || (Number(step) >= 1 && Number(step) <= max)
  })
}

/**
 * Минуты опроса — делители часа: cron `*\/N` срабатывает в минуты, кратные N, и при N, не
 * делящем 60 (7, 25), последний промежуток часа короче (56 → 0 — 4 минуты вместо 7).
 */
const POLL_MINUTES = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60]

/**
 * Переменные синхронизации Pipedrive. Ошибки — в `problems`, без значения токена. Пустое
 * значение (как в .env.example) — как незаданное.
 */
function readPipedriveSync(env: NodeJS.ProcessEnv, problems: string[]): PipedriveSyncEnv {
  const token = env.PIPEDRIVE_API_TOKEN?.trim() ?? ''
  if (token !== '' && !/^[\x21-\x7e]{8,200}$/.test(token)) {
    problems.push('PIPEDRIVE_API_TOKEN: ожидается токен API Pipedrive без пробелов')
  }
  const pollMinutes = readInteger(
    env.PIPEDRIVE_SYNC_POLL_MINUTES,
    1,
    60,
    DEFAULT_PIPEDRIVE_POLL_MINUTES,
  )
  if (pollMinutes === undefined || !POLL_MINUTES.includes(pollMinutes)) {
    problems.push(
      `PIPEDRIVE_SYNC_POLL_MINUTES: ожидается число минут, на которое делится час: ${POLL_MINUTES.join(', ')}`,
    )
  }
  const reconcileCron =
    env.PIPEDRIVE_SYNC_RECONCILE_CRON?.trim() || DEFAULT_PIPEDRIVE_RECONCILE_CRON
  const fields = reconcileCron.split(/\s+/)
  if (
    fields.length !== CRON_RANGES.length ||
    !fields.every((field, i) => validCronField(field, CRON_RANGES[i] ?? [0, 0]))
  ) {
    problems.push(
      'PIPEDRIVE_SYNC_RECONCILE_CRON: ожидается расписание cron из пяти полей в пределах (минута 0–59, час 0–23, день 1–31, месяц 1–12, день недели 0–7), например 0 2 * * *',
    )
  }
  const backgroundShare = readInteger(
    env.PIPEDRIVE_SYNC_BACKGROUND_SHARE,
    1,
    100,
    DEFAULT_PIPEDRIVE_BACKGROUND_SHARE,
  )
  if (backgroundShare === undefined) {
    problems.push('PIPEDRIVE_SYNC_BACKGROUND_SHARE: ожидается целое число процентов от 1 до 100')
  }
  const minFreeMb = readMinFreeMb(env)
  if (minFreeMb === undefined) problems.push(MIN_FREE_MB_WRONG)
  return {
    token: token === '' ? null : token,
    pollMinutes: pollMinutes ?? DEFAULT_PIPEDRIVE_POLL_MINUTES,
    reconcileCron,
    backgroundShare: backgroundShare ?? DEFAULT_PIPEDRIVE_BACKGROUND_SHARE,
    minFreeMb: minFreeMb ?? DEFAULT_PIPEDRIVE_MIN_FREE_MB,
  }
}

/** Расписание опроса cron: каждые `minutes` минут (60 — раз в час). */
export function pollCron(minutes: number): string {
  return minutes >= 60 ? '0 * * * *' : `*/${minutes} * * * *`
}

/** Ключ шифрования секретов адресов: не задан — null, не 32 байта base64 — undefined. */
function readWebhookSecretKey(value: string | undefined): Buffer | null | undefined {
  const text = value?.trim() ?? ''
  if (text === '') return null
  if (!/^[A-Za-z0-9+/]{43}=$/.test(text)) return undefined
  const key = Buffer.from(text, 'base64')
  return key.length === 32 ? key : undefined
}

/** `target` — сам каталог `dir` или внутри него. */
function isInside(target: string, dir: string): boolean {
  const relative = path.relative(path.resolve(dir), path.resolve(target))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** «10.0.0.1», «10.0.0.0/8», «2001:db8::/32». */
function isAddressOrCidr(entry: string): boolean {
  const [address = '', prefix, ...rest] = entry.split('/')
  const family = isIP(address)
  if (family === 0 || rest.length > 0) return false
  if (prefix === undefined) return true
  return /^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128)
}
