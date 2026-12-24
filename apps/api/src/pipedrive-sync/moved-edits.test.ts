import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { filePurger } from '../trash/purgers.ts'
import { USER_DELETED } from './load-check.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { Crash, crashDb } from './testing/crash.ts'
import { type Base, load, loadBench, stopAt, syncOptions } from './testing/load-bench.ts'
import {
  addFile,
  type Bench,
  DEAL,
  downloads,
  EDITED,
  FILE,
  files,
  idOf,
  move,
  openMoved,
  PNG,
  projectOf,
} from './testing/moved-deal.ts'

// Правка в CRM и переезд сделки между проектами (тикет crm-pipedrive-sync/41): заметка, задача, строка
// товаров, участник и файл сделки 1001 едут за ней такими, какими их оставили в CRM, а удалённое в CRM не
// возвращается. Обратный путь и связи — moved-back.test.ts, удаление через API и люди чужого проекта —
// moved-people.test.ts. Настоящий PostgreSQL против поддельного Pipedrive, данные выдуманные.

const PASSES = [
  ['опрос', runPoll],
  ['ночная сверка', runReconcile],
] as const

loadBench()
// В одном тесте — несколько загрузок и сверок подряд.
vi.setConfig({ testTimeout: 120_000 })

/** База после загрузки: у сделки 1001 — заметка, задача, товар, участники 903 и 905 и файл. */
const opened = (name: string, change?: (base: Base) => void): Promise<Bench> =>
  openMoved(name, (state) => state.participants.set(DEAL, [901, 903, 905]), change)

/** Живые записи всех копий сделки 1001: проект и что в записи; повторная копия видна второй строкой. */
async function alive(base: Base): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    with copies as (
      select d.id, p.code, d.deleted_at is null as live
      from external_link l join deal d on d.id::text = l.entity_id join project p on p.id = d.project_id
      where l.entity_type = 'deal' and l.external_id = ${String(DEAL)}
    )
    select concat_ws(' ', c.code, 'заметка', n.text, case when n.edited_by is not null then 'исправлена' end)
      as line from copies c join note n on n.deal_id = c.id where n.deleted_at is null
    union all
    select concat_ws(' ', c.code, 'задача', t.subject, nullif(t.note, ''))
      from copies c join task t on t.deal_id = c.id where t.deleted_at is null
    union all
    select concat_ws(' ', c.code, 'файл', f.name)
      from copies c join file f on f.deal_id = c.id where f.deleted_at is null
    union all
    select concat_ws(' ', c.code, 'товар', dp.quantity::float8, 'x', dp.unit_price::float8,
        'скидка', dp.discount::float8, dp.comment)
      from copies c join deal_product dp on dp.deal_id = c.id where c.live
    union all
    select concat_ws(' ', c.code, 'участник', k.last_name, dp.role)
      from copies c join deal_participant dp on dp.deal_id = c.id join contact k on k.id = dp.contact_id
      where c.live
  `.execute(base.owner)
  return rows.map((row) => row.line).sort()
}

const original = (code: string) => [
  `${code} задача Задача 1`,
  `${code} заметка <p>Нотатка 1</p>`,
  `${code} товар 1 x 1000 скидка 0`,
  `${code} участник 903`,
  `${code} участник 905`,
  `${code} файл Договір.pdf`,
]
const corrected = (code: string) => [
  `${code} задача Правка людини Від людини`,
  `${code} заметка <p>Від людини</p> исправлена`,
  `${code} товар 3 x 750.5 скидка 10 Від людини`,
  `${code} участник 903 Бухгалтер`,
  `${code} участник 905`,
  `${code} файл Договір.pdf`,
]

/** Кто и когда последним писал строки сделки 1001 (номер транзакции строки): повтор его не меняет. */
async function written(base: Base): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    with copies as (
      select d.id from external_link l join deal d on d.id::text = l.entity_id
      where l.entity_type = 'deal' and l.external_id = ${String(DEAL)}
    )
    select 'note ' || id || ' ' || xmin as line from note where deal_id in (select id from copies)
    union all select 'task ' || id || ' ' || xmin from task where deal_id in (select id from copies)
    union all select 'file ' || id || ' ' || xmin from file where deal_id in (select id from copies)
    union all select 'line ' || id || ' ' || xmin from deal_product
      where deal_id in (select id from copies)
    union all select 'participant ' || id || ' ' || xmin from deal_participant
      where deal_id in (select id from copies)
  `.execute(base.owner)
  return rows.map((row) => row.line).sort()
}

