import { createContext, type ReactNode, use } from 'react'
import { type ContactsApi, createContactsApi } from '../contact-form/contacts-api.ts'

// Клиент контактов и организаций — из контекста, а не пропсом маршрутизатора: окна «+ Людина»
// и «+ Організація» открывают списки (тикет crm-pipedrive-look/20), а дальше и «+» в шапке
// (тикет 21). По умолчанию — настоящий клиент; тесты подставляют fakeContactsApi провайдером
// (как CustomFieldsApiProvider и TasksApiProvider).

const ContactsApiContext = createContext<ContactsApi>(createContactsApi())

export function ContactsApiProvider({ api, children }: { api: ContactsApi; children: ReactNode }) {
  return <ContactsApiContext value={api}>{children}</ContactsApiContext>
}

export function useContactsApi(): ContactsApi {
  return use(ContactsApiContext)
}
