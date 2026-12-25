import {
  can,
  hasPhoneOrEmail,
  MAX_JOB_TITLE_LENGTH,
  NAMELESS,
  normalizeEmail,
  type PipelineSummary,
  phoneText,
} from '@alpi/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { contactName, KeyList, type Row } from '../../components/contact-form/contact-form.tsx'
import {
  CurrencySelect,
  currenciesQueryKey,
  useCurrencyChoice,
} from '../../components/currencies/currencies-api.tsx'
import {
  checkDraft,
  type FieldDraft,
  isEmptyFieldValue,
} from '../../components/custom-fields/field-values.ts'
import { RequiredFieldInputs } from '../../components/custom-fields/required-field-inputs.tsx'
import {
  type CollectedValues,
  collectOptional,
  collectRequired,
  optionalFields,
  type RequiredFieldProblem,
  readRequiredFieldsMissing,
  requiredAlways,
  requiredDrafts,
  requiredFor,
  splitByAccess,
} from '../../components/custom-fields/required-fields.ts'
import { useMissingFieldsText } from '../../components/custom-fields/required-fields-form.tsx'
import { DateInput, useDateProblem } from '../../components/date-input/date-input.tsx'
import { LABEL_LIMITS } from '../../components/deal-labels/deal-label-errors.ts'
import { dealLabelsQueryKey, useDealLabels } from '../../components/deal-labels/deal-labels-api.tsx'
import { LabelSelect } from '../../components/deal-labels/label-picker.tsx'
import { labelsOf } from '../../components/deal-labels/label-stripe.tsx'
import type { LineError } from '../../components/deal-products/deal-products.tsx'
import {
  NewDealProducts,
  type NewLineInput,
  type NewProductLine,
  readNewLine,
  useNewLineErrors,
} from '../../components/deal-products/new-deal-products.tsx'
import { type OwnersQuery, useAssignees } from '../../components/filter-menu/filter-owners.ts'
import { useContactsApi } from '../../components/organization-form/contacts-api-context.tsx'
import { PhoneField } from '../../components/phone-field/phone-field.tsx'
import { projectQueryKey } from '../../components/project-switcher/current-project.tsx'
import {
  ValueListSelect,
  valueListQueryKey,
} from '../../components/value-lists/value-lists-api.tsx'
import { useHeld } from '../../held-data.ts'
import { useOfflineText } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { Combobox, type ComboboxOption } from '../../ui/combobox.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { Field, Input, Select } from '../../ui/field.tsx'
import { useContactSearch } from './contact-search.ts'
import { DealAlreadyCreated, DealAlreadyCreatedError, useDealAttempt } from './create-attempt.tsx'
import {
  type ContactOption,
  DEAL_AMOUNT_INPUT,
  type DealOwner,
  type DealsApi,
  DealsApiError,
  type NewDealInput,
  type OrganizationOption,
} from './deals-api.ts'
import { LossFields, useLossForm } from './lost-dialog.tsx'
import { useLostReasonRequired } from './lost-reason-required.ts'
import { MomentInput, useMomentField } from './moment-field.tsx'
import { NewDealParticipants, type NewParticipant } from './new-deal-participants.tsx'
import { OpenDealsHint } from './open-deals-hint.tsx'
import { type DealWarnings, useOwnerWarning } from './owner-warning.ts'
import './new-deal-dialog.css'

// Форма «+ Угода» (тикет crm-deals/11). Обязательно только название: сделка бывает без контакта и
// без организации (тикет crm-deals/21). Контакт — найти существующий или ввести нового, воронка
// и этап, название (предзаполнено «Ім'я Прізвище — »), сумма и валюта, ответственный (по
// умолчанию я). Контакт ищется по имени, телефону и email; телефон нового сохраняется как введён,
// подсказки о нём — под полем (PhoneField, тикет crm-deals/19). У выбранного контакта уже есть открытые сделки в воронке — подсказка со ссылками
// (open-deals-hint.tsx), создать можно сразу (тикет crm-deals/17). Ответ на создание потерялся —
// повтор второй сделки не создаёт (create-attempt.tsx).
// Обязательные пользовательские поля (тикет crm-fields/04): поля сделки «всегда» и обязательные
// на выбранном этапе выбранной воронки, а у нового контакта — его поля «всегда»; сразу в форме,
// без них запрос не уходит. Поля групп «только чтение» — строкой, без правки и без отправки.
// Остальное (поля скрытых от роли групп) решает сервер: отказ 422 — текстом со списком.
// Организация, ожидаемая дата закрытия и метки (тикет crm-pipedrive-look/22), порядок полей —
// как в окне «+ Сделка» Pipedrive: контакт, организация, название, стоимость, воронка и этап,
// метки, дата. Организация по умолчанию — организация выбранного контакта, пока пользователь
// сам её не выбрал или не убрал; новая — из поиска, с правом «організації: створювати». Метки —
// LabelPicker в режиме «до создания сделки». Пустые поля не отправляются; отказ API по этим
// полям показывается у поля.
// Сетка полей (тикет crm-pipedrive-look/58): подпись над полем, все поля обычной высоты, шаг
// один; «Новий контакт» — справа в строке подписи «Контакт» (и «назад к поиску» — в строке
// «Ім'я»), метки — закрытым выбором с чипами (LabelSelect), список открывается под ним.
// «Стан і дати» (тикет crm-deals/28) — внизу, свёрнуто, только с правом менять сделки, которого для
// них требует и API: дата создания, сразу выигранная или проигранная сделка, её дата и причина.
// «Показати всі поля» (тикет crm-deals/31) — остальное: ещё телефоны и email нового контакта, товары
// (с тем же правом менять сделки), необязательные свои поля. Свёрнутое не пропадает и уходит вместе
// со сделкой; ошибка в нём раскрывает блок. После отказа фокус — на первом поле с ошибкой.
// Там же (тикет crm-deals/34) — язык, должность и день рождения нового контакта, как в его форме, и
// участники сделки (new-deal-participants.tsx) с тем же правом менять сделки, что в карточке.

