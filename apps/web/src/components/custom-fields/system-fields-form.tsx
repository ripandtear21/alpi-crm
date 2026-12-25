import {
  fieldName,
  hasStandalone,
  isContactFillField,
  isOrganizationFillField,
  isRequirableSystemField,
  type MissingRecordField,
  type MissingSystemField,
  normalizeEmail,
  phoneText,
  type RequirableSystemField,
  type RolePermissions,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DEAL_AMOUNT_INPUT, DEAL_CURRENCIES } from '../../routes/deals/deals-api.ts'
import {
  NewDealParticipants,
  type NewParticipant,
} from '../../routes/deals/new-deal-participants.tsx'
import { Field, Input, Select } from '../../ui/field.tsx'
import { useSearchReady } from '../../use-settled.ts'
import { DateInput, useDateProblem } from '../date-input/date-input.tsx'
import { LabelSelect } from '../deal-labels/label-picker.tsx'
import type { LineError } from '../deal-products/deal-products.tsx'
import {
  NewDealProducts,
  type NewLineInput,
  type NewProductLine,
  readNewLine,
  useNewLineErrors,
} from '../deal-products/new-deal-products.tsx'
import { useContactsApi } from '../organization-form/contacts-api-context.tsx'
import { contactHint } from '../phone-field/contact-hint.tsx'
import { PhoneField } from '../phone-field/phone-field.tsx'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import { useCustomFieldsApi } from './custom-fields-api.tsx'
import { type FieldMember, useFieldLocale } from './field-editor.tsx'
import { AlreadyFilledError } from './fill-attempt.ts'
import { type Choice, OrganizationChoice, RecordChoice } from './record-choice.tsx'
import { type RecordFill, useRecordFieldsForm } from './record-fields-form.tsx'

// Обязательные поля в форме заполнения, кроме своих полей сделки (тикеты crm-fields/11 и 12): системные
// поля, метки, участники, поля основного контакта и организации (record-fields-form.tsx). Какие не
// заполнены и какие из них человек вправе заполнить сам, говорит отказ API (`details.system` и
// `details.records`); значения уходят тем же запросом, что и действие, в `fill` — всё или ничего.
// Контакта или организации у сделки нет — форма сначала просит выбрать запись и спрашивает только то,
// чего у выбранной нет. Остальные — строкой «заповнити не можна»: ни записей, ни значений там нет.

/** Значения системных полей в запросе действия (apps/api/src/deals/deals.ts, `fill`). */
export interface DealFill extends RecordFill {
  amount?: number
  expectedCloseDate?: string
  organizationId?: string
  primaryContactId?: string
  ownerId?: string
  products?: NewLineInput[]
  contactPhone?: string
  contactEmail?: string
  labels?: string[]
  participants?: { contactId: string; role: string | null }[]
}

/** Что форме нужно знать о сделке. */
export interface FilledDeal {
  currency: string
  primaryContactId: string | null
  organizationId: string | null
}

interface ChosenContact extends Choice {
  hasPhone: boolean
  hasEmail: boolean
}

const NO_ERRORS: Readonly<Record<string, string>> = {}

/** Названия системных полей на языке интерфейса. */
export function useSystemFieldName(): (code: RequirableSystemField) => string {
  const { t } = useTranslation('custom-fields')
  return (code) => t(`system.${code}`)
}

const withSelf = (
  members: readonly FieldMember[],
  { userId, me }: { userId: string; me: string },
): readonly FieldMember[] =>
  members.some((member) => member.userId === userId)
    ? members
    : [{ userId, name: me, disabled: false }, ...members]

/**
 * Кого можно поставить ответственным: без права «передача сделок» сделку общей очереди берут только
 * себе (deals.ts, resolveOwner). `me` — подпись себя, если в списке его нет.
 */
export function ownerChoices({
  members,
  permissions,
  userId,
  me,
}: {
  members: readonly FieldMember[]
  permissions: RolePermissions | null
  userId: string
  me: string
}): readonly FieldMember[] {
  const canTransfer = permissions !== null && hasStandalone(permissions, 'transfer_deals')
  return withSelf(
    members.filter((member) => (canTransfer ? !member.disabled : member.userId === userId)),
    { userId, me },
  )
}

/**
 * Отказ API о поле из `fill` — с названием поля; действие уже выполнила прошлая попытка — об этом;
 * другой отказ — null.
 */
export function useFillErrorText(): (error: unknown) => string | null {
  const { t } = useTranslation('custom-fields')
  const name = useSystemFieldName()
  return (error) => {
    if (error instanceof AlreadyFilledError) return t('fill.alreadyDone')
    const details = (error as { details?: Record<string, unknown> | null } | null)?.details
    const path = typeof details?.path === 'string' ? details.path : ''
    const code = path.startsWith('fill.') ? path.split('.')[1] : undefined
    if (code === 'contactCustom') return t('fill.invalidRecord.contact')
    if (code === 'organizationCustom') return t('fill.invalidRecord.organization')
    return isRequirableSystemField(code) ? t('fill.invalid', { field: name(code) }) : null
  }
}

