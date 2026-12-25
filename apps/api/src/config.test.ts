import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { pollCron, readApiEnv } from './config.ts'

const BASE = {
  DATABASE_URL: 'postgres://alpi_api:x@localhost:5432/alpi_crm',
  BETTER_AUTH_SECRET: 'a'.repeat(32),
  BETTER_AUTH_URL: 'https://crm.example.test',
  STORAGE_DIR: path.resolve('/srv/alpi/files'),
}

describe('readApiEnv', () => {
  it('cookie Secure везде, кроме NODE_ENV=development', () => {
    expect(readApiEnv({ ...BASE, NODE_ENV: 'production' }).secureCookies).toBe(true)
    expect(readApiEnv(BASE).secureCookies).toBe(true)
    expect(readApiEnv({ ...BASE, NODE_ENV: 'development' }).secureCookies).toBe(false)
  })

  it('TRUSTED_PROXIES — адреса и подсети через запятую, по умолчанию пусто', () => {
    expect(readApiEnv(BASE).trustedProxies).toEqual([])
    expect(
      readApiEnv({ ...BASE, TRUSTED_PROXIES: ' 10.0.0.1, 172.16.0.0/12 ,2001:db8::/32,' })
        .trustedProxies,
    ).toEqual(['10.0.0.1', '172.16.0.0/12', '2001:db8::/32'])
  })

  it('отклоняет неверные TRUSTED_PROXIES и недостающие переменные', () => {
    expect(() => readApiEnv({ ...BASE, TRUSTED_PROXIES: '10.0.0.0/33,caddy' })).toThrow(
      /TRUSTED_PROXIES: не адрес и не подсеть CIDR: 10\.0\.0\.0\/33, caddy/,
    )
    expect(() => readApiEnv({ BETTER_AUTH_SECRET: 'short' })).toThrow(
      /DATABASE_URL.*BETTER_AUTH_SECRET.*BETTER_AUTH_URL/,
    )
  })

  it('STORAGE_DIR — абсолютный путь вне каталога приложения', () => {
    const appDir = path.resolve('/srv/alpi/app')
    expect(readApiEnv(BASE, appDir).storageDir).toBe(path.resolve('/srv/alpi/files'))
    expect(() => readApiEnv({ ...BASE, STORAGE_DIR: '' }, appDir)).toThrow(
      /STORAGE_DIR не задана или не абсолютный путь/,
    )
    expect(() => readApiEnv({ ...BASE, STORAGE_DIR: 'files' }, appDir)).toThrow(
      /STORAGE_DIR не задана или не абсолютный путь/,
    )
    for (const inside of [appDir, path.join(appDir, 'dist', 'files')]) {
      expect(() => readApiEnv({ ...BASE, STORAGE_DIR: inside }, appDir)).toThrow(
        /STORAGE_DIR внутри каталога приложения/,
      )
    }
    // Соседний каталог с тем же началом имени — не внутри.
    expect(readApiEnv({ ...BASE, STORAGE_DIR: `${appDir}-files` }, appDir).storageDir).toBe(
      `${appDir}-files`,
    )
  })

  it('по умолчанию каталог приложения — apps/api', () => {
    expect(() =>
      readApiEnv({ ...BASE, STORAGE_DIR: path.resolve(import.meta.dirname, 'files') }),
    ).toThrow(/STORAGE_DIR внутри каталога приложения/)
  })

  it('WEBHOOK_SECRET_KEY — base64 от 32 байт; не задана — null (адреса событий недоступны)', () => {
    const key = Buffer.alloc(32, 7).toString('base64')
    expect(readApiEnv({ ...BASE, WEBHOOK_SECRET_KEY: key }).webhookSecretKey).toEqual(
      Buffer.alloc(32, 7),
    )
    expect(readApiEnv(BASE).webhookSecretKey).toBeNull()
    for (const bad of ['short', Buffer.alloc(16).toString('base64'), `${key}x`]) {
      expect(() => readApiEnv({ ...BASE, WEBHOOK_SECRET_KEY: bad })).toThrow(
        /WEBHOOK_SECRET_KEY: ожидается base64 от 32 байт/,
      )
    }
  })

  it('синхронизация Pipedrive (тикет crm-pipedrive-sync/16): все переменные необязательные, пустые — по умолчанию', () => {
    const defaults = {
      token: null,
      pollMinutes: 10,
      reconcileCron: '0 2 * * *',
      backgroundShare: 50,
      minFreeMb: 2048,
    }
    expect(readApiEnv(BASE).pipedrive).toEqual(defaults)
    expect(
      readApiEnv({
        ...BASE,
        PIPEDRIVE_API_TOKEN: '',
        PIPEDRIVE_SYNC_POLL_MINUTES: '',
        PIPEDRIVE_SYNC_RECONCILE_CRON: '',
        PIPEDRIVE_SYNC_BACKGROUND_SHARE: '',
        PIPEDRIVE_SYNC_MIN_FREE_MB: '',
      }).pipedrive,
    ).toEqual(defaults)
    expect(
      readApiEnv({
        ...BASE,
        PIPEDRIVE_API_TOKEN: 'vygadanyi-token-0123456789',
        PIPEDRIVE_SYNC_POLL_MINUTES: '15',
        PIPEDRIVE_SYNC_RECONCILE_CRON: '30 1 * * 1-5',
        PIPEDRIVE_SYNC_BACKGROUND_SHARE: '30',
        PIPEDRIVE_SYNC_MIN_FREE_MB: '500',
      }).pipedrive,
    ).toEqual({
      token: 'vygadanyi-token-0123456789',
      pollMinutes: 15,
      reconcileCron: '30 1 * * 1-5',
      backgroundShare: 30,
      minFreeMb: 500,
    })
    expect(pollCron(10)).toBe('*/10 * * * *')
    expect(pollCron(60)).toBe('0 * * * *')
    // Пределы полей включительно, списки, диапазоны и шаги (тикет 16, ревью круга 1).
    for (const cron of ['59 23 31 12 7', '0,30 1-5/2 */2 1-12 0', '0 0 1 1 0']) {
      expect(
        readApiEnv({ ...BASE, PIPEDRIVE_SYNC_RECONCILE_CRON: cron }).pipedrive.reconcileCron,
      ).toBe(cron)
    }
  })

  it('синхронизация Pipedrive: неверные значения — ошибка запуска без значения токена', () => {
    const bad = 'vygadanyi token z probilom'
    const error = (() => {
      try {
        readApiEnv({ ...BASE, PIPEDRIVE_API_TOKEN: bad })
      } catch (e) {
        return (e as Error).message
      }
      return ''
    })()
    expect(error).toContain('PIPEDRIVE_API_TOKEN')
    expect(error).not.toContain(bad)
    for (const [name, value] of [
      ['PIPEDRIVE_SYNC_POLL_MINUTES', '0'],
      ['PIPEDRIVE_SYNC_POLL_MINUTES', '61'],
      ['PIPEDRIVE_SYNC_POLL_MINUTES', '5m'],
      ['PIPEDRIVE_SYNC_RECONCILE_CRON', '0 2 * *'],
      ['PIPEDRIVE_SYNC_RECONCILE_CRON', '@daily'],
      ['PIPEDRIVE_SYNC_POLL_MINUTES', '7'],
      ['PIPEDRIVE_SYNC_RECONCILE_CRON', '0 25 * * *'],
      ['PIPEDRIVE_SYNC_RECONCILE_CRON', '61 * * * *'],
      ['PIPEDRIVE_SYNC_RECONCILE_CRON', '*/0 * * * *'],
      ['PIPEDRIVE_SYNC_RECONCILE_CRON', '0 2 31-1 * *'],
      ['PIPEDRIVE_SYNC_RECONCILE_CRON', '0 2 * 13 *'],
      ['PIPEDRIVE_SYNC_BACKGROUND_SHARE', '0'],
      ['PIPEDRIVE_SYNC_BACKGROUND_SHARE', '101'],
      ['PIPEDRIVE_SYNC_MIN_FREE_MB', '0'],
      ['PIPEDRIVE_SYNC_MIN_FREE_MB', '2 ГБ'],
    ] as const) {
      expect(() => readApiEnv({ ...BASE, [name]: value }), `${name}=${value}`).toThrow(name)
    }
  })

  it('.env.example: переменные синхронизации Pipedrive — пустые', () => {
    const example = readFileSync(path.resolve(import.meta.dirname, '../../../.env.example'), 'utf8')
    for (const name of [
      'PIPEDRIVE_API_TOKEN',
      'PIPEDRIVE_SYNC_POLL_MINUTES',
      'PIPEDRIVE_SYNC_RECONCILE_CRON',
      'PIPEDRIVE_SYNC_BACKGROUND_SHARE',
      'PIPEDRIVE_SYNC_MIN_FREE_MB',
    ]) {
      expect(example).toMatch(new RegExp(`^${name}=$`, 'm'))
    }
  })

  it('WEBHOOK_ALLOW_INSECURE_URLS=1 — только вне production: с NODE_ENV=production API не запускается', () => {
    expect(readApiEnv(BASE).webhookAllowInsecureUrls).toBe(false)
    expect(
      readApiEnv({ ...BASE, NODE_ENV: 'development', WEBHOOK_ALLOW_INSECURE_URLS: '1' })
        .webhookAllowInsecureUrls,
    ).toBe(true)
    expect(() =>
      readApiEnv({ ...BASE, NODE_ENV: 'production', WEBHOOK_ALLOW_INSECURE_URLS: '1' }),
    ).toThrow(/WEBHOOK_ALLOW_INSECURE_URLS=1 запрещена при NODE_ENV=production/)
    expect(() => readApiEnv({ ...BASE, WEBHOOK_ALLOW_INSECURE_URLS: 'yes' })).toThrow(
      /WEBHOOK_ALLOW_INSECURE_URLS: ожидается 1 или 0/,
    )
  })
})

