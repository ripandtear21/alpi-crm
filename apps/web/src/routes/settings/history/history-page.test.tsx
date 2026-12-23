import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { CustomFieldsApiProvider } from '../../../components/custom-fields/custom-fields-api.tsx'
import {
  type FakeCustomFieldsApi,
  fakeCustomFieldsApi,
  fieldDef,
} from '../../../components/custom-fields/fake-custom-fields-api.ts'
import {
  fakeProjectsApi,
  PROJECT_ALPI,
} from '../../../components/project-switcher/fake-projects-api.ts'
import { tasksQueryKey } from '../../../components/task-form/tasks-api-context.tsx'
import { createFormat, DEFAULT_FORMAT_SETTINGS } from '../../../format/format.ts'
import { createI18n, type Language } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { apiHistoryFields } from '../../../test/api-history-fields.ts'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { fakeFieldsApi } from '../fields/fake-fields-api.ts'
import {
  type FakeHistoryApi,
  type FakeReportItem,
  fakeHistoryApi,
  fakeOperation,
} from './fake-history-api.ts'
import { HistoryApiProvider } from './history-api.tsx'

// «Налаштування → Історія операцій» и окно отката (тикет crm-history/07) в настоящем дереве
// маршрутов: вошедший пользователь, подставной клиент истории. Имена и данные — выдуманные.

const ARCHIVE = '00000000-0000-4000-9500-000000000101'
const STAGE = '00000000-0000-4000-9500-000000000102'
const TRASH = '00000000-0000-4000-9500-000000000103'
const UNDO = '00000000-0000-4000-9700-000000000104'
const DEAL_A = 'a1000000-0000-4000-9100-000000000001'
const DEAL_B = 'b2000000-0000-4000-9100-000000000002'
const DEAL_C = 'c3000000-0000-4000-9100-000000000003'

function operations() {
  return [
    // Свежий архив коллеги (администратор видит чужие) — можно откатить.
    fakeOperation({ id: ARCHIVE, initiatorId: 'user-2', createdAt: '2026-11-20T09:00:00.000Z' }),
    // Откат корзины — без кнопки, с пометкой, что он откатывает.
    fakeOperation({
      id: UNDO,
      kind: 'undo',
      action: 'history.undo',
      createdAt: '2026-11-19T12:00:00.000Z',
      undoOf: TRASH,
      undoable: false,
      reason: 'UNDO_NOT_UNDOABLE',
    }),
    fakeOperation({
      id: TRASH,
      action: 'deals.trash',
      createdAt: '2026-11-19T10:00:00.000Z',
      undoneBy: UNDO,
      undoable: false,
      reason: 'OPERATION_ALREADY_UNDONE',
    }),
    // Откат операции, которой уже нет в списке (старше 30 дней), запущен участником, чьего имени
    // экран не знает (отключён или вне видимости).
    fakeOperation({
      id: '00000000-0000-4000-9700-000000000105',
      kind: 'undo',
      action: 'history.undo',
      initiatorId: 'user-9',
      createdAt: '2026-11-01T12:00:00.000Z',
      undoOf: '00000000-0000-4000-9500-000000000999',
      undoable: false,
      reason: 'UNDO_NOT_UNDOABLE',
    }),
    // Срок отката истёк — причина вместо кнопки.
    fakeOperation({
      id: STAGE,
      action: 'deals.stage',
      total: 12,
      processed: 12,
      createdAt: '2026-10-25T10:00:00.000Z',
      undoable: false,
      reason: 'UNDO_EXPIRED',
    }),
  ]
}

/** Отчёт: две сделки вернулись (у второй названия нет — удалена), третью менял коллега. */
function report(): FakeReportItem[] {
  const item = (entityId: string, rest: Partial<FakeReportItem> = {}): FakeReportItem => ({
    entityType: 'deal',
    entityId,
    field: 'archivedAt',
    outcome: 'reverted',
    reason: null,
    detail: null,
    laterEdit: null,
    mergedIntoId: null,
    ...rest,
  })
  return [
    item(DEAL_A, { title: 'Ремонт офісу' }),
    item(DEAL_B),
    item(DEAL_C, {
      title: 'Поставка меблів',
      outcome: 'skipped',
      reason: 'CHANGED_AFTER',
      laterEdit: {
        at: '2026-11-20T15:30:00.000Z',
        actorId: 'user-2',
        apiKeyId: null,
        intakeSourceId: null,
      },
    }),
  ]
}

