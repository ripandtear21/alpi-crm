import type { AuditEntry, ProjectAuditAction } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { sampleContact } from '../../components/contact-form/fake-contacts-api.ts'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { fakePreferencesApi } from '../../format/fake-preferences-api.ts'
import type { PreferencesApi } from '../../format/preferences-api.ts'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import {
  type FakeMergesApi,
  fakeMergesApi,
  sampleMerge,
} from '../contacts/merge/fake-merges-api.ts'
import { MergesApiProvider } from '../contacts/merge/merges-api.tsx'
import { fakeDealCardApi, sampleDeal } from '../deals/$dealId/fake-deal-card-api.ts'
import { DealMergesApiProvider } from '../deals/$dealId/merge/deal-merges-api.tsx'
import {
  type FakeDealMergesApi,
  fakeDealMergesApi,
} from '../deals/$dealId/merge/fake-deal-merges-api.ts'
import { accessOf } from './fake-access.ts'
import { type FakeAuditApi, fakeAuditApi } from './fake-audit-api.ts'

// Экран «Настройки → журнал» в настоящем дереве маршрутов (вошедший пользователь, подставные API).

async function renderAudit(
  language: Language = 'uk',
  audit: FakeAuditApi = fakeAuditApi(),
  {
    merges = fakeMergesApi({ contacts: () => [] }),
    dealMerges = fakeDealMergesApi({ cards: fakeDealCardApi() }),
    preferences,
  }: {
    merges?: FakeMergesApi
    dealMerges?: FakeDealMergesApi
    preferences?: PreferencesApi
  } = {},
) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/settings/audit'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    audit,
    queryClient,
    ...(preferences ? { preferences } : {}),
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <MergesApiProvider api={merges}>
          <DealMergesApiProvider api={dealMerges}>
            <RouterProvider router={router} />
          </DealMergesApiProvider>
        </MergesApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return audit
}

/** Строки таблицы без заголовка: текст ячеек «действие | что изменилось». */
async function rows(): Promise<string[]> {
  const table = await screen.findByRole('table')
  return within(table)
    .getAllByRole('row')
    .slice(1)
    .map((row) => {
      const cells = within(row).getAllByRole('cell')
      return `${cells[1]?.textContent} | ${cells[2]?.textContent} | ${cells[3]?.textContent}`
    })
}

