import {
  can,
  type FieldDefinitionSummary,
  type FieldEntity,
  type FieldGroupSummary,
  fieldGroupAccess,
  fieldName,
} from '@alpi/shared'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  type FormEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { ContactRecord } from '../../../components/contact-form/contacts-api.ts'
import {
  CustomFieldGroups,
  FilledOnlyToggle,
  fieldGroupsQueryKey,
  fieldsQueryKey,
  useFilledOnly,
  visibleInPipeline,
} from '../../../components/custom-fields/custom-field-groups.tsx'
import { useCustomFieldsApi } from '../../../components/custom-fields/custom-fields-api.tsx'
import {
  FieldEditor,
  type FieldMember,
  useFieldLocale,
} from '../../../components/custom-fields/field-editor.tsx'
import {
  checkDraft,
  type FieldDraft,
  initialDraft,
  isEmptyFieldValue,
  problemKey,
} from '../../../components/custom-fields/field-values.ts'
import { useSaveErrorText } from '../../../components/custom-fields/save-error.ts'
import { DateInput, useDateProblem } from '../../../components/date-input/date-input.tsx'
import { DealProducts } from '../../../components/deal-products/deal-products.tsx'
import { useUnaccepted } from '../../../components/from-pipedrive/from-pipedrive-api.tsx'
import { UnacceptedList } from '../../../components/from-pipedrive/unaccepted-list.tsx'
import { useContactsApi } from '../../../components/organization-form/contacts-api-context.tsx'
import { Participants } from '../../../components/participants/participants.tsx'
import { contactHint } from '../../../components/phone-field/contact-hint.tsx'
import {
  projectQueryKey,
  useProjectCode,
} from '../../../components/project-switcher/current-project.tsx'
import { RecordFields } from '../../../components/record-fields/record-fields.tsx'
import { useFormat, useProjectFormat } from '../../../format/format-provider.tsx'
import { ProjectZoneMark } from '../../../format/zone-mark.tsx'
import { ContactsIcon, OrganizationsIcon } from '../../../layout/nav-icons.tsx'
import { Badge } from '../../../ui/badge.tsx'
import { Button } from '../../../ui/button.tsx'
import type { ComboboxOption } from '../../../ui/combobox.tsx'
import { Input, Select } from '../../../ui/field.tsx'
import { Menu } from '../../../ui/menu.tsx'
import {
  type ContactCard,
  DEAL_CURRENCIES,
  type DealCard,
  DealCardApiError,
  type DealChange,
  type OrganizationCard,
} from './deal-card-api.ts'
import type { DealCardModel } from './deal-card-page.tsx'
import { ContactPicker, DetachContactDialog, NoContact } from './deal-contact.tsx'
import { ActionError, useCardErrorText } from './deal-errors.tsx'
import { OrganizationForm, SummaryOrganization, useOrganizationEdit } from './deal-organization.tsx'
import { DealSummaryLabels } from './deal-summary-labels.tsx'
import { DealMerges } from './merge/undo-deal-merge.tsx'
import { Registrations } from './registrations/registrations.tsx'

// Левая колонка карточки: поиск по полям, затем сворачиваемые блоки — «Заповніть» (пустые
// важные поля сделки, основного контакта и организации с правкой на месте, тикет
// crm-pipedrive-look/29), «Підсумок», «Деталі» (основные поля и группы пользовательских полей, тикеты
// crm-fields/06 и crm-pipedrive-look/28), «Об'єднані угоди» (слияния за 30 дней с откатом, тикет
// crm-intake/02; без слияний блока нет), «Контакт» (все поля основного контакта с правкой на
// месте, тикет crm-pipedrive-look/31), «Організація», «Учасники», «Товари», заглушка
// «Платежі» до своего эпика, «Реєстрації» (тикет crm-intake/09, registrations/registrations.tsx) и «З
// Pipedrive» — значения, которые CRM не приняла (тикет crm-pipedrive-sync/45; без них блока нет).
// В шапке «Деталі» — переключатель «Тільки заповнені» (по умолчанию включён): пустые поля и
// группы без заполненных полей скрыты; поиск главнее — найденное пустое поле видно.

export const contactName = (contact: ContactCard) =>
  [contact.firstName, contact.lastName].filter(Boolean).join(' ')

const contactOption = (contact: ContactCard, query: string): ComboboxOption => ({
  id: contact.id,
  label: contactName(contact),
  hint: contactHint(contact, query),
})