const NEW_ORGANIZATION = 'new-organization'

/** Строка подписи поля с действием справа; `label` — сама подпись (label или span). */
function LabelRow({ label, action }: { label: ReactNode; action: ReactNode }) {
  return (
    <div className="new-deal__label-row">
      {label}
      {action}
    </div>
  )
}

/** Поля окна, у которых показывается отказ API; без поля — общим сообщением внизу формы. */
type ErrorField = 'organization' | 'labels' | 'expectedCloseDate' | ContactField

/** Поля нового контакта под «Показати всі поля»: ошибка в них раскрывает блок. */
const CONTACT_FIELDS = ['jobTitle', 'birthday', 'language'] as const
type ContactField = (typeof CONTACT_FIELDS)[number]
const contactField = (name: string | undefined) => CONTACT_FIELDS.find((field) => field === name)

type NewDealStatus = 'open' | 'won' | 'lost'

interface FormError {
  text: string
  field?: ErrorField
  /** Сделку создала прошлая попытка (create-attempt.tsx). */
  created?: { id: string; title: string }
}

const problemsOf = (collected: CollectedValues) => (collected.ok ? {} : collected.problems)

/** Поле окна по пути ошибки API (`organizationId`, `expectedCloseDate`, `labelIds.N`). */
function fieldOfPath(path: string): ErrorField | undefined {
  if (path === 'organizationId') return 'organization'
  if (path === 'expectedCloseDate') return 'expectedCloseDate'
  if (path === 'labelIds' || path.startsWith('labelIds.')) return 'labels'
  return undefined
}

const filled = (rows: readonly Row[]) => rows.filter((row) => row.value.trim() !== '')

/** «Нова угода», которая сама берёт ответственных: для окна вне экрана (create-window.tsx). */
export function NewDealWindow({
  ownersQuery,
  ...props
}: Omit<Parameters<typeof NewDealDialog>[0], 'owners'> & {
  /** Запрос, которым людей держит экран: второго за ними нет. */
  ownersQuery: OwnersQuery
}) {
  return <NewDealDialog {...props} owners={useAssignees(ownersQuery)} />
}

