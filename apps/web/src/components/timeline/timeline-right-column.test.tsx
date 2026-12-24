import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { accessOf } from '../../routes/deals/$dealId/fake-deal-card-api.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { fakeTasksApi, FAKE_TASK_IDS as ids } from '../task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../task-form/tasks-api-context.tsx'
import { type FakeTimelineApi, fakeTimelineApi } from './fake-timeline-api.ts'
import { Focus } from './focus.tsx'
import { Timeline } from './timeline.tsx'
import type { TimelineItem } from './timeline-api.ts'

// Правая колонка записи (тикет crm-pipedrive-look/55): «Нотатки» (панель ввода), «Фокус» и
// «Історія» — одинаковые карточки с padding 16 px; чипы «Історії» и вкладки панели ввода — один
// компонент Tabs (роль tab, выбранная — aria-selected) и один стиль, ряд переносится; действия
// без горизонтального поля стоят по левому краю текста; «Видалити нотатку» — в меню «⋯» заметки.
// Имена вымышленные.

const OTHER = '00000000-0000-4000-9300-0000000000ff'

let n = 0
function note(text: string, actorId: string = ids.me): TimelineItem {
  n += 1
  const at = `2026-11-${String(n).padStart(2, '0')}T10:00:00.000Z`
  return {
    kind: 'note',
    id: `00000000-0000-4000-9300-5000000000${String(n).padStart(2, '0')}`,
    occurredAt: at,
    actorId,
    actorName: actorId === ids.me ? 'Я Менеджер' : 'Інша Менеджерка',
    note: { text, truncated: false, updatedAt: at },
  }
}

function renderTimeline({
  timeline = fakeTimelineApi([]),
  canWrite = true,
  canDeleteOthers = false,
}: {
  timeline?: FakeTimelineApi
  canWrite?: boolean
  canDeleteOthers?: boolean
} = {}) {
  const tasks = fakeTasksApi()
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <TasksApiProvider api={tasks}>
          <main>
            <Timeline
              api={timeline}
              projectId="project-1"
              entity="deals"
              id={ids.deal}
              currentUserId={ids.me}
              canWrite={canWrite}
              canDeleteOthers={canDeleteOthers}
              focus={
                <Focus
                  api={timeline}
                  projectId="project-1"
                  entity="deals"
                  id={ids.deal}
                  currentUserId={ids.me}
                  permissions={accessOf('admin', ids.me).permissions}
                />
              }
            />
          </main>
        </TasksApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return timeline
}

/** Карточка заметки «Історії» по её тексту. */
async function historyNote(text: string): Promise<HTMLElement> {
  const list = await screen.findByRole('list', { name: 'Історія' })
  return within(list).findByRole('article', {
    name: (_name, el) => !!el.textContent?.includes(text),
  })
}

const filterTabs = () => screen.getByRole('tablist', { name: 'Що показати в історії' })
const composerTabs = () => screen.getByRole('tablist', { name: 'Додати до історії' })

