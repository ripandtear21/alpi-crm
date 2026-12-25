import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import {
  type CurrenciesApi,
  CurrenciesApiProvider,
  createCurrenciesApi,
} from '../../components/currencies/currencies-api.tsx'
import {
  fakeCurrenciesApi,
  projectCurrency,
} from '../../components/currencies/fake-currencies-api.ts'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { fakeApiKeysApi } from './fake-api-keys-api.ts'
import {
  type FakePipedriveSyncApi,
  fakePipedriveSyncApi,
  minutesAgo,
  sampleIssues,
  sampleSyncStatus,
} from './fake-pipedrive-sync-api.ts'
import { type FakePipelinesApi, fakePipelinesApi } from './fake-pipelines-api.ts'
import { fakeFieldsApi } from './fields/fake-fields-api.ts'

// Экран «Настройки → Синхронізація з Pipedrive» (тикет crm-pipedrive-sync/21) в настоящем дереве
// маршрутов: вошедший пользователь, подставные API, выдуманные данные (только id, коды и числа).

async function renderSync(
  sync: FakePipedriveSyncApi = fakePipedriveSyncApi(),
  {
    language = 'uk',
    pipelines = fakePipelinesApi(),
    currencies = createCurrenciesApi(),
  }: { language?: Language; pipelines?: FakePipelinesApi; currencies?: CurrenciesApi } = {},
) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/settings/pipedrive-sync'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    pipedriveSync: sync,
    pipelines,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <CurrenciesApiProvider api={currencies}>
          <RouterProvider router={router} />
        </CurrenciesApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1, name: /Pipedrive/ })
  // Состояние загружено: плашки или отказ.
  if (sync.deny) await screen.findByRole('alert')
  else await screen.findByText(language === 'uk' ? 'Дзеркало' : 'Зеркало')
  return sync
}

/** Строки таблицы по подписи (когда они пришли): текст ячеек через « | ». */
async function tableRows(caption: string): Promise<string[]> {
  return waitFor(() => {
    const table = screen.getByRole('table', { name: caption })
    const rows = within(table)
      .getAllByRole('row')
      .slice(1)
      .map((row) =>
        Array.from(row.querySelectorAll('th, td'))
          .map((cell) => cell.textContent?.trim())
          .join(' | '),
      )
    // Строка «нет данных» — пока список не пришёл.
    expect(rows.length).toBeGreaterThan(0)
    expect(rows[0]).not.toMatch(/немає|нет/)
    return rows
  })
}

