import { cleanup, render, screen, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { createFormat } from '../../format/format.ts'
import { browserZone } from '../../format/zones.ts'
import { createI18n } from '../../i18n/index.ts'
import type { BoardDeal } from '../../routes/deals/deals-api.ts'
import { fakeDeal } from '../../routes/deals/fake-deals-api.ts'
import { dealLabel } from '../deal-labels/fake-deal-labels-api.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { DealCard, type DealCardProps } from './deal-card.tsx'

// Карточка сделки на канбане как в Pipedrive (тикет crm-pipedrive-look/10;
// docs/research/pipedrive-screens.md, §2.3): полоска меток, заголовок, организация, контакт,
// дата («Створено» или «Час оновлення» по сортировке канбана), плашка закрытой сделки, сумма,
// внизу — круг с инициалами ответственного и метка следующей задачи.

const AFTER_MEETING = dealLabel({ name: 'Після зустрічі', color: 'green', position: 1 })
const HOT = dealLabel({ name: 'Гаряча', color: 'red', position: 2 })

/** Формат по умолчанию для uk: dmy и 24 часа; без поставщика — пояс компьютера. */
const format = createFormat({
  language: 'uk',
  dateFormat: 'dmy',
  timeFormat: '24h',
  timeZone: browserZone(),
})

function renderCard(
  fields: Partial<BoardDeal> = {},
  props: Partial<Omit<DealCardProps, 'deal'>> = {},
) {
  const deal = fakeDeal({
    title: 'Курс англійської для команди',
    organizationId: null,
    organizationName: 'ТОВ Альпі',
    contactName: 'Ірина Вигадана',
    ownerId: 'user-7',
    ownerName: 'Марко Петренко',
    amount: 19,
    currency: 'EUR',
    createdAt: '2026-12-04T09:00:00.000Z',
    updatedAt: '2026-12-05T15:30:00.000Z',
    labelIds: [AFTER_MEETING.id],
    ...fields,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <DealCard
        deal={deal}
        href={`/p/alpi/deals/${deal.id}`}
        draggable={false}
        actions={[]}
        labels={[AFTER_MEETING, HOT]}
        nextTask={<span>задача</span>}
        {...props}
      />
    </I18nextProvider>,
  )
  return screen.getByRole('article', { name: deal.title })
}

/** Узлы идут в документе именно в этом порядке. */
function expectInOrder(nodes: Node[]) {
  for (let index = 1; index < nodes.length; index += 1) {
    const previous = nodes[index - 1] as Node
    const next = nodes[index] as Node
    expect(
      previous.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING,
      `${previous.textContent} → ${next.textContent}`,
    ).toBeTruthy()
  }
}

describe('карточка сделки на канбане', () => {
  it('строки сверху вниз как в Pipedrive: метка, заголовок, организация, контакт, дата, плашка, сумма, ответственный и задача', () => {
    const card = renderCard({ status: 'won' })
    const view = within(card)
    // В сумме неразрывный пробел: getByText его нормализует, поэтому сумма — по классу.
    const amount = card.querySelector('.deal-card__amount') as HTMLElement
    expect(amount.textContent).toBe(format.formatMoney(19, 'EUR'))
    expectInOrder([
      view.getByRole('img', { name: 'Після зустрічі' }),
      view.getByRole('link', { name: 'Курс англійської для команди' }),
      view.getByText('ТОВ Альпі'),
      view.getByText('Ірина Вигадана'),
      view.getByText(format.formatDate('2026-12-04T09:00:00.000Z')),
      view.getByText('Виграно'),
      amount,
      view.getByText('МП'),
      view.getByText('задача'),
      view.getByRole('button', { name: 'Дії з угодою «Курс англійської для команди»' }),
    ])
  })

  it('без контакта строки контакта нет; контакт вне доступа — пояснение (тикет crm-deals/20)', () => {
    const none = renderCard({ primaryContactId: null, contactName: null })
    expect(within(none).queryByText('контакт поза вашим охопленням')).toBeNull()
    expect(within(none).getByText('ТОВ Альпі')).toBeTruthy()
    cleanup()
    const hidden = renderCard({ contactName: null })
    expect(within(hidden).getByText('контакт поза вашим охопленням')).toBeTruthy()
  })

  it('полоска меток: названия всех меток сделки в доступном имени и подсказке', () => {
    const card = renderCard({ labelIds: [HOT.id, AFTER_MEETING.id] })
    const stripe = within(card).getByRole('img', { name: 'Після зустрічі, Гаряча' })
    expect(stripe.getAttribute('title')).toBe('Після зустрічі, Гаряча')
  })

  it('без меток полоски нет', () => {
    const card = renderCard({ labelIds: [] })
    expect(within(card).queryByRole('img')).toBeNull()
  })

  it('ответственный — круг с инициалами, имя в подсказке и для экранного диктора', () => {
    const card = renderCard()
    const initials = within(card).getByText('МП')
    expect(initials.closest('[title]')?.getAttribute('title')).toBe('Марко Петренко')
    expect(within(card).getByText('Марко Петренко')).toBeTruthy()
    expect(within(card).queryByText('без відповідального')).toBeNull()
  })

  it('без ответственного — «без відповідального» и «Взяти в роботу», круга нет', () => {
    const card = renderCard({ ownerId: null, ownerName: null }, { onTake: () => {} })
    expect(within(card).getByText('без відповідального')).toBeTruthy()
    expect(within(card).getByRole('button', { name: 'Взяти в роботу' })).toBeTruthy()
    expect(card.querySelector('.deal-card__initials')).toBeNull()
  })

  it('без ответственного «Взяти в роботу» — в нижней строке на месте круга; строк столько же, сколько у карточки с ответственным (тикет crm-pipedrive-look/61)', () => {
    // Строки сетки карточки — её прямые потомки.
    const rows = (card: HTMLElement) =>
      [...card.children].map((child) => child.className.replace(/\s.*/, ''))
    const owned = rows(renderCard())
    cleanup()
    const card = renderCard({ ownerId: null, ownerName: null }, { onTake: () => {} })
    expect(rows(card)).toEqual(owned)

    const row = card.querySelector('.deal-card__row') as HTMLElement
    const take = within(row).getByRole('button', { name: 'Взяти в роботу' })
    // Слева — первой в строке, как круг с инициалами; справа — метка задачи и «⋯».
    expect(row.firstElementChild).toBe(take)
    expectInOrder([
      take,
      within(row).getByText('задача'),
      within(row).getByRole('button', { name: 'Дії з угодою «Курс англійської для команди»' }),
    ])
    // Плашка «без відповідального» остаётся (решение владельца 2026-12-06) — в строке суммы, после
    // суммы: в нижней строке рядом с кнопкой, задачей и «⋯» в колонке 184 px ей места нет.
    const badge = within(card).getByText('без відповідального')
    expect(row.contains(badge)).toBe(false)
    const money = card.querySelector('.deal-card__money') as HTMLElement
    expectInOrder([money.querySelector('.deal-card__amount') as HTMLElement, badge])
    expect(money.contains(badge)).toBe(true)
    expect(badge.getAttribute('title')).toBe('без відповідального')
    // Имени ответственного в нижней строке нет: e2e читает его как `.deal-card__row .deal-card__meta`.
    expect(row.querySelector('.deal-card__meta')).toBeNull()
  })

  it('без «Взяти в роботу» (закрытая сделка) нижняя строка слева пуста, плашка — в строке суммы', () => {
    const card = renderCard({ ownerId: null, ownerName: null, status: 'won' })
    const row = card.querySelector('.deal-card__row') as HTMLElement
    expect(within(row).queryByRole('button', { name: 'Взяти в роботу' })).toBeNull()
    const money = card.querySelector('.deal-card__money') as HTMLElement
    expect(within(money).getByText('без відповідального')).toBeTruthy()
  })

  it('организация вне охвата или без организации (organizationName: null) не показывается', () => {
    const card = renderCard({ organizationName: null })
    expect(card.querySelector('.deal-card__org')).toBeNull()
    expect(within(card).queryByText('ТОВ Альпі')).toBeNull()
    // Контакт и дата на месте.
    expect(within(card).getByText('Ірина Вигадана')).toBeTruthy()
    expect(within(card).getByText(format.formatDate('2026-12-04T09:00:00.000Z'))).toBeTruthy()
  })

  it('дата по умолчанию — «Створено»; при сортировке по «Час оновлення» — время обновления с часами', () => {
    const created = renderCard()
    expect(within(created).getByText(format.formatDate('2026-12-04T09:00:00.000Z'))).toBeTruthy()
    expect(within(created).getByText('Створено:')).toBeTruthy()
    cleanup()

    const updated = renderCard({}, { date: 'updatedAt' })
    const shown = format.formatDateTime('2026-12-05T15:30:00.000Z')
    expect(within(updated).getByText(shown)).toBeTruthy()
    expect(within(updated).getByText('Час оновлення:')).toBeTruthy()
    expect(within(updated).queryByText(format.formatDate('2026-12-04T09:00:00.000Z'))).toBeNull()
  })

  it('плашка «Програно» у проигранной; у открытой плашки нет', () => {
    const lost = renderCard({ status: 'lost' })
    expect(within(lost).getByText('Програно')).toBeTruthy()
    cleanup()
    const open = renderCard()
    expect(within(open).queryByText('Виграно')).toBeNull()
    expect(within(open).queryByText('Програно')).toBeNull()
  })

  it('axe: нарушений нет — с метками, ответственным и закрытой сделкой и без них', async () => {
    const full = renderCard({ status: 'won', labelIds: [AFTER_MEETING.id, HOT.id] })
    expect(await axeViolations(full)).toEqual([])
    cleanup()
    const bare = renderCard(
      { ownerId: null, ownerName: null, organizationName: null, labelIds: [] },
      { onTake: () => {} },
    )
    expect(await axeViolations(bare)).toEqual([])
  })
})
