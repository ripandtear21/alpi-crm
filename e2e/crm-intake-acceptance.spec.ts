import { randomBytes } from 'node:crypto'
import { type APIResponse, type BrowserContext, test as base, type Page } from '@playwright/test'
import {
  type FakePerson,
  fakePerson,
  type RegistrationBody,
  type TestSource,
  testSource,
} from '../apps/api/src/acceptance/intake-source.ts'
import { expect, newContext, signIn } from './support/app.ts'
import { type StackInfo, seedUser } from './support/env.ts'
import { startStack } from './support/stack-process.ts'

// Экраны сценария приёмки эпика crm-intake (.scratch/crm-intake/spec.md, «Приёмка владельцем»;
// тикет crm-intake/11) на данных pnpm seed: источник и ключ один раз (шаг 1), журнал источника с
// приёмом и повтором (шаг 3), регистрации и просмотр вебинара в карточке сделки (шаги 4–5),
// «Дублі» и объединение группы seed «один телефон в разной записи» (шаг 7), окно слияния
// контактов с открытыми сделками в одной воронке и откат (шаги 8–9). Сценарий целиком, все 11 шагов, — в
// apps/api/src/acceptance/crm-intake.acceptance.test.ts.
// Своя база: стенд поднимается здесь. Регистрации шлёт тестовый источник того сценария — HTTP,
// как n8n, ключом, скопированным с экрана, через прокси стенда (`<адрес>/api/intake/…`).
// Все данные, кроме пользователей, воронок и готовых дублей seed, — выдуманные.

const ADMIN = 'seed.admin@example.com'
const SOURCE_NAME = 'Вебінар (тест)'
const PIPELINE = 'ALPI'
const FORM = 'Реєстрація на вебінар'
const WEBINAR = 'Вебінар «Старт» (тест)'

const test = base.extend<object, { crmIntakeStack: StackInfo }>({
  crmIntakeStack: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright требует деструктуризацию первого аргумента фикстуры
    async ({}, use) => {
      const stack = await startStack('test-results/stack-crm-intake.log')
      try {
        await use(stack.info)
      } finally {
        await stack.stop()
      }
    },
    { scope: 'worker', timeout: 240_000 },
  ],
  baseURL: async ({ crmIntakeStack }, use) => {
    await use(crmIntakeStack.baseURL)
  },
})

async function json<T>(response: APIResponse, status = 200): Promise<T> {
  expect(response.status(), await response.text()).toBe(status)
  return (await response.json()) as T
}

/** Группа экрана «Дублі» в ответе API (apps/api/src/duplicates/routes.ts). */
interface DuplicateGroup {
  recordIds: string[]
  reasons: string[]
  records: { id: string; firstName: string; lastName: string | null }[]
}