export function DealSidebar({ card }: { card: DealCardModel }) {
  const { t } = useTranslation('deal-card')
  const [filter, setFilter] = useState('')
  const [filledOnly, setFilledOnly] = useFilledOnly()
  const { deal, api, projectId } = card
  const organizationId = deal.organizationId
  const organization = useQuery({
    queryKey: projectQueryKey(projectId, 'organization', organizationId),
    queryFn: () => api.organization(projectId, organizationId ?? ''),
    enabled: organizationId !== null,
    retry: false,
  })

  const matches = (label: string) =>
    filter.trim() === '' || label.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase())
  /** Поиск идёт: в «Деталях» видны найденные поля, и пустые тоже. */
  const search = filter.trim() === '' ? undefined : matches

  return (
    <aside className="deal-card__side" aria-label={t('side.label')}>
      <Input
        size="sm"
        type="search"
        className="deal-card__filter"
        aria-label={t('side.filter')}
        placeholder={t('side.filter')}
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
      <ToFill card={card} organization={organization.data ?? null} />
      <Block title={t('summary.title')}>
        <Summary
          card={card}
          contact={card.contact}
          organization={<SummaryOrganization card={card} organization={organization} />}
          matches={matches}
        />
      </Block>
      <Block
        title={t('details.title')}
        actions={<FilledOnlyToggle on={filledOnly} onChange={setFilledOnly} />}
      >
        <Details card={card} search={search} filledOnly={filledOnly} />
        <CustomFieldGroups<DealCard>
          entity="deal"
          projectId={projectId}
          user={{ userId: card.user.id, name: card.user.name, disabled: false }}
          record={deal}
          permissions={card.permissions}
          canEdit={card.rights.edit}
          deal={deal}
          pipelines={card.pipelines}
          {...(search ? { matches: search } : {})}
          filledOnly={filledOnly}
          headingLevel={2}
          onSaved={card.replace}
        />
      </Block>
      <DealMerges
        projectId={projectId}
        dealId={deal.id}
        canUndo={card.rights.edit}
        onUndone={card.refresh}
      />
      <ContactBlock card={card} />
      <Block title={t('organization.title')}>
        {organizationId === null ? (
          <p className="deal-card__stub">{t('organization.none')}</p>
        ) : organization.isError ? (
          <p className="deal-card__stub">{t('organization.hidden')}</p>
        ) : (
          organization.data && (
            <dl className="deal-card__rows">
              <Row label={t('organization.name')}>{organization.data.name}</Row>
              {organization.data.address && (
                <Row label={t('organization.address')}>{organization.data.address}</Row>
              )}
              {organization.data.website && (
                <Row label={t('organization.website')}>{organization.data.website}</Row>
              )}
            </dl>
          )
        )}
      </Block>
      <Block title={t('participants.title')} count={deal.participants.length}>
        <DealParticipants card={card} />
      </Block>
      <Block title={t('products.title')} count={deal.products.length} id="deal-products">
        <DealLines card={card} />
      </Block>
      <Block title={t('payments.title')}>
        <p className="deal-card__stub">{t('payments.stub')}</p>
      </Block>
      <Block title={t('registrations.title')}>
        <Registrations projectId={projectId} owner={{ kind: 'deal', id: deal.id }} />
      </Block>
      <FromPipedrive projectId={projectId} dealId={deal.id} />
    </aside>
  )
}

/** «З Pipedrive»: только показ. */
function FromPipedrive({ projectId, dealId }: { projectId: string; dealId: string }) {
  const { t } = useTranslation('from-pipedrive')
  const left = useUnaccepted(projectId, 'deals', dealId)
  if (left.none) return null
  return (
    <Block title={t('title')} count={left.items.length}>
      <UnacceptedList of={left} />
    </Block>
  )
}

/**
 * Сворачиваемый блок колонки: заголовок 56 px, линия 1 px между блоками. Действия блока
 * («Тільки заповнені», «⋯») — справа на строке заголовка, у всех блоков одинаково (тикет
 * crm-pipedrive-look/54).
 */
