import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type CustomFilterField, type FieldType, parseFilter } from '@alpi/shared'
import { type SqlBool, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runSeed, type SeedDeps } from '../cli/seed.ts'
import { type ApiHarness, ORIGIN, startApiHarness } from '../testing/api-harness.ts'
import { totp } from '../testing/totp.ts'
import { SEED_SOURCE } from './store.ts'
import { readCredentials } from './users.ts'

// Фильтры pnpm seed в базе (тикет crm-filters/10): фильтры сделок всех трёх видимостей, фильтр
// ключа API и фильтры задач — каждый проходит parseFilter, каждый фильтр проекта находит записи
// seed через API, «Застояні» не пусты; «Обране», закреплённые и сроки неактивности этапов;
// повторный запуск без дублей; --reset удаляет только созданное seed. Стартовые фильтры проекта
// отличаются по builtin_key в базе.

const SCALE = ['--scale', '0.1']
const SLOW = 300_000

describe('фильтры pnpm seed', () => {
  let h: ApiHarness
  let deps: SeedDeps
  let credentialsFile: string
  const silent = { log: () => {}, error: () => {} }

  beforeAll(async () => {
    h = await startApiHarness('alpi_seed_filters_test')
    const dir = await mkdtemp(path.join(tmpdir(), 'alpi-seed-filters-'))
    credentialsFile = path.join(dir, 'creds.json')
    deps = {
      serviceDb: h.owner,
      databaseUrl: h.appUrl,
      appDatabaseUrl: h.appUrl,
      auth: h.auth,
      authUrl: ORIGIN,
      env: { NODE_ENV: 'test' },
      credentialsFile,
      out: silent,
    }
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function projectId(code: string): Promise<string> {
    const row = await h.owner
      .selectFrom('project')
      .select('id')
      .where('code', '=', code)
      .executeTakeFirst()
    if (!row) throw new Error(`нет проекта ${code}`)
    return row.id
  }

  /** Вход администратором seed паролем и кодом 2FA из файла учётных данных. */
  async function signInAdmin() {
    const credential = (await readCredentials(credentialsFile)).find((c) => c.role === 'admin')
    if (!credential) throw new Error('нет администратора seed')
    const browser = h.browser()
    const signIn = await browser.api('POST', '/auth/sign-in/email', {
      body: { email: credential.email, password: credential.password },
    })
    expect(signIn.status).toBe(200)
    const verified = await browser.api('POST', '/auth/two-factor/verify-totp', {
      body: { code: totp(credential.totpSecret) },
    })
    expect(verified.status).toBe(200)
    return browser
  }

  /** Фильтры seed проекта: помеченные ссылкой seed. */
  async function seedFilters(pid: string) {
    return h.owner
      .selectFrom('saved_filter as f')
      .innerJoin('external_link as l', (join) =>
        join
          .on(sql<SqlBool>`l.entity_id = f.id::text`)
          .on('l.entity_type', '=', 'saved_filter')
          .on('l.source', '=', SEED_SOURCE),
      )
      .select([
        'f.id',
        'f.entity',
        'f.name',
        'f.visibility',
        'f.owner_id',
        'f.api_key_id',
        'f.builtin_key',
        'f.filter',
      ])
      .where('f.project_id', '=', pid)
      .execute()
  }

  /** Каталог пользовательских полей проекта для parseFilter, как у API. */
  async function catalog(pid: string, entity: 'deals' | 'tasks'): Promise<CustomFilterField[]> {
    const rows = await h.owner
      .selectFrom('field_definition')
      .select(['id', 'code', 'type', 'entity'])
      .where('project_id', '=', pid)
      .where('archived_at', 'is', null)
      .execute()
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      type: r.type as FieldType,
      ...(entity === 'deals' && r.entity === 'deal' ? {} : { via: r.entity }),
    }))
  }

  /** Сколько чего создал seed: фильтры, «Обране», закреплённые, ссылки, сроки этапов. */
  async function counts() {
    const { rows } = await sql<Record<string, number>>`
      select
        (select count(*)::int from saved_filter) as filters,
        (select count(*)::int from saved_filter where builtin_key is not null) as builtins,
        (select count(*)::int from filter_favorite) as favorites,
        (select count(*)::int from filter_pin) as pins,
        (select count(*)::int from stage where rotting_days is not null) as rotting,
        (select count(*)::int from external_link where source = ${SEED_SOURCE}
          and entity_type in ('saved_filter', 'filter_favorite', 'filter_pin', 'stage')) as links
    `.execute(h.owner)
    return rows[0]
  }

  it(
    'seed создаёт фильтры всех видимостей, ключа и задач, «Обране», закреплённые и застоявшиеся сделки; повтор не дублирует',
    async () => {
      expect(await runSeed(deps, SCALE)).toBe(0)
      const admin = await signInAdmin()

      for (const code of ['alpi', 'franch']) {
        const pid = await projectId(code)
        const filters = await seedFilters(pid)
        // Стартовые четыре — от проекта, не от seed: seed их не помечает.
        expect(filters.filter((f) => f.builtin_key !== null)).toEqual([])
        const builtins = await h.owner
          .selectFrom('saved_filter')
          .select(['id', 'builtin_key'])
          .where('project_id', '=', pid)
          .where('builtin_key', 'is not', null)
          .execute()
        expect(builtins).toHaveLength(4)

        const deals = filters.filter((f) => f.entity === 'deals')
        const userDeals = deals.filter((f) => f.owner_id !== null)
        const projectDeals = userDeals.filter((f) => f.visibility === 'project')
        expect(projectDeals.length, code).toBeGreaterThanOrEqual(6)
        expect(projectDeals.length, code).toBeLessThanOrEqual(8)
        expect(userDeals.filter((f) => f.visibility === 'personal').length).toBeGreaterThan(0)
        if (code === 'alpi') {
          // Фильтры команды — только там, где есть команды.
          expect(userDeals.filter((f) => f.visibility === 'team').length).toBeGreaterThanOrEqual(1)
          // Личные — у части менеджеров, по 2–3.
          const perOwner = new Map<string, number>()
          for (const f of userDeals.filter((x) => x.visibility === 'personal')) {
            perOwner.set(f.owner_id ?? '', (perOwner.get(f.owner_id ?? '') ?? 0) + 1)
          }
          expect(perOwner.size).toBeGreaterThanOrEqual(2)
          for (const n of perOwner.values()) expect(n).toBeGreaterThanOrEqual(2)
        }
        // Фильтр тестового ключа API seed.
        const keyFilters = deals.filter((f) => f.api_key_id !== null)
        expect(keyFilters).toHaveLength(1)
        const seedKey = await h.owner
          .selectFrom('external_link')
          .select('entity_id')
          .where('project_id', '=', pid)
          .where('source', '=', SEED_SOURCE)
          .where('entity_type', '=', 'api_key')
          .executeTakeFirstOrThrow()
        expect(keyFilters[0]?.api_key_id).toBe(seedKey.entity_id)
        // Фильтры задач.
        const taskFilters = filters.filter((f) => f.entity === 'tasks')
        expect(taskFilters.length).toBeGreaterThanOrEqual(2)
        expect(taskFilters.length).toBeLessThanOrEqual(3)

        // Каждый проходит parseFilter и хранится в том виде, что он вернул.
        for (const f of filters) {
          const entity = f.entity as 'deals' | 'tasks'
          const parsed = parseFilter(entity, f.filter, await catalog(pid, entity))
          expect(parsed, `${code}: ${f.name}`).toEqual({ ok: true, filter: f.filter })
        }

        // Каждый фильтр проекта находит записи seed — через API, как список с filter_id.
        const empty: string[] = []
        for (const f of filters.filter((x) => x.visibility === 'project')) {
          const list = f.entity === 'tasks' ? 'tasks' : 'deals'
          const res = await admin.api('GET', `/v1/${list}?filter_id=${f.id}&limit=1`, {
            project: pid,
          })
          expect(res.status, `${code}: ${f.name}`).toBe(200)
          const page = (await res.json()) as { data: unknown[] }
          if (page.data.length === 0) empty.push(f.name)
        }
        expect(empty, code).toEqual([])
        // «Застояні» не пусты: сроки неактивности у 2–3 этапов и сделки на них без движения.
        const stale = builtins.find((b) => b.builtin_key === 'stale')
        const res = await admin.api('GET', `/v1/deals?filter_id=${stale?.id}&limit=1`, {
          project: pid,
        })
        expect(res.status).toBe(200)
        expect(((await res.json()) as { data: unknown[] }).data, code).toHaveLength(1)
        const rotting = await h.owner
          .selectFrom('stage')
          .select('rotting_days')
          .where('project_id', '=', pid)
          .where('rotting_days', 'is not', null)
          .execute()
        expect(rotting.length, code).toBeGreaterThanOrEqual(2)
        expect(rotting.length, code).toBeLessThanOrEqual(3)

        // «Обране» и закреплённые — у части пользователей.
        const favorites = await h.owner
          .selectFrom('filter_favorite')
          .select(['user_id', 'kind'])
          .where('project_id', '=', pid)
          .execute()
        const pins = await h.owner
          .selectFrom('filter_pin')
          .select('user_id')
          .where('project_id', '=', pid)
          .execute()
        expect(new Set(favorites.map((f) => f.kind))).toEqual(
          new Set(code === 'alpi' ? ['filter', 'user', 'team'] : ['filter', 'user']),
        )
        expect(new Set(favorites.map((f) => f.user_id)).size).toBeGreaterThanOrEqual(2)
        const pinsPerUser = new Map<string, number>()
        for (const p of pins) pinsPerUser.set(p.user_id, (pinsPerUser.get(p.user_id) ?? 0) + 1)
        expect(pinsPerUser.size).toBeGreaterThanOrEqual(2)
        for (const n of pinsPerUser.values()) {
          expect(n).toBeGreaterThanOrEqual(2)
          expect(n).toBeLessThanOrEqual(3)
        }
      }

      const first = await counts()
      expect(await runSeed(deps, SCALE)).toBe(0)
      expect(await counts()).toEqual(first)
    },
    SLOW,
  )

  it(
    '--reset удаляет фильтры, «Обране», закреплённые и сроки seed; стартовые и созданные людьми остаются',
    async () => {
      const alpi = await projectId('alpi')
      const adminId = (
        await h.owner
          .selectFrom('user')
          .select('id')
          .where('email', '=', 'seed.admin@example.com')
          .executeTakeFirstOrThrow()
      ).id
      const stale = await h.owner
        .selectFrom('saved_filter')
        .select('id')
        .where('project_id', '=', alpi)
        .where('builtin_key', '=', 'stale')
        .executeTakeFirstOrThrow()
      const seedFilter = (await seedFilters(alpi))[0]
      if (!seedFilter) throw new Error('нет фильтров seed')

      // Руками: свой фильтр, «Обране» на стартовый, закреплённый свой и звёздочка на фильтре
      // seed (уйдёт вместе с ним); срок неактивности одного этапа seed изменён, другого этапа —
      // поставлен руками.
      const own = await h.owner
        .insertInto('saved_filter')
        .values({
          project_id: alpi,
          entity: 'deals',
          name: 'Мій фільтр (руками)',
          visibility: 'personal',
          owner_id: adminId,
          filter: JSON.stringify({ and: [{ field: 'status', op: 'eq', value: 'won' }] }),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await h.owner
        .insertInto('filter_favorite')
        .values({ project_id: alpi, user_id: adminId, kind: 'filter', saved_filter_id: stale.id })
        .onConflict((oc) => oc.doNothing())
        .execute()
      await h.owner
        .insertInto('filter_pin')
        .values({ project_id: alpi, user_id: adminId, saved_filter_id: own.id })
        .execute()
      await h.owner
        .deleteFrom('filter_favorite')
        .where('user_id', '=', adminId)
        .where('saved_filter_id', '=', seedFilter.id)
        .execute()
      await h.owner
        .insertInto('filter_favorite')
        .values({
          project_id: alpi,
          user_id: adminId,
          kind: 'filter',
          saved_filter_id: seedFilter.id,
        })
        .execute()
      const seedStages = await sql<{ id: string; rotting_days: number }>`
        select s.id, s.rotting_days from stage s
        join external_link l on l.entity_id = s.id::text and l.entity_type = 'stage'
          and l.source = ${SEED_SOURCE}
        where s.project_id = ${alpi}
        order by s.position
      `.execute(h.owner)
      const [changed, ...untouched] = seedStages.rows
      if (!changed || untouched.length === 0) throw new Error('мало этапов со сроком seed')
      await h.owner
        .updateTable('stage')
        .set({ rotting_days: changed.rotting_days + 1 })
        .where('id', '=', changed.id)
        .execute()
      const handStage = await h.owner
        .selectFrom('stage')
        .select('id')
        .where('project_id', '=', alpi)
        .where('rotting_days', 'is', null)
        .where('deleted_at', 'is', null)
        .executeTakeFirstOrThrow()
      await h.owner
        .updateTable('stage')
        .set({ rotting_days: 45 })
        .where('id', '=', handStage.id)
        .execute()

      expect(await runSeed(deps, ['--reset'])).toBe(0)

      // ALPI остался: в нём есть созданное людьми.
      expect(await projectId('alpi')).toBe(alpi)
      const left = await h.owner
        .selectFrom('saved_filter')
        .select(['id', 'builtin_key'])
        .where('project_id', '=', alpi)
        .execute()
      expect(left.filter((f) => f.builtin_key === null).map((f) => f.id)).toEqual([own.id])
      expect(left.filter((f) => f.builtin_key !== null)).toHaveLength(4)
      const favorites = await h.owner
        .selectFrom('filter_favorite')
        .select(['user_id', 'saved_filter_id'])
        .where('project_id', '=', alpi)
        .execute()
      expect(favorites).toEqual([{ user_id: adminId, saved_filter_id: stale.id }])
      const pins = await h.owner
        .selectFrom('filter_pin')
        .select(['user_id', 'saved_filter_id'])
        .where('project_id', '=', alpi)
        .execute()
      expect(pins).toEqual([{ user_id: adminId, saved_filter_id: own.id }])
      const rotting = await h.owner
        .selectFrom('stage')
        .select(['id', 'rotting_days'])
        .where('project_id', '=', alpi)
        .where('rotting_days', 'is not', null)
        .orderBy('rotting_days')
        .execute()
      expect(rotting).toEqual([
        { id: changed.id, rotting_days: changed.rotting_days + 1 },
        { id: handStage.id, rotting_days: 45 },
      ])
      const links = await h.owner
        .selectFrom('external_link')
        .select('entity_type')
        .where('source', '=', SEED_SOURCE)
        .where('entity_type', 'in', ['saved_filter', 'filter_favorite', 'filter_pin', 'stage'])
        .execute()
      expect(links).toEqual([])
      // «Франч» без ручного удалён целиком — вместе со своими стартовыми фильтрами.
      expect(
        await h.owner.selectFrom('project').select('id').where('code', '=', 'franch').execute(),
      ).toEqual([])
    },
    SLOW,
  )
})
