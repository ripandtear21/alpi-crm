import type { RolePermissions } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { createI18n, type Language } from '../../i18n/index.ts'
import { accessOf } from '../../routes/deals/$dealId/fake-deal-card-api.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { fakeTasksApi, FAKE_TASK_IDS as ids } from '../task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../task-form/tasks-api-context.tsx'
import { type FakeTimelineApi, fakeTimelineApi } from './fake-timeline-api.ts'
import { Focus, PINNED_HIDDEN_KEY } from './focus.tsx'
import { Timeline } from './timeline.tsx'
import type { TimelineEntity, TimelineItem } from './timeline-api.ts'

// Закреплённые заметки (тикет crm-pipedrive-look/32): «Закріпити» / «Відкріпити» в меню заметки
// «Історії», булавка у закреплённой, счётчик «Закріплено N/100» у поля заметки; в «Фокусі» сверху —
// «N закріплених нотаток», «Сховати всі» и карточки закреплённых заметок с «Згорнути», «Змінити»
// (своя заметка при праве менять запись) и «Відкріпити» (любая заметка при этом праве). Имена
// вымышленные.

const OTHER = 'user-olena'

let n = 0
function note(text: string, actorId: string = ids.me): TimelineItem {
  n += 1
  // Каждая следующая — на минуту позже: в ленте новые сверху.
  const at = new Date(Date.UTC(2026, 10, 1, 10) + n * 60_000).toISOString()
  return {
    kind: 'note',
    id: `00000000-0000-4000-9300-5${String(n).padStart(11, '0')}`,
    occurredAt: at,
    actorId,
    actorName: actorId === ids.me ? 'Я Менеджер' : 'Олена Коваль',
    note: { text, truncated: false, updatedAt: at },
  }
}

function permissionsOf(change?: (p: RolePermissions) => void) {
  const { permissions } = accessOf('admin', ids.me)
  change?.(permissions)
  return permissions
}

function renderCard({
  timeline,
  canWrite = true,
  canDeleteOthers = false,
  permissions = permissionsOf(),
  language = 'uk',
  entity = 'deals',
}: {
  timeline: FakeTimelineApi
  canWrite?: boolean
  canDeleteOthers?: boolean
  permissions?: RolePermissions
  language?: Language
  entity?: TimelineEntity
}) {
  const id = entity === 'deals' ? ids.deal : entity === 'contacts' ? ids.contact : ids.organization
  timeline.actor = { id: ids.me, name: 'Я Менеджер' }
  const card = (
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <TasksApiProvider api={fakeTasksApi()}>
          <main>
            <Timeline
              api={timeline}
              projectId="project-1"
              entity={entity}
              id={id}
              currentUserId={ids.me}
              canWrite={canWrite}
              canDeleteOthers={canDeleteOthers}
              focus={
                <Focus
                  api={timeline}
                  projectId="project-1"
                  entity={entity}
                  id={id}
                  currentUserId={ids.me}
                  permissions={permissions}
                />
              }
            />
          </main>
        </TasksApiProvider>
      </QueryClientProvider>
    </I18nextProvider>
  )
  return render(card)
}

/** Карточка заметки «Історії» по её тексту. */
async function historyNote(text: string): Promise<HTMLElement> {
  const list = await screen.findByRole('list', { name: 'Історія' })
  return within(list).findByRole('article', {
    name: (_name, el) => !!el.textContent?.includes(text),
  })
}

const focusRegion = () => screen.findByRole('region', { name: 'Фокус' })

async function pinnedList(): Promise<HTMLElement> {
  return within(await focusRegion()).findByRole('list', { name: 'Закріплені нотатки' })
}

async function pinnedCard(text: string): Promise<HTMLElement> {
  return within(await pinnedList()).findByRole('article', {
    name: (_name, el) => !!el.textContent?.includes(text),
  })
}

async function openNoteMenu(text: string) {
  const card = await historyNote(text)
  await userEvent.click(within(card).getByRole('button', { name: 'Дії з нотаткою' }))
}

afterEach(() => {
  window.sessionStorage.clear()
})

