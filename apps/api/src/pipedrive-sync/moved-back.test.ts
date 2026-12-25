import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { type FilesContext, type LeftFile, leftFiles, moveFile } from './files.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { type Base, loadBench, syncOptions } from './testing/load-bench.ts'
import {
  type Bench,
  DEAL,
  downloads,
  EDITED,
  editedDeal,
  FILE,
  files,
  idOf,
  type Linked,
  linkOf,
  move,
  openMoved,
  outsider,
  PNG,
  projectOf,
} from './testing/moved-deal.ts'
import { openIssueLines } from './testing/record-sets.ts'

// Сделка уехала в другой проект и вернулась (тикет crm-pipedrive-sync/41, замечания ревью): то, чего в
// другом проекте нет (тип, люди, организация, товар и картинка, заведённые в CRM), на прежнем месте не
// теряется; закрепление, проблемы, файлы и расход ночи. Настоящий PostgreSQL против поддельного
// Pipedrive, данные выдуманные. Задача 3001 — с персоной 907 и организацией 805: они есть только в ALPI и
// к сделке 1001 не относятся.

loadBench()
vi.setConfig({ testTimeout: 120_000 })

const PERSON = 907
const ORGANIZATION = 805

const opened = (name: string) =>
  openMoved(name, ({ participants, activities }) => {
    participants.set(DEAL, [901, 903])
    const links = { person_id: PERSON, org_id: ORGANIZATION }
    activities.set(3001, { ...activities.get(3001), ...links })
  })

/** Переезд: опрос и задача файлов без доли на Pipedrive. */
async function go(base: Bench, to: 'franch' | 'alpi', time: string) {
  move(base, to, time)
  await runPoll(syncOptions(base))
  expect((await files(base, 0)).failed).toEqual([])
}

const RECORDS: [Linked, number | string][] = [
  ['note', 4001],
  ['task', 3001],
  ['deal_product', 7001],
  ['deal_participant', `${DEAL}:903`],
  ['file', FILE],
]

/** Записи сделки 1001 в проекте `code` целиком — все столбцы — и люди задачи. */
async function records(base: Base, code: string) {
  const found: Record<string, unknown> = {}
  for (const [table, id] of RECORDS) {
    const { rows } = await sql<{ row: unknown }>`
      select to_jsonb(t) as row from ${sql.table(table)} t
      where t.id::text = ${await linkOf(base, code, table, id)}
    `.execute(base.owner)
    found[table] = rows[0]?.row
  }
  const { rows } = await sql<{ people: string[] }>`
    select array_agg(contact_id::text order by contact_id) as people from task_contact
    where task_id::text = ${await linkOf(base, code, 'task', 3001)}
  `.execute(base.owner)
  const { rows: all } = await sql<{ role: string | null; contact: string }>`
    select role, contact_id as contact from deal_participant
    where deal_id = ${await idOf(base, code, 'deal', DEAL)}::uuid order by contact_id
  `.execute(base.owner)
  return { ...found, people: rows[0]?.people ?? [], participants: all }
}

/** Задача 3001 в проекте: тип, ответственный, организация, люди; в корзине — null. */
async function taskOf(base: Base, code: string) {
  const { rows } = await sql<{ line: string }>`
    select concat_ws(' | ', t.subject, tt.name, u.name, coalesce(o.name, '—'), coalesce((
        select string_agg(c.last_name, ', ' order by c.last_name)
        from task_contact tc join contact c on c.id = tc.contact_id where tc.task_id = t.id
      ), '—')) as line
    from task t join task_type tt on tt.id = t.type_id join "user" u on u.id = t.owner_id
    left join organization o on o.id = t.organization_id
    where t.deleted_at is null and t.id::text = ${await linkOf(base, code, 'task', 3001)}
  `.execute(base.owner)
  return rows[0]?.line ?? null
}

const taskIssues = async (base: Base) =>
  (await openIssueLines(base.owner)).filter((line) => line.startsWith('activity 3001 '))

