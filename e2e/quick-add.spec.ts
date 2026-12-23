import { randomBytes } from 'node:crypto'
import { expect, signIn, test } from './support/app.ts'
import { seedUser } from './support/env.ts'

// Быстрое добавление «+» в шапке (тикет crm-pipedrive-look/21): на экране «Задачі» клавиша P
// открывает окно нового контакта, N — окно заметки, где контакт находится поиском; заметка
// видна в «Історії» его карточки. Меню «+» снимается в светлой и тёмной теме (1440 px) — снимки
// приложены к отчёту Playwright. Свой контакт с уникальным именем — с другими сценариями не
// пересекается. Имена вымышленные.

const SUFFIX = randomBytes(3).toString('hex')
const FIRST_NAME = 'Швидкий'
const LAST_NAME = `Контакт-${SUFFIX}`
const FULL_NAME = `${FIRST_NAME} ${LAST_NAME}`
const NOTE = `Нотатка швидкого додавання ${SUFFIX}`

test('«+» в шапке: P — новый контакт, N — заметка к нему; меню в светлой и тёмной теме', async ({
  page,
}, testInfo) => {
  await signIn(page, seedUser('seed.admin@example.com'))
  await page.goto('/p/alpi/tasks')
  await expect(page.getByRole('heading', { name: 'Задачі', level: 1 })).toBeVisible()
  const plus = page.getByRole('banner').getByRole('button', { name: 'Швидке додавання' })
  await expect(plus).toBeVisible()

  // Меню: пункты с клавишами; снимки в двух темах.
  await plus.click()
  const menu = page.getByRole('menu', { name: 'Швидке додавання' })
  await expect(menu.getByRole('menuitem')).toHaveText([
    /Угода\s*D/,
    /Задача\s*A/,
    /Контакт\s*P/,
    /Організація\s*O/,
    /Нотатка\s*N/,
  ])
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await testInfo.attach(`quick-add-menu-${scheme}`, {
      body: await page.screenshot(),
      contentType: 'image/png',
    })
  }
  await page.emulateMedia({ colorScheme: 'light' })
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()

  // P — окно нового контакта сразу, без меню.
  await page.locator('body').press('p')
  const contactDialog = page.getByRole('dialog', { name: 'Новий контакт' })
  await expect(contactDialog).toBeVisible()
  await contactDialog.getByLabel("Ім'я", { exact: true }).fill(FIRST_NAME)
  await contactDialog.getByLabel('Прізвище', { exact: true }).fill(LAST_NAME)

  // Связь пропала при открытом окне (тикет crm-build/22): полоса с повтором внутри окна, щелчок
  // по ней доходит до кнопки, а не до затемнения, — окно и введённое на месте. Переход на тот же
  // экран (новый якорь) заставляет вкладку прочитать сессию.
  const sessionUrl = '**/api/auth/get-session'
  await page.route(sessionUrl, (route) => route.abort())
  await page.evaluate(() => {
    window.location.hash = 'session'
  })
  const retry = page.getByRole('button', { name: 'Спробувати ще раз' })
  await retry.click()
  await expect(contactDialog).toBeVisible()
  await page.unroute(sessionUrl)
  await expect(retry).toBeHidden()
  await expect(contactDialog.getByLabel('Прізвище', { exact: true })).toHaveValue(LAST_NAME)

  await contactDialog.getByRole('button', { name: 'Зберегти' }).click()
  await expect(contactDialog).toBeHidden()
  await expect(page.getByText(`Контакт «${FULL_NAME}» додано.`)).toBeVisible()

  // N — заметка к этому контакту.
  await page.locator('body').press('n')
  const noteDialog = page.getByRole('dialog', { name: 'Нова нотатка' })
  await expect(noteDialog).toBeVisible()
  await noteDialog.getByRole('combobox', { name: 'Пошук запису' }).fill(LAST_NAME)
  await noteDialog.getByRole('option', { name: new RegExp(FULL_NAME) }).click()
  await noteDialog.getByRole('textbox', { name: 'Текст нотатки' }).fill(NOTE)
  await noteDialog.getByRole('button', { name: 'Зберегти нотатку' }).click()
  await expect(noteDialog).toBeHidden()
  await expect(page.getByText(`Нотатку додано: «${FULL_NAME}».`)).toBeVisible()

  // Заметка — в «Історії» карточки контакта (переход поиском шапки).
  await page.getByRole('combobox', { name: 'Швидкий пошук' }).fill(LAST_NAME)
  await page.getByRole('option', { name: new RegExp(FULL_NAME) }).click()
  await expect(page.getByRole('heading', { name: FULL_NAME, level: 1 })).toBeVisible()
  await expect(page.getByText(NOTE)).toBeVisible()
})
