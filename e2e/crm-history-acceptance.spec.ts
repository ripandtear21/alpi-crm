import { randomBytes } from 'node:crypto'
import { type APIResponse, type BrowserContext, test as base, type Page } from '@playwright/test'
import {
  type KeyAutomation,
  type KeyDeal,
  type KeyNote,
  keyAutomation,
} from '../apps/api/src/acceptance/history-automation.ts'
import { fakePerson, testSource } from '../apps/api/src/acceptance/intake-source.ts'
import { applyFilter, expect, listCount, newContext, signIn } from './support/app.ts'
import { type StackInfo, seedUser } from './support/env.ts'
import { startStack } from './support/stack-process.ts'

// Экраны сценария приёмки эпика crm-history (.scratch/crm-history/spec.md, «Приёмка
// владельцем»; тикеты crm-history/10 и 14) на данных pnpm seed: «Скасувати дію» в окне массовой
// операции, предпросмотр и отчёт отката (шаги 1–4), «Історія операцій» после отката (шаги 3, 6),
// откат изменений ключа за период на экране ключей API (шаги spec 7–8а — тест 9) и экран ключей
// у менеджера (шаг 10).
// Сценарий целиком, все 10 шагов с журналом и событиями, — в
// apps/api/src/acceptance/crm-history.acceptance.test.ts.
// Своя база: стенд поднимается здесь. Право «масові дії» роли seed «Менеджер» администратор
// даёт запросом API перед входом менеджера (у шаблона роли его нет). Сделки массовой операции
// менеджер создаёт запросами API с меткой прогона в названии; ручные правки шагов 2 и 8 —
// тоже запросами API. Запросы ключа шлёт тестовая автоматизация того сценария — HTTP, как n8n,
// через прокси стенда (`<адрес>/api/v1/…`). Все данные, кроме пользователей и воронки seed, —
// выдуманные.
// Заметки, которые ключ в тесте 9 переписывает и удаляет (шаг spec 7а), он пишет в beforeAll — до
// начала периода отката. Поле «З» окна периода — с точностью до минуты: тест 9 ставит в нём
// следующую минуту после этих заметок и, если она ещё не наступила, ждёт её.

const ADMIN = 'seed.admin@example.com'
/** Менеджеры seed с ролью «Менеджер» (seed.manager01 и 06 — тимлиды). */
const MANAGER = 'seed.manager02@example.com'
const BULK_SIZE = 20
const TAG = `Відкат-e2e-${randomBytes(3).toString('hex')}`
const KEY_NAME = 'Автоматизація відкату (e2e)'
const SECOND_KEY_NAME = 'Інша автоматизація (e2e)'
const SOURCE_NAME = 'Реєстрації відкату (e2e)'
const MINUTE = 60_000

