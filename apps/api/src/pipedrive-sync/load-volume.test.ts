import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'kysely'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { localDiskStorage } from '../storage/storage.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { runFiles } from './files.ts'
import { type LoadProject, type LoadResult, runLoad } from './load.ts'
import { REASONS } from './load-check.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { setRoute } from './routes.ts'
import { sampleRecords } from './testing/volume-api.ts'
import { compareContent } from './testing/volume-content.ts'
import { NIGHT_GONE, VOLUME_TOKEN, type Volume, volumeFake } from './testing/volume-fake.ts'

// Выгрузка, похожая на жизнь (тикет crm-pipedrive-sync/37), в малом объёме: все её виды данных доходят
// до CRM по содержимому, API отдаёт то, что задал поддельный Pipedrive, а повтор, опрос и сверка ничего
// не меняют. Полный объём с теми же проверками — замер на GitHub (docs/setup/pipedrive-sync.md).
// Тесты идут по порядку на одной базе.

const NOW = new Date('2026-12-14T09:00:00Z')
/** Каждого вида из EVERY (volume-fake.ts) — хотя бы по записи; контактов с общим номером — 80. */
const VOLUME: Volume = {
  deals: 330,
  openDeals: 150,
  archivedDeals: 20,
  dealsWithProducts: 160,
  persons: 320,
  organizations: 10,
  activities: 400,
  notes: 120,
  leads: 10,
  archivedLeads: 5,
  files: 20,
}

let h: ApiHarness
let admin: SignedInUser
let alpi: string
let projects: LoadProject[]
let first: LoadResult
const archiveRoot = mkdtempSync(join(tmpdir(), 'pipedrive-volume-'))

const client = (maxTokens?: number, night = false) =>
  createPipedriveClient({
    token: VOLUME_TOKEN,
    fetch: volumeFake(VOLUME, { night }),
    sleep: async () => {},
    now: () => NOW.getTime(),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  })
const common = () => ({ db: h.appDb, now: () => NOW, log: () => {} })
const load = () =>
  runLoad({
    ...common(),
    serviceDb: h.owner,
    client: client(),
    archiveRoot,
    projects,
    dryRun: false,
    secret: VOLUME_TOKEN,
  })

beforeAll(async () => {
  h = await startApiHarness('alpi_test_volume')
  projects = await h.owner
    .insertInto('project')
    .values([
      { code: 'alpi', name: 'ALPI' },
      { code: 'franch', name: 'Франч' },
    ])
    .returning(['id', 'code'])
    .execute()
  alpi = projects.find((p) => p.code === 'alpi')?.id ?? ''
  await setRoute(h.owner, { pipedrivePipelineId: 1, projectCode: 'alpi' })
  await setRoute(h.owner, { pipedrivePipelineId: 2, projectCode: 'franch' })
  admin = await h.signIn('owner')
  await h.addMember(alpi, admin.id, 'admin')
  first = await load()
  // Тысяча записей, у каждой — своя транзакция: на занятой машине это минуты.
}, 300_000)
afterAll(async () => {
  await h?.stop()
})

/** Чем база отличается от выгрузки: пусто — ничем; примеры — первые три. */
async function differences(files = true) {
  const found: unknown[] = []
  for await (const diff of compareContent(h.owner, VOLUME, { files })) {
    expect(diff.expected, diff.kind).toBeGreaterThan(0)
    if (diff.missing.length + diff.extra.length === 0) continue
    const cut = (lines: string[]) => lines.slice(0, 3).map((line) => line.slice(0, 400))
    found.push({ ...diff, missing: cut(diff.missing), extra: cut(diff.extra) })
  }
  return found
}
const outcomes = (result: LoadResult) =>
  Object.fromEntries(result.entities.map((e) => [e.name, e.result.outcomes]))

it('без следа не пропало ничего, у каждого пропуска — известная причина', () => {
  expect(first.checks.reduce((sum, check) => sum + check.missing, 0)).toBe(0)
  const reasons = first.checks.flatMap((check) => Object.keys(check.skipped))
  expect(reasons.filter((reason) => !Object.hasOwn(REASONS, reason))).toEqual([])
})

it('содержимое в базе — то, что в Pipedrive', async () => {
  expect(await differences(false)).toEqual([])
})

it('ссылки Google Drive переносит задача файлов; API отдаёт записи каждого вида целиком', async () => {
  const storage = localDiskStorage(mkdtempSync(join(tmpdir(), 'pipedrive-volume-files-')))
  const files = await runFiles({
    ...common(),
    storage,
    client,
    share: 100,
    dailyTokens: 1_000_000,
  })
  expect(files.failed).toEqual([])
  const app = createApp({ auth: h.auth, db: h.appDb, storage })
  const samples = await sampleRecords(
    h.owner,
    async (path) => {
      const res = await admin.call(app, 'GET', path, { project: alpi })
      expect(res.status, path).toBe(200)
      return res.json()
    },
    VOLUME,
  )
  expect(samples.length).toBeGreaterThan(30)
  for (const { kind, pipedriveId, expected, actual } of samples) {
    expect(actual, `${kind}, ${pipedriveId}`).toEqual(expected)
  }
})

