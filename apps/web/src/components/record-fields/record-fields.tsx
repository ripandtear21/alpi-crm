import {
  can,
  formatPhone,
  MAX_JOB_TITLE_LENGTH,
  normalizeEmail,
  phoneText,
  type RolePermissions,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  type FormEvent,
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { useFormat } from '../../format/format-provider.tsx'
import { Button } from '../../ui/button.tsx'
import { Combobox, type ComboboxOption } from '../../ui/combobox.tsx'
import { Field, Input, Select } from '../../ui/field.tsx'
import { Menu, type MenuItem } from '../../ui/menu.tsx'
import { PhoneLink } from '../../ui/phone-number.tsx'
import { FormErrorNotice, useContactError } from '../contact-form/contact-form.tsx'
import {
  type ContactInput,
  type ContactRecord,
  type ContactsApi,
  ContactsApiError,
} from '../contact-form/contacts-api.ts'
import { CustomFieldGroups } from '../custom-fields/custom-field-groups.tsx'
import { customOf, ENTITY_PATH, useCustomFieldsApi } from '../custom-fields/custom-fields-api.tsx'
import type { FieldMember } from '../custom-fields/field-editor.tsx'
import { useOwnerName, useProjectMembers } from '../custom-fields/project-members.ts'
import { DateInput, useDateProblem } from '../date-input/date-input.tsx'
import { PhoneField, PhoneMatchText } from '../phone-field/phone-field.tsx'
import { projectQueryKey, useProjectCode } from '../project-switcher/current-project.tsx'
import { ValueListOptions, ValueName } from '../value-lists/value-lists-api.tsx'
import '../contact-form/record-card.css'
import './record-fields.css'

// Поля контакта с правкой на месте (тикет crm-pipedrive-look/30; spec.md эпика, «Карточка
// сделки», «Списки»): стандартные поля — имя, фамилия, телефоны, email, язык общения,
// организация — и свои поля по группам (custom-field-groups.tsx). Владелец (тикет 46) — не здесь, а
// в шапке страниц контакта и организации (OwnerField, тикет 56). Как в Pipedrive: карандаш при
// наведении и фокусе, Enter сохраняет, Escape отменяет. Правка уходит запросом изменения
// контакта только с этим полем; отказ API — текстом у поля, как в форме контакта
// (contact-form.tsx). Телефон — как введён, с подписью и пометкой «номер є в кількох клієнтів»;
// сразу после правки вместо пометки сказано, у кого он ещё есть (тикет crm-deals/19).
//
// Без права «контакти: змінювати» карандашей нет. Скрытые от роли группы своих полей не приходят
// с сервера (custom-field-groups.tsx).

/**
 * Где показаны поля: `contact` — страница контакта; `deal` — блок «Контакт» в сделке
 * (тикет 31): без строк имени и фамилии, их показывает шапка блока ссылкой на контакт.
 */
export type RecordFieldsMode = 'contact' | 'deal'

export interface RecordFieldsProps {
  /**
   * Клиент контактов: правка контакта, у кого ещё есть номер, название организации, поиск и
   * создание организации.
   */
  api: Pick<
    ContactsApi,
    'updateContact' | 'phoneHolders' | 'organization' | 'searchOrganizations' | 'createOrganization'
  >
  projectId: string
  contact: ContactRecord
  /** Вошедший пользователь: свёрнутые группы своих полей запоминаются за ним. */
  user: FieldMember
  /** Права роли в проекте: правка контакта, создание организации, доступ к группам полей. */
  permissions: RolePermissions
  mode?: RecordFieldsMode
  /**
   * Режим «Тільки заповнені» своих полей, когда переключатель — в заголовке раздела (тикет
   * crm-pipedrive-look/54). Не задан — блок своих полей держит режим и переключатель сам.
   */
  filledOnly?: boolean
  /** Ответ API на правку — контакт целиком; экран кладёт его в свой кэш. */
  onSaved: (contact: ContactRecord) => void
}

type FormError = ReturnType<ReturnType<typeof useContactError>>

/** Общее для строк: сохранить контакт с одним полем. */
interface RowProps {
  contact: ContactRecord
  canEdit: boolean
  save: (input: ContactInput) => Promise<void>
}

export function RecordFields({
  api,
  projectId,
  contact,
  user,
  permissions,
  mode = 'contact',
  filledOnly,
  onSaved,
}: RecordFieldsProps) {
  const canEdit = can(permissions, 'contacts', 'edit')
  const row: RowProps = {
    contact,
    canEdit,
    save: async (input) => {
      onSaved(await api.updateContact(projectId, contact.id, input))
    },
  }
  return (
    <div className="record-fields">
      <dl className="record-card__rows">
        {mode === 'contact' && <NameRow {...row} field="firstName" />}
        {mode === 'contact' && <NameRow {...row} field="lastName" />}
        <KeysRow {...row} api={api} projectId={projectId} field="phones" />
        <KeysRow {...row} api={api} projectId={projectId} field="emails" />
        <NameRow {...row} field="jobTitle" />
        <BirthdayRow {...row} />
        <LanguageRow {...row} projectId={projectId} />
        <OrganizationRow
          {...row}
          api={api}
          projectId={projectId}
          canCreateOrganization={can(permissions, 'organizations', 'create')}
        />
      </dl>
      <CustomFieldsEscape>
        <CustomFieldGroups<ContactRecord>
          entity="contact"
          projectId={projectId}
          user={user}
          record={{ id: contact.id, custom: customOf(contact) }}
          permissions={permissions}
          canEdit={canEdit}
          {...(filledOnly === undefined ? {} : { filledOnly })}
          onSaved={onSaved}
        />
      </CustomFieldsEscape>
    </div>
  )
}

/**
 * Escape у своих полей: закрывает открытую правку кнопкой «Скасувати» её формы.
 * shortcut: обработчик знает разметку custom-field-groups.tsx (форма поля и подпись кнопки
 * «Скасувати»), а не её состояние; переделать, когда custom-field-groups получит свой Escape.
 */
function CustomFieldsEscape({ children }: { children: ReactNode }) {
  const { t } = useTranslation('custom-fields')
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Открытый список (ui/combobox.tsx) закрывается своим Escape и отмечает его preventDefault.
    if (event.key !== 'Escape' || event.defaultPrevented) return
    const form = (event.target as Element).closest('form')
    if (!form) return
    const cancel = [...form.querySelectorAll('button')].find(
      (button) => button.textContent === t('cancel'),
    )
    if (!cancel) return
    event.preventDefault()
    cancel.click()
  }
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape всплывает из полей формы, а не нажимается на самом блоке
    <div onKeyDown={onKeyDown}>{children}</div>
  )
}

