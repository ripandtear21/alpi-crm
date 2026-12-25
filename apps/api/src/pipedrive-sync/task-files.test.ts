import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { removeOrphanObjects } from '../files/orphans.ts'
import type { FileStorage } from '../storage/storage.ts'
import { filePurger, TASK_PURGER } from '../trash/purgers.ts'
import { filesState, updateFilesState } from './files.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { Crash, crashDb } from './testing/crash.ts'
import { type Base, load, loadBench, type Raw, stopAt, syncOptions } from './testing/load-bench.ts'
import {
  addFile,
  type Bench,
  DEAL,
  downloads,
  FILE,
  files,
  idOf,
  linkOf,
  move,
  openMoved,
  projectOf,
} from './testing/moved-deal.ts'

// Файлы Pipedrive, прикреплённые только к задаче (тикет crm-pipedrive-sync/46): перенос, база, которую
// загрузил прежний код (файлы помечены `no_target`), обрыв и повтор, переезд и удаление задачи, корзина.
// Настоящий PostgreSQL против поддельного Pipedrive, данные выдуманные. Задача 3001 — у сделки 1001
// (ALPI), 3002 — у сделки 1002 («Франч»).

const PASSES = [
  ['опрос', runPoll],
  ['ночная сверка', runReconcile],
] as const

loadBench()
// В одном тесте — несколько загрузок и сверок подряд.
vi.setConfig({ testTimeout: 120_000 })

const TASK = 3001
const TASK_FILE = 5101

/** Файл Pipedrive, у которого есть только задача. */
const taskFile = (base: Base, id: number, activity = TASK, extra: Raw = {}) =>
  addFile(base, id, { deal_id: null, activity_id: activity, ...extra })

const opened = (name: string, change?: (base: Base) => void): Promise<Bench> =>
  openMoved(name, () => {}, change)

/** База с файлом 5101 у задачи 3001. */
const withTaskFile = (name: string) => opened(name, (base) => taskFile(base, TASK_FILE))

/** Файлы Pipedrive во всех проектах: проект, запись и её номер Pipedrive, номер файла. */
async function placed(base: Base): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    select concat_ws(' ', p.code, r.type, own.external_id, l.external_id,
      case when f.deleted_at is not null then 'в корзине' end) as line
    from external_link l
    join file f on f.id::text = l.entity_id and f.project_id = l.project_id
    join project p on p.id = f.project_id
    cross join lateral (values ('deal', f.deal_id), ('contact', f.contact_id),
      ('organization', f.organization_id), ('task', f.task_id)) r(type, id)
    join external_link own on own.project_id = f.project_id and own.entity_type = r.type
      and own.source = 'pipedrive' and own.entity_id = r.id::text
    where l.entity_type = 'file' and l.source = 'pipedrive'
  `.execute(base.owner)
  return rows.map((row) => row.line).sort()
}

const living = async (base: Base) =>
  (await placed(base)).filter((line) => !line.endsWith('в корзине'))

/** Строки файлов и кто их писал последним (номер транзакции): повтор их не меняет. */
async function written(base: Base): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    select id || ' ' || xmin as line from file order by id
  `.execute(base.owner)
  return rows.map((row) => row.line)
}

/** Объекты хранилища и ключи, которые нужны строкам файлов. */
async function objects(base: Bench) {
  const { rows } = await sql<{ key: string }>`
    select storage_key as key from file where storage_key is not null
  `.execute(base.owner)
  const kept: string[] = []
  for (const { id } of base.projects) {
    for await (const { key } of base.storage.list(id)) kept.push(key)
  }
  return { kept: kept.sort(), needed: rows.map((row) => row.key).sort() }
}

/** Объекты хранилища — ровно те, что нужны строкам файлов. */
async function expectNoOrphans(base: Bench) {
  const { kept, needed } = await objects(base)
  expect(kept).toEqual(needed)
}

/** Запросы к `/v1/files/{id}` и скачивания с последней отметки `fake.mark()`. */
const asked = (base: Base) =>
  base.fake
    .paths()
    .filter((path) => /^\/v1\/files\/\d+/.test(path))
    .sort()