function Block({
  title,
  count,
  id,
  actions,
  children,
}: {
  title: string
  count?: number
  id?: string
  /** Переключатель и меню справа на строке заголовка — вне <summary>, чтобы не сворачивать блок. */
  actions?: ReactNode
  children: ReactNode
}) {
  return (
    <details className="deal-card__block" open id={id}>
      <summary className="deal-card__block-head">
        <span>{title}</span>
        {count !== undefined && count > 0 && <Badge>{count}</Badge>}
      </summary>
      {actions !== undefined && <div className="deal-card__block-actions">{actions}</div>}
      <div className="deal-card__block-body">{children}</div>
    </details>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="deal-card__row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}

/** Запись с пользовательскими полями: сделка, основной контакт или организация сделки. */
interface FieldRecord {
  id: string
  custom: Record<string, unknown>
}

/** Пустое важное поле записи; `readOnly` — группа поля у роли «только чтение». */
interface EmptyField {
  field: FieldDefinitionSummary
  readOnly: boolean
}

/**
 * Пустые важные поля записи по порядку групп и полей. Поля скрытых от роли групп сервер не
 * отдаёт, а блок их отбрасывает и сам; архивные и невидимые в воронке сделки — тоже. Описания
 * полей и групп — те же запросы и ключи кэша, что у «Деталей» и карточек контакта и организации.
 * Запись не загружена (или вне доступа) — полей нет.
 */
function useEmptyImportant(
  entity: FieldEntity,
  card: DealCardModel,
  record: FieldRecord | null,
  pipelineId?: string,
): EmptyField[] {
  const api = useCustomFieldsApi()
  const { projectId, permissions } = card
  const groups = useQuery({
    queryKey: fieldGroupsQueryKey(projectId, entity),
    queryFn: () => api.groups(projectId, entity),
    enabled: record !== null,
    retry: false,
  })
  const fields = useQuery({
    queryKey: fieldsQueryKey(projectId, entity),
    queryFn: () => api.fields(projectId, entity),
    enabled: record !== null,
    retry: false,
  })
  if (record === null || !groups.data || !fields.data) return []
  const found: (EmptyField & { group: FieldGroupSummary })[] = []
  for (const field of fields.data) {
    const group = groups.data.find((item) => item.id === field.groupId)
    if (
      !group ||
      !field.isImportant ||
      field.archivedAt !== null ||
      field.purgeRequestedAt !== null ||
      !visibleInPipeline(field, pipelineId) ||
      !isEmptyFieldValue(record.custom[field.code])
    ) {
      continue
    }
    const access = fieldGroupAccess(permissions, group)
    if (access !== 'hidden') found.push({ field, group, readOnly: access !== 'edit' })
  }
  return found
    .sort((a, b) => a.group.position - b.group.position || a.field.position - b.field.position)
    .map(({ field, readOnly }) => ({ field, readOnly }))
}

/**
 * «Заповніть» (как «Заполните» Pipedrive, тикет crm-pipedrive-look/29): пустые важные поля —
 * сначала сделки (три стандартных и пользовательские с флагом «важное»), затем группы «Контакт»
 * (основной контакт) и «Організація» (организация сделки). Строка — оранжевая точка, подпись,
 * «—»; карандаш при наведении и фокусе открывает тот же редактор, что в «Деталях». Заполненное
 * поле уходит из блока: ответ правки встаёт в кэш записи. Без права менять запись или с группой
 * «только чтение» карандаша нет.
 */
function ToFill({
  card,
  organization,
}: {
  card: DealCardModel
  /** Организация сделки; null — её нет, она грузится или вне доступа. */
  organization: OrganizationCard | null
}) {
  const { t } = useTranslation('deal-card')
  const queryClient = useQueryClient()
  const editors = useDealEditors(card)
  const { deal, projectId, permissions, rights } = card
  const contact = card.contact
  const dealFields = useEmptyImportant('deal', card, deal, deal.pipelineId)
  const contactFields = useEmptyImportant('contact', card, contact)
  const organizationFields = useEmptyImportant('organization', card, organization)

  const standard: { label: string; editor: ValueEditor }[] = []
  if (deal.amount === 0) standard.push({ label: t('fields.amount'), editor: editors.amount })
  if (deal.expectedCloseDate === null) {
    standard.push({ label: t('fields.expectedCloseDate'), editor: editors.expectedCloseDate })
  }
  const noOrganization = deal.organizationId === null

  const dealTotal = standard.length + (noOrganization ? 1 : 0) + dealFields.length
  const total = dealTotal + contactFields.length + organizationFields.length
  if (total === 0) return null
  const members = card.members ?? [{ userId: card.user.id, name: card.user.name, disabled: false }]
  const rows = (
    entity: FieldEntity,
    record: FieldRecord,
    empty: EmptyField[],
    canEdit: boolean,
    onSaved: (saved: FieldRecord) => void,
  ) =>
    empty.map(({ field, readOnly }) => (
      <CustomFillRow
        key={field.id}
        projectId={projectId}
        entity={entity}
        record={record}
        field={field}
        canEdit={canEdit && !readOnly && field.convertingTo === null}
        members={members}
        onSaved={onSaved}
      />
    ))

  return (
    <Block title={t('toFill.title')} count={total}>
      {dealTotal > 0 && (
        <dl className="deal-card__fill">
          {standard.map(({ label, editor }) => (
            <StandardFillRow key={label} label={label} editor={rights.edit ? editor : undefined} />
          ))}
          {noOrganization && <OrganizationFillRow card={card} />}
          {rows('deal', deal, dealFields, rights.edit, (saved) => card.replace(saved as DealCard))}
        </dl>
      )}
      {contact && contactFields.length > 0 && (
        <FillGroup title={t('toFill.contact')} icon={<ContactsIcon />}>
          {rows('contact', contact, contactFields, can(permissions, 'contacts', 'edit'), (saved) =>
            // Ключ — как у запроса основного контакта в deal-card-page.tsx.
            queryClient.setQueryData(projectQueryKey(projectId, 'contact', contact.id), saved),
          )}
        </FillGroup>
      )}
      {organization && organizationFields.length > 0 && (
        <FillGroup title={t('toFill.organization')} icon={<OrganizationsIcon />}>
          {rows(
            'organization',
            organization,
            organizationFields,
            can(permissions, 'organizations', 'edit'),
            (saved) =>
              // Ключ — как у запроса организации в DealSidebar.
              queryClient.setQueryData(
                projectQueryKey(projectId, 'organization', organization.id),
                saved,
              ),
          )}
        </FillGroup>
      )}
      <ActionError error={editors.error} />
    </Block>
  )
}

/**
 * Группа «Заповніть» другой записи: значок и заголовок, под ним — строки полей. Заголовок —
 * второго уровня: шапки блоков колонки не заголовки, выше только h1 сделки (правило axe
 * heading-order).
 */
function FillGroup({
  title,
  icon,
  children,
}: {
  title: string
  icon: ReactNode
  children: ReactNode
}) {
  return (
    <section className="deal-card__fill-group" aria-label={title}>
      <h2 className="deal-card__fill-head">
        {icon}
        <span>{title}</span>
      </h2>
      <dl className="deal-card__fill">{children}</dl>
    </section>
  )
}

/**
 * Строка «Заповніть»: оранжевая точка, подпись и «—», карандаш (виден при наведении и фокусе).
 * `form` — открытая правка вместо «—» и карандаша; `onEdit` не задан — карандаша нет; `editRef` —
 * карандаш, если правка возвращает на него фокус.
 */
function FillRow({
  label,
  onEdit,
  editRef,
  form,
  error,
}: {
  label: string
  onEdit?: (() => void) | undefined
  editRef?: Ref<HTMLButtonElement>
  form?: ReactNode
  error?: ReactNode
}) {
  const { t } = useTranslation('deal-card')
  return (
    <div className="deal-card__fill-row">
      <dt>
        <span className="deal-card__fill-dot" aria-hidden="true" />
        <span>{label}</span>
      </dt>
      <dd>
        {form ?? (
          <>
            <span className="deal-card__empty">—</span>
            {onEdit && (
              <button
                ref={editRef}
                type="button"
                className="deal-card__fill-edit"
                aria-label={t('toFill.edit', { field: label })}
                onClick={onEdit}
              >
                <span aria-hidden="true">✎</span>
              </button>
            )}
          </>
        )}
        {error}
      </dd>
    </div>
  )
}

/** Стандартное поле сделки: правка — тем же ValueForm, что в «Деталях». */
function StandardFillRow({ label, editor }: { label: string; editor: ValueEditor | undefined }) {
  const [open, setOpen] = useState(false)
  return (
    <FillRow
      label={label}
      onEdit={editor ? () => setOpen(true) : undefined}
      form={open && editor ? <ValueForm editor={editor} onClose={() => setOpen(false)} /> : null}
    />
  )
}

/** Пустая «Організація» сделки: поиск и сохранение — те же, что в «Підсумку». */
function OrganizationFillRow({ card }: { card: DealCardModel }) {
  const { t } = useTranslation('deal-card')
  const edit = useOrganizationEdit(card)
  return (
    <FillRow
      label={t('fields.organizationId')}
      onEdit={edit.canEdit ? edit.start : undefined}
      editRef={edit.pencilRef}
      form={edit.open ? <OrganizationForm card={card} onClose={edit.close} /> : null}
    />
  )
}

/**
 * Пользовательское поле: редактор по типу поля (FieldEditor, как в «Деталях»), правка —
 * запросом записи с одним кодом в `custom`. Пока запрос идёт, форма открыта; отказ — текст у
 * поля, успех — запись в кэш, и поле уходит из блока.
 */
function CustomFillRow({
  projectId,
  entity,
  record,
  field,
  canEdit,
  members,
  onSaved,
}: {
  projectId: string
  entity: FieldEntity
  record: FieldRecord
  field: FieldDefinitionSummary
  canEdit: boolean
  members: readonly FieldMember[]
  onSaved: (saved: FieldRecord) => void
}) {
  const { t } = useTranslation('custom-fields')
  const api = useCustomFieldsApi()
  const name = fieldName(field, useFieldLocale())
  const saveErrorText = useSaveErrorText()
  const errorId = useId()
  const [draft, setDraft] = useState<FieldDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const value = record.custom[field.code]

  const close = () => {
    setDraft(null)
    setError(null)
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (draft === null || saving) return
    const users = new Map(members.map((member) => [member.userId, { disabled: member.disabled }]))
    const checked = checkDraft(field, draft, { previous: value, users })
    if (!checked.ok) {
      setError(t(`problems.${problemKey(field.type, checked.problem)}`))
      return
    }
    // Пустое значение ничего не меняет: поле и так пустое.
    if (isEmptyFieldValue(checked.value)) {
      close()
      return
    }
    setSaving(true)
    setError(null)
    try {
      onSaved(
        await api.save<FieldRecord>(projectId, entity, record.id, { [field.code]: checked.value }),
      )
      close()
    } catch (failure) {
      setError(saveErrorText(failure, field.type))
    } finally {
      setSaving(false)
    }
  }

  return (
    <FillRow
      label={name}
      onEdit={canEdit ? () => setDraft(initialDraft(field.type, value)) : undefined}
      form={
        draft === null ? null : (
          <form
            className="custom-field__form"
            aria-label={name}
            aria-describedby={error ? errorId : undefined}
            noValidate
            onSubmit={submit}
          >
            <FieldEditor
              field={field}
              label={name}
              draft={draft}
              onDraft={setDraft}
              value={value}
              members={members}
              invalid={error !== null}
              autoFocus
            />
            <span className="custom-field__actions">
              <Button type="submit" size="sm" variant="primary" disabled={saving}>
                {t('save')}
              </Button>
              <Button size="sm" variant="quiet" onClick={close}>
                {t('cancel')}
              </Button>
            </span>
          </form>
        )
      }
      error={
        error === null ? null : (
          <p id={errorId} className="ui-notice custom-field__error" role="alert">
            {error}
          </p>
        )
      }
    />
  )
}

function Summary({
  card,
  contact,
  organization,
  matches,
}: {
  card: DealCardModel
  contact: ContactCard | null
  /** Строка «Організація»: значение с правкой. */
  organization: ReactNode
  matches: (label: string) => boolean
}) {
  const { t } = useTranslation('deal-card')
  const format = useFormat()
  const { deal } = card
  const money = (value: number) => format.formatMoney(value, deal.currency)
  const empty = <span className="deal-card__empty">{t('summary.empty')}</span>
  const rows: [string, ReactNode][] = [
    [
      t('fields.amount'),
      <>
        <span data-testid="deal-amount">{money(deal.amount)}</span>{' '}
        <a href="#deal-products" className="deal-card__link">
          {t('summary.products', { count: deal.products.length })}
        </a>
      </>,
    ],
    [t('summary.productsTotal'), money(deal.productsTotal)],
    [t('fields.organizationId'), organization],
    [
      t('fields.primaryContactId'),
      <>
        {contact ? (
          contactName(contact)
        ) : (
          // Контакт есть, но скрыт от роли — не то же, что «контакта нет» (тикет crm-deals/21).
          <span className="deal-card__empty">{card.contactHidden ? t('contact.hidden') : '—'}</span>
        )}
        {deal.participants.length > 0 &&
          ` ${t('summary.participants', { count: deal.participants.length })}`}
      </>,
    ],
    [t('fields.labels'), <DealSummaryLabels key="labels" card={card} />],
    [
      t('fields.expectedCloseDate'),
      deal.expectedCloseDate ? format.formatDate(deal.expectedCloseDate) : empty,
    ],
  ]
  return (
    <dl className="deal-card__rows">
      {rows
        .filter(([label]) => matches(label))
        .map(([label, value]) => (
          <Row key={label} label={label}>
            {value}
          </Row>
        ))}
    </dl>
  )
}

/**
 * Правка стандартного поля сделки: поле ввода и сохранение. Те же редакторы правят ячейку списка
 * сделок (routes/deals/list/inline-cell.tsx, тикет crm-pipedrive-look/17).
 */
export interface ValueEditor {
  label: string
  initial: string
  input: (value: string, set: (value: string) => void) => ReactNode
  /** Текст ошибки ввода: форма остаётся открытой с введённым. Без проверки — решает onSave. */
  check?: ((value: string) => string | null) | undefined
  /** Пояс, часами которого вводят дату и время: сменился — открытая форма остаётся в прежнем. */
  zone?: string | undefined
  /** true — сохранено (форма закрывается); false — ввод не годится или отказ уже показан. */
  onSave: (value: string) => Promise<boolean>
}

/** Наибольшая длина названия сделки (как у API). */
export const MAX_DEAL_TITLE_LENGTH = 200

/** Стандартное поле сделки, которое правится редактором ValueEditor. */
export type DealValueField = 'title' | 'amount' | 'currency' | 'expectedCloseDate'

/**
 * Редакторы стандартных полей сделки: поле ввода и проверка ввода. Сохранение — `save`: карточка
 * сделки (useDealEditors) показывает отказ у блока, список сделок — в своей live-области.
 * Пустое и неизменённое название ничего не сохраняет. `checkDate` — текст ошибки введённой даты
 * закрытия (useDateProblem); списку сделок он не нужен: такой колонки там нет.
 */
export function dealValueEditors(
  deal: Pick<DealCard, 'title' | 'amount' | 'expectedCloseDate'> & { currency: string },
  label: (field: DealValueField) => string,
  save: (change: DealChange) => Promise<boolean>,
  checkDate?: (value: string) => string | null,
): Record<DealValueField, ValueEditor> {
  const title: ValueEditor = {
    label: label('title'),
    initial: deal.title,
    input: (value, set) => (
      <Input
        size="sm"
        aria-label={label('title')}
        maxLength={MAX_DEAL_TITLE_LENGTH}
        value={value}
        onChange={(event) => set(event.target.value)}
      />
    ),
    onSave: (value) => {
      const trimmed = value.trim()
      return trimmed === '' || trimmed === deal.title
        ? Promise.resolve(trimmed !== '')
        : save({ title: trimmed })
    },
  }
  const amount: ValueEditor = {
    label: label('amount'),
    initial: String(deal.amount),
    input: (value, set) => (
      <Input
        size="sm"
        type="number"
        min={0}
        step="0.01"
        aria-label={label('amount')}
        value={value}
        onChange={(event) => set(event.target.value)}
      />
    ),
    onSave: (value) => {
      // Стёртая сумма — «не указана», а не ноль: обязательную «Суму» она не заполняет.
      if (value.trim() === '') return save({ amount: null })
      const parsed = Number(value.replace(',', '.'))
      return Number.isFinite(parsed) && parsed >= 0
        ? save({ amount: Math.round(parsed * 100) / 100 })
        : Promise.resolve(false)
    },
  }
  const currency: ValueEditor = {
    label: label('currency'),
    initial: deal.currency,
    input: (value, set) => (
      <Select
        size="sm"
        aria-label={label('currency')}
        value={value}
        onChange={(event) => set(event.target.value)}
      >
        {DEAL_CURRENCIES.map((item) => (
          <option key={item} value={item}>
            {item}
          </option>
        ))}
      </Select>
    ),
    onSave: (value) => {
      const found = DEAL_CURRENCIES.find((item) => item === value)
      return found ? save({ currency: found }) : Promise.resolve(false)
    },
  }
  const expectedCloseDate: ValueEditor = {
    label: label('expectedCloseDate'),
    initial: deal.expectedCloseDate ?? '',
    input: (value, set) => (
      <DateInput
        size="sm"
        type="date"
        aria-label={label('expectedCloseDate')}
        value={value}
        onValue={set}
      />
    ),
    check: checkDate,
    onSave: (value) => save({ expectedCloseDate: value === '' ? null : value }),
  }
  return { title, amount, currency, expectedCloseDate }
}

type DealMoment = 'createdAt' | 'wonAt' | 'lostAt'

/**
 * Чьими часами показаны и вводятся даты сделки: выигрыш и проигрыш — проекта, день продажи у всех
 * один; создание — смотрящего (тикет crm-build/35).
 */
function useMomentFormat() {
  const viewer = useFormat()
  const project = useProjectFormat()
  return (field: DealMoment) => (field === 'createdAt' ? viewer : project)
}

/**
 * Редакторы стандартных полей сделки — одни и те же в «Деталях» и «Заповніть». Отказ API —
 * `error`: у каждого блока свой экземпляр и своя ошибка.
 */
function useDealEditors(card: DealCardModel) {
  const { t } = useTranslation('deal-card')
  const formatOf = useMomentFormat()
  const { deal } = card
  const dateProblem = useDateProblem()
  const [error, setError] = useState<unknown>(null)
  const save = async (change: DealChange) => {
    setError(null)
    const failure = await card.act(() => card.api.update(card.projectId, deal.id, change))
    setError(failure)
    return failure === null
  }
  const label = (field: DealValueField) => t(`fields.${field}`)
  const checkDate = (value: string) => dateProblem('date', value, deal.expectedCloseDate)
  /** Дата создания, выигрыша или проигрыша (тикет crm-deals/28): очистить её нельзя. */
  const moment = (field: DealMoment, value: string): ValueEditor => {
    const format = formatOf(field)
    return {
      label: t(`fields.${field}`),
      initial: format.toLocalInput(value),
      zone: format.settings.timeZone,
      input: (draft, set) => (
        <>
          <DateInput
            size="sm"
            type="datetime-local"
            className="deal-card__moment"
            aria-label={t(`fields.${field}`)}
            value={draft}
            onValue={set}
          />
          {field !== 'createdAt' && <ProjectZoneMark at={value} />}
        </>
      ),
      check: (draft) =>
        draft === '' ? t('details.dateRequired') : dateProblem('datetime-local', draft),
      onSave: (draft) => save({ [field]: format.fromLocalInput(draft) }),
    }
  }
  return { ...dealValueEditors(deal, label, save, checkDate), moment, error }
}

/** «Деталі»: поля сделки, каждое правится на месте. */
function Details({
  card,
  search,
  filledOnly,
}: {
  card: DealCardModel
  /** Задан, пока идёт поиск: видны найденные поля, и пустые тоже. */
  search: ((label: string) => boolean) | undefined
  /** «Тільки заповнені»: без поиска пустые поля скрыты. */
  filledOnly: boolean
}) {
  const { t } = useTranslation('deal-card')
  const format = useFormat()
  const { deal, rights } = card
  const formatOf = useMomentFormat()
  const editors = useDealEditors(card)
  const momentRow = (field: DealMoment) => {
    const value = deal[field]
    if (value === null) return []
    const node = (
      <EditableValue
        editor={editors.moment(field, value)}
        shown={
          <>
            {formatOf(field).formatDateTime(value)}
            {field !== 'createdAt' && <ProjectZoneMark at={value} />}
          </>
        }
        canEdit={rights.edit}
      />
    )
    return [{ label: t(`fields.${field}`), filled: true, node }]
  }
  const fields = [
    {
      label: t('fields.amount'),
      filled: deal.amount > 0,
      node: (
        <EditableValue
          editor={editors.amount}
          shown={format.formatMoney(deal.amount, deal.currency)}
          canEdit={rights.edit}
        />
      ),
    },
    {
      label: t('fields.currency'),
      filled: true,
      node: <EditableValue editor={editors.currency} shown={deal.currency} canEdit={rights.edit} />,
    },
    {
      label: t('fields.expectedCloseDate'),
      filled: deal.expectedCloseDate !== null,
      node: (
        <EditableValue
          editor={editors.expectedCloseDate}
          shown={
            deal.expectedCloseDate ? (
              format.formatDate(deal.expectedCloseDate)
            ) : (
              <span className="deal-card__empty">{t('summary.empty')}</span>
            )
          }
          canEdit={rights.edit}
        />
      ),
    },
    ...momentRow('wonAt'),
    ...momentRow('lostAt'),
    ...momentRow('createdAt'),
  ]
  const shown = fields.filter((field) =>
    search ? search(field.label) : !filledOnly || field.filled,
  )
  return (
    <details className="deal-card__group" open>
      <summary className="deal-card__group-head">
        <span>{t('details.main')}</span>
        <span className="deal-card__group-count">
          {t('details.filled', {
            filled: fields.filter((field) => field.filled).length,
            total: fields.length,
          })}
        </span>
      </summary>
      <dl className="deal-card__rows">
        {shown.map((field) => (
          <Row key={field.label} label={field.label}>
            {field.node}
          </Row>
        ))}
      </dl>
      <ActionError error={editors.error} />
    </details>
  )
}

/** Значение поля; нажатие — поле ввода с «Зберегти» и «Скасувати». */
function EditableValue({
  editor,
  shown,
  canEdit,
}: {
  editor: ValueEditor
  shown: ReactNode
  canEdit: boolean
}) {
  const { t } = useTranslation('deal-card')
  const [open, setOpen] = useState(false)
  if (!canEdit) return <span>{shown}</span>
  if (!open) {
    return (
      <button
        type="button"
        className="deal-card__value"
        aria-label={t('details.edit', { field: editor.label })}
        onClick={() => setOpen(true)}
      >
        {shown}
      </button>
    )
  }
  return <ValueForm editor={editor} onClose={() => setOpen(false)} />
}

/** Открытая правка стандартного поля: поле ввода, «Зберегти» и «Скасувати». */
function ValueForm({ editor: latest, onClose }: { editor: ValueEditor; onClose: () => void }) {
  const { t } = useTranslation('deal-card')
  // Пояс сменили, пока поле открыто: введённое понимается прежними часами (тикет crm-build/35).
  const [opened] = useState(latest)
  const editor = opened.zone === latest.zone ? latest : opened
  const [draft, setDraft] = useState(editor.initial)
  const [problem, setProblem] = useState<string | null>(null)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const found = editor.check?.(draft) ?? null
    setProblem(found)
    if (found !== null) return
    if (draft === editor.initial || (await editor.onSave(draft))) onClose()
  }
  return (
    // Со своей проверкой браузерная не нужна: она бы не дала отправить недописанную дату молча.
    <form
      className="deal-card__value-form"
      aria-label={editor.label}
      noValidate={editor.check !== undefined}
      onSubmit={submit}
    >
      {editor.input(draft, setDraft)}
      {problem !== null && (
        <p className="ui-notice custom-field__error" role="alert">
          {problem}
        </p>
      )}
      <Button type="submit" size="sm" variant="primary">
        {t('save')}
      </Button>
      <Button size="sm" variant="quiet" onClick={onClose}>
        {t('cancel')}
      </Button>
    </form>
  )
}

/**
 * Блок «Контакт» (тикет crm-pipedrive-look/31, pipedrive-screens.md §3.3, пункт 5): аватар с
 * инициалами и имя-ссылка на карточку контакта, под ними — все поля контакта с правкой на месте
 * (components/record-fields/ в режиме сделки). «Змінити основний контакт» и «Прибрати контакт» — в
 * меню «⋯» шапки. Контакта нет — «Контакту немає» и «Додати контакт» (deal-contact.tsx).
 */
function ContactBlock({ card }: { card: DealCardModel }) {
  const { t } = useTranslation('deal-card')
  const [changing, setChanging] = useState(false)
  const [detaching, setDetaching] = useState(false)
  // Поиск закрыт или контакт убран: кнопка, на которой стоял фокус, ушла — он переходит на имя
  // контакта или «Додати контакт», когда они появятся (новый контакт ещё грузится).
  const [refocus, setRefocus] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!refocus) return
    const target = bodyRef.current?.querySelector<HTMLElement>(
      '.deal-card__contact-name a, .deal-card__contact-add',
    )
    if (!target) return
    setRefocus(false)
    // Пользователь уже перешёл в другое место — не отбираем.
    if (document.activeElement === null || document.activeElement === document.body) target.focus()
  })
  // «Тільки заповнені» своих полей контакта — в заголовке блока рядом с «⋯», как у «Деталей»
  // (тикет crm-pipedrive-look/54).
  const [filledOnly, setFilledOnly] = useFilledOnly()
  const { contact } = card
  const shown = contact !== null && !card.contactHidden
  const none = card.deal.primaryContactId === null
  const canChange =
    card.rights.edit && (shown || (none && can(card.permissions, 'contacts', 'view')))
  return (
    <Block
      title={t('contact.title')}
      actions={
        shown ? (
          <>
            <FilledOnlyToggle on={filledOnly} onChange={setFilledOnly} />
            {canChange && (
              <Menu
                label={t('contact.actions')}
                icon="⋯"
                variant="quiet"
                size="sm"
                align="end"
                items={[
                  { id: 'change', label: t('contact.change'), onSelect: () => setChanging(true) },
                  { id: 'detach', label: t('contact.detach'), onSelect: () => setDetaching(true) },
                ]}
              />
            )}
          </>
        ) : undefined
      }
    >
      <div ref={bodyRef}>
        <PrimaryContact
          card={card}
          contact={contact}
          hidden={card.contactHidden}
          filledOnly={filledOnly}
          canChange={canChange}
          changing={canChange && changing}
          onChanging={() => setChanging(true)}
          onChangingEnd={() => {
            setChanging(false)
            setRefocus(true)
          }}
        />
      </div>
      {detaching && shown && (
        <DetachContactDialog
          card={card}
          name={contactName(contact)}
          onClose={() => setDetaching(false)}
          onDetached={() => {
            setDetaching(false)
            setRefocus(true)
          }}
        />
      )}
    </Block>
  )
}