/** Человек правит задачу 3001 и связывает её с тем, что завели только в CRM проекта ALPI. */
async function editTask(base: Base) {
  const alpi = projectOf(base, 'alpi')
  const id = await idOf(base, 'alpi', 'task', 3001)
  const owner = await outsider(base)
  await sql`
    with own as (
      insert into task_type (project_id, name, icon, sort)
      select ${alpi}::uuid, 'Свій тип', icon, 90 from task_type
      where project_id = ${alpi}::uuid limit 1 returning id
    )
    update task set subject = 'Правка', type_id = own.id, owner_id = ${owner},
      updated_at = ${EDITED}::timestamptz
    from own where task.id = ${id}::uuid
  `.execute(base.owner)
  await sql`
    with person as (
      insert into contact (project_id, first_name, last_name)
      values (${alpi}::uuid, 'Людина', 'з CRM') returning id
    )
    insert into task_contact (project_id, task_id, contact_id)
    select ${alpi}::uuid, ${id}::uuid, id from person
  `.execute(base.owner)
}

/** Проблемы без версии в третьем проекте зеркала, где копий записей нет. */
const strayIssues = (base: Base, issues: readonly (readonly [string, string, string])[]) =>
  sql`
    with third as (
      insert into project (code, name, pipedrive_mirror) values ('tretii', 'Третій', true)
      on conflict (code) do update set name = excluded.name returning id
    )
    insert into pipedrive_issue (project_id, entity, pipedrive_id, code, blocking)
    select id, entity, pd, problem, true
    from third, (values ${sql.join(issues.map((issue) => sql`(${sql.join(issue)})`))})
      as open (entity, pd, problem)
  `.execute(base.owner)

const TASK_IN_ALPI = `Правка | Свій тип | Людина ALPI | Організація ${ORGANIZATION} | ${PERSON}, з CRM`

/** Персону 907 и организацию 805 получает сделка «Франча» 1002: там появляются и они. */
function arrive(base: Base, time: string) {
  base.fake.state.participants.set(1002, [902, PERSON])
  base.fake.change('deals', 1002, { org_id: ORGANIZATION, update_time: time })
}

