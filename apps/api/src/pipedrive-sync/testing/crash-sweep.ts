import { randomBytes } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createDb, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createPipedriveClient } from '../../pipedrive-filters/client.ts'
import { LOAD_ENTITIES, type LoadEntity } from '../entities.ts'
import { failedRecords, type LoadResult, loadFailures, loadReviews, runLoad } from '../load.ts'
import { CITY_KEY, deal, LOAD_TOKEN, person } from '../load-fake.ts'
import { setRoute, skipPipeline } from '../routes.ts'
import { lead } from '../sync-fake.ts'
import { LABEL_OPTIONS } from './acceptance-data.ts'
import { CRASH_MESSAGE, Crash, crashArchive, crashDb } from './crash.ts'
import { dbContent } from './db-content.ts'
import { type FakePipedrive, fakePipedrive } from './fake-pipedrive.ts'
import { recordSets } from './record-sets.ts'

// Только для тестов: перебор обрывов загрузки (тикет crm-pipedrive-sync/31). Маленькая выгрузка,
// где не записывается по записи каждого списка, грузится с обрывом в каждой точке (crash.ts) и
// продолжается; после продолжения должно быть то же, что у загрузки без обрыва: какие сделки, задачи
// и заметки есть в CRM и с чем связаны — по номерам Pipedrive (record-sets.ts), содержимое всех
// таблиц, ошибки в итоге, строки команды об ошибках и о случаях для человека. Точка — своя база и
// своя папка архива.
//
// Часть ошибок к продолжению уходит (HEALED): записи, которым они мешали, должны дописаться.

const NOW = new Date('2026-12-14T09:00:00Z')
const T1 = '2025-03-01T08:00:00Z'
const T3 = '2025-05-03T10:45:00Z'
/** Записей между местами: обрывов между ними — на каждой сущности несколько. */
const PLACE = 2
/** Обрывов в одном тесте; идут одновременно, каждый — в своей базе. */
const TOGETHER = 6
/** Тестов на весь перебор: точек — не больше CHUNKS × TOGETHER. */
const CHUNKS = 65
/** Файлов на один перебор: CI разносит файлы по заданиям. */
const PARTS = 5

type Raw = Record<string, unknown>
/**
 * Лиды: контакта 901 с двумя открытыми сделками; не записывается; третий ждёт контакт 905; четвёртый —
 * без персоны.
 */
const LEADS = [1, 2, 3, 4].map((n) => `5f1d2c3b-0a1b-4c2d-8e3f-00000000000${n}`)
/** Поля групп «Метки» и «Franch AI» (тикет crm-pipedrive-sync/34): ключ, название, тип. */
const GROUPED = [
  [`f${'1'.padStart(39, '0')}`, 'Форма', 'text'],
  [`f${'2'.padStart(39, '0')}`, 'Score', 'double'],
] as const
const won = { status: 'won', won_time: T3, close_time: T3 }
/** Телефон контакта 901 (load-fake.ts) — и у других контактов, с другой подписью. */
const SHARED_PHONE = { value: '+380501112233', primary: true, label: 'mobile' }

/**
 * Запись до обрыва ждала связь, а потом получила свою ошибку: её транзакция откатилась, и прежняя
 * PENDING_LINK осталась открытой. Записи нет, ошибка — в итоге, досвязывание её пробует.
 */
const staleLink = (issue: { code: string; pipedrive_id: string }) =>
  issue.code === 'PENDING_LINK' &&
  FAILED.some((failed) => failed.endsWith(` ${issue.pipedrive_id}`))

/** Ссылка, которую база не принимает: ошибка записи — по одной на список. */
const REJECTED: [string, string][] = [
  ['organization', '802'],
  ['contact', '906'],
  ['deal', '1003'],
  ['lead', LEADS[1] ?? ''],
  ['deal_product', '7002'],
  ['deal_participant', '1002:908'],
  ['task', '3002'],
  ['note', '4002'],
]
/**
 * Не записываются до обрыва, а к продолжению причина ушла: контакт сделок, лида и заметки (905),
 * сделка 1017, ответственный 606.
 */
