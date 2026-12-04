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
/** Сценарии --reset: объём данных им не важен. */
const SMALL = ['--scale', '0.02']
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

  /** id записи seed вида `table` с ключом плана `key`. */
  async function seededId(pid: string, table: string, key: string): Promise<string> {
    const row = await h.owner
      .selectFrom('external_link')
      .select('entity_id')
      .where('project_id', '=', pid)
      .where('source', '=', SEED_SOURCE)
      .where('entity_type', '=', table)
      .where('external_id', '=', key)
      .executeTakeFirst()
    if (!row) throw new Error(`нет ${table} seed ${key}`)
    return row.entity_id
  }

  async function userId(email: string): Promise<string> {
    const row = await h.owner
      .selectFrom('user')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function builtinId(pid: string, key: 'stale' | 'lost'): Promise<string> {
    const row = await h.owner
      .selectFrom('saved_filter')
      .select('id')
      .where('project_id', '=', pid)
      .where('builtin_key', '=', key)
      .executeTakeFirstOrThrow()
    return row.id
  }

  /** Проекты seed удалены целиком (каскадом) и созданы заново; пользователи seed остаются. */
  async function freshSeed() {
    await h.owner.deleteFrom('project').where('code', 'in', ['alpi', 'franch']).execute()
    expect(await runSeed(deps, SMALL)).toBe(0)
  }

  /** Фильтры проекта, кроме стартовых. */
  async function ownFilters(pid: string) {
    const rows = await h.owner
      .selectFrom('saved_filter')
      .select('id')
      .where('project_id', '=', pid)
      .where('builtin_key', 'is', null)
      .execute()
    return rows.map((r) => r.id).sort()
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
      const lost = await h.owner
        .selectFrom('saved_filter')
        .select('id')
        .where('project_id', '=', alpi)
        .where('builtin_key', '=', 'lost')
        .executeTakeFirstOrThrow()
      // Фильтр seed без «Обране» администратора (его закреплённый seed — есть).
      const contactRu = await seededId(alpi, 'saved_filter', 'filter-contact-ru')
      const seedKey = await seededId(alpi, 'api_key', 'api-key')

      // Руками: свой фильтр, «Обране» на стартовый, закреплённый свой, звёздочка на фильтре seed
      // (он остаётся), фильтр, созданный тестовым ключом seed (ключ остаётся); срок
      // неактивности одного этапа seed изменён, другого этапа — поставлен руками. Пометка seed
      // на стартовом фильтре (как от старой версии seed) его не удаляет.
      await h.owner
        .insertInto('external_link')
        .values({
          project_id: alpi,
          entity_type: 'saved_filter',
          entity_id: lost.id,
          source: SEED_SOURCE,
          external_id: 'old-seed-mark',
        })
        .execute()
      const keyOwn = await h.owner
        .insertInto('saved_filter')
        .values({
          project_id: alpi,
          entity: 'deals',
          name: 'Фільтр ключа (руками)',
          visibility: 'personal',
          api_key_id: seedKey,
          filter: JSON.stringify({ and: [{ field: 'status', op: 'eq', value: 'lost' }] }),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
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
        .insertInto('filter_favorite')
        .values({ project_id: alpi, user_id: adminId, kind: 'filter', saved_filter_id: contactRu })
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
      // Остались: свой фильтр, фильтр ключа и фильтр seed со звёздочкой человека.
      expect(
        left
          .filter((f) => f.builtin_key === null)
          .map((f) => f.id)
          .sort(),
      ).toEqual([own.id, keyOwn.id, contactRu].sort())
      expect(left.filter((f) => f.builtin_key !== null)).toHaveLength(4)
      // Тестовый ключ seed остался: на нём фильтр, созданный руками.
      expect(
        await h.owner.selectFrom('api_key').select('id').where('id', '=', seedKey).execute(),
      ).toEqual([{ id: seedKey }])
      const favorites = await h.owner
        .selectFrom('filter_favorite')
        .select(['user_id', 'saved_filter_id'])
        .where('project_id', '=', alpi)
        .orderBy('created_at')
        .execute()
      expect(favorites).toEqual([
        { user_id: adminId, saved_filter_id: stale.id },
        { user_id: adminId, saved_filter_id: contactRu },
      ])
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
      // Пометки остались только у оставшихся фильтров: seed со звёздочкой и стартового.
      const links = await h.owner
        .selectFrom('external_link')
        .select(['entity_type', 'entity_id'])
        .where('source', '=', SEED_SOURCE)
        .where('entity_type', 'in', ['saved_filter', 'filter_favorite', 'filter_pin', 'stage'])
        .execute()
      expect(links.map((l) => `${l.entity_type}:${l.entity_id}`).sort()).toEqual(
        [`saved_filter:${contactRu}`, `saved_filter:${lost.id}`].sort(),
      )
      // «Франч» без ручного удалён целиком — вместе со своими стартовыми фильтрами.
      expect(
        await h.owner.selectFrom('project').select('id').where('code', '=', 'franch').execute(),
      ).toEqual([])
    },
    SLOW,
  )

  it(
    '--reset: проект держит и один ручной фильтр (ALPI), и одно ручное «Обране» («Франч»)',
    async () => {
      await freshSeed()
      const alpi = await projectId('alpi')
      const franch = await projectId('franch')
      const adminId = await userId('seed.admin@example.com')
      const hand = await h.owner
        .insertInto('saved_filter')
        .values({
          project_id: alpi,
          entity: 'deals',
          name: 'Тільки цей фільтр (руками)',
          visibility: 'personal',
          owner_id: adminId,
          filter: JSON.stringify({ and: [{ field: 'status', op: 'eq', value: 'won' }] }),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const franchStale = await builtinId(franch, 'stale')
      await h.owner
        .insertInto('filter_favorite')
        .values({
          project_id: franch,
          user_id: adminId,
          kind: 'filter',
          saved_filter_id: franchStale,
        })
        .execute()

      expect(await runSeed(deps, ['--reset'])).toBe(0)

      expect(await projectId('alpi')).toBe(alpi)
      expect(await ownFilters(alpi)).toEqual([hand.id])
      expect(await projectId('franch')).toBe(franch)
      expect(await ownFilters(franch)).toEqual([])
      expect(
        await h.owner
          .selectFrom('filter_favorite')
          .select(['user_id', 'saved_filter_id'])
          .where('project_id', '=', franch)
          .execute(),
      ).toEqual([{ user_id: adminId, saved_filter_id: franchStale }])
    },
    SLOW,
  )

  it(
    '--reset: проект держит один ручной закреплённый; фильтр seed с ручным закреплённым остаётся; срок этапа, поставленный руками до seed, seed не трогает',
    async () => {
      await freshSeed()
      const alpi = await projectId('alpi')
      const franch = await projectId('franch')
      const adminId = await userId('seed.admin@example.com')
      const managerId = await userId('seed.manager02@example.com')
      const rottingStages = async () => {
        const { rows } = await sql<{ id: string }>`
          select s.id from stage s
          join external_link l on l.entity_id = s.id::text and l.entity_type = 'stage'
            and l.source = ${SEED_SOURCE}
          where s.project_id = ${alpi}
          order by s.position
        `.execute(h.owner)
        return rows.map((r) => r.id)
      }
      const [target] = await rottingStages()
      if (!target) throw new Error('нет этапов со сроком seed')

      // ALPI: руками — только закреплённый стартовый фильтр. «Франч»: менеджер закрепил фильтр
      // seed «Новый лид сегодня» (закреплённого seed у него на этом фильтре нет).
      const alpiLost = await builtinId(alpi, 'lost')
      await h.owner
        .insertInto('filter_pin')
        .values({ project_id: alpi, user_id: adminId, saved_filter_id: alpiLost })
        .execute()
      const newLead = await seededId(franch, 'saved_filter', 'filter-new-lead-today')
      await h.owner
        .insertInto('filter_pin')
        .values({ project_id: franch, user_id: managerId, saved_filter_id: newLead })
        .execute()

      expect(await runSeed(deps, ['--reset'])).toBe(0)

      const pins = async (pid: string) =>
        h.owner
          .selectFrom('filter_pin')
          .select(['user_id', 'saved_filter_id'])
          .where('project_id', '=', pid)
          .execute()
      expect(await projectId('alpi')).toBe(alpi)
      expect(await ownFilters(alpi)).toEqual([])
      expect(await pins(alpi)).toEqual([{ user_id: adminId, saved_filter_id: alpiLost }])
      expect(await projectId('franch')).toBe(franch)
      expect(await ownFilters(franch)).toEqual([newLead])
      expect(await pins(franch)).toEqual([{ user_id: managerId, saved_filter_id: newLead }])

      // Срок этапа-кандидата поставлен руками, пока пометки seed нет: seed его не меняет и не
      // помечает — ни при записи, ни при повторе, ни при --reset.
      await h.owner
        .updateTable('stage')
        .set({ rotting_days: 45 })
        .where('id', '=', target)
        .execute()
      const targetDays = async () =>
        (
          await h.owner
            .selectFrom('stage')
            .select('rotting_days')
            .where('id', '=', target)
            .executeTakeFirstOrThrow()
        ).rotting_days
      for (const args of [SMALL, SMALL]) {
        expect(await runSeed(deps, args)).toBe(0)
        expect(await targetDays()).toBe(45)
        expect(await rottingStages()).not.toContain(target)
      }
      expect(await runSeed(deps, ['--reset'])).toBe(0)
      expect(await targetDays()).toBe(45)
    },
    SLOW,
  )
})
