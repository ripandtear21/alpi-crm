import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDb, type Database, migrateToLatest } from '@alpi/db'
import {
  createTempDir,
  removeLeftovers,
  startTestDatabase,
  type TempDirKind,
  type TestDatabase,
} from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll } from 'vitest'
import { createPipedriveClient } from '../../pipedrive-filters/client.ts'
import { type LoadResult, runLoad } from '../load.ts'
import { LOAD_TOKEN } from '../load-fake.ts'
import { defaultPipelineCode, setRoute, skipPipeline } from '../routes.ts'
import { Crash, crashDb } from './crash.ts'
import { type FakePipedrive, fakePipedrive } from './fake-pipedrive.ts'

// Только для тестов первичной загрузки (тикет crm-pipedrive-sync/31): у каждого случая — своя база
// и своя выгрузка, а обрыв и ошибка записи ставятся на названную запись и снимаются.

export const NOW = new Date('2026-12-14T09:00:00Z')

export type Raw = Record<string, unknown>
export type State = FakePipedrive['state']

export interface Base {
  owner: Kysely<Database>
  app: Kysely<Database>
  appUrl: string
  archive: string
  projects: { code: string; id: string }[]
  fake: FakePipedrive
}

/** Временные папки выгрузок. До crm-build/32 папки запусков (имя — дата) лежали прямо в них. */
const ARCHIVE_DIRS: TempDirKind = {
  prefix: 'pipedrive-bench-',
  contents: /^(archive|\d{4}-\d{2}-\d{2}(-\d{1,3})?)$/,
}

let testDb: TestDatabase
let admin: Kysely<Database>
const password = randomBytes(16).toString('hex')
const opened: Base[] = []
const folders: string[] = []

const baseUrl = (name: string, app = false) => {
  const url = new URL(testDb.connectionString)
  url.pathname = `/${name}`
  if (app) Object.assign(url, { username: 'bench_app', password })
  return url.href
}

/** База-шаблон до тестов файла, уборка — после: вызвать в начале файла. */
export function loadBench(): void {
  beforeAll(async () => {
    await removeLeftovers(tmpdir(), ARCHIVE_DIRS)
    testDb = await startTestDatabase()
    admin = createDb(testDb.connectionString)
    await sql`create database bench_template`.execute(admin)
    const owner = createDb(baseUrl('bench_template'))
    try {
      await migrateToLatest(owner)
      await sql`create role bench_app login password ${sql.lit(password)} in role alpi_app`.execute(
        owner,
      )
      await owner
        .insertInto('project')
        .values([
          { code: 'alpi', name: 'ALPI' },
          { code: 'franch', name: 'Франч' },
        ])
        .execute()
      await setRoute(owner, { pipedrivePipelineId: 1, projectCode: 'alpi' })
      await setRoute(owner, { pipedrivePipelineId: 2, projectCode: 'franch' })
    } finally {
      await owner.destroy()
    }
  })

  afterAll(async () => {
    for (const base of opened) {
      await base.app.destroy()
      await base.owner.destroy()
    }
    for (const folder of folders) rmSync(folder, { recursive: true, force: true })
    await admin?.destroy()
    await testDb?.stop()
  })
}

/** Своя база и своя выгрузка: 50 сделок, их контакты, задачи и заметки (load-fake.ts) и `change`. */
export async function openBase(name: string, change: (state: State) => void): Promise<Base> {
  await sql`create database ${sql.id(name)} template bench_template`.execute(admin)
  const owner = createDb(baseUrl(name))
  const fake = fakePipedrive()
  fake.state.leads.clear()
  change(fake.state)
  const folder = await createTempDir(tmpdir(), ARCHIVE_DIRS)
  folders.push(folder)
  // Отдельно от записи о прогоне: загрузка и тесты читают папку выгрузки целиком.
  const archive = join(folder, 'archive')
  mkdirSync(archive, { mode: 0o700 })
  const base = {
    owner,
    app: createDb(baseUrl(name, true)),
    appUrl: baseUrl(name, true),
    archive,
    projects: await owner.selectFrom('project').select(['id', 'code']).execute(),
    fake,
  }
  opened.push(base)
  return base
}