/** Прежний код (6de299d2) прошёл список и пропустил файлы `ids`: у них только задача или товар. */
const skippedByOldCode = (base: Base, ids: readonly number[]) =>
  updateFilesState(base.app, (state) => ({
    ...state,
    listed: state.listed + ids.length,
    settled: {
      ...state.settled,
      ...Object.fromEntries(ids.map((id) => [String(id), 'no_target' as const])),
    },
  }))

/** Ещё один опрос, сверка, файлы и загрузка файлов не пишут и не качают. */
async function expectQuiet(base: Bench) {
  const before = { placed: await placed(base), written: await written(base) }
  base.fake.mark()
  await runPoll(syncOptions(base))
  await runReconcile(syncOptions(base))
  expect((await files(base)).failed).toEqual([])
  await load(base)
  expect((await files(base)).failed).toEqual([])
  expect({ placed: await placed(base), written: await written(base) }).toEqual(before)
  expect(downloads(base)).toEqual([])
  await expectNoOrphans(base)
}

const trashTask = async (base: Base, id = TASK) =>
  sql`
    update task set deleted_at = now(), deleted_by = (select id from "user" limit 1)
    where id = ${await idOf(base, 'alpi', 'task', id)}::uuid
  `.execute(base.owner)

describe('файл Pipedrive, прикреплённый к задаче', () => {
  it('только задача — к ней; есть сделка, контакт или заметка — туда, где и был, одной копией', async () => {
    const base = await opened('task_files_place', (own) => {
      taskFile(own, TASK_FILE)
      taskFile(own, 5102, 3002)
      // Внешний файл — строка-ссылка, без скачивания.
      taskFile(own, 5103, TASK, {
        remote_location: 'googledocs',
        url: 'https://docs.google.com/document/d/vygadanyi/edit',
      })
      taskFile(own, 5104, TASK, { deal_id: DEAL })
      taskFile(own, 5105, TASK, { person_id: 901 })
      taskFile(own, 5106, TASK, { note_id: 4001 })
      // Заметки в CRM нет, задача есть.
      taskFile(own, 5107, TASK, { note_id: 4999 })
      addFile(own, 5108, { deal_id: null, product_id: 1 })
    })
    const mine = await placed(base)
    expect(mine).toEqual([
      'alpi contact 901 5105',
      `alpi deal ${DEAL} ${FILE}`,
      `alpi deal ${DEAL} 5104`,
      `alpi deal ${DEAL} 5106`,
      'alpi task 3001 5101',
      'alpi task 3001 5103',
      'alpi task 3001 5107',
      'franch task 3002 5102',
    ])
    expect(downloads(base).filter((path) => path.includes('5103'))).toEqual([])
    expect(await filesState(base.app)).toMatchObject({
      settled: { 5108: 'no_target' },
      checked: ['5108'],
    })
    await expectQuiet(base)
  })

  it('автор и время — из Pipedrive, время сделки файл не сдвигает, события нет', async () => {
    const base = await opened('task_files_author')
    const deal = await idOf(base, 'alpi', 'deal', DEAL)
    const touched = async () =>
      (await sql`select updated_at from deal where id = ${deal}::uuid`.execute(base.owner)).rows
    const before = await touched()
    taskFile(base, TASK_FILE, TASK, { update_time: '2026-12-14 09:00:00' })
    expect((await files(base)).files).toMatchObject({ downloaded: 1 })
    const { rows } = await sql`
      select f.name, u.email, f.content_type, f.created_at from file f
      join "user" u on u.id = f.author_id where f.task_id is not null
    `.execute(base.owner)
    expect(rows).toEqual([
      {
        name: 'Договір.pdf',
        email: 'vlasnyk@example.test',
        content_type: 'application/pdf',
        created_at: new Date('2025-02-03T04:05:06Z'),
      },
    ])
    expect(await touched()).toEqual(before)
    const events = await sql`select 1 from webhook_event`.execute(base.owner)
    expect(events.rows).toEqual([])
  })
})