/** Ещё один опрос, сверка, файлы и загрузка не пишут ничего и не качают файл снова. */
async function expectQuiet(base: Bench) {
  const before = { alive: await alive(base), written: await written(base) }
  base.fake.mark()
  await runPoll(syncOptions(base))
  await runReconcile(syncOptions(base))
  expect((await files(base)).failed).toEqual([])
  const again = await load(base)
  expect(again?.checks.flatMap((check) => check.missingIds)).toEqual([])
  expect({ alive: await alive(base), written: await written(base) }).toEqual(before)
  expect(downloads(base)).toEqual([])
}

/** Правка участников сделки в журнале CRM: списки до и после. */
async function logDeal(
  base: Base,
  code: string,
  field: 'participants' | 'products',
  [before, after]: [unknown[], unknown[]],
  at: string,
  keyId: string | null = null,
) {
  await sql`
    insert into change_log
      (project_id, entity_type, entity_id, field, before, after, actor_id, actor_api_key_id, occurred_at)
    select d.project_id, 'deal', d.id, ${field}, ${JSON.stringify(before)}::jsonb,
      ${JSON.stringify(after)}::jsonb,
      case when ${keyId}::uuid is null then (select id from "user" limit 1) end, ${keyId}::uuid,
      ${at}::timestamptz
    from deal d where d.id = ${await idOf(base, code, 'deal', DEAL)}::uuid
  `.execute(base.owner)
}

/** Человек правит в CRM всё, что правится у сделки 1001. */
async function edit(base: Base, code = 'alpi', text = 'Від людини', at = EDITED) {
  const { owner } = base
  const time = sql`${at}::timestamptz`
  await sql`
    update note set text = ${`<p>${text}</p>`}, updated_at = ${time}, edited_at = ${time},
      edited_by = (select id from "user" limit 1)
    where id = ${await idOf(base, code, 'note', 4001)}::uuid
  `.execute(owner)
  await sql`
    update task set subject = 'Правка людини', note = ${text}, updated_at = ${time}
    where id = ${await idOf(base, code, 'task', 3001)}::uuid
  `.execute(owner)
  await sql`
    update deal_product set quantity = 3, unit_price = 750.5, discount = 10, comment = ${text},
      updated_at = ${time}
    where id = ${await idOf(base, code, 'deal_product', 7001)}::uuid
  `.execute(owner)
  const role = code === 'alpi' ? 'Бухгалтер' : 'Директор'
  const contactId = await idOf(base, code, 'contact', 903)
  await sql`
    update deal_participant set role = ${role}
    where id = ${await idOf(base, code, 'deal_participant', `${DEAL}:903`)}::uuid
  `.execute(owner)
  const lists: [unknown[], unknown[]] = [[{ contactId, role: null }], [{ contactId, role }]]
  await logDeal(base, code, 'participants', lists, at)
  // Правка строк и участников сдвигает «Час оновлення» сделки.
  await sql`
    update deal set updated_at = ${time} where id = ${await idOf(base, code, 'deal', DEAL)}::uuid
  `.execute(owner)
}

/** Выдуманный ключ API проекта ALPI. */
async function apiKey(base: Base): Promise<string> {
  const { rows } = await sql<{ id: string }>`
    insert into api_key (project_id, name, secret_hash, secret_prefix, created_by)
    select p.id, 'Вигаданий ключ', ${'9'.repeat(64)}, 'vygadka3', (select id from "user" limit 1)
    from project p where p.code = 'alpi' returning id
  `.execute(base.owner)
  if (!rows[0]) throw new Error('ключ не создан')
  return rows[0].id
}

/** Человек (или ключ `keyId`) удаляет у сделки 1001 всё, что пришло из Pipedrive. */
async function removeAll(base: Base, keyId: string | null) {
  const { owner } = base
  for (const [table, id] of [
    ['note', 4001],
    ['task', 3001],
    ['file', FILE],
  ] as const) {
    await sql`
      update ${sql.table(table)} set deleted_at = now(), deleted_by_api_key_id = ${keyId}::uuid,
        deleted_by = case when ${keyId}::uuid is null then (select id from "user" limit 1) end
      where id = ${await idOf(base, 'alpi', table, id)}::uuid
    `.execute(owner)
  }
  const line = await idOf(base, 'alpi', 'deal_product', 7001)
  await sql`delete from deal_product where id = ${line}::uuid`.execute(owner)
  await logDeal(base, 'alpi', 'products', [[{ id: line }], []], EDITED, keyId)
  for (const person of [903, 905]) {
    const contactId = await idOf(base, 'alpi', 'contact', person)
    const row = await idOf(base, 'alpi', 'deal_participant', `${DEAL}:${person}`)
    await sql`delete from deal_participant where id = ${row}::uuid`.execute(owner)
    await logDeal(base, 'alpi', 'participants', [[{ contactId, role: null }], []], EDITED, keyId)
  }
}

