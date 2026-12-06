import { type APIResponse, test as base, type Page } from '@playwright/test'
import {
  applyFilter,
  chooseFilter,
  column,
  columnValues,
  expect,
  filterMenuButton,
  listCount,
  newContext,
  resetFilter,
  signIn,
  unsavedFilter,
  waitForBoard,
} from './support/app.ts'
import { type StackInfo, seedUser } from './support/env.ts'
import { startStack } from './support/stack-process.ts'

// Экраны сценария приёмки эпика crm-rates (.scratch/crm-rates/spec.md, «Приёмка владельцем»;
// тикет crm-rates/03) на данных pnpm seed с его выдуманными курсами EUR и USD: шапка колонки
// канбана с «≈ N ₴» и подсказкой (суммы по валютам и «курс НБУ на ДД.ММ.РРРР») и строка итогов
// списка с фильтром этапа — тот же итог; шаги 3–5 — фильтр списка и канбана не сбрасывается
// после карточки сделки и при переходе список ↔ канбан (тикет crm-filters/12); шаги 6–7 — меню
// «Фільтр» списка (тикет crm-filters/08): выбор меню в адресе после карточки и в канбане, раскладка
// меню на 1280, 375 и 320 px; шаг 8 — панель канбана (тикет crm-filters/19): закреплённый
// фильтр и «Сортувати за» после карточки сделки и «назад». Сценарий целиком, все пять шагов с расчётом итогов,
// правилом выходных и задачей rates-nbu, — в apps/api/src/acceptance/crm-rates.acceptance.test.ts.
// Своя база: стенд поднимается здесь.

