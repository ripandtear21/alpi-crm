import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PipedriveClient } from '../pipedrive-filters/client.ts'
import { type SyncDatabase, type SyncProject, startSyncDatabase } from './test-db.ts'
import { localeOf, runViewSettings, viewSettingsSummary } from './view-settings.ts'

// Личные настройки вида из Pipedrive (тикет crm-pipedrive-sync/26): настоящий PostgreSQL, роль
// приложения, поддельный Pipedrive с выдуманными данными.

let sync: SyncDatabase

/** Ключ пользовательского поля Pipedrive (выдуманный). */
const FIELD_KEY = 'a'.repeat(40)
/** Поле Pipedrive, которого в проекте нет. */
const MISSING_FIELD_KEY = 'b'.repeat(40)
const PD_PIPELINE = 7

const USERS = [
  { id: 1, email: 'Ru.Manager@Example.test', locale: 'ru_RU', lang: 4, active_flag: true },
  { id: 2, email: 'changed@example.test', locale: 'ru_RU', active_flag: true },
  { id: 3, email: 'us@example.test', locale: 'en_US', active_flag: true },
  { id: 4, email: 'gb@example.test', locale: 'en_GB', active_flag: true },
  { id: 5, email: 'nobody@example.test', locale: 'uk_UA', active_flag: true },
  { id: 6, email: 'owner@example.test', locale: 'uk_UA', active_flag: true },
]

const SETTINGS = {
  deal_list_columns: ['title', 'value', FIELD_KEY, 'probability', 'label', 'label_ids', 'title'],
  person_list_columns: `name,phone,${MISSING_FIELD_KEY}`,
  current_pipeline_id: PD_PIPELINE,
  list_limit: 50,
}

function fakeClient(settings: Record<string, unknown> = SETTINGS) {
  const requests: string[] = []
  const client: PipedriveClient = {
    async get(path) {
      requests.push(path)
      if (path === '/users') return USERS
      if (path === '/users/me') return USERS[5]
      if (path === '/userSettings') return settings
      throw new Error(`неожиданный запрос ${path}`)
    },
    async getAll() {
      throw new Error('списки страницами не нужны')
    },
  }
  return { client, requests }
}

const ids = {
  ru: 'vs-ru',
  changed: 'vs-changed',
  us: 'vs-us',
  gb: 'vs-gb',
  owner: 'vs-owner',
}
let fieldId: string
let crmPipelineId: string

async function roleId(project: SyncProject): Promise<string> {
  const row = await sync.owner
    .selectFrom('role')
    .select('id')
    .where('project_id', '=', project.id)
    .where('template_key', '=', 'manager')
    .executeTakeFirstOrThrow()
  return row.id
}