describe('экран синхронизации с Pipedrive', () => {
  it('показывает зеркало, разницу сверки по этапу и блокирующие проблемы; без предупреждений', async () => {
    await renderSync()
    expect(screen.getByText('Дзеркало').nextElementSibling?.textContent).toBe('так')
    expect(screen.queryByRole('alert')).toBeNull()

    expect(screen.getByText('1 етап із різницею.', { exact: false })).toBeTruthy()
    const report = await tableRows('Угоди за воронками й етапами в Pipedrive і в CRM')
    expect(report).toHaveLength(2)
    const table = screen.getByRole('table', {
      name: 'Угоди за воронками й етапами в Pipedrive і в CRM',
    })
    const [diffRow, sameRow] = within(table).getAllByRole('row').slice(1)
    // Строка с разницей подсвечена и показывает «−1 угода»; совпадающая — «збігається».
    expect(diffRow?.className).toContain('pipedrive-sync__row--diff')
    expect(diffRow?.textContent).toMatch(/-1 ·/)
    expect(sameRow?.className ?? '').not.toContain('pipedrive-sync__row--diff')
    expect(sameRow?.textContent).toContain('збігається')

    // Проблемы: всего, блокирующие отдельно; список с кодом и номером Pipedrive.
    expect(screen.getByText('2 відкриті проблеми')).toBeTruthy()
    const issues = await tableRows('Відкриті проблеми: код і номер запису в Pipedrive')
    expect(issues).toHaveLength(2)
    expect(issues[0]).toContain('NO_CONTACT')
    expect(issues[0]).toContain('блокує')
    // Номер сделки — ссылка на запись Pipedrive; у пользователя страницы в Pipedrive нет.
    const link = screen.getByRole('link', { name: 'Угода № 501' })
    expect(link.getAttribute('href')).toBe('https://app.pipedrive.com/deal/501')
    expect(link.getAttribute('rel')).toContain('noopener')
    expect(screen.queryByRole('link', { name: 'Користувач № 77' })).toBeNull()
    expect(screen.getByText('Користувач № 77')).toBeTruthy()

    // Ход загрузки истории и файлов.
    expect(screen.getByText(/Історія угод: 40 з 120/)).toBeTruthy()
    expect(screen.getByText(/Файли: ще не почалося/)).toBeTruthy()
    // Части аккаунта нет — не администратор системы.
    expect(screen.queryByRole('heading', { name: 'Акаунт Pipedrive' })).toBeNull()
  })

  it('строки с пустой валютой и валютой не из CRM (USDT) — суммы числом, экран рисуется', async () => {
    const state = sampleSyncStatus()
    const [diffRow, sameRow] = state.report?.rows ?? []
    if (!diffRow || !sameRow) throw new Error('нет строк отчёта')
    diffRow.currency = ''
    sameRow.currency = 'USDT'
    await renderSync(fakePipedriveSyncApi({ state }))
    const report = await tableRows('Угоди за воронками й етапами в Pipedrive і в CRM')
    expect(report).toHaveLength(2)
    // Пустая валюта — «—», сумма без знака валюты; разница — тоже числом.
    expect(report[0]).toMatch(/\| — \| 3 · 4\s?500 \| 2 · 3\s?000 \| /)
    expect(report[0]).toMatch(/-1\s?500/)
    expect(report[1]).toMatch(/\| USDT \| 2 · 200 \| 2 · 200 \| /)
  })

  it('валюта — из списка проекта, и архивная: сумма с её кодом и дробной частью (тикет crm-build/40)', async () => {
    const state = sampleSyncStatus()
    const [row] = state.report?.rows ?? []
    if (!row) throw new Error('нет строк отчёта')
    row.currency = 'JPY'
    row.pipedrive.cents = 15_050
    const currencies = fakeCurrenciesApi([
      projectCurrency({ code: 'JPY', archivedAt: '2026-12-01T10:00:00.000Z' }),
    ])
    await renderSync(fakePipedriveSyncApi({ state }), { currencies })
    await waitFor(async () => {
      const [first] = await tableRows('Угоди за воронками й етапами в Pipedrive і в CRM')
      expect(first).toMatch(/· 150,50\sJPY \|/)
    })
  })

  it('предупреждение «опроса не было больше часа» и «вебхук молчит больше суток»', async () => {
    const state = sampleSyncStatus()
    state.lastPollAt = minutesAgo(90)
    state.lastWebhookAt = minutesAgo(30 * 60)
    state.warnings = ['POLL_STALE', 'WEBHOOK_SILENT']
    await renderSync(fakePipedriveSyncApi({ state }))
    const alerts = screen.getAllByRole('alert').map((a) => a.textContent)
    expect(alerts).toEqual([
      'Опитування Pipedrive не було понад годину.',
      'Вебхук Pipedrive мовчить понад добу.',
    ])
  })

  it('названия этапов — из справочника воронок проекта; без ссылки — номера Pipedrive', async () => {
    const pipelines = fakePipelinesApi()
    const [pipeline] = pipelines.pipelines
    const stage = pipeline?.stages[0]
    if (!pipeline || !stage) throw new Error('нет воронки в подставном API')
    const state = sampleSyncStatus()
    if (state.report?.rows[0]) state.report.rows[0].crmStageId = stage.id
    await renderSync(fakePipedriveSyncApi({ state }), { pipelines })
    const rows = await tableRows('Угоди за воронками й етапами в Pipedrive і в CRM')
    expect(rows[0]).toContain(`${pipeline.name} → ${stage.name}`)
    expect(rows[1]).toContain('Воронка № 1 → етап № 12')
  })

  it('отбор проблем по коду и следующая страница', async () => {
    const sync = fakePipedriveSyncApi()
    sync.pageSize = 1
    await renderSync(sync)
    expect(await tableRows('Відкриті проблеми: код і номер запису в Pipedrive')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Показати ще' }))
    await screen.findByText('Користувач № 77')
    expect(sync.calls.filter((c) => c.method === 'issues').at(-1)?.filter).toEqual({ cursor: '1' })

    fireEvent.change(screen.getByLabelText('Код'), { target: { value: 'MEMBER_NEEDS_REVIEW' } })
    await screen.findByRole('table', { name: 'Відкриті проблеми: код і номер запису в Pipedrive' })
    expect(sync.calls.at(-1)?.filter).toEqual({ code: 'MEMBER_NEEDS_REVIEW' })
  })

  it('администратору системы — часть аккаунта: проблемы без проекта и неудачные записи сверки', async () => {
    const state = sampleSyncStatus()
    state.account = {
      issues: {
        open: 1,
        blocking: 0,
        codes: [{ code: 'USER_KEEPS_ACCESS', open: 1, blocking: 0 }],
      },
      unroutedRows: [],
      failed: [{ entity: 'deal', id: '1019', code: 'HTTP_500' }],
      failedTotal: 1,
    }
    const issues = [
      ...sampleIssues(),
      {
        id: '00000000-0000-4000-8000-000000000078',
        entity: 'user',
        pipedriveId: '78',
        code: 'USER_KEEPS_ACCESS',
        blocking: false,
        account: true,
        firstSeenAt: minutesAgo(100),
        lastSeenAt: minutesAgo(100),
      },
    ]
    await renderSync(fakePipedriveSyncApi({ state, issues }))
    expect(screen.getByRole('heading', { name: 'Акаунт Pipedrive' })).toBeTruthy()
    // В счётчиках аккаунта и в списке проблем (с отметкой «акаунт»).
    await waitFor(() =>
      expect(screen.getAllByText('Вимкнений у Pipedrive, а доступ до CRM зберігає')).toHaveLength(
        2,
      ),
    )
    expect(screen.getByText('акаунт')).toBeTruthy()
    expect(screen.getByText('Не записано звіркою: 1')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Угода № 1019' })).toBeTruthy()
  })

  it.each([
    ['uk', 'Не надійшло записів, які є в CRM: 250', 'Список № deals'],
    ['ru', 'Не пришло записей, которые есть в CRM: 250', 'Список № deals'],
  ] as const)(
    'неполный список (%s) — сколько записей не пришло и команда',
    async (language, text, list) => {
      const issue = {
        id: '00000000-0000-4000-8000-000000000079',
        entity: 'list',
        pipedriveId: 'deals',
        code: 'INCOMPLETE_LIST',
        blocking: false,
        account: true,
        missing: 250,
        firstSeenAt: minutesAgo(100),
        lastSeenAt: minutesAgo(100),
      }
      const issues = [...sampleIssues(), issue]
      await renderSync(fakePipedriveSyncApi({ issues }), { language })
      expect(await screen.findByText(text, { exact: false })).toBeTruthy()
      expect(
        screen.getByText('pnpm --filter @alpi/api pipedrive-sync reconcile --confirm-deletions'),
      ).toBeTruthy()
      expect(screen.getByText(list)).toBeTruthy()
    },
  )

  it.each([
    ['uk', 'Нічній звірці не вистачило місця на диску'],
    ['ru', 'Ночной сверке не хватило места на диске'],
  ] as const)('сверке не хватило диска (%s) — без номера записи', async (language, text) => {
    const issue = {
      id: '00000000-0000-4000-8000-000000000080',
      entity: 'disk',
      pipedriveId: 'reconcile',
      code: 'NO_DISK_SPACE',
      blocking: false,
      account: true,
      missing: null,
      firstSeenAt: minutesAgo(100),
      lastSeenAt: minutesAgo(100),
    }
    const issues = [...sampleIssues(), issue]
    await renderSync(fakePipedriveSyncApi({ issues }), { language })
    expect((await screen.findAllByText(text, { exact: false })).length).toBeGreaterThan(0)
    expect(screen.getByText('Диск сервера')).toBeTruthy()
  })

  it.each([
    [
      'uk',
      'нотаток: 2, файлів: 1',
      /відновлена копія стане другою живою угодою/,
      'Закрити рядок',
      'Закрити рядок про угоду № 1001?',
      'Не вдалося закрити рядок. Спробуйте ще раз.',
    ],
    [
      'ru',
      'заметок: 2, файлов: 1',
      /восстановленная копия станет второй живой сделкой/,
      'Закрыть строку',
      'Закрыть строку о сделке № 1001?',
      'Не удалось закрыть строку. Попробуйте ещё раз.',
    ],
  ] as const)(
    'созданное в CRM осталось у прежней копии (%s) — сколько чего; закрывается после подтверждения',
    async (language, text, second, action, question, failure) => {
      const issue = {
        id: '00000000-0000-4000-8000-000000001001',
        entity: 'deal',
        pipedriveId: '1001',
        code: 'CRM_RECORDS_LEFT',
        blocking: false,
        account: false,
        left: { notes: 2, tasks: 0, files: 1, products: 0, participants: 0, fields: 0 },
        firstSeenAt: minutesAgo(100),
        lastSeenAt: minutesAgo(100),
      }
      const api = fakePipedriveSyncApi({ issues: [...sampleIssues(), issue] })
      await renderSync(api, { language })
      expect(await screen.findByText(text)).toBeTruthy()
      expect(screen.getByText(second)).toBeTruthy()
      api.failClose = true
      // У остальных проблем кнопки нет.
      fireEvent.click(screen.getByRole('button', { name: action }))
      const dialog = await screen.findByRole('dialog', { name: question })
      const confirm = within(dialog).getByRole('button', { name: action })
      fireEvent.click(confirm)
      expect(await within(dialog).findByText(failure)).toBeTruthy()
      expect(api.issueList).toHaveLength(3)
      api.failClose = false
      fireEvent.click(confirm)
      await waitFor(() => expect(screen.queryByText(text)).toBeNull())
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(api.issueList.map((i) => i.code)).toEqual(['NO_CONTACT', 'MEMBER_NEEDS_REVIEW'])
    },
  )

  it.each([
    [
      'uk',
      'Угода, номера немає',
      'Попередньої копії угоди вже немає: рядок можна закрити.',
      'Закрити рядок',
      'Закрити рядок про угоду без номера?',
    ],
    [
      'ru',
      'Сделка, номера нет',
      'Прежней копии сделки уже нет: строку можно закрыть.',
      'Закрыть строку',
      'Закрыть строку о сделке без номера?',
    ],
  ] as const)(
    'ни номера, ни прежней копии (%s) — экран говорит об этом, строка закрывается',
    async (language, record, gone, action, question) => {
      const id = '00000000-0000-4000-8000-000000001002'
      const issue = {
        id,
        entity: 'deal',
        pipedriveId: null,
        code: 'CRM_RECORDS_LEFT',
        blocking: false,
        account: false,
        left: null,
        firstSeenAt: minutesAgo(100),
        lastSeenAt: minutesAgo(100),
      }
      const api = fakePipedriveSyncApi({ issues: [issue] })
      await renderSync(api, { language })
      expect(await screen.findByText(record)).toBeTruthy()
      expect(screen.getByText(gone)).toBeTruthy()
      expect(document.body.textContent).not.toContain(id)
      fireEvent.click(screen.getByRole('button', { name: action }))
      const dialog = await screen.findByRole('dialog', { name: question })
      fireEvent.click(within(dialog).getByRole('button', { name: action }))
      await waitFor(() => expect(api.issueList).toEqual([]))
    },
  )

  it('не администратор проекта — сообщение без данных', async () => {
    await renderSync(fakePipedriveSyncApi({ deny: true }))
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Стан синхронізації бачить лише адміністратор проєкту.',
    )
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('по-русски', async () => {
    const state = sampleSyncStatus()
    state.warnings = ['POLL_STALE']
    await renderSync(fakePipedriveSyncApi({ state }), { language: 'ru' })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Синхронизация с Pipedrive')
    expect(screen.getByRole('alert').textContent).toBe('Опроса Pipedrive не было больше часа.')
    expect(await screen.findByRole('link', { name: 'Сделка № 501' })).toBeTruthy()
  })
})

describe('пункт в настройках проекта', () => {
  async function renderSettings(admin: boolean, permissions: RolePermissions = fullPermissions()) {
    const queryClient = new QueryClient()
    const apiKeys = fakeApiKeysApi({ admin })
    const router = createAppRouter({
      history: createMemoryHistory({ initialEntries: ['/settings'] }),
      auth: fakeAuthApi(),
      projects: fakeProjectsApi(),
      apiKeys,
      fields: fakeFieldsApi({ permissions }),
      queryClient,
    })
    render(
      <I18nextProvider i18n={createI18n('uk')}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </I18nextProvider>,
    )
    await screen.findByRole('link', { name: 'Історія операцій' })
    return apiKeys
  }

  it('администратору — ссылка на экран синхронизации', async () => {
    await renderSettings(true)
    const link = await screen.findByRole('link', { name: 'Синхронізація з Pipedrive' })
    expect(link.getAttribute('href')).toMatch(/\/settings\/pipedrive-sync$/)
  })

  it('не администратору — ссылки нет', async () => {
    await renderSettings(false)
    await screen.findByRole('link', { name: 'Кошик' })
    expect(screen.queryByRole('link', { name: 'Синхронізація з Pipedrive' })).toBeNull()
  })

  it('без права «пользователи и роли» проверки администратора нет — и запросов с ответом 403', async () => {
    const permissions = fullPermissions()
    permissions.actions.users_roles = []
    const apiKeys = await renderSettings(true, permissions)
    await screen.findByRole('link', { name: 'Кошик' })
    expect(apiKeys.adminChecks).toBe(0)
    expect(screen.queryByRole('link', { name: 'Синхронізація з Pipedrive' })).toBeNull()
  })
})