describe('база, которую загрузил код 6de299d2', () => {
  it('пропущенные файлы появляются сами: каждый запрошен один раз, прежние заново не скачаны', async () => {
    const base = await opened('task_files_old', (own) => addFile(own, 5002, { deal_id: 1002 }))
    const before = await written(base)
    // Файлы лежали в Pipedrive и при загрузке: в «изменённых» их нет, проход списка закончен.
    taskFile(base, TASK_FILE)
    taskFile(base, 5102, 3002)
    taskFile(base, 5103, TASK, {
      remote_location: 'googledocs',
      url: 'https://docs.google.com/document/d/vygadanyi/edit',
    })
    addFile(base, 5104, { deal_id: null, product_id: 1 })
    // 5105 из Pipedrive с тех пор удалили.
    await skippedByOldCode(base, [TASK_FILE, 5102, 5103, 5104, 5105])
    expect(await filesState(base.app)).toMatchObject({ complete: true, since: expect.any(String) })

    base.fake.mark()
    const run = await files(base)
    expect(run).toMatchObject({ status: 'done', failed: [] })
    expect(run.files).toEqual({ downloaded: 2, link: 1, no_target: 1, not_found: 1 })
    expect(await placed(base)).toEqual([
      `alpi deal ${DEAL} ${FILE}`,
      'alpi task 3001 5101',
      'alpi task 3001 5103',
      'franch deal 1002 5002',
      'franch task 3002 5102',
    ])
    expect(asked(base)).toEqual([
      '/v1/files/5101',
      '/v1/files/5101/download',
      '/v1/files/5102',
      '/v1/files/5102/download',
      '/v1/files/5103',
      '/v1/files/5104',
      '/v1/files/5105',
    ])
    expect(await written(base)).toEqual(expect.arrayContaining(before))
    const state = await filesState(base.app)
    expect(state.settled).toEqual({ 5104: 'no_target', 5105: 'not_found' })
    expect(state).toMatchObject({ checked: ['5104'], done: 7, total: 7 })

    base.fake.mark()
    await files(base)
    expect(asked(base)).toEqual([])
    await expectQuiet(base)
  })

  it('доля суток кончилась посередине — остальные остаются помеченными и едут следующими запусками', async () => {
    const base = await opened('task_files_budget')
    const ids = [5101, 5102, 5103, 5104]
    for (const id of ids) taskFile(base, id)
    await skippedByOldCode(base, ids)
    base.fake.mark()
    const left: number[] = []
    for (let run = 0; run < 10; run += 1) {
      const { spent } = await filesState(base.app)
      // Хватает на один файл и запрос следующего, но не на его скачивание.
      const { status, failed } = await files(base, (spent + 60.5) / 10_000)
      expect(failed).toEqual([])
      const { settled } = await filesState(base.app)
      left.push(Object.keys(settled).length)
      if (status === 'done') break
      expect(status).toBe('budget')
    }
    expect(left.at(-1)).toBe(0)
    expect(left.some((n) => n > 0)).toBe(true)
    expect(await placed(base)).toEqual([
      `alpi deal ${DEAL} ${FILE}`,
      ...ids.map((id) => `alpi task 3001 ${id}`),
    ])
    expect(downloads(base).sort()).toEqual(ids.map((id) => `/v1/files/${id}/download`))
    await expectQuiet(base)
  })

  it('посреди дозагрузки вернули прежний код, потом снова новый — ни один файл не потерян', async () => {
    const base = await opened('task_files_rollback')
    addFile(base, 5100, { deal_id: null, product_id: 1 })
    const ids = [5101, 5102, 5103]
    for (const id of ids) taskFile(base, id)
    await skippedByOldCode(base, [5100, ...ids])
    const { spent } = await filesState(base.app)
    expect((await files(base, (spent + 70.5) / 10_000)).status).toBe('budget')
    const { settled } = await filesState(base.app)
    expect(Object.keys(settled)).toEqual(expect.arrayContaining(['5100', '5103']))
    // Прежний код читает только эти исходы, а с незнакомым теряет все отметки; своё поле `checked` он
    // не сохраняет.
    const known = ['deleted', 'not_found', 'no_target']
    expect(Object.values(settled).filter((outcome) => !known.includes(outcome))).toEqual([])
    await sql`
      update pipedrive_cursor set backfill_state = backfill_state - 'checked'
      where backfill_state ? 'checked'
    `.execute(base.owner)
    expect((await files(base)).failed).toEqual([])
    expect(await placed(base)).toEqual([
      `alpi deal ${DEAL} ${FILE}`,
      ...ids.map((id) => `alpi task 3001 ${id}`),
    ])
    await expectQuiet(base)
  })

  it('процесс оборвался на любой записи — после повтора у файла одна строка с содержимым, лишний объект стирает ночная очистка', async () => {
    const base = await opened('task_files_torn')
    let id = 6000
    /** Помеченный файл и запуск, который обрывается на точке `at` (null — не обрывается). */
    const crashed = async (at: number | null): Promise<string[]> => {
      id += 1
      taskFile(base, id)
      await skippedByOldCode(base, [id])
      const crash = new Crash(at)
      const db = crashDb(base.appUrl, crash)
      try {
        await files(base, 100, { db })
      } catch (error) {
        if (at === null) throw error
      } finally {
        await db.destroy()
      }
      const point = crash.points.at(-1) ?? ''
      const again = await files(base)
      expect(again, point).toMatchObject({ status: 'done', failed: [] })
      const mine = (await placed(base)).filter((line) => line.endsWith(` ${id}`))
      expect(mine, point).toEqual([`alpi task 3001 ${id}`])
      expect((await filesState(base.app)).settled, point).toEqual({})
      // Оборвалась сама фиксация — строка могла записаться, поэтому её объект сразу не стирается.
      const { kept, needed } = await objects(base)
      expect(kept, point).toEqual(expect.arrayContaining(needed))
      expect(kept.length - needed.length, point).toBeLessThanOrEqual(1)
      for (const { id: projectId } of base.projects) {
        await removeOrphanObjects(
          base.app,
          base.storage,
          projectId,
          new Date('2100-01-01'),
          (key, error) => {
            throw new Error(`не убран объект ${key}`, { cause: error })
          },
        )
      }
      await expectNoOrphans(base)
      return crash.points
    }
    const points = await crashed(null)
    expect(points.filter((point) => /"file"/.test(point)).length).toBeGreaterThan(0)
    for (const at of points.keys()) await crashed(at)
    await expectQuiet(base)
  }, 300_000)

  it('строка не записалась — объект убран, повтор кладёт файл один раз', async () => {
    const base = await opened('task_files_refused')
    taskFile(base, TASK_FILE)
    await skippedByOldCode(base, [TASK_FILE])
    const go = await stopAt(base, 'file', TASK_FILE)
    expect((await files(base)).failed).toEqual([{ id: TASK_FILE, code: expect.any(String) }])
    await expectNoOrphans(base)
    await go()
    expect((await files(base)).failed).toEqual([])
    expect(await living(base)).toEqual([`alpi deal ${DEAL} ${FILE}`, 'alpi task 3001 5101'])
    await expectQuiet(base)
  })

  it('задача в корзине — файл не скачан, ждёт её и появляется после возврата', async () => {
    const base = await opened('task_files_absent')
    taskFile(base, TASK_FILE)
    await skippedByOldCode(base, [TASK_FILE])
    await trashTask(base)
    base.fake.mark()
    expect((await files(base)).failed).toEqual([{ id: TASK_FILE, code: 'PENDING_LINK' }])
    expect(downloads(base)).toEqual([])
    await sql`update task set deleted_at = null, deleted_by = null`.execute(base.owner)
    expect((await files(base)).failed).toEqual([])
    expect(await living(base)).toEqual([`alpi deal ${DEAL} ${FILE}`, 'alpi task 3001 5101'])
  })

  it('задачу убрали в корзину, пока файл скачивался, — файл ждёт её и появляется после возврата', async () => {
    const base = await opened('task_files_waiting')
    taskFile(base, TASK_FILE)
    await skippedByOldCode(base, [TASK_FILE])
    const storage: FileStorage = {
      ...base.storage,
      put: async (key, body) => {
        await base.storage.put(key, body)
        await trashTask(base)
      },
    }
    const run = await files(base, 100, { storage })
    expect(run.failed).toEqual([{ id: TASK_FILE, code: 'PENDING_LINK' }])
    await expectNoOrphans(base)
    await sql`update task set deleted_at = null, deleted_by = null`.execute(base.owner)
    expect((await files(base)).failed).toEqual([])
    expect(await living(base)).toEqual([`alpi deal ${DEAL} ${FILE}`, 'alpi task 3001 5101'])
  })
})

