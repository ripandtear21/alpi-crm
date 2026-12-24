import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { expect, it } from 'vitest'
import { createI18n, type Language } from '../../i18n/index.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { fakeTimelineApi } from './fake-timeline-api.ts'
import { Timeline } from './timeline.tsx'
import type { TimelineItem } from './timeline-api.ts'

// Просмотр вебинара в «Історії» (тикет crm-intake/17): название, когда и сколько смотрел, остальные
// поля под «Усі дані», источник вместо автора. Данные — выдуманные.

const view = (fields: Partial<NonNullable<TimelineItem['webinarView']>> = {}): TimelineItem => ({
  kind: 'webinar_view',
  id: 'view-1',
  occurredAt: '2026-12-01T12:05:00.000Z',
  actorId: null,
  actorApiKeyId: null,
  actorName: 'Вебінарна платформа',
  webinarView: {
    webinar: 'Продажі 2027',
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: null,
    minutes: 58,
    registered: true,
    extra: { percent: 91, buttons: ['купити'] },
    phone: null,
    dialCode: null,
    email: null,
    ...fields,
  },
})

async function renderView(item: TimelineItem, language: Language = 'uk') {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <Timeline
          api={fakeTimelineApi([item])}
          projectId="project-1"
          entity="contacts"
          id="contact-1"
          currentUserId="user-1"
          canWrite={false}
          canDeleteOthers={false}
        />
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return screen.findByRole('article', {
    name: language === 'uk' ? 'Перегляд вебінару' : 'Просмотр вебинара',
  })
}

it('показывает вебинар, начало, минуты, источник и остальные поля; чего не прислали — не показано', async () => {
  const card = await renderView(view())
  expect(card.textContent).toContain('Перегляд вебінару: Продажі 2027')
  expect(card.textContent).toMatch(/Почав: 01\.12\.2026 \d\d:00 · Переглянуто: 58 хв/)
  expect(card.textContent).not.toContain('Вийшов')
  expect(card.textContent).not.toContain('не знайдено')
  expect(within(card).getByText('Вебінарна платформа')).toBeTruthy()
  const data = within(card).getByText('Усі дані').closest('details') as HTMLElement
  expect(data.textContent).toContain('percent:91')
  expect(data.textContent).toContain('buttons:["купити"]')
  expect(data.textContent).not.toContain('Телефон')
  expect(await axeViolations(card)).toEqual([])
})

it('телефон и email, которых у клиента нет, — под «Усі дані», даже если других полей нет', async () => {
  const card = await renderView(
    view({ extra: {}, phone: '067 000 00 00', dialCode: '+380', email: 'Inshyi@example.com' }),
  )
  const data = within(card).getByText('Усі дані').closest('details') as HTMLElement
  expect(data.textContent).toContain('Телефон:+380 067 000 00 00')
  expect(data.textContent).toContain('Email:Inshyi@example.com')
})

it('нет регистрации — пометка; контакт не виден или полей нет — «Усі дані» нет; тексты по-русски', async () => {
  const card = await renderView(
    view({ registered: false, startedAt: null, minutes: null, extra: null }),
    'ru',
  )
  expect(card.textContent).toContain('Просмотр вебинара: Продажі 2027')
  expect(card.textContent).toContain('Регистрация на этот вебинар не найдена')
  expect(within(card).queryByText('Все данные')).toBeNull()
})