/**
 * Основной контакт для полей контакта. Клиент сделки читает контакт тем же запросом и ключом кэша,
 * что и карточка контакта (ответ — ContactView целиком), а тип ContactCard называет только поля,
 * которые читала сделка. Недостающие в типе поля берутся из ответа; без них — пустые.
 */
function asContactRecord(contact: ContactCard): ContactRecord {
  return {
    jobTitle: null,
    birthday: null,
    language: null,
    createdBy: null,
    createdAt: '',
    updatedAt: '',
    ...contact,
  }
}

/** Инициалы аватара: первые буквы имени и фамилии. */
function contactInitials(contact: ContactCard): string {
  return [contact.firstName, contact.lastName ?? '']
    .map((part) => part.trim()[0]?.toUpperCase() ?? '')
    .join('')
}

function PrimaryContact({
  card,
  contact,
  hidden,
  filledOnly,
  canChange,
  changing,
  onChanging,
  onChangingEnd,
}: {
  card: DealCardModel
  contact: ContactCard | null
  hidden: boolean
  /** «Тільки заповнені» своих полей контакта: переключатель — в заголовке блока. */
  filledOnly: boolean
  /** Роль вправе поставить, заменить и убрать контакт. */
  canChange: boolean
  /** Открыт поиск нового основного контакта (пункт меню блока или «Додати контакт»). */
  changing: boolean
  onChanging: () => void
  onChangingEnd: () => void
}) {
  const { t } = useTranslation('deal-card')
  const code = useProjectCode()
  const contactsApi = useContactsApi()
  const queryClient = useQueryClient()
  const search = useContactSearch(card)

  if (card.deal.primaryContactId === null) {
    return (
      <NoContact
        card={card}
        search={search}
        canAdd={canChange}
        adding={changing}
        onAdd={onChanging}
        onDone={onChangingEnd}
      />
    )
  }
  if (hidden) return <p className="deal-card__stub">{t('contact.hidden')}</p>
  if (!contact) return <p className="deal-card__stub">{t('loading')}</p>

  const { projectId } = card
  const name = contactName(contact)
  return (
    <div className="deal-card__contact">
      {/* Имя — заголовок второго уровня: шапки блоков колонки не заголовки, а группы своих полей
          ниже — h3 (custom-field-groups.tsx; правило axe heading-order). */}
      <h2 className="deal-card__contact-name">
        <span className="deal-card__avatar" aria-hidden="true">
          {contactInitials(contact)}
        </span>
        <Link to="/p/$code/contacts/$contactId" params={{ code, contactId: contact.id }}>
          {name}
        </Link>
        {contact.possibleDuplicate && <Badge tone="ask">{t('contact.duplicate')}</Badge>}
      </h2>
      {changing && <ContactPicker card={card} search={search} onDone={onChangingEnd} />}
      {/* key: смена основного контакта сбрасывает открытые правки и черновики строк — иначе
          «Зберегти» отправил бы черновик прежнего контакта в новый (он уже в кэше, заглушки
          загрузки между ними нет). */}
      <RecordFields
        key={contact.id}
        api={contactsApi}
        projectId={projectId}
        contact={asContactRecord(contact)}
        user={{ userId: card.user.id, name: card.user.name, disabled: false }}
        permissions={card.permissions}
        mode="deal"
        filledOnly={filledOnly}
        onSaved={(saved) =>
          // Ключ — как у запроса основного контакта в deal-card-page.tsx: «Заповніть» и «Підсумок»
          // видят правку сразу.
          queryClient.setQueryData(projectQueryKey(projectId, 'contact', contact.id), saved)
        }
      />
    </div>
  )
}

