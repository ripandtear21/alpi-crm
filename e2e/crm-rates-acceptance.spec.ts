import { type APIResponse, test as base, type Page } from '@playwright/test'
import { applyFilter, column, expect, newContext, signIn, waitForBoard } from './support/app.ts'
import { type StackInfo, seedUser } from './support/env.ts'
import { startStack } from './support/stack-process.ts'

// Экраны сценария приёмки эпика crm-rates (.scratch/crm-rates/spec.md, «Приёмка владельцем»;
// тикет crm-rates/03) на данных pnpm seed с его выдуманными курсами EUR и USD: шапка колонки
// канбана с «≈ N ₴» и подсказкой (суммы по валютам и «курс НБУ на ДД.ММ.РРРР») и строка итогов
// списка с фильтром этапа — тот же итог. Сценарий целиком, все пять шагов с расчётом итогов,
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
  })