/** Состояние правки строки: открыта ли, уходит ли запрос, отказ API. */
function useRowEdit(save: RowProps['save']) {
  const contactError = useContactError()
  const [editing, setEditing] = useState(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<FormError | null>(null)
  return {
    editing,
    sending,
    error,
    setError,
    open: () => {
      setError(null)
      setEditing(true)
    },
    close: () => {
      setError(null)
      setEditing(false)
    },
    /** Отправить правку; `onFailure` разбирает отказ у своего поля, иначе — текст под формой. */
    submit: async (input: ContactInput, onFailure?: (failure: unknown) => boolean) => {
      setError(null)
      setSending(true)
      try {
        await save(input)
        setEditing(false)
      } catch (failure) {
        if (!onFailure?.(failure)) setError(contactError(failure))
      } finally {
        setSending(false)
      }
    },
  }
}

/**
 * Строка поля: подпись слева, значение справа. С правом — карандаш (на значении или рядом со
 * ссылками), в правке — форма поля с «Зберегти» и «Скасувати»; Enter сохраняет, Escape отменяет.
 */
function EditableRow({
  label,
  view,
  linked,
  canEdit,
  edit,
  onSubmit,
  children,
}: {
  label: string
  view: ReactNode
  /** Значение — ссылки (звонок, письмо, организация): карандаш отдельной кнопкой рядом. */
  linked: boolean
  canEdit: boolean
  edit: ReturnType<typeof useRowEdit>
  onSubmit: () => void
  /** Поля редактора. */
  children: ReactNode
}) {
  const { t } = useTranslation('contact-card')
  const editLabel = t('side.edit', { field: label })
  let body: ReactNode
  if (edit.editing) {
    body = (
      <form
        className="record-field__form"
        aria-label={label}
        noValidate
        onSubmit={(event: FormEvent) => {
          event.preventDefault()
          onSubmit()
        }}
        onKeyDown={(event) => {
          // Открытый список (ui/combobox.tsx) закрывается своим Escape и отмечает его.
          if (event.key !== 'Escape' || event.defaultPrevented) return
          event.preventDefault()
          edit.close()
        }}
      >
        {children}
        <span className="record-field__actions">
          <Button type="submit" size="sm" variant="primary" busy={edit.sending}>
            {t('form.save')}
          </Button>
          <Button size="sm" variant="quiet" onClick={edit.close}>
            {t('cancel')}
          </Button>
        </span>
        <FormErrorNotice error={edit.error} />
      </form>
    )
  } else if (!canEdit) {
    body = view
  } else if (linked) {
    body = (
      <span className="record-field__linked">
        {view}
        <button
          type="button"
          className="record-field__edit"
          aria-label={editLabel}
          onClick={edit.open}
        >
          ✎
        </button>
      </span>
    )
  } else {
    body = (
      <button
        type="button"
        className="record-field__value"
        aria-label={editLabel}
        onClick={edit.open}
      >
        {view}
        <span aria-hidden="true" className="record-field__pencil">
          ✎
        </span>
      </button>
    )
  }
  return (
    <div className="record-card__row record-field">
      <dt>{label}</dt>
      <dd>{body}</dd>
    </div>
  )
}

function NameRow({
  contact,
  canEdit,
  save,
  field,
}: RowProps & { field: 'firstName' | 'lastName' | 'jobTitle' }) {
  const { t } = useTranslation('contact-card')
  const edit = useRowEdit(save)
  const current = contact[field] ?? ''
  const [draft, setDraft] = useState(current)
  const [problem, setProblem] = useState<string | null>(null)
  const label = t(`form.${field}`)

  const submit = () => {
    const value = draft.trim()
    if (field === 'firstName' && value === '') {
      setProblem(t('form.firstNameRequired'))
      return
    }
    setProblem(null)
    if (value === current) {
      edit.close()
      return
    }
    void edit.submit(field === 'firstName' ? { firstName: value } : { [field]: value || null })
  }

  return (
    <EditableRow
      label={label}
      view={current === '' ? <Empty /> : current}
      linked={false}
      canEdit={canEdit}
      edit={{
        ...edit,
        open: () => {
          setDraft(current)
          setProblem(null)
          edit.open()
        },
      }}
      onSubmit={submit}
    >
      <Field label={label} error={problem}>
        <Input
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value)
            setProblem(null)
          }}
          maxLength={field === 'jobTitle' ? MAX_JOB_TITLE_LENGTH : 100}
          autoFocus
        />
      </Field>
    </EditableRow>
  )
}

