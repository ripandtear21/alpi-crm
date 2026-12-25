import { fullPermissions, type UserPreferences } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { totp } from '../testing/totp.ts'

// Личные настройки по сессии (тикет crm-pipedrive-look/03) на настоящем PostgreSQL, API ходит
// ролью приложения. Таблица user_preference — без RLS проекта, поэтому главное здесь — чужая
// строка: пользователь B не читает и не меняет настройки пользователя A никаким запросом.
// Имена и адреса — вымышленные.

const DEFAULTS: UserPreferences = {
  language: 'uk',
  dateFormat: 'dmy',
  timeFormat: '24h',
  // Прежнее поведение окна «Запланувати наступну задачу» (тикет crm-tasks/20).
  nextTaskPrompt: true,
  nextTaskDays: 1,
  timeZone: null,
  timeZoneOffered: null,
  projectTimeZone: null,
}

/** То же, когда запрос — в проекте: ответ называет его пояс (тикет crm-build/34). */
const IN_PROJECT: UserPreferences = { ...DEFAULTS, projectTimeZone: 'Europe/Kyiv' }

describe('личные настройки по сессии', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let alice: SignedInUser
  let bob: SignedInUser
  /** Проект с украинским языком (по умолчанию). */
  let projectUk: string
  /** Проект с русским языком. */
  let projectRu: string

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  type Client = Pick<SignedInUser, 'api'>

  const read = async (user: Client, project?: string) =>
    json<UserPreferences>(
      await user.api('GET', '/me/preferences', project === undefined ? {} : { project }),
    )

  const save = (user: Client, body: unknown, project?: string) =>
    user.api('PUT', '/me/preferences', { body, ...(project === undefined ? {} : { project }) })

  /** Новая сессия того же пользователя: другой «браузер», вход паролем и кодом 2FA. */
  async function newSession(user: SignedInUser): Promise<Client> {
    const browser = h.browser()
    const signIn = await browser.api('POST', '/auth/sign-in/email', {
      body: { email: user.email, password: user.password },
    })
    expect(signIn.status).toBe(200)
    const verified = await browser.api('POST', '/auth/two-factor/verify-totp', {
      body: { code: totp(user.totpSecret) },
    })
    expect(verified.status).toBe(200)
    return browser
  }

  /** Строки таблицы пользователя `userId` — служебным подключением, мимо API. */
  const rowsOf = (userId: string) =>
    h.owner
      .selectFrom('user_preference')
      .select(['user_id', 'language', 'date_format', 'time_format'])
      .where('user_id', '=', userId)
      .execute()

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_preferences')
    admin = await h.signIn('owner')
    alice = await h.signIn()
    bob = await h.signIn()
    projectUk = (await h.createProject(admin, 'Мова UK')).id
    projectRu = (await h.createProject(admin, 'Мова RU')).id
    await h.owner
      .updateTable('project')
      .set({ default_locale: 'ru' })
      .where('id', '=', projectRu)
      .execute()
    for (const user of [alice, bob]) {
      await h.addMember(projectUk, user.id)
      await h.addMember(projectRu, user.id)
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('без входа — 401', async () => {
    expect((await h.request('GET', '/me/preferences')).status).toBe(401)
    expect((await h.request('PUT', '/me/preferences', { dateFormat: 'us' })).status).toBe(401)
  })

  it('строки нет — значения по умолчанию, строка не создаётся', async () => {
    expect(await read(alice)).toEqual(DEFAULTS)
    expect(await read(alice, projectUk)).toEqual(IN_PROJECT)
    expect(await rowsOf(alice.id)).toEqual([])
  })

  it('PUT сохраняет; повторный GET и новая сессия того же пользователя видят то же', async () => {
    const saved = await json<UserPreferences>(
      await save(alice, { language: 'ru', dateFormat: 'us', timeFormat: '12h' }),
    )
    expect(saved).toEqual({ ...DEFAULTS, language: 'ru', dateFormat: 'us', timeFormat: '12h' })
    expect(await read(alice)).toEqual(saved)
    // Настройки общие для всех проектов пользователя.
    expect(await read(alice, projectUk)).toEqual({ ...saved, projectTimeZone: 'Europe/Kyiv' })
    const again = await newSession(alice)
    expect(await read(again)).toEqual(saved)

    // Меняется только переданное поле; остальные остаются.
    expect(await json<UserPreferences>(await save(again, { timeFormat: '24h' }))).toEqual({
      ...DEFAULTS,
      language: 'ru',
      dateFormat: 'us',
      timeFormat: '24h',
    })
    expect(await read(alice)).toEqual({ ...DEFAULTS, language: 'ru', dateFormat: 'us' })
    expect(await rowsOf(alice.id)).toEqual([
      { user_id: alice.id, language: 'ru', date_format: 'us', time_format: '24h' },
    ])
  })

  it('пользователь B не читает и не меняет настройки пользователя A никаким запросом', async () => {
    await json(await save(alice, { language: 'ru', dateFormat: 'us', timeFormat: '12h' }))
    const aliceRows = await rowsOf(alice.id)

    // Чтение: у B — свои значения по умолчанию, как ни подставляй id пользователя A. Путь с id
    // своего маршрута не имеет и уходит в общий отказ (сейчас — 400 PROJECT_REQUIRED
    // projectContext): годится любой отказ без данных A.
    expect(await read(bob)).toEqual(DEFAULTS)
    for (const path of [
      `/me/preferences?userId=${alice.id}`,
      `/me/preferences?user_id=${alice.id}`,
      `/me/preferences/${alice.id}`,
    ]) {
      const res = await bob.api('GET', path)
      const text = await res.text()
      if (res.status === 200) expect(JSON.parse(text), path).toEqual(DEFAULTS)
      else expect(res.status, path).toBeGreaterThanOrEqual(400)
      expect(text, path).not.toMatch(/"us"|"12h"|"ru"/)
    }

    // Запись: id пользователя A в теле — неизвестное поле, 400; путь с id — любой отказ.
    for (const body of [
      { userId: alice.id, dateFormat: 'dmy' },
      { user_id: alice.id, dateFormat: 'dmy' },
    ]) {
      const res = await save(bob, body)
      expect(res.status, JSON.stringify(body)).toBe(400)
    }
    const byPath = await bob.api('PUT', `/me/preferences/${alice.id}`, {
      body: { dateFormat: 'dmy' },
    })
    expect(byPath.status).toBeGreaterThanOrEqual(400)
    // Своё изменение B пишет только в свою строку.
    await json(await save(bob, { dateFormat: 'dmy', timeFormat: '24h', language: 'uk' }))

    expect(await rowsOf(alice.id)).toEqual(aliceRows)
    expect(await read(alice)).toEqual({
      ...DEFAULTS,
      language: 'ru',
      dateFormat: 'us',
      timeFormat: '12h',
    })
    expect(await rowsOf(bob.id)).toEqual([
      { user_id: bob.id, language: 'uk', date_format: 'dmy', time_format: '24h' },
    ])
  })

  it('окно следующей задачи: одно на все проекты и сессии человека, чужое не видно и не изменить', async () => {
    const setting = (body: UserPreferences) => [body.nextTaskPrompt, body.nextTaskDays]
    const eve = await h.signIn()
    const mallory = await h.signIn()
    for (const user of [eve, mallory]) {
      await h.addMember(projectUk, user.id)
      await h.addMember(projectRu, user.id)
    }
    expect(setting(await read(eve, projectUk))).toEqual([true, 1])

    // Сохранено в одном проекте — действует в другом, без проекта и на другом устройстве.
    await json(await save(eve, { nextTaskPrompt: false, nextTaskDays: 5 }, projectUk))
    const device = await newSession(eve)
    for (const project of [projectUk, projectRu, undefined]) {
      expect(setting(await read(eve, project))).toEqual([false, 5])
      expect(setting(await read(device, project))).toEqual([false, 5])
    }
    // Одно поле другого не трогает, и форматы целы.
    expect(await json<UserPreferences>(await save(device, { nextTaskPrompt: true }))).toEqual({
      ...DEFAULTS,
      nextTaskDays: 5,
    })
    await json(await save(eve, { dateFormat: 'us' }))
    expect(setting(await read(eve))).toEqual([true, 5])

    expect(setting(await read(mallory, projectUk))).toEqual([true, 1])
    expect((await save(mallory, { userId: eve.id, nextTaskPrompt: false })).status).toBe(400)
    await json(await save(mallory, { nextTaskPrompt: false, nextTaskDays: 0 }))
    expect(setting(await read(mallory))).toEqual([false, 0])
    expect(setting(await read(eve))).toEqual([true, 5])
  })

  it('часовой пояс: один на все проекты и сессии; прежнее имя — нынешним; чужой не увидеть и не изменить', async () => {
    const setting = ({ timeZone, timeZoneOffered, projectTimeZone }: UserPreferences) => [
      timeZone,
      timeZoneOffered,
      projectTimeZone,
    ]
    const frank = await h.signIn()
    const grace = await h.signIn()
    for (const user of [frank, grace]) await h.addMember(projectUk, user.id)
    const projectNewYork = (await h.createProject(admin, 'Інший пояс')).id
    await h.addMember(projectNewYork, frank.id)
    await h.owner
      .updateTable('project')
      .set({ timezone: 'America/New_York' })
      .where('id', '=', projectNewYork)
      .execute()

    expect(setting(await read(frank, projectUk))).toEqual([null, null, 'Europe/Kyiv'])
    await json(await save(frank, { timeZone: 'Europe/Madrid', timeZoneOffered: 'Asia/Tokyo' }))
    const device = await newSession(frank)
    expect(setting(await read(device, projectUk))).toEqual([
      'Europe/Madrid',
      'Asia/Tokyo',
      'Europe/Kyiv',
    ])
    // Личный — один, пояс проекта — свой у каждого; без проекта и в чужом его нет.
    expect(setting(await read(device, projectNewYork))[2]).toBe('America/New_York')
    expect(setting(await read(device))).toEqual(['Europe/Madrid', 'Asia/Tokyo', null])
    expect(setting(await read(grace, projectNewYork))).toEqual([null, null, null])
    expect(setting(await read(grace, 'not-a-uuid'))[2]).toBeNull()

    // Браузер ещё называет Киев прежним именем.
    const renamed = await json<UserPreferences>(
      await save(frank, { timeZone: 'Europe/Kiev', timeZoneOffered: 'Europe/Kiev' }, projectUk),
    )
    expect(setting(renamed)).toEqual(['Europe/Kyiv', 'Europe/Kyiv', 'Europe/Kyiv'])
    // null — снова пояс проекта; остальное цело.
    await json(await save(frank, { dateFormat: 'us' }))
    await json(await save(frank, { timeZone: null }))
    expect(await read(frank)).toEqual({
      ...DEFAULTS,
      dateFormat: 'us',
      timeZoneOffered: 'Europe/Kyiv',
    })

    expect((await save(grace, { userId: frank.id, timeZone: 'Asia/Tokyo' })).status).toBe(400)
    await json(await save(grace, { timeZone: 'Asia/Tokyo' }))
    expect(setting(await read(frank))).toEqual([null, 'Europe/Kyiv', null])
  })

  it('ключ API — 403 API_KEY_NOT_ALLOWED на чтение и запись', async () => {
    const key = await createApiKey(
      h,
      admin,
      projectUk,
      await createRole(h, projectUk, fullPermissions()),
    )
    for (const [method, body] of [
      ['GET', undefined],
      ['PUT', { dateFormat: 'us' }],
    ] as const) {
      const res = await key.api(method, '/me/preferences', {
        project: projectUk,
        ...(body ? { body } : {}),
      })
      expect(res.status, method).toBe(403)
      expect((await problemOf(res)).code).toBe('API_KEY_NOT_ALLOWED')
    }
    expect(await rowsOf(admin.id)).toEqual([])
  })

  it('неизвестный формат и неверное тело — 400 INVALID_PREFERENCES с путём, настройки не меняются', async () => {
    const before = await json<UserPreferences>(
      await save(bob, { language: 'uk', dateFormat: 'dmy', timeFormat: '24h' }),
    )
    const bad: [unknown, string][] = [
      [{ dateFormat: 'mdy' }, 'dateFormat'],
      [{ dateFormat: null }, 'dateFormat'],
      [{ timeFormat: '24' }, 'timeFormat'],
      [{ language: 'en' }, 'language'],
      [{ language: 1 }, 'language'],
      // Неверное поле рядом с верным: не сохраняется ничего.
      [{ timeFormat: '12h', dateFormat: 'iso' }, 'dateFormat'],
      [{ timeFormat: '12h', theme: 'dark' }, 'theme'],
      [{ nextTaskPrompt: 0 }, 'nextTaskPrompt'],
      [{ nextTaskPrompt: false, nextTaskDays: 31 }, 'nextTaskDays'],
      [{ timeZone: 'Europe/Atlantis' }, 'timeZone'],
      [{ timeZone: 'EET' }, 'timeZone'],
      [{ timeZone: '+03:00' }, 'timeZone'],
      // Node понимает имя в любом регистре, а в списке PostgreSQL такого нет: день считают оба.
      [{ dateFormat: 'us', timeZone: 'Europe/kyiv' }, 'timeZone'],
      [{ timeZoneOffered: null }, 'timeZoneOffered'],
      [{ projectTimeZone: 'Europe/Madrid' }, 'projectTimeZone'],
      [{}, ''],
      [null, ''],
      [['us'], ''],
      ['us', ''],
    ]
    for (const [body, path] of bad) {
      const res = await save(bob, body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(await problemOf(res)).toEqual(pathError('INVALID_PREFERENCES', path))
    }
    expect(await read(bob)).toEqual(before)
  })

  describe('язык по умолчанию — язык проекта', () => {
    let carol: SignedInUser

    beforeAll(async () => {
      carol = await h.signIn()
      await h.addMember(projectUk, carol.id)
      await h.addMember(projectRu, carol.id)
    })

    it('язык не выбран — project.default_locale текущего проекта; без проекта — украинский', async () => {
      expect(await read(carol, projectRu)).toEqual({ ...IN_PROJECT, language: 'ru' })
      expect(await read(carol, projectUk)).toEqual(IN_PROJECT)
      expect(await read(carol)).toEqual(DEFAULTS)
      // Сохранение форматов язык не фиксирует: он по-прежнему из проекта.
      expect(
        await json<UserPreferences>(await save(carol, { dateFormat: 'us' }, projectRu)),
      ).toEqual({ ...IN_PROJECT, language: 'ru', dateFormat: 'us' })
      expect(await read(carol, projectUk)).toEqual({ ...IN_PROJECT, dateFormat: 'us' })
      expect((await rowsOf(carol.id))[0]?.language).toBeNull()
    })

    it('свой выбор главнее языка проекта; language: null возвращает язык проекта', async () => {
      await json(await save(carol, { language: 'uk' }, projectRu))
      expect((await read(carol, projectRu)).language).toBe('uk')
      await json(await save(carol, { language: 'ru' }))
      expect((await read(carol, projectUk)).language).toBe('ru')
      expect(await json<UserPreferences>(await save(carol, { language: null }, projectRu))).toEqual(
        { ...IN_PROJECT, language: 'ru', dateFormat: 'us' },
      )
      expect((await read(carol, projectUk)).language).toBe('uk')
    })

    it('чужой, несуществующий и неверный проект, отключённое участие — как без проекта', async () => {
      const outsider = await h.signIn()
      expect((await read(outsider, projectRu)).language).toBe('uk')
      expect((await read(outsider, '00000000-0000-4000-8000-000000000000')).language).toBe('uk')
      expect((await read(outsider, 'not-a-uuid')).language).toBe('uk')

      const leaver = await h.signIn()
      await h.addMember(projectRu, leaver.id)
      expect((await read(leaver, projectRu)).language).toBe('ru')
      await h.owner
        .updateTable('project_member')
        .set({ disabled_at: new Date() })
        .where('project_id', '=', projectRu)
        .where('user_id', '=', leaver.id)
        .execute()
      expect((await read(leaver, projectRu)).language).toBe('uk')
    })
  })
})
