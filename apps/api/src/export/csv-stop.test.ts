import { get } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { serve } from '@hono/node-server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { csvResponse } from './csv.ts'

// Клиент закрыл вкладку посреди выгрузки (тикет crm-build/24): сервер Node настоящий, как в
// src/index.ts, порции — подставные. Дальше порции не читаются: иначе база работала бы на
// ушедшего до конца файла, а у сделок по контакту это минуты.

let server: ReturnType<typeof serve> | undefined

afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (server) server.close(() => resolve())
    else resolve()
  })
  server = undefined
})

describe('выгрузка CSV: клиент ушёл — порции больше не читаются', () => {
  it.each([
    ['порция меньше буфера соединения', 100],
    ['порция больше буфера: сервер ждёт, пока клиент прочтёт', 4_000_000],
  ])('%s', async (_name, size) => {
    let read = 0
    let closed = false
    async function* rows() {
      try {
        for (;;) {
          await sleep(20)
          read += 1
          yield 'x'.repeat(size)
        }
      } finally {
        closed = true
      }
    }
    const api = serve({
      fetch: () => csvResponse('test.csv', rows()),
      port: 0,
      hostname: '127.0.0.1',
    })
    server = api
    await vi.waitFor(() => expect(api.address()).not.toBeNull())
    const { port } = api.address() as AddressInfo
    await new Promise<void>((resolve, reject) => {
      const request = get({ port, host: '127.0.0.1' }, (res) => {
        res.once('data', () => {
          request.destroy()
          resolve()
        })
      })
      request.once('error', reject)
    })
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 10_000 })
    const stopped = read
    await sleep(200)
    expect(read).toBe(stopped)
  })
})
