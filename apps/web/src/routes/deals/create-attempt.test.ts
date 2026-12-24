import { describe, expect, it } from 'vitest'
import { CreateAttempt } from '../../create-attempt.ts'
import { DealAlreadyCreatedError } from './create-attempt.tsx'
import { DealsApiError } from './deals-api.ts'
import { fakeIdempotency } from './fake-idempotency.ts'

// Ключ попытки создания (тикет crm-deals/17): когда он прежний, когда новый и что бывает, если
// после неизвестного исхода изменили поля.

interface Input {
  title: string
}

function setup() {
  const server = fakeIdempotency(DealsApiError)
  const attempt = new CreateAttempt<Input, { id: string }>(
    ({ id }, { title }) => new DealAlreadyCreatedError({ id, title }),
  )
  const created: string[] = []
  /** Отказ до обработчика и до ключа: сессия, права, обрыв по дороге к серверу. */
  let before: Error | null = null
  const create = (title: string) =>
    attempt.create({ title }, async (input, key) => {
      if (before) {
        const error = before
        before = null
        server.keys.push(key)
        throw error
      }
      return server.run(key, input, async () => {
        created.push(input.title)
        return { id: `deal-${created.length}` }
      })
    })
  return {
    server,
    created,
    create,
    refuseNext: (status: number, code: string) => {
      server.refuseNext = { status, code }
    },
    failBefore: (error: Error) => {
      before = error
    },
    failure: (title: string) => create(title).catch((error: unknown) => error),
    keyCount: () => new Set(server.keys).size,
  }
}

describe('попытка создать сделку', () => {
  it('ответ потерян: повтор получает ту же сделку; после успеха ключ новый', async () => {
    const { server, created, create, failure, keyCount } = setup()
    server.loseNext = true
    expect(await failure('А')).toBeInstanceOf(TypeError)
    expect(await create('А')).toEqual({ id: 'deal-1' })
    expect(keyCount()).toBe(1)
    expect(await create('А')).toEqual({ id: 'deal-2' })
    expect(created).toEqual(['А', 'А'])
    expect(keyCount()).toBe(2)
  })

  it('запрос не дошёл, поля изменили — уходят новые, сделка одна', async () => {
    const { created, create, failure, failBefore, keyCount } = setup()
    failBefore(new TypeError('Failed to fetch'))
    await failure('А')
    expect(await create('Б')).toEqual({ id: 'deal-1' })
    expect(created).toEqual(['Б'])
    expect(keyCount()).toBe(1)
  })

  it('дошёл второй из двух вариантов — называется он', async () => {
    const { server, created, failure, failBefore } = setup()
    failBefore(new TypeError('Failed to fetch'))
    await failure('А')
    server.loseNext = true
    await failure('Б')
    const error = await failure('В')
    expect(error).toBeInstanceOf(DealAlreadyCreatedError)
    expect((error as DealAlreadyCreatedError).deal).toEqual({ id: 'deal-1', title: 'Б' })
    expect(created).toEqual(['Б'])
  })

  it('прошлую попытку сервер отклонил, ответ потерян, поля исправили — уходят новые', async () => {
    const { server, created, create, failure, refuseNext } = setup()
    refuseNext(422, 'STAGE_REQUIREMENTS_MISSING')
    server.loseNext = true
    expect(await failure('А')).toBeInstanceOf(TypeError)
    expect(await create('Б')).toEqual({ id: 'deal-1' })
    expect(created).toEqual(['Б'])
  })

  it.each([
    [401, 'UNAUTHORIZED'],
    [403, 'PROJECT_FORBIDDEN'],
    [409, 'IDEMPOTENCY_IN_PROGRESS'],
    [502, ''],
  ])('после потерянного ответа %s %s о сделке не говорит — ключ прежний', async (status, code) => {
    const { server, created, create, failure, failBefore } = setup()
    server.loseNext = true
    await failure('А')
    failBefore(new DealsApiError(status, code))
    expect(await failure('А')).toMatchObject({ status, code })
    expect(await create('А')).toEqual({ id: 'deal-1' })
    expect(created).toEqual(['А'])
  })

  // Всё, чем обработчик отклоняет создание, сервер хранит у ключа. Ни один отказ окно не запирает.
  describe.each([
    [400, 'INVALID_DEAL'],
    [403, 'PERMISSION_DENIED'],
    [403, 'CUSTOM_FIELD_READ_ONLY'],
    [404, 'CONTACT_NOT_FOUND'],
    [409, 'CONTACT_OUT_OF_SCOPE'],
    [422, 'STAGE_REQUIREMENTS_MISSING'],
  ])('сохранённый отказ %s %s', (status, code) => {
    it('потерян, поля исправили — уходят сразу', async () => {
      const { server, created, create, failure, refuseNext } = setup()
      refuseNext(status, code)
      server.loseNext = true
      await failure('А')
      expect(await create('Б')).toEqual({ id: 'deal-1' })
      expect(created).toEqual(['Б'])
    })

    it('потерян, поля прежние, причины больше нет — создаётся, прежний отказ не показан', async () => {
      const { server, created, create, failure, refuseNext } = setup()
      refuseNext(status, code)
      server.loseNext = true
      await failure('А')
      expect(await create('А')).toEqual({ id: 'deal-1' })
      expect(created).toEqual(['А'])
    })

    it.each(['А', 'Б'])(
      'запрос не дошёл, повтор отклонён — следующее нажатие (%s) проходит',
      async (next) => {
        const { created, create, failure, refuseNext, failBefore } = setup()
        failBefore(new TypeError('Failed to fetch'))
        await failure('А')
        refuseNext(status, code)
        expect(await failure('А')).toMatchObject({ status, code })
        expect(await create(next)).toEqual({ id: 'deal-1' })
        expect(created).toEqual([next])
      },
    )

    it('причина осталась — отказ свежий, а не сохранённый', async () => {
      const { server, created, failure, refuseNext } = setup()
      refuseNext(status, code)
      server.loseNext = true
      await failure('А')
      const { run } = server
      server.run = (key, body) =>
        run(key, body, () => Promise.reject(new DealsApiError(status, code)))
      expect(await failure('А')).toMatchObject({ status, code, replayed: false })
      expect(created).toEqual([])
    })
  })

  it('сделка создана, ответ потерян, прав стало меньше — 403 без заголовка ключ не меняет; права вернули — та же сделка', async () => {
    const { server, created, create, failure, keyCount } = setup()
    server.loseNext = true
    await failure('А')
    server.accessLost = true
    expect(await failure('А')).toMatchObject({ status: 403, replayed: false })
    expect(await failure('Б')).toMatchObject({ status: 403, replayed: false })
    server.accessLost = false
    expect(await create('А')).toEqual({ id: 'deal-1' })
    expect(created).toEqual(['А'])
    expect(keyCount()).toBe(1)
  })

  it('отказ на первый запрос — ключ новый: сохранённый отказ не повторится', async () => {
    const { created, create, failure, refuseNext, keyCount } = setup()
    refuseNext(403, 'PERMISSION_DENIED')
    expect(await failure('А')).toMatchObject({ status: 403 })
    expect(await create('А')).toEqual({ id: 'deal-1' })
    expect(created).toEqual(['А'])
    expect(keyCount()).toBe(2)
  })
})