const HEALED = [
  sql`alter table external_link add constraint test_heal check (
    (entity_type || ' ' || external_id) <> all ('{"contact 905","deal 1017"}'::text[]))`,
  sql`alter table "user" add constraint test_heal check (email <> 'piznii@example.test')`,
]
/** Ошибки загрузки без обрыва; у метки, строки товара и участников — под номером сделки. */
const FAILED = [
  'user 605',
  'organization 802',
  'contact 906',
  'deal 1003',
  'deal 1005',
  'deal 1009',
  `lead ${LEADS[1]}`,
  'deal_product 1002',
  'deal_participant 1002',
  'task 3002',
  'note 4002',
].sort()

/**
 * Выгрузка: ошибка в каждом списке; то, что записывается только после обрыва (HEALED): контакта
 * 905 ждут сделки 1005 (её метку база отклоняет), 1007 и 1013, лид и заметка;
 * сделки 1099 (с товаром и своей причиной проигрыша; её контакт и его организация записаны только в
 * другой проект), контакта 998 и организации 803 нет в списках, по id они есть;
 * сделки 9999 и организации 899 нет нигде; воронку 9 не переносят. У контакта 901 в воронке 1 две
 * открытые сделки, 1001 и 1023, и лид — все с заметкой, сделки и с задачей.
 *
 * Участники (тикет crm-pipedrive-sync/36): у 1001 — 905, чей контакт записывается только после
 * обрыва, и 908; у 1002 — 908, у которого в её проекте других дел нет (строку база отклоняет); у 1023 —
 * персона 997, которой нет нигде; у дочитанной 1099 — 907. Строка 7001 — со скидкой, налогом и
 * примечанием, у 905 — должность, день рождения и мессенджер, у задачи 3001 — место.
 *
 * Чего в Pipedrive нет (тикет crm-pipedrive-sync/35): проигранная сделка 1025 — без персоны и без
 * причины; лид без персоны; задачи 3005 без даты, 3017 с неверной датой, 3023 со временем без даты.
 * Телефоны: иностранный с подписью, короткий и без цифр — у контакта 908; общий номер — у 901, 907 и
 * 909.
 */