function useContactSearch(card: DealCardModel) {
  const { api, projectId } = card
  return useCallback(
    async (query: string) =>
      (await api.searchContacts(projectId, query)).map((found) => contactOption(found, query)),
    [api, projectId],
  )
}

function DealParticipants({ card }: { card: DealCardModel }) {
  const { deal, api, projectId } = card
  const errorText = useCardErrorText()
  const contactsApi = useContactsApi()
  const search = useContactSearch(card)
  const contacts = useQueries({
    queries: deal.participants.map((participant) => ({
      queryKey: projectQueryKey(projectId, 'contact', participant.contactId),
      queryFn: () => api.contact(projectId, participant.contactId),
      retry: false,
    })),
  })
  const act = async (action: () => Promise<DealCard | undefined>) => {
    const failure = await card.act(action)
    if (failure) throw failure
  }
  return (
    <Participants
      participants={deal.participants.map((participant, index) => {
        const found = contacts[index]?.data
        return { ...participant, name: found ? contactName(found) : null }
      })}
      canEdit={card.rights.edit}
      search={async (query) => {
        const taken = new Set([deal.primaryContactId, ...deal.participants.map((p) => p.contactId)])
        return (await search(query)).filter((option) => !taken.has(option.id))
      }}
      onAdd={(contactId, role) =>
        act(() => api.addParticipant(projectId, deal.id, contactId, role))
      }
      onCreate={async (input, role, attempt) => {
        const created = await attempt.contact(
          {
            firstName: input.firstName.trim(),
            ...(input.lastName.trim() === '' ? {} : { lastName: input.lastName.trim() }),
            ...(input.phone.trim() === '' ? {} : { phones: [input.phone.trim()] }),
          },
          (sent, key) => api.createContact(projectId, sent, key),
        )
        await act(() =>
          api.addParticipant(projectId, deal.id, created.id, role).catch((failure: unknown) => {
            // Добавила прошлая попытка, ответ на которую не дошёл; роль с тех пор могли исправить.
            if (failure instanceof DealCardApiError && failure.code === 'PARTICIPANT_EXISTS') {
              return api.updateParticipant(projectId, deal.id, created.id, role)
            }
            throw failure
          }),
        )
      }}
      phone={{ api: contactsApi, projectId }}
      onRoleChange={(contactId, role) =>
        act(() => api.updateParticipant(projectId, deal.id, contactId, role))
      }
      onRemove={(contactId) =>
        act(async () => {
          await api.removeParticipant(projectId, deal.id, contactId)
          return undefined
        })
      }
      errorText={errorText}
    />
  )
}

function DealLines({ card }: { card: DealCardModel }) {
  const { deal, api, projectId } = card
  const errorText = useCardErrorText()
  const catalogue = useQuery({
    queryKey: projectQueryKey(projectId, 'products'),
    queryFn: () => api.products(projectId),
    enabled: card.rights.edit,
    retry: false,
  })
  const act = async (action: () => Promise<DealCard | undefined>) => {
    const failure = await card.act(action)
    if (failure) throw failure
  }
  return (
    <DealProducts
      lines={deal.products}
      productsTotal={deal.productsTotal}
      amount={deal.amount}
      currency={deal.currency}
      canEdit={card.rights.edit}
      catalogue={catalogue.data}
      onAdd={(input) => act(() => api.addLine(projectId, deal.id, input))}
      onUpdate={(lineId, change) => act(() => api.updateLine(projectId, deal.id, lineId, change))}
      onRemove={(lineId) =>
        act(async () => {
          await api.removeLine(projectId, deal.id, lineId)
          return undefined
        })
      }
      onApplyTotal={() => act(() => api.applyProductsTotal(projectId, deal.id))}
      errorText={errorText}
    />
  )
}