describe('«Видалити нотатку» — в меню «⋯» заметки', () => {
  it('пункт меню спрашивает подтверждение и удаляет заметку, как раньше', async () => {
    const timeline = renderTimeline({ timeline: fakeTimelineApi([note('Зайва нотатка')]) })
    const card = await historyNote('Зайва нотатка')
    // Отдельной кнопки на карточке больше нет.
    expect(within(card).queryByRole('button', { name: 'Видалити нотатку' })).toBeNull()

    await userEvent.click(within(card).getByRole('button', { name: 'Дії з нотаткою' }))
    const menu = await screen.findByRole('menu', { name: 'Дії з нотаткою' })
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Закріпити', 'Видалити нотатку'])
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Видалити нотатку' }))

    // Подтверждение на месте, как у прежней кнопки; фокус — на нём, а не на кнопке меню.
    const confirm = within(card).getByRole('button', { name: 'Так, видалити' })
    await waitFor(() => expect(document.activeElement).toBe(confirm))
    await userEvent.click(confirm)
    await waitFor(() => expect(screen.getByText('Історія порожня.')).toBeTruthy())
    expect(timeline.items).toHaveLength(0)
  })

  it('«Скасувати» оставляет заметку', async () => {
    const timeline = renderTimeline({ timeline: fakeTimelineApi([note('Потрібна нотатка')]) })
    const card = await historyNote('Потрібна нотатка')
    await userEvent.click(within(card).getByRole('button', { name: 'Дії з нотаткою' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Видалити нотатку' }))
    await userEvent.click(within(card).getByRole('button', { name: 'Скасувати' }))
    expect(within(card).queryByRole('button', { name: 'Так, видалити' })).toBeNull()
    expect(timeline.items).toHaveLength(1)
  })

  it('чужая заметка: без права «удалять» в меню нет «Видалити нотатку», с правом — есть', async () => {
    renderTimeline({ timeline: fakeTimelineApi([note('Чужа нотатка', OTHER)]) })
    const card = await historyNote('Чужа нотатка')
    await userEvent.click(within(card).getByRole('button', { name: 'Дії з нотаткою' }))
    expect(
      within(await screen.findByRole('menu'))
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Закріпити'])
  })

  it('без права менять запись, но с правом «удалять»: в меню только «Видалити нотатку»', async () => {
    renderTimeline({
      timeline: fakeTimelineApi([note('Чужа нотатка', OTHER)]),
      canWrite: false,
      canDeleteOthers: true,
    })
    const card = await historyNote('Чужа нотатка')
    await userEvent.click(within(card).getByRole('button', { name: 'Дії з нотаткою' }))
    expect(
      within(await screen.findByRole('menu'))
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Видалити нотатку'])
  })

  it('без обоих прав у заметки нет меню', async () => {
    renderTimeline({ timeline: fakeTimelineApi([note('Чужа нотатка', OTHER)]), canWrite: false })
    const card = await historyNote('Чужа нотатка')
    expect(within(card).queryByRole('button', { name: 'Дії з нотаткою' })).toBeNull()
  })

  it('axe: заметка с открытым меню и с подтверждением удаления — без нарушений', async () => {
    renderTimeline({ timeline: fakeTimelineApi([note('Зайва нотатка')]) })
    const card = await historyNote('Зайва нотатка')
    await userEvent.click(within(card).getByRole('button', { name: 'Дії з нотаткою' }))
    await screen.findByRole('menu')
    expect(await axeViolations(card)).toEqual([])
    await userEvent.click(screen.getByRole('menuitem', { name: 'Видалити нотатку' }))
    expect(await axeViolations(card)).toEqual([])
  })
})

describe('чипы «Історії» и вкладки панели ввода — один компонент', () => {
  it('оба ряда — список вкладок: роль tab, выбранная — aria-selected, одни классы', async () => {
    renderTimeline({ timeline: fakeTimelineApi([note('Нотатка про угоду')]) })
    await within(filterTabs()).findByRole('tab', { name: 'Нотатки (1)' })
    for (const row of [composerTabs(), filterTabs()]) {
      expect(row.className).toBe('ui-tabs__list')
      const tabs = within(row).getAllByRole('tab')
      expect(tabs.map((tab) => tab.className)).toEqual(tabs.map(() => 'ui-tab'))
      expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual(
        tabs.map((_tab, index) => String(index === 0)),
      )
    }

    // Выбор фильтра — та же смена выбранной вкладки; список истории — её панель.
    await userEvent.click(within(filterTabs()).getByRole('tab', { name: 'Журнал змін' }))
    const tabs = within(filterTabs()).getAllByRole('tab')
    expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual([
      'false',
      'false',
      'false',
      'false',
      'true',
    ])
    const panel = await screen.findByRole('tabpanel', { name: 'Журнал змін' })
    expect(await within(panel).findByText('Змін ще не було.')).toBeTruthy()
  })

  it('стрелка вправо переключает фильтр, как вкладки панели ввода', async () => {
    renderTimeline({ timeline: fakeTimelineApi([note('Нотатка про угоду')]) })
    const all = await within(filterTabs()).findByRole('tab', { name: 'Усе' })
    all.focus()
    await userEvent.keyboard('{ArrowRight}')
    const notes = within(filterTabs()).getByRole('tab', { name: 'Нотатки (1)' })
    expect(notes.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(notes)
  })
})

// Стили — из файлов: happy-dom считает каскад, но не раскладку, поэтому проверяются правила, от
// которых раскладка зависит (как в deal-card-page.test.tsx).
describe('стили правой колонки', () => {
  let style: HTMLStyleElement | null = null
  afterEach(() => {
    style?.remove()
    style = null
  })

  function injectStyles() {
    style = document.createElement('style')
    style.textContent = [
      '../../styles/tokens.css',
      '../../styles/base.css',
      '../../ui/ui.css',
      './timeline.css',
    ]
      .map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'))
      .join('\n')
    document.head.append(style)
  }

  it('«Нотатки», «Фокус», «Історія» — одинаковые карточки с padding 16 px', async () => {
    injectStyles()
    renderTimeline({ timeline: fakeTimelineApi([note('Нотатка про угоду')]) })
    await within(filterTabs()).findByRole('tab', { name: 'Нотатки (1)' })
    const sections = [
      screen.getByRole('region', { name: 'Додати до історії' }),
      await screen.findByRole('region', { name: 'Фокус' }),
      screen.getByRole('region', { name: 'Історія' }),
    ]
    const looks = sections.map((section) => {
      const css = getComputedStyle(section)
      return [
        css.paddingTop,
        css.paddingRight,
        css.paddingBottom,
        css.paddingLeft,
        css.borderTopWidth,
        css.borderTopStyle,
        css.borderTopLeftRadius,
        css.backgroundColor,
      ]
    })
    expect(looks[0]?.slice(0, 4)).toEqual(['16px', '16px', '16px', '16px'])
    expect(looks[0]?.slice(4, 7)).toEqual(['1px', 'solid', '14px'])
    expect(looks[1]).toEqual(looks[0])
    expect(looks[2]).toEqual(looks[0])
  })

  it('ряды чипов и вкладок переносятся, а не прокручиваются за край', async () => {
    injectStyles()
    renderTimeline()
    await within(filterTabs()).findByRole('tab', { name: 'Нотатки (0)' })
    for (const row of [composerTabs(), filterTabs()]) {
      const css = getComputedStyle(row)
      expect([css.flexWrap, css.overflowX]).toEqual(['wrap', 'visible'])
    }
  })

  it('«+ Заплануй задачу» и «Змінити» — по левому краю текста: без горизонтального поля', async () => {
    injectStyles()
    renderTimeline({ timeline: fakeTimelineApi([note('Нотатка про угоду')]) })
    const focus = await screen.findByRole('region', { name: 'Фокус' })
    const add = await within(focus).findByRole('button', { name: '+ Заплануй задачу' })
    const edit = within(await historyNote('Нотатка про угоду')).getByRole('button', {
      name: 'Змінити',
    })
    for (const button of [add, edit]) {
      const css = getComputedStyle(button)
      expect([css.paddingLeft, css.paddingRight]).toEqual(['0px', '0px'])
    }
    // Кнопка-значок «⋯» своё поле сохраняет.
    const more = within(await historyNote('Нотатка про угоду')).getByRole('button', {
      name: 'Дії з нотаткою',
    })
    expect(getComputedStyle(more).paddingLeft).not.toBe('0px')
  })
})