describe('экран журнала', () => {
  it('обязательные поля воронки — названиями; закрытые для роли и свои поля записей — числом', async () => {
    const entry = (
      id: string,
      requiredFields: { field?: string; fieldId?: string; stageId: string | null }[],
    ) => ({
      id: `00000000-0000-4000-8000-0000000000${id}`,
      occurredAt: '2026-12-24T10:00:00.000Z',
      actor: { id: 'u-1', name: 'Олена', email: 'olena@example.test' },
      apiKey: null,
      ip: null,
      action: 'pipeline.updated' as const,
      entityType: 'pipeline',
      entityId: '00000000-0000-4000-8000-0000000000aa',
      entityName: null,
      details: { name: 'ALPI', before: { requiredFields: [] }, after: { requiredFields } },
    })
    const first = [
      entry('a1', [
        { field: 'amount', stageId: '00000000-0000-4000-8000-0000000000ab' },
        { field: 'contactEmail', stageId: null },
        { field: 'participants', stageId: null },
        { field: 'contactJobTitle', stageId: null },
        { field: 'organizationAddress', stageId: null },
        // Своё поле контакта (тикет crm-fields/12) — без названия.
        { fieldId: '00000000-0000-4000-8000-0000000000ac', stageId: null },
      ]),
      entry('a2', []),
    ]
    const own = '1 власне поле контакту чи організації'
    await renderAudit('uk', fakeAuditApi({ first }))
    await waitFor(async () =>
      expect((await rows())[0]).toContain(
        `ALPI: обов’язкові поля угоди: Сума, Email контакту, Учасники, Посада контакту, Адреса організації, ${own}`,
      ),
    )
    expect((await rows())[1]).toContain('ALPI: обов’язкових полів угоди немає')
    cleanup()

    // Без права смотреть контакты: поля тикета 11 названы, как раньше, прочие поля контакта — числом.
    const access = accessOf('admin')
    access.permissions.actions.contacts = []
    await renderAudit('uk', fakeAuditApi({ first, access }))
    await waitFor(async () =>
      expect((await rows())[0]).toContain(
        `ALPI: обов’язкові поля угоди: Сума, Email контакту, Адреса організації, 2 поля, недоступні вашій ролі, ${own}`,
      ),
    )
    expect((await rows())[0]).not.toContain('Посада контакту')
  })

  it("слияние сделок (тикет crm-intake/02): запись с «Скасувати об'єднання», откат из журнала", async () => {
    const survivorId = '00000000-0000-4000-8000-0000000000b1'
    const mergedId = '00000000-0000-4000-8000-0000000000b2'
    const cards = fakeDealCardApi({
      deals: [
        sampleDeal({ id: survivorId, title: 'Курс' }),
        sampleDeal({ id: mergedId, title: 'Консультація' }),
      ],
    })
    const dealMerges = fakeDealMergesApi({ cards })
    const { merge } = await dealMerges.merge('p', survivorId, mergedId)
    const entry = (action: 'deal.merged' | 'deal.unmerged', id: string, occurredAt: string) => ({
      id,
      occurredAt,
      actor: { id: 'u-1', name: 'Олена', email: 'olena@example.test' },
      apiKey: null,
      ip: null,
      action,
      entityType: 'deal',
      entityId: survivorId,
      entityName: null,
      details: { mergeId: merge.id, mergedDealId: mergedId },
    })
    const now = new Date().toISOString()
    await renderAudit(
      'uk',
      fakeAuditApi({
        first: [
          entry('deal.unmerged', '00000000-0000-4000-8000-000000000094', now),
          entry('deal.merged', '00000000-0000-4000-8000-000000000093', now),
          // Слияние старше 30 дней — без кнопки: откат уже недоступен.
          entry('deal.merged', '00000000-0000-4000-8000-000000000092', '2020-01-01T00:00:00.000Z'),
        ],
      }),
      { dealMerges },
    )
    expect((await rows()).slice(0, 3)).toEqual([
      `Олена | Об'єднання угод скасовано | Угода ${mergedId} знову окремо від ${survivorId}`,
      `Олена | Угоди об'єднано | Угоду ${mergedId} об'єднано з ${survivorId} Скасувати об'єднання`,
      `Олена | Угоди об'єднано | Угоду ${mergedId} об'єднано з ${survivorId}`,
    ])
    fireEvent.click(screen.getByRole('button', { name: "Скасувати об'єднання" }))
    const confirm = await screen.findByRole('dialog', { name: "Скасувати об'єднання?" })
    fireEvent.click(within(confirm).getByRole('button', { name: "Скасувати об'єднання" }))
    await screen.findByRole('dialog', { name: "Об'єднання скасовано" })
    expect(dealMerges.calls).toContain(`undo ${merge.id}`)
  })

  it('запись с автором-ключом API: название ключа и пометка «ключ API»', async () => {
    await renderAudit(
      'uk',
      fakeAuditApi({
        first: [
          {
            id: '00000000-0000-4000-8000-000000000099',
            occurredAt: '2026-11-04T12:01:00.000Z',
            actor: null,
            apiKey: { id: 'k-1', name: 'Робот n8n' },
            ip: '203.0.113.9',
            action: 'api_key.request',
            entityType: 'api_key',
            entityId: 'k-1',
            entityName: null,
            details: { method: 'POST', path: '/v1/deals', status: 201 },
          },
        ],
      }),
    )
    expect((await rows())[0]).toMatch(/^Робот n8n \(ключ API\) \| Зміна через ключ API \| /)
  })

  describe('закрепление заметки (тикет crm-pipedrive-look/02): действие и чья заметка', () => {
    const pinEntries = [
      {
        id: '00000000-0000-4000-8000-000000000096',
        occurredAt: '2026-12-06T12:02:00.000Z',
        actor: null,
        apiKey: { id: 'k-1', name: 'Робот n8n' },
        ip: '203.0.113.9',
        action: 'note.pinned' as const,
        entityType: 'note',
        entityId: '00000000-0000-4000-8000-000000000095',
        entityName: null,
        details: { recordType: 'deal', recordId: 'd-1' },
      },
      {
        id: '00000000-0000-4000-8000-000000000094',
        occurredAt: '2026-12-06T12:01:00.000Z',
        actor: { id: 'u-head', name: 'Петро', email: 'petro@example.test' },
        apiKey: null,
        ip: '203.0.113.7',
        action: 'note.unpinned' as const,
        entityType: 'note',
        entityId: '00000000-0000-4000-8000-000000000095',
        entityName: null,
        details: { recordType: 'contact', recordId: 'c-1' },
      },
    ]

    it('uk', async () => {
      await renderAudit('uk', fakeAuditApi({ first: pinEntries }))
      expect((await rows()).slice(0, 2)).toEqual([
        'Робот n8n (ключ API) | Закріплено нотатку | нотатка угоди d-1',
        'Петро | Відкріплено нотатку | нотатка контакту c-1',
      ])
    })

    it('ru', async () => {
      await renderAudit('ru', fakeAuditApi({ first: pinEntries }))
      expect((await rows()).slice(0, 2)).toEqual([
        'Робот n8n (ключ API) | Закреплена заметка | заметка сделки d-1',
        'Петро | Откреплена заметка | заметка контакта c-1',
      ])
    })
  })

  // Тикет crm-pipedrive-look/87: вместо `deals.trash` и id — слова и имена.
  describe('без технических кодов', () => {
    const A = '00000000-0000-4000-8000-0000000000c1'
    const B = '00000000-0000-4000-8000-0000000000c2'
    let counter = 0
    const entry = <T extends Partial<AuditEntry<ProjectAuditAction>>>(rest: T) => {
      counter += 1
      return {
        id: `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`,
        occurredAt: '2026-12-23T10:00:00.000Z',
        actor: { id: 'u-1', name: 'Олена', email: 'olena@example.test' },
        apiKey: null,
        ip: null,
        entityType: null,
        entityId: null,
        entityName: null,
        details: {},
        ...rest,
      }
    }
    const bulk = (action: string) =>
      entry({ action: 'bulk.started' as const, details: { action, selection: 'ids', count: 2 } })
    const exported = (list: string) =>
      entry({ action: 'export.downloaded' as const, details: { list } })
    const entries = [
      bulk('deals.trash'),
      bulk('deals.stage'),
      bulk('deals.archive'),
      bulk('deals.unarchive'),
      bulk('deals.assign'),
      bulk('deals.transfer'),
      bulk('history.undo'),
      bulk('deals.some_new_action'),
      exported('deals'),
      exported('contacts'),
      exported('organizations'),
      entry({
        action: 'contact.merged' as const,
        entityId: A,
        details: { mergedContactId: B },
        titles: { [A]: 'Ірина', [B]: 'Олег' },
      }),
      entry({
        action: 'deal.unmerged' as const,
        entityId: A,
        details: { mergedDealId: B },
        titles: { [A]: 'Курс', [B]: 'Консультація' },
      }),
      entry({
        action: 'note.pinned' as const,
        details: { recordType: 'deal', recordId: A },
        titles: { [A]: 'Курс' },
      }),
    ]

    it.each([
      [
        'uk',
        [
          'Видалення угод у кошик',
          'Зміна етапу',
          'Архівування угод',
          'Повернення угод з архіву',
          'Зміна відповідального',
          'Передача угод',
          'Скасування операції',
          'інша масова операція',
          'угоди',
          'контакти',
          'організації',
          "Контакт «Олег» об'єднано з «Ірина»",
          'Угода «Консультація» знову окремо від «Курс»',
          'нотатка угоди «Курс»',
        ],
      ],
      [
        'ru',
        [
          'Удаление сделок в корзину',
          'Смена этапа',
          'Архивирование сделок',
          'Возврат сделок из архива',
          'Смена ответственного',
          'Передача сделок',
          'Отмена операции',
          'другая массовая операция',
          'сделки',
          'контакты',
          'организации',
          'Контакт «Олег» объединён с «Ірина»',
          'Сделка «Консультація» снова отдельно от «Курс»',
          'заметка сделки «Курс»',
        ],
      ],
    ] as const)('%s: операции, выгрузки и слияния', async (language, expected) => {
      await renderAudit(language, fakeAuditApi({ first: entries }))
      const shown = (await rows()).slice(0, entries.length).map((row) => row.split(' | ')[2])
      expect(shown).toEqual(expected)
      for (const text of shown) expect(text).not.toMatch(/[a-z]+\.[a-z]+|0000-/)
    })
  })

  it('«догнать события с даты» (тикет crm-api/09): адрес, дата и сколько поставлено', async () => {
    const caughtUp = {
      id: '00000000-0000-4000-8000-000000000098',
      occurredAt: '2026-11-26T12:01:00.000Z',
      actor: null,
      apiKey: null,
      ip: null,
      action: 'webhook_endpoint.caught_up' as const,
      entityType: 'webhook_endpoint',
      entityId: '00000000-0000-4000-8000-000000000097',
      entityName: null,
      details: {
        url: 'https://hooks.example.test/n8n',
        since: '2026-11-21T00:00:00.000Z',
        queued: 7,
      },
    }
    await renderAudit('uk', fakeAuditApi({ first: [caughtUp] }))
    expect((await rows())[0]).toMatch(
      /\| Наздогнано події вебхука \| https:\/\/hooks\.example\.test\/n8n: події з .+, у черзі: 7$/,
    )
  })

  it('источник: куда теперь идёт регистрация (тикет crm-intake/13)', async () => {
    const updated = {
      id: '00000000-0000-4000-8000-000000000099',
      occurredAt: '2026-12-23T12:01:00.000Z',
      actor: null,
      apiKey: null,
      ip: null,
      action: 'intake_source.updated' as const,
      entityType: 'intake_source',
      entityId: '00000000-0000-4000-8000-000000000096',
      entityName: null,
      details: {
        before: { name: 'Консультації', dealMode: 'open_deal' },
        after: { name: 'Консультації', dealMode: 'new_deal' },
      },
    }
    await renderAudit('uk', fakeAuditApi({ first: [updated] }))
    expect((await rows())[0]).toMatch(
      /\| Змінено джерело реєстрацій \| Консультації: завжди нова угода$/,
    )
  })

  it('команды участника (тикет crm-build/30): добавлен, убран, без тимлида остались две; прежние записи читаются', async () => {
    const entry = {
      occurredAt: '2026-12-24T12:00:00.000Z',
      actor: null,
      apiKey: null,
      ip: null,
      entityType: 'user',
      entityId: 'u-taras',
      entityName: 'Тарас',
    }
    const north = { id: 'north', name: 'Північ' }
    const south = { id: 'south', name: 'Південь' }
    await renderAudit(
      'uk',
      fakeAuditApi({
        first: [
          {
            ...entry,
            id: 'a-1',
            action: 'member.team_added' as const,
            details: { after: { teamId: north.id, teamName: north.name } },
          },
          {
            ...entry,
            id: 'a-2',
            action: 'member.team_removed' as const,
            details: { before: { teamId: north.id, teamName: north.name } },
          },
          {
            ...entry,
            id: 'a-3',
            action: 'member.disabled' as const,
            details: { ledTeams: [north, south] },
          },
          // До тикета: команда у человека была одна.
          {
            ...entry,
            id: 'a-4',
            action: 'member.disabled' as const,
            details: { ledTeam: north },
          },
          {
            ...entry,
            id: 'a-5',
            action: 'member.team_changed' as const,
            details: { before: { teamName: north.name }, after: { teamName: south.name } },
          },
        ],
      }),
    )
    expect((await rows()).slice(0, 5).map((row) => row.split(' | ').slice(1).join(' | '))).toEqual([
      'Додано до команди | Тарас → Північ',
      'Прибрано з команди | Тарас — Північ',
      'Вимкнено учасника | Тарас; без тімліда залишилися команди: Північ, Південь',
      'Вимкнено учасника | Тарас; команда Північ залишилася без тімліда',
      'Змінено команду учасника | Тарас: Північ → Південь',
    ])
  })

  it('источник: изменилось другое — «змінено налаштування» (тикет crm-intake/16)', async () => {
    const updated = {
      id: '00000000-0000-4000-8000-000000000099',
      occurredAt: '2026-12-23T12:01:00.000Z',
      actor: null,
      apiKey: null,
      ip: null,
      action: 'intake_source.updated' as const,
      entityType: 'intake_source',
      entityId: '00000000-0000-4000-8000-000000000096',
      entityName: null,
      details: {
        before: { name: 'Консультації', dealMode: 'open_deal' },
        after: { name: 'Консультації 2', dealMode: 'open_deal' },
      },
    }
    await renderAudit('uk', fakeAuditApi({ first: [updated] }))
    expect((await rows())[0]).toMatch(
      /\| Змінено джерело реєстрацій \| Консультації 2: змінено налаштування$/,
    )
  })

  it('сохранённые фильтры (тикет crm-filters/04): название; у изменения — «было → стало»', async () => {
    const entry = {
      occurredAt: '2026-12-03T12:00:00.000Z',
      actor: null,
      apiKey: null,
      ip: null,
      entityType: 'saved_filter',
      entityId: '00000000-0000-4000-8000-000000000095',
      entityName: null,
    }
    await renderAudit(
      'uk',
      fakeAuditApi({
        first: [
          {
            ...entry,
            id: '00000000-0000-4000-8000-000000000094',
            action: 'saved_filter.updated' as const,
            details: { name: 'Гарячі', before: { name: 'Теплі' }, after: { name: 'Гарячі' } },
          },
          {
            ...entry,
            id: '00000000-0000-4000-8000-000000000093',
            action: 'saved_filter.created' as const,
            details: { after: { name: 'Теплі', type: 'deals', visibility: 'project' } },
          },
        ],
      }),
    )
    const [updated, created] = await rows()
    expect(updated).toMatch(/\| Змінено збережений фільтр \| Теплі → Гарячі$/)
    expect(created).toMatch(/\| Створено збережений фільтр \| Теплі$/)
  })

  it('закрытая строка о прежней копии сделки (тикет crm-pipedrive-sync/42): номер или что его нет', async () => {
    const entry = (n: number, pipedriveId: string | null) => ({
      id: `00000000-0000-4000-8000-00000000009${n}`,
      occurredAt: '2026-12-24T12:00:00.000Z',
      actor: null,
      apiKey: null,
      ip: null,
      action: 'pipedrive_issue.closed' as const,
      entityType: 'deal',
      entityId: '00000000-0000-4000-8000-000000000090',
      entityName: null,
      details: { pipedriveId, left: null },
    })
    await renderAudit('uk', fakeAuditApi({ first: [entry(2, '1001'), entry(1, null)] }))
    const [numbered, bare] = await rows()
    const closed = (deal: string) =>
      `Закрито проблему синхронізації | у попередньої копії угоди ${deal} залишилося створене в CRM`
    expect(numbered).toContain(closed('№ 1001'))
    expect(bare).toContain(closed('без номера'))
  })

  it("слияние контактов (тикет crm-intake/01): запись с «Скасувати об'єднання», откат из журнала", async () => {
    const survivorId = '00000000-0000-4000-8000-0000000000a1'
    const mergedId = '00000000-0000-4000-8000-0000000000a2'
    const record = sampleMerge({
      survivorId,
      mergedId,
      mergedContact: { id: mergedId, firstName: 'Олег', lastName: null },
    })
    const merges = fakeMergesApi({
      contacts: () => [
        sampleContact({ id: survivorId, firstName: 'Ірина', lastName: null }),
        sampleContact({ id: mergedId, firstName: 'Олег', lastName: null }),
      ],
    })
    merges.merges.push(record)
    const dealMerges = fakeDealMergesApi({ cards: fakeDealCardApi() })
    const entry = (action: 'contact.merged' | 'contact.unmerged', id: string) => ({
      id,
      occurredAt: new Date().toISOString(),
      actor: { id: 'u-1', name: 'Олена', email: 'olena@example.test' },
      apiKey: null,
      ip: null,
      action,
      entityType: 'contact',
      entityId: survivorId,
      entityName: null,
      details: { mergeId: record.id, mergedContactId: mergedId },
    })
    await renderAudit(
      'uk',
      fakeAuditApi({
        first: [
          entry('contact.unmerged', '00000000-0000-4000-8000-000000000096'),
          entry('contact.merged', '00000000-0000-4000-8000-000000000095'),
        ],
      }),
      { merges, dealMerges },
    )
    expect((await rows()).slice(0, 2)).toEqual([
      `Олена | Об'єднання контактів скасовано | Контакт ${mergedId} знову окремо від ${survivorId}`,
      `Олена | Контакти об'єднано | Контакт ${mergedId} об'єднано з ${survivorId} Скасувати об'єднання`,
    ])
    fireEvent.click(screen.getByRole('button', { name: "Скасувати об'єднання" }))
    const confirm = await screen.findByRole('dialog', { name: "Скасувати об'єднання?" })
    fireEvent.click(within(confirm).getByRole('button', { name: "Скасувати об'єднання" }))
    await screen.findByRole('dialog', { name: "Об'єднання скасовано" })
    expect(merges.calls).toContain(`undo ${record.id}`)
    // Откат слияния контактов идёт клиентом контактов, не сделок.
    expect(dealMerges.calls.filter((call) => call.startsWith('undo'))).toEqual([])
  })

  // Время записи и дата «з …» — модулем формата по личным настройкам (тикет
  // crm-pipedrive-look/40); время записи — с секундами: порядок событий одной минуты. Экран
  // показывает моменты в поясе проекта (тикет crm-pipedrive-look/48).
  describe('формат дат по личным настройкам', () => {
    const caughtUp = {
      id: '00000000-0000-4000-8000-000000000096',
      // 15:13:07 и 09:05 по Киеву (UTC+2): пояс проекта (тикет crm-pipedrive-look/48).
      occurredAt: '2026-11-26T13:13:07.000Z',
      actor: null,
      apiKey: null,
      ip: null,
      action: 'webhook_endpoint.caught_up' as const,
      entityType: 'webhook_endpoint',
      entityId: '00000000-0000-4000-8000-000000000097',
      entityName: null,
      details: {
        url: 'https://hooks.example.test/n8n',
        since: '2026-11-21T07:05:00.000Z',
        queued: 7,
      },
    }
    /** Время и «что изменилось» первой записи. */
    async function first(): Promise<string[]> {
      const table = await screen.findByRole('table')
      const cells = within(within(table).getAllByRole('row')[1] as HTMLElement).getAllByRole('cell')
      return [cells[0]?.textContent ?? '', cells[3]?.textContent ?? '']
    }

    it('dmy и 24h (по умолчанию): «26.11.2026 15:13:07», «з 21.11.2026 09:05»', async () => {
      await renderAudit('uk', fakeAuditApi({ first: [caughtUp] }))
      expect(await first()).toEqual([
        '26.11.2026 15:13:07',
        'https://hooks.example.test/n8n: події з 21.11.2026 09:05, у черзі: 7',
      ])
    })

    it('us и 12h: «Nov 26, 2026, 3:13:07 PM», «з Nov 21, 2026, 9:05 AM»', async () => {
      const preferences = fakePreferencesApi({
        language: 'uk',
        dateFormat: 'us',
        timeFormat: '12h',
      })
      await renderAudit('uk', fakeAuditApi({ first: [caughtUp] }), { preferences })
      await waitFor(async () =>
        expect(await first()).toEqual([
          'Nov 26, 2026, 3:13:07\u00a0PM',
          'https://hooks.example.test/n8n: події з Nov 21, 2026, 9:05\u00a0AM, у черзі: 7',
        ]),
      )
    })
  })

  it('записи новые сверху: кто, действие, «было → стало»', async () => {
    await renderAudit('uk')
    expect(await rows()).toEqual([
      'Олена | Змінено роль учасника | Іван: Менеджер → Керівник',
      'Петро | Створено роль | Стажер',
      'Олена | Змінено роль | Стажер → Практикант',
    ])
    expect(screen.getAllByText('203.0.113.7')).toHaveLength(3)
  })

  it('фильтр по действию и по пользователю уходит в API', async () => {
    const audit = await renderAudit('uk')
    await rows()
    fireEvent.change(screen.getByRole('combobox', { name: 'Дія' }), {
      target: { value: 'role.created' },
    })
    await waitFor(async () => expect(await rows()).toEqual(['Петро | Створено роль | Стажер']))
    expect(audit.calls.at(-1)).toEqual({ action: 'role.created' })

    fireEvent.change(screen.getByRole('combobox', { name: 'Дія' }), { target: { value: '' } })
    const actor = screen.getByRole('combobox', { name: 'Користувач' })
    await within(actor).findByRole('option', { name: 'Олена (olena@example.test)' })
    fireEvent.change(actor, { target: { value: 'u-admin' } })
    await waitFor(async () => expect(await rows()).toHaveLength(2))
    expect(audit.calls.at(-1)).toEqual({ actor: 'u-admin' })
  })

  it('следующая страница — кнопкой, по курсору', async () => {
    const audit = await renderAudit('uk', fakeAuditApi({ pageSize: 2 }))
    expect(await rows()).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Показати ще' }))
    await waitFor(async () => expect(await rows()).toHaveLength(3))
    expect(audit.calls.at(-1)).toEqual({ cursor: '2' })
    expect(screen.queryByRole('button', { name: 'Показати ще' })).toBeNull()
  })

  it('без права «настройки проекта» — сообщение, а не журнал (ru)', async () => {
    await renderAudit('ru', fakeAuditApi({ deny: true }))
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Нет права «Доступ к настройкам проекта» в этом проекте.',
    )
    expect(screen.queryByRole('table')).toBeNull()
  })
})