/** Значение поля `datetime-local` по местному времени, с точностью до минуты (как на экране). */
function localInput(ms: number): string {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`
}

const test = base.extend<object, { crmHistoryStack: StackInfo }>({
  crmHistoryStack: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright требует деструктуризацию первого аргумента фикстуры
    async ({}, use) => {
      const stack = await startStack('test-results/stack-crm-history.log')
      try {
        await use(stack.info)
      } finally {
        await stack.stop()
      }
    },
    { scope: 'worker', timeout: 240_000 },
  ],
  baseURL: async ({ crmHistoryStack }, use) => {
    await use(crmHistoryStack.baseURL)
  },
})

async function json<T>(response: APIResponse, status = 200): Promise<T> {
  expect(response.status(), await response.text()).toBe(status)
  return (await response.json()) as T
}

interface Role {
  id: string
  templateKey: string | null
  permissions: { standalone: string[] }
}

test.describe
  .serial('Приёмка владельца: откат массовой операции и изменений ключа API', () => {
    let adminContext: BrowserContext
    let managerContext: BrowserContext
    let admin: Page
    let manager: Page
    let baseURL: string
    let projectId = ''
    let pipelineId = ''
    let stages: string[] = []
    let bulkDeals: string[] = []
    /** Воронка «Платформа (допродаж)» ALPI — воронка источника регистраций шага spec 7а. */
    let platformId = ''
    /** Тестовый ключ, сделка с его старыми заметками и сами заметки (до начала периода). */
    let n8n: KeyAutomation
    let notesDeal = ''
    let oldNotes: KeyNote[] = []
    /** Начало периода отката ключа: следующая минута после старых заметок. */
    let periodStart = 0

    const headers = () => ({ 'X-Project-Id': projectId })

    test.beforeAll(async ({ browser, crmHistoryStack }) => {
      baseURL = crmHistoryStack.baseURL
      adminContext = await newContext(browser, baseURL)
      admin = await adminContext.newPage()
      await signIn(admin, seedUser(ADMIN, crmHistoryStack))
      const projects = await json<{ id: string; code: string }[]>(
        await admin.request.get('/api/projects'),
      )
      projectId = projects.find((p) => p.code === 'alpi')?.id ?? ''
      expect(projectId).not.toBe('')
      const pipelines = await json<{ id: string; code: string; stages: { id: string }[] }[]>(
        await admin.request.get('/api/v1/pipelines', { headers: headers() }),
      )
      const alpi = pipelines.find((p) => p.code === 'alpi')
      pipelineId = alpi?.id ?? ''
      stages = alpi?.stages.map((s) => s.id) ?? []
      expect(stages.length).toBeGreaterThan(2)
      platformId = pipelines.find((p) => p.code === 'platform')?.id ?? ''
      expect(platformId).not.toBe('')

      // Администратор даёт роли «Менеджер» право «масові дії» — до входа менеджера.
      const roles = await json<Role[]>(
        await admin.request.get('/api/roles', { headers: headers() }),
      )
      const role = roles.find((r) => r.templateKey === 'manager')
      if (!role) throw new Error('в seed нет роли «Менеджер»')
      await json(
        await admin.request.put(`/api/roles/${role.id}`, {
          headers: headers(),
          data: {
            permissions: {
              ...role.permissions,
              standalone: [...role.permissions.standalone, 'bulk_operations'],
            },
          },
        }),
      )

      managerContext = await newContext(browser, baseURL)
      manager = await managerContext.newPage()
      await signIn(manager, seedUser(MANAGER, crmHistoryStack))
      // 20 выдуманных сделок менеджера с меткой прогона: фильтр по метке выберет ровно их.
      bulkDeals = []
      for (let i = 1; i <= BULK_SIZE; i++) {
        const deal = await json<KeyDeal>(
          await manager.request.post('/api/v1/deals', {
            headers: headers(),
            data: {
              title: `${TAG}: угода ${i}`,
              pipelineId,
              contact: { firstName: 'Клієнт', lastName: `Відкатний ${TAG} ${i}` },
            },
          }),
          201,
        )
        bulkDeals.push(deal.id)
      }

      // Тестовый ключ и его четыре заметки к своей сделке администратора — до начала периода
      // отката (шаг spec 7а: «своих заметок, созданных до начала периода»).
      const keyRoles = await json<Role[]>(
        await admin.request.get('/api/roles', { headers: headers() }),
      )
      const created = await json<{ key: { id: string }; secret: string }>(
        await admin.request.post('/api/v1/api-keys', {
          headers: headers(),
          data: { name: KEY_NAME, roleId: keyRoles.find((r) => r.templateKey === 'head')?.id },
        }),
        201,
      )
      n8n = keyAutomation(`${baseURL}/api`, created.secret)
      notesDeal = (
        await json<KeyDeal>(
          await admin.request.post('/api/v1/deals', {
            headers: headers(),
            data: {
              title: `${TAG}: угода з нотатками ключа`,
              pipelineId,
              contact: { firstName: 'Клієнт', lastName: `Нотатки ${TAG}` },
            },
          }),
          201,
        )
      ).id
      oldNotes = []
      for (let i = 1; i <= 4; i++) {
        const note = await n8n.addNote(notesDeal, `${TAG}: стара нотатка ${i}`)
        expect(note.status, JSON.stringify(note.body)).toBe(201)
        oldNotes.push(note.body as KeyNote)
      }
      periodStart = (Math.floor(Date.now() / MINUTE) + 1) * MINUTE
    })

    test.afterAll(async () => {
      await managerContext?.close()
      await adminContext?.close()
    })

    test('1–4. Массовый архив 20 сделок, «Скасувати дію» в окне операции: предпросмотр 19/1, прогресс и отчёт с ручной правкой', async () => {
      await manager.goto('/p/alpi/deals/list')
      await applyFilter(manager, [{ field: 'Назва', op: 'містить', value: TAG, kind: 'text' }])
      expect(await listCount(manager)).toBe(BULK_SIZE)
      await manager.getByLabel('Вибрати всі на сторінці').check()
      const all = manager.getByRole('button', { name: `Вибрати всі ${BULK_SIZE} за фільтром` })
      if (await all.isVisible()) await all.click()

      await manager.getByRole('button', { name: 'Масова дія' }).click()
      const bulk = manager.getByRole('dialog', { name: 'Масова дія' })
      await bulk.getByLabel('Дія').selectOption({ label: 'Архівувати' })
      await bulk.getByRole('button', { name: 'Запустити' }).click()
      await expect(bulk.getByText(`Готово: оброблено ${BULK_SIZE}, з помилкою 0.`)).toBeVisible({
        timeout: 60_000,
      })
      const undo = bulk.getByRole('button', { name: 'Скасувати дію', exact: true })
      await expect(undo).toBeVisible()

      // Шаг 2, пока окно открыто: менеджер руками снимает архив с одной сделки и архивирует
      // снова, другой сделке меняет этап.
      const [edited = '', staged = ''] = bulkDeals
      for (const step of ['unarchive', 'archive']) {
        await json(
          await manager.request.post(`/api/v1/deals/${edited}/${step}`, { headers: headers() }),
        )
      }
      await json(
        await manager.request.post(`/api/v1/deals/${staged}/stage`, {
          headers: headers(),
          data: { stageId: stages[1] },
        }),
      )

      await undo.click()
      const dialog = manager.getByRole('dialog', { name: 'Скасувати: Архівування угод' })
      await expect(
        dialog.getByText(`Повернеться записів: ${BULK_SIZE - 1}. Пропущено: 1.`),
      ).toBeVisible()
      await expect(
        dialog
          .getByRole('region', { name: 'Чому пропущено' })
          .getByText('Змінено після операції: 1'),
      ).toBeVisible()
      await dialog.getByRole('button', { name: 'Скасувати операцію' }).click()
      await expect(dialog.getByRole('progressbar', { name: 'Хід скасування' })).toBeVisible()
      await expect(
        dialog.getByText(`Готово: повернули ${BULK_SIZE - 1}, пропустили 1.`),
      ).toBeVisible({ timeout: 60_000 })
      const skipped = dialog.getByRole('region', { name: 'Пропустили' })
      await expect(skipped.getByRole('listitem')).toHaveCount(1)
      await expect(skipped).toContainText(
        // Запись — названием, а не началом id (тикет crm-build/16).
        `Угода «${TAG}: угода 1» · архів — Змінено після операції`,
      )
      await expect(
        dialog.getByRole('region', { name: 'Повернули' }).getByRole('listitem'),
      ).toHaveCount(BULK_SIZE - 1)
      await dialog.getByRole('button', { name: 'Закрити' }).and(dialog.getByText('Закрити')).click()

      // Архив снят у 19, у сделки с ручной правкой остался; этап второй сделки — новый.
      const archived: string[] = []
      for (const id of bulkDeals) {
        const deal = await json<KeyDeal>(
          await manager.request.get(`/api/v1/deals/${id}`, { headers: headers() }),
        )
        if (deal.archivedAt !== null) archived.push(id)
        if (id === staged) expect(deal.stageId).toBe(stages[1])
      }
      expect(archived).toEqual([edited])
    })

    test('3, 6. «Історія операцій»: операция видна и уже скасована; у отката нет «Скасувати», его отчёт открывается', async () => {
      await manager.goto('/p/alpi/settings/history')
      const list = manager.getByRole('list', { name: 'Операції за 30 днів' })
      const archive = list
        .getByRole('listitem')
        .filter({ hasText: 'Архівування угод' })
        .filter({ hasNotText: 'Скасовує' })
      const undone = list.getByRole('listitem').filter({ hasText: 'Скасовує: Архівування угод' })
      await expect(archive).toHaveCount(1)
      await expect(archive).toContainText(`записів: ${BULK_SIZE}`)
      await expect(archive).toContainText('Уже скасовано')
      await expect(archive.getByRole('button', { name: /^Скасувати/ })).toHaveCount(0)

      await expect(undone).toHaveCount(1)
      await expect(undone).toContainText('Скасування')
      await expect(undone.getByRole('button', { name: /^Скасувати/ })).toHaveCount(0)
      await undone.getByRole('button', { name: 'Звіт' }).click()
      const report = manager.getByRole('dialog', { name: /^Звіт скасування/ })
      await expect(
        report.getByText(`Готово: повернули ${BULK_SIZE - 1}, пропустили 1.`),
      ).toBeVisible()
      await report.getByRole('button', { name: 'Закрити' }).and(report.getByText('Закрити')).click()
    })

    test('9. Экран ключей: «Скасувати зміни за період…» после старых заметок ключа — созданное ключом в кошик, этап вернулся, правки людей, второго ключа и источника в отчёте, заметки ключа вернулись', async () => {
      // Ожидание начала периода — до минуты.
      test.setTimeout(240_000)
      const roles = await json<Role[]>(
        await admin.request.get('/api/roles', { headers: headers() }),
      )
      const wait = periodStart + 1_000 - Date.now()
      if (wait > 0) await new Promise((done) => setTimeout(done, wait))

      // Две сделки для смены этапа ключом — тоже свои, на первом этапе: сделки seed могли
      // трогать операции seed.
      const moved: string[] = []
      for (const n of [1, 2]) {
        const deal = await json<KeyDeal>(
          await admin.request.post('/api/v1/deals', {
            headers: headers(),
            data: {
              title: `${TAG}: угода для ключа ${n}`,
              pipelineId,
              contact: { firstName: 'Клієнт', lastName: `Ключовий ${TAG} ${n}` },
            },
          }),
          201,
        )
        moved.push(deal.id)
      }
      const [first = '', second = ''] = moved

      const deal = await n8n.createDeal({
        title: `${TAG}: угода з автоматизації`,
        pipelineId,
        contact: { firstName: 'Автоматичний', lastName: `Клієнт ${TAG}` },
      })
      expect(deal.status, JSON.stringify(deal.body)).toBe(201)
      const createdDeal = deal.body as KeyDeal
      expect((await n8n.addNote(first, `${TAG}: нотатка автоматизації`)).status).toBe(201)
      for (const id of moved) expect((await n8n.moveStage(id, stages[1] ?? '')).status).toBe(200)

      // Администратор руками переводит вторую сделку дальше и правит контакт созданной сделки.
      await json(
        await admin.request.post(`/api/v1/deals/${second}/stage`, {
          headers: headers(),
          data: { stageId: stages[2] },
        }),
      )
      await json(
        await admin.request.patch(`/api/v1/contacts/${createdDeal.primaryContactId}`, {
          headers: headers(),
          data: { lastName: `Виправлений ${TAG}` },
        }),
      )

      // Шаг spec 7а: ещё сделка ключа с контактом (выдуманный телефон +380 70); её этап меняет
      // второй ключ; источник с воронкой «Платформа (допродаж)» присылает регистрацию с телефоном контакта.
      const secondKey = await json<{ key: { id: string }; secret: string }>(
        await admin.request.post('/api/v1/api-keys', {
          headers: headers(),
          data: {
            name: SECOND_KEY_NAME,
            roleId: roles.find((r) => r.templateKey === 'head')?.id,
          },
        }),
        201,
      )
      const person = fakePerson(`Реєстрація ${TAG}`)
      const deal2 = await n8n.createDeal({
        title: `${TAG}: друга угода з автоматизації`,
        pipelineId,
        contact: { firstName: 'Ключовий', lastName: `Контакт ${TAG}`, phones: [person.phone] },
      })
      expect(deal2.status, JSON.stringify(deal2.body)).toBe(201)
      const keyDeal2 = deal2.body as KeyDeal
      const otherN8n = keyAutomation(`${baseURL}/api`, secondKey.secret)
      expect((await otherN8n.moveStage(keyDeal2.id, stages[1] ?? '')).status).toBe(200)
      const source = await json<{ key: string }>(
        await admin.request.post('/api/v1/intake-sources', {
          headers: headers(),
          data: { name: SOURCE_NAME, pipelineId: platformId },
        }),
        201,
      )
      const registered = await testSource(`${baseURL}/api`, source.key).register({
        event_id: `${TAG}-registration-1`,
        name: person.name,
        // 070 — код тестовых номеров: без кода страны это номер неизвестной страны (crm-intake/15).
        phone: person.phoneRaw,
        dial_code: '+380',
        email: person.email,
      })
      expect(registered.status, JSON.stringify(registered.body)).toBe(201)

      // Ключ переписывает две свои старые заметки и удаляет две; администратор возвращает одну
      // из удалённых из корзины.
      const [rewritten1, rewritten2, deleted1, deleted2] = oldNotes
      if (!rewritten1 || !rewritten2 || !deleted1 || !deleted2) throw new Error('нет заметок')
      for (const note of [rewritten1, rewritten2]) {
        const edited = await n8n.editNote(notesDeal, note.id, `${TAG}: переписано автоматизацією`)
        expect(edited.status, JSON.stringify(edited.body)).toBe(200)
      }
      for (const note of [deleted1, deleted2]) {
        expect((await n8n.deleteNote(notesDeal, note.id)).status).toBe(204)
      }
      await json(
        await admin.request.post(`/api/v1/deals/${notesDeal}/notes/${deleted2.id}/restore`, {
          headers: headers(),
        }),
      )

      await admin.goto('/p/alpi/settings/api-keys')
      const card = admin.getByRole('article', { name: KEY_NAME })
      await card.getByRole('button', { name: 'Скасувати зміни за період…' }).click()
      const period = admin.getByRole('dialog', { name: `Скасувати зміни ключа «${KEY_NAME}»` })
      // «З» — следующая минута после старых заметок; «По» — по умолчанию (сейчас).
      await period.getByLabel('З', { exact: true }).fill(localInput(periodStart))
      await period.getByRole('button', { name: 'Переглянути' }).click()

      const dialog = admin.getByRole('dialog', { name: `Зміни ключа «${KEY_NAME}»` })
      await expect(dialog.getByText('Повернеться записів: 6. Пропущено: 5.')).toBeVisible()
      await dialog.getByRole('button', { name: 'Скасувати операцію' }).click()
      await expect(dialog.getByText('Готово: повернули 6, пропустили 5.')).toBeVisible({
        timeout: 60_000,
      })
      const skipped = dialog.getByRole('region', { name: 'Пропустили' })
      await expect(skipped).toContainText(
        `Угода «${TAG}: угода для ключа 2» · етап — Змінено після операції`,
      )
      await expect(skipped).toContainText(
        `Контакт «Автоматичний Виправлений ${TAG}» — Змінено після створення`,
      )
      // Шаг spec 8а: созданное ключом и изменённое вторым ключом или источником — на месте.
      await expect(skipped).toContainText(
        `Угода «${TAG}: друга угода з автоматизації» — Змінено після створення (ключ API,`,
      )
      await expect(skipped).toContainText(
        `Контакт «Ключовий Контакт ${TAG}» — Змінено після створення (джерело реєстрацій,`,
      )
      await expect(skipped).toContainText(
        `Нотатка ${deleted2.id.slice(0, 8)} · кошик — Змінено після операції`,
      )
      const reverted = dialog.getByRole('region', { name: 'Повернули' })
      // Созданная ключом сделка после отката в корзине — название видно, как в списке корзины.
      await expect(reverted).toContainText(`Угода «${TAG}: угода з автоматизації»`)
      await expect(reverted).toContainText(`Угода «${TAG}: угода для ключа 1» · етап`)
      await expect(reverted).toContainText('Нотатка')
      // Шаг spec 8а: тексты переписанных заметок и удалённая заметка вернулись.
      for (const note of [rewritten1, rewritten2]) {
        await expect(reverted).toContainText(`Нотатка ${note.id.slice(0, 8)} · текст`)
      }
      await expect(reverted).toContainText(`Нотатка ${deleted1.id.slice(0, 8)} · кошик`)

      // Созданная ключом сделка — в корзине, этап первой сделки вернулся.
      expect(
        (
          await admin.request.get(`/api/v1/deals/${createdDeal.id}`, { headers: headers() })
        ).status(),
      ).toBe(404)
      const back = await json<KeyDeal>(
        await admin.request.get(`/api/v1/deals/${first}`, { headers: headers() }),
      )
      expect(back.stageId).toBe(stages[0])
      // Все четыре старые заметки — снова в ленте сделки, с прежними текстами.
      const notes = await json<{ data: KeyNote[] }>(
        await admin.request.get(`/api/v1/deals/${notesDeal}/notes?limit=50`, {
          headers: headers(),
        }),
      )
      expect(new Map(notes.data.map((n) => [n.id, n.text]))).toEqual(
        new Map(oldNotes.map((n) => [n.id, n.text])),
      )
    })

    test('10. Менеджер на экране ключей кнопки отката не видит', async () => {
      await manager.goto('/p/alpi/settings/api-keys')
      await expect(manager.getByText('Немає права «Інтеграції» в цьому проєкті.')).toBeVisible()
      await expect(manager.getByRole('button', { name: 'Скасувати зміни за період…' })).toHaveCount(
        0,
      )
    })
  })