describe('сделка уехала и вернулась', () => {
  it('в другом проекте ничего не меняли — каждая запись прежняя, со всеми связями', async () => {
    const base = await opened('back_whole')
    const alpi = projectOf(base, 'alpi')
    const deal = await idOf(base, 'alpi', 'deal', DEAL)
    await editTask(base)
    // Заметка с картинкой, которую загрузили в CRM.
    const image = '6f1d6c1e-0000-4000-8000-000000000001'
    const user = await outsider(base, 'alpi', 'Редактор')
    await sql`
      insert into file (id, project_id, deal_id, name, content_type, size, storage_key, author_id)
      values (${image}::uuid, ${alpi}::uuid, ${deal}::uuid, 'Своя.png', 'image/png', ${PNG.length},
        ${`${alpi}/${image}`}, ${user})
    `.execute(base.owner)
    const src = `/v1/deals/${deal}/files/${image}`
    await sql`
      update note set text = ${`<p>Правка</p><img src="${src}">`}, edited_by = ${user},
        edited_at = ${EDITED}::timestamptz, updated_at = ${EDITED}::timestamptz
      where id = ${await idOf(base, 'alpi', 'note', 4001)}::uuid
    `.execute(base.owner)
    // Строка с товаром, которого в Pipedrive нет; роль участника и участник из CRM.
    await sql`
      with own as (
        insert into product (project_id, name) values (${alpi}::uuid, 'Свій товар') returning id
      )
      update deal_product set product_id = own.id, quantity = 4, updated_at = ${EDITED}::timestamptz
      from own where deal_product.id = ${await idOf(base, 'alpi', 'deal_product', 7001)}::uuid
    `.execute(base.owner)
    await sql`
      update deal_participant set role = 'Бухгалтер'
      where id = ${await idOf(base, 'alpi', 'deal_participant', `${DEAL}:903`)}::uuid
    `.execute(base.owner)
    await sql`
      with person as (
        insert into contact (project_id, first_name) values (${alpi}::uuid, 'Свій учасник') returning id
      )
      insert into deal_participant (project_id, deal_id, contact_id, role)
      select ${alpi}::uuid, ${deal}::uuid, id, 'Гість' from person
    `.execute(base.owner)
    await editedDeal(base, 'alpi')

    const before = await records(base, 'alpi')
    expect(await taskOf(base, 'alpi')).toBe(TASK_IN_ALPI)
    let day = 11
    for (const _ of [1, 2]) {
      await go(base, 'franch', `2026-01-${day++}T10:00:00Z`)
      await runReconcile(syncOptions(base))
      // Тип и ответственный «Франча»; персона и организация из Pipedrive ждут, пока там появятся.
      expect(await taskOf(base, 'alpi')).toBeNull()
      expect(await taskOf(base, 'franch')).toBe('Правка | Дзвінок | Власник Вигадана | — | —')
      expect(await taskIssues(base)).toEqual(['activity 3001 PENDING_LINK'])
      const there = await records(base, 'franch')
      expect(JSON.stringify(there)).toContain('<p>Правка</p>')
      expect(JSON.stringify(there)).not.toContain(image)

      await go(base, 'alpi', `2026-01-${day++}T10:00:00Z`)
      expect(await records(base, 'alpi')).toEqual(before)
      expect(await taskOf(base, 'franch')).toBeNull()
      expect(await taskIssues(base)).toEqual([])
      await runReconcile(syncOptions(base))
      expect(await records(base, 'alpi')).toEqual(before)
    }
  })

  it('персона и организация появились в новом проекте — задача их получает, проблема закрыта', async () => {
    const base = await opened('back_arrived')
    await editTask(base)
    const before = await records(base, 'alpi')
    await go(base, 'franch', '2026-01-11T10:00:00Z')
    arrive(base, '2026-01-12T10:00:00Z')
    for (const _ of [1, 2]) await runReconcile(syncOptions(base))
    const task = `Правка | Дзвінок | Власник Вигадана | Організація ${ORGANIZATION} | ${PERSON}`
    expect(await taskOf(base, 'franch')).toBe(task)
    expect(await taskIssues(base)).toEqual([])
    const there = await records(base, 'franch')

    await go(base, 'alpi', '2026-01-13T10:00:00Z')
    expect(await records(base, 'alpi')).toEqual(before)
    await go(base, 'franch', '2026-01-14T10:00:00Z')
    expect(await records(base, 'franch')).toEqual(there)
    expect(await taskIssues(base)).toEqual([])
  })

  it('в другом проекте задачу правили, не дождавшись её людей, — правка и связи Pipedrive на месте', async () => {
    const base = await opened('back_edited')
    await editTask(base)
    await go(base, 'franch', '2026-01-11T10:00:00Z')
    await sql`
      update task set subject = 'Друга', updated_at = '2026-01-12T10:00:00Z'
      where id = ${await idOf(base, 'franch', 'task', 3001)}::uuid
    `.execute(base.owner)
    await runReconcile(syncOptions(base))
    await go(base, 'alpi', '2026-01-13T10:00:00Z')
    expect(await taskOf(base, 'alpi')).toBe(
      `Друга | Дзвінок | Власник Вигадана | Організація ${ORGANIZATION} | ${PERSON}`,
    )
    expect(await taskIssues(base)).toEqual([])
  })

  it('закрепили и открепили в CRM, текст не меняли — в другом проекте так же', async () => {
    const base = await openMoved('back_pins', ({ notes }) => {
      const pinned = { content: '<p>Закріплена</p>', pinned_to_deal_flag: true }
      notes.set(4100, { ...notes.get(4001), id: 4100, ...pinned })
    })
    const pins = async (code: string) => {
      const line = async (id: number) => {
        const { rows } = await sql<{ at: Date | null }>`
          select pinned_at as at from note where deleted_at is null
            and id::text = ${await linkOf(base, code, 'note', id)}
        `.execute(base.owner)
        return rows[0]?.at?.toISOString() ?? null
      }
      return [await line(4001), await line(4100)]
    }
    const pin = async (code: string, id: number, at: string | null) =>
      sql`
        update note set pinned_at = ${at}::timestamptz
        where id = ${await idOf(base, code, 'note', id)}::uuid
      `.execute(base.owner)
    expect(await pins('alpi')).toEqual([null, expect.any(String)])
    await pin('alpi', 4001, '2026-01-09T10:00:00Z')
    await pin('alpi', 4100, null)
    await go(base, 'franch', '2026-01-11T10:00:00Z')
    expect(await pins('franch')).toEqual(['2026-01-09T10:00:00.000Z', null])
    await pin('franch', 4001, null)
    await pin('franch', 4100, '2026-01-12T10:00:00Z')
    await go(base, 'alpi', '2026-01-13T10:00:00Z')
    expect(await pins('alpi')).toEqual([null, '2026-01-12T10:00:00.000Z'])
  })

  it('проблема правленой записи в проекте, где её копии нет, закрывается переездом', async () => {
    const base = await opened('back_issue')
    await strayIssues(base, [
      ['note', '4001', 'NOTE_TEXT_INVALID'],
      ['activity', '3001', 'PENDING_LINK'],
    ])
    for (const [table, id] of [
      ['note', 4001],
      ['task', 3001],
    ] as const) {
      await sql`
        update ${sql.table(table)} set updated_at = ${EDITED}::timestamptz
        where id = ${await idOf(base, 'alpi', table, id)}::uuid
      `.execute(base.owner)
    }
    const blocking = async () =>
      (await openIssueLines(base.owner)).filter((line) =>
        /^(note 4|activity 3)001 .*блок/.test(line),
      )
    expect(await blocking()).toHaveLength(2)
    await go(base, 'franch', '2026-01-11T10:00:00Z')
    expect(await blocking()).toEqual([])
  })

  it('проблема задачи в проекте без её копии закрывается и без записи — ночь её больше не пишет', async () => {
    const base = await opened('back_unchanged')
    const rewritten = async () => {
      const { entities } = await runReconcile(syncOptions(base))
      return entities.find((entity) => entity.name === 'task')?.rewritten ?? 0
    }
    await rewritten()
    const quiet = await rewritten()
    for (const edited of [false, true]) {
      if (edited) {
        await sql`
          update task set updated_at = ${EDITED}::timestamptz
          where id = ${await idOf(base, 'alpi', 'task', 3001)}::uuid
        `.execute(base.owner)
      }
      await strayIssues(base, [['activity', '3001', 'PENDING_LINK']])
      expect(await taskIssues(base)).toHaveLength(1)
      expect(await rewritten()).toBe(quiet + 1)
      expect(await taskIssues(base)).toEqual([])
      expect(await rewritten()).toBe(quiet)
    }
  })
})