/** Загрузка; null — оборвалась (stopAt). */
export async function load(
  base: Base,
  extra: Partial<Parameters<typeof runLoad>[0]> = {},
): Promise<LoadResult | null> {
  try {
    return await runLoad({
      db: base.app,
      serviceDb: base.owner,
      client: createPipedriveClient({
        token: LOAD_TOKEN,
        fetch: base.fake.fetch,
        sleep: async () => {},
        now: () => NOW.getTime(),
      }),
      archiveRoot: base.archive,
      projects: base.projects,
      dryRun: false,
      secret: LOAD_TOKEN,
      now: () => NOW,
      log: () => {},
      placeStep: 1,
      ...extra,
    })
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('обрыв теста')) throw error
    return null
  }
}

/** Чем вызвать опрос и ночную сверку базы `base`. */
export const syncOptions = (base: Base) => ({
  db: base.app,
  client: createPipedriveClient({
    token: LOAD_TOKEN,
    fetch: base.fake.fetch,
    sleep: async () => {},
    now: () => NOW.getTime(),
  }),
  now: () => NOW,
  log: () => {},
})

/** Загрузка, которая обрывается на своей записи № `at` (crash.ts); null — оборвалась. */
export async function loadUntil(base: Base, at: number): Promise<LoadResult | null> {
  const db = crashDb(base.appUrl, new Crash(at))
  try {
    return await load(base, { db })
  } finally {
    await db.destroy()
  }
}

/** Куда идут воронки: проект и код; `skipped` — «не переносить». */
export interface Settings {
  routes: Record<number, [project: string, code?: string]>
  skipped?: number[]
}

/** Ставит настройки `settings` вместо прежних мимо команды `route`: без её отказов. */
export async function setSettings({ app, projects }: Base, settings: Settings): Promise<void> {
  await app.deleteFrom('pipedrive_route').execute()
  await app.deleteFrom('pipedrive_pipeline_skip').execute()
  for (const [id, [projectCode, pipelineCode]] of Object.entries(settings.routes)) {
    await app
      .insertInto('pipedrive_route')
      .values({
        pipedrive_pipeline_id: Number(id),
        project_id: projects.find((p) => p.code === projectCode)?.id ?? '',
        pipeline_code: pipelineCode ?? defaultPipelineCode(Number(id)),
      })
      .execute()
  }
  for (const id of settings.skipped ?? []) await skipPipeline(app, id)
}

/** Загрузка обрывается перед ссылкой `type` № `id`; возвращает «дальше не обрывать». */
export async function stopAt(base: Base, type: string, id: number | string) {
  await sql`
    create function test_stop() returns trigger language plpgsql as $$
    begin
      if new.entity_type = ${sql.lit(type)} and new.external_id = ${sql.lit(String(id))} then
        raise exception 'обрыв теста';
      end if;
      return new;
    end $$
  `.execute(base.owner)
  await sql`
    create trigger test_stop before insert on external_link
      for each row execute function test_stop()
  `.execute(base.owner)
  return async () => {
    await sql`drop trigger test_stop on external_link`.execute(base.owner)
    await sql`drop function test_stop()`.execute(base.owner)
  }
}

/** Запись, которую база не принимает, — ошибка этой записи; возвращает «причина ушла». */
export async function reject(base: Base, type: string, id: number) {
  const table = type === 'user' ? 'user' : 'external_link'
  const check =
    type === 'user'
      ? sql`email <> ${sql.lit(`user${id}@example.test`)}`
      : sql`entity_type <> ${sql.lit(type)} or external_id <> ${sql.lit(String(id))}`
  await sql`alter table ${sql.table(table)} add constraint test_reject check (${check})`.execute(
    base.owner,
  )
  return () => sql`alter table ${sql.table(table)} drop constraint test_reject`.execute(base.owner)
}