export function NewDealDialog({
  api,
  projectId,
  pipelines,
  pipelineId: initialPipelineId,
  owners: loadedOwners,
  userId,
  contact,
  onClose,
  onCreated,
}: {
  api: DealsApi
  projectId: string
  /** Действующие воронки проекта — какими были при открытии окна. */
  pipelines: PipelineSummary[]
  pipelineId: string
  /** Возможные ответственные; нет или пусто — только я. */
  owners: DealOwner[] | undefined
  userId: string
  /** Контакт выбран заранее (кнопка «+ Угода» в карточке контакта, тикет crm-deals/14). */
  contact?: ContactOption
  onClose: () => void
  /** Сделка создана: id и название — для сообщения со ссылкой (список сделок, тикет crm-pipedrive-look/12). */
  onCreated: (deal: { id: string; title: string }) => void
}) {
  const { t } = useTranslation('deals')
  // Поля и отказы — теми же словами, что в форме контакта и в карточке сделки.
  const { t: tContact } = useTranslation('contact-card')
  const { t: tCard } = useTranslation('deal-card')
  const offlineText = useOfflineText()
  const queryClient = useQueryClient()
  const formId = useId()
  const firstNameId = useId()
  const labelsLabelId = useId()
  const labelsErrorId = useId()
  const [search, setSearch] = useState(contact ? contactName(contact) : '')
  const [chosen, setChosen] = useState<ContactOption | null>(contact ?? null)
  const [isNewContact, setIsNewContact] = useState(false)
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  // Первый телефон — среди главных полей, остальные и email — под «Показати всі поля».
  const nextKey = useRef(1)
  const newRow = (): Row => ({ key: nextKey.current++, value: '' })
  const [phones, setPhones] = useState<Row[]>([{ key: 0, value: '' }])
  const [emails, setEmails] = useState<Row[]>([{ key: 0, value: '' }])
  const [phoneErrors, setPhoneErrors] = useState<Record<number, string>>({})
  const [emailErrors, setEmailErrors] = useState<Record<number, string>>({})
  const [jobTitle, setJobTitle] = useState('')
  const [birthday, setBirthday] = useState('')
  const [language, setLanguage] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [lines, setLines] = useState<NewProductLine[]>([])
  const [lineErrors, setLineErrors] = useState<Record<number, LineError>>({})
  const [productSearch, setProductSearch] = useState('')
  const [productNotChosen, setProductNotChosen] = useState(false)
  const lineErrorOf = useNewLineErrors()
  const [people, setPeople] = useState<NewParticipant[]>([])
  // По id контакта.
  const [peopleErrors, setPeopleErrors] = useState<Record<string, string>>({})
  const [personSearch, setPersonSearch] = useState('')
  const [personNotChosen, setPersonNotChosen] = useState(false)
  const contactsApi = useContactsApi()
  const [pipelineId, setPipelineId] = useState(initialPipelineId)
  const pipeline = pipelines.find((p) => p.id === pipelineId) ?? pipelines[0]
  const [stageId, setStageId] = useState(pipeline?.stages[0]?.id ?? '')
  const [title, setTitle] = useState<string | null>(null)
  const [amount, setAmount] = useState('')
  const [currency, setCurrency] = useCurrencyChoice(projectId)
  const [ownerId, setOwnerId] = useState(userId)
  const warnOwner = useOwnerWarning()
  // null — организацию пользователь убрал; undefined — не трогал, действует организация контакта.
  const [pickedOrganization, setPickedOrganization] = useState<OrganizationOption | null>()
  const [organizationSearch, setOrganizationSearch] = useState('')
  const [expectedCloseDate, setExpectedCloseDate] = useState('')
  const [labelIds, setLabelIds] = useState<string[]>([])
  const [chosenStatus, setStatus] = useState<NewDealStatus>('open')
  const createdAt = useMomentField('viewer')
  const wonAt = useMomentField('project')
  const dealLabels = useDealLabels(projectId)
  const [error, setError] = useState<FormError | null>(null)
  const [sending, setSending] = useState(false)
  // Длинное окно: место ошибки может быть не видно. Счётчик — чтобы и повторный отказ туда вернул.
  const formRef = useRef<HTMLFormElement>(null)
  const [refusals, setRefusals] = useState(0)
  useEffect(() => {
    if (refusals === 0) return
    const wrong = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')
    if (wrong) wrong.focus()
    else formRef.current?.querySelector('[role="alert"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [refusals])
  const attempt = useDealAttempt<NewDealInput, { id: string } & DealWarnings>()
  const missingText = useMissingFieldsText()
  const dateProblem = useDateProblem()
  // Тот же ключ, что у описаний полей канбана (kanban-page.tsx, boardKey): один запрос.
  const fields = useQuery({
    queryKey: projectQueryKey(projectId, 'deals', 'board', 'fields'),
    queryFn: () => api.fields(projectId),
    retry: false,
  })
  // Поля «всегда» нового контакта: описания грузятся сразу с формой, чтобы к нажатию «Новий
  // контакт» они уже были.
  const contactFields = useQuery({
    queryKey: projectQueryKey(projectId, 'deals', 'contact-fields'),
    queryFn: () => api.contactFields(projectId),
    retry: false,
  })
  // Права роли: поля групп «только чтение» не заполняются (тот же ключ, что у карточек).
  const access = useQuery({
    queryKey: projectQueryKey(projectId, 'access'),
    queryFn: () => api.access(projectId),
    retry: false,
  })
  // Отказ в доступе убирает данные из кэша, а форма с введённым остаётся (held-data.ts).
  const permissions = useHeld(access.data)?.permissions ?? null
  const dealFieldList = useHeld(fields.data) ?? []
  const contactFieldList = useHeld(contactFields.data)
  const owners = useHeld(loadedOwners) ?? []
  const canCreateOrganization = permissions !== null && can(permissions, 'organizations', 'create')
  const canEditDeals = permissions !== null && can(permissions, 'deals', 'edit')
  const status = canEditDeals ? chosenStatus : 'open'
  // Тот же ключ и тот же список, что у карточки сделки.
  const catalogueKey = projectQueryKey(projectId, 'products')
  const catalogue = useQuery({
    queryKey: catalogueKey,
    queryFn: () => api.products(projectId),
    enabled: expanded && canEditDeals,
    retry: false,
  })
  const products = useHeld(catalogue.data)
  const lostReasons = useQuery({
    queryKey: projectQueryKey(projectId, 'lost-reasons'),
    queryFn: () => api.lostReasons(projectId),
    enabled: status === 'lost',
    retry: false,
  })
  const reasonRequired =
    useLostReasonRequired(projectId, api.lostReasonRequired, status === 'lost').data === true
  const loss = useLossForm(reasonRequired)
  const requiredHere = pipeline
    ? requiredFor(dealFieldList, pipeline, status === 'won' ? { won: true } : { stageId })
    : []
  const { editable: required, readOnly } = splitByAccess(requiredHere, permissions)
  const optional = pipeline
    ? optionalFields(dealFieldList, requiredHere, permissions, pipeline.id)
    : []
  const [edited, setEdited] = useState<Record<string, FieldDraft>>({})
  const drafts = { ...requiredDrafts([...required, ...optional]), ...edited }
  const [problems, setProblems] = useState<Record<string, RequiredFieldProblem>>({})
  const contactAlways = isNewContact ? requiredAlways(contactFieldList ?? []) : []
  const { editable: contactRequired, readOnly: contactReadOnly } = splitByAccess(
    contactAlways,
    permissions,
  )
  const contactOptional = isNewContact
    ? optionalFields(contactFieldList ?? [], contactAlways, permissions)
    : []
  // Отдельно от полей сделки: коды полей уникальны только внутри сущности.
  const [contactEdited, setContactEdited] = useState<Record<string, FieldDraft>>({})
  const contactDrafts = {
    ...requiredDrafts([...contactRequired, ...contactOptional]),
    ...contactEdited,
  }
  // «Новий контакт» открыли и ничего не ввели (или введённое стёрли) — сделка без контакта.
  // Недописанное значение — введённое: проверка на него укажет.
  const createsContact =
    isNewContact &&
    ([firstName, lastName, jobTitle, birthday, language].some((value) => value.trim() !== '') ||
      filled([...phones, ...emails]).length > 0 ||
      [...contactRequired, ...contactOptional].some((field) => {
        const draft = contactEdited[field.code]
        if (draft === undefined) return false
        const checked = checkDraft(field, draft, { previous: null })
        return !checked.ok || !isEmptyFieldValue(checked.value)
      }))
  const [contactProblems, setContactProblems] = useState<Record<string, RequiredFieldProblem>>({})

  /** Существующий основной контакт сделки. */
  const primaryId = !isNewContact && chosen ? chosen.id : null
  const contacts = useContactSearch({
    api,
    projectId,
    search,
    enabled: !isNewContact && chosen === null,
  })

  // Организация выбранного контакта: название — отдельным запросом.
  const contactOrganizationId = (!isNewContact && chosen?.organizationId) || null
  const contactOrganization = useQuery({
    queryKey: projectQueryKey(projectId, 'organization', contactOrganizationId),
    queryFn: () => api.organization(projectId, contactOrganizationId ?? ''),
    enabled: contactOrganizationId !== null && pickedOrganization === undefined,
    retry: false,
  })
  const organization: OrganizationOption | null =
    pickedOrganization !== undefined
      ? pickedOrganization
      : contactOrganizationId === null
        ? null
        : { id: contactOrganizationId, name: contactOrganization.data?.name ?? '…' }
  const organizationText = organizationSearch.trim()
  const organizationSuggestions = useQuery({
    queryKey: projectQueryKey(projectId, 'organizations', 'search', organizationText),
    queryFn: () => api.searchOrganizations(projectId, organizationText),
    enabled: organization === null && organizationText.length >= 1,
    retry: false,
  })
  const organizationOptions: ComboboxOption[] = [
    ...(organizationSuggestions.data ?? []).map((org) => ({ id: org.id, label: org.name })),
    ...(canCreateOrganization && organizationText !== ''
      ? [
          {
            id: NEW_ORGANIZATION,
            label: t('newDeal.createOrganization', { name: organizationText }),
          },
        ]
      : []),
  ]

  async function chooseOrganization(option: ComboboxOption) {
    setError(null)
    if (option.id !== NEW_ORGANIZATION) {
      setPickedOrganization({ id: option.id, name: option.label })
      setOrganizationSearch('')
      return
    }
    try {
      const created = await api.createOrganization(projectId, organizationText)
      setPickedOrganization({ id: created.id, name: created.name })
      setOrganizationSearch('')
    } catch (failure) {
      setError({ ...errorFor(failure), field: 'organization' })
    }
  }

  const name = isNewContact
    ? contactName({ firstName: firstName.trim(), lastName: lastName.trim() || null })
    : chosen
      ? contactName(chosen)
      : ''
  // Пока пользователь сам не правил название, оно следует за контактом; телефон и email из имени
  // в него не попадают (тикет crm-integrations-api/21).
  const suggestedName = hasPhoneOrEmail(name) ? NAMELESS : name
  const suggestion = suggestedName ? `${suggestedName} — ` : ''
  const titleValue = title ?? suggestion
  // Подсказку не дописали — сохраняется имя без её тире (тикет crm-pipedrive-look/79). Сравнение
  // с самой подсказкой: тире внутри имени и в своём названии остаются. Пробелы по краям не в счёт.
  const typedTitle = titleValue.trim()
  const savedTitle = typedTitle === suggestion.trim() ? suggestedName.trim() : typedTitle
  const ownerOptions = owners.some((o) => o.id === userId)
    ? owners
    : [{ id: userId, name: '' }, ...owners]
  // Варианты полей типа «користувач»: возможные ответственные.
  const members = ownerOptions.map((o) => ({
    userId: o.id,
    name: o.name || t('newDeal.meOnly'),
    disabled: false,
  }))

  function errorFor(failure: unknown): FormError {
    if (failure instanceof DealAlreadyCreatedError) return { text: '', created: failure.deal }
    if (!(failure instanceof DealsApiError)) {
      return { text: offlineText(failure) ?? t('errors.unknown') }
    }
    const missing = readRequiredFieldsMissing(failure.code, failure.details)
    if (missing) {
      const fields = missingText(missing)
      return {
        text:
          failure.code === 'STAGE_REQUIREMENTS_MISSING'
            ? t('errors.STAGE_REQUIREMENTS_MISSING', { fields })
            : t('errors.REQUIRED_FIELDS_MISSING', { fields }),
      }
    }
    switch (failure.code) {
      case 'ORGANIZATION_NOT_FOUND':
        return { text: t('errors.ORGANIZATION_NOT_FOUND'), field: 'organization' }
      case 'DEAL_LABEL_LIMIT_REACHED':
      case 'LABEL_NOT_FOUND':
        return { text: t(`errors.${failure.code}`, LABEL_LIMITS), field: 'labels' }
      case 'CONTACT_LANGUAGE_ARCHIVED':
        return { text: tContact('errors.CONTACT_LANGUAGE_ARCHIVED'), field: 'language' }
      case 'INVALID_DEAL':
      case 'INVALID_CONTACT': {
        const path = typeof failure.details.path === 'string' ? failure.details.path : ''
        const field = failure.code === 'INVALID_DEAL' ? fieldOfPath(path) : contactField(path)
        // `labelIds.N` — ошибка одной метки: в тексте поле «мітки» целиком.
        const key = field === 'labels' ? 'labelIds' : path
        return {
          text: t('newDeal.invalidField', { field: t(`fields.${key}`, key) }),
          ...(field ? { field } : {}),
        }
      }
      default:
        return { text: t(`errors.${failure.code}`, { defaultValue: t('errors.unknown') }) }
    }
  }

  /** Отказ окна: сообщение и место ошибки на виду. */
  function refuse(next: FormError | null) {
    setError(next)
    if (contactField(next?.field)) setExpanded(true)
    setRefusals((count) => count + 1)
  }

  const participantError = (code: string) =>
    tCard(`errors.${code}`, { defaultValue: tCard('errors.unknown') })

  /** Отказ API, место которого — строка списка: телефон, email, товар или участник. Не он — false. */
  function refuseRow(failure: unknown): boolean {
    if (!(failure instanceof DealsApiError)) return false
    const { code, details } = failure
    const [list, sentIndex, field] = String(details.path ?? '').split('.')
    if (code === 'INVALID_PHONE' || code === 'INVALID_EMAIL') {
      const [rows, setErrors, text] =
        code === 'INVALID_PHONE'
          ? ([phones, setPhoneErrors, t('newDeal.invalidPhone')] as const)
          : ([emails, setEmailErrors, t('newDeal.invalidEmail')] as const)
      const sent = filled(rows)[Number(sentIndex)]
      const index = sent ? rows.indexOf(sent) : 0
      setErrors({ [index]: text })
      if (code === 'INVALID_EMAIL' || index > 0) setExpanded(true)
    } else if (list === 'participants') {
      const person = people[Number(sentIndex)]
      if (!person) return false
      setPeopleErrors({ [person.contactId]: participantError(code) })
      setExpanded(true)
    } else {
      const line = list === 'products' ? lines[Number(sentIndex)] : undefined
      if (!line) return false
      setLineErrors({ [line.key]: lineErrorOf.ofRefusal(code, field) })
      setExpanded(true)
      // Товар убрали в архив, пока окно было открыто: список перечитывается.
      void queryClient.invalidateQueries({ queryKey: catalogueKey })
    }
    refuse(null)
    return true
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    if (createsContact && firstName.trim() === '') {
      refuse({ text: t('newDeal.firstNameRequired') })
      return
    }
    // Имя набрали, а контакт из списка не выбрали: молча создать сделку без него нельзя.
    if (!isNewContact && chosen === null && search.trim() !== '') {
      refuse({ text: t('newDeal.contactNotChosen') })
      return
    }
    const badPhones: Record<number, string> = {}
    const badEmails: Record<number, string> = {}
    if (isNewContact) {
      phones.forEach(({ value }, index) => {
        if (value.trim() !== '' && phoneText(value) === null) {
          badPhones[index] = t('newDeal.invalidPhone')
        }
      })
      emails.forEach(({ value }, index) => {
        if (value.trim() !== '' && normalizeEmail(value) === null) {
          badEmails[index] = t('newDeal.invalidEmail')
        }
      })
    }
    setPhoneErrors(badPhones)
    setEmailErrors(badEmails)
    const badEmail = Object.keys(badEmails).length > 0
    if (badEmail || Object.keys(badPhones).length > 0) {
      if (badEmail || Object.keys(badPhones).some((index) => index !== '0')) setExpanded(true)
      refuse(null)
      return
    }
    const badBirthday = createsContact ? dateProblem('date', birthday) : null
    if (badBirthday !== null) {
      refuse({ text: badBirthday, field: 'birthday' })
      return
    }
    if (savedTitle === '') {
      refuse({ text: t('newDeal.titleRequired') })
      return
    }
    // Пустая сумма не уходит: 0 — это «указали ноль» (тикет crm-fields/11).
    const sum = amount.trim()
    if (sum !== '' && !DEAL_AMOUNT_INPUT.test(sum)) {
      refuse({ text: t('newDeal.amountInvalid') })
      return
    }
    const badDate = dateProblem('date', expectedCloseDate)
    if (badDate !== null) {
      refuse({ text: badDate, field: 'expectedCloseDate' })
      return
    }
    // Ошибку даты показывает её поле и берёт фокус: дата создания — последней, она первая в форме.
    const lossInput = status === 'lost' ? loss.read() : {}
    const won = status === 'won' ? wonAt.read() : ''
    const since = canEditDeals ? createdAt.read() : ''
    if (lossInput === null || won === null || since === null) return
    if (status === 'lost' && loss.blocked) {
      refuse({ text: t('newDeal.reasonRequired') })
      return
    }
    if (!pipeline) return
    // Описания полей нового контакта ещё грузятся — его поля «всегда» неизвестны: ждём.
    if (createsContact && !contactFieldList && contactFields.isPending) return
    const collected = collectRequired(required, drafts)
    const extra = collectOptional(optional, drafts)
    setProblems({ ...problemsOf(collected), ...problemsOf(extra) })
    const contactCollected = collectRequired(createsContact ? contactRequired : [], contactDrafts)
    const contactExtra = collectOptional(createsContact ? contactOptional : [], contactDrafts)
    setContactProblems({ ...problemsOf(contactCollected), ...problemsOf(contactExtra) })
    // Право менять сделки могли забрать, пока окно было открыто: блока товаров тогда нет.
    const newLines: NewLineInput[] = []
    const badLines: Record<number, LineError> = {}
    for (const line of canEditDeals ? lines : []) {
      const read = readNewLine(line, currency)
      if ('input' in read) newLines.push(read.input)
      else badLines[line.key] = lineErrorOf.ofProblem(read.problem, currency)
    }
    setLineErrors(badLines)
    // Название товара набрали, а из списка его не выбрали — как у контакта: молча не теряем.
    const notChosen = canEditDeals && productSearch.trim() !== ''
    setProductNotChosen(notChosen)
    const badLine = notChosen || Object.keys(badLines).length > 0
    // То же с участниками. Основной контакт могли выбрать после них: дважды в сделке его нет.
    const newPeople = canEditDeals ? people : []
    const twice = newPeople.some((person) => person.contactId === primaryId)
    setPeopleErrors(
      twice && primaryId !== null ? { [primaryId]: participantError('CONTACT_IS_PRIMARY') } : {},
    )
    const personLeft = canEditDeals && personSearch.trim() !== ''
    setPersonNotChosen(personLeft)
    const badMore = !extra.ok || !contactExtra.ok || badLine || twice || personLeft
    if (badMore) setExpanded(true)
    if (!collected.ok || !contactCollected.ok) {
      refuse({ text: t('newDeal.requiredFields') })
      return
    }
    if (badMore) {
      refuse({ text: t('newDeal.checkFields') })
      return
    }
    const custom = { ...collected.custom, ...extra.custom }
    const contactCustom = { ...contactCollected.custom, ...contactExtra.custom }
    const contactEmails = filled(emails).map((row) => row.value.trim())
    // Только метки, что есть в справочнике: удалённая (после отказа LABEL_NOT_FOUND справочник
    // перечитан) больше не уходит.
    const chosenLabelIds = dealLabels.data
      ? labelsOf(labelIds, dealLabels.data).map((label) => label.id)
      : labelIds
    const input: NewDealInput = {
      title: savedTitle,
      pipelineId: pipeline.id,
      stageId,
      ...(sum === '' ? {} : { amount: Number(sum.replace(',', '.')) }),
      // Список валют не загрузился — валюту проекта по умолчанию поставит сервер.
      ...(currency === '' ? {} : { currency }),
      ownerId,
      ...(createsContact
        ? {
            contact: {
              firstName: firstName.trim(),
              lastName: lastName.trim() || null,
              phones: filled(phones).map((row) => row.value.trim()),
              ...(contactEmails.length > 0 ? { emails: contactEmails } : {}),
              ...(jobTitle.trim() === '' ? {} : { jobTitle: jobTitle.trim() }),
              ...(birthday === '' ? {} : { birthday }),
              ...(language === '' ? {} : { language }),
              // Организация сделки — и новому контакту: иначе этап, которому нужна организация
              // контакта, не принял бы сделку (тикет crm-deals/35). Имеющийся контакт не меняется.
              ...(organization ? { organizationId: organization.id } : {}),
              ...(Object.keys(contactCustom).length > 0 ? { custom: contactCustom } : {}),
            },
          }
        : primaryId !== null
          ? { contactId: primaryId }
          : {}),
      ...(Object.keys(custom).length > 0 ? { custom } : {}),
      ...(newLines.length > 0 ? { products: newLines } : {}),
      ...(newPeople.length > 0
        ? {
            participants: newPeople.map(({ contactId, role }) => ({
              contactId,
              ...(role.trim() === '' ? {} : { role: role.trim() }),
            })),
          }
        : {}),
      ...(organization ? { organizationId: organization.id } : {}),
      ...(expectedCloseDate !== '' ? { expectedCloseDate } : {}),
      ...(chosenLabelIds.length > 0 ? { labelIds: chosenLabelIds } : {}),
      ...(status === 'open' ? {} : { status }),
      ...lossInput,
      // Пустая дата — «сейчас»: её ставит API.
      ...(won === '' ? {} : { wonAt: won }),
      ...(since === '' ? {} : { createdAt: since }),
    }
    setSending(true)
    try {
      const created = await attempt.create(input, (sent, key) => api.create(projectId, sent, key))
      warnOwner(created, ownerOptions.find((owner) => owner.id === ownerId)?.name ?? '')
      onCreated({ id: created.id, title: input.title })
    } catch (failure) {
      if (refuseRow(failure)) return
      const next = errorFor(failure)
      refuse(next)
      // Экран под окном ещё не знает о сделке прошлой попытки.
      if (next.created) {
        void queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'deals') })
      }
      // Метку удалили, пока окно было открыто: справочник перечитывается, выбор — без неё.
      if (failure instanceof DealsApiError && failure.code === 'LABEL_NOT_FOUND') {
        void queryClient.invalidateQueries({ queryKey: dealLabelsQueryKey(projectId) })
      }
      // То же с языком: его убрали в архив или удалили.
      if (next.field === 'language') {
        setLanguage('')
        void queryClient.invalidateQueries({
          queryKey: valueListQueryKey(projectId, 'contactLanguages'),
        })
      }
      // Валюту убрали в архив: выбор возвращается к валюте по умолчанию.
      if (failure instanceof DealsApiError && failure.code === 'CURRENCY_ARCHIVED') {
        setCurrency('')
        void queryClient.invalidateQueries({ queryKey: currenciesQueryKey(projectId) })
      }
    } finally {
      setSending(false)
    }
  }

  const fieldError = (field: ErrorField) => (error?.field === field ? error.text : undefined)
  /** Поле правят — его ошибка уходит. */
  const clearError = (field: ErrorField) => {
    if (error?.field === field) setError(null)
  }

  const hasMore = isNewContact || canEditDeals || optional.length > 0

  let contactBlock: ReactNode
  if (isNewContact) {
    contactBlock = (
      <>
        <div className="ui-field">
          <LabelRow
            label={
              <label htmlFor={firstNameId} className="ui-field__label">
                {t('newDeal.firstName')}
              </label>
            }
            action={
              <Button variant="quiet" size="sm" onClick={() => setIsNewContact(false)}>
                {t('newDeal.existingContact')}
              </Button>
            }
          />
          <Input
            id={firstNameId}
            value={firstName}
            onChange={(e) => setFirstName(e.target.value)}
            maxLength={100}
          />
        </div>
        <Field label={t('newDeal.lastName')}>
          <Input value={lastName} onChange={(e) => setLastName(e.target.value)} maxLength={100} />
        </Field>
        <PhoneField
          api={contactsApi}
          projectId={projectId}
          label={t('newDeal.phone')}
          error={phoneErrors[0]}
          value={phones[0]?.value ?? ''}
          onChange={(value) => {
            setPhones(phones.map((row, index) => (index === 0 ? { ...row, value } : row)))
            setPhoneErrors({})
          }}
        />
        {contactRequired.length + contactReadOnly.length > 0 && (
          <fieldset className="kanban-form__required">
            <legend>{t('fill.contact')}</legend>
            <RequiredFieldInputs
              projectId={projectId}
              fields={contactRequired}
              readOnly={contactReadOnly}
              drafts={contactDrafts}
              onDraft={(fieldCode, draft) =>
                setContactEdited((current) => ({ ...current, [fieldCode]: draft }))
              }
              problems={contactProblems}
              members={members}
            />
          </fieldset>
        )}
      </>
    )
  } else {
    // Видимая подпись — в строке с «Новий контакт»; доступное имя поля — подпись самого поиска
    // (скрытая), поэтому видимая скрыта от читалки и не звучит дважды.
    contactBlock = (
      <div className="ui-field">
        <LabelRow
          label={
            <span className="ui-field__label" aria-hidden="true">
              {t('newDeal.contactSearch')}
            </span>
          }
          action={
            <Button variant="quiet" size="sm" onClick={() => setIsNewContact(true)}>
              {t('newDeal.newContact')}
            </Button>
          }
        />
        <Combobox
          records
          label={t('newDeal.contactSearch')}
          hideLabel
          value={search}
          onValueChange={(value) => {
            setSearch(value)
            setChosen(null)
          }}
          options={contacts.found.map(contacts.option)}
          onSelect={(option) => {
            setChosen(contacts.found.find((contact) => contact.id === option.id) ?? null)
            setSearch(option.label)
          }}
          placeholder={t('newDeal.contactPlaceholder')}
          {...(contacts.answered ? { emptyText: t('newDeal.noContacts') } : {})}
        />
      </div>
    )
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('newDeal.title')}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('newDeal.cancel')}
          </Button>
          <Button variant="primary" type="submit" form={formId} disabled={sending}>
            {t('newDeal.submit')}
          </Button>
        </>
      }
    >
      <form
        ref={formRef}
        id={formId}
        className="kanban-form new-deal"
        aria-label={t('newDeal.title')}
        noValidate
        onSubmit={(e) => void submit(e)}
      >
        {contactBlock}
        {primaryId !== null && pipeline && (
          <OpenDealsHint
            api={api}
            projectId={projectId}
            contactId={primaryId}
            pipelineId={pipeline.id}
          />
        )}
        {/* Группа с подписью и ошибкой; legend — без своих отступов (new-deal-dialog.css), иначе
            подпись сдвинута на 2 px от подписей остальных полей. */}
        <fieldset className="ui-field new-deal__group">
          <legend className="ui-field__label">{t('newDeal.organization')}</legend>
          {organization ? (
            <div className="new-deal__chosen">
              <span>{organization.name}</span>
              <Button
                variant="quiet"
                size="sm"
                onClick={() => {
                  setPickedOrganization(null)
                  clearError('organization')
                }}
              >
                {t('newDeal.clearOrganization')}
              </Button>
            </div>
          ) : (
            <Combobox
              label={t('newDeal.organization')}
              hideLabel
              value={organizationSearch}
              onValueChange={setOrganizationSearch}
              options={organizationOptions}
              onSelect={(option) => void chooseOrganization(option)}
              placeholder={t('newDeal.organizationPlaceholder')}
              {...(organizationSuggestions.isSuccess
                ? { emptyText: t('newDeal.noOrganizations') }
                : {})}
            />
          )}
          {organization && createsContact && (
            <span className="ui-field__hint">{t('newDeal.organizationForContact')}</span>
          )}
          {fieldError('organization') && (
            <span className="ui-field__error" role="alert">
              {fieldError('organization')}
            </span>
          )}
        </fieldset>
        <Field label={t('newDeal.dealTitle')}>
          <Input value={titleValue} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
        </Field>
        <div className="kanban-form__pair">
          <Field label={t('newDeal.amount')}>
            <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
          <Field label={t('newDeal.currency')}>
            <CurrencySelect
              projectId={projectId}
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
            />
          </Field>
        </div>
        <Field label={t('newDeal.pipeline')}>
          <Select
            value={pipeline?.id ?? ''}
            onChange={(e) => {
              setPipelineId(e.target.value)
              const next = pipelines.find((p) => p.id === e.target.value)
              setStageId(next?.stages[0]?.id ?? '')
            }}
          >
            {pipelines.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t('newDeal.stage')}>
          <Select value={stageId} onChange={(e) => setStageId(e.target.value)}>
            {pipeline?.stages.map((stage) => (
              <option key={stage.id} value={stage.id}>
                {stage.name}
              </option>
            ))}
          </Select>
        </Field>
        {required.length + readOnly.length > 0 && (
          <fieldset className="kanban-form__required">
            <legend>{t('fill.create')}</legend>
            <RequiredFieldInputs
              projectId={projectId}
              fields={required}
              readOnly={readOnly}
              drafts={drafts}
              onDraft={(fieldCode, draft) =>
                setEdited((current) => ({ ...current, [fieldCode]: draft }))
              }
              problems={problems}
              members={members}
            />
          </fieldset>
        )}
        {/* Подпись «Мітки» начинает доступное имя закрытого выбора (дальше — выбранные метки). */}
        <div className="ui-field">
          <span id={labelsLabelId} className="ui-field__label">
            {t('newDeal.labels')}
          </span>
          {permissions && (
            <LabelSelect
              projectId={projectId}
              permissions={permissions}
              labelledBy={labelsLabelId}
              {...(fieldError('labels') ? { describedBy: labelsErrorId, invalid: true } : {})}
              value={labelIds}
              onChange={setLabelIds}
            />
          )}
          {fieldError('labels') && (
            <span id={labelsErrorId} className="ui-field__error" role="alert">
              {fieldError('labels')}
            </span>
          )}
        </div>
        <Field label={t('newDeal.expectedCloseDate')} error={fieldError('expectedCloseDate')}>
          <DateInput
            type="date"
            value={expectedCloseDate}
            onValue={(value) => {
              setExpectedCloseDate(value)
              clearError('expectedCloseDate')
            }}
          />
        </Field>
        <Field label={t('newDeal.owner')}>
          <Select value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
            {ownerOptions.map((owner) => (
              <option key={owner.id} value={owner.id}>
                {owner.id === userId
                  ? owner.name
                    ? t('newDeal.me', { name: owner.name })
                    : t('newDeal.meOnly')
                  : owner.name}
              </option>
            ))}
          </Select>
        </Field>
        {hasMore && (
          <Button
            variant="quiet"
            className="new-deal__more"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {t(expanded ? 'newDeal.fewerFields' : 'newDeal.allFields')}
          </Button>
        )}
        {expanded && isNewContact && (
          <fieldset className="kanban-form__required">
            <legend>{t('newDeal.contactGroup')}</legend>
            <KeyList
              rows={phones}
              from={1}
              errors={phoneErrors}
              type="tel"
              phone={{ api: contactsApi, projectId }}
              label={t('newDeal.phone')}
              primaryLabel={t('newDeal.phone')}
              addLabel={t('newDeal.addPhone')}
              onChange={(next) => {
                setPhones(next)
                setPhoneErrors({})
              }}
              newRow={newRow}
            />
            <KeyList
              rows={emails}
              errors={emailErrors}
              type="email"
              label={t('newDeal.email')}
              primaryLabel={t('newDeal.email')}
              addLabel={t('newDeal.addEmail')}
              onChange={(next) => {
                setEmails(next)
                setEmailErrors({})
              }}
              newRow={newRow}
            />
            <Field label={tContact('form.language')} error={fieldError('language')}>
              <ValueListSelect
                projectId={projectId}
                list="contactLanguages"
                current={null}
                emptyLabel={tContact('form.noLanguage')}
                value={language}
                onChange={(e) => {
                  setLanguage(e.target.value)
                  clearError('language')
                }}
              />
            </Field>
            <div className="record-form__pair">
              <Field label={tContact('form.jobTitle')} error={fieldError('jobTitle')}>
                <Input
                  value={jobTitle}
                  onChange={(e) => {
                    setJobTitle(e.target.value)
                    clearError('jobTitle')
                  }}
                  maxLength={MAX_JOB_TITLE_LENGTH}
                />
              </Field>
              <Field label={tContact('form.birthday')} error={fieldError('birthday')}>
                <DateInput
                  type="date"
                  value={birthday}
                  onValue={(value) => {
                    setBirthday(value)
                    clearError('birthday')
                  }}
                />
              </Field>
            </div>
            <RequiredFieldInputs
              projectId={projectId}
              optional
              fields={contactOptional}
              drafts={contactDrafts}
              onDraft={(fieldCode, draft) =>
                setContactEdited((current) => ({ ...current, [fieldCode]: draft }))
              }
              problems={contactProblems}
              members={members}
            />
          </fieldset>
        )}
        {expanded && canEditDeals && (
          <fieldset className="kanban-form__required">
            <legend>{t('newDeal.products')}</legend>
            {catalogue.isError && !products && (
              <p className="ui-field__error" role="alert">
                {offlineText(catalogue.error) ?? t('newDeal.productsFailed')}
              </p>
            )}
            <NewDealProducts
              lines={lines}
              onLines={(next) => {
                setLines(next)
                setLineErrors({})
              }}
              errors={lineErrors}
              search={productSearch}
              onSearch={(next) => {
                setProductSearch(next)
                setProductNotChosen(false)
              }}
              searchError={productNotChosen}
              catalogue={products}
              currency={currency}
              amount={
                amount.trim() === ''
                  ? 0
                  : DEAL_AMOUNT_INPUT.test(amount.trim())
                    ? Number(amount.trim().replace(',', '.'))
                    : null
              }
              onApplyTotal={(total) => setAmount(String(total))}
            />
          </fieldset>
        )}
        {expanded && canEditDeals && (
          <fieldset className="kanban-form__required">
            <legend>{tCard('participants.title')}</legend>
            <NewDealParticipants
              api={api}
              projectId={projectId}
              people={people}
              onPeople={(next) => {
                setPeople(next)
                setPeopleErrors({})
              }}
              errors={peopleErrors}
              primaryContactId={primaryId}
              search={personSearch}
              onSearch={(next) => {
                setPersonSearch(next)
                setPersonNotChosen(false)
              }}
              searchError={personNotChosen}
            />
          </fieldset>
        )}
        {expanded && optional.length > 0 && (
          <fieldset className="kanban-form__required">
            <legend>{t('newDeal.ownFields')}</legend>
            <RequiredFieldInputs
              projectId={projectId}
              optional
              fields={optional}
              drafts={drafts}
              onDraft={(fieldCode, draft) =>
                setEdited((current) => ({ ...current, [fieldCode]: draft }))
              }
              problems={problems}
              members={members}
            />
          </fieldset>
        )}
        {canEditDeals && (
          <details className="new-deal__dates">
            <summary>{t('newDeal.dates')}</summary>
            <div className="kanban-form">
              <MomentInput label={t('newDeal.createdAt')} field={createdAt} />
              <Field label={t('newDeal.status')}>
                <Select value={status} onChange={(e) => setStatus(e.target.value as NewDealStatus)}>
                  <option value="open">{t('newDeal.statusOpen')}</option>
                  <option value="won">{t('newDeal.statusWon')}</option>
                  <option value="lost">{t('newDeal.statusLost')}</option>
                </Select>
              </Field>
              {status === 'won' && <MomentInput label={t('newDeal.wonAt')} field={wonAt} />}
              {status === 'lost' && <LossFields form={loss} groups={lostReasons.data ?? []} />}
            </div>
          </details>
        )}
        {error?.created && <DealAlreadyCreated deal={error.created} />}
        {error && !error.field && !error.created && (
          <p className="ui-notice" role="alert">
            {error.text}
          </p>
        )}
      </form>
    </Dialog>
  )
}