describe('docker-compose.yml', () => {
  it('сервис api получает WEBHOOK_SECRET_KEY из .env и не получает WEBHOOK_ALLOW_INSECURE_URLS', () => {
    const compose = readFileSync(
      path.resolve(import.meta.dirname, '../../../docker-compose.yml'),
      'utf8',
    ).replaceAll('\r\n', '\n')
    // Блок сервиса api: от «  api:» до следующего сервиса верхнего уровня.
    const api = /\n {2}api:\n((?: {4}.*\n|\s*\n)+)/.exec(compose)?.[1] ?? ''
    expect(api).toMatch(/\n {6}DATABASE_URL: /)
    expect(api).toContain('\n      WEBHOOK_SECRET_KEY: ${WEBHOOK_SECRET_KEY:-}\n')
    expect(api).not.toMatch(/^\s*WEBHOOK_ALLOW_INSECURE_URLS\s*:/m)
  })

  it('сервис api получает токен и настройки синхронизации с Pipedrive из .env, токена в файле нет (тикет crm-pipedrive-sync/21)', () => {
    const compose = readFileSync(
      path.resolve(import.meta.dirname, '../../../docker-compose.yml'),
      'utf8',
    ).replaceAll('\r\n', '\n')
    const api = /\n {2}api:\n((?: {4}.*\n|\s*\n)+)/.exec(compose)?.[1] ?? ''
    for (const name of [
      'PIPEDRIVE_API_TOKEN',
      'PIPEDRIVE_SYNC_POLL_MINUTES',
      'PIPEDRIVE_SYNC_RECONCILE_CRON',
      'PIPEDRIVE_SYNC_BACKGROUND_SHARE',
      'PIPEDRIVE_SYNC_MIN_FREE_MB',
    ]) {
      // Только подстановка из окружения: значение в файл не попадает.
      expect(api).toContain(`\n      ${name}: \${${name}:-}\n`)
    }
    // Настройки синхронизации, которые читает config.ts, переданы все.
    const source = readFileSync(path.resolve(import.meta.dirname, 'config.ts'), 'utf8')
    const read = new Set([...source.matchAll(/env\.(PIPEDRIVE_[A-Z_]+)/g)].map((m) => m[1]))
    expect(read.size).toBeGreaterThan(0)
    for (const name of read) expect(api, name).toContain(`      ${name}: `)
  })
})