describe('зеркало проекта выключили посреди переноса', () => {
  it.each([
    ['помечен прежним кодом', 'no_target'],
    ['найден проходом списка', undefined],
  ] as const)(
    'файл %s — отметка прежняя, после включения он появляется',
    async (way, mark) => {
      const base = await opened(mark ? 'task_files_off_marked' : 'task_files_off_listed')
      // В списке он после файла сделки: тот перенесён, и зеркало ещё включено.
      taskFile(base, TASK_FILE, TASK, { update_time: '2025-01-01 00:00:00' })
      if (mark) await skippedByOldCode(base, [TASK_FILE])
      else await updateFilesState(base.app, (s) => ({ ...s, complete: false, start: 0 }))
      const mirror = (on: boolean) =>
        sql`
          update project set pipedrive_mirror = ${on} where id = ${projectOf(base, 'alpi')}::uuid
        `.execute(base.owner)
      const storage: FileStorage = {
        ...base.storage,
        put: async (key, body) => {
          await base.storage.put(key, body)
          await mirror(false)
        },
      }
      const run = await files(base, 100, { storage })
      expect(run, way).toMatchObject({ status: 'done', files: { no_mirror: 1 }, failed: [] })
      expect(await living(base)).toEqual([`alpi deal ${DEAL} ${FILE}`])
      const { settled, failures, checked } = await filesState(base.app)
      expect({ settled, failures, checked }).toEqual({
        settled: mark ? { [TASK_FILE]: mark } : {},
        failures: {},
        checked: [],
      })
      await expectNoOrphans(base)

      await mirror(true)
      expect((await files(base)).failed).toEqual([])
      expect(await living(base)).toEqual([`alpi deal ${DEAL} ${FILE}`, 'alpi task 3001 5101'])
      expect(await filesState(base.app)).toMatchObject({ settled: {}, retry: [] })
      await expectQuiet(base)
    },
  )
})