beforeAll(async () => {
  sync = await startSyncDatabase('alpi_sync_view_settings_test')
  const { owner, projects } = sync
  await owner
    .insertInto('user')
    .values([
      { id: ids.ru, name: 'Ру', email: 'ru.manager@example.test' },
      { id: ids.changed, name: 'Змінив', email: 'changed@example.test' },
      { id: ids.us, name: 'Ес', email: 'us@example.test' },
      { id: ids.gb, name: 'Джі', email: 'gb@example.test' },
      { id: ids.owner, name: 'Власник', email: 'owner@example.test' },
    ])
    .execute()
  // Пользователь уже выбрал в CRM украинский: перенос его не трогает.
  await owner
    .insertInto('user_preference')
    .values({ user_id: ids.changed, language: 'uk' })
    .execute()
  await owner
    .updateTable('project')
    .set({ pipedrive_mirror: true })
    .where('id', 'in', [projects.a.id, projects.b.id])
    .execute()
  // Владелец токена — участник только проекта A.
  await owner
    .insertInto('project_member')
    .values({ project_id: projects.a.id, user_id: ids.owner, role_id: await roleId(projects.a) })
    .execute()
  const group = await owner
    .insertInto('field_group')
    .values({ project_id: projects.a.id, entity: 'deal', name_uk: 'Pipedrive' })
    .returning('id')
    .executeTakeFirstOrThrow()
  const field = await owner
    .insertInto('field_definition')
    .values({
      project_id: projects.a.id,
      entity: 'deal',
      group_id: group.id,
      code: 'pd_kanal',
      name_uk: 'Канал',
      type: 'text',
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  fieldId = field.id
  crmPipelineId = projects.a.pipelineId
  await owner
    .insertInto('external_link')
    .values([
      {
        project_id: projects.a.id,
        entity_type: 'field',
        entity_id: fieldId,
        source: 'pipedrive',
        external_id: FIELD_KEY,
      },
      {
        project_id: projects.a.id,
        entity_type: 'pipeline',
        entity_id: crmPipelineId,
        source: 'pipedrive',
        external_id: String(PD_PIPELINE),
      },
    ])
    .execute()
  await owner
    .insertInto('pipedrive_route')
    .values({
      pipedrive_pipeline_id: PD_PIPELINE,
      project_id: projects.a.id,
      pipeline_code: 'sync',
    })
    .execute()
}, 120_000)

afterAll(async () => {
  await sync?.stop()
})

async function preferences() {
  return sync.owner
    .selectFrom('user_preference')
    .select([
      'user_id',
      'language',
      'date_format',
      'time_format',
      'next_task_prompt',
      'next_task_days',
      'updated_at',
    ])
    .orderBy('user_id')
    .execute()
}

async function viewSettings() {
  return sync.owner
    .selectFrom('view_setting')
    .selectAll()
    .orderBy('project_id')
    .orderBy('user_id')
    .execute()
}

describe('язык и формат из Pipedrive', () => {
  it('язык uk/ru — из языка Pipedrive или начала locale; формат en_US — us и 12 часов', () => {
    expect(localeOf({ locale: 'ru_RU' })).toEqual({
      language: 'ru',
      dateFormat: 'dmy',
      timeFormat: '24h',
    })
    expect(localeOf({ locale: 'en_US', language: { language_code: 'uk' } })).toEqual({
      language: 'uk',
      dateFormat: 'us',
      timeFormat: '12h',
    })
    expect(localeOf({ locale: 'en-us' })).toEqual({
      language: null,
      dateFormat: 'us',
      timeFormat: '12h',
    })
    expect(localeOf({ locale: 'de_DE' })).toEqual({
      language: null,
      dateFormat: 'dmy',
      timeFormat: '24h',
    })
    expect(localeOf({}).language).toBeNull()
  })
})

describe('runViewSettings', () => {
  it('--dry-run: итог как у настоящего запуска, база не меняется', async () => {
    const before = { prefs: await preferences(), views: await viewSettings() }
    const { client } = fakeClient()
    const result = await runViewSettings({ db: sync.appDb, client, dryRun: true })
    expect(result.preferencesSet).toBe(3)
    expect(result.ownerWritten).toHaveLength(1)
    expect(await preferences()).toEqual(before.prefs)
    expect(await viewSettings()).toEqual(before.views)
  })

  it('язык ru — в личных настройках; поменявший язык в CRM не тронут; en_US — формат US', async () => {
    const { client, requests } = fakeClient()
    const result = await runViewSettings({ db: sync.appDb, client })
    expect(requests).toEqual(['/users', '/users/me', '/userSettings'])
    const byUser = new Map((await preferences()).map((p) => [p.user_id, p]))
    expect(byUser.get(ids.ru)).toMatchObject({
      language: 'ru',
      date_format: 'dmy',
      time_format: '24h',
    })
    expect(byUser.get(ids.changed)).toMatchObject({ language: 'uk', date_format: 'dmy' })
    expect(byUser.get(ids.us)).toMatchObject({
      language: null,
      date_format: 'us',
      time_format: '12h',
    })
    // en_GB — всё по умолчанию: строка не пишется.
    expect(byUser.has(ids.gb)).toBe(false)
    // Владелец токена — uk_UA.
    expect(byUser.get(ids.owner)).toMatchObject({ language: 'uk' })
    expect(result).toMatchObject({
      users: 6,
      preferencesSet: 3,
      preferencesKept: 1,
      preferencesDefault: 1,
      unmatched: 1,
    })
    expect(result.userFields).toEqual(['active_flag', 'email', 'id', 'lang', 'locale'])
  })

  it('колонки владельца токена — в настройках вида его проекта; неизвестная колонка — в «не перенесено»', async () => {
    const rows = await viewSettings()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      project_id: sync.projects.a.id,
      user_id: ids.owner,
      deal_kanban_pipeline_id: crmPipelineId,
      list_columns: {
        deals: ['title', 'amount', `custom.${fieldId}`, 'labels'],
        contacts: ['name', 'phone'],
      },
    })
    const { client } = fakeClient()
    const { notTransferred } = await runViewSettings({ db: sync.appDb, client, dryRun: true })
    expect(notTransferred).toContain('колонка списка deals "probability": нет такой колонки в CRM')
    expect(notTransferred).toContain(
      `проект sync-a, колонка списка contacts "${MISSING_FIELD_KEY}": поле не перенесено в проект`,
    )
    expect(notTransferred).toContain('userSettings."list_limit": нет пары в настройках вида CRM')
    expect(notTransferred).toContain('проект sync-b: владелец токена — не действующий участник')
  })

  it('повтор ничего не меняет: настройки, записанные раньше или пользователем, не трогаются', async () => {
    const before = { prefs: await preferences(), views: await viewSettings() }
    const { client } = fakeClient({ deal_list_columns: ['stage_id'], current_pipeline_id: 99 })
    const result = await runViewSettings({ db: sync.appDb, client })
    expect(await preferences()).toEqual(before.prefs)
    expect(await viewSettings()).toEqual(before.views)
    expect(result).toMatchObject({ preferencesSet: 0, preferencesKept: 4, ownerWritten: [] })
    expect(result.notTransferred).toContain(
      'проект sync-a: у владельца токена уже есть свои настройки вида — не тронуты',
    )
    expect(result.notTransferred).toContain(
      'воронка канбана: у воронки Pipedrive нет маршрута в проект',
    )
  })

  it('строка есть из-за окна следующей задачи — язык и форматы переносятся; выбранные человеком — нет (тикет crm-tasks/20)', async () => {
    type Chosen = Partial<Record<'language' | 'date_format' | 'time_format', string>>
    const rowOf = async () => (await preferences()).find((row) => row.user_id === ids.ru)
    const runWith = async (chosen: Chosen) => {
      await sync.owner
        .updateTable('user_preference')
        .set({
          language: null,
          date_format: 'dmy',
          time_format: '24h',
          ...chosen,
          next_task_prompt: false,
          next_task_days: 5,
        })
        .where('user_id', '=', ids.ru)
        .execute()
      const before = await rowOf()
      const result = await runViewSettings({ db: sync.appDb, client: fakeClient().client })
      return { before, after: await rowOf(), result }
    }
    const choices: Chosen[] = [{ language: 'uk' }, { date_format: 'us' }, { time_format: '12h' }]
    for (const chosen of choices) {
      const { before, after, result } = await runWith(chosen)
      expect(after).toEqual(before)
      expect(result).toMatchObject({ preferencesSet: 0, preferencesKept: 4 })
    }
    const { after, result } = await runWith({})
    expect(after).toMatchObject({ language: 'ru', next_task_prompt: false, next_task_days: 5 })
    expect(result).toMatchObject({ preferencesSet: 1, preferencesKept: 3 })
  })

  it('воронка канбана — только в проекте маршрута воронки, даже если ссылка на неё есть и в другом', async () => {
    const { owner } = sync
    const project = await owner
      .insertInto('project')
      .values({ code: 'sync-c', name: 'sync-c', pipedrive_mirror: true })
      .returning('id')
      .executeTakeFirstOrThrow()
    const pipeline = await owner
      .insertInto('pipeline')
      .values({ project_id: project.id, code: 'other', name: 'Інша', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    await owner
      .insertInto('external_link')
      .values({
        project_id: project.id,
        entity_type: 'pipeline',
        entity_id: pipeline.id,
        source: 'pipedrive',
        external_id: String(PD_PIPELINE),
      })
      .execute()
    await owner
      .insertInto('project_member')
      .values({
        project_id: project.id,
        user_id: ids.owner,
        role_id: await roleId({ id: project.id, pipelineId: pipeline.id, stages: ['', ''] }),
      })
      .execute()
    const { client } = fakeClient({ current_pipeline_id: PD_PIPELINE })
    const result = await runViewSettings({ db: sync.appDb, client })
    const rows = await owner
      .selectFrom('view_setting')
      .select('user_id')
      .where('project_id', '=', project.id)
      .execute()
    expect(rows).toEqual([])
    expect(result.ownerWritten).toEqual([])
  })

  it('итог для вывода — без email пользователей', async () => {
    const { client } = fakeClient()
    const lines = viewSettingsSummary(
      await runViewSettings({ db: sync.appDb, client, dryRun: true }),
    )
    const text = lines.join('\n')
    expect(text).toContain('Не перенесено:')
    for (const user of USERS) expect(text).not.toContain(user.email.toLowerCase())
  })

  it('email в CRM сменили — настройки получает связанный человек, а не новый владелец этого email', async () => {
    const [linked, other] = ['vs-linked', 'vs-other']
    await sync.owner
      .insertInto('user')
      .values([
        { id: linked, name: 'Звʼязаний', email: 'new.address@example.test' },
        { id: other, name: 'Інший', email: 'old.address@example.test' },
      ])
      .execute()
    await sync.owner
      .insertInto('external_link')
      .values({
        project_id: sync.projects.a.id,
        entity_type: 'user',
        entity_id: linked,
        source: 'pipedrive',
        external_id: '8',
        source_email: 'old.address@example.test',
      })
      .execute()
    const { client } = fakeClient()
    const user = { id: 8, email: 'old.address@example.test', locale: 'ru_RU', active_flag: true }
    const result = await runViewSettings({
      db: sync.appDb,
      client: { ...client, get: async (path) => (path === '/users' ? [user] : client.get(path)) },
    })
    expect(result).toMatchObject({ preferencesSet: 1, unmatched: 0 })
    const owners = (await preferences()).map((row) => row.user_id)
    expect(owners).toContain(linked)
    expect(owners).not.toContain(other)
  })
})
