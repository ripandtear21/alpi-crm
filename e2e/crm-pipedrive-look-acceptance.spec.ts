import { randomBytes } from 'node:crypto'
import {
  type APIRequestContext,
  type APIResponse,
  type Browser,
  type BrowserContext,
  test as base,
  type Locator,
  type Page,
} from '@playwright/test'
import { addDays, localDate, PROJECT_TIMEZONE } from '../apps/api/src/acceptance/task-clock.ts'
import { SEED_NOTE_MARKS } from '../apps/api/src/seed/notes-plan.ts'
import { buildSeedPlan } from '../apps/api/src/seed/plan.ts'
import { stripedPng } from '../apps/api/src/seed/png.ts'
import {
  applyFilter,
  columnValues,
  expect,
  listCount,
  resetFilter,
  signIn,
  waitForBoard,
} from './support/app.ts'
import { type SeedUser, type StackInfo, seedUser } from './support/env.ts'
import { startStack } from './support/stack-process.ts'

// Экраны сценария приёмки эпика crm-pipedrive-look «как в Pipedrive» (.scratch/crm-pipedrive-look/
// spec.md, «Приёмка владельцем»; тикет crm-pipedrive-look/38) на данных pnpm seed, менеджером без
// прав администратора: пункты 1–3, 5, 8, 9, 12, 14–16 спецификации, плюс то, чего нет в
// acceptance.spec.ts про боковую панель сделки (стрелка «⌃», «↗», Escape) и правка суммы в ячейке
// списка (пункт 10). Номер теста — номер пункта спецификации. Клавиши P и N пункта 9 проверяет
// e2e/quick-add.spec.ts (строки 48 и 58), здесь — «+», D, A, O и ввод букв в поле.
// Своя база: стенд поднимается здесь. Менеджер — seed.manager02@example.com, менеджер команды 1
// (seed.manager01 — тимлид): у него в seed заметки сделок — закреплённая, с форматированием и с
// картинкой из файла сделки (apps/api/src/seed/notes-plan.ts) — и свои контакты («Власник»).
// Сделки этих заметок сценарий находит по плану seed (тот же план строит pnpm seed стенда):
// название сделки из плана — запрос сделок менеджера с этим названием.
// Администратор — только для справок через API (участники проекта, id менеджера).
// Часовой пояс браузера — пояс проекта seed. Данные, которые создаёт сценарий, — выдуманные, с
// меткой TAG в названии: со сделками и людьми seed не путаются.

const ADMIN = 'seed.admin@example.com'
const MANAGER = 'seed.manager02@example.com'
const TAG = `Pipedrive-e2e-${randomBytes(3).toString('hex')}`
/** Сумма сделки сценария: `€10,455` в формате `us`, `10 455 €` в `dmy` (spec.md, пункт 2). */
const AMOUNT = 10_455
/** Доля объёма pnpm seed стенда — SEED_SCALE в e2e/support/stack.ts. */
const SEED_SCALE = 0.05

/** Форматы дат, времени и денег личных настроек (apps/web/src/format/format.ts). */
const FORMATS = {
  us: {
    date: /^[A-Z][a-z]{2} \d{1,2}, \d{4}$/,
    dateTime: /^[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2}\s(AM|PM)$/,
    money: /^-?[€₴$][\d,]+(\.\d{2})?$/,
    amount: '€10,455',
  },
  dmy: {
    date: /^\d{2}\.\d{2}\.\d{4}$/,
    dateTime: /^\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}$/,
    money: /^-?\d[\d\s]*(,\d{2})?\s[€₴$]$/,
    amount: /^10\s455\s€$/,
  },
} as const
type Mode = keyof typeof FORMATS

const test = base.extend<object, { lookStack: StackInfo }>({
  lookStack: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright требует деструктуризацию первого аргумента фикстуры
    async ({}, use) => {
      const stack = await startStack('test-results/stack-crm-pipedrive-look.log')
      try {
        await use(stack.info)
      } finally {
        await stack.stop()
      }
    },
    { scope: 'worker', timeout: 240_000 },
  ],
  baseURL: async ({ lookStack }, use) => {
    await use(lookStack.baseURL)
  },
})

/** Когда сценарий последний раз проходил второй шаг входа (код 2FA). */
let lastTwoFactor = 0

/**
 * Вход (support/app.ts, signIn) не чаще раза в 11 с: Better Auth пускает к проверке кода 2FA не
 * больше 3 запросов за 10 с с одного адреса, а все вкладки сценария — с 127.0.0.1.
 */
async function spacedSignIn(page: Page, user: SeedUser) {
  const wait = lastTwoFactor + 11_000 - Date.now()
  if (wait > 0) await page.waitForTimeout(wait)
  try {
    await signIn(page, user)
  } finally {
    lastTwoFactor = Date.now()
  }
}

async function json<T>(response: APIResponse, status = 200): Promise<T> {
  expect(response.status(), await response.text()).toBe(status)
  return (await response.json()) as T
}

/** Вкладка как у проекта crm-pipedrive-look в playwright.config.ts: широкий экран, пояс проекта. */
function newContext(browser: Browser, baseURL: string) {
  return browser.newContext({
    baseURL,
    locale: 'uk-UA',
    timezoneId: PROJECT_TIMEZONE,
    viewport: { width: 1440, height: 900 },
  })
}

/**
 * Вставка из буфера в редактор заметки: событие paste с DataTransfer — тем, что браузер кладёт
 * при Ctrl+V. HTML и текст — строками, картинка — файлом PNG (base64).
 */