function smallPipedrive(): FakePipedrive {
  const fake = fakePipedrive()
  const { state, extra } = fake
  const map = (records: Raw[]) => new Map(records.map((r) => [Number(r.id), r]))
  extra.dealFields.push({
    field_name: 'Мітка',
    field_code: 'label',
    field_type: 'set',
    options: LABEL_OPTIONS,
    is_custom_field: false,
  })
  // Поля сделки — в трёх группах (field-groups.ts): «Franch AI», «Метки» и «Pipedrive».
  for (const [field_code, field_name, field_type] of GROUPED) {
    extra.dealFields.push({ field_code, field_name, field_type, is_custom_field: true })
  }
  state.users = [
    ...state.users.filter((u) => u.id !== 602),
    { id: 605, name: 'Не пишеться', email: 'zlamanyi@example.test', active_flag: true },
    { id: 606, name: 'Пізній', email: 'piznii@example.test', active_flag: true },
  ]
  const org = state.organizations.get(801) ?? {}
  state.organizations = map([
    org,
    { ...org, id: 802, name: 'Не пишеться' },
    { ...org, id: 804, name: 'Пізнього', owner_id: 606 },
  ])
  state.byId.set('organizations/803', { ...org, id: 803, name: 'Нова' })
  state.persons = map([
    person(901, { org_id: 801 }),
    person(905, {
      org_id: 801,
      job_title: 'Директор',
      birthday: '1990-02-28',
      im: [{ value: 'osoba905', label: 'telegram', primary: true }],
    }),
    person(906, { org_id: null }),
    person(907, { org_id: 803, phones: [SHARED_PHONE] }),
    person(908, {
      org_id: null,
      phones: [
        { value: '+44 20 7946 0000', label: 'work' },
        { value: '101', label: 'внутрішній' },
        { value: 'немає', label: 'home' },
      ],
    }),
    person(909, { org_id: 804, owner_id: 606, phones: [SHARED_PHONE] }),
    person(932, { org_id: null }),
  ])
  state.byId.set('persons/998', person(998, { org_id: 899 }) as Raw)
  const [line] = state.dealProducts.values()
  state.participants = new Map([
    [1001, [901, 905, 908]],
    [1002, [901, 908]],
    [1023, [901, 997]],
    [1099, [909, 907]],
  ])
  state.deals = map([
    deal(1, {
      person_id: 901,
      org_id: 801,
      label_ids: [2],
      products_count: 1,
      custom_fields: { [CITY_KEY]: 'Київ-Тест', [GROUPED[0][0]]: 'заявка', [GROUPED[1][0]]: 7 },
    }),
    deal(2, { person_id: 901, products_count: 1 }),
    deal(3, { ...won, person_id: 901, products_count: 0 }),
    deal(5, { ...won, person_id: 905, label_ids: [1], products_count: 0 }),
    deal(13, { person_id: 905, products_count: 1, label_ids: [2], update_time: T3 }),
    deal(17, { person_id: 907, products_count: 0, update_time: T3 }),
    deal(7, { ...won, person_id: 905, products_count: 1 }),
    deal(9, { ...won, person_id: 998, org_id: 899, products_count: 0, label_ids: [1] }),
    deal(19, { ...won, person_id: 909, owner_id: 606, products_count: 0 }),
    deal(21, { person_id: 901, pipeline_id: 9, stage_id: 91, products_count: 0 }),
    deal(23, { person_id: 901, products_count: 0 }),
    deal(25, {
      status: 'lost',
      lost_reason: null,
      lost_time: T3,
      close_time: T3,
      person_id: null,
      products_count: 0,
    }),
  ])
  const late = { status: 'lost', lost_reason: 'Своя причина', lost_time: T3, close_time: T3 }
  const fetched = { ...late, pipeline_id: 2, stage_id: 21, person_id: 909, products_count: 1 }
  state.byId.set('deals/1099', deal(99, fetched) as Raw)
  state.dealProducts = map([
    {
      ...line,
      id: 7001,
      deal_id: 1001,
      quantity: 2.5,
      discount: 100,
      discount_type: 'amount',
      tax: 20,
      tax_method: 'exclusive',
      comments: 'Зі знижкою',
    },
    { ...line, id: 7002, deal_id: 1002 },
    { ...line, id: 7007, deal_id: 1007 },
    { ...line, id: 7013, deal_id: 1013 },
    { ...line, id: 7099, deal_id: 1099 },
  ])
  state.leads = new Map(
    LEADS.map((id, i) => [id, lead(id, { person_id: [901, 908, 905, null][i], add_time: T1 })]),
  )
  const [task] = state.activities.values()
  state.activities = map([
    { ...task, id: 3001, deal_id: 1001, location: { value: 'Київ, вул. Вигадана, 1' } },
    { ...task, id: 3002, deal_id: 1001 },
    { ...task, id: 3005, deal_id: 1005, due_date: null },
    { ...task, id: 3009, deal_id: null, person_id: 901, org_id: 803 },
    { ...task, id: 3013, deal_id: 1013 },
    { ...task, id: 3017, deal_id: 1017, due_date: '2025-02-30' },
    { ...task, id: 3019, deal_id: 1001, owner_id: 606 },
    { ...task, id: 3021, deal_id: 1021 },
    { ...task, id: 3023, deal_id: 1023, due_date: null, due_time: '07:30' },
    { ...task, id: 3099, deal_id: 1099 },
  ])
  const note = [...state.notes.values()][1]
  state.notes = map([
    { ...note, id: 4001, deal_id: 1001 },
    { ...note, id: 4002, deal_id: 1001 },
    { ...note, id: 4005, deal_id: 1005 },
    { ...note, id: 4009, deal_id: 9999 },
    { ...note, id: 4013, deal_id: null, person_id: 905, org_id: 801 },
    { ...note, id: 4015, deal_id: null, lead_id: LEADS[0] },
    { ...note, id: 4019, deal_id: 1001, user_id: 606 },
    { ...note, id: 4021, deal_id: 1021 },
    { ...note, id: 4023, deal_id: 1023 },
  ])
  return fake
}

