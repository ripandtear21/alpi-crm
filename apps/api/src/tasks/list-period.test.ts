import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { TaskView } from './tasks.ts'

// Быстрые фильтры экрана «Задачі» (тикет crm-tasks/09) на настоящем PostgreSQL: «Сьогодні»,
// «Завтра», «Цей тиждень», «Наступний тиждень» (`period`) и «Прострочено» (`overdue`) считаются в
// часовом поясе проекта (Europe/Kyiv), неделя — с понедельника. «Сейчас» — по часам процесса:
// тест подменяет только Date. Задача на несколько дней попадает в каждый день периода. Ещё —
// отбор по нескольким ответственным и типам через запятую. Темы — выдуманные.

/** 2026-12-03 22:30 UTC — в Киеве уже пятница 2026-12-04, 00:30. */
const NOW = '2026-12-03T22:30:00.000Z'

describe('GET /v1/tasks: быстрые фильтры на фиксированной дате', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let mate: SignedInUser
  let projectA: string
  let call: string
  let meeting: string

  async function insertTask(
    subject: string,
    fields: {
      start: string
      end?: string
      startTime?: string
      owner?: string
      type?: string
    },
  ) {
    await h.owner
      .insertInto('task')
      .values({
        project_id: projectA,
        type_id: fields.type ?? call,
        subject,
        start_date: fields.start,
        end_date: fields.end ?? fields.start,
        start_time: fields.startTime ?? null,
        owner_id: fields.owner ?? admin.id,
        created_by: admin.id,
      })
      .execute()
  }

  /** Темы задач списка по запросу `query` «в момент» NOW (подменяются только часы Date). */
  async function subjects(query: string, user: SignedInUser = admin): Promise<string[]> {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(NOW))
    try {
      const res = await user.api('GET', `/v1/tasks?limit=200&${query}`, { project: projectA })
      const text = await res.text()
      expect(res.status, text).toBe(200)
      return (JSON.parse(text) as { data: TaskView[] }).data.map((t) => t.subject).sort()
    } finally {
      vi.useRealTimers()
    }
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_periods')
    admin = await h.signIn('owner')
    mate = await h.signIn()
    projectA = (await h.createProject(admin, 'Періоди')).id
    await h.addMember(projectA, mate.id, 'manager')
    const timezone = await h.owner
      .selectFrom('project')
      .select('timezone')
      .where('id', '=', projectA)
      .executeTakeFirstOrThrow()
    expect(timezone.timezone).toBe('Europe/Kyiv')
    const type = async (name: string) =>
      (
        await h.owner
          .insertInto('task_type')
          .values({ project_id: projectA, name, icon: 'call', sort: 100 })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
    call = await type('Дзвінок (періоди)')
    meeting = await type('Зустріч (періоди)')

    await insertTask('минулий тиждень', { start: '2026-11-29' })
    await insertTask('вчора', { start: '2026-12-03' })
    await insertTask('сьогодні', { start: '2026-12-04' })
    await insertTask('сьогодні 00:10', { start: '2026-12-04', startTime: '00:10' })
    await insertTask('сьогодні 10:00', { start: '2026-12-04', startTime: '10:00' })
    await insertTask('завтра', { start: '2026-12-05' })
    await insertTask('неділя', { start: '2026-12-06' })
    await insertTask('понеділок', { start: '2026-12-07' })
    await insertTask('неділя наступного', { start: '2026-12-13' })
    await insertTask('через тиждень', { start: '2026-12-14' })
    await insertTask('кілька днів', { start: '2026-12-03', end: '2026-12-08' })
    await insertTask('зустріч колеги', { start: '2026-12-04', owner: mate.id, type: meeting })
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('«Сьогодні» — день проекта, а не UTC; задача на несколько дней — тоже', async () => {
    expect(await subjects(`period=today&owner=${admin.id}`)).toEqual(
      ['кілька днів', 'сьогодні', 'сьогодні 00:10', 'сьогодні 10:00'].sort(),
    )
  })

  it('«Завтра»', async () => {
    expect(await subjects(`period=tomorrow&owner=${admin.id}`)).toEqual(
      ['завтра', 'кілька днів'].sort(),
    )
  })

  it('«Цей тиждень» — с понедельника 2026-11-30 по воскресенье 2026-12-06', async () => {
    expect(await subjects(`period=this_week&owner=${admin.id}`)).toEqual(
      [
        'вчора',
        'сьогодні',
        'сьогодні 00:10',
        'сьогодні 10:00',
        'завтра',
        'неділя',
        'кілька днів',
      ].sort(),
    )
  })

  it('«Наступний тиждень» — 2026-12-07…2026-12-13', async () => {
    expect(await subjects(`period=next_week&owner=${admin.id}`)).toEqual(
      ['понеділок', 'неділя наступного', 'кілька днів'].sort(),
    )
  })

  it('«Прострочено» — конец прошёл по времени проекта: вчерашние и сегодняшняя в 00:10', async () => {
    expect(await subjects(`overdue=true&owner=${admin.id}`)).toEqual(
      ['минулий тиждень', 'вчора', 'сьогодні 00:10'].sort(),
    )
  })

  it('«Період» (from–to) — пересечение: задача на несколько дней попадает в каждый день', async () => {
    expect(await subjects(`from=2026-12-08&to=2026-12-08&owner=${admin.id}`)).toEqual([
      'кілька днів',
    ])
  })

  it('несколько ответственных и типов — через запятую', async () => {
    expect(await subjects(`period=today&owner=${admin.id},${mate.id}&type=${meeting}`)).toEqual([
      'зустріч колеги',
    ])
    expect(
      await subjects(`period=today&owner=${mate.id},${admin.id}&type=${call},${meeting}`),
    ).toEqual(
      ['кілька днів', 'сьогодні', 'сьогодні 00:10', 'сьогодні 10:00', 'зустріч колеги'].sort(),
    )
  })

  it('неизвестный период и тип не UUID — 400 по полю', async () => {
    const period = await admin.api('GET', '/v1/tasks?period=yesterday', { project: projectA })
    expect(period.status).toBe(400)
    expect(await problemOf(period)).toEqual(pathError('INVALID_TASK', 'period'))
    const type = await admin.api('GET', `/v1/tasks?type=${call},nope`, { project: projectA })
    expect(type.status).toBe(400)
    expect(await problemOf(type)).toEqual(pathError('INVALID_TASK', 'type'))
  })
})