/**
 * Поля ввода недостающих полей и сбор значений. `inputs` — разметка, `fillable` — есть ли что
 * заполнить; `collect` проверяет введённое и отдаёт `fill` или null (ошибки уже у полей).
 */
export function useSystemFieldsForm({
  projectId,
  missing,
  records,
  deal,
  permissions,
  members,
  userId,
}: {
  projectId: string
  missing: readonly MissingSystemField[]
  /** Недостающие свои поля контакта и организации сделки. */
  records: readonly MissingRecordField[]
  deal: FilledDeal
  permissions: RolePermissions | null
  members: readonly FieldMember[]
  userId: string
}): { inputs: ReactNode; fillable: boolean; collect: () => DealFill | null } {
  const { t } = useTranslation('custom-fields')
  const locale = useFieldLocale()
  const labelsId = useId()
  const name = useSystemFieldName()
  const contactsApi = useContactsApi()
  const fieldsApi = useCustomFieldsApi()
  const dateProblem = useDateProblem()
  const lineErrorOf = useNewLineErrors()
  const [amount, setAmount] = useState('')
  const [closeDate, setCloseDate] = useState('')
  const [ownerId, setOwnerId] = useState('')
  const [phone, setPhone] = useState('')
  const [email, setEmail] = useState('')
  const [contact, setContact] = useState<ChosenContact | null>(null)
  const [contactText, setContactText] = useState('')
  const [organization, setOrganization] = useState<Choice | null>(null)
  const [labelIds, setLabelIds] = useState<string[]>([])
  const [people, setPeople] = useState<NewParticipant[]>([])
  const [personText, setPersonText] = useState('')
  const [personNotChosen, setPersonNotChosen] = useState(false)
  const [lines, setLines] = useState<NewProductLine[]>([])
  const [productText, setProductText] = useState('')
  const [productNotChosen, setProductNotChosen] = useState(false)
  const [lineErrors, setLineErrors] = useState<Record<number, LineError>>({})
  const [errors, setErrors] = useState<Partial<Record<RequirableSystemField, string | undefined>>>(
    {},
  )
  const currency = DEAL_CURRENCIES.find((known) => known === deal.currency) ?? DEAL_CURRENCIES[0]

  const codes = new Set(missing.filter((field) => field.fillable).map((field) => field.code))
  const own = (entity: MissingRecordField['entity']) =>
    records.filter((field) => field.fillable && field.entity === entity)
  const contactOwn = own('contact')
  const organizationOwn = own('organization')
  const contactCodes = [...codes].filter(isContactFillField)
  const organizationCodes = [...codes].filter(isOrganizationFillField)
  // Контакт поменяют этой же формой — телефон, email и другие поля нужны ему, а не прежнему.
  const picksContact =
    codes.has('primaryContactId') ||
    (deal.primaryContactId === null &&
      (codes.has('contactPhone') ||
        codes.has('contactEmail') ||
        contactCodes.length + contactOwn.length > 0))
  const picksOrganization =
    codes.has('organizationId') ||
    (deal.organizationId === null && organizationCodes.length + organizationOwn.length > 0)
  const needsPhone =
    codes.has('contactPhone') && (picksContact ? contact !== null && !contact.hasPhone : true)
  const needsEmail =
    codes.has('contactEmail') && (picksContact ? contact !== null && !contact.hasEmail : true)
  const denied = missing.filter((field) => !field.fillable)

  const contactQuery = contactText.trim()
  const contactReady = useSearchReady(contactQuery)
  const contacts = useQuery({
    queryKey: projectQueryKey(projectId, 'deals', 'fill-contact-search', contactQuery),
    queryFn: () => contactsApi.searchContacts(projectId, contactQuery),
    enabled: picksContact && contact === null && contactReady && contactQuery.length >= 2,
    retry: false,
  })
  // Тот же ключ и тот же список, что у карточки сделки.
  const catalogue = useQuery({
    queryKey: projectQueryKey(projectId, 'products'),
    queryFn: () => fieldsApi.products(projectId),
    enabled: codes.has('products'),
    retry: false,
  })

  const self = { userId, me: t('fill.me') }
  const owners = ownerChoices({ members, permissions, ...self })

  const forget = (code: RequirableSystemField) =>
    setErrors((current) => ({ ...current, [code]: undefined }))
  const amountValue = DEAL_AMOUNT_INPUT.test(amount.trim())
    ? Number(amount.trim().replace(',', '.'))
    : null
  const label = (code: RequirableSystemField) => t('fill.label', { field: name(code) })
  const deniedNames = [
    ...denied.map((field) => name(field.code)),
    ...records
      .filter((field) => !field.fillable)
      .map((field) => t(`fill.record.${field.entity}`, { field: fieldName(field, locale) })),
  ]

  // Владельца контакта и организации ставит каждый, кто вправе их менять.
  const recordForm = {
    projectId,
    label,
    owners: withSelf(
      members.filter((member) => !member.disabled),
      self,
    ),
    members,
  }
  const contactForm = useRecordFieldsForm({
    ...recordForm,
    entity: 'contact',
    codes: contactCodes,
    own: contactOwn,
    picked: picksContact ? (contact?.id ?? null) : undefined,
  })
  const organizationForm = useRecordFieldsForm({
    ...recordForm,
    entity: 'organization',
    codes: organizationCodes,
    own: organizationOwn,
    picked: picksOrganization ? (organization?.id ?? null) : undefined,
  })

  function collect(): DealFill | null {
    const fill: DealFill = {}
    const wrong: typeof errors = {}
    if (codes.has('amount')) {
      if (amountValue !== null) fill.amount = amountValue
      else wrong.amount = amount.trim() === '' ? t('fill.required') : t('fill.amountInvalid')
    }
    if (codes.has('expectedCloseDate')) {
      const problem = dateProblem('date', closeDate)
      if (closeDate !== '' && problem === null) fill.expectedCloseDate = closeDate
      else wrong.expectedCloseDate = problem ?? t('fill.required')
    }
    if (picksOrganization) {
      if (organization) fill.organizationId = organization.id
      else wrong.organizationId = t('fill.choose')
    }
    if (picksContact) {
      if (contact) fill.primaryContactId = contact.id
      else wrong.primaryContactId = t('fill.choose')
    }
    if (needsPhone) {
      if (phoneText(phone) !== null) fill.contactPhone = phone.trim()
      else
        wrong.contactPhone = phone.trim() === '' ? t('fill.required') : t('problems.format_phone')
    }
    if (needsEmail) {
      if (normalizeEmail(email) !== null) fill.contactEmail = email.trim()
      else
        wrong.contactEmail = email.trim() === '' ? t('fill.required') : t('problems.format_email')
    }
    if (codes.has('ownerId')) {
      if (ownerId !== '') fill.ownerId = ownerId
      else wrong.ownerId = t('fill.choose')
    }
    if (codes.has('labels')) {
      if (labelIds.length > 0) fill.labels = labelIds
      else wrong.labels = t('fill.labels')
    }
    let linesFit = true
    if (codes.has('participants')) {
      // Контакт набрали, а из списка не выбрали — как в окне «Нова угода»: молча не теряем.
      const notChosen = personText.trim() !== ''
      if (people.length === 0 && !notChosen) wrong.participants = t('fill.participants')
      setPersonNotChosen(notChosen)
      linesFit = !notChosen
      fill.participants = people.map(({ contactId, role }) => ({
        contactId,
        role: role.trim() || null,
      }))
    }
    if (codes.has('products')) {
      const read: NewLineInput[] = []
      const bad: Record<number, LineError> = {}
      for (const line of lines) {
        const result = readNewLine(line, currency)
        if ('input' in result) read.push(result.input)
        else bad[line.key] = lineErrorOf.ofProblem(result.problem, currency)
      }
      // Товар набрали, а из списка не выбрали — как в окне «Нова угода»: молча не теряем.
      const notChosen = productText.trim() !== ''
      if (read.length === 0 && Object.keys(bad).length === 0 && !notChosen) {
        wrong.products = t('fill.products')
      }
      linesFit &&= !notChosen && Object.keys(bad).length === 0
      setLineErrors(bad)
      setProductNotChosen(notChosen)
      fill.products = read
    }
    setErrors(wrong)
    // Обе записи — сразу: ошибки видны у всех полей, а не по очереди.
    const ofContact = contactForm.collect()
    const ofOrganization = organizationForm.collect()
    if (!linesFit || Object.keys(wrong).length > 0 || !ofContact || !ofOrganization) return null
    return { ...fill, ...ofContact, ...ofOrganization }
  }

  const inputs = (
    <>
      {codes.has('amount') && (
        <Field label={`${label('amount')} (${currency})`} error={errors.amount}>
          <Input
            inputMode="decimal"
            value={amount}
            onChange={(event) => {
              setAmount(event.target.value)
              forget('amount')
            }}
          />
        </Field>
      )}
      {codes.has('expectedCloseDate') && (
        <Field label={label('expectedCloseDate')} error={errors.expectedCloseDate}>
          <DateInput
            type="date"
            value={closeDate}
            onValue={(value) => {
              setCloseDate(value)
              forget('expectedCloseDate')
            }}
          />
        </Field>
      )}
      {picksOrganization && (
        <OrganizationChoice
          projectId={projectId}
          label={label('organizationId')}
          chosen={organization}
          onChosen={(next) => {
            setOrganization(next)
            forget('organizationId')
          }}
          error={errors.organizationId}
        />
      )}
      {organizationForm.inputs}
      {picksContact && (
        <RecordChoice
          label={label('primaryContactId')}
          chosen={contact}
          onChosen={(id) => {
            const found = contacts.data?.find((item) => item.id === id)
            setContact(
              found
                ? {
                    id: found.id,
                    name: [found.firstName, found.lastName].filter(Boolean).join(' '),
                    hasPhone: found.phones.length > 0,
                    hasEmail: found.emails.length > 0,
                  }
                : null,
            )
            setContactText('')
            // Основной контакт участником не бывает.
            setPeople((current) => current.filter((person) => person.contactId !== id))
            forget('primaryContactId')
          }}
          text={contactText}
          onText={setContactText}
          options={(contacts.data ?? []).map((item) => ({
            id: item.id,
            label: [item.firstName, item.lastName].filter(Boolean).join(' '),
            hint: contactHint(item, contactQuery),
          }))}
          emptyText={contacts.isSuccess ? t('fill.notFound') : undefined}
          error={errors.primaryContactId}
        />
      )}
      {needsPhone && (
        <PhoneField
          api={contactsApi}
          projectId={projectId}
          contactId={contact?.id ?? deal.primaryContactId ?? undefined}
          label={label('contactPhone')}
          error={errors.contactPhone}
          value={phone}
          onChange={(value) => {
            setPhone(value)
            forget('contactPhone')
          }}
        />
      )}
      {needsEmail && (
        <Field label={label('contactEmail')} error={errors.contactEmail}>
          <Input
            type="email"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value)
              forget('contactEmail')
            }}
          />
        </Field>
      )}
      {contactForm.inputs}
      {codes.has('participants') && (
        <fieldset className="ui-field custom-fields__products">
          <legend className="ui-field__label">{label('participants')}</legend>
          <NewDealParticipants
            api={contactsApi}
            projectId={projectId}
            people={people}
            onPeople={(next) => {
              setPeople(next)
              forget('participants')
            }}
            errors={NO_ERRORS}
            primaryContactId={contact?.id ?? deal.primaryContactId}
            search={personText}
            onSearch={(next) => {
              setPersonText(next)
              setPersonNotChosen(false)
            }}
            searchError={personNotChosen}
          />
          {errors.participants && (
            <span className="ui-field__error" role="alert">
              {errors.participants}
            </span>
          )}
        </fieldset>
      )}
      {codes.has('ownerId') && (
        <Field label={label('ownerId')} error={errors.ownerId}>
          <Select
            value={ownerId}
            onChange={(event) => {
              setOwnerId(event.target.value)
              forget('ownerId')
            }}
          >
            <option value="">{t('value.none')}</option>
            {owners.map((member) => (
              <option key={member.userId} value={member.userId}>
                {member.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {codes.has('labels') && (
        <div className="ui-field">
          <span id={labelsId} className="ui-field__label">
            {label('labels')}
          </span>
          <LabelSelect
            projectId={projectId}
            permissions={permissions}
            allowed
            labelledBy={labelsId}
            {...(errors.labels ? { describedBy: `${labelsId}-error`, invalid: true } : {})}
            value={labelIds}
            onChange={(next) => {
              setLabelIds(next)
              forget('labels')
            }}
          />
          {errors.labels && (
            <span id={`${labelsId}-error`} className="ui-field__error" role="alert">
              {errors.labels}
            </span>
          )}
        </div>
      )}
      {codes.has('products') && (
        <fieldset className="ui-field custom-fields__products">
          <legend className="ui-field__label">{label('products')}</legend>
          {catalogue.isError && (
            <p className="ui-field__error" role="alert">
              {t('fill.productsFailed')}
            </p>
          )}
          <NewDealProducts
            lines={lines}
            onLines={(next) => {
              setLines(next)
              setLineErrors({})
              forget('products')
            }}
            errors={lineErrors}
            search={productText}
            onSearch={(next) => {
              setProductText(next)
              setProductNotChosen(false)
            }}
            searchError={productNotChosen}
            catalogue={catalogue.data}
            currency={currency}
            amount={codes.has('amount') ? amountValue : null}
            onApplyTotal={(total) => {
              setAmount(String(total))
              forget('amount')
            }}
          />
          {errors.products && (
            <span className="ui-field__error" role="alert">
              {errors.products}
            </span>
          )}
        </fieldset>
      )}
      {deniedNames.length > 0 && (
        <p className="ui-notice">{t('fill.denied', { fields: deniedNames.join(', ') })}</p>
      )}
    </>
  )
  return { inputs, fillable: codes.size + contactOwn.length + organizationOwn.length > 0, collect }
}
