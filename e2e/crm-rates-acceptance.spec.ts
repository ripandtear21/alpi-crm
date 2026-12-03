import { type APIResponse, test as base, type Page } from '@playwright/test'
import {
  applyFilter,
  column,
  columnValues,
  expect,
  listCount,
  newContext,
  signIn,
  waitForBoard,
} from './support/app.ts'
import { type StackInfo, seedUser } from './support/env.ts'
import { startStack } from './support/stack-process.ts'

// Экраны сценария приёмки эпика crm-rates (.scratch/crm-rates/spec.md, «Приёмка владельцем»;
// тикет crm-rates/03) на данных pnpm seed с его выдуманными курсами EUR и USD: шапка колонки
// канбана с «≈ N ₴» и подсказкой (суммы по валютам и «курс НБУ на ДД.ММ.РРРР») и строка итогов
// списка с фильтром этапа — тот же итог; шаги 3–5 — фильтр списка и канбана не сбрасывается
// после карточки сделки и при переходе список ↔ канбан (тикет crm-filters/12). Сценарий целиком, все пять шагов с расчётом итогов,
// правилом выходных и задачей rates-nbu, — в apps/api/src/acceptance/crm-rates.acceptance.test.ts.
// Своя база: стенд поднимается здесь.

/** Менеджер seed с ролью «Менеджер» (seed.manager01 и 06 — тимлиды). */
const MANAGER = 'seed.manager02@example.com'

const test = base.extend<object, { crmRatesStack: StackInfo }>({
  crmRatesStack: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright требует деструктуризацию первого аргумента фикстуры
    async ({}, use) => {
      const stack = await startStack('test-results/stack-crm-rates.log')
      try {
        await use(stack.info)
      } finally {
        await stack.stop()
      }
    },
    { scope: 'worker', timeout: 240_000 },
  ],
  baseURL: async ({ crmRatesStack }, use) => {
    await use(crmRatesStack.baseURL)
  },
})

async function json<T>(response: APIResponse, status = 200): Promise<T> {
  expect(response.status(), await response.text()).toBe(status)
  return (await response.json()) as T
}

interface Pipeline {
  id: string
  code: string
  stages: { id: string; name: string }[]
}

interface Aggregates {
  stages: { stageId: string; count: number; sums: Record<string, number>; totalUah?: number }[]
  rateDate: string | null
}

/** ГГГГ-ММ-ДД → ДД.ММ.РРРР, как в подсказке. */
const shown = (date: string) => date.split('-').reverse().join('.')

/** Снимки экрана в светлой и тёмной теме (тема системы) — вложения отчёта Playwright. */
async function screenshotsInThemes(page: Page, name: string) {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme)
    const path = test.info().outputPath(`${name}-${colorScheme}.png`)
    await page.screenshot({ path, fullPage: true })
    await test.info().attach(`${name}-${colorScheme}`, { path, contentType: 'image/png' })
  }
  await page.emulateMedia({ colorScheme: null })
}

