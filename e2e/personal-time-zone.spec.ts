import { randomBytes } from 'node:crypto'
import type { APIResponse, Browser, BrowserContextOptions, Locator, Page } from '@playwright/test'
import { addDays, localDate } from '../apps/api/src/acceptance/task-clock.ts'
import { expect, newContext, signIn, test } from './support/app.ts'
import { seedUser, stackInfo } from './support/env.ts'

// Свой часовой пояс (тикет crm-build/35) в настоящем браузере: компьютер менеджера — в Нью-Йорке,
// проект и администратор — в Киеве. Предложение пояса, время задач в обе стороны, открытие экрана без
// мигания, смена пояса в другой вкладке, второе устройство, «сегодня» и «просрочено». Общий стенд
// e2e/global-setup.ts; менеджер, контакт и задачи — только этого сценария. Сделок он не создаёт:
// приёмка (acceptance.spec.ts, шаг 7) ждёт, что сегодняшних в «Новий лід» нет. Зимой Нью-Йорк —
// GMT-5, Киев — GMT+2, Токио — GMT+9.

const NEW_YORK = 'America/New_York'
const MANAGER = 'seed.manager05@example.com'
const TAG = `Пояс-e2e-${randomBytes(3).toString('hex')}`
const PREFERENCES = '**/api/me/preferences*'

interface Task {
  subject: string
  startDate: string
  startTime: string | null
}

async function json<T>(response: APIResponse, status = 200): Promise<T> {
  expect(response.status(), await response.text()).toBe(status)
  return (await response.json()) as T
}

/** Вкладка на компьютере в Нью-Йорке. */
const inNewYork = (browser: Browser, options: BrowserContextOptions = {}) =>
  browser.newContext({
    baseURL: stackInfo().baseURL,
    locale: 'uk-UA',
    timezoneId: NEW_YORK,
    viewport: { width: 1440, height: 900 },
    ...options,
  })

const offer = (page: Page) => page.getByRole('region', { name: 'Часовий пояс комп’ютера' })
const row = (page: Page, subject: string) => page.locator(`tr[data-subject="${subject}"]`)

async function openTasks(page: Page) {
  await page.goto('/p/alpi/tasks')
  await expect(page.getByRole('heading', { name: 'Задачі', level: 1 })).toBeVisible()
}

/** Новая задача со временем: клавиша A, поля формы; возвращает открытое окно. */
async function fillTask(page: Page, subject: string, date: string, time: string): Promise<Locator> {
  await page.locator('body').press('a')
  const dialog = page.getByRole('dialog', { name: 'Нова задача' })
  await dialog.getByLabel('Тема').fill(subject)
  await dialog.getByLabel('Дата початку').fill(date)
  await dialog.getByLabel('Час початку').fill(time)
  return dialog
}

