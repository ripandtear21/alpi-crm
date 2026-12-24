import { STARTER_VALUES } from '@alpi/shared'
import { describe, expect, it } from 'vitest'
import { STARTER_TASK_TYPES } from '../task-types/starter.ts'
import { buildSeedPlan } from './plan.ts'
import { localParts, type PlannedTask, SEED_TIMEZONE } from './tasks-plan.ts'

// План задач pnpm seed (тикет crm-tasks/12): при фиксированных зерне и «сейчас» у открытых
// сделок есть все четыре состояния метки «следующая задача», выполненные задачи — с
// результатом в прошлом; у seed.manager02 — задача через 20 минут и неделя календаря.

type Label = 'none' | 'undated' | 'future' | 'today' | 'overdue'

/** Задача с датой: у неё есть и начало, и конец. */
type Dated = PlannedTask & { startDate: string; endDate: string }
const isDated = (t: PlannedTask): t is Dated => t.startDate !== null && t.endDate !== null

/**
 * Метка сделки по определению спецификации (.scratch/crm-tasks/spec.md, «Термины»): ближайшая по
 * началу невыполненная задача; просрочена — по правилу apps/api/src/tasks/list.ts (конец прошёл;
 * задача без времени — со следующего дня после даты конца), сегодня — начало сегодня.
 */
function label(tasks: PlannedTask[], now: Date): Label {
  const open = tasks.filter((t) => t.done === null)
  if (open.length === 0) return 'none'
  const dated = open.filter(isDated)
  if (dated.length === 0) return 'undated'
  const start = (t: Dated) => `${t.startDate} ${t.startTime ?? '00:00'}`
  const next = [...dated].sort((a, b) => start(a).localeCompare(start(b)))[0] as Dated
  const local = localParts(SEED_TIMEZONE, now)
  const nowText = `${local.date} ${String(Math.floor(local.minutes / 60)).padStart(2, '0')}:${String(local.minutes % 60).padStart(2, '0')}`
  const endTime = next.endTime ?? next.startTime
  const overdue =
    endTime === null ? next.endDate < local.date : `${next.endDate} ${endTime}` < nowText
  if (overdue) return 'overdue'
  return next.startDate === local.date ? 'today' : 'future'
}