async function renderAt(
  history: FakeHistoryApi,
  language: Language = 'uk',
  customFields: FakeCustomFieldsApi = fakeCustomFieldsApi(),
  queryClient = new QueryClient(),
) {
  history.members = [
    { id: 'user-1', name: 'Власник' },
    { id: 'user-2', name: 'Олена' },
  ]
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/settings/history'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <HistoryApiProvider api={history}>
          <CustomFieldsApiProvider api={customFields}>
            <RouterProvider router={router} />
          </CustomFieldsApiProvider>
        </HistoryApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', {
    level: 1,
    name: language === 'uk' ? 'Історія операцій' : 'История операций',
  })
  return history
}

async function rows(): Promise<HTMLElement[]> {
  const list = await screen.findByRole('list', { name: 'Операції за 30 днів' })
  return within(list).getAllByRole('listitem')
}

function rowWith(all: HTMLElement[], text: string): HTMLElement {
  const found = all.find((row) => row.textContent?.includes(text))
  if (!found) throw new Error(`нет строки с «${text}»`)
  return found
}

describe('история операций', () => {
  it('список: действие, кто, сколько, статус; у отката — пометка без кнопки; у истёкшей — причина', async () => {
    await renderAt(fakeHistoryApi(operations()))
    const all = await rows()
    expect(all).toHaveLength(5)

    const archive = rowWith(all, 'Архівування угод')
    expect(archive.textContent).toContain('Олена')
    expect(archive.textContent).toContain('записів: 3')
    expect(archive.textContent).toContain('Завершено')
    expect(within(archive).getByRole('button', { name: /^Скасувати/ })).toBeTruthy()

    // Откат: что он откатывает, кто откатил (свой — с пометкой «ви»), без кнопки.
    const undo = rowWith(all, 'Скасовує: Видалення угод у кошик')
    expect(undo.textContent).toContain('Власник (ви)')
    expect(within(undo).queryByRole('button', { name: /^Скасувати/ })).toBeNull()
    expect(within(undo).getByRole('button', { name: 'Звіт' })).toBeTruthy()

    const trashed = rowWith(all, 'Уже скасовано')
    expect(trashed).not.toBe(undo)
    expect(trashed.textContent).toContain('Видалення угод у кошик')
    expect(within(trashed).queryByRole('button', { name: /^Скасувати/ })).toBeNull()

    // Откат операции вне списка — без названия операции; имя автора неизвестно.
    const unknown = rowWith(all, 'Скасовує масову операцію')
    expect(unknown.textContent).toContain('інший користувач')
    expect(within(unknown).queryByRole('button', { name: /^Скасувати/ })).toBeNull()

    const expired = rowWith(all, 'Зміна етапу')
    expect(expired.textContent).toContain('записів: 12')
    expect(expired.textContent).toContain('Минуло 30 днів — скасувати вже не можна')
    expect(within(expired).queryByRole('button', { name: /^Скасувати/ })).toBeNull()
  })

  it('«Скасувати» → предпросмотр → прогресс → отчёт с пропущенной сделкой и причиной', async () => {
    const history = await renderAt(fakeHistoryApi(operations(), report()))
    history.undoSteps = 2
    const archive = rowWith(await rows(), 'Архівування угод')
    fireEvent.click(within(archive).getByRole('button', { name: /^Скасувати/ }))

    const dialog = await screen.findByRole('dialog', { name: /Архівування угод/ })
    expect(await within(dialog).findByText('Повернеться записів: 2. Пропущено: 1.')).toBeTruthy()
    expect(within(dialog).getByText('Змінено після операції: 1')).toBeTruthy()
    expect(history.calls.find((c) => c.method === 'preview')?.args).toEqual([
      PROJECT_ALPI.id,
      ARCHIVE,
    ])
    expect(history.calls.some((c) => c.method === 'start')).toBe(false)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Скасувати операцію' }))
    expect(await within(dialog).findByRole('progressbar', { name: 'Хід скасування' })).toBeTruthy()
    expect(history.calls.find((c) => c.method === 'start')?.args).toEqual([
      PROJECT_ALPI.id,
      ARCHIVE,
    ])

    expect(
      await within(dialog).findByText('Готово: повернули 2, пропустили 1.', {}, { timeout: 5000 }),
    ).toBeTruthy()
    const skipped = within(dialog).getByRole('region', { name: 'Пропустили' })
    const [entry] = within(skipped).getAllByRole('listitem')
    const link = within(entry as HTMLElement).getByRole('link')
    expect(link.getAttribute('href')).toContain(`/deals/${DEAL_C}`)
    // Запись названа названием (тикет crm-build/16), а не началом id.
    expect(link.textContent).toBe('Угода «Поставка меблів»')
    expect(entry?.textContent).toContain('Змінено після операції')
    // Кто и когда менял после операции: дата и время — модулем формата, dmy и 24h по умолчанию
    // (тикет crm-pipedrive-look/40), в поясе проекта, как на экране (тикет 48).
    const laterAt = createFormat({
      ...DEFAULT_FORMAT_SETTINGS,
      language: 'uk',
      timeZone: PROJECT_ALPI.timezone,
    }).formatDateTime('2026-11-20T15:30:00.000Z')
    expect(entry?.textContent).toContain(`(Олена, ${laterAt})`)
    const reverted = within(dialog).getByRole('region', { name: 'Повернули' })
    expect(
      within(reverted)
        .getAllByRole('link')
        .map((a) => a.getAttribute('href')),
    ).toEqual([
      expect.stringContaining(`/deals/${DEAL_A}`),
      expect.stringContaining(`/deals/${DEAL_B}`),
    ])
    // Без названия (удалена окончательно или вне доступа) — как раньше, начало id.
    expect(
      within(reverted)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(['Угода «Ремонт офісу»', 'Угода b2000000'])

    // После закрытия список обновлён: архив уже откачен, откат — сверху без кнопки.
    fireEvent.click(
      within(dialog).getAllByRole('button', { name: 'Закрити' }).at(-1) as HTMLElement,
    )
    await waitFor(async () => {
      const all = await rows()
      const undone = all.filter(
        (row) =>
          row.textContent?.includes('Архівування угод') &&
          !row.textContent.includes('Скасовує') &&
          row.textContent.includes('Уже скасовано'),
      )
      expect(undone).toHaveLength(1)
      expect(all[0]?.textContent).toContain('Скасовує: Архівування угод')
    })
  }, 15000)

  it('после отмены «Задачі» не показывают прежнее из кэша (тикет crm-pipedrive-look/85)', async () => {
    const cache = new QueryClient()
    await renderAt(fakeHistoryApi(operations(), report()), 'uk', undefined, cache)
    // Список «Задач», открытый раньше: экран закрыт, ответ лежит в кэше.
    const tasks = tasksQueryKey(PROJECT_ALPI.id, 'list')
    cache.setQueryData(tasks, ['до скасування'])
    fireEvent.click(
      within(rowWith(await rows(), 'Архівування угод')).getByRole('button', { name: /^Скасувати/ }),
    )
    const dialog = await screen.findByRole('dialog', { name: /Архівування угод/ })
    const confirm = await within(dialog).findByRole('button', { name: 'Скасувати операцію' })
    expect(cache.getQueryData(tasks)).toEqual(['до скасування'])
    fireEvent.click(confirm)
    expect(
      await within(dialog).findByText(/^Готово: повернули 2/, {}, { timeout: 5000 }),
    ).toBeTruthy()
    await waitFor(() => expect(cache.getQueryData(tasks)).toBeUndefined())
  }, 15000)

  it('отказ предпросмотра — текст причины, без кнопки подтверждения', async () => {
    const history = fakeHistoryApi(operations(), report())
    history.refuse[ARCHIVE] = 'UNDO_FORBIDDEN'
    await renderAt(history)
    fireEvent.click(
      within(rowWith(await rows(), 'Архівування угод')).getByRole('button', { name: /^Скасувати/ }),
    )
    const dialog = await screen.findByRole('dialog', { name: /Архівування угод/ })
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Скасувати може ініціатор операції з правом «масові операції» або адміністратор.',
    )
    expect(within(dialog).queryByRole('button', { name: 'Скасувати операцію' })).toBeNull()
  })

  it('предпросмотр без возвращаемых записей — объяснение, подтверждение недоступно', async () => {
    const skippedOnly = report().map((item) => ({
      ...item,
      outcome: 'skipped' as const,
      reason: 'TRASHED_AFTER' as const,
    }))
    const history = await renderAt(fakeHistoryApi(operations(), skippedOnly))
    fireEvent.click(
      within(rowWith(await rows(), 'Архівування угод')).getByRole('button', { name: /^Скасувати/ }),
    )
    const dialog = await screen.findByRole('dialog', { name: /Архівування угод/ })
    expect(await within(dialog).findByText('Повернеться записів: 0. Пропущено: 3.')).toBeTruthy()
    expect(within(dialog).getByText('Видалено після операції: 3')).toBeTruthy()
    expect(
      within(dialog).getByText(
        'Повертати нічого: усі записи змінено після операції або недоступні.',
      ),
    ).toBeTruthy()
    const confirm = within(dialog).getByRole('button', { name: 'Скасувати операцію' })
    expect((confirm as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(confirm)
    expect(history.calls.some((c) => c.method === 'start')).toBe(false)
  })

  it('по-русски: заголовок, причина и кнопка', async () => {
    await renderAt(fakeHistoryApi(operations()), 'ru')
    const list = await screen.findByRole('list', { name: 'Операции за 30 дней' })
    const items = within(list).getAllByRole('listitem')
    expect(rowWith(items, 'Смена этапа').textContent).toContain(
      'Прошло 30 дней — отменить уже нельзя',
    )
    expect(
      within(rowWith(items, 'Архивирование сделок')).getByRole('button', { name: /^Отменить/ }),
    ).toBeTruthy()
  })

  it('пустой список — объяснение', async () => {
    await renderAt(fakeHistoryApi())
    expect(await screen.findByText('За 30 днів масових операцій не було.')).toBeTruthy()
  })

  it('пункт меню настроек ведёт на экран', async () => {
    const queryClient = new QueryClient()
    const router = createAppRouter({
      history: createMemoryHistory({ initialEntries: ['/settings'] }),
      auth: fakeAuthApi(),
      projects: fakeProjectsApi(),
      fields: fakeFieldsApi(),
      queryClient,
    })
    render(
      <I18nextProvider i18n={createI18n('uk')}>
        <QueryClientProvider client={queryClient}>
          <HistoryApiProvider api={fakeHistoryApi()}>
            <RouterProvider router={router} />
          </HistoryApiProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    )
    const link = await screen.findByRole('link', { name: 'Історія операцій' })
    expect(link.getAttribute('href')).toMatch(/\/settings\/history$/)
  })
})

// Тикет crm-pipedrive-look/87: в отчёте были `title`, `amount` и `custom.<код>`.
describe('отчёт отката: поля и записи названы словами', () => {
  const FIELD = fieldDef({
    groupId: 'group-1',
    code: 'city_code',
    nameUk: 'Місто',
    nameRu: 'Город',
  })
  const TEXTS = {
    uk: { undo: /^Скасувати/, archive: 'Архівування угод', confirm: 'Скасувати операцію' },
    ru: { undo: /^Отменить/, archive: 'Архивирование сделок', confirm: 'Отменить операцию' },
  } as const

  /** Строки отчёта отката с такими полями — текст после «·» до причины. */
  async function shownRows(items: Partial<FakeReportItem>[], language: Language) {
    const history = fakeHistoryApi(
      operations(),
      items.map((item, index) => ({
        entityType: 'deal',
        entityId: `${String(index).padStart(8, '0')}-0000-4000-9100-000000000001`,
        field: null,
        outcome: 'skipped',
        reason: 'NOT_UNDOABLE',
        detail: null,
        laterEdit: null,
        mergedIntoId: null,
        title: 'Запис',
        ...item,
      })),
    )
    // Запуск без возвращаемых записей окно не даёт — одна строка вернулась.
    history.report.push({
      ...(history.report[0] as FakeReportItem),
      entityId: DEAL_A,
      field: 'stageId',
      outcome: 'reverted',
      reason: null,
    })
    history.undoSteps = 0
    await renderAt(history, language, fakeCustomFieldsApi({ fields: [FIELD] }))
    const texts = TEXTS[language]
    const row = await screen.findByText(texts.archive)
    fireEvent.click(
      within(row.closest('li') as HTMLElement).getByRole('button', { name: texts.undo }),
    )
    const dialog = await screen.findByRole('dialog', { name: new RegExp(texts.archive) })
    const confirm = await within(dialog).findByRole('button', { name: texts.confirm })
    fireEvent.click(confirm)
    const list = await within(dialog).findByRole('region', {
      name: 'Пропустили',
    })
    await waitFor(() => expect(list.textContent).not.toContain('…'))
    return within(list)
      .getAllByRole('listitem')
      .map((item) => item.textContent ?? '')
  }

  it('uk и ru: «Назва», «Сума», имя пользовательского поля, поле без описания — без кода', async () => {
    const items = [
      { field: 'title' },
      { field: 'amount' },
      { field: 'custom.city_code' },
      { field: 'custom.removed_code' },
      { entityType: 'contact', field: 'ownerId' },
      { entityType: 'organization', field: 'name' },
      { entityType: 'task', field: 'some_new_field' },
      { reason: 'REFUSED' as const, detail: 'SOME_NEW_CODE' },
    ]
    expect(await shownRows(items, 'uk')).toEqual([
      'Угода «Запис» · Назва — Не скасовується',
      'Угода «Запис» · Сума — Не скасовується',
      'Угода «Запис» · Місто — Не скасовується',
      'Угода «Запис» · інше поле — Не скасовується',
      'Контакт «Запис» · Власник — Не скасовується',
      'Організація «Запис» · Назва — Не скасовується',
      'Задача «Запис» · інше поле — Не скасовується',
      'Угода «Запис» — Відмова',
    ])
    cleanup()
    const ru = await shownRows(items, 'ru')
    expect(ru[0]).toBe('Сделка «Запис» · Заголовок — Не отменяется')
    expect(ru[1]).toContain('· Стоимость —')
    expect(ru[2]).toContain('· Город —')
    expect(ru[3]).toContain('· другое поле —')
  })

  // Тикет crm-history/16.
  it.each([
    {
      language: 'uk' as const,
      note: 'Нотатка 00000000 — Видалено після операції · залишається в кошику, за потреби відновіть вручну: Угода «Курс»',
      deal: 'Угода «Збій» — Відмова: етап видалено · залишається в кошику, за потреби відновіть вручну',
      plain: 'Нотатка 00000002 — Видалено після операції',
      parent: 'Угода «Курс»',
    },
    {
      language: 'ru' as const,
      note: 'Заметка 00000000 — Удалено после операции · остаётся в корзине, при необходимости восстановите вручную: Сделка «Курс»',
      deal: 'Сделка «Збій» — Отказ: этап удалён · остаётся в корзине, при необходимости восстановите вручную',
      plain: 'Заметка 00000002 — Удалено после операции',
      parent: 'Сделка «Курс»',
    },
  ])(
    '$language: запись осталась в корзине — отчёт говорит это словами; у заметки — ссылка на её сделку, если смотрящий её видит',
    async ({ language, note, deal, plain, parent }) => {
      const trashed = { entityType: 'note', title: null, reason: 'TRASHED_AFTER' as const }
      const rows = await shownRows(
        [
          {
            ...trashed,
            trash: { parent: { entityType: 'deal', entityId: DEAL_B, title: 'Курс' } },
          },
          { title: 'Збій', reason: 'REFUSED', detail: 'STAGE_DELETED', trash: { parent: null } },
          trashed,
        ],
        language,
      )
      expect(rows).toEqual([note, deal, plain])
      expect(screen.getByRole('link', { name: parent }).getAttribute('href')).toContain(
        `/deals/${DEAL_B}`,
      )
    },
  )

  it.each(['uk', 'ru'] as const)('%s: у каждого поля истории есть название', async (language) => {
    const items = Object.entries(apiHistoryFields()).flatMap(([entityType, fields]) =>
      fields.map((field) => ({ entityType, field })),
    )
    const shown = await shownRows(items, language)
    expect(shown).toHaveLength(items.length)
    const names = shown.map((text) => / · (.+) — /.exec(text)?.[1])
    for (const [index, { entityType, field }] of items.entries()) {
      expect(names[index], `${entityType}.${field}`).toMatch(/^[^a-z]+$|^Email$/)
      expect(names[index], `${entityType}.${field}`).not.toMatch(/інше поле|другое поле/)
    }
  })
})