interface KeyRow {
  key: number
  value: string
}

/** Подробности номера `phone` контакта: подпись и есть ли он у другого клиента. */
const detailsOf = (contact: ContactRecord, phone: string) =>
  contact.phoneDetails?.find((item) => item.phone === phone)

/** Под номером: он есть и у другого клиента; сразу после правки — у кого. */
function SharedPhoneNote({ contact, phone }: { contact: ContactRecord; phone: string }) {
  const { t } = useTranslation('contact-card')
  const match = contact.phoneMatches?.find((item) => item.phone === phone)
  if (!match && !detailsOf(contact, phone)?.shared) return null
  return (
    <span className="record-field__note">
      {match ? <PhoneMatchText match={match} /> : t('phoneHint.shared')}
    </span>
  )
}

/** Телефоны или email списком: первый — основной, любой можно сделать основным или убрать. */
function KeysRow({
  api,
  projectId,
  contact,
  canEdit,
  save,
  field,
}: RowProps & Pick<RecordFieldsProps, 'api' | 'projectId'> & { field: 'phones' | 'emails' }) {
  const { t } = useTranslation('contact-card')
  const edit = useRowEdit(save)
  const nextKey = useRef(0)
  const values = contact[field]
  const phone = field === 'phones'
  const shown = phone ? values.map(formatPhone) : values
  const toRows = (list: string[]): KeyRow[] =>
    (list.length === 0 ? [''] : list).map((value) => ({ key: nextKey.current++, value }))
  const [rows, setRows] = useState<KeyRow[]>([])
  const [errors, setErrors] = useState<Record<number, string>>({})
  const label = phone ? t('side.phone') : t('side.email')
  const invalidText = phone ? t('form.invalidPhone') : t('form.invalidEmail')
  const normalize = phone ? phoneText : normalizeEmail
  const filled = () => rows.filter((row) => row.value.trim() !== '')
  const change = (row: KeyRow, value: string) => {
    setRows(rows.map((r) => (r.key === row.key ? { ...r, value } : r)))
    setErrors({})
  }

  const submit = () => {
    const bad: Record<number, string> = {}
    rows.forEach((row, index) => {
      if (row.value.trim() !== '' && normalize(row.value) === null) bad[index] = invalidText
    })
    setErrors(bad)
    if (Object.keys(bad).length > 0) return
    const sent = filled().map((row) => row.value.trim())
    const same =
      sent.length === values.length &&
      // Форма показывает номер с «+» по группам (formatPhone): не тронутый — не правка.
      sent.every((value, index) => normalize(value) === values[index] || value === shown[index])
    if (same) {
      edit.close()
      return
    }
    void edit.submit({ [field]: sent }, (failure) => {
      // Ошибка API `phones.N` / `emails.N` — у поля N среди отправленных.
      const code = phone ? 'INVALID_PHONE' : 'INVALID_EMAIL'
      if (!(failure instanceof ContactsApiError) || failure.code !== code) return false
      const path = failure.details.path
      if (typeof path !== 'string' || !path.startsWith(`${field}.`)) return false
      const row = filled()[Number(path.slice(field.length + 1))]
      if (!row) return false
      setErrors({ [rows.indexOf(row)]: invalidText })
      return true
    })
  }

  const view =
    values.length === 0 ? (
      <Empty />
    ) : (
      <span className="record-field__list">
        {values.map((value, index) => (
          <Fragment key={value}>
            <span className="record-field__item">
              {phone ? (
                <PhoneLink value={value} />
              ) : (
                <a href={`mailto:${value}`} title={value}>
                  {value}
                </a>
              )}
              {phone && detailsOf(contact, value)?.label && (
                <span className="record-card__muted">{detailsOf(contact, value)?.label}</span>
              )}
              {index === 0 && values.length > 1 && (
                <span className="record-card__muted">{t('side.primary')}</span>
              )}
            </span>
            {phone && <SharedPhoneNote contact={contact} phone={value} />}
          </Fragment>
        ))}
      </span>
    )

  return (
    <EditableRow
      label={label}
      view={view}
      linked={values.length > 0}
      canEdit={canEdit}
      edit={{
        ...edit,
        open: () => {
          setRows(toRows(shown))
          setErrors({})
          edit.open()
        },
      }}
      onSubmit={submit}
    >
      <div className="record-form__keys">
        {rows.map((row, index) => (
          <div key={row.key} className="record-form__key">
            {phone ? (
              <PhoneField
                api={api}
                projectId={projectId}
                contactId={contact.id}
                label={index === 0 ? t('form.phonePrimary') : t('form.phone')}
                error={errors[index]}
                value={row.value}
                onChange={(value) => change(row, value)}
                autoFocus={index === 0}
              />
            ) : (
              <Field
                label={index === 0 ? t('form.emailPrimary') : t('form.email')}
                error={errors[index]}
              >
                <Input
                  type="email"
                  value={row.value}
                  onChange={(event) => change(row, event.target.value)}
                  autoFocus={index === 0}
                />
              </Field>
            )}
            <div className="record-form__key-actions">
              {index > 0 && (
                <Button
                  variant="quiet"
                  size="sm"
                  onClick={() => setRows([row, ...rows.filter((r) => r.key !== row.key)])}
                >
                  {t('form.makePrimary')}
                </Button>
              )}
              {rows.length > 1 && (
                <Button
                  variant="quiet"
                  size="sm"
                  onClick={() => setRows(rows.filter((r) => r.key !== row.key))}
                >
                  {t('form.removeItem')}
                </Button>
              )}
            </div>
          </div>
        ))}
        <Button
          variant="quiet"
          size="sm"
          onClick={() => setRows([...rows, { key: nextKey.current++, value: '' }])}
        >
          {phone ? t('form.addPhone') : t('form.addEmail')}
        </Button>
      </div>
    </EditableRow>
  )
}

