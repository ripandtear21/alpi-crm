import type { RolePermissions } from '@alpi/shared'
import type { ContactRecord, ContactsApi } from '../contact-form/contacts-api.ts'
import type { FieldMember } from '../custom-fields/field-editor.tsx'

// Поля контакта с правкой на месте (тикет crm-pipedrive-look/30; spec.md эпика, «Карточка
// сделки», «Списки»): стандартные поля — имя, фамилия, телефоны, email, язык общения,
// организация — и свои поля по группам (custom-field-groups.tsx). Как в Pipedrive: карандаш при
// наведении и фокусе, Enter сохраняет, Escape отменяет. Правка уходит запросом изменения
// контакта только с этим полем; отказ API — текстом у поля, как в форме контакта.
//
// Без права «контакти: змінювати» карандашей нет. Скрытые от роли группы своих полей не приходят
// с сервера (custom-field-groups.tsx).

/**
 * Где показаны поля: `contact` — страница контакта; `deal` — блок «Контакт» в сделке
 * (тикет 31): без строк имени и фамилии, их показывает шапка блока ссылкой на контакт.
 */
export type RecordFieldsMode = 'contact' | 'deal'

export interface RecordFieldsProps {
  /** Клиент контактов: правка контакта, название организации, поиск и создание организации. */
  api: Pick<
    ContactsApi,
    'updateContact' | 'organization' | 'searchOrganizations' | 'createOrganization'
  >
  projectId: string
  contact: ContactRecord
  /** Вошедший пользователь: свёрнутые группы своих полей запоминаются за ним. */
  user: FieldMember
  /** Права роли в проекте: правка контакта, создание организации, доступ к группам полей. */
  permissions: RolePermissions
  mode?: RecordFieldsMode
  /** Ответ API на правку — контакт целиком; экран кладёт его в свой кэш. */
  onSaved: (contact: ContactRecord) => void
}

export function RecordFields(_props: RecordFieldsProps): never {
  throw new Error('not implemented')
}