describe('результат задачи и справочник другого проекта (crm-tasks/19)', () => {
  /** Живая задача 3001 в проекте: результат, выполнена ли, код из служебной таблицы. */
  const resultOf = async (base: Base, code: string) => {
    const { rows } = await sql<{ result: string | null; done: boolean; lost: string | null }>`
      select t.result, t.done_at is not null as done, u.data #>> '{carried,result,code}' as lost
      from task t left join pipedrive_unmapped u on u.project_id = t.project_id
        and u.entity_type = 'task' and u.entity_id = '3001'
      where t.deleted_at is null and t.id::text = ${await linkOf(base, code, 'task', 3001)}
    `.execute(base.owner)
    return rows
  }
  /** Задачу 3001 выполнили в CRM проекта `code` в `at` с результатом `result`. */
  const complete = async (base: Base, code: string, at: string, result: string | null) => {
    await sql`
      update task set done_at = ${at}::timestamptz, result = ${result}, updated_at = ${at}::timestamptz
      where id = ${await idOf(base, code, 'task', 3001)}::uuid
    `.execute(base.owner)
    await editedDeal(base, code)
  }

  it('в новом проекте такого нет — поле пустое, код не теряется и возвращается со сделкой', async () => {
    const base = await opened('result_missing')
    await sql`
      insert into task_result (project_id, code, name_uk, position)
      values (${projectOf(base, 'alpi')}::uuid, 'svii', 'Свій результат', 90)
    `.execute(base.owner)
    await complete(base, 'alpi', EDITED, 'svii')
    const there = [{ result: null, done: true, lost: 'svii' }]
    const home = [{ result: 'svii', done: true, lost: null }]
    await go(base, 'franch', '2026-01-11T10:00:00Z')
    expect(await resultOf(base, 'alpi')).toEqual([])
    expect(await resultOf(base, 'franch')).toEqual(there)
    // Персона и организация приехали позже: код остаётся и после досвязывания.
    arrive(base, '2026-01-12T10:00:00Z')
    for (const _ of [1, 2]) await runReconcile(syncOptions(base))
    expect(await taskIssues(base)).toEqual([])
    expect(await resultOf(base, 'franch')).toEqual(there)

    // Там правили другое поле — результат едет обратно; уехала ещё раз — снова ждёт.
    await sql`
      update task set subject = 'Друга', updated_at = '2026-01-13T10:00:00Z'
      where id = ${await idOf(base, 'franch', 'task', 3001)}::uuid
    `.execute(base.owner)
    await editedDeal(base, 'franch')
    await go(base, 'alpi', '2026-01-14T10:00:00Z')
    expect(await resultOf(base, 'alpi')).toEqual(home)
    await go(base, 'franch', '2026-01-15T10:00:00Z')
    expect(await resultOf(base, 'franch')).toEqual(there)

    // Выполнили заново без результата — прежний к этому выполнению не относится.
    await complete(base, 'franch', '2026-01-16T10:00:00Z', null)
    await go(base, 'alpi', '2026-01-17T10:00:00Z')
    expect(await resultOf(base, 'alpi')).toEqual([{ result: null, done: true, lost: null }])
  })

  it('там поставили другой и очистили — прежний со сделкой не возвращается (тикет 43)', async () => {
    const base = await opened('result_cleared')
    await sql`
      insert into task_result (project_id, code, name_uk, position)
      values (${projectOf(base, 'alpi')}::uuid, 'svii', 'Свій результат', 90)
    `.execute(base.owner)
    await complete(base, 'alpi', EDITED, 'svii')
    await go(base, 'franch', '2026-01-11T10:00:00Z')
    expect(await resultOf(base, 'franch')).toEqual([{ result: null, done: true, lost: 'svii' }])
    const task = await idOf(base, 'franch', 'task', 3001)
    for (const [at, result] of [
      ['2026-01-12T10:00:00Z', 'connected'],
      ['2026-01-12T11:00:00Z', null],
    ] as const) {
      await sql`
        update task set result = ${result}, updated_at = ${at}::timestamptz where id = ${task}::uuid
      `.execute(base.owner)
      await sql`
        insert into change_log (project_id, entity_type, entity_id, field, after, occurred_at)
        values (${projectOf(base, 'franch')}::uuid, 'task', ${task}::uuid, 'result',
          to_jsonb(${result}::text), ${at}::timestamptz)
      `.execute(base.owner)
    }
    await editedDeal(base, 'franch')
    await go(base, 'alpi', '2026-01-14T10:00:00Z')
    expect(await resultOf(base, 'alpi')).toEqual([{ result: null, done: true, lost: null }])
  })

  it('в новом проекте такой в архиве — остаётся у задачи', async () => {
    const base = await opened('result_archived')
    await sql`
      update task_result set archived_at = now()
      where project_id = ${projectOf(base, 'franch')}::uuid and code = 'connected'
    `.execute(base.owner)
    await complete(base, 'alpi', EDITED, 'connected')
    await go(base, 'franch', '2026-01-11T10:00:00Z')
    expect(await resultOf(base, 'franch')).toEqual([
      { result: 'connected', done: true, lost: null },
    ])
  })
})