/** День рождения — календарный день: пояс его не сдвигает (formatDate). */
function BirthdayRow({ contact, canEdit, save }: RowProps) {
  const { t } = useTranslation('contact-card')
  const format = useFormat()
  const dateProblem = useDateProblem()
  const edit = useRowEdit(save)
  const current = contact.birthday ?? ''
  const [draft, setDraft] = useState(current)
  const [problem, setProblem] = useState<string | null>(null)
  const label = t('form.birthday')

  const submit = () => {
    const found = dateProblem('date', draft, current)
    setProblem(found)
    if (found !== null) return
    if (draft === current) {
      edit.close()
      return
    }
    void edit.submit({ birthday: draft || null })
  }

  return (
    <EditableRow
      label={label}
      view={current === '' ? <Empty /> : format.formatDate(current)}
      linked={false}
      canEdit={canEdit}
      edit={{
        ...edit,
        open: () => {
          setDraft(current)
          setProblem(null)
          edit.open()
        },
      }}
      onSubmit={submit}
    >
      <Field label={label} error={problem}>
        <DateInput
          type="date"
          value={draft}
          onValue={(value) => {
            setDraft(value)
            setProblem(null)
          }}
          autoFocus
        />
      </Field>
    </EditableRow>
  )
}

function LanguageRow({
  contact,
  canEdit,
  save,
  projectId,
}: RowProps & Pick<RecordFieldsProps, 'projectId'>) {
  const { t } = useTranslation('contact-card')
  const edit = useRowEdit(save)
  const [draft, setDraft] = useState('')
  const label = t('side.language')

  const submit = () => {
    const language = draft === '' ? null : draft
    if (language === contact.language) {
      edit.close()
      return
    }
    void edit.submit({ language })
  }

  return (
    <EditableRow
      label={label}
      view={
        contact.language ? (
          <ValueName projectId={projectId} list="contactLanguages" code={contact.language} />
        ) : (
          <Empty />
        )
      }
      linked={false}
      canEdit={canEdit}
      edit={{
        ...edit,
        open: () => {
          setDraft(contact.language ?? '')
          edit.open()
        },
      }}
      onSubmit={submit}
    >
      <Field label={label}>
        <Select value={draft} onChange={(event) => setDraft(event.target.value)} autoFocus>
          <option value="">{t('form.noLanguage')}</option>
          <ValueListOptions
            projectId={projectId}
            list="contactLanguages"
            current={contact.language}
          />
        </Select>
      </Field>
    </EditableRow>
  )
}

