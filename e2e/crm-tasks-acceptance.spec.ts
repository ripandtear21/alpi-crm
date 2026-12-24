import { randomBytes } from 'node:crypto'
import {
  type APIRequestContext,
  type APIResponse,
  type Browser,
  type BrowserContext,
  test as base,
  type Page,
} from '@playwright/test'
import {
  addDays,
  localDate,
  localTime,
  PROJECT_TIMEZONE,
} from '../apps/api/src/acceptance/task-clock.ts'
import { dealCard, expect, signIn, waitForBoard } from './support/app.ts'
import { type StackInfo, seedUser } from './support/env.ts'
import { startStack } from './support/stack-process.ts'

// Экраны сценария приёмки эпика crm-tasks (.scratch/crm-tasks/spec.md, «Приёмка владельцем»;
// тикет crm-tasks/13) на данных pnpm seed: вкладка «Задача» и «Фокус» карточки сделки (шаг 2),
// метка следующей задачи на канбане, её окно и окно «Запланувати наступну задачу» (шаг 3), экран
// «Задачі» с быстрыми фильтрами и массовым «Виконано» (шаг 6), перетаскивание задачи в календаре
// (шаг 7) и колокольчик (шаг 8).
// Сценарий целиком, все 10 шагов с ключом API, вебхуком и охватом, — в
// apps/api/src/acceptance/crm-tasks.acceptance.test.ts.
// Своя база: стенд поднимается здесь; в нём работают расписания pg-boss, поэтому напоминание
// шага 8 пишет настоящая задача task-reminders (раз в минуту) — задача начинается через 10 минут.
// Менеджер сценария — менеджер команды 1 seed с ролью «Менеджер», у чьих сделок воронки ALPI
// есть все четыре метки (метки seed случайны). Часовой пояс браузера — пояс проекта: «сегодня»
// клиента и сервера совпадают. Все данные, кроме пользователей, воронки и сделок seed, —
// выдуманные.

const ADMIN = 'seed.admin@example.com'
/** Менеджеры команды 1 seed с ролью «Менеджер» (seed.manager01 — тимлид команды). */
const TEAM_MANAGERS = ['02', '03', '04', '05'].map((n) => `seed.manager${n}@example.com`)
const TAG = `Задачі-e2e-${randomBytes(3).toString('hex')}`
const MINUTE = 60_000

type State = 'none' | 'future' | 'today' | 'overdue'

interface Deal {
  id: string
  title: string
  ownerId: string | null
  nextTask: { state: State; taskId?: string; startTime?: string | null } | null
}

interface Task {
  id: string
  subject: string
  typeId: string
  ownerId: string
  dealId: string | null
  startDate: string
  startTime: string | null
  endDate: string
  endTime: string | null
  doneAt: string | null
}

const test = base.extend<object, { crmTasksStack: StackInfo }>({
  crmTasksStack: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright требует деструктуризацию первого аргумента фикстуры
    async ({}, use) => {
      const stack = await startStack('test-results/stack-crm-tasks.log')
      try {
        await use(stack.info)
      } finally {
        await stack.stop()
      }
    },
    { scope: 'worker', timeout: 240_000 },
  ],
  baseURL: async ({ crmTasksStack }, use) => {
    await use(crmTasksStack.baseURL)
  },
})

async function json<T>(response: APIResponse, status = 200): Promise<T> {
  expect(response.status(), await response.text()).toBe(status)
  return (await response.json()) as T
}

/** Вкладка как у проекта crm-tasks в playwright.config.ts: широкий экран, пояс проекта. */
function newContext(browser: Browser, baseURL: string) {
  return browser.newContext({
    baseURL,
    locale: 'uk-UA',
    timezoneId: PROJECT_TIMEZONE,
    viewport: { width: 1440, height: 900 },
  })
}

