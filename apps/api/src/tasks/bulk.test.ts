import { randomUUID } from 'node:crypto'
import { withProject } from '@alpi/db'
import {
  fullPermissions,
  MAX_TASK_SHIFT_DAYS,
  ROLE_TEMPLATES,
  type RolePermissions,
  type UndoReportItem,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MAX_BODY_BYTES } from '../app.ts'
import type { BulkAction } from '../bulk/registry.ts'
import {
  type BulkJobDetails,
  type BulkJobSummary,
  MAX_BULK_BODY_BYTES,
  MAX_SELECTED_IDS,
} from '../bulk/routes.ts'
import type { HistoryOperationsPage } from '../history/routes.ts'
import { sendTaskReminders } from '../notifications/reminders.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { bulkOperations } from '../testing/bulk.ts'
import { TASK_BULK_REGISTRY } from './bulk.ts'
import { completeTask } from './tasks.ts'

// Массовые действия с задачами и их отмена (тикет crm-tasks/17) на настоящем PostgreSQL: операция
// запускается маршрутом /v1/bulk-jobs, отмена — маршрутами /v1/history, обе задачи выполняет
// исполнитель массовых операций. Имена и темы — выдуманные.

const MANAGER = ROLE_TEMPLATES.find((t) => t.key === 'manager')?.permissions as RolePermissions

interface Row {
  owner: string
  start: string | null
  startTime: string | null
  end: string | null
  endTime: string | null
  done: boolean
  doneBy: string | null
}