const NEW_ORGANIZATION = 'new-organization'

/** Организация: не больше одной — найти, создать или убрать. */
function OrganizationRow({
  contact,
  canEdit,
  save,
  api,
  projectId,
  canCreateOrganization,
}: RowProps & {
  api: RecordFieldsProps['api']
  projectId: string
  canCreateOrganization: boolean
}) {
  const { t } = useTranslation('contact-card')
  const code = useProjectCode()
  const contactError = useContactError()
  const edit = useRowEdit(save)
  const organizationId = contact.organizationId
  const organization = useQuery({
    queryKey: projectQueryKey(projectId, 'organization', organizationId),
    queryFn: () => api.organization(projectId, organizationId ?? ''),
    enabled: organizationId !== null,
    retry: false,
  })
  // Доступ закрыли или запись удалили: название из прежнего ответа в кэше не показываем.
  const organizationName = (!organization.isError && organization.data?.name) || '…'
  const [chosen, setChosen] = useState<{ id: string; name: string } | null>(null)
  const [search, setSearch] = useState('')
  const searchText = search.trim()
  const suggestions = useQuery({
    queryKey: projectQueryKey(projectId, 'organizations', 'search', searchText),
    queryFn: () => api.searchOrganizations(projectId, searchText),
    enabled: edit.editing && searchText.length >= 1,
    retry: false,
  })
  const options: ComboboxOption[] = [
    ...(suggestions.data ?? []).map((org) => ({ id: org.id, label: org.name })),
    ...(canCreateOrganization && searchText !== ''
      ? [{ id: NEW_ORGANIZATION, label: t('form.createOrganization', { name: searchText }) }]
      : []),
  ]
  const label = t('side.organization')

  async function choose(option: ComboboxOption) {
    edit.setError(null)
    if (option.id !== NEW_ORGANIZATION) {
      setChosen({ id: option.id, name: option.label })
      setSearch('')
      return
    }
    try {
      const created = await api.createOrganization(projectId, { name: searchText })
      setChosen({ id: created.id, name: created.name })
      setSearch('')
    } catch (failure) {
      edit.setError(contactError(failure))
    }
  }

  const submit = () => {
    const next = chosen?.id ?? null
    if (next === organizationId) {
      edit.close()
      return
    }
    void edit.submit({ organizationId: next })
  }

  return (
    <EditableRow
      label={label}
      view={
        organizationId === null ? (
          <Empty />
        ) : (
          <Link to="/p/$code/organizations/$organizationId" params={{ code, organizationId }}>
            {organizationName}
          </Link>
        )
      }
      linked={organizationId !== null}
      canEdit={canEdit}
      edit={{
        ...edit,
        open: () => {
          setChosen(organizationId === null ? null : { id: organizationId, name: organizationName })
          setSearch('')
          edit.open()
        },
      }}
      onSubmit={submit}
    >
      {chosen ? (
        <div className="record-form__organization">
          <span className="record-form__organization-name">{chosen.name}</span>
          <Button variant="quiet" size="sm" onClick={() => setChosen(null)}>
            {t('form.clearOrganization')}
          </Button>
        </div>
      ) : (
        <Combobox
          label={t('form.organizationSearch')}
          value={search}
          onValueChange={setSearch}
          options={options}
          onSelect={(option) => void choose(option)}
          placeholder={t('form.organizationPlaceholder')}
          emptyText={t('form.noOrganizations')}
        />
      )}
    </EditableRow>
  )
}