describe('правка в CRM едет за сделкой в другой проект', () => {
  it.each(PASSES)('%s: каждая запись там один раз, повтор ничего не пишет', async (way, pass) => {
    const base = await opened(way === 'опрос' ? 'edits_poll' : 'edits_night')
    expect(await alive(base)).toEqual(original('alpi'))
    await edit(base)
    expect(await alive(base)).toEqual(corrected('alpi'))
    move(base, 'franch')
    await pass(syncOptions(base))
    base.fake.mark()
    // Доли на Pipedrive у задачи нет: файл едет и без неё.
    expect(await files(base, 0)).toMatchObject({ files: { moved: 1 }, failed: [] })
    expect(base.fake.paths()).toEqual([])
    expect(await alive(base)).toEqual(corrected('franch'))
    await expectQuiet(base)

    // Обратно — с правкой, которую сделали уже во «Франче».
    await edit(base, 'franch', 'Друга', '2026-01-12T10:00:00Z')
    move(base, 'alpi', '2026-01-13T10:00:00Z')
    await pass(syncOptions(base))
    await files(base, 0)
    expect(await alive(base)).toEqual([
      'alpi задача Правка людини Друга',
      'alpi заметка <p>Друга</p> исправлена',
      'alpi товар 3 x 750.5 скидка 10 Друга',
      'alpi участник 903 Директор',
      'alpi участник 905',
      'alpi файл Договір.pdf',
    ])
    await expectQuiet(base)
    const { rows } = await sql<{ n: string }>`
      select count(*) as n from webhook_event
    `.execute(base.owner)
    expect(Number(rows[0]?.n)).toBe(0)
  })

  it('более новая версия Pipedrive ложится поверх правки', async () => {
    const base = await opened('edits_newer')
    await edit(base)
    const { fake } = base
    fake.change('notes', 4001, { content: '<p>Нова</p>', update_time: '2026-01-12 10:00:00' })
    fake.change('activities', 3001, { subject: 'Нова', update_time: '2026-01-12T10:00:00Z' })
    const line = { ...fake.state.dealProducts.get(7001), quantity: 5 }
    fake.state.dealProducts.set(7001, { ...line, update_time: '2026-01-12T10:00:00Z' })
    move(base, 'franch', '2026-01-13T10:00:00Z')
    await runPoll(syncOptions(base))
    await files(base)
    const lines = await alive(base)
    expect(lines.filter((l) => !l.includes('заметка') && !l.includes('задача'))).toEqual([
      'franch товар 5 x 1000 скидка 0',
      // Роли Pipedrive не отдаёт: остаётся та, что задали в CRM.
      'franch участник 903 Бухгалтер',
      'franch участник 905',
      'franch файл Договір.pdf',
    ])
    expect(lines.filter((l) => l.includes('заметка') || l.includes('задача'))).toEqual([
      expect.stringMatching(/^franch задача Нова/),
      expect.stringMatching(/^franch заметка <p>Нова<\/p>/),
    ])
    await expectQuiet(base)
  })

  it('картинка заметки ждёт свой файл в новом проекте, а текст виден сразу', async () => {
    const image = `<img src="https://app.pipedrive.com/v1/files/${FILE}/download">`
    const base = await opened('edits_image', (own) => {
      const { notes } = own.fake.state
      notes.set(4001, { ...notes.get(4001), content: `<p>Нотатка 1</p>${image}` })
      addFile(own, FILE, { file_name: 'Фото.png' }, PNG)
    })
    const noteText = async () => (await alive(base)).filter((line) => line.includes('заметка'))
    const img = async (code: string) => {
      const deal = await idOf(base, code, 'deal', DEAL)
      return `<img src="/v1/deals/${deal}/files/${await idOf(base, code, 'file', FILE)}"`
    }
    expect((await noteText())[0]).toContain(await img('alpi'))
    await sql`
      update note set text = '<p>Від людини</p>' || text, updated_at = ${EDITED}::timestamptz,
        edited_at = ${EDITED}::timestamptz, edited_by = (select id from "user" limit 1)
      where id = ${await idOf(base, 'alpi', 'note', 4001)}::uuid
    `.execute(base.owner)
    move(base, 'franch')
    await runPoll(syncOptions(base))
    expect(await noteText()).toEqual([expect.stringContaining('franch заметка <p>Від людини</p>')])
    base.fake.mark()
    await files(base)
    expect(downloads(base)).toEqual([])
    const text = await noteText()
    expect(text).toEqual([expect.stringContaining('franch заметка <p>Від людини</p>')])
    expect(text[0]).toContain(await img('franch'))
    expect(text[0]).toContain('исправлена')
    await expectQuiet(base)
  })
})