test('Часовой пояс человека: предложение, время задач, другая вкладка, второе устройство и «сегодня»', async ({
  browser,
}) => {
  test.slow()
  const manager = seedUser(MANAGER)
  const context = await inNewYork(browser)
  const page = await context.newPage()
  await signIn(page, manager)
  const [project] = (
    await json<{ id: string; code: string }[]>(await page.request.get('/api/projects'))
  ).filter((p) => p.code === 'alpi')
  /** Время задачи в базе — часы проекта. */
  const stored = async (subject: string) => {
    const tasks = await json<{ data: Task[] }>(
      await page.request.get('/api/v1/tasks?limit=200&from=2031-01-01&to=2031-12-31', {
        headers: { 'X-Project-Id': project?.id ?? '' },
      }),
    )
    const found = tasks.data.find((task) => task.subject === subject)
    return found && `${found.startDate} ${found.startTime}`
  }

  // До ответа человека — часы проекта; компьютер в другом поясе — CRM предлагает его пояс.
  await expect(offer(page)).toContainText('America/New York')
  await expect(offer(page)).toContainText('Europe/Kyiv')
  await offer(page).getByRole('button', { name: 'Так, за комп’ютером' }).click()
  await expect(offer(page)).toBeHidden()

  // «Сьогодні» новой задачи и введённое время — его часами; в базе — часами проекта.
  await openTasks(page)
  await expect(offer(page)).toBeHidden()
  await page.locator('body').press('a')
  const blank = page.getByRole('dialog', { name: 'Нова задача' })
  await expect(blank.getByLabel('Дата початку')).toHaveValue(localDate(new Date(), NEW_YORK))
  await page.keyboard.press('Escape')
  await expect(blank).toBeHidden()
  const own = `${TAG}: своя`
  const form = await fillTask(page, own, '2031-01-15', '10:00')
  await expect(form.locator('.task-form__zone')).toHaveText('GMT-5')
  // Дату переписывают клавишами: пока она недописана, форма и введённое на месте. 5 мая — чтобы
  // порядок «день — месяц» в поле был не важен; лишняя цифра — год из пяти цифр.
  const date = form.getByLabel('Дата початку')
  await date.focus()
  for (const key of ['Backspace', ...'05052031']) {
    await page.keyboard.press(key)
    await expect(form.getByLabel('Тема')).toHaveValue(own)
  }
  await expect(date).toHaveValue('2031-05-05')
  await expect(form.locator('.task-form__zone')).toHaveText('GMT-4')
  await page.keyboard.press('7')
  await expect(form.getByLabel('Тема')).toHaveValue(own)
  await form.getByLabel('Час початку').focus()
  await page.keyboard.press('Backspace')
  await expect(form.getByLabel('Тема')).toHaveValue(own)
  await date.fill('2031-01-15')
  await form.getByLabel('Час початку').fill('10:00')
  await expect(form.locator('.task-form__zone')).toHaveText('GMT-5')
  await form.getByRole('button', { name: 'Зберегти' }).click()
  await expect(form).toBeHidden()
  await expect(row(page, own)).toContainText('15.01.2031 10:00 GMT-5')
  expect(await stored(own)).toBe('2031-01-15 17:00')

  // Администратор в Киеве: ни предложения, ни подписи; его 17:00 — те же 10:00 менеджера.
  const adminContext = await newContext(browser)
  const admin = await adminContext.newPage()
  await signIn(admin, seedUser('seed.admin@example.com'))
  await openTasks(admin)
  const given = `${TAG}: від адміністратора`
  const adminForm = await fillTask(admin, given, '2031-01-15', '17:00')
  await adminForm.getByLabel('Відповідальний').selectOption({ label: manager.name })
  await expect(admin.locator('.zone-mark')).toHaveCount(0)
  await expect(offer(admin)).toHaveCount(0)
  await adminForm.getByRole('button', { name: 'Зберегти' }).click()
  await expect(adminForm).toBeHidden()
  await adminContext.close()

  // Экран открывается сразу своими часами: настройки с сервера ещё в пути.
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(PREFERENCES, async (route) => {
    await held
    await route.continue()
  })
  await page.reload()
  await expect(row(page, given)).toContainText('15.01.2031 10:00 GMT-5')
  // Снять перехват раньше, чем запрос продолжен, — ошибка «Route is already handled».
  const answered = page.waitForResponse(PREFERENCES)
  release()
  await answered
  await page.unroute(PREFERENCES)

  // Пояс сменили в другой вкладке: список перечитался, открытая форма — с прежним поясом.
  const late = `${TAG}: форма відкрита раніше`
  const opened = await fillTask(page, late, '2031-02-03', '09:00')
  const other = await context.newPage()
  await other.goto('/p/alpi/profile')
  await expect(other.getByLabel('Часовий пояс')).toHaveValue(NEW_YORK)
  await other.getByLabel('Часовий пояс').selectOption('Asia/Tokyo')
  await expect(row(page, own)).toContainText('16.01.2031 00:00 GMT+9')
  await expect(opened.getByLabel('Тема')).toHaveValue(late)
  await expect(opened.getByLabel('Час початку')).toHaveValue('09:00')
  await expect(opened.locator('.task-form__zone')).toHaveText('GMT-5')
  await opened.getByRole('button', { name: 'Зберегти' }).click()
  await expect(opened).toBeHidden()
  await expect(row(page, late)).toContainText('03.02.2031 23:00 GMT+9')
  expect(await stored(late)).toBe('2031-02-03 16:00')

  // Второе устройство с тем же поясом компьютера: спрашивали уже раз, время — выбранным поясом.
  const { cookies } = await context.storageState()
  const second = await inNewYork(browser, { storageState: { cookies, origins: [] } })
  const device = await second.newPage()
  await openTasks(device)
  await expect(row(device, own)).toContainText('16.01.2031 00:00 GMT+9')
  await expect(offer(device)).toHaveCount(0)

  // «Сегодня» и «просрочено» экран («Фокус») и сервер (быстрые фильтры) считают одинаково: по дню
  // человека, хотя у проекта сейчас другое число, а компьютер — в Нью-Йорке.
  const now = new Date()
  const far = ['Pacific/Kiritimati', 'Pacific/Pago_Pago'].find(
    (zone) => localDate(now, zone) !== localDate(now),
  )
  await device.goto('/p/alpi/profile')
  await device.getByLabel('Часовий пояс').selectOption(far ?? '')
  await expect(device.getByLabel('Часовий пояс')).toBeEnabled()
  const headers = { 'X-Project-Id': project?.id ?? '' }
  const types = await json<{ id: string }[]>(
    await device.request.get('/api/v1/task-types', { headers }),
  )
  const session = await json<{ user: { id: string } }>(
    await device.request.get('/api/auth/get-session'),
  )
  const contact = await json<{ id: string }>(
    await device.request.post('/api/v1/contacts', {
      headers,
      data: { firstName: 'Клієнт', lastName: TAG },
    }),
    201,
  )
  const today = localDate(now, far)
  const days = { overdue: addDays(today, -1), today, future: addDays(today, 1) }
  for (const [due, startDate] of Object.entries(days)) {
    await json(
      await device.request.post('/api/v1/tasks', {
        headers,
        data: {
          subject: `${TAG}: ${due}`,
          typeId: types[0]?.id,
          ownerId: session.user.id,
          contactIds: [contact.id],
          startDate,
        },
      }),
      201,
    )
  }
  await device.goto(`/p/alpi/contacts/${contact.id}`)
  for (const due of Object.keys(days)) {
    const item = device.locator('li.focus__item', { hasText: `${TAG}: ${due}` })
    await expect(item.locator('[data-due]')).toHaveAttribute('data-due', due)
  }
  await openTasks(device)
  const quick = device.getByRole('group', { name: 'Швидкі фільтри' })
  for (const [name, due] of [
    ['Прострочено', 'overdue'],
    ['Сьогодні', 'today'],
  ] as const) {
    await quick.getByRole('button', { name, exact: true }).click()
    await expect(row(device, `${TAG}: ${due}`)).toHaveCount(1)
    for (const other of Object.keys(days).filter((day) => day !== due)) {
      await expect(row(device, `${TAG}: ${other}`)).toHaveCount(0)
    }
  }
  await second.close()
  await context.close()
})