/** «Власник» записи (тикет crm-pipedrive-look/46): контакт и организация. */
export interface OwnerFieldProps {
  projectId: string
  entity: 'contact' | 'organization'
  /** Права роли: от них зависит, откуда брать людей. */
  permissions: RolePermissions
  /** Владелец записи; null — нет. */
  ownerId: string | null
  /** Вошедший пользователь: его имя известно и без списка участников. */
  user: FieldMember
  /** Право изменять запись: без него — только чтение. */
  canEdit: boolean
  /** Сохранить нового владельца (null — снять); отказ API — исключение. */
  save: (ownerId: string | null) => Promise<void>
}

/** Пункт меню «Без власника»: id участника — uuid, с ним не совпадёт. */
const NO_OWNER = 'no-owner'

/**
 * Владелец записи в шапке страницы контакта и организации, как в Pipedrive (тикет
 * crm-pipedrive-look/56): «Власник: имя ▾». С правом изменять запись — меню: действующие
 * участники проекта и «Без власника», выбор сохраняется сразу, без окна. Без права — та же
 * надпись без «▾», только чтение. Люди — по праву роли (useProjectMembers, тикет 68): все
 * участники или действующие в охвате сделок. Имя владельца вне этого списка — из строки списка
 * контактов или организаций; сервер его не отдал — «Інший менеджер».
 */
