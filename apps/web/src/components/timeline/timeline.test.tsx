import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { createI18n, type Language } from '../../i18n/index.ts'
import { accessOf } from '../../routes/deals/$dealId/fake-deal-card-api.ts'
import { apiHistoryFields } from '../../test/api-history-fields.ts'
import { CustomFieldsApiProvider } from '../custom-fields/custom-fields-api.tsx'
import {
  type FakeCustomFieldsApi,
  fakeCustomFieldsApi,
} from '../custom-fields/fake-custom-fields-api.ts'
import { fakeTimelineApi } from './fake-timeline-api.ts'
import { Timeline } from './timeline.tsx'
import type { TimelineItem } from './timeline-api.ts'

// «Журнал змін» записи без описания изменений от экрана (карточка контакта и организации,
// тикет crm-build/16): поля — подписями на языке интерфейса, а не именами API.

const OTHER_ID = '00000000-0000-4000-9300-000000000077'

function change(n: number, field: string, before: unknown, after: unknown): TimelineItem {
  return {
    kind: 'change',
    id: `00000000-0000-4000-9300-3000000000${String(n).padStart(2, '0')}`,
    occurredAt: `2026-11-${String(n).padStart(2, '0')}T10:00:00.000Z`,
    actorId: 'user-1',
    actorName: 'Власник',
    change: { field, before, after },
  }
}

async function renderHistory(
  items: TimelineItem[],
  language: Language = 'uk',
  fields: FakeCustomFieldsApi = fakeCustomFieldsApi(),
) {
  const i18n = createI18n(language)
  render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={new QueryClient()}>
        <CustomFieldsApiProvider api={fields}>
          <Timeline
            api={fakeTimelineApi(items)}
            projectId="project-1"
            entity="contacts"
            id="00000000-0000-4000-9300-000000000001"
            currentUserId="user-1"
            currentUserName="Власник"
            permissions={accessOf('admin').permissions}
            canWrite={false}
            canDeleteOthers={false}
          />
        </CustomFieldsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  const list = await screen.findByRole('list', { name: language === 'uk' ? 'Історія' : 'История' })
  return within(list)
    .getAllByRole('listitem')
    .map((row) => row.querySelector('.timeline__change')?.textContent)
}

const changeTexts = () =>
  [...document.querySelectorAll('.timeline__change')].map((row) => row.textContent)