it('копия человека из «Франча» ради лида не открывает чужого: ни ALPI — сотруднику «Франча», ни наоборот', async () => {
  // Лид 6 — человека 60, а его сделка 60 — во «Франче» (volume-fake.ts).
  const { rows } = await sql<{ code: string; contact: string; deals: number }>`
    select p.code, l.entity_id as contact,
      (select count(*)::int from deal d where d.primary_contact_id = l.entity_id::uuid) as deals
    from external_link l join project p on p.id = l.project_id
    where l.entity_type = 'contact' and l.external_id = '60' order by p.code
  `.execute(h.owner)
  const [here, there] = rows
  expect(rows).toEqual([
    { code: 'alpi', contact: expect.any(String), deals: 1 },
    { code: 'franch', contact: expect.any(String), deals: 1 },
  ])
  const franch = projects.find((p) => p.code === 'franch')?.id ?? ''
  const app = createApp({ auth: h.auth, db: h.appDb })
  for (const [own, other, mine, foreign, title] of [
    [alpi, franch, here, there, 'Лід 6'],
    [franch, alpi, there, here, 'Угода 60'],
  ] as const) {
    const user = await h.signIn()
    await h.addMember(own, user.id, 'admin')
    const get = (path: string, project: string) => user.call(app, 'GET', path, { project })
    const titles = await get(`/v1/deals?contact=${mine?.contact}&status=any&archived=any`, own)
    expect(titles.status).toBe(200)
    expect(JSON.stringify(await titles.json()).match(/(Лід|Угода) \d+/g)).toEqual([title])
    expect((await get(`/v1/contacts/${mine?.contact}`, own)).status).toBe(200)
    // Ни из своего проекта, ни назвав чужой.
    expect((await get(`/v1/contacts/${foreign?.contact}`, own)).status).toBe(404)
    expect([403, 404]).toContain((await get(`/v1/contacts/${foreign?.contact}`, other)).status)
  }
})

it('повтор загрузки, опрос и сверка ничего не меняют; поле, перенесённое в другую группу, — на месте', async () => {
  const { rows } = await sql<{ id: string; group: string }>`
    select f.id, (select g.id from field_group g where g.project_id = f.project_id
      and g.entity = 'deal' and g.id <> f.group_id order by g.position desc limit 1) as "group"
    from field_definition f where f.entity = 'deal' order by f.id limit 1
  `.execute(h.owner)
  const [moved] = rows
  await sql`update field_definition set group_id = ${moved?.group} where id = ${moved?.id}`.execute(
    h.owner,
  )
  const again = outcomes(await load())
  const changed = Object.entries(again).flatMap(([name, found]) =>
    ['created', 'updated', 'deleted', 'trashed']
      .filter((outcome) => (found[outcome] ?? 0) > 0)
      .map((outcome) => `${name} ${outcome} ${found[outcome]}`),
  )
  expect(changed).toEqual([])
  await runPoll({ ...common(), client: client() })
  await runReconcile({ ...common(), client: client() })

  const { group_id } = await h.owner
    .selectFrom('field_definition')
    .select('group_id')
    .where('id', '=', moved?.id ?? '')
    .executeTakeFirstOrThrow()
  expect(group_id).toBe(moved?.group)
  // Кроме группы поля, которую сменили здесь, база — та же выгрузка.
  const rest = (await differences()) as { kind: string; missing: string[]; extra: string[] }[]
  expect(rest.map((d) => [d.kind, d.extra.length])).toEqual([['поля сделок и их группы', 1]])
}, 240_000)

it('ночью исчезла посторонняя сделка — из базы ушла только она: правленые задачи и заметки на своих местах', async () => {
  const before = (await differences()) as { kind: string }[]
  await runReconcile({ ...common(), client: client(undefined, true) })
  const { rows } = await sql<{ n: number }>`
    select (select count(*)::int from task where updated_at = '2026-01-11T10:00:00Z')
      + (select count(*)::int from note where updated_at = '2026-01-11T10:00:00Z') as n
  `.execute(h.owner)
  expect(rows[0]?.n).toBeGreaterThan(50)
  const after = (await differences()) as { kind: string; missing: string[]; extra: string[] }[]
  const gone = after.filter((d) => !before.some((b) => b.kind === d.kind))
  expect(gone.map((d) => [d.kind, d.missing.map((line) => line.split('|')[0]), d.extra])).toEqual([
    ['сделки', [String(NIGHT_GONE)], []],
    ['значения полей сделок', [String(NIGHT_GONE)], []],
  ])
}, 240_000)