describe('план задач seed', () => {
  // Среда, 14:10 по Киеву.
  const now = new Date('2026-12-02T12:10:00Z')
  const plan = buildSeedPlan({ scale: 0.1, now })
  const alpi = plan.projects.find((p) => p.code === 'alpi')
  if (!alpi) throw new Error('нет плана ALPI')
  const tasks = alpi.tasks.tasks

  it('у открытых сделок все пять меток; без невыполненных задач — около 30 %', () => {
    const byDeal = new Map<string, PlannedTask[]>()
    for (const t of tasks)
      if (t.dealKey) byDeal.set(t.dealKey, [...(byDeal.get(t.dealKey) ?? []), t])
    const open = alpi.deals.filter((d) => d.status === 'open' && !d.archived)
    const labels = open.map((d) => label(byDeal.get(d.key) ?? [], now))
    const count = (l: Label) => labels.filter((x) => x === l).length
    for (const l of ['none', 'undated', 'future', 'today', 'overdue'] as const)
      expect(count(l)).toBeGreaterThan(0)
    const none = count('none') / open.length
    expect(none).toBeGreaterThan(0.2)
    expect(none).toBeLessThan(0.4)
    // На сегодня — и со временем, и на день.
    const today = tasks.filter((t) => t.done === null && t.startDate === '2026-12-02')
    expect(today.some((t) => t.startTime === null)).toBe(true)
    expect(today.some((t) => t.startTime !== null)).toBe(true)
    // Будущие на несколько дней.
    expect(
      tasks
        .filter(isDated)
        .some((t) => t.done === null && t.endDate > t.startDate && t.startDate > '2026-12-02'),
    ).toBe(true)
  })

  it('две задачи без даты: у сделки без других задач и у seed.manager02 без сделки', () => {
    const undated = plan.projects.flatMap((p) => p.tasks.tasks).filter((t) => t.startDate === null)
    expect(undated.map((t) => t.key)).toEqual(['task-undated-1', 'task-undated-2'])
    for (const t of undated) {
      expect(t).toMatchObject({ startTime: null, endDate: null, endTime: null, done: null })
    }
    const [onDeal, own] = undated
    expect(tasks.filter((t) => t.dealKey === onDeal?.dealKey && t.done === null)).toEqual([onDeal])
    expect(onDeal?.ownerKey).toBe(alpi.deals.find((d) => d.key === onDeal?.dealKey)?.ownerKey)
    expect(own).toMatchObject({ ownerKey: 'manager-02', dealKey: null })
  })

  it('выполненные задачи — в прошлом и с результатом', () => {
    const done = tasks.filter((t) => t.done !== null)
    expect(done.length).toBeGreaterThan(20)
    for (const t of done) {
      expect(STARTER_VALUES.taskResults.map(({ code }) => code)).toContain(t.done?.result)
      expect(t.done?.at.getTime()).toBeLessThan(now.getTime())
      expect(t.startDate !== null && t.startDate <= '2026-12-02').toBe(true)
    }
  })

  it('типы — стартовые, в том числе звонки; задачи без сделки — у контактов и организаций', () => {
    const names = new Set(STARTER_TASK_TYPES.map((t) => t.name))
    for (const t of tasks) expect(names.has(t.typeName)).toBe(true)
    expect(tasks.some((t) => t.typeName === 'Исходящий звонок')).toBe(true)
    expect(tasks.some((t) => t.typeName === 'Звонок 📞')).toBe(true)
    const withoutDeal = tasks.filter((t) => t.dealKey === null)
    expect(withoutDeal.some((t) => t.contactKeys.length > 0)).toBe(true)
    // Организации есть только во «Франч»: там и задачи организаций без сделки.
    const franchTasks = plan.projects.find((p) => p.code === 'franch')?.tasks.tasks ?? []
    expect(
      franchTasks.some(
        (t) => t.dealKey === null && t.contactKeys.length === 0 && t.organizationKey !== null,
      ),
    ).toBe(true)
    // Ответственные — участники проекта из обеих команд.
    const members = new Set(alpi.members.map((m) => m.userKey))
    for (const t of tasks) expect(members.has(t.ownerKey)).toBe(true)
    for (const team of alpi.teams) {
      expect(tasks.some((t) => team.memberKeys.includes(t.ownerKey))).toBe(true)
    }
  })

  it('у seed.manager02 — задача через 20 минут и задачи каждого дня этой недели', () => {
    const soon = tasks.find((t) => t.key === 'task-focus-soon')
    expect(soon).toMatchObject({
      ownerKey: 'manager-02',
      startDate: '2026-12-02',
      startTime: '14:30',
      endTime: '15:00',
      done: null,
    })
    const week = tasks.filter((t) => t.key.startsWith('task-focus-week-'))
    const days = new Set(week.map((t) => t.startDate))
    // Неделя с понедельника 30.11 по воскресенье 6.12.
    for (let d = 0; d < 7; d++) {
      const date = new Date(Date.UTC(2026, 10, 30 + d)).toISOString().slice(0, 10)
      expect(days.has(date)).toBe(true)
    }
    for (const t of week) {
      expect(t.ownerKey).toBe('manager-02')
      expect(t.done !== null).toBe(t.startDate !== null && t.startDate < '2026-12-02')
    }
    expect(plan.users.find((u) => u.key === 'manager-02')?.email).toBe('seed.manager02@example.com')
  })

  it('план детерминирован: те же зерно и «сейчас» — те же задачи; другое зерно — другие', () => {
    const again = buildSeedPlan({ scale: 0.1, now }).projects.map((p) => p.tasks)
    expect(again).toEqual(plan.projects.map((p) => p.tasks))
    expect(buildSeedPlan({ scale: 0.1, now, seed: 1 }).projects[0]?.tasks).not.toEqual(alpi.tasks)
    // Ключи уникальны в проекте: по ним повторный запуск находит созданное.
    for (const p of plan.projects) {
      const keys = p.tasks.tasks.map((t) => t.key)
      expect(new Set(keys).size).toBe(keys.length)
    }
  })

  it('состав задач не зависит от часа: по всем суткам Киева меняются только даты и время', () => {
    // Всё, кроме даты, времени и момента выполнения: их план считает от «сейчас».
    const stable = (at: Date) =>
      buildSeedPlan({ scale: 0.05, now: at }).projects.map((p) => ({
        code: p.code,
        tasks: p.tasks.tasks.map((t) => ({
          key: t.key,
          typeName: t.typeName,
          subject: t.subject,
          priority: t.priority,
          busy: t.busy,
          note: t.note,
          ownerKey: t.ownerKey,
          dealKey: t.dealKey,
          organizationKey: t.organizationKey,
          contactKeys: t.contactKeys,
          result: t.done?.result ?? null,
        })),
      }))
    const expected = stable(now)
    expect(expected.map((p) => p.code)).toEqual(['alpi', 'franch'])
    for (const p of expected) expect(p.tasks.length).toBeGreaterThan(20)
    // Среда 2 декабря по Киеву: с 00:00 до 23:59:58. Слоты на сегодня — с шагом полчаса и
    // сдвигаются на первой минуте после :00 и :30, поэтому каждая граница — с обеих сторон.
    const midnight = Date.parse('2026-12-01T22:00:00Z')
    for (let half = 0; half < 48; half++) {
      for (const seconds of [0, 58, 62, 30 * 60 - 2]) {
        const at = new Date(midnight + (half * 30 * 60 + seconds) * 1000)
        expect(stable(at), at.toISOString()).toEqual(expected)
      }
    }
  })

  it('поздний вечер: задача на сегодня не уходит за полночь, через 20 минут — на завтра', () => {
    // 23:50 по Киеву.
    const late = new Date('2026-12-02T21:50:00Z')
    const t = buildSeedPlan({ scale: 0.05, now: late }).projects[0]?.tasks.tasks ?? []
    // Задачи сделок, которые днём стоят сегодня со временем, — на день: до полуночи не успеть.
    const day = buildSeedPlan({ scale: 0.05, now }).projects[0]?.tasks.tasks ?? []
    const timedToday = day.filter(
      (x) => x.dealKey && !x.key.includes('focus') && x.startDate === '2026-12-02' && x.startTime,
    )
    expect(timedToday.length).toBeGreaterThan(0)
    for (const { key } of timedToday) {
      expect(t.find((x) => x.key === key)).toMatchObject({
        startDate: '2026-12-02',
        startTime: null,
        endDate: '2026-12-02',
        endTime: null,
      })
    }
    for (const task of t) {
      if (task.startTime !== null && task.endDate === task.startDate) {
        expect(task.endTime && task.endTime >= task.startTime).toBe(true)
      }
    }
    expect(t.find((x) => x.key === 'task-focus-soon')).toMatchObject({
      startDate: '2026-12-03',
      startTime: '00:10',
      endDate: '2026-12-03',
      endTime: '00:40',
    })
  })
})
