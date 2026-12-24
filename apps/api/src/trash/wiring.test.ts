import { afterAll, describe, expect, it, vi } from 'vitest'
import type { FileStorage } from '../storage/storage.ts'
import type { TrashRegistry } from './purge.ts'

// Рабочий запуск API (apps/api/src/index.ts, тикет crm-history/02): задача очистки корзины
// получает реестр с заметками и файлами, и у неё то же хранилище, что у маршрутов файлов, —
// иначе файл из корзины через 30 дней ушёл бы без объекта в хранилище или не ушёл бы вовсе.
// База, вход, очередь и сервер подменены: проверяется только сборка зависимостей.

const seen = vi.hoisted(() => ({
  trashPurgers: undefined as TrashRegistry | undefined,
  appStorage: undefined as FileStorage | undefined,
  storages: [] as FileStorage[],
  purgerStorages: [] as FileStorage[],
}))

vi.mock('../config.ts', () => ({
  readApiEnv: () => ({
    databaseUrl: 'postgres://wiring.invalid/alpi',
    authSecret: 'x'.repeat(32),
    authUrl: 'http://localhost:3000',
    secureCookies: false,
    trustedProxies: [],
    storageDir: '/nonexistent/alpi-wiring',
    webhookSecretKey: null,
    webhookAllowInsecureUrls: false,
    // Синхронизация Pipedrive (тикет crm-pipedrive-sync/16): без токена задачи не ставятся.
    pipedrive: {
      token: null,
      pollMinutes: 10,
      reconcileCron: '0 2 * * *',
      backgroundShare: 50,
      minFreeMb: 2048,
    },
  }),
  pollCron: (minutes: number) => `*/${minutes} * * * *`,
}))
vi.mock('@alpi/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alpi/db')>()),
  createDb: () => ({}),
  assertRestrictedRole: async () => undefined,
}))
vi.mock('../auth/auth.ts', () => ({ createAuth: () => ({}) }))
vi.mock('@hono/node-server', () => ({ serve: () => ({ close: () => undefined }) }))
vi.mock('../jobs/jobs.ts', () => ({
  startJobs: async (options: { trashPurgers: TrashRegistry }) => {
    seen.trashPurgers = options.trashPurgers
    return {}
  },
}))
vi.mock('../app.ts', () => ({
  createApp: (deps: { storage: FileStorage }) => {
    seen.appStorage = deps.storage
    return { fetch: () => new Response(null) }
  },
}))
vi.mock('../storage/storage.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../storage/storage.ts')>()
  return {
    ...actual,
    localDiskStorage: (root: string) => {
      const storage = actual.localDiskStorage(root)
      seen.storages.push(storage)
      return storage
    },
  }
})
vi.mock('./purgers.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./purgers.ts')>()
  return {
    ...actual,
    trashPurgers: (storage: FileStorage) => {
      seen.purgerStorages.push(storage)
      return actual.trashPurgers(storage)
    },
  }
})

describe('рабочий запуск API', () => {
  const listeners = { SIGTERM: process.listeners('SIGTERM'), SIGINT: process.listeners('SIGINT') }

  afterAll(() => {
    // index.ts вешает обработчики остановки: тесту они не нужны.
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      for (const listener of process.listeners(signal)) {
        if (!listeners[signal].includes(listener)) process.off(signal, listener)
      }
    }
  })

  it('задача очистки корзины получает заметки и файлы с хранилищем маршрутов файлов', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await import('../index.ts')
    expect([...(seen.trashPurgers?.keys() ?? [])]).toEqual([
      'note',
      'file',
      'task',
      'deal',
      'contact',
      'organization',
      'pipedrive_unmapped',
    ])
    expect(seen.storages).toHaveLength(1)
    expect(seen.appStorage).toBe(seen.storages[0])
    expect(seen.purgerStorages).toEqual([seen.storages[0]])
  })
})