describe('файл: сделка вернулась во время переноса', () => {
  /** Файл 5001 у уехавшей сделки, прочитанный задачей, и её окружение. */
  async function reading(name: string) {
    const base = await opened(name)
    move(base, 'franch')
    await runPoll(syncOptions(base))
    const alpi = projectOf(base, 'alpi')
    const [left] = await withProject(base.app, alpi, (trx) => leftFiles(trx, alpi))
    if (!left) throw new Error('файл не прочитан')
    const ctx: FilesContext = {
      db: base.app,
      storage: base.storage,
      projects: new Set(base.projects.map((project) => project.id)),
      users: new Map(),
      members: new Map(),
    }
    return { base, ctx, left }
  }
  const alive = async (base: Base, { id }: LeftFile) => {
    const { rows } = await sql<{ live: boolean }>`
      select deleted_at is null as live from file where id = ${id}::uuid
    `.execute(base.owner)
    return rows[0]?.live
  }

  it('до переноса — файл остаётся у живой сделки', async () => {
    const { base, ctx, left } = await reading('race_before')
    move(base, 'alpi', '2026-01-12T10:00:00Z')
    await runPoll(syncOptions(base))
    expect(await moveFile(ctx, left)).toBeNull()
    expect(await alive(base, left)).toBe(true)
    expect(await linkOf(base, 'franch', 'file', FILE)).toBeNull()
    base.fake.mark()
    await files(base)
    expect(await alive(base, left)).toBe(true)
    expect(downloads(base)).toEqual([])
  })

  it('пока копировалось содержимое — тоже', async () => {
    const { base, ctx, left } = await reading('race_during')
    const back = sql`
      update deal set deleted_at = null where id = ${left.record.id}::uuid
    `
    const { storage } = ctx
    ctx.storage = {
      put: (key, body) => storage.put(key, body),
      delete: (key) => storage.delete(key),
      list: (prefix) => storage.list(prefix),
      stream: async (key) => {
        await back.execute(base.owner)
        return storage.stream(key)
      },
    }
    expect(await moveFile(ctx, left)).toBeNull()
    expect(await alive(base, left)).toBe(true)
  })
})

describe('расход ночи', () => {
  it('правленые в CRM задачи и заметки стоят не дороже неправленых', async () => {
    const base = await opened('night_cost')
    /** Число запросов к базе за одну ночную сверку без изменений. */
    const night = async () => {
      let queries = 0
      const db = base.app.withPlugin({
        transformQuery: ({ node }) => {
          queries += 1
          return node
        },
        transformResult: async ({ result }) => result,
      })
      await runReconcile({ ...syncOptions(base), db })
      return queries
    }
    await night()
    await night()
    const untouched = await night()
    expect(untouched).toBeGreaterThan(0)
    for (const [table, from] of [
      ['note', 4001],
      ['task', 3001],
    ] as const) {
      const ids = Array.from({ length: 10 }, (_, i) => String(from + i))
      const { numAffectedRows } = await sql`
        update ${sql.table(table)} set updated_at = ${EDITED}::timestamptz
        where id::text in (
          select entity_id from external_link
          where entity_type = ${table} and external_id = any(cast(${ids} as text[]))
        )
      `.execute(base.owner)
      expect(Number(numAffectedRows)).toBe(10)
    }
    expect(await night()).toBeLessThanOrEqual(untouched)
  })
})