test.describe
  .serial('Приёмка владельца: итоги сделок в гривнах по курсу НБУ', () => {
    let page: Page
    /** Этап сценария ALPI: в колонке менеджера больше всего валют. */
    let stageName = ''
    let rateDate = ''
    /** «≈ N ₴» и подсказка колонки канбана — их же ждёт строка итогов списка. */
    let columnTotal = ''
    let columnHint = ''

    test.beforeAll(async ({ browser, crmRatesStack }) => {
      const context = await newContext(browser, crmRatesStack.baseURL)
      page = await context.newPage()
      await signIn(page, seedUser(MANAGER, crmRatesStack))
      const projects = await json<{ id: string; code: string }[]>(
        await page.request.get('/api/projects'),
      )
      const projectId = projects.find((p) => p.code === 'alpi')?.id ?? ''
      expect(projectId).not.toBe('')
      const headers = { 'X-Project-Id': projectId }
      const pipelines = await json<Pipeline[]>(
        await page.request.get('/api/v1/pipelines', { headers }),
      )
      const alpi = pipelines.find((p) => p.code === 'alpi')
      if (!alpi) throw new Error('в seed нет воронки ALPI')
      const aggregates = await json<Aggregates>(
        await page.request.get(`/api/v1/pipelines/${alpi.id}/aggregates`, { headers }),
      )
      // Курсы seed есть: у колонок с суммами — итог в гривнах и дата курса.
      expect(aggregates.rateDate).not.toBeNull()
      rateDate = aggregates.rateDate ?? ''
      const stage = [...aggregates.stages]
        .filter((s) => s.totalUah !== undefined && s.count > 0)
        .sort((a, b) => Object.keys(b.sums).length - Object.keys(a.sums).length)[0]
      if (!stage) throw new Error('у менеджера нет колонки с итогом в гривнах')
      stageName = alpi.stages.find((s) => s.id === stage.stageId)?.name ?? ''
      expect(stageName).not.toBe('')
    })

    test('1. шапка колонки канбана: «≈ N ₴», подсказка — суммы по валютам и дата курса НБУ', async () => {
      await page.goto('/p/alpi/deals')
      await waitForBoard(page)
      const total = column(page, stageName).locator('.kanban-col__sums .uah-total')
      await expect(total).toBeVisible()
      await expect(total).toContainText(/^≈ [\d\s.,]+\s?₴/)
      columnHint = (await total.getAttribute('title')) ?? ''
      expect(columnHint).toContain(`курс НБУ на ${shown(rateDate)}`)
      // Суммы по валютам — до даты курса: хотя бы одна сумма со знаком валюты.
      expect(columnHint).toMatch(/[€$₴]/)
      columnTotal = (await total.evaluate((el) => el.firstChild?.textContent ?? '')).trim()
      expect(columnTotal).toMatch(/^≈ /)
    })

    test('2. список с фильтром «Етап = …» и «Статус = Відкрита»: под списком тот же итог', async () => {
      await page.goto('/p/alpi/deals/list')
      await applyFilter(page, [
        { field: 'Етап', op: 'дорівнює', value: `ALPI — ${stageName}`, kind: 'choice' },
        { field: 'Статус', op: 'дорівнює', value: 'Відкрита', kind: 'choice' },
      ])
      const totals = page.getByRole('status', { name: 'Підсумок за фільтром' })
      const total = totals.locator('.uah-total')
      await expect(total).toBeVisible()
      await expect(total).toHaveAttribute('title', columnHint)
      expect((await total.evaluate((el) => el.firstChild?.textContent ?? '')).trim()).toBe(
        columnTotal,
      )
    })

    // Фильтр не сбрасывается после карточки сделки (тикет crm-filters/12): шаги 3–5 продолжают
    // список шага 2 с тем же фильтром «Етап = …» и «Статус = Відкрита».
    let listTitles: string[] = []
    let listTotal = 0

    test('3. список: карточка сделки и «назад» браузера — фильтр и строки на месте', async () => {
      await expect(page.getByRole('button', { name: 'Фільтр (2)' })).toBeVisible()
      expect(new URL(page.url()).searchParams.get('filter')).not.toBeNull()
      listTotal = await listCount(page)
      listTitles = (await columnValues(page, 'Назва')).sort()
      expect(listTitles.length).toBeGreaterThan(0)

      await page.locator('table.list-table tbody a[href*="/deals/"]').first().click()
      await expect(page).toHaveURL(/\/deals\/[0-9a-f-]{36}$/)
      await page.goBack()

      await expect(page.getByRole('button', { name: 'Фільтр (2)' })).toBeVisible()
      await expect.poll(async () => (await columnValues(page, 'Назва')).sort()).toEqual(listTitles)
      await screenshotsInThemes(page, 'list-after-back')
    })

    test('4. список → канбан с тем же фильтром; карточка и «назад» — фильтр и карточки на месте', async () => {
      await page.getByRole('link', { name: 'Канбан', exact: true }).click()
      await waitForBoard(page)
      await expect(page.getByRole('button', { name: 'Фільтр (2)' })).toBeVisible()
      // Условие этапа — карточки только в его колонке; открытых столько же, сколько в списке.
      const stageColumn = column(page, stageName)
      await expect(stageColumn.locator('.kanban-col__count')).toHaveText(String(listTotal))
      const cards = stageColumn.locator('article.deal-card')
      await expect(cards.first()).toBeVisible()
      const cardTitles = (
        await cards.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''))
      ).sort()
      await expect(page.locator('article.deal-card')).toHaveCount(cardTitles.length)

      await cards.first().locator('a[href*="/deals/"]').first().click()
      await expect(page).toHaveURL(/\/deals\/[0-9a-f-]{36}$/)
      await page.goBack()

      await waitForBoard(page)
      await expect(page.getByRole('button', { name: 'Фільтр (2)' })).toBeVisible()
      await expect
        .poll(async () =>
          (
            await stageColumn
              .locator('article.deal-card')
              .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''))
          ).sort(),
        )
        .toEqual(cardTitles)
      await screenshotsInThemes(page, 'kanban-after-back')
    })

    test('5. канбан → список: фильтр тот же (плюс воронка канбана), строки те же', async () => {
      await page.getByRole('link', { name: 'Список', exact: true }).click()
      // Ссылка канбана добавляет условие своей воронки — условий три, строки те же.
      await expect(page.getByRole('button', { name: 'Фільтр (3)' })).toBeVisible()
      await listCount(page)
      await expect.poll(async () => (await columnValues(page, 'Назва')).sort()).toEqual(listTitles)
    })
  })