test.describe
  .serial('Приёмка владельца: задачи от карточки до колокольчика', () => {
    let adminContext: BrowserContext
    let managerContext: BrowserContext
    let admin: Page
    let manager: Page
    let projectId = ''
    let pipelineId = ''
    let managerId = ''
    let today = ''
    let types: { id: string; name: string }[] = []
    /** Сделки менеджера seed с метками и единственная задача просроченной не позже сегодня. */
    let labelled: Record<State, Deal>
    let overdueTask: Task
    /** Шаг 2: задача, созданная во вкладке «Задача». */
    let focusSubject = ''

    const headers = () => ({ 'X-Project-Id': projectId })
    const typeId = (name: string) => {
      const found = types.find((t) => t.name === name)
      if (!found) throw new Error(`нет типа задачи «${name}»`)
      return found.id
    }

    async function list<T>(
      request: APIRequestContext,
      path: string,
      query: Record<string, string>,
    ) {
      const items: T[] = []
      let cursor: string | null = null
      do {
        const params = new URLSearchParams({ limit: '200', ...query })
        if (cursor !== null) params.set('cursor', cursor)
        const page: { data: T[]; next_cursor: string | null } = await json(
          await request.get(`/api${path}?${params}`, { headers: headers() }),
        )
        items.push(...page.data)
        cursor = page.next_cursor
      } while (cursor !== null)
      return items
    }

    const nextTaskIs = (state: State) =>
      JSON.stringify({ and: [{ field: 'nextTask', op: 'eq', value: state }] })

    /** Новая задача менеджера запросом API (как форма). */
    async function createTask(body: Record<string, unknown>): Promise<Task> {
      return json<Task>(
        await manager.request.post('/api/v1/tasks', {
          headers: headers(),
          data: { ownerId: managerId, ...body },
        }),
        201,
      )
    }

    test.beforeAll(async ({ browser, crmTasksStack }) => {
      const baseURL = crmTasksStack.baseURL
      adminContext = await newContext(browser, baseURL)
      admin = await adminContext.newPage()
      await signIn(admin, seedUser(ADMIN, crmTasksStack))
      const projects = await json<{ id: string; code: string }[]>(
        await admin.request.get('/api/projects'),
      )
      projectId = projects.find((p) => p.code === 'alpi')?.id ?? ''
      expect(projectId).not.toBe('')
      const pipelines = await json<{ id: string; code: string }[]>(
        await admin.request.get('/api/v1/pipelines', { headers: headers() }),
      )
      pipelineId = pipelines.find((p) => p.code === 'alpi')?.id ?? ''
      expect(pipelineId).not.toBe('')
      types = await json(await admin.request.get('/api/v1/task-types', { headers: headers() }))
      today = localDate(new Date())

      // Участники проекта: id менеджеров команды 1 по email.
      const members = await json<{ userId: string; email: string }[]>(
        await admin.request.get('/api/members', { headers: headers() }),
      )
      let chosen: string | undefined
      for (const email of TEAM_MANAGERS) {
        const ownerId = members.find((m) => m.email === email)?.userId ?? ''
        const of = (state: State) =>
          list<Deal>(admin.request, '/v1/deals', {
            pipeline: pipelineId,
            owner: ownerId,
            filter: nextTaskIs(state),
          })
        const [none, future, todays, overdue] = await Promise.all(
          (['none', 'future', 'today', 'overdue'] as const).map(of),
        )
        // «Сегодня» — задача на день или со временем не раньше чем через 20 минут: метка не
        // станет «просрочено», пока сценарий дойдёт до шага 3.
        const soon = new Date(Date.now() + 20 * MINUTE)
        const todayDeal = todays?.find(
          (d) =>
            d.nextTask?.startTime === null ||
            (localDate(soon) === today && (d.nextTask?.startTime ?? '') >= localTime(soon)),
        )
        if (!none?.[0] || !future?.[0] || !todayDeal) continue
        for (const deal of overdue ?? []) {
          const due = (
            await list<Task>(admin.request, '/v1/tasks', { deal: deal.id, done: 'false' })
          ).filter((t) => t.startDate <= today)
          const [only] = due
          if (due.length === 1 && only?.ownerId === ownerId) {
            labelled = { none: none[0], future: future[0], today: todayDeal, overdue: deal }
            overdueTask = only
            chosen = email
            managerId = ownerId
            break
          }
        }
        if (chosen) break
      }
      if (!chosen) throw new Error('ни у одного менеджера команды 1 нет сделок со всеми метками')

      managerContext = await newContext(browser, baseURL)
      manager = await managerContext.newPage()
      await signIn(manager, seedUser(chosen, crmTasksStack))
    })

    test.afterAll(async () => {
      await managerContext?.close()
      await adminContext?.close()
    })

    test('2. Вкладка «Задача» карточки сделки: «Звонок 📞», завтра 10:00–10:30, висока — задача в «Фокусе»', async () => {
      const deal = await json<{ id: string }>(
        await manager.request.post('/api/v1/deals', {
          headers: headers(),
          data: {
            title: `${TAG}: угода з дзвінком`,
            pipelineId,
            contact: { firstName: 'Клієнт', lastName: `Задачний ${TAG}` },
          },
        }),
        201,
      )
      await manager.goto(`/p/alpi/deals/${deal.id}`)
      const focus = manager.getByRole('region', { name: 'Фокус' })
      await expect(focus.getByText('Немає запланованих задач')).toBeVisible()

      await manager.getByRole('tab', { name: 'Задача' }).click()
      const form = manager.getByRole('form', { name: 'Нова задача' })
      focusSubject = `${TAG}: дзвінок клієнту`
      await form.getByRole('button', { name: 'Звонок 📞' }).click()
      await form.getByLabel('Тема').fill(focusSubject)
      const tomorrow = addDays(today, 1)
      await form.getByLabel('Дата початку').fill(tomorrow)
      await form.getByLabel('Час початку').fill('10:00')
      await form.getByLabel('Час закінчення').fill('10:30')
      await form.getByLabel('Важливість').selectOption('high')
      // Справа — календарь дня ответственного на выбранный день.
      await expect(
        manager.getByRole('region', { name: 'Календар дня' }).locator(`[data-date="${tomorrow}"]`),
      ).toBeVisible()
      await form.getByRole('button', { name: 'Зберегти' }).click()

      const item = focus.locator('li.focus__item', { hasText: focusSubject })
      await expect(item).toBeVisible()
      await expect(item.locator('[data-due]')).toHaveAttribute('data-due', 'future')
      await expect(item).toContainText('10:00')
    })

    test('3. Канбан: метки четырёх сделок; клик по красной — ближайшая задача; «Виконано» → «Запланувати наступну задачу» на післязавтра → метка сіра', async () => {
      await manager.goto(`/p/alpi/deals?pipeline=${pipelineId}`)
      await waitForBoard(manager)
      const label = (state: State) =>
        dealCard(manager, labelled[state].id).locator('[data-slot="next-task"] button')
      for (const state of ['none', 'future', 'today', 'overdue'] as const) {
        await expect(label(state)).toHaveAttribute('data-state', state)
      }

      await label('overdue').click()
      const popup = manager.getByRole('dialog', { name: 'Наступна задача' })
      await expect(popup).toContainText(overdueTask.subject)
      // Отметка закрывает окно метки и открывает «Запланувати наступну задачу».
      await popup.getByRole('checkbox', { name: 'Виконано' }).click()

      const prompt = manager.getByRole('dialog', { name: 'Запланувати наступну задачу' })
      await expect(prompt).toBeVisible()
      const dayAfter = addDays(today, 2)
      await prompt.getByLabel('Дата початку').fill(dayAfter)
      await prompt.getByRole('button', { name: 'Зберегти' }).click()
      await expect(prompt).toBeHidden()
      await expect(label('overdue')).toHaveAttribute('data-state', 'future')

      const open = await list<Task>(manager.request, '/v1/tasks', {
        deal: labelled.overdue.id,
        done: 'false',
      })
      expect(open.map((t) => t.id)).not.toContain(overdueTask.id)
      expect(open.some((t) => t.startDate === dayAfter)).toBe(true)
    })

    test('6. Экран «Задачі»: быстрые фильтры и массовое «Виконано» трёх задач', async () => {
      const subjects = [1, 2, 3].map((i) => `${TAG}: справа ${i}`)
      for (const subject of subjects) {
        await createTask({ typeId: typeId('Передзвонити'), subject, startDate: today })
      }
      await manager.goto('/p/alpi/tasks')
      const quick = manager.getByRole('group', { name: 'Швидкі фільтри' })
      for (const name of ['Прострочено', 'Сьогодні', 'Наступний тиждень', 'Список справ']) {
        const button = quick.getByRole('button', { name, exact: true })
        await button.click()
        await expect(button).toHaveAttribute('aria-pressed', 'true')
      }
      for (const subject of subjects) {
        await manager.getByRole('checkbox', { name: `Вибрати «${subject}»` }).check()
      }
      const selection = manager.getByRole('region', { name: 'Дії з вибраними' })
      await expect(selection).toContainText('Вибрано: 3')
      await selection.getByRole('button', { name: 'Масова дія' }).click()
      const bulk = manager.getByRole('dialog', { name: 'Масова дія' })
      await expect(bulk).toContainText('Записів: 3')
      await bulk.getByLabel('Дія').selectOption('tasks.complete')
      await bulk.getByRole('button', { name: 'Запустити' }).click()
      await expect(bulk.getByText('Готово: оброблено 3, з помилкою 0.')).toBeVisible({
        timeout: 60_000,
      })
      await bulk.getByRole('button', { name: 'Закрити', exact: true }).last().click()
      for (const subject of subjects) {
        await expect(manager.locator(`tr[data-subject="${subject}"]`)).toHaveCount(0)
      }
      const done = await list<Task>(manager.request, '/v1/tasks', { done: 'true' })
      expect(done.filter((t) => subjects.includes(t.subject))).toHaveLength(3)
    })

    test('7. Календарь: перетащить задачу шага 2 на 15:00 — время изменилось, длительность та же', async () => {
      await manager.goto('/p/alpi/tasks/calendar')
      await manager.getByRole('button', { name: 'День', exact: true }).click()
      await manager.getByRole('button', { name: 'Вперед' }).click()
      const tomorrow = addDays(today, 1)
      const hours = manager.locator('section.tasks-calendar__hours').first()
      const block = hours.locator('li.day-column__block', { hasText: focusSubject })
      await expect(block).toContainText('10:00–10:30')
      const slot = hours.locator('[data-time="15:00"]')
      await slot.scrollIntoViewIfNeeded()
      await block.dragTo(slot)
      await expect(block).toContainText('15:00–15:30')

      const [moved] = (
        await list<Task>(manager.request, '/v1/tasks', { from: tomorrow, to: tomorrow })
      ).filter((t) => t.subject === focusSubject)
      expect(moved).toMatchObject({ startTime: '15:00', endTime: '15:30', startDate: tomorrow })
    })

    test('8. Колокольчик: напоминание о задаче через 10 минут, «Вам передали задачі: 2», «Нагадувати за» 5 хв', async () => {
      test.setTimeout(240_000)
      // Задача через 10 минут: task-reminders (раз в минуту) напомнит за 15 минут на ближайшем запуске.
      const soon = new Date(Math.ceil((Date.now() + 10 * MINUTE) / MINUTE) * MINUTE)
      const reminded = await createTask({
        typeId: typeId('Звонок 📞'),
        subject: `${TAG}: дзвінок за 10 хвилин`,
        startDate: localDate(soon),
        startTime: localTime(soon),
      })
      // Администратор передаёт менеджеру две задачи другого менеджера одним действием.
      const others = (await list<Task>(admin.request, '/v1/tasks', { done: 'false' })).filter(
        (t) => t.ownerId !== managerId,
      )
      const ids = others.slice(0, 2).map((t) => t.id)
      expect(ids).toHaveLength(2)
      await json(
        await admin.request.post('/api/v1/bulk-jobs', {
          headers: headers(),
          data: { action: 'tasks.assign', selection: { ids }, params: { ownerId: managerId } },
        }),
        202,
      )

      const bell = manager.getByRole('button', { name: 'Сповіщення' })
      const panel = manager.getByRole('dialog', { name: 'Сповіщення' })
      await expect(async () => {
        await manager.reload()
        await bell.click()
        await expect(
          panel.locator('li.notifications__item', { hasText: reminded.subject }),
        ).toContainText('Нагадування про задачу', { timeout: 2_000 })
      }).toPass({ timeout: 150_000, intervals: [5_000] })
      await expect(panel.getByText('Вам передали задачі: 2')).toBeVisible()

      await panel.getByLabel('Нагадувати за').selectOption('5')
      await expect
        .poll(
          async () =>
            (
              await json<{ reminderMinutes: number }>(
                await manager.request.get('/api/v1/notifications/settings', { headers: headers() }),
              )
            ).reminderMinutes,
        )
        .toBe(5)
    })
  })