export function OwnerField({
  projectId,
  entity,
  permissions,
  ownerId,
  user,
  canEdit,
  save,
}: OwnerFieldProps) {
  const { t } = useTranslation('contact-card')
  const fieldsApi = useCustomFieldsApi()
  const contactError = useContactError()
  const [error, setError] = useState<FormError | null>(null)
  const people = useProjectMembers(fieldsApi, projectId, permissions)
  const listedName = useOwnerName({
    projectId,
    entity: ENTITY_PATH[entity],
    ownerId,
    userId: user.userId,
    known: people,
    load: (id) => fieldsApi.ownerName(projectId, entity, id),
  })
  const nameOf = (id: string) =>
    people.members?.find((member) => member.userId === id)?.name ??
    (id === user.userId ? user.name : (listedName ?? t('side.ownerHidden')))
  const choices: { id: string; name: string }[] = people.members
    ? people.members.filter((m) => !m.disabled).map((m) => ({ id: m.userId, name: m.name }))
    : user.disabled
      ? []
      : [{ id: user.userId, name: user.name }]
  // Текущий владелец, которого нет среди выбора (отключён или список недоступен), остаётся
  // пунктом меню: его видно, но смена на него же ничего не меняет.
  if (ownerId !== null && !choices.some((choice) => choice.id === ownerId)) {
    choices.push({ id: ownerId, name: nameOf(ownerId) })
  }
  const name = ownerId === null ? t('side.none') : nameOf(ownerId)

  const choose = async (next: string | null) => {
    setError(null)
    try {
      await save(next)
    } catch (failure) {
      setError(contactError(failure))
    }
  }
  // Нынешний владелец в меню есть, но не выбирается, как в меню ответственного сделки.
  const items: MenuItem[] = [
    ...choices.map((choice) => ({
      id: choice.id,
      label: choice.name,
      disabled: choice.id === ownerId,
      onSelect: () => void choose(choice.id),
    })),
    {
      id: NO_OWNER,
      label: t('form.noOwner'),
      disabled: ownerId === null,
      onSelect: () => void choose(null),
    },
  ]
  const face = (
    <span className="record-card__owner-face">
      <span className="record-card__owner-label">{t('side.ownerHead')}</span>{' '}
      <span className="record-card__owner-name">{name}</span>
    </span>
  )

  return (
    <div className="record-card__owner">
      {canEdit ? (
        <Menu
          label={t('side.ownerChange', { name })}
          icon={
            <>
              {face}
              <span className="record-card__owner-caret" aria-hidden="true">
                ▾
              </span>
            </>
          }
          items={items}
          variant="quiet"
          size="sm"
          align="end"
        />
      ) : (
        face
      )}
      <FormErrorNotice error={error} />
    </div>
  )
}

function Empty() {
  const { t } = useTranslation('contact-card')
  return <span className="record-field__empty">{t('side.none')}</span>
}
