import { randomBytes } from 'node:crypto'
import {
  type APIResponse,
  type BrowserContext,
  test as base,
  type Locator,
  type Page,
} from '@playwright/test'
import { PROJECT_TIMEZONE } from '../apps/api/src/acceptance/task-clock.ts'
import {
  chooseFilter,
  columnValues,
  expect,
  filterMenuButton,
  listCount,
  openFilterEditor,
  resetFilter,
  signIn,
  unsavedFilter,
  waitForBoard,
} from './support/app.ts'
import { type StackInfo, seedUser } from './support/env.ts'
import { startStack } from './support/stack-process.ts'

// Экраны сценария приёмки эпика crm-filters (.scratch/crm-filters/spec.md, «Приёмка
// владельцем»; тикет crm-filters/11) на данных pnpm seed: меню «Фільтр» с вкладками и поиском
// (шаг 1), новый фильтр в редакторе с относительной датой и группой «АБО» (шаг 3), возврат из
// карточки сделки с сохранённым фильтром и переход в канбан (замечание владельца из приёмки
// crm-rates), канбан со строкой закреплённых, сортировкой, «Показати закриті угоди» и отметкой
// застоявшейся сделки (шаги 4, 7), меню на экране «Задачі» (шаг 9), «Попередній перегляд» и
// галочка «Зберегти вибрані стовпці з фільтром» в редакторе (шаг 13).
// Сценарий целиком, все 14 шагов с ключом API, охватом и переносом, — в
// apps/api/src/acceptance/crm-filters.acceptance.test.ts.
// Своя база: стенд поднимается здесь. Менеджер сценария — seed.manager02 (команда 1, охват
// «свои»); закреплённый «Застояні» у администратора и у него — из seed (filters-plan.ts).
// Пояс браузера — пояс проекта: «цей тиждень» клиента и сервера совпадают. Все данные, кроме
// пользователей, воронок, сделок и фильтров seed, — выдуманные.

const MANAGER = 'seed.manager02@example.com'
const ADMIN = 'seed.admin@example.com'
const TAG = `Фільтри-e2e-${randomBytes(3).toString('hex')}`
const SAVED = `Тест і не VIP ${TAG}`

interface Filter {
  id: string
  name: string
  conditions: unknown
  columns: string[] | null
}

interface Deal {
  id: string
  pipelineId: string
  rottenSince: string | null
}

const test = base.extend<object, { crmFiltersStack: StackInfo }>({
  crmFiltersStack: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright требует деструктуризацию первого аргумента фикстуры
    async ({}, use) => {
      const stack = await startStack('test-results/stack-crm-filters.log')
      try {
        await use(stack.info)
      } finally {
        await stack.stop()
      }
    },
    { scope: 'worker', timeout: 240_000 },
  ],
  baseURL: async ({ crmFiltersStack }, use) => {
    await use(crmFiltersStack.baseURL)
  },
})

async function json<T>(response: APIResponse, status = 200): Promise<T> {
  expect(response.status(), await response.text()).toBe(status)
  return (await response.json()) as T
}

/** Снимок экрана — вложение отчёта Playwright (при падении снимок и трассу пишет конфиг). */
async function snapshot(page: Page, name: string) {
  const path = test.info().outputPath(`${name}.png`)
  await page.screenshot({ path, fullPage: true })
  await test.info().attach(name, { path, contentType: 'image/png' })
}

