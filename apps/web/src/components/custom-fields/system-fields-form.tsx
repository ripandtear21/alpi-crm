import {
  hasStandalone,
  isRequirableSystemField,
  type MissingSystemField,
  normalizeEmail,
  phoneText,
  type RequirableSystemField,
  type RolePermissions,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DEAL_AMOUNT_INPUT, DEAL_CURRENCIES } from '../../routes/deals/deals-api.ts'
import { Button } from '../../ui/button.tsx'
import { Combobox } from '../../ui/combobox.tsx'
import { Field, Input, Select } from '../../ui/field.tsx'
import { useSearchReady } from '../../use-settled.ts'
import { DateInput, useDateProblem } from '../date-input/date-input.tsx'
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
import type { FieldMember } from './field-editor.tsx'
import { AlreadyFilledError } from './fill-attempt.ts'

// Обязательные системные поля сделки в форме заполнения (тикет crm-fields/11): сумма, дата закрытия,
// организация, контакт, ответственный, товары, телефон и email контакта. Какие не заполнены и какие
// из них человек вправе заполнить сам, говорит отказ API (`details.system`); значения уходят тем же
// запросом, что и действие, в `fill` — всё или ничего. Телефон и email — основному контакту сделки; у
// сделки его нет — форма сначала просит выбрать контакт, и если телефон у него уже есть, второго не
// спрашивает. Остальные — строкой «заповнити не можна»: ни записей, ни значений там нет.

/** Значения системных полей в запросе действия (apps/api/src/deals/deals.ts, `fill`). */
export interface DealFill {
  amount?: number
  expectedCloseDate?: string
  organizationId?: string
  primaryContactId?: string
  ownerId?: string
  products?: NewLineInput[]
  contactPhone?: string
  contactEmail?: string
}

/** Что форме нужно знать о сделке. */
export interface FilledDeal {
  currency: string
  primaryContactId: string | null
}

interface Choice {
  id: string
  name: string
}

interface ChosenContact extends Choice {
  hasPhone: boolean
  hasEmail: boolean
}

/** Названия системных полей на языке интерфейса. */
export function useSystemFieldName(): (code: RequirableSystemField) => string {
  const { t } = useTranslation('custom-fields')
  return (code) => t(`system.${code}`)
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
    return isRequirableSystemField(code) ? t('fill.invalid', { field: name(code) }) : null
  }
}

/** Выбор записи поиском; выбранная — названием с кнопкой «Прибрати». */
function RecordChoice({
  label,
  chosen,
  onChosen,
  text,
  onText,
  options,
  emptyText,
  error,
}: {
  label: string
  chosen: Choice | null
  /** id выбранной записи; null — убрать выбор. */
  onChosen: (id: string | null) => void
  text: string
  onText: (text: string) => void
  options: readonly { id: string; label: string; hint?: ReactNode }[]
  emptyText: string | undefined
  error: string | undefined
}) {
  const { t } = useTranslation('custom-fields')
  if (chosen) {
    return (
      <fieldset className="ui-field custom-fields__choice">
        <legend className="ui-field__label">{label}</legend>
        <span>{chosen.name}</span>
        <Button variant="quiet" size="sm" onClick={() => onChosen(null)}>
          {t('fill.clear')}
        </Button>
      </fieldset>
    )
  }
  return (
    <Combobox
      label={label}
      value={text}
      onValueChange={onText}
      options={[...options]}
      onSelect={({ id }) => onChosen(id)}
      placeholder={t('fill.search')}
      {...(emptyText === undefined ? {} : { emptyText })}
      {...(error === undefined ? {} : { error })}
    />
  )
}

/**
 * Поля ввода недостающих системных полей и сбор значений. `inputs` — разметка, `fillable` — есть ли что
 * заполнить; `collect` проверяет введённое и отдаёт `fill` или null (ошибки уже у полей).
 */