interface Outcome {
  records: string[]
  content: Record<string, string[]>
  failed: string[]
  lines: string[]
}

/**
 * Какой запуск обрывается и что после обрыва. Запуск: первая загрузка; её продолжение после обрыва на
 * сделках. Продолжение: те же сущности; другой набор, а за ним полная загрузка.
 */
const SWEEPS = [
  ['first', 'same'],
  ['first', 'other'],
  ['resumed', 'same'],
  ['resumed', 'other'],
] as const

/** Файлы перебора: вместе — все точки обрыва каждого запуска с каждым продолжением. */
export const SWEEP_FILES = SWEEPS.flatMap(([stage, continuation]) =>
  Array.from({ length: PARTS }, (_, i) => `load-crash-${stage}-${continuation}-${i + 1}.test.ts`),
)

/** Тесты части `part` (с нуля): номера точек каждого, когда всего точек `total`. */
export function chunksOf(part: number, total: number): { chunk: number; points: number[] }[] {
  const all = Array.from({ length: total }, (_, at) => at)
  return Array.from({ length: CHUNKS }, (_, chunk) => chunk)
    .filter((chunk) => chunk % PARTS === part)
    .map((chunk) => ({ chunk, points: all.filter((at) => at % CHUNKS === chunk) }))
}
/** Точек самое большее. */
export const MAX_POINTS = CHUNKS * TOGETHER
export const SWEEP_PARTS = PARTS