describe('задача переехала, объединена или удалена', () => {
  it.each(PASSES)(
    '%s: сделка ушла в другой проект и вернулась — файл задачи с ней',
    async (way, pass) => {
      const base = await withTaskFile(way === 'опрос' ? 'task_files_poll' : 'task_files_night')
      move(base, 'franch')
      await pass(syncOptions(base))
      base.fake.mark()
      // Доли на Pipedrive у задачи нет: файл едет и без неё.
      expect(await files(base, 0)).toMatchObject({ files: { moved: 2 }, failed: [] })
      expect(base.fake.paths()).toEqual([])
      expect(await living(base)).toEqual([`franch deal ${DEAL} ${FILE}`, 'franch task 3001 5101'])
      await expectQuiet(base)

      move(base, 'alpi', '2026-01-13T10:00:00Z')
      await pass(syncOptions(base))
      await files(base, 0)
      expect(await living(base)).toEqual([`alpi deal ${DEAL} ${FILE}`, 'alpi task 3001 5101'])
      await expectQuiet(base)
    },
  )

  it('обрыв посередине переезда: повтор второй копии не создаёт', async () => {
    const base = await withTaskFile('task_files_move_torn')
    move(base, 'franch')
    await runPoll(syncOptions(base))
    const go = await stopAt(base, 'file', TASK_FILE)
    expect((await files(base, 0)).failed).toEqual([{ id: TASK_FILE, code: expect.any(String) }])
    expect(await living(base)).toEqual(['alpi task 3001 5101', `franch deal ${DEAL} ${FILE}`])
    await expectNoOrphans(base)
    await go()
    expect((await files(base, 0)).failed).toEqual([])
    expect(await living(base)).toEqual([`franch deal ${DEAL} ${FILE}`, 'franch task 3001 5101'])
    await expectQuiet(base)
  })

  it('задачу перевели на сделку другого проекта — файл с ней, файл прежней сделки на месте', async () => {
    const base = await withTaskFile('task_files_reassigned')
    base.fake.change('activities', TASK, { deal_id: 1002, update_time: '2026-01-11T10:00:00Z' })
    await runPoll(syncOptions(base))
    await files(base, 0)
    expect(await living(base)).toEqual([`alpi deal ${DEAL} ${FILE}`, 'franch task 3001 5101'])
    await expectQuiet(base)
  })

  it('сделку объединили со сделкой другого проекта — файл с задачей', async () => {
    const base = await withTaskFile('task_files_merged')
    base.fake.merge('deals', DEAL, 1002)
    base.fake.change('deals', 1002, { update_time: '2026-01-11T10:00:00Z' })
    base.fake.change('activities', TASK, { update_time: '2026-01-11T10:00:00Z' })
    await runPoll(syncOptions(base))
    await runReconcile(syncOptions(base))
    await files(base, 0)
    const mine = (await living(base)).filter((line) => line.endsWith(' 5101'))
    expect(mine).toEqual(['franch task 3001 5101'])
    base.fake.mark()
    await files(base)
    expect(downloads(base)).toEqual([])
    await expectNoOrphans(base)
  })

  it('задачу удалили в Pipedrive — файл в корзине вместе с ней и уходит с ней', async () => {
    const base = await withTaskFile('task_files_removed')
    const task = await idOf(base, 'alpi', 'task', TASK)
    base.fake.remove('activities', TASK)
    await runReconcile(syncOptions(base))
    const trashed = async () =>
      (
        await sql`
          select t.deleted_at is not null as trashed from task t where id = ${task}::uuid
        `.execute(base.owner)
      ).rows
    expect(await trashed()).toEqual([{ trashed: true }])
    base.fake.mark()
    expect((await files(base)).failed).toEqual([])
    expect(downloads(base)).toEqual([])
    const purged = await withProject(base.app, projectOf(base, 'alpi'), (trx) =>
      TASK_PURGER.purgeExpired(trx, new Date('2100-01-01')),
    )
    expect(purged).toBe(1)
    expect(await living(base)).toEqual([`alpi deal ${DEAL} ${FILE}`])
    expect((await files(base)).failed).toEqual([])
    expect(await living(base)).toEqual([`alpi deal ${DEAL} ${FILE}`])
  })

  it('у такой задачи остался файл, приложенный в CRM, — очистка её не стирает', async () => {
    const base = await withTaskFile('task_files_held')
    const task = await idOf(base, 'alpi', 'task', TASK)
    const alpi = projectOf(base, 'alpi')
    await sql`
      insert into file (id, project_id, task_id, name, external_url, author_id)
      select gen_random_uuid(), ${alpi}::uuid, ${task}::uuid, 'Свій файл', 'https://example.com/a',
        (select user_id from project_member where project_id = ${alpi}::uuid limit 1)
    `.execute(base.owner)
    base.fake.remove('activities', TASK)
    await runReconcile(syncOptions(base))
    const purge = () =>
      withProject(base.app, alpi, (trx) => TASK_PURGER.purgeExpired(trx, new Date('2100-01-01')))
    const left = async () =>
      (
        await sql`select name from file where task_id = ${task}::uuid order by name`.execute(
          base.owner,
        )
      ).rows
    expect(await purge()).toBe(0)
    expect(await left()).toEqual([{ name: 'Договір.pdf' }, { name: 'Свій файл' }])
    // Человек убрал сам файл — держать задачу больше нечему.
    await sql`
      update file set deleted_at = now(), deleted_by = (select id from "user" limit 1)
      where name = 'Свій файл'
    `.execute(base.owner)
    expect(await purge()).toBe(1)
    expect(await left()).toEqual([])
  })

  it.each(['файл убрал человек', 'файл убрала синхронизация'])(
    '%s, задача переехала, прежнюю стёрла очистка корзины',
    async (who) => {
      const byHuman = who === 'файл убрал человек'
      const base = await withTaskFile(byHuman ? 'task_files_purged' : 'task_files_purged_sync')
      if (byHuman) {
        await sql`
          update file set deleted_at = now(), deleted_by = (select id from "user" limit 1)
          where id = ${await idOf(base, 'alpi', 'file', TASK_FILE)}::uuid
        `.execute(base.owner)
      }
      move(base, 'franch')
      await runPoll(syncOptions(base))
      await runReconcile(syncOptions(base))
      // Файл, который убрала синхронизация, — тот, что переехал: у прежней задачи осталась копия в корзине.
      await files(base, 0)
      const purged = await withProject(base.app, projectOf(base, 'alpi'), (trx) =>
        TASK_PURGER.purgeExpired(trx, new Date('2100-01-01')),
      )
      expect(purged).toBe(1)
      const { rows } = await sql<{ removed: boolean }>`
        select removed_version is not null as removed from external_link
        where project_id = ${projectOf(base, 'alpi')}::uuid and entity_type = 'file'
          and external_id = ${String(TASK_FILE)}
      `.execute(base.owner)
      expect(rows).toEqual([{ removed: byHuman }])

      // Файл тронули в Pipedrive: перенос видит его среди изменённых.
      taskFile(base, TASK_FILE, TASK, { update_time: '2026-12-14 09:00:00' })
      expect((await files(base)).failed).toEqual([])
      expect(await living(base)).toEqual([
        `franch deal ${DEAL} ${FILE}`,
        ...(byHuman ? [] : ['franch task 3001 5101']),
      ])
    },
  )

  it.each(['человек', 'ключ API'])(
    'файл удалил %s — он не возвращается ни на месте, ни после переезда',
    async (who) => {
      const base = await withTaskFile(who === 'человек' ? 'task_files_user' : 'task_files_key')
      const alpi = projectOf(base, 'alpi')
      const { rows: keys } = await sql<{ id: string }>`
      insert into api_key (project_id, name, secret_hash, secret_prefix, created_by)
      values (${alpi}::uuid, 'Вигаданий ключ', ${'9'.repeat(64)}, 'vygadka3',
        (select id from "user" limit 1)) returning id
    `.execute(base.owner)
      const key = who === 'человек' ? null : (keys[0]?.id ?? null)
      await sql`
      update file set deleted_at = now(), deleted_by_api_key_id = ${key}::uuid,
        deleted_by = case when ${key}::uuid is null then (select id from "user" limit 1) end
      where id = ${await idOf(base, 'alpi', 'file', TASK_FILE)}::uuid
    `.execute(base.owner)
      // Файл тронули в Pipedrive: каждый запуск видит его среди изменённых.
      taskFile(base, TASK_FILE, TASK, { update_time: '2026-12-14 09:00:00' })
      base.fake.mark()
      const only = [`alpi deal ${DEAL} ${FILE}`]
      await files(base)
      expect(await living(base)).toEqual(only)
      if (who === 'человек') {
        // Корзина стёрла и строку: удаление помнит ссылка.
        const purge = filePurger(base.storage)
        await withProject(base.app, alpi, (trx) => purge.purgeExpired(trx, new Date('2100-01-01')))
        expect(await linkOf(base, 'alpi', 'file', TASK_FILE)).not.toBeNull()
      }
      move(base, 'franch')
      for (const pass of [runPoll, runReconcile]) {
        await pass(syncOptions(base))
        await files(base)
        expect(await living(base)).toEqual([`franch deal ${DEAL} ${FILE}`])
      }
      expect(downloads(base)).toEqual([])
    },
  )
})