async function paste(
  editor: Locator,
  content: { html?: string; text?: string; png?: { name: string; base64: string } },
) {
  await editor.click()
  await editor.evaluate((element, data) => {
    const transfer = new DataTransfer()
    if (data.html !== undefined) transfer.setData('text/html', data.html)
    if (data.text !== undefined) transfer.setData('text/plain', data.text)
    if (data.png) {
      const bytes = Uint8Array.from(atob(data.png.base64), (c) => c.charCodeAt(0))
      transfer.items.add(new File([bytes], data.png.name, { type: 'image/png' }))
    }
    element.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }),
    )
  }, content)
}

test.describe
  .serial('Приёмка владельца: «как в Pipedrive» менеджером без прав администратора', () => {
    let adminContext: BrowserContext
    let managerContext: BrowserContext
    let admin: Page
    let manager: Page
    let projectId = ''
    let pipelineId = ''
    let managerId = ''
    let managerName = ''
    let types: { id: string; name: string }[] = []
    /** Сделка сценария: открытая, сумма AMOUNT в евро, одна заметка — строка в «Історії». */
    let deal: { id: string; title: string }

    const headers = () => ({ 'X-Project-Id': projectId })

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

    /** Запрос менеджера к API от имени его вкладки (как форма). */
    async function managerPost<T>(path: string, data: Record<string, unknown>, status = 201) {
      return json<T>(
        await manager.request.post(`/api${path}`, { headers: headers(), data }),
        status,
      )
    }

    async function newDeal(title: string) {
      return managerPost<{ id: string; title: string }>('/v1/deals', {
        title,
        pipelineId,
        amount: AMOUNT,
        currency: 'EUR',
        contact: { firstName: 'Клієнт', lastName: `${title} ${randomBytes(2).toString('hex')}` },
      })
    }

    /**
     * Сделка seed менеджера с заметкой seed, в тексте которой `mark`: название сделки — из
     * плана seed (notes-plan.ts), сделки менеджера с этим названием — запросом с фильтром.
     */
    async function seedNoteDeal(mark: string): Promise<string> {
      const plan = buildSeedPlan({ scale: SEED_SCALE }).projects.find((p) => p.code === 'alpi')
      const note = plan?.notes.notes.find((n) => n.html.includes(mark))
      const title = plan?.deals.find((d) => d.key === note?.dealKey)?.title
      if (!title) throw new Error(`в плане seed нет заметки «${mark}»`)
      const deals = await list<{ id: string }>(admin.request, '/v1/deals', {
        pipeline: pipelineId,
        owner: managerId,
        filter: JSON.stringify({ and: [{ field: 'title', op: 'eq', value: title }] }),
      })
      for (const { id } of deals) {
        const notes = await list<{ text: string }>(admin.request, `/v1/deals/${id}/notes`, {})
        if (notes.some((n) => n.text.includes(mark))) return id
      }
      throw new Error(`у менеджера нет сделки «${title}» с заметкой seed «${mark}»`)
    }

    /** Строка «Історії» карточки записи с текстом `text`. */
    function historyItem(page: Page, text: string): Locator {
      return page
        .getByRole('list', { name: 'Історія' })
        .getByRole('listitem')
        .filter({ hasText: text })
    }

    /** Форма заметки во вкладке «Нотатка» «Історії» и её поле с форматированием. */
    function noteForm(page: Page) {
      const form = page.getByRole('form', { name: 'Нотатка' })
      return { form, editor: form.getByRole('textbox', { name: 'Текст нотатки' }) }
    }

    test.beforeAll(async ({ browser, lookStack }) => {
      const baseURL = lookStack.baseURL
      adminContext = await newContext(browser, baseURL)
      admin = await adminContext.newPage()
      await spacedSignIn(admin, seedUser(ADMIN, lookStack))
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
      const members = await json<{ userId: string; email: string; name: string }[]>(
        await admin.request.get('/api/members', { headers: headers() }),
      )
      const me = members.find((m) => m.email === MANAGER)
      if (!me) throw new Error(`${MANAGER} не участник проекта ALPI`)
      managerId = me.userId
      managerName = me.name

      managerContext = await newContext(browser, baseURL)
      manager = await managerContext.newPage()
      await spacedSignIn(manager, seedUser(MANAGER, lookStack))
      deal = await newDeal(`${TAG}: угода`)
      await managerPost(`/v1/deals/${deal.id}/notes`, { text: `<p>${TAG}: перша нотатка</p>` })
    })

    test.afterAll(async () => {
      // Личные настройки менеджера — назад к значениям по умолчанию, даже если шаг 2 упал.
      await manager?.request.put('/api/me/preferences', {
        data: { dateFormat: 'dmy', timeFormat: '24h' },
      })
      await managerContext?.close()
      await adminContext?.close()
    })

    test('1. Вход: канбан воронки, а не заглушка; слева иконки «Угоди, Задачі, Контакти, Організації, Звіти, Налаштування», подпись при наведении', async ({
      browser,
      lookStack,
    }) => {
      const context = await newContext(browser, lookStack.baseURL)
      const page = await context.newPage()
      await spacedSignIn(page, seedUser(MANAGER, lookStack))
      await expect(page).toHaveURL(/\/p\/alpi\/deals\?(.*&)?pipeline=[0-9a-f-]{36}/)
      await waitForBoard(page)
      await expect(page.getByRole('region', { name: /^Канбан / })).toBeVisible()

      const nav = page.getByRole('navigation', { name: 'Головне меню' })
      const links = nav.locator('a.app-nav__link:not(.app-nav__logo)')
      const names = await links.evaluateAll((items) =>
        items.map((item) => item.querySelector('.app-nav__label')?.textContent ?? ''),
      )
      expect(names.slice(0, 6)).toEqual([
        'Угоди',
        'Задачі',
        'Контакти',
        'Організації',
        'Звіти',
        'Налаштування',
      ])
      // Узкая панель: подпись скрыта, при наведении — видна.
      const tasks = links.nth(1)
      await expect(tasks.locator('.app-nav__label')).toHaveCSS('opacity', '0')
      await tasks.hover()
      await expect(tasks.locator('.app-nav__label')).toHaveCSS('opacity', '1')
      await context.close()
    })

    test('2. Личные настройки: us и 12h меняют даты, время и суммы на канбане, в списке и в карточке; в другом браузере — те же; dmy и 24h обратно; «Вийти» выходит', async ({
      browser,
      lookStack,
    }) => {
      /** Даты и суммы на канбане, в списке и в карточке сделки — в формате `mode`. */
      async function expectFormats(page: Page, mode: Mode) {
        const want = FORMATS[mode]
        await page.goto(`/p/alpi/deals?pipeline=${pipelineId}`)
        await waitForBoard(page)
        // Дата карточки — «Створено» (дата) или «Час оновлення» (дата и время): по сортировке.
        const card = page.locator('article.deal-card').first()
        await expect
          .poll(async () => {
            const text = (await card.locator('.deal-card__date time').textContent()) ?? ''
            return want.date.test(text) || want.dateTime.test(text)
          })
          .toBe(true)
        await expect(card.locator('.deal-card__amount')).toHaveText(want.money)

        await page.goto('/p/alpi/deals/list')
        await resetFilter(page)
        await applyFilter(page, [{ field: 'Назва', op: 'містить', value: TAG, kind: 'text' }])
        await expect
          .poll(() => columnValues(page, 'Створено'))
          .toEqual([expect.stringMatching(want.date)])
        expect(await columnValues(page, 'Сума')).toEqual([
          typeof want.amount === 'string' ? want.amount : expect.stringMatching(want.amount),
        ])

        await page.goto(`/p/alpi/deals/${deal.id}`)
        await expect(
          historyItem(page, `${TAG}: перша нотатка`).locator('.timeline__meta time'),
        ).toHaveText(want.dateTime)
      }

      await manager.getByRole('button', { name: 'Профіль' }).click()
      await manager.getByRole('menuitem', { name: 'Особисті налаштування' }).click()
      await expect(
        manager.getByRole('heading', { name: 'Особисті налаштування', level: 1 }),
      ).toBeVisible()
      await manager.getByLabel('Формат дат і чисел').selectOption('us')
      await manager.getByLabel('Формат часу').selectOption('12h')
      await expect
        .poll(async () => json(await manager.request.get('/api/me/preferences')))
        .toMatchObject({ dateFormat: 'us', timeFormat: '12h' })
      await expectFormats(manager, 'us')

      // Другой браузер: те же настройки сразу после входа; здесь же — назад к dmy и 24h.
      const other = await newContext(browser, lookStack.baseURL)
      const page = await other.newPage()
      await spacedSignIn(page, seedUser(MANAGER, lookStack))
      await expectFormats(page, 'us')
      await page.goto('/p/alpi/profile')
      await page.getByLabel('Формат дат і чисел').selectOption('dmy')
      await page.getByLabel('Формат часу').selectOption('24h')
      await expect
        .poll(async () => json(await page.request.get('/api/me/preferences')))
        .toMatchObject({ dateFormat: 'dmy', timeFormat: '24h' })
      await expectFormats(page, 'dmy')

      await page.getByRole('button', { name: 'Профіль' }).click()
      await page.getByRole('menuitem', { name: 'Вийти' }).click()
      await expect(page).toHaveURL(/\/sign-in$/)
      await page.goto(`/p/alpi/deals/${deal.id}`)
      await expect(page).toHaveURL(/\/sign-in/)
      await other.close()
      await expectFormats(manager, 'dmy')
    })

    test('3. Канбан: шапки колонок шевронами, под названием «сумма · N угод»; карточка — полоска метки, заголовок, организация, контакт, дата, сумма, инициалы, метка задачи', async () => {
      await manager.goto(`/p/alpi/deals?pipeline=${pipelineId}`)
      await waitForBoard(manager)
      const heads = manager.locator('.kanban-col__head')
      expect(await heads.count()).toBeGreaterThan(2)
      // Шеврон: у первой колонки — стрелка справа, у следующих ещё и вырез слева.
      await expect(heads.first()).toHaveCSS('clip-path', /^polygon\(/)
      await expect(heads.nth(1)).toHaveCSS('clip-path', /^polygon\(.*10px 50%\)$/)
      // Видимая часть итога — «≈ N ₴» (подсказка с суммами по валютам и курсом скрыта для
      // экрана), за ней « · N угод». Сумма — formatMoney в формате dmy: нецелая — с копейками
      // через запятую («≈ 516 855,47 ₴»), разряды — неразрывным пробелом (\s его ловит).
      for (const sums of await manager.locator('.kanban-col__sums').all()) {
        const visible = await sums.locator('.uah-total').evaluate((total) => {
          const copy = total.cloneNode(true) as Element
          for (const hidden of copy.querySelectorAll('.visually-hidden')) hidden.remove()
          return copy.textContent ?? ''
        })
        expect(visible).toMatch(/^≈\s\d[\d\s]*(,\d{2})?\s₴$/)
        await expect(sums).toHaveText(/ · \d+ угод[аи]?$/)
      }

      // Карточка с меткой, ответственным и меткой задачи — порядок как в Pipedrive. Организаций
      // у сделок ALPI в seed нет: строка организации проверяется, только если она есть.
      const card = manager
        .locator('article.deal-card')
        .filter({ has: manager.locator('.deal-label-stripe') })
        .filter({ has: manager.locator('.deal-card__owner-ring') })
        .filter({ has: manager.locator('[data-slot="next-task"] button') })
        .first()
      await expect(card).toBeVisible()
      const parts = await card.evaluate((element) =>
        [...element.children].map((child) => {
          const has = (name: string) => child.classList.contains(name)
          if (has('deal-label-stripe')) return 'мітка'
          if (has('deal-card__title')) return 'назва'
          if (has('deal-card__org')) return 'організація'
          if (has('deal-card__date')) return 'дата'
          if (has('deal-card__status')) return 'статус'
          if (has('deal-card__money')) return 'сума'
          if (has('deal-card__row')) return 'відповідальний і задача'
          return has('deal-card__meta') ? 'контакт' : child.tagName
        }),
      )
      // Организация и контакт — если есть: у сделок ALPI seed организаций нет, а контакт с тем же
      // именем, что название сделки, карточка не повторяет. Плашка «Виграно» / «Програно» — только
      // у закрытой.
      const optional = (part: string) => (parts.includes(part) ? [part] : [])
      expect(parts.filter((part) => part !== 'статус')).toEqual([
        'мітка',
        'назва',
        ...optional('організація'),
        ...optional('контакт'),
        'дата',
        'сума',
        'відповідальний і задача',
      ])
      await expect(card.locator('.deal-card__initials')).toHaveText(/^\p{Lu}{1,2}$/u)
      await expect(card.locator('.deal-card__amount')).toHaveText(FORMATS.dmy.money)
    })

    test('4. Боковая панель: «⌃» — предыдущая сделка колонки, «↗» — новая вкладка, Escape закрывает', async () => {
      await manager.goto(`/p/alpi/deals?pipeline=${pipelineId}`)
      await waitForBoard(manager)
      let stage: Locator | undefined
      for (const candidate of await manager.locator('.kanban-col').all()) {
        if ((await candidate.locator('article.deal-card').count()) >= 2) {
          stage = candidate
          break
        }
      }
      if (!stage) throw new Error('у менеджера нет колонки с двумя сделками')
      const cards = stage.locator('article.deal-card')
      const [first, second] = await cards.evaluateAll((items) =>
        items.slice(0, 2).map((item) => ({
          title: item.getAttribute('aria-label') ?? '',
          href: item.querySelector('a.deal-card__title')?.getAttribute('href') ?? '',
        })),
      )
      if (!first || !second) throw new Error('нет двух карточек')

      await cards.nth(1).locator('a.deal-card__title').click()
      const panel = manager.getByRole('dialog', { name: 'Панель угоди' })
      const heading = panel.getByRole('heading', { level: 1 })
      await expect(heading).toHaveText(second.title)
      await panel.getByRole('button', { name: 'Попередня угода' }).click()
      await expect(heading).toHaveText(first.title)
      await expect(cards.first()).toHaveAttribute('aria-current', 'true')

      const newTab = panel.getByRole('link', { name: 'Відкрити в новій вкладці' })
      await expect(newTab).toHaveAttribute('target', '_blank')
      const [tab] = await Promise.all([managerContext.waitForEvent('page'), newTab.click()])
      await tab.waitForLoadState()
      expect(new URL(tab.url()).pathname).toBe(first.href)
      await expect(tab.getByRole('heading', { name: first.title, level: 1 })).toBeVisible()
      await tab.close()

      await manager.bringToFront()
      await manager.keyboard.press('Escape')
      await expect(panel).toHaveCount(0)
      await expect(manager).not.toHaveURL(/[?&]deal=/)
    })

    test('5. «Програно» в карточке сделки: одно поле с поиском «Група | Причина», комментарий; в «Історії» причина и комментарий', async () => {
      const lost = await newDeal(`${TAG}: програна`)
      const comment = `${TAG}: клієнт вийшов на пенсію`
      await manager.goto(`/p/alpi/deals/${lost.id}`)
      await manager.getByRole('button', { name: 'Програно', exact: true }).click()
      const dialog = manager.getByRole('dialog', { name: 'Позначити як програну' })
      const reason = dialog.getByRole('combobox', { name: 'Причина програшу' })
      await reason.fill('пенсі')
      const options = dialog.getByRole('listbox', { name: 'Причина програшу' }).getByRole('option')
      await expect(options.first()).toHaveText('Якість ліда | Пенсіонер')
      await options.first().click()
      await dialog.getByLabel("Коментар (необов'язково)").fill(comment)
      await dialog.getByRole('button', { name: 'Позначити як програну' }).click()
      await expect(dialog).toBeHidden()

      const history = manager.getByRole('list', { name: 'Історія' })
      await expect(history).toContainText('Пенсіонер')
      await expect(history).toContainText(comment)
    })

    test('8. Закрепить заметку в «Історії» — она в «Фокусе» сверху; «Відкріпити» — ушла; закреплённая заметка seed — в «Фокусе»', async () => {
      const seeded = await seedNoteDeal(SEED_NOTE_MARKS.pinned)
      await manager.goto(`/p/alpi/deals/${seeded}`)
      const focus = manager.getByRole('region', { name: 'Фокус' })
      await expect(focus.getByRole('list', { name: 'Закріплені нотатки' })).toContainText(
        SEED_NOTE_MARKS.pinned,
      )

      const text = `${TAG}: закріпити мене`
      await managerPost(`/v1/deals/${deal.id}/notes`, { text: `<p>${text}</p>` })
      await manager.goto(`/p/alpi/deals/${deal.id}`)
      await expect(focus.getByRole('list', { name: 'Закріплені нотатки' })).toHaveCount(0)
      const item = historyItem(manager, text)
      await item.getByRole('button', { name: 'Дії з нотаткою' }).click()
      await manager.getByRole('menuitem', { name: 'Закріпити' }).click()
      const pinned = focus.getByRole('list', { name: 'Закріплені нотатки' })
      await expect(pinned).toContainText(text)
      await expect(item.getByRole('img', { name: 'Закріплено' })).toBeVisible()
      // «Сверху»: закреплённые — над задачами «Фокуса».
      const pinnedBox = await pinned.boundingBox()
      const tasksBox = await focus.getByText('Немає запланованих задач').boundingBox()
      expect(pinnedBox?.y ?? Number.POSITIVE_INFINITY).toBeLessThan(tasksBox?.y ?? 0)

      await item.getByRole('button', { name: 'Дії з нотаткою' }).click()
      await manager.getByRole('menuitem', { name: 'Відкріпити' }).click()
      await expect(focus.getByRole('list', { name: 'Закріплені нотатки' })).toHaveCount(0)
      await expect(item.getByRole('img', { name: 'Закріплено' })).toHaveCount(0)
    })

    test('9. «+» в шапке и клавиши D, A, O открывают окна сделки, задачи, организации; в поле ввода буквы печатаются', async () => {
      await manager.goto(`/p/alpi/deals?pipeline=${pipelineId}`)
      await waitForBoard(manager)
      const plus = manager.getByRole('banner').getByRole('button', { name: 'Швидке додавання' })
      await plus.click()
      await manager
        .getByRole('menu', { name: 'Швидке додавання' })
        .getByRole('menuitem', { name: /^Угода/ })
        .click()
      const dealDialog = manager.getByRole('dialog', { name: 'Нова угода' })
      await expect(dealDialog).toBeVisible()
      await manager.keyboard.press('Escape')
      await expect(dealDialog).toBeHidden()

      for (const [key, title] of [
        ['d', 'Нова угода'],
        ['a', 'Нова задача'],
        ['o', 'Нова організація'],
      ] as const) {
        await manager.locator('body').press(key)
        const dialog = manager.getByRole('dialog', { name: title })
        await expect(dialog, `клавиша ${key}`).toBeVisible()
        await manager.keyboard.press('Escape')
        await expect(dialog).toBeHidden()
      }

      // В поле ввода буквы — текст, окна не открываются.
      const search = manager.getByRole('combobox', { name: 'Швидкий пошук' })
      await search.click()
      await manager.keyboard.type('dapon')
      await expect(search).toHaveValue('dapon')
      await expect(manager.locator('dialog[open]')).toHaveCount(0)
      await search.fill('')
    })

    test('10. Список сделок: наведение на сумму — карандаш, сумма меняется в ячейке', async () => {
      await manager.goto('/p/alpi/deals/list')
      await resetFilter(manager)
      await applyFilter(manager, [
        { field: 'Назва', op: 'містить', value: `${TAG}: угода`, kind: 'text' },
      ])
      const row = manager.locator('table.list-table tbody tr').filter({ hasText: deal.title })
      await expect(row).toHaveCount(1)
      const pencil = row.getByRole('button', { name: 'Змінити «Сума»' })
      // Фильтр `has` ищет внутренний локатор от ячейки, поэтому — от страницы, не от строки.
      const amountCell = row
        .locator('td')
        .filter({ has: manager.getByRole('button', { name: 'Змінити «Сума»' }) })
      await amountCell.hover()
      await expect(pencil).toBeVisible()
      await expect(pencil).toHaveCSS('opacity', '1')
      await pencil.click()
      const input = row.locator('form.list-cell--editing input')
      await input.fill('12500')
      await input.press('Enter')
      await expect(row).toContainText(/12\s500\s€/)
      const saved = await json<{ amount: number }>(
        await manager.request.get(`/api/v1/deals/${deal.id}`, { headers: headers() }),
      )
      expect(Number(saved.amount)).toBe(12_500)
    })

    /** Чипы типов задач экрана «Задачі» (список и календарь), без «Усі» и «Інші типи». */
    const chipsOf = (page: Page) =>
      page.getByRole('group', { name: 'Типи задач' }).locator('button.task-type-chip[aria-pressed]')
    const chipNames = (page: Page, pressed = false) =>
      chipsOf(page).evaluateAll(
        (items, only) =>
          items
            .filter((item) => !only || item.getAttribute('aria-pressed') === 'true')
            .map((item) => item.getAttribute('aria-label') ?? ''),
        pressed,
      )
    /** Нажать чипы `names` и дождаться отметки. */
    async function pressChips(page: Page, names: string[]) {
      for (const name of names) {
        const chip = chipsOf(page).and(page.locator(`[aria-label="${name}"]`))
        await chip.click()
        await expect(chip).toHaveAttribute('aria-pressed', 'true')
      }
    }

    test('12. Задачи: «+ Задача»; два чипа типов отбирают список; телефон и email контакта в колонках; просроченные красным; в календаре те же чипы', async () => {
      await manager.goto('/p/alpi/tasks')
      await expect(chipsOf(manager).first()).toBeVisible()
      const picked = (await chipNames(manager)).slice(0, 2)
      const typeId = types.find((t) => t.name === picked[0])?.id
      if (picked.length < 2 || !typeId) throw new Error(`нет двух чипов типов: ${picked}`)

      // Просроченная задача менеджера первого типа — у контакта с телефоном и email.
      const phone = `+38067${String(Date.now()).slice(-7)}`
      const email = `${TAG.toLowerCase()}@example.com`
      const contact = await managerPost<{ id: string }>('/v1/contacts', {
        firstName: 'Задачний',
        lastName: TAG,
        phones: [phone],
        emails: [email],
      })
      const subject = `${TAG}: прострочений дзвінок`
      await managerPost('/v1/tasks', {
        ownerId: managerId,
        typeId,
        subject,
        startDate: addDays(localDate(new Date()), -1),
        contactIds: [contact.id],
      })
      await manager.reload()

      await manager.getByRole('button', { name: 'Нова задача' }).click()
      const dialog = manager.getByRole('dialog', { name: 'Нова задача' })
      await expect(dialog).toBeVisible()
      await manager.keyboard.press('Escape')
      await expect(dialog).toBeHidden()

      const row = manager.locator(`tr[data-subject="${subject}"]`)
      await expect(row).toBeVisible()
      await expect(row.locator('a[href^="tel:"]')).toBeVisible()
      await expect(row.locator(`a[href="mailto:${email}"]`)).toBeVisible()
      await expect(row).toHaveClass(/tasks-row--overdue/)
      const [color, danger] = await row.locator('.tasks-subject').evaluate((element) => {
        const probe = document.createElement('span')
        probe.style.color = 'var(--danger)'
        element.append(probe)
        const want = getComputedStyle(probe).color
        probe.remove()
        return [getComputedStyle(element).color, want]
      })
      expect(color).toBe(danger)
      const heads = await manager.locator('table.list-table thead th').allTextContents()
      expect(heads.map((h) => h.replace(/[↕↑↓]/g, '').trim())).toEqual(
        expect.arrayContaining(['Телефон контакту', 'Email контакту']),
      )

      // Два чипа: список — только задачи этих двух типов.
      await pressChips(manager, picked)
      await expect(row).toBeVisible()
      await expect
        .poll(async () => (await columnValues(manager, 'Тип')).filter((t) => !picked.includes(t)))
        .toEqual([])

      // В календаре — тот же ряд чипов.
      await manager.goto('/p/alpi/tasks/calendar')
      await expect(chipsOf(manager).first()).toBeVisible()
      expect((await chipNames(manager)).slice(0, 2)).toEqual(picked)
    })

    // Выбор чипов — один на список и календарь и запоминается (тикет crm-pipedrive-look/67): тест 12
    // в этой же вкладке оставил два чипа выбранными, поэтому сначала «Усі».
    test('12а. Выбор чипов в списке — тот же в календаре и после перезагрузки', async () => {
      await manager.goto('/p/alpi/tasks')
      await expect(chipsOf(manager).first()).toBeVisible()
      const all = manager
        .getByRole('group', { name: 'Типи задач' })
        .getByRole('button', { name: 'Усі', exact: true })
      await all.click()
      await expect(all).toHaveAttribute('aria-pressed', 'true')
      expect(await chipNames(manager, true)).toEqual([])
      const picked = (await chipNames(manager)).slice(0, 2)
      await pressChips(manager, picked)
      await manager
        .getByRole('navigation', { name: 'Вигляд' })
        .getByRole('link', { name: 'Календар' })
        .click()
      await expect(manager).toHaveURL(/\/tasks\/calendar/)
      await expect(chipsOf(manager).first()).toBeVisible()
      await expect.poll(() => chipNames(manager, true)).toEqual(picked)

      await manager.reload()
      await expect(chipsOf(manager).first()).toBeVisible()
      await expect.poll(() => chipNames(manager, true)).toEqual(picked)
    })

    test('14. Заметка с жирным словом, списком и ссылкой — форматированная, ссылка в новой вкладке; <script> из буфера — нет; заметка seed — форматированная', async () => {
      await manager.goto(`/p/alpi/deals/${deal.id}`)
      const { form, editor } = noteForm(manager)
      await editor.click()
      await form.getByRole('button', { name: 'Жирний' }).click()
      await manager.keyboard.type('Важливо')
      await form.getByRole('button', { name: 'Жирний' }).click()
      await manager.keyboard.type(`: ${TAG} бриф `)
      await form.getByRole('button', { name: 'Посилання' }).click()
      await form.getByLabel('Адреса посилання').fill('https://example.com/brief')
      await form.getByLabel('Адреса посилання').press('Enter')
      await editor.press('End')
      await editor.press('Enter')
      await form.getByRole('button', { name: 'Маркований список' }).click()
      await manager.keyboard.type('договір')
      await manager.keyboard.press('Enter')
      await manager.keyboard.type('рахунок')
      await form.getByRole('button', { name: 'Зберегти нотатку' }).click()

      const note = historyItem(manager, `${TAG} бриф`).locator('.timeline__note')
      await expect(note.locator('b, strong')).toHaveText(/^\u200b?Важливо\u200b?$/)
      await expect(note.locator('ul > li')).toHaveText(['договір', 'рахунок'])
      const link = note.getByRole('link', { name: 'https://example.com/brief' })
      await expect(link).toHaveAttribute('href', 'https://example.com/brief')
      await expect(link).toHaveAttribute('target', '_blank')
      await expect(link).toHaveAttribute('rel', /noopener/)

      // Вставка из буфера с <script> и обработчиком: в заметке их нет, ничего не выполнилось.
      await paste(editor, {
        html: `<p>Вставлено ${TAG}</p><script>window.__pasted = 1</script><img src="x" onerror="window.__pasted = 2">`,
        text: `Вставлено ${TAG}`,
      })
      await form.getByRole('button', { name: 'Зберегти нотатку' }).click()
      const pasted = historyItem(manager, `Вставлено ${TAG}`)
      await expect(pasted).toBeVisible()
      await expect(pasted.locator('script, img')).toHaveCount(0)
      expect(
        await manager.evaluate(() => (window as { __pasted?: number }).__pasted),
      ).toBeUndefined()

      const seeded = await seedNoteDeal(SEED_NOTE_MARKS.formatted)
      await manager.goto(`/p/alpi/deals/${seeded}`)
      const seedNote = historyItem(manager, SEED_NOTE_MARKS.formatted).locator('.timeline__note')
      await expect(seedNote.locator('b')).not.toHaveCount(0)
      expect(await seedNote.locator('ul > li').count()).toBeGreaterThan(1)
      await expect(seedNote.getByRole('link')).toHaveAttribute('target', '_blank')
    })

    test('15. «Власник» контакта и организации: смена на месте, колонка «Власник» в списке, фильтр «Власник = Я»', async () => {
      // Контакт без владельца — менеджер становится владельцем в карточке.
      const lastName = `${TAG}-власник`
      const contact = await managerPost<{ id: string }>('/v1/contacts', {
        firstName: 'Нічий',
        lastName,
        ownerId: null,
      })
      await manager.goto(`/p/alpi/contacts/${contact.id}`)
      await manager.getByRole('button', { name: 'Власник: — — змінити' }).click()
      await manager.getByRole('menuitem', { name: managerName, exact: true }).click()
      await expect(
        manager.getByRole('button', { name: `Власник: ${managerName} — змінити` }),
      ).toBeVisible()

      await manager.goto('/p/alpi/contacts')
      await resetFilter(manager)
      await applyFilter(manager, [{ field: 'Власник', op: 'дорівнює', value: 'Я', kind: 'choice' }])
      // Свои контакты seed и новый: у всех — он владелец.
      await expect.poll(() => listCount(manager)).toBeGreaterThan(1)
      expect(new Set(await columnValues(manager, 'Власник'))).toEqual(new Set([managerName]))
      await expect(manager.locator('table.list-table tbody')).toContainText(lastName)

      // То же у организации.
      const orgName = `${TAG}: організація`
      const organization = await managerPost<{ id: string }>('/v1/organizations', {
        name: orgName,
        ownerId: null,
      })
      await manager.goto(`/p/alpi/organizations/${organization.id}`)
      await manager.getByRole('button', { name: 'Власник: — — змінити' }).click()
      await manager.getByRole('menuitem', { name: managerName, exact: true }).click()
      await expect(
        manager.getByRole('button', { name: `Власник: ${managerName} — змінити` }),
      ).toBeVisible()
      await manager.goto('/p/alpi/organizations')
      await resetFilter(manager)
      await applyFilter(manager, [{ field: 'Власник', op: 'дорівнює', value: 'Я', kind: 'choice' }])
      await expect(manager.locator('table.list-table tbody')).toContainText(orgName)
      expect(new Set(await columnValues(manager, 'Власник'))).toEqual(new Set([managerName]))
    })

    test('16. Картинка из буфера — превью в «Історії», нажатие открывает файл; внешняя ссылка на картинку — без превью и без запроса наружу', async () => {
      const outside: string[] = []
      manager.on('request', (request) => {
        const { hostname } = new URL(request.url())
        if (hostname.endsWith('.invalid')) outside.push(request.url())
      })
      await manager.goto(`/p/alpi/deals/${deal.id}`)
      const { form, editor } = noteForm(manager)

      const png = stripedPng(48, 32, [37, 99, 235], [250, 204, 21]).toString('base64')
      await editor.click()
      await manager.keyboard.type(`Скрин ${TAG}`)
      await paste(editor, { png: { name: 'знімок.png', base64: png } })
      await expect(editor.locator('img')).toHaveCount(1)
      await form.getByRole('button', { name: 'Зберегти нотатку' }).click()
      const withImage = historyItem(manager, `Скрин ${TAG}`)
      const open = withImage.getByRole('link', { name: /^Відкрити зображення/ })
      await expect(open).toHaveAttribute('href', /^blob:/)
      await expect(open).toHaveAttribute('target', '_blank')
      await expect
        .poll(() => open.locator('img').evaluate((img) => (img as HTMLImageElement).naturalWidth))
        .toBe(48)
      const [tab] = await Promise.all([managerContext.waitForEvent('page'), open.click()])
      await tab.waitForLoadState()
      expect(tab.url()).toMatch(/^blob:/)
      await tab.close()
      await manager.bringToFront()

      await paste(editor, {
        html: `<p>Зовнішня картинка ${TAG}</p><p><img src="https://images.pipedrive-look.invalid/cat.png" alt="кіт"></p>`,
      })
      await form.getByRole('button', { name: 'Зберегти нотатку' }).click()
      const external = historyItem(manager, `Зовнішня картинка ${TAG}`)
      await expect(external).toBeVisible()
      await expect(external.locator('img')).toHaveCount(0)
      await manager.reload()
      await expect(historyItem(manager, `Зовнішня картинка ${TAG}`)).toBeVisible()
      expect(outside).toEqual([])

      // Заметка seed с картинкой из файла сделки — превью того же вида.
      await manager.goto(`/p/alpi/deals/${await seedNoteDeal(SEED_NOTE_MARKS.image)}`)
      const seedImage = historyItem(manager, SEED_NOTE_MARKS.image).getByRole('link', {
        name: 'Відкрити зображення «схема-підключення.png» в новій вкладці',
      })
      await expect(seedImage).toHaveAttribute('href', /^blob:/)
      await expect
        .poll(() =>
          seedImage.locator('img').evaluate((img) => (img as HTMLImageElement).naturalWidth),
        )
        .toBe(320)
    })

    test("Окна «Об'єднати з…» контакта и сделки, 1440 и 390 px: пять строк найденного видны сразу, выделенная стрелкой — целиком (тикет crm-pipedrive-look/81)", async () => {
      const text = `${TAG} злиття`
      const ids: string[] = []
      for (let i = 1; i <= 8; i++) ids.push((await newDeal(`${text} ${i}`)).id)
      const query = new URLSearchParams({ q: text, limit: '10' })
      const contacts = await json<{ id: string }[]>(
        await manager.request.get(`/api/v1/contacts?${query}`, { headers: headers() }),
      )
      expect(contacts.length).toBeGreaterThanOrEqual(8)

      // Видимость — в браузере: ratio считает и то, что обрезало тело окна. Не 1 — из-за
      // дробных пикселей.
      const seen = (row: Locator) => expect(row).toBeInViewport({ ratio: 0.98 })
      const windows = [
        [`/p/alpi/contacts/${contacts[0]?.id}`, 'Інші дії з контактом', "Об'єднати контакти"],
        [`/p/alpi/deals/${ids[0]}`, 'Інші дії з угодою', "Об'єднати угоди"],
      ] as const
      const wide = manager.viewportSize() ?? { width: 1440, height: 900 }
      try {
        for (const viewport of [wide, { width: 390, height: 844 }]) {
          await manager.setViewportSize(viewport)
          for (const [address, menu, title] of windows) {
            await manager.goto(address)
            await manager.getByRole('button', { name: menu }).click()
            await manager.getByRole('menuitem', { name: "Об'єднати з…" }).click()
            const dialog = manager.getByRole('dialog', { name: title })
            await dialog.getByRole('combobox').fill(text)
            const rows = dialog.getByRole('option')
            // Поиск нечёткий: строк не меньше семи, прочие сделки сценария — ниже.
            await expect(rows.nth(6)).toBeAttached()
            for (let i = 0; i < 5; i++) await seen(rows.nth(i))
            const steps = [
              ...[0, 1, 2, 3, 4, 5, 6].map((row) => ['ArrowDown', row] as const),
              ...[5, 4, 3, 2, 1, 0].map((row) => ['ArrowUp', row] as const),
            ]
            for (const [key, row] of steps) {
              await manager.keyboard.press(key)
              await expect(rows.nth(row)).toHaveAttribute('aria-selected', 'true')
              await seen(rows.nth(row))
            }
          }
        }
      } finally {
        await manager.setViewportSize(wide)
      }
    })

    test('«Новий контакт», поиск организации: тело окна не прыгает на буквах, «+ Email» при открытом списке срабатывает с первого раза — мышью и касанием (тикет crm-pipedrive-look/81)', async ({
      browser,
      baseURL,
    }) => {
      const text = `Орг ${randomBytes(3).toString('hex')}`
      for (let i = 1; i <= 6; i++) {
        await json(
          await admin.request.post('/api/v1/organizations', {
            headers: headers(),
            data: { name: `${text} ${i}` },
          }),
          201,
        )
      }
      for (const touch of [false, true]) {
        const context = await browser.newContext({
          ...(baseURL ? { baseURL } : {}),
          locale: 'uk-UA',
          storageState: await managerContext.storageState(),
          viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 },
          hasTouch: touch,
        })
        try {
          const page = await context.newPage()
          // Ответ сервера идёт дольше, чем человек набирает букву.
          await page.route(/\/v1\/organizations\?/, async (route) => {
            await new Promise((done) => setTimeout(done, 250))
            await route.continue()
          })
          await page.goto('/p/alpi/tasks')
          await expect(page.getByRole('heading', { name: 'Задачі', level: 1 })).toBeVisible()
          // Клавиша действует, когда кнопка «+» с правами роли уже на экране.
          await expect(
            page.getByRole('banner').getByRole('button', { name: 'Швидке додавання' }),
          ).toBeVisible()
          await page.locator('body').press('p')
          const dialog = page.getByRole('dialog', { name: 'Новий контакт' })
          const field = dialog.getByRole('combobox', { name: 'Знайти організацію' })
          await expect(field).toBeVisible()
          await field.focus()
          await page.keyboard.type(text.slice(0, 1))
          const rows = dialog.getByRole('listbox').getByRole('option')
          await expect(rows.first()).toBeInViewport()

          // Прокрутка тела в каждом кадре, пока печатают дальше.
          const body = dialog.locator('.ui-dialog__body')
          await body.evaluate((element) => {
            const tops: number[] = []
            Object.assign(window, { tops })
            const frame = () => {
              tops.push(Math.round(element.scrollTop))
              requestAnimationFrame(frame)
            }
            frame()
          })
          for (const letter of text.slice(1)) {
            await page.keyboard.type(letter)
            await page.waitForTimeout(350)
          }
          await expect(rows.filter({ hasText: text })).not.toHaveCount(0)
          await expect(rows.nth(5)).toBeInViewport({ ratio: 0.98 })
          const tops = await page.evaluate(() => (window as unknown as { tops: number[] }).tops)
          expect.soft([...new Set(tops)]).toHaveLength(1)

          const emails = dialog.locator('input[type="email"]')
          await expect(emails).toHaveCount(1)
          const add = dialog.getByRole('button', { name: '+ Email' })
          await expect(add).toBeInViewport({ ratio: 0.5 })
          const box = await add.boundingBox()
          if (!box) throw new Error('«+ Email» не видна')
          const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
          if (touch) await page.touchscreen.tap(x, y)
          else {
            await page.mouse.move(x, y)
            await page.mouse.down()
            await page.waitForTimeout(80)
            await page.mouse.up()
          }
          await expect(emails).toHaveCount(2)
          await expect(dialog.getByRole('listbox')).toHaveCount(0)
        } finally {
          await context.close()
        }
      }
    })
  })
