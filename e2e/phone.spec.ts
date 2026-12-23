import type { BrowserContext, Locator } from '@playwright/test'
import { test as base, dealIdOf, expect, newPhoneContext, signIn } from './support/app.ts'
import { seedUser } from './support/env.ts'

// Шаги 2–3 сценария приёмки на ширине 375 px: канбан — вкладками этапов, перетаскивания нет,
// этап меняется из меню карточки. Свой контакт и своя сделка — с основным сценарием не пересекаются.
// Второй тест — раскладка на 390 px (тикет crm-pipedrive-look/74): данных не меняет.

const DEAL_TITLE = 'Приймання з телефона: курс для Олени'

/**
 * Вход на телефоне — один на файл, тесты открываются уже в этой сессии. Better Auth отвечает 429
 * на четвёртую проверку кода 2FA с одного адреса, если между соседними меньше 10 с, а проект
 * desktop прямо перед этим файлом входит дважды с того же 127.0.0.1.
 */
const test = base.extend<
  object,
  { adminSession: Awaited<ReturnType<BrowserContext['storageState']>> }
>({
  adminSession: [
    async ({ browser }, use) => {
      const context = await newPhoneContext(browser)
      await signIn(await context.newPage(), seedUser('seed.admin@example.com'))
      const session = await context.storageState()
      await context.close()
      await use(session)
    },
    { scope: 'worker' },
  ],
  storageState: async ({ adminSession }, use) => {
    await use(adminSession)
  },
})

test('Телефон 375 px: сделка с новым контактом и смена этапа через меню карточки', async ({
  page,
}) => {
  await page.goto('/p/alpi/deals')
  await page.getByLabel('Воронка', { exact: true }).selectOption({ label: 'ALPI' })
  const stages = page.getByRole('tablist', { name: 'Етапи' })
  await expect(stages).toBeVisible()
  await expect(page.getByRole('region', { name: /^Канбан воронки/ })).toHaveCount(0)

  // Шаг 2: новая сделка с новым контактом.
  await page.getByRole('button', { name: '+ Угода' }).click()
  const dialog = page.getByRole('dialog', { name: 'Нова угода' })
  await dialog.getByRole('button', { name: 'Новий контакт' }).click()
  await dialog.getByLabel("Ім'я", { exact: true }).fill('Олена')
  await dialog.getByLabel('Прізвище', { exact: true }).fill('Мобільна')
  await dialog.getByLabel('Телефон', { exact: true }).fill('067 765 43 21')
  await dialog.getByLabel('Воронка', { exact: true }).selectOption({ label: 'ALPI' })
  await dialog.getByLabel('Етап', { exact: true }).selectOption({ label: 'Новий лід' })
  await dialog.getByLabel('Назва', { exact: true }).fill(DEAL_TITLE)
  await dialog.getByLabel('Сума', { exact: true }).fill('500')
  await dialog.getByRole('button', { name: 'Створити угоду' }).click()
  await expect(dialog).toBeHidden()

  const newLead = stages.getByRole('tab', { name: /^Новий лід/ })
  await expect(newLead).toHaveAttribute('aria-selected', 'true')
  const panel = page.getByRole('tabpanel')
  const card = panel.getByRole('article', { name: DEAL_TITLE, exact: true })
  await expect(card).toBeVisible()
  // Перетаскивания на телефоне нет.
  await expect(card).not.toHaveAttribute('draggable', 'true')
  const dealId = await dealIdOf(card.getByRole('link', { name: DEAL_TITLE, exact: true }))

  // Шаг 3: этап — из меню карточки.
  await card.getByRole('button', { name: `Дії з угодою «${DEAL_TITLE}»` }).click()
  await page.getByRole('menuitem', { name: 'На етап «Передано в роботу»' }).click()
  await expect(
    page.getByText(`Угоду «${DEAL_TITLE}» перенесено на етап «Передано в роботу».`),
  ).toBeVisible()
  await expect(panel.locator(`a[href$="/deals/${dealId}"]`)).toHaveCount(0)

  await page.reload()
  await stages.getByRole('tab', { name: /^Передано в роботу/ }).click()
  await expect(panel.locator(`a[href$="/deals/${dealId}"]`)).toBeVisible()
})

test('Телефон 390 px: шапка в строку, фильтры канбана в строку, календарь днём и неделя вбок', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })

  const box = async (locator: Locator) => {
    const found = await locator.boundingBox()
    if (!found) throw new Error('элемент не виден')
    return found
  }
  /** Страница не едет вбок. */
  const fits = () =>
    expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
      .toBeLessThanOrEqual(0)

  // «Контакти» — длинное название раздела: с ним колокольчик и аватар уходили на вторую строку.
  await page.goto('/p/alpi/contacts')
  const header = page.getByRole('banner')
  await expect(header.getByRole('link', { name: /^Дублів: / })).toBeVisible()
  const bell = header.getByRole('button', { name: 'Сповіщення' })
  const centers = await Promise.all(
    [
      header.getByRole('button', { name: 'Відкрити меню' }),
      header.getByText('Контакти', { exact: true }),
      bell,
      header.locator('.app-header__avatar button'),
    ].map(async (item) => {
      const { y, height } = await box(item)
      return y + height / 2
    }),
  )
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(2)
  await bell.tap()
  const notices = await box(page.getByRole('dialog', { name: 'Сповіщення' }))
  expect(notices.x).toBeGreaterThanOrEqual(0)
  expect(notices.x + notices.width).toBeLessThanOrEqual(390)
  await fits()

  await page.goto('/p/alpi/deals')
  await expect(page.getByRole('toolbar', { name: 'Закріплені фільтри' })).toBeVisible()
  // Три строки по 44 px и два промежутка по 8 px.
  expect((await box(page.locator('.kanban-toolbar'))).height).toBeLessThanOrEqual(150)
  await page.getByRole('button', { name: /^Ще: / }).tap()
  await expect(page.getByRole('button', { name: 'Додати умову' })).toBeVisible()
  await fits()

  await page.goto('/p/alpi/tasks/calendar')
  const views = page.getByRole('group', { name: 'Вигляд календаря' })
  await expect(views.getByRole('button', { name: 'День', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await views.getByRole('button', { name: 'Тиждень' }).tap()
  const days = page.locator('.tasks-calendar__day')
  await expect(days).toHaveCount(7)
  expect((await box(days.first())).width).toBeGreaterThanOrEqual(120)
  await days.last().scrollIntoViewIfNeeded()
  // Подписи часов прилипли слева: видны и у последнего дня недели.
  const week = await box(page.locator('.tasks-calendar__week'))
  expect((await box(page.locator('.day-column__hours'))).x).toBeCloseTo(week.x + 1, 0)
  await fits()
})