test.describe
  .serial('Приёмка владельца: приём регистраций, дубли, слияние с откатом', () => {
    let context: BrowserContext
    let page: Page
    let baseURL: string
    let projectId = ''
    let n8n: TestSource
    let person: FakePerson
    let first: RegistrationBody
    let dealId = ''

    const headers = () => ({ 'X-Project-Id': projectId })
    const tag = () => randomBytes(2).toString('hex')

    function registrationOf(who: FakePerson): RegistrationBody {
      return {
        event_id: `e2e-${randomBytes(4).toString('hex')}`,
        name: who.name,
        // 070 — код тестовых номеров: без кода страны это номер неизвестной страны (crm-intake/15).
        phone: who.phoneRaw,
        dial_code: '+380',
        email: who.email,
        form: FORM,
        webinar: WEBINAR,
        plan_name: 'Базовий',
        utm_source: 'facebook',
        utm_campaign: 'start-test',
      }
    }

    async function registered(body: RegistrationBody, status = 201) {
      const answer = await n8n.register(body)
      expect(answer.status, JSON.stringify(answer.body)).toBe(status)
      return answer.body as { registration_id: string; contact_id: string; deal_id: string }
    }

    const sourceCard = () => page.getByRole('article', { name: SOURCE_NAME })

    test.beforeAll(async ({ browser, crmIntakeStack }) => {
      baseURL = crmIntakeStack.baseURL
      context = await newContext(browser, baseURL)
      page = await context.newPage()
      await signIn(page, seedUser(ADMIN, crmIntakeStack))
      const projects = await json<{ id: string; code: string }[]>(
        await page.request.get('/api/projects'),
      )
      projectId = projects.find((p) => p.code === 'alpi')?.id ?? ''
      expect(projectId).not.toBe('')
    })

    test.afterAll(async () => {
      await context?.close()
    })

    test('1. Администратор создаёт источник «Вебінар (тест)» с воронкой ALPI; ключ показан один раз', async () => {
      await page.goto('/p/alpi/settings/intake-sources')
      await page.getByRole('button', { name: 'Створити джерело' }).click()
      const dialog = page.getByRole('dialog', { name: 'Нове джерело' })
      await dialog.getByRole('textbox', { name: /Назва/ }).fill(SOURCE_NAME)
      await dialog.getByRole('combobox', { name: /Воронка/ }).selectOption({ label: PIPELINE })
      await dialog.getByRole('button', { name: 'Створити' }).click()

      const keyDialog = page.getByRole('dialog', { name: `Ключ джерела «${SOURCE_NAME}»` })
      await expect(keyDialog).toContainText('його більше не буде показано')
      const key = await keyDialog.getByRole('textbox', { name: 'Ключ джерела' }).inputValue()
      expect(key).toMatch(/^alpi_src_/)
      await keyDialog.getByRole('button', { name: 'Готово' }).click()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expect(sourceCard()).toContainText('увімкнене')
      await expect(sourceCard()).toContainText(key.slice(0, 12))
      expect(await page.content()).not.toContain(key)
      await page.reload()
      await expect(sourceCard()).toBeVisible()
      expect(await page.content()).not.toContain(key)
      // Администратор вписывает ключ в автоматизацию.
      n8n = testSource(`${baseURL}/api`, key)
    })

    test('2–3. Регистрация — 201, тот же запрос — 200 с теми же id; в журнале источника приём и повтор', async () => {
      person = fakePerson(`Олена Приймальна ${tag()}`)
      first = registrationOf(person)
      const answer = await registered(first)
      dealId = answer.deal_id
      expect(await registered(first, 200)).toMatchObject({
        registration_id: answer.registration_id,
        contact_id: answer.contact_id,
        deal_id: answer.deal_id,
      })

      await sourceCard().getByRole('button', { name: 'Журнал вхідних' }).click()
      const log = sourceCard().getByRole('region', { name: 'Журнал вхідних' })
      await expect(log.getByRole('listitem', { name: /· прийнято$/ })).toHaveCount(1)
      await expect(log.getByRole('listitem', { name: /· повтор$/ })).toHaveCount(1)
      await expect(log.getByRole('listitem', { name: /· прийнято$/ })).toContainText('код 201')
      await expect(log.getByRole('listitem', { name: /· повтор$/ })).toContainText('код 200')
    })

    test('4–5. Регистрации в карточке сделки: две, новые сверху; у последней — просмотр вебинара', async () => {
      await registered({ ...registrationOf(person), form: 'Повторна реєстрація' })
      const view = await n8n.view({
        event_id: `e2e-view-${randomBytes(4).toString('hex')}`,
        phone: person.phone,
        webinar: WEBINAR,
        started_at: new Date(Date.now() - 90 * 60_000).toISOString(),
        finished_at: new Date(Date.now() - 20 * 60_000).toISOString(),
        minutes: 64,
      })
      expect(view.status, JSON.stringify(view.body)).toBe(200)
      expect(view.body).toMatchObject({ matched: true })

      await page.goto(`/p/alpi/deals/${dealId}`)
      const list = page.getByRole('list', { name: 'Реєстрації' })
      const items = list.getByRole('listitem')
      await expect(items).toHaveCount(2)
      await expect(items.nth(0)).toContainText('Повторна реєстрація')
      await expect(items.nth(1)).toContainText(FORM)
      await expect(items.nth(0)).toContainText(SOURCE_NAME)
      await items.nth(0).getByText('Усі дані').click()
      await expect(items.nth(0)).toContainText('Перегляд вебінару')
      await expect(items.nth(0)).toContainText('Почав дивитися')
      await expect(items.nth(0)).toContainText('Вийшов')
      await expect(items.nth(0)).toContainText('Хвилин переглянуто')
      await expect(items.nth(0)).toContainText('64')
    })

    test("7. «Дублі»: группа из двух контактов с одним телефоном объединена; второй по ссылке — «об'єднано з…»", async () => {
      const groups = await json<{ data: DuplicateGroup[] }>(
        await page.request.get('/api/v1/duplicates?type=contact&limit=200', {
          headers: headers(),
        }),
      )
      const group = groups.data.find(
        (g) => g.recordIds.length === 2 && g.reasons.length === 1 && g.reasons[0] === 'phone',
      )
      expect(group, 'в seed нет группы dup-phone').toBeDefined()
      const [survivor, merged] = group?.records ?? []
      const nameOf = (r: DuplicateGroup['records'][number] | undefined) =>
        [r?.firstName, r?.lastName].filter(Boolean).join(' ')

      await page.goto('/p/alpi/duplicates')
      const card = page
        .getByRole('article', { name: 'Група схожих записів: 2' })
        .filter({ hasText: nameOf(survivor) })
        .filter({ hasText: nameOf(merged) })
      await expect(card).toContainText('Однаковий телефон')
      await card.getByRole('button', { name: "Об'єднати" }).click()
      const dialog = page.getByRole('dialog', { name: "Об'єднати записи" })
      await dialog.getByRole('radio', { name: new RegExp(nameOf(survivor)) }).check()
      await expect(dialog).toContainText(`Із «${nameOf(merged)}» перейде:`)
      await dialog.getByRole('button', { name: "Об'єднати (1)" }).click()
      await expect(dialog).toContainText(`«${nameOf(merged)}» об'єднано в «${nameOf(survivor)}».`)
      await dialog.getByText('Закрити', { exact: true }).click()
      await expect(card).toHaveCount(0)

      await page.goto(`/p/alpi/contacts/${merged?.id}`)
      await expect(page.getByRole('heading', { name: "Контакт об'єднано" })).toBeVisible()
      await expect(page.getByText("Цей контакт об'єднано з контактом")).toBeVisible()
      await expect(page.getByRole('link', { name: nameOf(survivor) })).toBeVisible()
    })

    test('8–9. Окно слияния контактов с открытыми сделками в одной воронке: пара выбрана — после одна открытая сделка; откат возвращает оба контакта и обе сделки, заметка остаётся', async () => {
      const c = await registered(registrationOf(fakePerson(`Христина Основна ${tag()}`)))
      const dPerson = fakePerson(`Дарина Друга ${tag()}`)
      const d = await registered(registrationOf(dPerson))

      await page.goto(`/p/alpi/contacts/${c.contact_id}`)
      // «Об'єднати з…» — в меню «⋯» шапки контакта (тикет crm-pipedrive-look/56).
      await page.getByRole('button', { name: 'Інші дії з контактом' }).click()
      await page.getByRole('menuitem', { name: "Об'єднати з…" }).click()
      const dialog = page.getByRole('dialog', { name: "Об'єднати контакти" })
      await dialog.getByRole('combobox', { name: "З яким контактом об'єднати" }).fill(dPerson.name)
      await dialog.getByRole('option', { name: new RegExp(dPerson.name) }).click()
      const pairs = dialog.getByRole('region', { name: 'Відкриті угоди в одній воронці' })
      await expect(pairs).toContainText(`Воронка «${PIPELINE}»`)
      // По умолчанию обе сделки остаются открытыми (тикет crm-deals/17): пару выбирает человек.
      const choice = pairs.getByRole('combobox', { name: /^Що зробити з угодою/ })
      await expect(choice).toHaveValue('')
      // Точное совпадение: «буде приховано» есть и в пояснении над списком.
      const hides = pairs.getByText('Буде приховано', { exact: true })
      await expect(hides).toHaveCount(0)
      await choice.selectOption(c.deal_id ?? '')
      await expect(hides).toHaveCount(1)
      await expect(pairs.getByRole('button', { name: /^Поміняти/ })).toBeVisible()
      await dialog.getByRole('button', { name: "Об'єднати", exact: true }).click()
      await expect(page.getByRole('dialog')).toHaveCount(0)

      const hidden = await page.request.get(`/api/v1/contacts/${d.contact_id}`, {
        headers: headers(),
      })
      expect(hidden.status()).toBe(404)
      expect(await hidden.json()).toMatchObject({ code: 'CONTACT_MERGED' })
      const mergedDeal = await page.request.get(`/api/v1/deals/${d.deal_id}`, {
        headers: headers(),
      })
      expect(mergedDeal.status()).toBe(404)
      expect(await mergedDeal.json()).toMatchObject({
        code: 'DEAL_MERGED',
        details: { merged_into_id: c.deal_id },
      })

      // Заметка оставшемуся после слияния — после отката она остаётся у него.
      const note = await json<{ id: string }>(
        await page.request.post(`/api/v1/contacts/${c.contact_id}/notes`, {
          headers: headers(),
          data: { text: "Додано після об'єднання (тест)." },
        }),
        201,
      )

      await page.reload()
      const merges = page.getByRole('region', { name: "Об'єднання", exact: true })
      await expect(merges).toContainText(dPerson.name)
      await merges.getByRole('button', { name: "Скасувати об'єднання" }).click()
      const undo = page.getByRole('dialog', { name: "Скасувати об'єднання?" })
      await undo.getByRole('button', { name: "Скасувати об'єднання" }).click()
      const done = page.getByRole('dialog', { name: "Об'єднання скасовано" })
      await expect(done).toContainText(`Контакт «${dPerson.name}» знову доступний.`)
      await done.getByText('Закрити', { exact: true }).click()

      for (const path of [
        `/api/v1/contacts/${d.contact_id}`,
        `/api/v1/deals/${d.deal_id}`,
        `/api/v1/deals/${c.deal_id}`,
      ]) {
        expect((await page.request.get(path, { headers: headers() })).status(), path).toBe(200)
      }
      const notes = await json<{ data: { id: string }[] }>(
        await page.request.get(`/api/v1/contacts/${c.contact_id}/notes`, { headers: headers() }),
      )
      expect(notes.data.map((n) => n.id)).toContain(note.id)
    })
  })
