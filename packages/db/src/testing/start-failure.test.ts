import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sql } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDb } from '../index.ts'
import {
  findFreePort,
  type StartTestDatabaseOptions,
  startTestDatabase,
  type TestDatabase,
} from './index.ts'

const V4 = '127.0.0.1'
const V6 = '::1'

describe('startTestDatabase при сбое запуска PostgreSQL', () => {
  const servers: Server[] = []
  let testDb: TestDatabase | undefined
  let parentDir: string

  beforeEach(async () => {
    parentDir = await mkdtemp(path.join(tmpdir(), 'alpi-start-failure-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await testDb?.stop()
    testDb = undefined
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))))
    await rm(parentDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  // Без ограничения ожидания pg.stop() вызов висел бы бесконечно, и тест падал бы по таймауту.
  // Время не сравниваем с порогом: под нагрузкой одна только initdb занимает больше 20 с.
  // Порт, занятый только на IPv4, — тоже занят: по адресу подключения отвечает чужой процесс.
  it.each([{ hosts: [V4, V6] }, { hosts: [V4] }])(
    'на занятом заданном порту ($hosts) отклоняется, а не висит, отдаёт журнал запуска, удаляет временную папку и не повторяет запуск',
    {
      timeout: 120_000,
    },
    async ({ hosts }) => {
      const port = await occupyPort(servers, hosts)
      const findPort = vi.fn(findFreePort)

      const message = await startError({ port, findPort, parentDir })

      expect(message).toMatch(/^embedded PostgreSQL не запустился:\n/)
      // В журнале сервера есть строка о порте, который не удалось занять.
      expect(message).toContain(String(port))
      expect(launches(message)).toBe(1)
      expect(findPort).not.toHaveBeenCalled()
      expect(await readdir(parentDir)).toEqual([])
    },
  )

  it.each([{ hosts: [V4, V6] }, { hosts: [V4] }])(
    'порт заняли до запуска ($hosts) — база запускается на другом порту',
    {
      timeout: 120_000,
    },
    async ({ hosts }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const busy = await occupyPort(servers, hosts)
      const findPort = vi.fn(findFreePort).mockResolvedValueOnce(busy)

      testDb = await startTestDatabase({ findPort, parentDir })

      expect(findPort).toHaveBeenCalledTimes(2)
      const port = Number(new URL(testDb.connectionString).port)
      expect(port).not.toBe(busy)
      // По адресу подключения отвечает именно эта база.
      const db = createDb(testDb.connectionString)
      try {
        const { rows } = await sql<{ port: string }>`show port`.execute(db)
        expect(rows).toEqual([{ port: String(port) }])
      } finally {
        await db.destroy()
      }
      // Папки неудачной попытки нет, осталась одна — работающей базы.
      expect(await readdir(parentDir)).toHaveLength(1)
      // Повтор виден в выводе тестов вместе с журналом попытки.
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toContain(`already running on port ${busy}?`)
    },
  )

  it('каждый найденный порт занят — три повтора и ошибка с журналом всех попыток', {
    timeout: 240_000,
  }, async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ports: number[] = []
    const findPort = async () => {
      const port = await occupyPort(servers, [V4])
      ports.push(port)
      return port
    }

    const message = await startError({ findPort, parentDir })

    expect(ports).toHaveLength(4)
    expect(message).toMatch(/^embedded PostgreSQL не запустился:\n/)
    for (const port of ports) {
      expect(message).toContain(`already running on port ${port}?`)
    }
    expect(launches(message)).toBe(4)
    expect(await readdir(parentDir)).toEqual([])
  })

  it('другая ошибка запуска — одна попытка и прежний текст ошибки', {
    timeout: 120_000,
  }, async () => {
    // Такого порта не бывает: сервер завершается из-за настройки, а не из-за занятого порта.
    const findPort = vi.fn(async () => 70_000)

    const message = await startError({ findPort, parentDir })

    expect(findPort).toHaveBeenCalledTimes(1)
    expect(message).toMatch(/^embedded PostgreSQL не запустился:\n/)
    expect(message).toContain('70000')
    expect(message).not.toContain('Попытка')
    expect(await readdir(parentDir)).toEqual([])
  })
})

/** Текст ошибки запуска. Если база всё-таки запустилась, гасит её и роняет тест. */
async function startError(options: StartTestDatabaseOptions): Promise<string> {
  const result = await startTestDatabase(options).catch((e: unknown) => e)
  if (result instanceof Error) {
    return result.message
  }
  await (result as TestDatabase).stop()
  throw new Error('База запустилась, хотя не должна была')
}

/** Сколько раз сервер PostgreSQL пытался запуститься, судя по журналу. */
function launches(log: string): number {
  return log.split('starting PostgreSQL').length - 1
}

/** Занимает один и тот же свободный порт на всех адресах `hosts`; первый — всегда IPv4. */
async function occupyPort(servers: Server[], hosts: string[]): Promise<number> {
  const v4 = await listen(0, V4)
  servers.push(v4)
  const address = v4.address()
  if (!address || typeof address !== 'object') {
    throw new Error('Не удалось получить порт')
  }
  if (hosts.includes(V6)) {
    // IPv6 на машине может не быть — тогда занят только IPv4.
    const v6 = await listen(address.port, V6).catch(() => undefined)
    if (v6) {
      servers.push(v6)
    }
  }
  return address.port
}

function listen(port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })
}