test.describe
  .serial('Приёмка владельца: фильтры как в Pipedrive', () => {
    let context: BrowserContext
    let page: Page
    let projectId = ''
    let pipelineId = ''
    const headers = () => ({ 'X-Project-Id': projectId })

    test.beforeAll(async ({ browser, crmFiltersStack }) => {
      context = await browser.newContext({
        baseURL: crmFiltersStack.baseURL,
        locale: 'uk-UA',
        timezoneId: PROJECT_TIMEZONE,
        viewport: { width: 1440, height: 900 },
      })
      page = await context.newPage()
      await signIn(page, seedUser(MANAGER, crmFiltersStack))
      const projects = await json<{ id: string; code: string }[]>(
        await page.request.get('/api/projects'),
      )
      projectId = projects.find((p) => p.code === 'alpi')?.id ?? ''
      expect(projectId).not.toBe('')
      const pipelines = await json<{ id: string; code: string }[]>(
        await page.request.get('/api/v1/pipelines', { headers: headers() }),
      )
      pipelineId = pipelines.find((p) => p.code === 'alpi')?.id ?? ''
      expect(pipelineId).not.toBe('')
      // Своя сделка «Тест …» без задач, созданная сегодня: новому фильтру шага 2 есть что показать.
      await json(
        await page.request.post('/api/v1/deals', {
          headers: headers(),
          data: {
            title: `Тест ${TAG}`,
            pipelineId,
            contact: { firstName: 'Вигаданий', lastName: `Клієнт ${TAG}` },
          },
        }),
        201,
      )
    })

    test.afterAll(async () => {
      await context?.close()
    })

    test('1. меню «Фільтр» списка: вкладки «Обране», «Власники», «Фільтри»; поиск по части названия; четыре стартовых', async () => {
      await page.goto('/p/alpi/deals/list')
      await resetFilter(page)
      await filterMenuButton(page).click()
      const popup = page.getByRole('dialog', { name: 'Фільтр' })
      for (const tab of ['Обране', 'Власники', 'Фільтри']) {
        await expect(popup.getByRole('tab', { name: tab })).toBeVisible()
      }
      await popup.getByRole('tab', { name: 'Фільтри' }).click()
      for (const name of [
        'Усі відкриті без задач',
        'Усі програні',
        'Застояні',
        'Старші трьох місяців',
      ]) {
        await expect(popup.getByRole('menuitemradio', { name, exact: true })).toBeVisible()
      }
      await popup.getByLabel('Пошук фільтрів, людей і команд').fill('застоя')
      await expect(
        popup.getByRole('menuitemradio', { name: 'Застояні', exact: true }),
      ).toBeVisible()
      await expect(
        popup.getByRole('menuitemradio', { name: 'Усі програні', exact: true }),
      ).toHaveCount(0)
      await snapshot(page, 'filter-menu-search')
      await page.keyboard.press('Escape')
      await expect(popup).toBeHidden()
    })

    test('2. «+ Новий фільтр»: «Створено — цей тиждень» І група «АБО» І «Дата наступної задачі — порожнє»; сохранить «Тільки я»', async () => {
      const panel = await openFilterEditor(page)
      const addTop = () =>
        panel.locator('.filter-editor > .filter-editor__actions').getByText('Додати умову').click()

      await addTop()
      let row = panel.locator('.filter-editor > fieldset.filter-condition').last()
      await row.getByLabel('Поле').selectOption('createdAt')
      await row.getByLabel('Умова').selectOption('eq')
      await row.getByLabel('Період').selectOption('period:this_week')

      await panel.getByRole('button', { name: 'Додати групу' }).click()
      const group = panel.getByRole('region', { name: 'Група умов' })
      await group.getByLabel('Збіг').selectOption('or')
      row = group.locator('fieldset.filter-condition').last()
      await row.getByLabel('Поле').selectOption('title')
      await row.getByLabel('Умова').selectOption('starts_with')
      await row.getByLabel('Значення').fill('Тест')
      await group.getByRole('button', { name: 'Додати умову' }).click()
      row = group.locator('fieldset.filter-condition').last()
      await row.getByLabel('Поле').selectOption('title')
      await row.getByLabel('Умова').selectOption('not_contains')
      await row.getByLabel('Значення').fill('VIP')

      await addTop()
      row = panel.locator('.filter-editor > fieldset.filter-condition').last()
      await row.getByLabel('Поле').selectOption('nextTaskDate')
      await row.getByLabel('Умова').selectOption('empty')
      await snapshot(page, 'filter-editor-or-group')
      await panel.getByRole('button', { name: 'Застосувати' }).click()
      await expect(panel).toBeHidden()

      await unsavedFilter(page).click()
      await panel.getByRole('button', { name: 'Зберегти', exact: true }).click()
      const form = panel.getByRole('form', { name: 'Зберегти фільтр' })
      await form.getByLabel('Назва', { exact: true }).fill(SAVED)
      await form.getByRole('button', { name: 'Зберегти', exact: true }).click()
      await expect(panel).toBeHidden()
      await expect(filterMenuButton(page)).toHaveAttribute('aria-label', `Фільтр: ${SAVED}`)

      // Сохранён тот же фильтр, что строит сценарий API (шаг 3), — личный.
      const found = await json<(Filter & { visibility: string })[]>(
        await page.request.get(`/api/v1/filters?type=deals&q=${encodeURIComponent(TAG)}`, {
          headers: headers(),
        }),
      )
      expect(found).toHaveLength(1)
      expect(found[0]).toMatchObject({
        name: SAVED,
        visibility: 'personal',
        conditions: {
          and: [
            { field: 'createdAt', op: 'eq', value: { relative: 'this_week' } },
            {
              or: [
                { field: 'title', op: 'starts_with', value: 'Тест' },
                { field: 'title', op: 'not_contains', value: 'VIP' },
              ],
            },
            { field: 'nextTaskDate', op: 'empty' },
          ],
        },
      })
      expect(await columnValues(page, 'Назва')).toContain(`Тест ${TAG}`)
    })

    test('3. карточка сделки и «назад» — сохранённый фильтр на месте; переход в канбан — тот же фильтр', async () => {
      const total = await listCount(page)
      const titles = (await columnValues(page, 'Назва')).sort()
      const filterId = new URL(page.url()).searchParams.get('filter_id')
      expect(filterId).toMatch(/^[0-9a-f-]{36}$/)

      await page.locator('table.list-table tbody a[href*="/deals/"]').first().click()
      await expect(page).toHaveURL(/\/deals\/[0-9a-f-]{36}$/)
      await page.goBack()
      await expect(filterMenuButton(page)).toHaveAttribute('aria-label', `Фільтр: ${SAVED}`)
      await expect.poll(() => listCount(page)).toBe(total)
      await expect.poll(async () => (await columnValues(page, 'Назва')).sort()).toEqual(titles)

      await page.getByRole('link', { name: 'Воронка', exact: true }).click()
      await waitForBoard(page)
      await expect(filterMenuButton(page)).toHaveAttribute('aria-label', `Фільтр: ${SAVED}`)
      await expect.poll(() => new URL(page.url()).searchParams.get('filter_id')).toBe(filterId)
      await snapshot(page, 'kanban-with-saved-filter')
    })

    test('4. канбан: закреплённый «Застояні» и отметка застоявшейся сделки; «Сортувати за → Сума» и стрелка; «Показати закриті угоди»', async ({
      browser,
      crmFiltersStack,
    }) => {
      const adminContext = await browser.newContext({
        baseURL: crmFiltersStack.baseURL,
        locale: 'uk-UA',
        timezoneId: PROJECT_TIMEZONE,
        viewport: { width: 1440, height: 900 },
      })
      const admin = await adminContext.newPage()
      await signIn(admin, seedUser(ADMIN, crmFiltersStack))
      // Воронка, где seed оставил застоявшиеся сделки (срок неактивности этапа — из seed).
      const stale = await json<Filter[]>(
        await admin.request.get(`/api/v1/filters?type=deals&q=${encodeURIComponent('Застояні')}`, {
          headers: headers(),
        }),
      )
      const staleId = stale.find((f) => f.name === 'Застояні')?.id ?? ''
      expect(staleId).not.toBe('')
      const rotten = await json<{ data: Deal[] }>(
        await admin.request.get(`/api/v1/deals?filter_id=${staleId}&limit=1`, {
          headers: headers(),
        }),
      )
      const pipeline = rotten.data[0]?.pipelineId
      if (!pipeline) throw new Error('в seed нет застоявшихся сделок')

      await admin.goto(`/p/alpi/deals?pipeline=${pipeline}`)
      await waitForBoard(admin)
      const pinned = admin
        .getByRole('toolbar', { name: 'Закріплені фільтри' })
        .getByRole('button', { name: 'Застояні', exact: true })
      await pinned.click()
      await expect(pinned).toHaveAttribute('aria-pressed', 'true')
      await expect(filterMenuButton(admin)).toHaveAttribute('aria-label', 'Фільтр: Застояні')
      // Карточки читаются только после того, как выбор дошёл до адреса и канбан перезагрузился:
      // иначе это ещё карточки без фильтра.
      await expect.poll(() => new URL(admin.url()).searchParams.get('filter_id')).toBe(staleId)
      await waitForBoard(admin)
      // Отметка застоя — `span.kanban-card__rotten` в обёртке `.kanban-card` рядом со
      // `article.deal-card`, а не внутри неё (kanban-page.tsx, RottenMark).
      const cards = admin.locator('.kanban-card')
      const marks = admin.locator('.kanban-card > .kanban-card__rotten')
      await expect(marks.first()).toBeVisible()
      await expect(marks.first()).toHaveAttribute(
        'aria-label',
        /^Неактивна \d+ (день|дні|днів|дня)$/,
      )
      await expect.poll(() => marks.count()).toBe(await cards.count())
      await expect(admin.locator('.kanban-card:not(.kanban-card--rotten)')).toHaveCount(0)
      await snapshot(admin, 'kanban-stale-pinned')

      // По умолчанию — «Створено», новые сверху; «Сума» и стрелка — в адресе.
      await admin.getByRole('button', { name: 'Сортувати за: Створено' }).click()
      await admin.getByRole('menuitem', { name: 'Сума', exact: true }).click()
      await expect(admin.getByRole('button', { name: 'Сортувати за: Сума' })).toBeVisible()
      await admin.getByRole('button', { name: 'За спаданням' }).click()
      await expect(admin.getByRole('button', { name: 'За зростанням' })).toBeVisible()
      await expect.poll(() => new URL(admin.url()).searchParams.get('sort')).toBe('amount:asc')

      // «Показати закриті угоди» — с «Усі угоди» в колонках есть и закрытые.
      await chooseFilter(admin, 'Власники', 'Усі')
      await admin.getByRole('button', { name: 'Показати закриті угоди' }).click()
      await expect(admin.getByRole('button', { name: 'Сховати закриті угоди' })).toBeVisible()
      await waitForBoard(admin)
      await expect(admin.locator('.kanban-card--closed').first()).toBeVisible()
      await snapshot(admin, 'kanban-closed')
      // Выбор сортировки запомнен за пользователем: после перезагрузки — тот же.
      await admin.goto(`/p/alpi/deals?pipeline=${pipeline}`)
      await waitForBoard(admin)
      await expect(admin.getByRole('button', { name: 'Сортувати за: Сума' })).toBeVisible()
      await adminContext.close()
    })

    test('5. экран «Задачі»: меню «Фільтр» — «Власники → Я» и сохранённый фильтр задач', async () => {
      await page.goto('/p/alpi/tasks')
      await expect(filterMenuButton(page)).toBeVisible()
      await chooseFilter(page, 'Власники', 'Я')
      await expect(filterMenuButton(page)).toHaveAttribute('aria-label', 'Фільтр: Я')
      await chooseFilter(page, 'Фільтри', 'Передзвонити сьогодні')
      await expect(filterMenuButton(page)).toHaveAttribute(
        'aria-label',
        'Фільтр: Передзвонити сьогодні',
      )
      await expect
        .poll(() => new URL(page.url()).searchParams.get('filter_id'))
        .toMatch(/^[0-9a-f-]{36}$/)
      await snapshot(page, 'tasks-filter-menu')
    })

    test('6. редактор: «Попередній перегляд» — первые записи и число до сохранения; «Зберегти вибрані стовпці з фільтром»', async () => {
      await page.goto('/p/alpi/deals/list')
      await resetFilter(page)
      const before = await listCount(page)
      const panel = await openFilterEditor(page)
      await panel
        .locator('.filter-editor > .filter-editor__actions')
        .getByText('Додати умову')
        .click()
      const row = panel.locator('.filter-editor > fieldset.filter-condition').last()
      await row.getByLabel('Поле').selectOption('status')
      await row.getByLabel('Умова').selectOption('eq')
      await row.getByLabel('Значення').selectOption('lost')

      await panel.getByRole('button', { name: 'Попередній перегляд' }).click()
      const preview = panel.getByRole('region', { name: 'Попередній перегляд' })
      await expect(preview).toBeVisible()
      const conditions = { and: [{ field: 'status', op: 'eq', value: 'lost' }] }
      const count = await json<{ count: number }>(
        await page.request.get(
          `/api/v1/deals/count?status=any&archived=any&filter=${encodeURIComponent(JSON.stringify(conditions))}`,
          { headers: headers() },
        ),
      )
      expect(count.count).toBeGreaterThan(0)
      await expect(preview.locator('p').first()).toContainText(String(count.count))
      await expect(preview.locator('tbody tr')).toHaveCount(Math.min(10, count.count))
      // Список за редактором не изменился.
      expect(await listCount(page)).toBe(before)
      await snapshot(page, 'filter-preview')

      await panel.getByRole('button', { name: 'Застосувати' }).click()
      await expect(panel).toBeHidden()
      await unsavedFilter(page).click()
      await panel.getByRole('button', { name: 'Зберегти', exact: true }).click()
      const form = panel.getByRole('form', { name: 'Зберегти фільтр' })
      const name = `Програні зі стовпцями ${TAG}`
      await form.getByLabel('Назва', { exact: true }).fill(name)
      await form.getByLabel('Зберегти вибрані стовпці з фільтром').check()
      await form.getByRole('button', { name: 'Зберегти', exact: true }).click()
      await expect(panel).toBeHidden()
      await expect(filterMenuButton(page)).toHaveAttribute('aria-label', `Фільтр: ${name}`)
      const saved = await json<Filter[]>(
        await page.request.get(`/api/v1/filters?type=deals&q=${encodeURIComponent(name)}`, {
          headers: headers(),
        }),
      )
      expect(saved[0]?.columns?.length ?? 0).toBeGreaterThan(0)
    })

    test('7. окно редактора как в Pipedrive (тикет crm-pipedrive-look/65): условия во «ВСЕ» и «ЛЮБОЕ», имя в окне, сохранить, открыть снова — условия на своих местах', async () => {
      await page.goto('/p/alpi/deals/list')
      await resetFilter(page)
      await filterMenuButton(page).click()
      await page.getByRole('button', { name: '+ Новий фільтр' }).click()
      const dialog = page.getByRole('dialog', { name: 'Новий фільтр' })
      await expect(dialog).toBeVisible()
      const all = dialog.getByRole('region', { name: 'Відповідають УСІМ цим умовам' })
      const any = dialog.getByRole('region', { name: 'І відповідають БУДЬ-ЯКІЙ із цих умов' })
      const field = (row: Locator) => row.getByLabel('Поле', { exact: true })

      await all.getByRole('button', { name: 'Додати умову' }).click()
      let row = all.locator('fieldset.filter-condition').last()
      await field(row).selectOption('status')
      await row.getByLabel('Умова').selectOption('eq')
      await row.getByLabel('Значення').selectOption('open')
      await all.getByRole('button', { name: 'Додати умову' }).click()
      row = all.locator('fieldset.filter-condition').last()
      await field(row).selectOption('title')
      await row.getByLabel('Умова').selectOption('contains')
      await row.getByLabel('Значення').fill('Тест')
      await any.getByRole('button', { name: 'Додати умову' }).click()
      row = any.locator('fieldset.filter-condition').last()
      await field(row).selectOption('nextTaskDate')
      await row.getByLabel('Умова').selectOption('empty')

      const name = `Вікно ${TAG}`
      await dialog.getByLabel('Назва фільтра').fill(name)
      await snapshot(page, 'filter-window-new')
      await dialog.getByRole('button', { name: 'Зберегти', exact: true }).click()
      await expect(dialog).toBeHidden()
      await expect(filterMenuButton(page)).toHaveAttribute('aria-label', `Фільтр: ${name}`)
      const saved = await json<Filter[]>(
        await page.request.get(`/api/v1/filters?type=deals&q=${encodeURIComponent(name)}`, {
          headers: headers(),
        }),
      )
      expect(saved[0]?.conditions).toEqual({
        and: [
          { field: 'status', op: 'eq', value: 'open' },
          { field: 'title', op: 'contains', value: 'Тест' },
          { or: [{ field: 'nextTaskDate', op: 'empty' }] },
        ],
      })

      // Открыть снова карандашом меню: условия — в своих блоках и по порядку.
      await filterMenuButton(page).click()
      const popup = page.getByRole('dialog', { name: 'Фільтр' })
      await popup.getByRole('tab', { name: 'Фільтри' }).click()
      await popup.getByRole('menuitem', { name: `Змінити «${name}»` }).click()
      const again = page.getByRole('dialog', { name: `Редагувати фільтр «${name}»` })
      await expect(again).toBeVisible()
      const againAll = again
        .getByRole('region', { name: 'Відповідають УСІМ цим умовам' })
        .locator('fieldset.filter-condition')
      const againAny = again
        .getByRole('region', { name: 'І відповідають БУДЬ-ЯКІЙ із цих умов' })
        .locator('fieldset.filter-condition')
      await expect(againAll).toHaveCount(2)
      await expect(field(againAll.nth(0))).toHaveValue('status')
      await expect(againAll.nth(0).getByLabel('Значення')).toHaveValue('open')
      await expect(field(againAll.nth(1))).toHaveValue('title')
      await expect(againAll.nth(1).getByLabel('Значення')).toHaveValue('Тест')
      await expect(againAny).toHaveCount(1)
      await expect(field(againAny.nth(0))).toHaveValue('nextTaskDate')
      await expect(again.getByLabel('Назва фільтра')).toHaveValue(name)
      await snapshot(page, 'filter-window-saved')
      await again.getByRole('button', { name: 'Закрити' }).click()
      await expect(again).toBeHidden()
    })
  })