describe('массовые действия с задачами', () => {
  let h: ApiHarness
  let ops: ReturnType<typeof bulkOperations>
  let admin: SignedInUser
  /** Менеджер: охват задач «свои», «массовых операций» нет (шаблон manager). */
  let mate: SignedInUser
  /** Второй менеджер — новый ответственный при передаче. */
  let other: SignedInUser
  /** Видит все задачи, меняет только свои. */
  let watcher: SignedInUser
  let project: string
  let foreign: string
  let typeId: string
  let foreignType: string
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_bulk')
    admin = await h.signIn('owner')
    mate = await h.signIn()
    other = await h.signIn()
    watcher = await h.signIn()
    project = (await h.createProject(admin, 'Масові дії')).id
    foreign = (await h.createProject(admin, 'Інший проєкт')).id
    for (const user of [mate, other, watcher]) await h.addMember(project, user.id, 'manager')
    await setRole(watcher.id, {
      ...MANAGER,
      scopes: { ...MANAGER.scopes, tasks: { read: 'all', write: 'own' } },
    })
    typeId = await typeOf(project)
    foreignType = await typeOf(foreign)
    ops = bulkOperations(h, TASK_BULK_REGISTRY, project)
  })

  beforeEach(async () => {
    await h.owner.deleteFrom('notification').where('project_id', '=', project).execute()
  })

  afterAll(async () => {
    await h?.stop()
  })

  // ---- Данные ---------------------------------------------------------------------------------

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function typeOf(projectId: string) {
    const { id } = await h.owner
      .insertInto('task_type')
      .values({ project_id: projectId, name: 'Дзвінок (масово)', icon: 'call', sort: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  const setRole = async (userId: string, permissions: RolePermissions) =>
    h.owner
      .updateTable('project_member')
      .set({ role_id: await createRole(h, project, permissions) })
      .where('project_id', '=', project)
      .where('user_id', '=', userId)
      .execute()

  /** Задача служебным подключением: операций и истории не оставляет. */
  async function insertTask(
    owner = admin.id,
    fields: {
      start?: string | null
      end?: string
      time?: [string, string]
      done?: boolean
      deleted?: boolean
      project?: string
    } = {},
  ): Promise<string> {
    const { start = '2026-12-10', end = start, time, done, deleted } = fields
    const at = new Date('2026-12-01T10:00:00Z')
    const { id } = await h.owner
      .insertInto('task')
      .values({
        project_id: fields.project ?? project,
        type_id: fields.project === foreign ? foreignType : typeId,
        subject: `Масова задача ${++counter}`,
        start_date: start,
        end_date: end,
        ...(time ? { start_time: time[0], end_time: time[1] } : {}),
        owner_id: owner,
        created_by: owner,
        ...(done ? { done_at: at, done_by: owner } : {}),
        ...(deleted ? { deleted_at: at } : {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  async function rowOf(id: string): Promise<Row> {
    const { rows } = await sql<Row>`
      select owner_id as owner, to_char(start_date, 'YYYY-MM-DD') as start,
        to_char(start_time, 'HH24:MI') as "startTime", to_char(end_date, 'YYYY-MM-DD') as "end",
        to_char(end_time, 'HH24:MI') as "endTime", done_at is not null as done, done_by as "doneBy"
      from task where id = ${id}
    `.execute(h.owner)
    return rows[0] as Row
  }

  /** Изменённые поля по алфавиту: порядок строк одной правки не важен. */
  const historyOf = async (id: string) =>
    (
      await h.owner
        .selectFrom('change_log')
        .select(['field', 'actor_id'])
        .where('entity_type', '=', 'task')
        .where('entity_id', '=', id)
        .orderBy('id')
        .execute()
    )
      .map((row) => {
        expect(row.actor_id).toBe(admin.id)
        return row.field
      })
      .sort()

  const eventsOf = async (id: string) =>
    (
      await h.owner
        .selectFrom('webhook_event')
        .select(['type'])
        .where('entity_type', '=', 'task')
        .where('entity_id', '=', id)
        .orderBy('id')
        .execute()
    ).map((e) => e.type)

  /** «Вам призначили»: сколько задач и от кого — по уведомлению на элемент. */
  const assigned = async (userId: string) =>
    (
      await h.owner
        .selectFrom('notification')
        .select(['count', 'actor_user_id'])
        .where('project_id', '=', project)
        .where('user_id', '=', userId)
        .where('kind', '=', 'task_assigned')
        .execute()
    ).map((row) => [row.count, row.actor_user_id])

  const codes = (job: BulkJobDetails) => job.errors.map((e) => [e.recordId, e.code])
  const skipped = (items: readonly UndoReportItem[]) =>
    items.filter((i) => i.outcome === 'skipped').map((i) => `${i.field}:${i.reason}`)

  const edit = (id: string, body: Record<string, unknown>) =>
    admin.api('PATCH', `/v1/tasks/${id}`, { project, body })

  const DAY = { start: '2026-12-10', end: '2026-12-12' }
  const TIMED = { ...DAY, time: ['10:00', '10:30'] as [string, string] }

  // ---- Действия -------------------------------------------------------------------------------

  /** Каждое действие: задача TIMED администратора и то, что в ней меняется. */
  const CASES: {
    action: string
    params(): Record<string, unknown>
    after(): Partial<Row>
    fields: string[]
    event?: string
    /** Правка человека после операции, из-за которой отмена не трогает поля операции. */
    later: Record<string, unknown> | 'reopen'
  }[] = [
    {
      action: 'tasks.date',
      params: () => ({ startDate: '2027-01-15' }),
      after: () => ({ start: '2027-01-15', end: '2027-01-17' }),
      fields: ['startDate', 'endDate'],
      later: { startTime: '11:00', endTime: '11:30' },
    },
    {
      action: 'tasks.date',
      params: () => ({ startDate: null }),
      after: () => ({ start: null, startTime: null, end: null, endTime: null }),
      fields: ['startDate', 'startTime', 'endDate', 'endTime'],
      later: { startDate: '2027-02-01' },
    },
    {
      action: 'tasks.shift',
      params: () => ({ days: 30 }),
      after: () => ({ start: '2027-01-09', end: '2027-01-11' }),
      fields: ['startDate', 'endDate'],
      later: { startDate: '2027-02-01' },
    },
    {
      action: 'tasks.shift',
      params: () => ({ days: -10 }),
      after: () => ({ start: '2026-11-30', end: '2026-12-02' }),
      fields: ['startDate', 'endDate'],
      later: { endDate: '2026-12-05' },
    },
    {
      action: 'tasks.complete',
      params: () => ({}),
      after: () => ({ done: true, doneBy: admin.id }),
      fields: ['doneAt'],
      event: 'task.completed',
      later: 'reopen',
    },
    {
      action: 'tasks.assign',
      params: () => ({ ownerId: other.id }),
      after: () => ({ owner: other.id }),
      fields: ['ownerId'],
      later: { ownerId: 'watcher' },
    },
  ]

  describe.each(CASES.map((c) => [`${c.action} ${c.fields.length} полей`, c] as const))(
    '%s',
    (_name, c) => {
      const seed = () => Promise.all([1, 2, 3].map(() => insertTask(admin.id, TIMED)))

      it('меняет каждую задачу с историей и событием, как карточка; отмена возвращает всё', async () => {
        const ids = await seed()
        const before = await Promise.all(ids.map(rowOf))

        const job = await ops.bulk(admin, c.action, ids, c.params())

        expect(job).toMatchObject({ status: 'done', total: 3, processed: 3, failed: 0 })
        for (const [i, id] of ids.entries()) {
          expect(await rowOf(id)).toEqual({ ...before[i], ...c.after() })
          expect(await historyOf(id)).toEqual([...c.fields].sort())
          expect(await eventsOf(id)).toEqual([c.event ?? 'task.updated'])
        }

        const report = await ops.undo(admin, job.id)

        expect(report.counts.records).toEqual({ reverted: 3, skipped: 0 })
        expect(report.items.every((item) => item.title?.startsWith('Масова задача'))).toBe(true)
        for (const [i, id] of ids.entries()) {
          expect(await rowOf(id)).toEqual(before[i])
          expect((await eventsOf(id)).sort()).toEqual([c.event ?? 'task.updated', 'task.updated'])
        }
      })

      it('задачу, изменённую после операции, отмена не трогает, остальные возвращает', async () => {
        const [edited = '', ...plain] = await seed()
        const before = await rowOf(plain[0] ?? '')
        const job = await ops.bulk(admin, c.action, [edited, ...plain], c.params())
        const { later } = c
        const changed =
          later === 'reopen'
            ? await admin.api('POST', `/v1/tasks/${edited}/reopen`, { project })
            : await edit(edited, later.ownerId ? { ownerId: watcher.id } : later)
        await json(changed)
        const mine = await rowOf(edited)

        const report = await ops.undo(admin, job.id)

        expect(await rowOf(edited)).toEqual(mine)
        for (const id of plain) expect(await rowOf(id)).toEqual(before)
        expect(skipped(report.items).sort()).toEqual(
          c.fields.map((field) => `${field}:CHANGED_AFTER`).sort(),
        )
      })

      it('без права «задачи: изменять» — 403; вне охвата, в корзине и чужая — в журнал с причиной', async () => {
        const reader = await h.signIn()
        await h.addMember(project, reader.id, 'manager')
        await setRole(reader.id, {
          ...MANAGER,
          actions: { ...MANAGER.actions, tasks: ['view'] },
        })
        const own = await insertTask(watcher.id, TIMED)
        const seen = await insertTask(other.id, TIMED)
        const trashed = await insertTask(watcher.id, { ...TIMED, deleted: true })
        const alien = await insertTask(admin.id, { ...TIMED, project: foreign })
        expect((await ops.launch(reader, c.action, [own], c.params())).status).toBe(403)

        const before = await rowOf(seen)
        const job = await ops.bulk(watcher, c.action, [own, seen, trashed, alien], c.params())

        expect(codes(job)).toEqual([seen, trashed, alien].map((id) => [id, 'OUT_OF_SCOPE']))
        // Свою видно с названием; чужого проекта — нет, и ответ не говорит, есть ли она.
        expect(job.errors.map((e) => e.title !== null)).toEqual([true, true, false])
        expect(await rowOf(seen)).toEqual(before)
        expect((await rowOf(own)).owner).toBe((c.after().owner ?? watcher.id) as string)
      })

      it('право отняли между порциями — остальные задачи не меняются', async () => {
        const who = await h.signIn()
        await h.addMember(project, who.id, 'manager')
        await setRole(who.id, fullPermissions())
        const ids = [...(await seed()), await insertTask(admin.id, TIMED)]
        const before = await rowOf(ids[3] ?? '')
        const { id } = await json<BulkJobSummary>(
          await ops.launch(who, c.action, ids, c.params()),
          202,
        )
        const stop = { batchSize: 2, signal: AbortSignal.abort() }
        await expect(ops.run(id, stop)).rejects.toThrow('остановлен')
        await setRole(who.id, { ...MANAGER, actions: { ...MANAGER.actions, tasks: ['view'] } })

        await ops.run(id, { batchSize: 2 })

        const job = await ops.details(admin, id)
        expect(job.errors.map((e) => e.code)).toEqual(['PERMISSION_DENIED', 'PERMISSION_DENIED'])
        expect(await rowOf(ids[0] ?? '')).not.toEqual(before)
        expect(await rowOf(ids[3] ?? '')).toEqual(before)
      })
    },
  )

  it('ключ API массовые действия не запускает — 403', async () => {
    const key = await createApiKey(
      h,
      admin,
      project,
      await createRole(h, project, fullPermissions()),
    )
    const res = await key.call(ops.app, 'POST', '/v1/bulk-jobs', {
      body: { action: 'tasks.complete', selection: { ids: [await insertTask()] } },
    })
    expect(await json<{ code: string }>(res, 403)).toMatchObject({ code: 'API_KEY_NOT_ALLOWED' })
  })

  // ---- Срок -----------------------------------------------------------------------------------

  describe('срок', () => {
    it('задача без даты: сдвиг не меняет и называет её в журнале; дату на день получает', async () => {
      const undated = await insertTask(admin.id, { start: null })
      const dated = await insertTask()
      const shifted = await ops.bulk(admin, 'tasks.shift', [undated, dated], { days: 1 })
      expect(shifted).toMatchObject({ processed: 2, failed: 1 })
      expect(shifted.errors).toMatchObject([
        { recordId: undated, code: 'TASK_HAS_NO_DATE', title: expect.stringMatching(/^Масова/) },
      ])
      expect(await rowOf(undated)).toMatchObject({ start: null, end: null })
      expect(await historyOf(undated)).toEqual([])
      expect(await rowOf(dated)).toMatchObject({ start: '2026-12-11', end: '2026-12-11' })

      const job = await ops.bulk(admin, 'tasks.date', [undated], { startDate: '2026-12-24' })
      expect(job.failed).toBe(0)
      const day = { start: '2026-12-24', startTime: null, end: '2026-12-24', endTime: null }
      expect(await rowOf(undated)).toMatchObject(day)
      await ops.undo(admin, job.id)
      expect(await rowOf(undated)).toMatchObject({ start: null, end: null })
    })

    it('дата, что уже стоит, и снятая у задачи без даты — без истории и события', async () => {
      const same = await insertTask(admin.id, { start: '2026-12-24' })
      const undated = await insertTask(admin.id, { start: null })
      await ops.bulk(admin, 'tasks.date', [same], { startDate: '2026-12-24' })
      await ops.bulk(admin, 'tasks.date', [undated], { startDate: null })
      for (const id of [same, undated]) {
        expect(await historyOf(id)).toEqual([])
        expect(await eventsOf(id)).toEqual([])
      }
    })

    it('через переход на летнее время местное время то же, а напоминание приходит к нему', async () => {
      // В Киеве часы переводят ночью на 28 марта 2027: до — UTC+2, после — UTC+3.
      const id = await insertTask(admin.id, { start: '2027-03-26', time: ['10:00', '10:30'] })
      await ops.bulk(admin, 'tasks.shift', [id], { days: 3 })
      expect(await rowOf(id)).toMatchObject({
        ...{ start: '2027-03-29', startTime: '10:00' },
        ...{ end: '2027-03-29', endTime: '10:30' },
      })
      const reminders = async () =>
        (
          await h.owner
            .selectFrom('notification')
            .select('task_start_at')
            .where('task_id', '=', id)
            .where('kind', '=', 'task_reminder')
            .execute()
        ).map((row) => new Date(row.task_start_at as Date | string).toISOString())
      // Прежний день: напоминания нет. Новый: начало — 07:00 UTC, а не 08:00.
      await sendTaskReminders(h.appDb, new Date('2027-03-26T07:59:00Z'))
      expect(await reminders()).toEqual([])
      await sendTaskReminders(h.appDb, new Date('2027-03-29T06:59:00Z'))
      expect(await reminders()).toEqual(['2027-03-29T07:00:00.000Z'])
    })

    it('дальше границ календаря — INVALID_TASK у этой задачи, остальные сдвинуты', async () => {
      const edge = await insertTask(admin.id, { start: '9999-12-31' })
      const near = await insertTask()
      const job = await ops.bulk(admin, 'tasks.shift', [edge, near], { days: MAX_TASK_SHIFT_DAYS })
      expect(codes(job)).toEqual([[edge, 'INVALID_TASK']])
      expect((await rowOf(near)).start).toBe('2036-12-07')
    })
  })

  // ---- Выполнить и передать -------------------------------------------------------------------

  it('выполненная раньше остаётся как была, в журнале её нет', async () => {
    const done = await insertTask(mate.id, { done: true })
    const open = await insertTask()
    const job = await ops.bulk(admin, 'tasks.complete', [done, open])
    expect(job.failed).toBe(0)
    expect(await rowOf(done)).toMatchObject({ done: true, doneBy: mate.id })
    expect(await historyOf(done)).toEqual([])
    await ops.undo(admin, job.id)
    expect((await rowOf(done)).done).toBe(true)
    expect((await rowOf(open)).done).toBe(false)
  })

  it('передача в несколько порций — одно уведомление с числом перешедших; автору и прежним — ничего', async () => {
    const mine = await insertTask(other.id)
    const ids = [mine, ...(await Promise.all([1, 2, 3, 4].map(() => insertTask(mate.id))))]
    const job = await ops.bulk(admin, 'tasks.assign', ids, { ownerId: other.id })
    expect(job.failed).toBe(0)
    expect(await historyOf(mine)).toEqual([])
    expect(await assigned(other.id)).toEqual([[4, admin.id]])
    expect(await assigned(mate.id)).toEqual([])
    expect(await assigned(admin.id)).toEqual([])
    // Отмена возвращает задачи — прежнему ответственному тоже одно.
    await ops.undo(admin, job.id)
    expect(await assigned(mate.id)).toEqual([[4, admin.id]])
  })

  it('менеджер передаёт свою задачу коллеге: она уходит из его охвата, и в журнале её названия нет', async () => {
    const id = await insertTask(mate.id)
    expect((await ops.bulk(mate, 'tasks.assign', [id], { ownerId: other.id })).failed).toBe(0)
    expect((await rowOf(id)).owner).toBe(other.id)
    const back = await ops.bulk(mate, 'tasks.assign', [id], { ownerId: mate.id })
    expect(back.errors).toMatchObject([{ recordId: id, code: 'OUT_OF_SCOPE', title: null }])
  })

  it('отмена передачи: выполненная после неё остаётся (TASK_DONE), выполненная до — возвращается', async () => {
    const before = await insertTask(mate.id, { done: true })
    const after = await insertTask(mate.id)
    const job = await ops.bulk(admin, 'tasks.assign', [before, after], { ownerId: other.id })
    await json(await admin.api('POST', `/v1/tasks/${after}/complete`, { project }))
    const report = await ops.undo(admin, job.id)
    expect(report.items.filter((i) => i.outcome === 'skipped')).toMatchObject([
      { entityId: after, field: 'ownerId', reason: 'REFUSED', detail: 'TASK_DONE' },
    ])
    expect((await rowOf(before)).owner).toBe(mate.id)
    expect((await rowOf(after)).owner).toBe(other.id)
  })

  it('«виконано» началось раньше порции передачи, а записано после неё — отмена задачу не трогает', async () => {
    const id = await insertTask(mate.id)
    const job = await withProject(h.appDb, project, async (trx) => {
      // now() этой транзакции, то есть done_at, — раньше строки истории о передаче.
      const moved = await ops.bulk(admin, 'tasks.assign', [id], { ownerId: other.id })
      const done = await completeTask(
        {
          ...{ db: trx, projectId: project, actorId: admin.id, actorApiKeyId: null },
          permissions: fullPermissions(),
          viewer: { userId: admin.id, teamUserIds: [], pipelines: 'all' },
        },
        id,
        undefined,
      )
      expect(done.ok).toBe(true)
      return moved
    })
    expect((await ops.undo(admin, job.id)).items).toMatchObject([
      { entityId: id, field: 'ownerId', reason: 'REFUSED', detail: 'TASK_DONE' },
    ])
    expect((await rowOf(id)).owner).toBe(other.id)
  })

  it('после передачи выполнила синхронизация, без строки истории — отмена задачу не трогает', async () => {
    const id = await insertTask(mate.id)
    const job = await ops.bulk(admin, 'tasks.assign', [id], { ownerId: other.id })
    await h.owner.updateTable('task').set({ done_at: sql`now()` }).where('id', '=', id).execute()
    expect((await ops.undo(admin, job.id)).items).toMatchObject([{ detail: 'TASK_DONE' }])
    expect((await rowOf(id)).owner).toBe(other.id)
  })

  // ---- Выбор ----------------------------------------------------------------------------------

  it('выбор из 10 000 задач запускается одним запросом; больше — отказ', async () => {
    const ids = Array.from({ length: MAX_SELECTED_IDS }, () => randomUUID())
    const job = await json<BulkJobSummary>(await ops.launch(admin, 'tasks.complete', ids), 202)
    const { selection } = await h.owner
      .selectFrom('bulk_job')
      .select('selection')
      .where('id', '=', job.id)
      .executeTakeFirstOrThrow()
    expect(selection).toEqual({ ids })
    const over = await ops.launch(admin, 'tasks.complete', [...ids, randomUUID()])
    expect(await json<unknown>(over, 400)).toMatchObject({ code: 'INVALID_SELECTION' })
  })

  it('большое тело — только у запуска операций, и у него есть предел', async () => {
    const send = async (path: string, size: number) =>
      (await admin.call(ops.app, 'POST', path, { project, body: { padding: 'x'.repeat(size) } }))
        .status
    expect(await send('/v1/bulk-jobs', MAX_BODY_BYTES)).toBe(400)
    expect(await send('/v1/bulk-jobs', MAX_BULK_BODY_BYTES)).toBe(413)
    for (const path of ['/v1/bulk-jobs/x', `/v1/history/operations/${randomUUID()}/undo`]) {
      expect(await send(path, MAX_BODY_BYTES), path).toBe(413)
    }
  })

  it('id заглавными буквами — та же задача, один раз', async () => {
    const id = await insertTask()
    const job = await ops.bulk(admin, 'tasks.shift', [id.toUpperCase(), id], { days: 1 })
    expect(job).toMatchObject({ total: 1, failed: 0 })
    expect((await rowOf(id)).start).toBe('2026-12-11')
  })

  // ---- Отказ до запуска -----------------------------------------------------------------------

  describe('отказ до запуска: 400 INVALID_PARAMS с кодом причины', () => {
    it.each([
      ['tasks.complete', { result: 'completed' }, 'INVALID_TASK'],
      ['tasks.assign', {}, 'INVALID_TASK'],
      ['tasks.assign', { ownerId: null }, 'INVALID_TASK'],
      ['tasks.assign', { ownerId: 'stranger' }, 'OWNER_NOT_MEMBER'],
      ['tasks.date', {}, 'INVALID_TASK'],
      ['tasks.date', { startDate: '2026-02-31' }, 'INVALID_TASK'],
      ['tasks.date', { startDate: '2026-12-24', startTime: '10:00' }, 'INVALID_TASK'],
      ['tasks.shift', { days: 0 }, 'INVALID_TASK'],
      ['tasks.shift', { days: 1.5 }, 'INVALID_TASK'],
      ['tasks.shift', { days: MAX_TASK_SHIFT_DAYS + 1 }, 'INVALID_TASK'],
    ])('%s %j → %s', async (action, params, code) => {
      const res = await ops.launch(admin, action, [await insertTask()], params)
      expect(await json<unknown>(res, 400)).toMatchObject({
        code: 'INVALID_PARAMS',
        details: { code },
      })
    })

    it('отключённый участник ответственным не станет; выбор по фильтру не принимается', async () => {
      const gone = await h.signIn()
      await h.addMember(project, gone.id, 'manager')
      await h.owner
        .updateTable('project_member')
        .set({ disabled_at: new Date() })
        .where('user_id', '=', gone.id)
        .execute()
      const res = await ops.launch(admin, 'tasks.assign', [await insertTask()], {
        ownerId: gone.id,
      })
      expect(await json<unknown>(res, 400)).toMatchObject({ details: { code: 'OWNER_NOT_MEMBER' } })
      const byFilter = await ops.launch(admin, 'tasks.complete', [], undefined, {
        body: { action: 'tasks.complete', selection: { filter: {} } },
      })
      expect(byFilter.status).toBe(400)
    })
  })

  // ---- Кто отменяет ---------------------------------------------------------------------------

  it('автор без «массовых операций» отменяет свою операцию, чужую — нет; администратор — любую', async () => {
    const id = await insertTask(mate.id)
    const job = await ops.bulk(mate, 'tasks.shift', [id], { days: 1 })
    const operation = await ops.operationOf(job.id)
    const listed = async (who: SignedInUser) =>
      (
        await json<HistoryOperationsPage>(
          await who.call(ops.app, 'GET', '/v1/history/operations', { project }),
        )
      ).data.find((item) => item.bulkJobId === job.id)
    expect(await listed(mate)).toMatchObject({ undoable: true })
    expect(await listed(admin)).toMatchObject({ undoable: true })
    const denied = await other.call(ops.app, 'POST', `/v1/history/operations/${operation}/undo`, {
      project,
    })
    expect(await json<unknown>(denied, 403)).toMatchObject({ code: 'UNDO_FORBIDDEN' })

    const report = await ops.undo(mate, job.id)

    expect(report.counts.records).toEqual({ reverted: 1, skipped: 0 })
    expect((await rowOf(id)).start).toBe('2026-12-10')
  })

  it('задача ушла из охвата автора — отмена её не трогает: NO_PERMISSION', async () => {
    const id = await insertTask(mate.id)
    const job = await ops.bulk(mate, 'tasks.assign', [id], { ownerId: other.id })
    const report = await ops.undo(mate, job.id)
    expect(report.items).toMatchObject([{ reason: 'NO_PERMISSION', title: null }])
    expect((await rowOf(id)).owner).toBe(other.id)
    expect((await rowOf(id)).start).toBe('2026-12-10')
  })

  it('две операции подряд отменяются по очереди, начиная с последней', async () => {
    const id = await insertTask()
    const first = await ops.bulk(admin, 'tasks.shift', [id], { days: 1 })
    const second = await ops.bulk(admin, 'tasks.shift', [id], { days: 1 })
    await ops.undo(admin, second.id)
    expect((await rowOf(id)).start).toBe('2026-12-11')
    expect((await ops.undo(admin, first.id)).counts.records.reverted).toBe(1)
    expect((await rowOf(id)).start).toBe('2026-12-10')
  })

  // ---- Обрыв и повтор -------------------------------------------------------------------------

  describe('обрыв и повтор', () => {
    it.each([
      ['tasks.shift', () => ({ days: 7 }), 'startDate', 'task.updated'],
      ['tasks.complete', () => ({}), 'doneAt', 'task.completed'],
      ['tasks.assign', () => ({ ownerId: other.id }), 'ownerId', 'task.updated'],
    ] as const)(
      '%s: порция откатилась, процесс остановился — каждая задача изменена один раз',
      async (action, params, field, event) => {
        const ids = await Promise.all([1, 2, 3, 4, 5].map(() => insertTask()))
        const { id } = await json<BulkJobSummary>(
          await ops.launch(admin, action, ids, params()),
          202,
        )
        // Четвёртая задача один раз падает взаимной блокировкой — уже после записи.
        const original = ops.actions.get(action) as BulkAction
        let failed = false
        const broken = new Map([
          ...ops.actions,
          [
            action,
            {
              ...original,
              async apply(trx, taskId, ctx) {
                await original.apply(trx, taskId, ctx)
                if (taskId === ids[3] && !failed) {
                  failed = true
                  throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
                }
              },
            } satisfies BulkAction,
          ],
        ])
        const stop = { batchSize: 2, signal: AbortSignal.abort() }
        await expect(ops.run(id, stop, broken)).rejects.toThrow('остановлен')
        await expect(ops.run(id, { batchSize: 2 }, broken)).rejects.toThrow('deadlock')
        expect(await ops.details(admin, id)).toMatchObject({ status: 'running', processed: 2 })
        expect(await assigned(other.id)).toEqual([])
        await ops.run(id, { batchSize: 2 }, broken)
        // Повтор законченной операции ничего не делает.
        await ops.run(id, { batchSize: 2 }, broken)

        const done = { status: 'done', processed: 5, failed: 0 }
        expect(await ops.details(admin, id)).toMatchObject(done)
        for (const taskId of ids) {
          expect((await historyOf(taskId)).filter((f) => f === field)).toEqual([field])
          expect(await eventsOf(taskId)).toEqual([event])
          if (action === 'tasks.shift') expect((await rowOf(taskId)).start).toBe('2026-12-17')
        }
        expect(await assigned(other.id)).toEqual(action === 'tasks.assign' ? [[5, admin.id]] : [])
      },
    )

    it('повтор запроса запуска с тем же Idempotency-Key — та же операция: сдвиг один', async () => {
      const id = await insertTask()
      const start = async () =>
        json<BulkJobSummary>(
          await ops.launch(
            admin,
            'tasks.shift',
            [id],
            { days: 1 },
            {
              headers: { 'idempotency-key': 'bulk-shift-1' },
            },
          ),
          202,
        )
      const first = await start()
      expect((await start()).id).toBe(first.id)
      await ops.run(first.id)
      expect((await rowOf(id)).start).toBe('2026-12-11')
    })
  })
})
