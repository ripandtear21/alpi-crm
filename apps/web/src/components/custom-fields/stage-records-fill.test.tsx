import {
  type FieldDefinitionSummary,
  fullPermissions,
  type MissingRecordField,
  type RequirableSystemField,
  type RequiredFieldsMissing,
} from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import type { ContactRecord } from '../contact-form/contacts-api.ts'
import {
  CONTACT_ID,
  fakeContactsApi,
  ORGANIZATION_ID,
  OTHER_CONTACT_ID,
  sampleContact,
} from '../contact-form/fake-contacts-api.ts'
import { typeWhole } from '../date-input/type-date.ts'
import { DealLabelsApiProvider } from '../deal-labels/deal-labels-api.tsx'
import { fakeDealLabelsApi } from '../deal-labels/fake-deal-labels-api.ts'
import { ContactsApiProvider } from '../organization-form/contacts-api-context.tsx'
import { CustomFieldsApiProvider } from './custom-fields-api.tsx'
import { fakeCustomFieldsApi, fieldDef } from './fake-custom-fields-api.ts'
import type { FilledValues } from './fill-attempt.ts'
import { RequiredFieldsDialog } from './required-fields-form.tsx'

// Форма заполнения при переходе одной сделки: метки, участники, поля основного контакта и организации, свои
// их поля (тикет crm-fields/12). Данные выдуманные.

const LABEL = '00000000-0000-4000-9400-000000000201'
const ME = 'user-1'
const CLUB = fieldDef({ groupId: 'g', entity: 'contact', code: 'club', nameUk: 'Клуб' })
const SIZE = fieldDef({ groupId: 'g', entity: 'organization', code: 'size', nameUk: 'Штат' })

const recordField = (
  { entity, code, nameUk }: FieldDefinitionSummary,
  fillable = true,
): MissingRecordField => ({
  entity: entity as MissingRecordField['entity'],
  ...{ code, nameUk, nameRu: null, fillable },
})

function refusal(
  system: RequirableSystemField[],
  records: MissingRecordField[] = [],
  denied: RequirableSystemField[] = [],
): RequiredFieldsMissing {
  return {
    fields: [],
    names: [],
    hiddenCount: 0,
    system: [
      ...system.map((code) => ({ code, fillable: true })),
      ...denied.map((code) => ({ code, fillable: false })),
    ],
    records,
  }
}

function show(
  missing: RequiredFieldsMissing,
  {
    contacts = [sampleContact()],
    primaryContactId = CONTACT_ID,
    organizationId = ORGANIZATION_ID,
  }: {
    contacts?: ContactRecord[]
    primaryContactId?: string | null
    organizationId?: string | null
  } = {},
) {
  const sent: FilledValues[] = []
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={new QueryClient()}>
        <CustomFieldsApiProvider api={fakeCustomFieldsApi({ fields: [CLUB, SIZE] })}>
          <ContactsApiProvider api={fakeContactsApi({ contacts })}>
            <DealLabelsApiProvider
              api={fakeDealLabelsApi({
                labels: [{ id: LABEL, name: 'Гаряча', color: 'red', position: 1 }],
              })}
            >
              <RequiredFieldsDialog
                projectId="p"
                title="Етап «Рішення»"
                missing={missing}
                fields={[]}
                deal={{ currency: 'EUR', primaryContactId, organizationId }}
                permissions={fullPermissions()}
                members={[{ userId: ME, name: 'Олена Вигадана', disabled: false }]}
                userId={ME}
                onCancel={() => {}}
                onSubmit={(values) => sent.push(values)}
              />
            </DealLabelsApiProvider>
          </ContactsApiProvider>
        </CustomFieldsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return sent
}

const enter = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Зберегти' }))

afterEach(cleanup)

describe('форма обязательных полей: записи сделки', () => {
  it('пустое не уходит; заполненное — одним `fill`: метки, участники, поля контакта и организации', async () => {
    const other = sampleContact({ id: OTHER_CONTACT_ID, firstName: 'Марта', lastName: 'Поруч' })
    const sent = show(
      refusal(
        [
          'participants',
          'labels',
          'contactJobTitle',
          'contactBirthday',
          'contactOwnerId',
          'organizationAddress',
        ],
        [recordField(CLUB), recordField(SIZE)],
      ),
      { contacts: [sampleContact(), other] },
    )
    await screen.findByLabelText('Клуб (контакт) *')
    await screen.findByLabelText('Штат (організація) *')
    save()
    expect(await screen.findByText('Виберіть хоча б одну мітку.')).toBeTruthy()
    expect(screen.getByText('Додайте хоча б одного учасника.')).toBeTruthy()
    expect(screen.getAllByText('Заповніть поле.').length).toBeGreaterThanOrEqual(3)
    expect(sent).toEqual([])

    enter('Посада контакту *', ' Директорка ')
    typeWhole(screen.getByLabelText('День народження контакту *'), '1990-05-17')
    enter('Власник контакту *', ME)
    enter('Адреса організації *', 'вул. Тестова, 1')
    enter('Клуб (контакт) *', 'Так')
    enter('Штат (організація) *', '12')
    fireEvent.click(screen.getByRole('button', { name: /^Мітки \*/ }))
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Гаряча' }))
    // Набрали, но не выбрали — форма спросит.
    enter('Знайти контакт', 'Марта')
    save()
    expect(sent).toEqual([])
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Марта Поруч/ }))
    save()
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toEqual({
      custom: {},
      fill: {
        labels: [LABEL],
        participants: [{ contactId: OTHER_CONTACT_ID, role: null }],
        contactJobTitle: 'Директорка',
        contactBirthday: '1990-05-17',
        contactOwnerId: ME,
        contactCustom: { club: 'Так' },
        organizationAddress: 'вул. Тестова, 1',
        organizationCustom: { size: '12' },
      },
    })
  })

  it('контакта нет: сначала выбрать; у выбранного спрашиваем только пустое', async () => {
    const known = sampleContact({ jobTitle: 'Бухгалтерка', custom: {} })
    const sent = show(refusal(['contactJobTitle'], [recordField(CLUB)]), {
      contacts: [known],
      primaryContactId: null,
    })
    expect(screen.queryByLabelText('Посада контакту *')).toBeNull()
    save()
    expect(await screen.findByText('Виберіть зі списку.')).toBeTruthy()
    enter('Контакт *', 'Ірина')
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Ірина/ }))
    await screen.findByLabelText('Клуб (контакт) *')
    expect(screen.queryByLabelText('Посада контакту *')).toBeNull()
    enter('Клуб (контакт) *', 'Ні')
    save()
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]?.fill).toEqual({ primaryContactId: CONTACT_ID, contactCustom: { club: 'Ні' } })
  })

  it('права менять нет — сказано, чего не хватает, ввода и «Зберегти» нет', () => {
    show(refusal([], [recordField(CLUB, false)], ['contactJobTitle', 'organizationAddress']))
    expect(
      screen.getByText(
        'Заповнити не можна: Посада контакту, Адреса організації, Клуб (контакт). Зверніться до адміністратора.',
      ),
    ).toBeTruthy()
    expect(screen.queryAllByRole('textbox')).toEqual([])
    expect(screen.queryByRole('button', { name: 'Зберегти' })).toBeNull()
  })
})