export function useSystemFieldsForm({
  projectId,
  missing,
  deal,
  permissions,
  members,
  userId,
}: {
  projectId: string
  missing: readonly MissingSystemField[]
  deal: FilledDeal
  permissions: RolePermissions | null
  members: readonly FieldMember[]
  userId: string
}): { inputs: ReactNode; fillable: boolean; collect: () => DealFill | null } {
  const { t } = useTranslation('custom-fields')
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
  const [organizationText, setOrganizationText] = useState('')
  const [lines, setLines] = useState<NewProductLine[]>([])
  const [productText, setProductText] = useState('')
  const [productNotChosen, setProductNotChosen] = useState(false)
  const [lineErrors, setLineErrors] = useState<Record<number, LineError>>({})
  const [errors, setErrors] = useState<Partial<Record<RequirableSystemField, string | undefined>>>(
    {},
  )
  const currency = DEAL_CURRENCIES.find((known) => known === deal.currency) ?? DEAL_CURRENCIES[0]

  const codes = new Set(missing.filter((field) => field.fillable).map((field) => field.code))
  // Контакт поменяют этой же формой — телефон и email нужны ему, а не прежнему.
  const picksContact =
    codes.has('primaryContactId') ||
    (deal.primaryContactId === null && (codes.has('contactPhone') || codes.has('contactEmail')))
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
  const organizationQuery = organizationText.trim()
  const organizationReady = useSearchReady(organizationQuery)
  const organizations = useQuery({
    queryKey: projectQueryKey(projectId, 'organizations', 'search', organizationQuery),
    queryFn: () => contactsApi.searchOrganizations(projectId, organizationQuery),
    enabled:
      codes.has('organizationId') &&
      organization === null &&
      organizationReady &&
      organizationQuery.length >= 1,
    retry: false,
  })
  // Тот же ключ и тот же список, что у карточки сделки.
  const catalogue = useQuery({
    queryKey: projectQueryKey(projectId, 'products'),
    queryFn: () => fieldsApi.products(projectId),
    enabled: codes.has('products'),
    retry: false,
  })

  // Без права «передача сделок» сделку общей очереди можно взять только себе (deals.ts, resolveOwner).
  const canTransfer = permissions !== null && hasStandalone(permissions, 'transfer_deals')
  const people = members.filter((member) =>
    canTransfer ? !member.disabled : member.userId === userId,
  )
  const owners = people.some((member) => member.userId === userId)
    ? people
    : [{ userId, name: t('fill.me'), disabled: false }, ...people]

  const forget = (code: RequirableSystemField) =>
    setErrors((current) => ({ ...current, [code]: undefined }))
  const amountValue = DEAL_AMOUNT_INPUT.test(amount.trim())
    ? Number(amount.trim().replace(',', '.'))
    : null
  const label = (code: RequirableSystemField) => t('fill.label', { field: name(code) })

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
    if (codes.has('organizationId')) {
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
    let linesFit = true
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
      linesFit = !notChosen && Object.keys(bad).length === 0
      setLineErrors(bad)
      setProductNotChosen(notChosen)
      fill.products = read
    }
    setErrors(wrong)
    return linesFit && Object.keys(wrong).length === 0 ? fill : null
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
      {codes.has('organizationId') && (
        <RecordChoice
          label={label('organizationId')}
          chosen={organization}
          onChosen={(id) => {
            const found = organizations.data?.find((item) => item.id === id)
            setOrganization(found ? { id: found.id, name: found.name } : null)
            setOrganizationText('')
            forget('organizationId')
          }}
          text={organizationText}
          onText={setOrganizationText}
          options={(organizations.data ?? []).map((item) => ({ id: item.id, label: item.name }))}
          emptyText={organizations.isSuccess ? t('fill.notFound') : undefined}
          error={errors.organizationId}
        />
      )}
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
      {denied.length > 0 && (
        <p className="ui-notice">
          {t('fill.denied', { fields: denied.map((field) => name(field.code)).join(', ') })}
        </p>
      )}
    </>
  )
  return { inputs, fillable: codes.size > 0, collect }
}