describe('удалённое в CRM не возвращается', () => {
  it.each(['человек', 'ключ API'])('%s: ни на месте, ни после переезда и обратно', async (who) => {
    const base = await opened(who === 'человек' ? 'removed_user' : 'removed_key')
    await removeAll(base, who === 'человек' ? null : await apiKey(base))
    // Файл тронули в Pipedrive: каждый запуск задачи видит его среди изменённых.
    const file = { ...base.fake.extra.files.get(FILE), update_time: '2026-12-14 09:00:00' }
    base.fake.extra.files.set(FILE, file)
    await runReconcile(syncOptions(base))
    expect(await alive(base)).toEqual([])
    move(base, 'franch')
    for (const pass of [runPoll, runReconcile, runReconcile]) {
      await pass(syncOptions(base))
      await files(base)
      expect(await alive(base)).toEqual([])
    }
    await expectQuiet(base)
    const again = await load(base)
    const lines = again?.checks.find((check) => check.list === 'deal_products')
    expect(lines?.skipped[USER_DELETED]).toBe(1)

    move(base, 'alpi', '2026-01-13T10:00:00Z')
    await runPoll(syncOptions(base))
    await files(base)
    expect(await alive(base)).toEqual([])
    await expectQuiet(base)

    // Строку товаров изменили в Pipedrive позже удаления — она вернулась.
    const line = { ...base.fake.state.dealProducts.get(7001), quantity: 2 }
    base.fake.state.dealProducts.set(7001, { ...line, update_time: '2026-01-14T10:00:00Z' })
    await runReconcile(syncOptions(base))
    expect(await alive(base)).toEqual(['alpi товар 2 x 1000 скидка 0'])
  })

  /** Очистка корзины ALPI стирает все файлы, что в ней лежат; сколько стёрто. */
  const purge = (base: Bench) =>
    withProject(base.app, projectOf(base, 'alpi'), (trx) =>
      filePurger(base.storage).purgeExpired(trx, new Date('2100-01-01')),
    )
  const file = async (base: Bench) => (await alive(base)).filter((line) => line.includes('файл'))

  it('файл убрал переезд, корзина его стёрла — сделка вернулась, и файл с ней', async () => {
    const base = await opened('purged_moved')
    move(base, 'franch')
    await runPoll(syncOptions(base))
    await files(base)
    expect(await purge(base)).toBe(1)
    move(base, 'alpi', '2026-01-12T10:00:00Z')
    await runPoll(syncOptions(base))
    base.fake.mark()
    await files(base)
    expect(await file(base)).toEqual(['alpi файл Договір.pdf'])
    expect(downloads(base)).toEqual([])
  })

  it('файл удалил ключ API, корзина его стёрла — в другом проекте он не появляется', async () => {
    const base = await opened('purged_removed')
    await sql`
      update file set deleted_at = now(), deleted_by_api_key_id = ${await apiKey(base)}::uuid
      where id = ${await idOf(base, 'alpi', 'file', FILE)}::uuid
    `.execute(base.owner)
    expect(await purge(base)).toBe(1)
    // Pipedrive снова показывает файл среди изменённых, а сделка уезжает.
    addFile(base, FILE, { update_time: '2026-12-14 09:00:00' })
    move(base, 'franch')
    await runPoll(syncOptions(base))
    base.fake.mark()
    for (const _ of [1, 2]) {
      await files(base)
      expect(await file(base)).toEqual([])
    }
    expect(downloads(base)).toEqual([])
  })

  it('перенос файла оборвался, а новую копию успели удалить — она не возвращается', async () => {
    const base = await opened('removed_torn')
    move(base, 'franch')
    await runPoll(syncOptions(base))
    await files(base)
    // Прежняя копия в корзину уйти не успела.
    await sql`
      update file set deleted_at = null where id = ${await idOf(base, 'alpi', 'file', FILE)}::uuid
    `.execute(base.owner)
    await sql`
      update file set deleted_at = now(), deleted_by = (select id from "user" limit 1)
      where id = ${await idOf(base, 'franch', 'file', FILE)}::uuid
    `.execute(base.owner)
    for (const _ of [1, 2]) {
      expect((await files(base)).failed).toEqual([])
      expect((await alive(base)).filter((line) => line.includes('файл'))).toEqual([])
    }
  })
})