/** Менеджер seed с ролью «Менеджер» (seed.manager01 и 06 — тимлиды). */
const MANAGER = 'seed.manager02@example.com'
/** Администратор seed: видит команды проекта (шаг 6). */
const ADMIN = 'seed.admin@example.com'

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
      // Условия из редактора без сохранения — незбережений фильтр меню (тикет crm-filters/08).
      await expect(page.getByRole('button', { name: 'Незбережений фільтр (2)' })).toBeVisible()
      expect(new URL(page.url()).searchParams.get('filter')).not.toBeNull()
      listTotal = await listCount(page)
      listTitles = (await columnValues(page, 'Назва')).sort()
      expect(listTitles.length).toBeGreaterThan(0)

      await page.locator('table.list-table tbody a[href*="/deals/"]').first().click()
      await expect(page).toHaveURL(/\/deals\/[0-9a-f-]{36}$/)
      await page.goBack()

      await expect(page.getByRole('button', { name: 'Незбережений фільтр (2)' })).toBeVisible()
      await expect.poll(async () => (await columnValues(page, 'Назва')).sort()).toEqual(listTitles)
      await screenshotsInThemes(page, 'list-after-back')
    })

    test('4. список → канбан с тем же фильтром; карточка и «назад» — фильтр и карточки на месте', async () => {
      await page.getByRole('link', { name: 'Воронка', exact: true }).click()
      await waitForBoard(page)
      // Канбан с меню «Фільтр» (тикет crm-filters/19): условия списка — незбережений фильтр.
      await expect(page.getByRole('button', { name: 'Незбережений фільтр (2)' })).toBeVisible()
      // Условие этапа — карточки только в его колонке; открытых столько же, сколько в списке.
      const stageColumn = column(page, stageName)
      await expect(stageColumn.locator('.kanban-col__count')).toHaveText(String(listTotal))
      const cards = stageColumn.locator('article.deal-card')
      await expect(cards.first()).toBeVisible()
      const cardTitles = (
        await cards.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''))
      ).sort()
      await expect(page.locator('article.deal-card')).toHaveCount(cardTitles.length)

      // Карточка открывается в боковой панели (тикет crm-pipedrive-look/09), «назад» её закрывает.
      await cards.first().locator('a[href*="/deals/"]').first().click()
      await expect(page).toHaveURL(/[?&]deal=[0-9a-f-]{36}/)
      await expect(page.getByRole('dialog', { name: 'Панель угоди' })).toBeVisible()
      await page.goBack()
      await expect(page.getByRole('dialog', { name: 'Панель угоди' })).toHaveCount(0)

      await waitForBoard(page)
      await expect(page.getByRole('button', { name: 'Незбережений фільтр (2)' })).toBeVisible()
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
      // Ссылка канбана добавляет свою воронку — она в выборе воронки списка (тикет
      // crm-filters/08), условия те же два, строки те же.
      await expect(page.getByRole('button', { name: 'Незбережений фільтр (2)' })).toBeVisible()
      await expect(page.getByRole('combobox', { name: 'Воронка', exact: true })).not.toHaveValue('')
      await listCount(page)
      await expect.poll(async () => (await columnValues(page, 'Назва')).sort()).toEqual(listTitles)
    })

    // Меню «Фільтр» списка (тикет crm-filters/08): выбор меню — сохранённый фильтр и быстрые
    // условия (команда — условием «Відповідальний належить команді»: в меню выбран один пункт) —
    // в адресе; он переживает карточку сделки и уходит в канбан. Шаг 6 — под администратором:
    // команды проекта (`GET /v1/teams`) сессии видны по праву «Користувачі та ролі: перегляд»,
    // у роли «Менеджер» его нет — список команд в условии у менеджера пуст.

    /** Параметр адреса с JSON: роутер пишет его строкой JSON (иногда — дважды в кавычках). */
    function searchJson(url: string, name: string): unknown {
      const raw = new URL(url).searchParams.get(name)
      if (raw === null) return null
      const parsed: unknown = JSON.parse(raw)
      return typeof parsed === 'string' ? JSON.parse(parsed) : parsed
    }

    test('6. меню «Фільтр»: «Усі програні», команда и быстрое условие — после карточки и «назад» на месте; в канбане — тот же фильтр в адресе', async ({
      browser,
      crmRatesStack,
    }) => {
      const context = await newContext(browser, crmRatesStack.baseURL)
      const admin = await context.newPage()
      await signIn(admin, seedUser(ADMIN, crmRatesStack))
      await admin.goto('/p/alpi/deals/list')
      await resetFilter(admin)
      await chooseFilter(admin, 'Фільтри', 'Усі програні')
      await expect(unsavedFilter(admin)).toHaveCount(0)
      const quick = admin.getByRole('group', { name: 'Швидкі умови' })
      const conditions = [
        { field: 'Відповідальний', op: 'належить команді', value: 'Команда 1', kind: 'choice' },
        { field: 'Назва', op: 'не містить', value: 'Тест-08', kind: 'text' },
      ] as const
      for (const condition of conditions) {
        await quick.getByRole('button', { name: 'Додати умову' }).click()
        const row = quick.locator('fieldset.filter-condition').last()
        await row.getByLabel('Поле').selectOption({ label: condition.field })
        await row.getByLabel('Умова').selectOption({ label: condition.op })
        const value = row.getByLabel('Значення')
        if (condition.kind === 'choice') {
          // Варианты (команды проекта) приходят отдельным запросом — дождаться нужного.
          await expect(value.locator('option', { hasText: condition.value })).toHaveCount(1)
          await value.selectOption({ label: condition.value })
        } else await value.fill(condition.value)
      }

      await expect.poll(() => (searchJson(admin.url(), 'q') as unknown[] | null)?.length).toBe(2)
      const filterId = new URL(admin.url()).searchParams.get('filter_id')
      expect(filterId).toMatch(/^[0-9a-f-]{36}$/)
      const q = searchJson(admin.url(), 'q')
      expect(q).toEqual([
        expect.objectContaining({ field: 'owner', op: 'in_team' }),
        { field: 'title', op: 'not_contains', value: 'Тест-08' },
      ])
      const total = await listCount(admin)
      expect(total).toBeGreaterThan(0)
      expect(new Set(await columnValues(admin, 'Статус'))).toEqual(new Set(['Програна']))
      const titles = (await columnValues(admin, 'Назва')).sort()

      // Карточка сделки и «назад» — выбор меню и быстрые условия на месте, строки те же.
      await admin.locator('table.list-table tbody a[href*="/deals/"]').first().click()
      await expect(admin).toHaveURL(/\/deals\/[0-9a-f-]{36}$/)
      await admin.goBack()
      await expect(filterMenuButton(admin)).toHaveAttribute('aria-label', 'Фільтр: Усі програні')
      await expect(quick.locator('fieldset.filter-condition')).toHaveCount(2)
      await expect.poll(() => listCount(admin)).toBe(total)
      await expect.poll(async () => (await columnValues(admin, 'Назва')).sort()).toEqual(titles)

      // Переход в канбан — тот же фильтр и те же быстрые условия в адресе.
      await admin.getByRole('link', { name: 'Воронка', exact: true }).click()
      await waitForBoard(admin)
      await expect.poll(() => new URL(admin.url()).searchParams.get('filter_id')).toBe(filterId)
      expect(searchJson(admin.url(), 'q')).toEqual(q)
      await admin.goBack()
      await expect(filterMenuButton(admin)).toHaveAttribute('aria-label', 'Фільтр: Усі програні')
      await context.close()
    })

    test('7. меню «Фільтр» на 1280, 375 и 320 px: название — блок с многоточием, строки не шире списка', async () => {
      for (const width of [1280, 375, 320]) {
        await page.setViewportSize({ width, height: 800 })
        await filterMenuButton(page).click()
        const popup = page.getByRole('dialog', { name: 'Фільтр' })
        await popup.getByRole('tab', { name: 'Фільтри' }).click()
        await expect(popup.locator('.filter-menu__row').first()).toBeVisible()
        const layout = await popup.evaluate((el) => {
          const list = el.querySelector('.filter-menu__list')?.getBoundingClientRect()
          const popupBox = el.getBoundingClientRect()
          return {
            listRight: list?.right ?? 0,
            popupRight: popupBox.right,
            viewport: document.documentElement.clientWidth,
            rows: [...el.querySelectorAll('.filter-menu__row')].map((row) => {
              const name = row.querySelector<HTMLElement>('.filter-menu__main')
              const style = name ? getComputedStyle(name) : null
              return {
                right: row.getBoundingClientRect().right,
                display: style?.display ?? '',
                overflow: style?.textOverflow ?? '',
                nameWidth: name?.getBoundingClientRect().width ?? 0,
                minName: style ? 7 * Number.parseFloat(style.fontSize) : 0,
              }
            }),
          }
        })
        const path = test.info().outputPath(`filter-menu-${width}.png`)
        await page.screenshot({ path })
        await test.info().attach(`filter-menu-${width}`, { path, contentType: 'image/png' })
        expect(layout.rows.length).toBeGreaterThan(0)
        // Панель — в пределах экрана, строки — в пределах списка.
        expect(layout.popupRight).toBeLessThanOrEqual(layout.viewport + 0.5)
        for (const row of layout.rows) {
          expect(row.right, `${width} px`).toBeLessThanOrEqual(layout.listRight + 0.5)
          expect(row.display).toBe('block')
          expect(row.overflow).toBe('ellipsis')
          // От названия остаётся не меньше 7em, а не один символ.
          expect(row.nameWidth, `${width} px`).toBeGreaterThanOrEqual(row.minName - 0.5)
        }
        await page.keyboard.press('Escape')
        await expect(popup).toBeHidden()
      }
      await page.setViewportSize({ width: 1440, height: 900 })
    })

    // Панель канбана как в нашем Pipedrive (тикет crm-filters/19): закреплённый фильтр
    // менеджера в строке над канбаном и «Сортувати за → Сума» со стрелкой — в адресе; после
    // карточки сделки и «назад» выбор и порядок карточек те же.
    test('8. канбан: закреплённый фильтр и «Сортувати за → Сума» — после карточки и «назад» на месте', async () => {
      const PINNED = 'Канбан 19: воронка ALPI'
      const projects = await json<{ id: string; code: string }[]>(
        await page.request.get('/api/projects'),
      )
      const headers = { 'X-Project-Id': projects.find((p) => p.code === 'alpi')?.id ?? '' }
      const pipelines = await json<Pipeline[]>(
        await page.request.get('/api/v1/pipelines', { headers }),
      )
      const alpi = pipelines.find((p) => p.code === 'alpi')
      if (!alpi) throw new Error('в seed нет воронки ALPI')
      // Условие — воронка доски: в ней у менеджера заведомо есть сделки (beforeAll нашёл колонку
      // с ними). Условие по сумме не годится: у сделок seed бывает сумма 0, и в CI у менеджера
      // их не нашлось ни одной — колонки пустые.
      const filter = await json<{ id: string }>(
        await page.request.post('/api/v1/filters', {
          headers,
          data: {
            type: 'deals',
            name: PINNED,
            visibility: 'personal',
            conditions: { and: [{ field: 'pipeline', op: 'eq', value: alpi.id }] },
          },
        }),
        201,
      )
      const pin = await page.request.put(`/api/v1/filters/${filter.id}/pin`, { headers })
      expect(pin.status(), await pin.text()).toBe(204)
      // Данные шага, а не экран: фильтр отдаёт открытые сделки менеджера — иначе пустой канбан
      // ниже ничего не проверяет.
      const matched = await json<{ count: number }>(
        await page.request.get(`/api/v1/deals/count?filter_id=${filter.id}`, { headers }),
      )
      expect(matched.count, 'сохранённый фильтр шага 8 не нашёл ни одной сделки').toBeGreaterThan(0)

      await page.goto('/p/alpi/deals')
      await waitForBoard(page)
      const pinned = page
        .getByRole('toolbar', { name: 'Закріплені фільтри' })
        .getByRole('button', { name: PINNED, exact: true })
      await pinned.click()
      await expect(pinned).toHaveAttribute('aria-pressed', 'true')
      await expect(filterMenuButton(page)).toHaveAttribute('aria-label', `Фільтр: ${PINNED}`)
      await expect.poll(() => new URL(page.url()).searchParams.get('filter_id')).toBe(filter.id)

      // По умолчанию — «Створено», новые сверху; «Сума» сохраняет направление, стрелка меняет.
      await page.getByRole('button', { name: 'Сортувати за: Створено' }).click()
      await page.getByRole('menuitem', { name: 'Сума', exact: true }).click()
      await expect(page.getByRole('button', { name: 'Сортувати за: Сума' })).toBeVisible()
      await page.getByRole('button', { name: 'За спаданням' }).click()
      await expect(page.getByRole('button', { name: 'За зростанням' })).toBeVisible()
      await expect.poll(() => new URL(page.url()).searchParams.get('sort')).toBe('amount:asc')
      await waitForBoard(page)
      const titles = () =>
        page
          .locator('article.deal-card')
          .evaluateAll((cards) => cards.map((card) => card.getAttribute('aria-label') ?? ''))
      const before = await titles()
      expect(before.length).toBeGreaterThan(0)

      // Карточка открывается в боковой панели (тикет crm-pipedrive-look/09), «назад» её закрывает.
      await page.locator('article.deal-card a.deal-card__title').first().click()
      await expect(page).toHaveURL(/[?&]deal=[0-9a-f-]{36}/)
      await expect(page.getByRole('dialog', { name: 'Панель угоди' })).toBeVisible()
      await page.goBack()
      await expect(page.getByRole('dialog', { name: 'Панель угоди' })).toHaveCount(0)

      await waitForBoard(page)
      await expect(pinned).toHaveAttribute('aria-pressed', 'true')
      await expect(filterMenuButton(page)).toHaveAttribute('aria-label', `Фільтр: ${PINNED}`)
      await expect(page.getByRole('button', { name: 'Сортувати за: Сума' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'За зростанням' })).toBeVisible()
      const search = new URL(page.url()).searchParams
      expect([search.get('filter_id'), search.get('sort')]).toEqual([filter.id, 'amount:asc'])
      await expect.poll(titles).toEqual(before)
      await screenshotsInThemes(page, 'kanban-pinned-sort')

      // «Показати закриті угоди»: колонки шире окна прокручиваются внутри доски, сама страница
      // по горизонтали не прокручивается. С закрытыми у колонок за краем окна появляются суммы, а
      // скрытая подпись суммы (.visually-hidden, position: absolute) без опоры внутри колонки
      // раздвигала страницу до 2318 px.
      await page.getByRole('button', { name: 'Показати закриті угоди' }).click()
      await expect(page.getByRole('button', { name: 'Сховати закриті угоди' })).toBeVisible()
      await waitForBoard(page)
      await expect(page.locator('.kanban-card--closed').first()).toBeVisible()
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
        .toBeLessThanOrEqual(0)
      await screenshotsInThemes(page, 'kanban-closed')
    })
  })