describe('Журнал змін без описания экрана', () => {
  it('поля контакта — подписями, значения — без технических id и true/false', async () => {
    const rows = await renderHistory([
      change(1, 'firstName', 'Олег', 'Олександр'),
      change(2, 'phones', ['+380501112233'], ['+380501112233', '+380671112233']),
      change(3, 'possibleDuplicate', true, false),
      change(4, 'mergedContactId', null, OTHER_ID),
      change(5, 'language', null, 'ru'),
      change(6, 'organizationId', OTHER_ID, null),
    ])
    expect(rows).toEqual([
      'Організація: інша організація → —',
      'Мова спілкування: — → Російська',
      "Об'єднано з контактом: — → інший контакт",
      'Можливий дубль: так → ні',
      'Телефони: +380 50 111 2233 → +380 50 111 2233, +380 67 111 2233',
      "Ім'я: Олег → Олександр",
    ])
    for (const row of rows) {
      expect(row).not.toMatch(/mergedContactId|phones|possibleDuplicate|organizationId|true/)
    }
  })

  it('на русском — русские подписи; незнакомое поле — как есть', async () => {
    const rows = await renderHistory(
      [change(1, 'mergedIntoId', null, OTHER_ID), change(2, 'somethingNew', 'a', 'b')],
      'ru',
    )
    expect(rows).toEqual(['somethingNew: a → b', 'Объединён в контакт: — → другой контакт'])
  })

  // Тикет crm-pipedrive-look/70: владелец контакта и организации — именем, а не id.
  it('смена владельца — имена участников проекта; кого в списке нет — «інший менеджер»', async () => {
    const members = [
      { userId: OTHER_ID, name: 'Олена Коваль', roleId: null, teamId: null, disabled: false },
    ] as unknown as NonNullable<FakeCustomFieldsApi['memberList']>
    await renderHistory(
      [change(1, 'ownerId', null, OTHER_ID), change(2, 'ownerId', OTHER_ID, 'user-9')],
      'uk',
      fakeCustomFieldsApi({ members }),
    )
    await waitFor(() =>
      expect(changeTexts()).toEqual([
        'Власник: Олена Коваль → інший менеджер',
        'Власник: — → Олена Коваль',
      ]),
    )
  })

  it('список участников закрыт (403) — своё имя известно, чужое — «другой менеджер», id нет', async () => {
    await renderHistory(
      [change(1, 'ownerId', 'user-1', OTHER_ID)],
      'ru',
      fakeCustomFieldsApi({ members: null }),
    )
    await waitFor(() => expect(changeTexts()).toEqual(['Владелец: Власник → другой менеджер']))
  })

  // Список полей — из исходников API: новое поле истории без подписи роняет этот тест.
  it('поля истории контакта и организации, которые пишет API, — не техническими именами', async () => {
    const { contact, organization } = apiHistoryFields()
    const fields = [...new Set([...contact, ...organization])]
    expect(fields).toContain('ownerId')
    for (const language of ['uk', 'ru'] as const) {
      const rows = await renderHistory(
        fields.map((field, index) => change(index + 1, field, null, null)),
        language,
      )
      expect(rows).toHaveLength(fields.length)
      for (const [index, field] of [...fields].reverse().entries()) {
        expect(rows[index]).toMatch(/^[А-ЯІЇЄҐE]/)
        expect(rows[index]).not.toContain(field)
      }
      cleanup()
    }
  })

  // Тикет crm-integrations-api/26: значение-объект или список — словами, а не «[object Object]».
  it('объект или список в поле — без «[object Object]»; длинное значение обрезано', async () => {
    const rows = await renderHistory([
      change(1, 'budget', null, { amount: 100, currency: 'EUR' }),
      change(2, 'tags', ['a', 'b'], []),
      change(3, 'items', [{ code: 'x' }, { code: 'y', sizes: [1, 2] }], {}),
      change(4, 'big', null, [{ text: 'щ'.repeat(500) }]),
      change(5, 'name', { uk: 'Назва' }, 'Нова'),
      change(6, 'emails', null, [{ value: 'a@example.com' }]),
    ])
    expect(rows).toEqual([
      'Email: — → value: a@example.com',
      'Назва: uk: Назва → Нова',
      `big: — → text: ${'щ'.repeat(194)}…`,
      'items: code: x; code: y, sizes: 1, 2 → —',
      'tags: a, b → —',
      'budget: — → amount: 100, currency: EUR',
    ])
  })

  it('известные поля не обрезаются: десять email и телефонов, длинные название и адрес', async () => {
    const numbers = Array.from({ length: 10 }, (_, n) => n)
    const emails = numbers.map((n) => `duzhe.dovha.adresa.kontaktu.${n}@example.com`)
    const phones = numbers.map((n) => `не номер, а довгий коментар ${n}`)
    const long = 'щ'.repeat(500)
    const rows = await renderHistory([
      change(1, 'emails', [], emails),
      change(2, 'phones', [], phones),
      change(3, 'name', null, long),
      change(4, 'address', null, long),
    ])
    expect(rows).toEqual([
      `Адреса: — → ${long}`,
      `Назва: — → ${long}`,
      `Телефони: — → ${phones.join(', ')}`,
      `Email: — → ${emails.join(', ')}`,
    ])
  })

  // Телефоны — как в карточке контакта: formatPhone из @alpi/shared (тикет crm-build/18).
  // Строка, которая не разбирается как номер, показывается как есть.
  it('телефоны — в международном виде, как в карточке; не номер — как есть', async () => {
    const rows = await renderHistory([
      change(1, 'phones', [], ['+380706000010']),
      change(2, 'phones', ['+380706000010', 'не номер'], ['+48601234567']),
    ])
    expect(rows).toEqual([
      'Телефони: +380 70 600 0010, не номер → +48 601 234 567',
      'Телефони: — → +380 70 600 0010',
    ])
  })

  // Тикет crm-deals/19.
  it('телефон, введённый без «+», — без искажений', async () => {
    const rows = await renderHistory([
      change(1, 'phones', ['067 123-45-67'], ['12-34', '032 212 34 56 доб. 12']),
    ])
    expect(rows).toEqual(['Телефони: 067 123-45-67 → 12-34, 032 212 34 56 доб. 12'])
  })

  // Тикет crm-build/19: в узкой колонке номер не рвётся по пробелам; перенос — между номерами.
  it('каждый телефон — отдельный элемент без переноса, запятая между ними', async () => {
    await renderHistory([
      change(1, 'phones', ['+380706000010', 'не номер'], ['+48601234567', '+380501112233']),
    ])
    const values = [...document.querySelectorAll('.timeline__change b')]
    expect(
      values.map((value) => [...value.children].map((n) => [n.className, n.textContent])),
    ).toEqual([
      [
        ['whitespace-nowrap', '+380 70 600 0010'],
        ['whitespace-nowrap', 'не номер'],
      ],
      [
        ['whitespace-nowrap', '+48 601 234 567'],
        ['whitespace-nowrap', '+380 50 111 2233'],
      ],
    ])
    expect(values.map((value) => value.textContent)).toEqual([
      '+380 70 600 0010, не номер',
      '+48 601 234 567, +380 50 111 2233',
    ])
  })
})