/**
 * Блокировку синхронизации (trySyncLock) держит сессия базы: у оборванного процесса база закрывает сессию
 * не сразу, и до этого опрос и сверка пропускают свой запуск («busy»).
 */
const lockFree = (base: Base) =>
  vi.waitFor(
    async () => {
      const { rows } = await sql`
        select from pg_locks where locktype = 'advisory' and granted
          and database = (select oid from pg_database where datname = current_database())
      `.execute(base.owner)
      expect(rows).toHaveLength(0)
    },
    { timeout: 20_000, interval: 20 },
  )

describe('обрыв посередине переезда', () => {
  it.each([
    ['note', 4001],
    ['task', 3001],
    ['deal_product', 7001],
    ['deal_participant', `${DEAL}:903`],
    ['file', FILE],
  ] as const)('новая копия не записалась (%s): следующий проход доделывает', async (type, id) => {
    const base = await opened(`torn_${type}`)
    await edit(base)
    move(base, 'franch')
    const go = await stopAt(base, type, id)
    // Отказ базы P0001 — не ошибка одной записи (entities.ts): опрос на ней останавливается. Файлы
    // переносит своя задача: её отказ — отказ файла.
    const poll = runPoll(syncOptions(base))
    if (type === 'file') await poll
    else await expect(poll).rejects.toThrow('обрыв теста')
    await files(base, 0)
    const text = (await alive(base)).join('\n')
    if (type === 'note') expect(text).toContain('alpi заметка <p>Від людини</p> исправлена')
    if (type === 'task') expect(text).toContain('alpi задача Правка людини Від людини')
    if (type === 'file') {
      expect(text).toContain('alpi файл Договір.pdf')
      const left: string[] = []
      for await (const { key } of base.storage.list(projectOf(base, 'franch'))) left.push(key)
      expect(left).toEqual([])
    }
    await go()
    await runReconcile(syncOptions(base))
    await files(base)
    expect(await alive(base)).toEqual(corrected('franch'))
    await expectQuiet(base)
  })

  it('процесс оборвался на любой записи опроса или файлов — две живые копии не остаются', async () => {
    const base = await opened('torn_process')
    await edit(base)
    let turn = 0
    const codes = ['franch', 'alpi'] as const
    /** Переезд № `turn`, который обрывается на точке `at` (null — не обрывается). */
    const crashed = async (at: number | null): Promise<string[]> => {
      const code = codes[turn % 2] ?? 'franch'
      turn += 1
      move(base, code, new Date(Date.UTC(2026, 1, turn)).toISOString())
      const crash = new Crash(at)
      const db = crashDb(base.appUrl, crash)
      try {
        await runPoll({ ...syncOptions(base), db })
        await files(base, 0, { db })
      } catch (error) {
        if (at === null) throw error
      } finally {
        await db.destroy()
      }
      await lockFree(base)
      // Повтор, который не прошёл («busy»), ничего бы не проверил.
      expect((await runPoll(syncOptions(base))).status).toBe('done')
      expect((await runReconcile(syncOptions(base))).status).toBe('done')
      expect((await files(base, 0)).failed).toEqual([])
      expect(await alive(base), crash.points.at(-1) ?? '').toEqual(corrected(code))
      return crash.points
    }
    await crashed(null)
    const points = await crashed(null)
    const own = points.flatMap((point, at) =>
      /"?(note|task|deal|deal_product|deal_participant|file)"?(,|$)/.test(point) ? [at] : [],
    )
    expect(own.length).toBeGreaterThan(5)
    for (const at of own) await crashed(at)
  }, 300_000)

  it('содержимого файла нет в хранилище — отказ этого файла, остальное переезжает', async () => {
    const base = await opened('torn_content')
    const id = await idOf(base, 'alpi', 'file', FILE)
    await base.storage.delete(`${projectOf(base, 'alpi')}/${id}`)
    move(base, 'franch')
    await runPoll(syncOptions(base))
    expect((await files(base, 0)).failed).toEqual([{ id: FILE, code: 'NO_CONTENT' }])
    expect(await alive(base)).toEqual([
      'alpi файл Договір.pdf',
      ...original('franch').filter((line) => !line.includes('файл')),
    ])
  })
})
