import type { FieldDefinitionSummary } from '@alpi/shared'
import { render } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { createFormat, DEFAULT_FORMAT_SETTINGS } from '../../format/format.ts'
import { createI18n } from '../../i18n/index.ts'
import { customCell } from '../../routes/deals/list/custom-cell.tsx'
import { fieldDef } from './fake-custom-fields-api.ts'
import { FieldValueView } from './field-editor.tsx'

// Правило «номер (есть цифра, тикет crm-deals/19) или адрес» — одно на ячейку списка и карточку записи (тикет
// crm-pipedrive-look/84). Поэтому каждое значение проверяется сразу в обоих местах.

const GROUP = '00000000-0000-4000-9700-000000009999'
const phone = fieldDef({ groupId: GROUP, type: 'phone', code: 'work_phone' })
const email = fieldDef({ groupId: GROUP, type: 'email', code: 'work_email' })

/** Видимый текст и адрес ссылки; ссылки нет — null. */
const shown = (root: HTMLElement) => [
  root.textContent,
  root.querySelector('a')?.getAttribute('href') ?? null,
]

function inList(field: FieldDefinitionSummary, value: unknown) {
  const format = {
    language: 'uk',
    formatter: createFormat({ ...DEFAULT_FORMAT_SETTINGS, timeZone: 'UTC' }),
    users: new Map<string, string>(),
    yes: 'Так',
    no: 'Ні',
  }
  return shown(render(customCell(field, value, format)).container)
}

function inCard(field: FieldDefinitionSummary, value: unknown) {
  return shown(
    render(
      <I18nextProvider i18n={createI18n('uk')}>
        <FieldValueView field={field} value={value} members={null} />
      </I18nextProvider>,
    ).container,
  )
}

describe.each([
  ['ячейка списка', inList],
  ['карточка записи', inCard],
])('свои поля «телефон» и «email»: %s', (_place, view) => {
  it.each([
    ['+380671234567', '+380 67 123 4567', 'tel:+380671234567'],
    ['067 123 45 67', '067 123 45 67', 'tel:+380671234567'],
    ['112', '112', 'tel:112'],
    ['0671234567 доб. 12', '0671234567 доб. 12', 'tel:+380671234567'],
    ['дзвонити ввечері', 'дзвонити ввечері', null],
    ['javascript:0671234567', 'javascript:0671234567', 'tel:+380671234567'],
  ])('телефон «%s»', (value, text, href) => {
    expect(view(phone, value)).toEqual([text, href])
  })

  it.each([
    ['olena@example.com', 'olena@example.com', 'mailto:olena@example.com'],
    [' olena@example.com ', 'olena@example.com', 'mailto:olena@example.com'],
    ['olena@', 'olena@', null],
    ['немає', 'немає', null],
    ['a@example.com?bcc=b@example.com', 'a@example.com?bcc=b@example.com', null],
  ])('email «%s»', (value, text, href) => {
    expect(view(email, value)).toEqual([text, href])
  })
})