describe('закреплённые заметки: «Історія» и «Фокус»', () => {
  it('автор из другого проекта, без имени — своя подпись, а не «Система»', async () => {
    const item = { ...note('<p>З іншого проєкту</p>', 'user-elsewhere'), actorName: null }
    const timeline = fakeTimelineApi([item])
    timeline.pinned.set(item.id, item.occurredAt)
    renderCard({ timeline })
    const card = await pinnedCard('З іншого проєкту')
    expect(within(card).getByText('Користувач іншого проєкту')).toBeTruthy()
    expect(card.textContent).not.toContain('Система')
  })

  it('«Закріпити» в «Історії» — заметка в «Фокусі» сверху, булавка, счётчик; «Відкріпити» — ушла', async () => {
    const timeline = fakeTimelineApi([note('<p>Клієнт любить <b>дзвінки</b></p>')])
    renderCard({ timeline })
    expect(await screen.findByText('Закріплено 0/100')).toBeTruthy()
    expect(screen.queryByRole('list', { name: 'Закріплені нотатки' })).toBeNull()

    await openNoteMenu('Клієнт любить')
    await userEvent.click(screen.getByRole('menuitem', { name: 'Закріпити' }))

    const card = await pinnedCard('Клієнт любить')
    expect(card.querySelector('b')?.textContent).toBe('дзвінки')
    expect(within(card).getByText('Я Менеджер')).toBeTruthy()
    const region = await focusRegion()
    expect(within(region).getByText('1 закріплена нотатка')).toBeTruthy()
    // Закреплённые — над задачами «Фокуса».
    const empty = within(region).getByText('Немає запланованих задач')
    expect(card.compareDocumentPosition(empty) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(await screen.findByText('Закріплено 1/100')).toBeTruthy()
    expect(within(await historyNote('Клієнт любить')).getByTitle('Закріплено')).toBeTruthy()

    await userEvent.click(within(card).getByRole('button', { name: 'Відкріпити' }))
    await waitFor(() =>
      expect(screen.queryByRole('list', { name: 'Закріплені нотатки' })).toBeNull(),
    )
    expect(within(await historyNote('Клієнт любить')).queryByTitle('Закріплено')).toBeNull()
    expect(await screen.findByText('Закріплено 0/100')).toBeTruthy()

    await openNoteMenu('Клієнт любить')
    expect(screen.getByRole('menuitem', { name: 'Закріпити' })).toBeTruthy()
  })

  it('«Відкріпити» в меню «Історії» открепляет', async () => {
    const timeline = fakeTimelineApi([note('Про знижку')])
    await timeline.pinNote('project-1', 'deals', ids.deal, timeline.items[0]?.id ?? '', true)
    renderCard({ timeline })
    await pinnedCard('Про знижку')
    await openNoteMenu('Про знижку')
    await userEvent.click(screen.getByRole('menuitem', { name: 'Відкріпити' }))
    await waitFor(() =>
      expect(screen.queryByRole('list', { name: 'Закріплені нотатки' })).toBeNull(),
    )
  })

  it('«Сховати всі» сворачивает до заголовков и помнится до конца сессии вкладки; «Згорнути» — одну', async () => {
    const timeline = fakeTimelineApi([note('Перша важлива'), note('Друга важлива')])
    for (const item of timeline.items) {
      await timeline.pinNote('project-1', 'deals', ids.deal, item.id, true)
    }
    const view = renderCard({ timeline })
    const region = await focusRegion()
    expect(await within(region).findByText('2 закріплені нотатки')).toBeTruthy()
    const first = await pinnedCard('Перша важлива')
    expect(within(first).getByText('Перша важлива')).toBeTruthy()

    await userEvent.click(within(region).getByRole('button', { name: 'Сховати всі' }))
    const list = await pinnedList()
    expect(within(list).queryByText('Перша важлива')).toBeNull()
    expect(within(list).queryByText('Друга важлива')).toBeNull()
    expect(within(list).getAllByRole('article')).toHaveLength(2)
    expect(window.sessionStorage.getItem(PINNED_HIDDEN_KEY)).toBe('true')

    // Та же вкладка, новый экран — по-прежнему свёрнуты.
    view.unmount()
    renderCard({ timeline })
    const again = await pinnedList()
    expect(within(again).getAllByRole('article')).toHaveLength(2)
    expect(within(again).queryByText('Перша важлива')).toBeNull()
    await userEvent.click(within(await focusRegion()).getByRole('button', { name: 'Показати всі' }))
    expect(await within(again).findByText('Перша важлива')).toBeTruthy()

    // «Згорнути» одной карточки — свернулась только она.
    const card = await pinnedCard('Друга важлива')
    const collapse = within(card).getByRole('button', { name: 'Згорнути' })
    expect(collapse.getAttribute('aria-expanded')).toBe('true')
    await userEvent.click(collapse)
    expect(within(card).queryByText('Друга важлива')).toBeNull()
    expect(within(card).getByRole('button', { name: 'Розгорнути' })).toBeTruthy()
    expect(within(again).getByText('Перша важлива')).toBeTruthy()
  })

  it('«Змінити» в «Фокусі» — редактор с текстом заметки; сохранение меняет текст', async () => {
    const timeline = fakeTimelineApi([note('<p>Стара умова</p>')])
    await timeline.pinNote('project-1', 'deals', ids.deal, timeline.items[0]?.id ?? '', true)
    renderCard({ timeline })
    const card = await pinnedCard('Стара умова')
    fireEvent.click(within(card).getByRole('button', { name: 'Змінити' }))
    const editor = await within(card).findByRole('textbox', { name: 'Текст нотатки' })
    expect(editor.textContent).toBe('Стара умова')
    editor.innerHTML = '<p>Нова <i>умова</i></p>'
    fireEvent.input(editor)
    fireEvent.click(within(card).getByRole('button', { name: 'Зберегти нотатку' }))
    const updated = await pinnedCard('Нова умова')
    expect(updated.querySelector('i')?.textContent).toBe('умова')
    expect(timeline.items[0]?.note?.text).toBe('<p>Нова <i>умова</i></p>')
  })

  it('PIN_LIMIT_REACHED — «Можна закріпити не більше 100 нотаток»', async () => {
    const items = Array.from({ length: 101 }, (_, index) => note(`Нотатка ${index}`))
    const timeline = fakeTimelineApi(items)
    for (const item of timeline.items.slice(0, 100)) {
      await timeline.pinNote('project-1', 'deals', ids.deal, item.id, true)
    }
    renderCard({ timeline })
    expect(await screen.findByText('Закріплено 100/100')).toBeTruthy()
    const free = timeline.items[100]
    await openNoteMenu(free?.note?.text ?? '')
    await userEvent.click(screen.getByRole('menuitem', { name: 'Закріпити' }))
    const card = await historyNote(free?.note?.text ?? '')
    expect((await within(card).findByRole('alert')).textContent).toBe(
      'Можна закріпити не більше 100 нотаток',
    )
  })

  it('NOTE_NOT_FOUND — сообщение, лента обновляется', async () => {
    const timeline = fakeTimelineApi([note('Зникне'), note('Лишиться')])
    renderCard({ timeline })
    await historyNote('Лишиться')
    const gone = timeline.items[0]?.id
    timeline.items = timeline.items.filter((item) => item.id !== gone)
    await openNoteMenu('Зникне')
    await userEvent.click(screen.getByRole('menuitem', { name: 'Закріпити' }))
    await waitFor(() => {
      const list = screen.getByRole('list', { name: 'Історія' })
      expect(within(list).queryByText('Зникне')).toBeNull()
    })
  })

  it('без права менять запись: ни «Закріпити», ни «Відкріпити»; «Змінити» — и свою, и чужую по праву «видаляти»', async () => {
    const timeline = fakeTimelineApi([note('Своя закріплена'), note('Чужа вільна', OTHER)])
    await timeline.pinNote('project-1', 'deals', ids.deal, timeline.items[0]?.id ?? '', true)
    // Право «видаляти» без права менять запись: заметку, свою и чужую, можно изменить и удалить
    // (тикет crm-deals/30), закрепить — нет.
    renderCard({ timeline, canWrite: false, canDeleteOthers: true })
    const card = await pinnedCard('Своя закріплена')
    expect(within(card).getByRole('button', { name: 'Змінити' })).toBeTruthy()
    expect(within(card).queryByRole('button', { name: 'Відкріпити' })).toBeNull()
    expect(within(card).getByRole('button', { name: 'Згорнути' })).toBeTruthy()
    const free = await historyNote('Чужа вільна')
    // «Видалити нотатку» — в меню «⋯» заметки (тикет crm-pipedrive-look/55), «Закріпити» там нет.
    await userEvent.click(within(free).getByRole('button', { name: 'Дії з нотаткою' }))
    expect(
      within(await screen.findByRole('menu'))
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Видалити нотатку'])
    expect(within(free).getByRole('button', { name: 'Змінити', hidden: true })).toBeTruthy()
    // Счётчик — у поля заметки, а его без права нет.
    expect(screen.queryByText(/Закріплено \d+\/100/)).toBeNull()
  })

  it('чужая закреплённая заметка: «Відкріпити» есть, «Змінити» нет; закрепить чужую можно', async () => {
    const timeline = fakeTimelineApi([note('Від Олени', OTHER), note('Ще від Олени', OTHER)])
    await timeline.pinNote('project-1', 'deals', ids.deal, timeline.items[0]?.id ?? '', true)
    renderCard({ timeline })
    const card = await pinnedCard('Від Олени')
    expect(within(card).getByText('Олена Коваль')).toBeTruthy()
    expect(within(card).queryByRole('button', { name: 'Змінити' })).toBeNull()
    expect(within(card).getByRole('button', { name: 'Відкріпити' })).toBeTruthy()

    await openNoteMenu('Ще від Олени')
    await userEvent.click(screen.getByRole('menuitem', { name: 'Закріпити' }))
    expect(await pinnedCard('Ще від Олени')).toBeTruthy()
  })

  it('без права «задачі: переглядати» — «Фокус» с закреплёнными заметками, без задач', async () => {
    const timeline = fakeTimelineApi([note('Видно без задач')])
    await timeline.pinNote('project-1', 'deals', ids.deal, timeline.items[0]?.id ?? '', true)
    renderCard({
      timeline,
      permissions: permissionsOf((p) => {
        p.actions.tasks = []
      }),
    })
    await pinnedCard('Видно без задач')
    const region = await focusRegion()
    expect(within(region).queryByText('Немає запланованих задач')).toBeNull()
    expect(within(region).queryByRole('button', { name: '+ Заплануй задачу' })).toBeNull()
  })

  it.each(['contacts', 'organizations'] as const)(
    '%s: закрепление — так же, как у сделки',
    async (entity) => {
      const timeline = fakeTimelineApi([note('Запис про клієнта')])
      renderCard({ timeline, entity })
      await openNoteMenu('Запис про клієнта')
      await userEvent.click(screen.getByRole('menuitem', { name: 'Закріпити' }))
      expect(await pinnedCard('Запис про клієнта')).toBeTruthy()
    },
  )

  it('ru: подписи закреплённых по-русски', async () => {
    const timeline = fakeTimelineApi([note('Важное')])
    await timeline.pinNote('project-1', 'deals', ids.deal, timeline.items[0]?.id ?? '', true)
    renderCard({ timeline, language: 'ru' })
    const region = await screen.findByRole('region', { name: 'Фокус' })
    expect(await within(region).findByText('1 закреплённая заметка')).toBeTruthy()
    expect(within(region).getByRole('button', { name: 'Скрыть все' })).toBeTruthy()
    expect(within(region).getByRole('button', { name: 'Открепить' })).toBeTruthy()
    expect(screen.getByText('Закреплено 1/100')).toBeTruthy()
  })

  it('axe без нарушений: закреплённые в «Фокусе», булавка и меню в «Історії»', async () => {
    const timeline = fakeTimelineApi([note('<p><b>Важливо</b></p>'), note('Друга')])
    await timeline.pinNote('project-1', 'deals', ids.deal, timeline.items[0]?.id ?? '', true)
    renderCard({ timeline })
    await pinnedCard('Важливо')
    await historyNote('Друга')
    expect(await axeViolations(document.body)).toEqual([])
  })
})