/** Тесты перебора файла `url` (`import.meta.url`): что он обрывает, сказано в его имени. */
export function crashSweep(url: string): void {
  const file = basename(url)
  if (!SWEEP_FILES.includes(file)) throw new Error(`${file} — не файл перебора (SWEEP_FILES)`)
  const [stage, continuation, number] = file.replace(/^load-crash-|\.test\.ts$/g, '').split('-')
  const part = Number(number) - 1
  let testDb: TestDatabase
  let startedAt: Date
  let admin: Kysely<Database>
  let role: { username: string; password: string }
  let projects: { code: string; id: string }[]
  let expected: Outcome
  /** База и архив, с которых начинается каждая точка. */
  let start: Base
  let points: string[]
  const folders: string[] = []

  interface Base {
    name: string
    archive: string
    ownerUrl: string
    appUrl: string
  }
  const folder = () => {
    const path = mkdtempSync(join(tmpdir(), 'pipedrive-crash-'))
    folders.push(path)
    return path
  }
  function baseOf(name: string, archive: string): Base {
    const url = new URL(testDb.connectionString)
    url.pathname = `/${name}`
    const ownerUrl = url.href
    Object.assign(url, role)
    return { name, archive, ownerUrl, appUrl: url.href }
  }
  async function copy(from: Base, name: string): Promise<Base> {
    await sql`create database ${sql.id(name)} template ${sql.id(from.name)}`.execute(admin)
    const base = baseOf(name, folder())
    // Жёсткие ссылки: загрузка узнаёт списки, к которым относится место, по времени файла, а копия
    // его округляет. Файл архива не меняется на месте (writeList заменяет его целиком).
    for (const run of readdirSync(from.archive)) {
      mkdirSync(join(base.archive, run), { mode: 0o700 })
      for (const file of readdirSync(join(from.archive, run))) {
        linkSync(join(from.archive, run, file), join(base.archive, run, file))
      }
    }
    return base
  }
  async function drop(base: Base) {
    await sql`drop database ${sql.id(base.name)} with (force)`.execute(admin)
    rmSync(base.archive, { recursive: true, force: true })
  }
  async function asOwner<T>(base: Base, fn: (owner: Kysely<Database>) => Promise<T>): Promise<T> {
    const owner = createDb(base.ownerUrl)
    try {
      return await fn(owner)
    } finally {
      await owner.destroy()
    }
  }

  /** Загрузка; null — оборвалась на точке `crash`. */
  async function load(base: Base, crash: Crash, entities?: LoadEntity[]) {
    const db = crashDb(base.appUrl, crash)
    const serviceDb = crashDb(base.ownerUrl, crash)
    crashArchive(base.archive, crash)
    try {
      return await runLoad({
        db,
        serviceDb,
        client: createPipedriveClient({
          token: LOAD_TOKEN,
          fetch: smallPipedrive().fetch,
          sleep: async () => {},
          now: () => NOW.getTime(),
        }),
        archiveRoot: base.archive,
        projects,
        dryRun: false,
        secret: LOAD_TOKEN,
        now: () => NOW,
        log: (message) => {
          crash.phase = message.replace(/^Продолжение загрузки.*/, 'Продолжение загрузки')
        },
        placeStep: PLACE,
        // Файл итога пишет команда: обрыв перед ним и после него, до сброса состояния, — две точки.
        report: async () => crash.reach('файл итога'),
        ...(entities ? { entities } : {}),
      })
    } catch (error) {
      if (!(error instanceof Error) || error.message !== CRASH_MESSAGE) throw error
      return null
    } finally {
      crashArchive(base.archive, null)
      await db.destroy()
      await serviceDb.destroy()
    }
  }

  async function outcome(base: Base, result: LoadResult | null): Promise<Outcome> {
    if (!result) throw new Error('загрузка не закончилась')
    const content = await asOwner(base, (owner) => dbContent(owner, startedAt))
    // Закрытая проблема — след промежуточного состояния, у загрузки без обрыва его не было. Версия
    // (`source_time`) у открытой — от того, кто поднял её последним.
    content.pipedrive_issue = (content.pipedrive_issue ?? [])
      .map((row) => JSON.parse(row))
      .filter((row) => row.resolved_at === null && !staleLink(row))
      .map(({ id: _, source_time: __, ...row }) => JSON.stringify(row))
      .sort()
    // Строка, из которой все значения уже легли в поля, остаётся пустой.
    content.pipedrive_unmapped = (content.pipedrive_unmapped ?? []).filter(
      (row) => JSON.stringify(JSON.parse(row).data) !== '{}',
    )
    return {
      records: await asOwner(base, recordSets),
      content,
      failed: failedRecords(result)
        .map((f) => `${f.entity} ${f.id}`)
        .sort(),
      lines: [...loadFailures(result), ...loadReviews(result)],
    }
  }

  /** Причины ошибок HEALED ушли, пока загрузка стояла. */
  const heal = (base: Base) =>
    asOwner(base, async (owner) => {
      for (const table of ['external_link', 'user']) {
        await sql`alter table ${sql.table(table)} drop constraint test_heal`.execute(owner)
      }
    })

  beforeAll(async () => {
    startedAt = new Date()
    testDb = await startTestDatabase()
    admin = createDb(testDb.connectionString)
    await sql`create database template_clean`.execute(admin)
    role = { username: 'crash_app', password: randomBytes(16).toString('hex') }
    const clean = baseOf('template_clean', folder())
    await asOwner(clean, async (owner) => {
      await migrateToLatest(owner)
      await sql`
        create role ${sql.id(role.username)} login password ${sql.lit(role.password)}
          in role alpi_app
      `.execute(owner)
      // Ждать диск на каждой фиксации незачем: обрывается процесс загрузки, а не сервер базы.
      for (const name of [role.username, 'postgres']) {
        await sql`alter role ${sql.id(name)} set synchronous_commit = off`.execute(owner)
      }
      projects = await owner
        .insertInto('project')
        .values([
          { code: 'alpi', name: 'ALPI' },
          { code: 'franch', name: 'Франч' },
        ])
        .returning(['id', 'code'])
        .execute()
      await setRoute(owner, { pipedrivePipelineId: 1, projectCode: 'alpi' })
      await setRoute(owner, { pipedrivePipelineId: 2, projectCode: 'franch' })
      await skipPipeline(owner, 9)
      await sql`
        alter table "user" add constraint test_user check (email <> 'zlamanyi@example.test')
      `.execute(owner)
      await sql`
        alter table external_link add constraint test_link check (
          (entity_type || ' ' || external_id)
            <> all (${sql.lit(`{${REJECTED.map((r) => `"${r.join(' ')}"`).join(',')}}`)}::text[])
        )
      `.execute(owner)
      await sql`
        create function test_label() returns trigger language plpgsql as $$
        begin
          if (select name from deal_label where id = new.label_id) = 'Гаряча' then
            raise exception 'метка' using errcode = '23514';
          end if;
          return new;
        end $$
      `.execute(owner)
      await sql`
        create trigger test_label before insert on deal_label_link
          for each row execute function test_label()
      `.execute(owner)
    })

    const whole = await copy(clean, 'whole')
    expected = await outcome(whole, await load(whole, new Crash()))

    start = await copy(clean, 'start')
    await asOwner(start, async (owner) => {
      for (const reject of HEALED) await reject.execute(owner)
    })
    if (stage === 'resumed') {
      const probe = await copy(start, 'probe')
      const all = new Crash()
      await load(probe, all)
      // Четвёртое сохранение состояния на сделках: место уже за сделкой 1017.
      const saves = all.points.flatMap((p, i) =>
        /^Запись: deal \| .*pipedrive_cursor/.test(p) ? [i] : [],
      )
      expect(await load(start, new Crash(saves[3]))).toBeNull()
      await heal(start)
    }
    const counted = await copy(start, 'counted')
    const count = new Crash()
    await load(counted, count)
    points = count.points
  })

  afterAll(async () => {
    await admin?.destroy()
    await testDb?.stop()
    for (const path of folders) rmSync(path, { recursive: true, force: true })
  })

  it('загрузка без обрыва: по ошибке в каждом списке, сверка сошлась; обрывы есть на каждом шаге', () => {
    expect(expected.failed).toEqual(FAILED)
    expect(expected.lines.join('\n')).not.toContain('Сверка не сошлась')
    const records = expected.records.join('\n')
    for (const line of ['deal 1013 | open', 'deal 1017 | open', 'deal 1099 | lost', 'task 3099']) {
      expect(records).toContain(line)
    }
    for (const own of ['deal 1001', 'deal 1023', `lead ${LEADS[0]}`]) {
      expect(records).toContain(`alpi | ${own} | open | контакт: contact 901`)
      expect(records).toMatch(new RegExp(`note \\d+ \\| сделка: ${own}$`, 'm'))
    }
    for (const id of [1001, 1023]) expect(records).toMatch(new RegExp(`task .*сделка: deal ${id}`))
    for (const lost of ['deal 1021', 'task 3021', 'note 4021']) {
      expect(records).not.toContain(lost)
    }
    expect(records).toContain('note 4013 | контакт: contact 905')
    // Чего в Pipedrive нет, того нет и в CRM (тикет 35).
    expect(expected.records).toContain('alpi | deal 1025 | lost')
    expect(expected.records).toContain(`alpi | lead ${LEADS[3]} | open`)
    const rows = (table: string) =>
      (expected.content[table] ?? []).map((row): Raw => JSON.parse(row))
    const undated = rows('task').filter((t) => t.start_date === null && t.start_time === null)
    expect(undated).toHaveLength(3)
    // Контакт с копиями в двух проектах — в строках дважды.
    const phones = rows('contact_phone').map((p) => `${p.phone} ${p.label}`)
    expect([...new Set(phones)].sort()).toEqual([
      '+380501112233 mobile',
      '+380501112233 work',
      '+44 20 7946 0000 work',
      '101 внутрішній',
    ])
    expect(records).toContain(`note 4015 | сделка: lead ${LEADS[0]}`)
    // Участник, записанный только после обрыва, и участник дочитанной сделки; отклонённый — нет.
    const participants = rows('deal_participant').map((row) => String(row.contact_id))
    expect(participants.sort()).toEqual(['<contact:905>', '<contact:907>', '<contact:908>'])
    const groups = (expected.content.field_group ?? []).map((row) => JSON.parse(row).name_uk)
    expect(groups).toEqual(expect.arrayContaining(['Franch AI', 'Метки', 'Pipedrive']))
    const phases = points.join('\n')
    if (stage === 'first') {
      for (const name of LOAD_ENTITIES) expect(phases).toContain(`Запись: ${name} |`)
    } else {
      // Дождавшиеся сделки пишутся раньше непройденных (catchUp).
      expect(phases).toMatch(/Продолжение deal: .* \| .*insert into "deal"/)
    }
    expect(phases).toMatch(/Досвязывание, проход \d+ \| файл persons/)
    expect(phases).toMatch(/Досвязывание, проход \d+ \| файл deal_products/)
    expect(phases).toMatch(/Досвязывание, проход \d+ \| файл deal_participants/)
    expect(phases).toMatch(/Досвязывание, проход 2/)
    expect(phases).toMatch(/Сверка архива с CRM \| файл итога\n.*pipedrive_cursor/)
    expect(points.length, `точек обрыва: ${points.length}`).toBeLessThanOrEqual(MAX_POINTS)
  })

  /** Обрыв на точке `at` и продолжение: чем итог отличается от загрузки без обрыва. */
  async function tryPoint(at: number): Promise<string[]> {
    const base = await copy(start, `point_${at}`)
    const where = `${at}: ${points[at]}`
    try {
      if ((await load(base, new Crash(at))) !== null) return [`${where}: обрыва не было`]
      if (stage === 'first') await heal(base)
      const name = LOAD_ENTITIES[at % LOAD_ENTITIES.length] as LoadEntity
      // Лиды без сделок не загружаются.
      const other: LoadEntity[] = name === 'lead' ? ['deal', name] : [name]
      if (continuation === 'other') await load(base, new Crash(), other)
      const actual = await outcome(base, await load(base, new Crash()))
      const problems: string[] = []
      const differ = (what: string, a: unknown, b: unknown) => {
        if (JSON.stringify(a) === JSON.stringify(b)) return
        const by = continuation === 'other' ? ` (--entities ${other})` : ''
        problems.push(`${where}${by}: ${what}: ${JSON.stringify(a)} вместо ${JSON.stringify(b)}`)
      }
      differ('записи CRM', actual.records, expected.records)
      differ('ошибки', actual.failed, expected.failed)
      differ('строки команды', actual.lines, expected.lines)
      for (const [table, rows] of Object.entries(expected.content)) {
        const own = actual.content[table] ?? []
        differ(
          table,
          own.filter((row) => !rows.includes(row)),
          [],
        )
        differ(
          `${table}, нет строк`,
          rows.filter((row) => !own.includes(row)),
          [],
        )
        differ(`${table}, строк`, own.length, rows.length)
      }
      return problems
    } finally {
      await drop(base)
    }
  }

  it.each(chunksOf(part, MAX_POINTS).map(({ chunk }) => chunk))(
    'обрывы, часть %i: продолжение даёт то же, что загрузка без обрыва',
    async (chunk) => {
      const own = chunksOf(part, points.length).find((c) => c.chunk === chunk)?.points ?? []
      const problems = await Promise.all(own.map(tryPoint))
      expect(problems.flat()).toEqual([])
    },
    120_000,
  )
}
