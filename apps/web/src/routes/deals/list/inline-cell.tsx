import {
  can,
  type FieldDefinitionSummary,
  fieldGroupAccess,
  fieldName,
  isPhoneIncomplete,
  type PipelineSummary,
  type ProjectAccess,
  phoneKey,
  type RequiredFieldsMissing,
} from '@alpi/shared'
import { useQueryClient } from '@tanstack/react-query'
import {
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { useContactError } from '../../../components/contact-form/contact-form.tsx'
import {
  type ContactInput,
  ContactsApiError,
  type OrganizationInput,
  type SavedPhone,
  savedPrimaryPhone,
} from '../../../components/contact-form/contacts-api.ts'
import { visibleInPipeline } from '../../../components/custom-fields/custom-field-groups.tsx'
import {
  FieldEditor,
  type FieldMember,
  useFieldLocale,
} from '../../../components/custom-fields/field-editor.tsx'
import {
  checkDraft,
  type FieldDraft,
  initialDraft,
  problemKey,
} from '../../../components/custom-fields/field-values.ts'
import {
  AlreadyFilledError,
  type FillAttempt,
  type FilledValues,
} from '../../../components/custom-fields/fill-attempt.ts'
import { useTransferOwners } from '../../../components/custom-fields/project-members.ts'
import { readRequiredFieldsMissing } from '../../../components/custom-fields/required-fields.ts'
import { RequiredFieldsDialog } from '../../../components/custom-fields/required-fields-form.tsx'
import { useFillErrorText } from '../../../components/custom-fields/system-fields-form.tsx'
import { useUnfinishedText } from '../../../components/date-input/date-input.tsx'
import { LabelPicker } from '../../../components/deal-labels/label-picker.tsx'
import { EditIcon } from '../../../components/filter-menu/filter-menu-icons.tsx'
import { RecordPicker } from '../../../components/filter-menu/record-picker.tsx'
import { useContactsApi } from '../../../components/organization-form/contacts-api-context.tsx'
import {
  PhoneIncompleteHint,
  PhoneMatchText,
  useIncompleteText,
} from '../../../components/phone-field/phone-field.tsx'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import { ValueListSelect } from '../../../components/value-lists/value-lists-api.tsx'
import { useOfflineText } from '../../../offline.ts'
import { Button } from '../../../ui/button.tsx'
import { Input, Select } from '../../../ui/field.tsx'
import { dealRights } from '../$dealId/deal-rights.ts'
import {
  type DealValueField,
  dealValueEditors,
  type ValueEditor,
} from '../$dealId/deal-sidebar.tsx'
import { dropDealCache, dropMovedTasks } from '../$dealId/handed-over.tsx'
import { useOwnerWarning } from '../owner-warning.ts'
import { customColumn, relatedColumn } from './custom-values.ts'
import {
  type ContactRow,
  type DealCellChange,
  type DealRow,
  type ListOwner,
  type ListsApi,
  ListsApiError,
  type OrganizationRow,
  type RelatedCellChange,
  type RelatedFieldDefinition,
  replaceFirst,
} from './lists-api.ts'
import './inline-cell.css'

// Правка значения прямо в ячейке списка сделок (тикет crm-pipedrive-look/17, как таблица
// Pipedrive — pipedrive-screens.md §2.4): при наведении и фокусе на ячейку изменяемого поля —
// рамка акцентного цвета и карандаш; нажатие на ячейку или Enter на карандаше открывает редактор
// поля в ячейке; Enter или уход фокуса сохраняет, Escape отменяет. Редакторы — те же, что в
// карточке сделки: стандартные поля — dealValueEditors (deal-sidebar.tsx), свои поля —
// FieldEditor с проверкой checkDraft, метки — LabelPicker; организация и контакт — поиск записи
// RecordPicker, как в «Підсумку» карточки (deal-organization.tsx). Смена этапа с обязательными
// полями — окно «Заповніть поля…» (RequiredFieldsDialog), как в шапке карточки. Права — dealRights
// карточки; поля контакта и организации — по праву «змінювати» контакт и организацию и доступу
// к группе поля. Отказ сохранения — прежнее значение и текст в live-области списка.

/** Редактор поля в ячейке: черновик из значения строки, поле ввода и сохранение. */
export interface CellEditor {
  /** Черновик при открытии — значение строки. */
  initial: FieldDraft
  /** Поле ввода в ячейке; черновик держит InlineCell. */
  input: (draft: FieldDraft, set: (draft: FieldDraft) => void) => ReactNode
  /**
   * Сохранить черновик (не равный `initial`). Отказ — исключение: ячейка закрывается с прежним
   * значением, текст отказа — в live-области списка (`onFailed`).
   */
  save: (draft: FieldDraft) => Promise<void>
}

/** Черновик не прошёл проверку: текст для live-области. */
export class CellInvalid extends Error {}

const asText = (draft: FieldDraft) => (typeof draft === 'string' ? draft : '')

/** Тот же черновик: правки не было — запроса нет. */
const sameDraft = (a: FieldDraft, b: FieldDraft) => JSON.stringify(a) === JSON.stringify(b)

/** Ячейка с правкой на месте: значение `children`, карандаш и редактор `editor`. */
export function InlineCell({
  label,
  editor,
  note,
  onFailed,
  children,
}: {
  /** Подпись поля — имя редактора и кнопки «Змінити «…»». */
  label: string
  editor: CellEditor
  /** Под значением — подсказка о нём; пока ячейку правят, её нет. */
  note?: ReactNode
  /** Отказ сохранения: текст — в live-область списка; ответ снимает именно это сообщение. */
  onFailed: (error: unknown) => () => void
  children: ReactNode
}) {
  const { t } = useTranslation('lists')
  const unfinishedText = useUnfinishedText()
  const [draft, setDraft] = useState<FieldDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)
  const pencilRef = useRef<HTMLButtonElement>(null)
  // Открыт ли редактор сейчас (не по замыканию): Enter и уход фокуса не сохраняют дважды.
  const openRef = useRef(false)
  // Вернуть фокус на карандаш после закрытия: Enter и Escape — да, уход фокуса — нет.
  const refocus = useRef(false)
  // Снять сообщение этой ячейки: сохранили, Escape, закрыли или строка ушла с открытым редактором.
  const dismiss = useRef<(() => void) | null>(null)
  useEffect(() => () => void (openRef.current && dismiss.current?.()), [])
  const editing = draft !== null

  useEffect(() => {
    if (editing) {
      formRef.current?.querySelector<HTMLElement>('input, select, textarea, button')?.focus()
    } else if (refocus.current) {
      refocus.current = false
      pencilRef.current?.focus()
    }
  }, [editing])

  const open = () => {
    openRef.current = true
    setDraft(editor.initial)
  }
  const close = (focusPencil: boolean, failed = false) => {
    if (!failed) dismiss.current?.()
    openRef.current = false
    refocus.current = focusPencil
    setDraft(null)
  }
  const commit = async (focusPencil: boolean) => {
    if (!openRef.current || draft === null || saving) return
    // Недописанная дата: прежнее значение цело, ячейка открыта с введённым — можно дописать.
    const problem = unfinishedText(formRef.current)
    if (problem) {
      dismiss.current = onFailed(
        new CellInvalid(t('inline.invalidWith', { field: label, problem })),
      )
      return
    }
    if (sameDraft(draft, editor.initial)) {
      close(focusPencil)
      return
    }
    setSaving(true)
    let failed = false
    try {
      await editor.save(draft)
    } catch (error) {
      failed = true
      dismiss.current = onFailed(error)
    } finally {
      setSaving(false)
      close(focusPencil, failed)
    }
  }

  if (draft === null) {
    const editLabel = t('inline.edit', { field: label })
    // Нажатие мимо ссылок и кнопок ячейки открывает редактор; с клавиатуры — карандаш.
    const openByClick = (event: MouseEvent<HTMLDivElement>) => {
      if (!(event.target as Element).closest('a, button, input, label')) open()
    }
    const value = (
      // biome-ignore lint/a11y/useKeyWithClickEvents: с клавиатуры ячейку открывает кнопка-карандаш
      // biome-ignore lint/a11y/noStaticElementInteractions: то же — это только крупная цель мыши
      <div className="list-cell" onClick={openByClick}>
        <span className="list-cell__value">{children}</span>
        <Button
          ref={pencilRef}
          size="sm"
          variant="quiet"
          icon
          className="list-cell__edit"
          aria-label={editLabel}
          title={editLabel}
          onClick={open}
        >
          <EditIcon />
        </Button>
      </div>
    )
    return (
      <>
        {value}
        {note}
      </>
    )
  }

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    const target = event.target as HTMLElement
    if (
      event.key === 'Enter' &&
      // Этим Enter поле уже выбрало вариант из списка: сохранит следующий.
      !event.defaultPrevented &&
      !event.nativeEvent.isComposing &&
      target.tagName !== 'TEXTAREA' &&
      target.tagName !== 'BUTTON'
    ) {
      event.preventDefault()
      void commit(true)
    }
  }
  // Фокус ушёл из ячейки (не на другое поле того же редактора) — сохранить.
  const onBlur = (event: FocusEvent<HTMLFormElement>) => {
    const next = event.relatedTarget as Node | null
    if (next && event.currentTarget.contains(next)) return
    void commit(false)
  }
  return (
    <form
      ref={formRef}
      className="list-cell list-cell--editing"
      aria-label={label}
      aria-busy={saving || undefined}
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        void commit(true)
      }}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
    >
      {editor.input(draft, setDraft)}
    </form>
  )
}

/** Однострочное поле ввода в ячейке: черновик — строка. */
const textInput =
  (label: string, type: string) => (draft: FieldDraft, set: (d: FieldDraft) => void) => (
    <Input
      size="sm"
      type={type}
      aria-label={label}
      value={asText(draft)}
      onChange={(event) => set(event.target.value)}
    />
  )

/** Телефон контакта в ячейке (тикет crm-deals/33): под полем — «Схоже, номер неповний», как в форме. */
function PhoneInput({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange: (value: string) => void
}) {
  const hint = useIncompleteText(value)
  const hintId = useId()
  return (
    <span className="list-cell__phone">
      <Input
        size="sm"
        type="tel"
        aria-label={label}
        aria-describedby={hint === null ? undefined : hintId}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint !== null && (
        <span id={hintId} role="status" className="ui-field__hint">
          {hint}
        </span>
      )}
    </span>
  )
}

const phoneInput =
  (label: string): CellEditor['input'] =>
  (draft, set) => <PhoneInput label={label} value={asText(draft)} onChange={set} />

/** Телефон, записанный в ячейке: чей он и у кого ещё есть. */
type PhoneNote = SavedPhone & { contactId: string }

/** У контакта `contactId` теперь `phones`: нет среди них номера сообщения — нет и его имени. */
function withoutHolder(note: PhoneNote, contactId: string, phones: string[]): PhoneNote {
  const key = phoneKey(note.phone)
  if (!note.match || phones.some((phone) => phoneKey(phone) === key)) return note
  const contacts = note.match.contacts.filter((contact) => contact.id !== contactId)
  const nobody = contacts.length === 0 && note.match.outOfScope === null
  return { ...note, match: nobody ? null : { ...note.match, contacts } }
}

/**
 * Подсказки о телефоне, записанном в ячейке (тикет crm-deals/33), — по id строки списка: похож на
 * неполный и у кого он ещё есть. Показаны, пока в строке те же контакт и номер: у сделки могли
 * сменить контакт.
 */
function usePhoneNotes() {
  const [notes, setNotes] = useState<Record<string, PhoneNote>>({})
  return {
    /** `saved` null — телефонов у контакта не осталось. */
    keep: (rowId: string, contactId: string, saved: SavedPhone | null) =>
      setNotes((current) => {
        const others = Object.entries(current).flatMap(([id, note]) =>
          id === rowId ? [] : [[id, withoutHolder(note, contactId, saved?.phones ?? [])] as const],
        )
        return {
          ...Object.fromEntries(others),
          ...(saved ? { [rowId]: { ...saved, contactId } } : {}),
        }
      }),
    note: (rowId: string, contactId: string | null, phone: string | null | undefined) => {
      const last = notes[rowId]
      if (!last || last.contactId !== contactId || last.phone !== phone) return null
      if (!last.match && !isPhoneIncomplete(last.phone)) return null
      return (
        <div className="list-cell__note">
          {/* Enter раньше паузы в наборе подсказку в поле не покажет: здесь её видно всегда. */}
          <PhoneIncompleteHint value={last.phone} />
          {last.match && <PhoneMatchText match={last.match} />}
        </div>
      )
    },
  }
}

/**
 * Организация или контакт сделки в ячейке: поиск записи, «×» — убрать (''). Выбор сам не сохраняет:
 * под изменённым значением сказано, как сохранить и отменить.
 */
function RecordInput({
  kind,
  label,
  value,
  changed,
  onChange,
}: {
  kind: 'organization' | 'contact'
  label: string
  value: string
  /** Выбрано не то, что в записи. */
  changed: boolean
  onChange: (id: string) => void
}) {
  const { t } = useTranslation('lists')
  const groupRef = useRef<HTMLDivElement>(null)
  return (
    // biome-ignore lint/a11y/useSemanticElements: группа поиска и выбранной записи, не поле
    <div ref={groupRef} role="group" aria-label={label}>
      <RecordPicker
        kind={kind}
        value={value}
        multiple={false}
        disabled={false}
        onChange={(next) => {
          const id = typeof next === 'string' ? next : ''
          onChange(id)
          // «×» исчезает вместе с фокусом, и щелчок мимо ячейки её не закрыл бы.
          if (id === '') groupRef.current?.querySelector('input')?.focus()
        }}
      />
      <p className="list-cell__hint" role="status">
        {changed && t('inline.saveHint')}
      </p>
    </div>
  )
}

/** Своё поле записи в ячейке: FieldEditor и проверка checkDraft, как в «Деталях» карточки. */
function useCustomCellEditor(projectId: string, members: FieldMember[]) {
  const { t } = useTranslation('lists')
  const { t: tFields } = useTranslation('custom-fields')
  return (
    field: FieldDefinitionSummary,
    label: string,
    value: unknown,
    save: (custom: Record<string, unknown>) => Promise<void>,
  ): CellEditor => ({
    initial: initialDraft(field.type, value),
    input: (draft, set) => (
      <FieldEditor
        projectId={projectId}
        field={field}
        label={label}
        draft={draft}
        onDraft={set}
        value={value}
        members={members}
      />
    ),
    save: async (draft) => {
      const users = new Map(members.map((member) => [member.userId, { disabled: false }]))
      const checked = checkDraft(field, draft, { previous: value, users })
      if (!checked.ok) {
        throw new CellInvalid(
          t('inline.invalidWith', {
            field: label,
            problem: tFields(`problems.${problemKey(field.type, checked.problem)}`),
          }),
        )
      }
      await save({ [field.code]: checked.value ?? null })
    },
  })
}

/** Правка ячеек списка сделок: ячейка колонки и окно «Заповніть поля…» смены этапа. */
export interface DealInlineEdit {
  /** Ячейка колонки `key`: значение с правкой, если поле правится этой ролью, иначе как есть. */
  cell: (key: string, row: DealRow, shown: ReactNode) => ReactNode
  /** Окно обязательных полей этапа; null — закрыто. */
  dialog: ReactNode
}

/** Открытое окно обязательных полей: сделка, этап и чего не хватает. */
interface Filling {
  row: DealRow
  stageId: string
  stageName: string
  missing: RequiredFieldsMissing
  /** Отказ повтора — текстом в окне: оно остаётся открытым с введённым. */
  error?: string | null
}

/** Стандартные поля сделки, которые правятся в ячейке тем же редактором, что в карточке. */
const VALUE_COLUMNS: readonly string[] = ['title', 'amount', 'currency'] satisfies DealValueField[]

/** Поля основного контакта и организации, которые правятся в ячейке (тикет 16). */
const RELATED_INPUTS: Record<
  string,
  { record: 'contact' | 'organization'; change: keyof RelatedCellChange; type: string }
> = {
  'contact.phone': { record: 'contact', change: 'phone', type: 'tel' },
  'contact.email': { record: 'contact', change: 'email', type: 'email' },
  'organization.address': { record: 'organization', change: 'address', type: 'text' },
  'organization.website': { record: 'organization', change: 'website', type: 'url' },
}

/** Телефон основного контакта в списке сделок. */
const PHONE_COLUMN = 'contact.phone'

const RELATED_VALUE: Record<string, (row: DealRow) => string | null | undefined> = {
  'contact.phone': (row) => row.contactPhone,
  'contact.email': (row) => row.contactEmail,
  'organization.address': (row) => row.organizationAddress,
  'organization.website': (row) => row.organizationWebsite,
}

export function useDealInlineEdit({
  enabled,
  api,
  projectId,
  access,
  fields,
  relatedFields,
  pipelines,
  owners,
  columnLabel,
  onFailed,
  onTransferred,
}: {
  /** Только список сделок: у контактов и организаций — своя правка (тикет 18). */
  enabled: boolean
  api: ListsApi
  projectId: string
  /** Права роли; нет — ещё не загружены, ничего не правится. */
  access: ProjectAccess | undefined
  /** Свои поля сделки, видимые роли. */
  fields: readonly FieldDefinitionSummary[]
  /** Свои поля основного контакта и организации — колонки тикета 16. */
  relatedFields: readonly (RelatedFieldDefinition & { via: 'contact' | 'organization' })[]
  pipelines: readonly PipelineSummary[]
  /**
   * Кому можно передать чужую сделку (`/deals/owners`); они же — участники для поля
   * «користувач». Свою — всем действующим участникам (useTransferOwners).
   */
  owners: readonly ListOwner[]
  /** Подпись колонки — подпись редактора. */
  columnLabel: (key: string) => string
  /** Текст отказа — в live-область списка. */
  onFailed: (text: string) => () => void
  /** Свою сделку передали: текст — в ту же область. Строка могла уйти из списка вместе с охватом. */
  onTransferred: (text: string) => void
}): DealInlineEdit {
  const { t } = useTranslation('lists')
  const locale = useFieldLocale()
  const queryClient = useQueryClient()
  const [filling, setFilling] = useState<Filling | null>(null)
  const [fillingBusy, setFillingBusy] = useState(false)
  const warnOwner = useOwnerWarning()
  const offlineText = useOfflineText()
  const fillErrorText = useFillErrorText()
  const members: FieldMember[] = owners.map((owner) => ({
    userId: owner.id,
    name: owner.name,
    disabled: false,
  }))

  const anyone = useTransferOwners(
    api,
    projectId,
    enabled && access !== undefined && can(access.permissions, 'deals', 'edit'),
  )

  /** После сохранения: строка, счётчик и итог списка, канбан и карточка — заново с сервера. */
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'lists', 'deals') }),
      queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'deals') }),
    ])

  /** Причина отказа своими словами — продолжение строки «не вдалося зберегти: …»; нет её — null. */
  const problemText = (error: unknown): string | null => {
    const code = error instanceof ListsApiError ? error.code : null
    // Попытки сервера кончились (apps/api/src/http/busy-retry.ts): правку стоит повторить.
    if (code === 'RECORDS_BUSY') return t('inline.busy')
    if (code === 'CONTACT_IS_PARTICIPANT') return t('inline.contactIsParticipant')
    if (code === 'CONTACT_NOT_FOUND') return t('inline.contactNotFound')
    return offlineText(error)
  }

  const isDenied = (error: unknown) => error instanceof ListsApiError && error.status === 403

  const failText = (label: string, error: unknown) => {
    if (error instanceof CellInvalid) return error.message
    if (isDenied(error)) return t('inline.denied', { field: label })
    const problem = problemText(error)
    return problem
      ? t('inline.failedWith', { field: label, problem })
      : t('inline.failed', { field: label })
  }

  /** Отказ повтора из окна обязательных полей: введённое в нём осталось, «повернуто» — не о нём. */
  const fillFailText = (error: unknown) => {
    const badField = fillErrorText(error)
    if (badField) return badField
    if (isDenied(error)) return t('inline.fillDenied')
    const problem = problemText(error)
    return problem ? t('inline.fillFailedWith', { problem }) : t('inline.fillFailed')
  }

  const updateDeal = async (row: DealRow, change: DealCellChange) => {
    await api.updateDeal(projectId, row.id, change)
    await refresh()
  }

  /**
   * Смена этапа: отказ об обязательных полях открывает окно, его «Зберегти» повторяет смену со
   * значениями (как шапка карточки, тикет crm-fields/04); другой отказ — наружу.
   */
  const changeStage = async (
    row: DealRow,
    stageId: string,
    filled?: { values: FilledValues; attempt: FillAttempt },
  ) => {
    try {
      if (filled) {
        const answer = await filled.attempt.create(filled.values, ({ custom, fill }, key) =>
          api.changeDealStage(projectId, row.id, stageId, custom, fill, key),
        )
        const ownerId = filled.values.fill?.ownerId
        warnOwner(answer, owners.find((owner) => owner.id === ownerId)?.name ?? '')
      } else await api.changeDealStage(projectId, row.id, stageId)
      await refresh()
      return null
    } catch (error) {
      const missing =
        error instanceof ListsApiError ? readRequiredFieldsMissing(error.code, error.details) : null
      if (!missing) throw error
      const stageName =
        pipelines.flatMap((p) => p.stages).find((stage) => stage.id === stageId)?.name ?? ''
      return { row, stageId, stageName, missing }
    }
  }

  /** Редактор стандартного поля карточки в ячейке: «неправильне значення» — проверка карточки. */
  const fromValueEditor = (editor: ValueEditor): CellEditor => ({
    initial: editor.initial,
    input: (draft, set) => editor.input(asText(draft), set),
    save: async (draft) => {
      if (!(await editor.onSave(asText(draft)))) {
        throw new CellInvalid(t('inline.invalid', { field: editor.label }))
      }
    },
  })

  const customEditor = useCustomCellEditor(projectId, members)
  const phoneNotes = usePhoneNotes()

  /** Организация или контакт сделки: поиск записи, «×» — убрать (null). */
  const recordEditor = (
    kind: 'organization' | 'contact',
    id: string | null,
    label: string,
    save: (id: string | null) => Promise<void>,
  ): CellEditor => ({
    initial: id ?? '',
    input: (draft, set) => (
      <RecordInput
        kind={kind}
        label={label}
        value={asText(draft)}
        changed={asText(draft) !== (id ?? '')}
        onChange={set}
      />
    ),
    save: (draft) => save(asText(draft) === '' ? null : asText(draft)),
  })

  function editorFor(key: string, row: DealRow, label: string): CellEditor | null {
    if (!access) return null
    const { permissions } = access
    const rights = dealRights(access, row)

    if (VALUE_COLUMNS.includes(key)) {
      if (!rights.edit) return null
      // Колонки ожидаемой даты закрытия в списке нет: её редактор здесь не открывается.
      const editors = dealValueEditors(
        projectId,
        { ...row, expectedCloseDate: null },
        (field) => columnLabel(field),
        async (change) => {
          await updateDeal(row, change)
          return true
        },
      )
      return fromValueEditor(editors[key as DealValueField])
    }

    if (key === 'owner') {
      if (!rights.transfer) return null
      // Списка всех участников нет (грузится или отказ) — люди в охвате: им свою передать можно тоже.
      const people = rights.transferToAnyone ? (anyone ?? owners) : owners
      const choices =
        people.some((owner) => owner.id === row.ownerId) || row.ownerId === null
          ? people
          : [...people, { id: row.ownerId, name: row.ownerName ?? row.ownerId }]
      return {
        initial: row.ownerId ?? '',
        input: (draft, set) => (
          <Select
            size="sm"
            aria-label={label}
            value={asText(draft)}
            onChange={(e) => set(e.target.value)}
          >
            {/* В очередь — только с правом «передача сделок», даже свою (сервер). */}
            {rights.release && <option value="">{t('queue')}</option>}
            {choices.map((owner) => (
              <option key={owner.id} value={owner.id}>
                {owner.name}
              </option>
            ))}
          </Select>
        ),
        save: async (draft) => {
          const ownerId = asText(draft) === '' ? null : asText(draft)
          const name = choices.find((owner) => owner.id === ownerId)?.name
          warnOwner(await api.updateDeal(projectId, row.id, { ownerId }), name ?? '')
          dropMovedTasks(queryClient, projectId)
          // Своя сделка могла уйти из охвата: открытая раньше карточка перечитается, а не
          // покажет по «назад» прежние данные.
          if (rights.transferToAnyone) dropDealCache(queryClient, projectId, row.id)
          await refresh()
          if (rights.transferToAnyone && name !== undefined) {
            onTransferred(t('inline.transferred', { title: row.title, name }))
          }
        },
      }
    }

    if (key === 'stage') {
      const pipeline = pipelines.find((p) => p.id === row.pipelineId)
      if (!rights.edit || !pipeline) return null
      return {
        initial: row.stageId,
        input: (draft, set) => (
          <Select
            size="sm"
            aria-label={label}
            value={asText(draft)}
            onChange={(e) => set(e.target.value)}
          >
            {pipeline.stages.map((stage) => (
              <option key={stage.id} value={stage.id}>
                {stage.name}
              </option>
            ))}
          </Select>
        ),
        save: async (draft) => {
          const opened = await changeStage(row, asText(draft))
          if (opened) setFilling(opened)
        },
      }
    }

    if (key === 'organization') {
      if (!rights.edit) return null
      return recordEditor('organization', row.organizationId, label, (organizationId) =>
        updateDeal(row, { organizationId }),
      )
    }

    // Контакт сделки: поставить, заменить, убрать (тикет crm-deals/21). Скрытый от роли — не
    // правится, как и в карточке.
    if (key === 'contact') {
      const hidden = row.primaryContactId !== null && row.contactName === null
      if (!rights.edit || hidden || !can(permissions, 'contacts', 'view')) return null
      return recordEditor('contact', row.primaryContactId, label, (primaryContactId) =>
        updateDeal(row, { primaryContactId }),
      )
    }

    if (key === 'labels') {
      if (!rights.edit) return null
      // Метки ставятся и снимаются сразу каждым флажком, как в карточке (LabelPicker): «Зберегти»
      // только перечитывает строку, Escape уже поставленные метки не откатывает.
      return {
        initial: row.labelIds,
        input: (draft, set) => (
          // biome-ignore lint/a11y/useSemanticElements: группа флажков меток с поиском
          <div role="group" aria-label={label}>
            <LabelPicker
              projectId={projectId}
              permissions={permissions}
              dealId={row.id}
              value={Array.isArray(draft) ? draft : []}
              onChange={set}
            />
          </div>
        ),
        save: async () => {
          await refresh()
        },
      }
    }

    const own = fields.find((field) => customColumn(field) === key)
    if (own) {
      const editable =
        rights.edit &&
        fieldGroupAccess(permissions, { id: own.groupId, entity: 'deal' }) === 'edit' &&
        visibleInPipeline(own, row.pipelineId)
      if (!editable) return null
      return customEditor(own, fieldName(own, locale), row.custom?.[own.code], (custom) =>
        updateDeal(row, { custom }),
      )
    }

    const relatedInput = RELATED_INPUTS[key]
    if (relatedInput) {
      const id = relatedId(row, relatedInput.record)
      const resource = relatedInput.record === 'contact' ? 'contacts' : 'organizations'
      if (id === null || !can(permissions, resource, 'edit')) return null
      return {
        initial: RELATED_VALUE[key]?.(row) ?? '',
        input: key === PHONE_COLUMN ? phoneInput(label) : textInput(label, relatedInput.type),
        save: async (draft) => {
          const phone = await api.updateRelated(projectId, relatedInput.record, id, {
            [relatedInput.change]: asText(draft),
          })
          if (key === PHONE_COLUMN) phoneNotes.keep(row.id, id, phone)
          await refresh()
        },
      }
    }

    const related = relatedFields.find((field) => relatedColumn(field, field.via) === key)
    if (related) {
      const id = relatedId(row, related.via)
      if (
        id === null ||
        fieldGroupAccess(permissions, { id: related.groupId, entity: related.via }) !== 'edit'
      ) {
        return null
      }
      const values = related.via === 'contact' ? row.contactCustom : row.organizationCustom
      return customEditor(related, label, values?.[related.code], async (custom) => {
        await api.updateRelated(projectId, related.via, id, { custom })
        await refresh()
      })
    }
    return null
  }

  function cell(key: string, row: DealRow, shown: ReactNode): ReactNode {
    if (!enabled) return shown
    const label = columnLabel(key)
    const editor = editorFor(key, row, label)
    if (!editor) return shown
    return (
      <InlineCell
        label={label}
        editor={editor}
        note={
          key === PHONE_COLUMN && phoneNotes.note(row.id, row.primaryContactId, row.contactPhone)
        }
        onFailed={(error) => onFailed(failText(label, error))}
      >
        {shown}
      </InlineCell>
    )
  }

  async function submitFilling(current: Filling, values: FilledValues, attempt: FillAttempt) {
    setFillingBusy(true)
    setFilling({ ...current, error: null })
    try {
      setFilling(await changeStage(current.row, current.stageId, { values, attempt }))
    } catch (error) {
      if (error instanceof AlreadyFilledError) {
        setFilling(null)
        onFailed(fillFailText(error))
        await refresh()
        return
      }
      // Окно закрыли, пока шёл ответ, или открыли для другой смены — отказ уже не о нём.
      setFilling((now) =>
        now?.row.id === current.row.id && now.stageId === current.stageId
          ? { ...now, error: fillFailText(error) }
          : now,
      )
    } finally {
      setFillingBusy(false)
    }
  }

  const dialog =
    enabled && filling && access ? (
      <RequiredFieldsDialog
        // Другая смена этапа — новая форма; новый отказ на ту же — та же, введённое остаётся.
        key={`${filling.row.id}:${filling.stageId}`}
        projectId={projectId}
        title={t('inline.fillStage', { stage: filling.stageName })}
        missing={filling.missing}
        fields={fields}
        values={filling.row.custom ?? {}}
        deal={filling.row}
        userId={access.userId}
        error={filling.error ?? null}
        permissions={access.permissions}
        members={members}
        busy={fillingBusy}
        onCancel={() => setFilling(null)}
        onSubmit={(values, attempt) => void submitFilling(filling, values, attempt)}
      />
    ) : null

  return { cell, dialog }
}

/** Список контактов или организаций — своя правка в ячейке (тикет crm-pipedrive-look/18). */
export type RecordListEntity = 'contacts' | 'organizations'

/** Отказ без своего текста: нет сети — текст о сети (offline.ts), иначе общий. */
function useFailedText() {
  const { t } = useTranslation('lists')
  const offlineText = useOfflineText()
  return (field: string, error: unknown): string => {
    const problem = offlineText(error)
    return problem ? t('inline.failedWith', { field, problem }) : t('inline.failed', { field })
  }
}

/** Правка ячеек списка контактов или организаций. */
export interface RecordInlineEdit {
  /** Ячейка колонки `key`: значение с правкой, если поле правится этой ролью, иначе как есть. */
  cell: (key: string, row: ContactRow | OrganizationRow, shown: ReactNode) => ReactNode
}

/**
 * Правка в ячейке списка контактов и организаций (тикет crm-pipedrive-look/18) — тот же
 * InlineCell, что у сделок. Стандартные поля сохраняются запросом изменения записи карточки
 * (ContactsApi из контекста, одно поле), свои поля — `updateRelated`, как колонки полей контакта
 * и организации в списке сделок. Права — «змінювати» контакты или организации и доступ к группе
 * поля; поля скрытых групп в `fields` не приходят.
 */
export function useRecordInlineEdit({
  entity,
  api,
  projectId,
  access,
  fields,
  owners,
  columnLabel,
  onFailed,
}: {
  /** Список; null — список сделок, у него своя правка (useDealInlineEdit). */
  entity: RecordListEntity | null
  api: ListsApi
  projectId: string
  /** Права роли; нет — ещё не загружены, ничего не правится. */
  access: ProjectAccess | undefined
  /** Свои поля записей списка, видимые роли. */
  fields: readonly FieldDefinitionSummary[]
  /** Участники проекта (`/deals/owners`) — варианты своего поля «користувач». */
  owners: readonly ListOwner[]
  /** Подпись колонки — подпись редактора. */
  columnLabel: (key: string) => string
  /** Текст отказа — в live-область списка. */
  onFailed: (text: string) => () => void
}): RecordInlineEdit {
  const { t } = useTranslation('lists')
  const { t: tCard } = useTranslation('contact-card')
  const queryClient = useQueryClient()
  const contactsApi = useContactsApi()
  const contactError = useContactError()
  const failedText = useFailedText()
  const customEditor = useCustomCellEditor(
    projectId,
    owners.map((owner) => ({ userId: owner.id, name: owner.name, disabled: false })),
  )
  const phoneNotes = usePhoneNotes()
  const record = entity === 'contacts' ? 'contact' : 'organization'

  /** После сохранения: строки списка и карточка записи — заново с сервера. */
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({
        queryKey: projectQueryKey(projectId, 'lists', entity ?? ''),
      }),
      queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, record) }),
    ])

  /** Текст отказа: проверка ввода, нет права, отказ API записи — его текстом, как в форме контакта. */
  const failText = (label: string, error: unknown) => {
    if (error instanceof CellInvalid) return error.message
    if (
      (error instanceof ListsApiError || error instanceof ContactsApiError) &&
      error.status === 403
    ) {
      return t('inline.denied', { field: label })
    }
    if (error instanceof ContactsApiError) {
      if (INVALID_INPUT.includes(error.code)) return t('inline.invalid', { field: label })
      return t('inline.failedWith', { field: label, problem: contactError(error).text })
    }
    return failedText(label, error)
  }

  /** Обязательное текстовое поле: пустое — «неправильне значення», запроса нет. */
  const required = (label: string, draft: FieldDraft) => {
    const value = asText(draft).trim()
    if (value === '') throw new CellInvalid(t('inline.invalid', { field: label }))
    return value
  }

  function contactEditor(key: string, row: ContactRow, label: string): CellEditor | null {
    const save = async (input: ContactInput) => {
      const saved = await contactsApi.updateContact(projectId, row.id, input)
      if (input.phones) phoneNotes.keep(row.id, row.id, savedPrimaryPhone(saved))
      await refresh()
    }
    if (key === 'name') {
      const firstLabel = tCard('form.firstName')
      const lastLabel = tCard('form.lastName')
      const parts = (draft: FieldDraft) => (Array.isArray(draft) ? draft : ['', ''])
      return {
        initial: [row.firstName, row.lastName ?? ''],
        input: (draft, set) => {
          const [first = '', last = ''] = parts(draft)
          return (
            <>
              <Input
                size="sm"
                aria-label={firstLabel}
                value={first}
                onChange={(event) => set([event.target.value, last])}
              />
              <Input
                size="sm"
                aria-label={lastLabel}
                value={last}
                onChange={(event) => set([first, event.target.value])}
              />
            </>
          )
        },
        save: async (draft) => {
          const [first = '', last = ''] = parts(draft)
          const lastName = last.trim()
          await save({
            firstName: required(label, first),
            lastName: lastName === '' ? null : lastName,
          })
        },
      }
    }
    if (key === 'jobTitle') {
      return {
        initial: row.jobTitle ?? '',
        input: textInput(label, 'text'),
        save: (draft) => save({ jobTitle: asText(draft).trim() || null }),
      }
    }
    if (key === 'birthday') {
      return {
        initial: row.birthday ?? '',
        input: textInput(label, 'date'),
        save: (draft) => save({ birthday: asText(draft) || null }),
      }
    }
    if (key === 'phone' || key === 'email') {
      const list = key === 'phone' ? 'phones' : 'emails'
      return {
        initial: row[key] ?? '',
        input: key === 'phone' ? phoneInput(label) : textInput(label, 'email'),
        save: async (draft) => {
          // В строке только основной телефон или email, а PUT заменяет список целиком: остальные
          // берутся из записи прямо перед записью, чтобы правка ячейки их не потеряла.
          const contact = await contactsApi.contact(projectId, row.id)
          await save({ [list]: replaceFirst(contact[list], asText(draft)) })
        },
      }
    }
    if (key === 'organization') {
      return {
        initial: row.organizationId ?? '',
        input: (draft, set) => (
          // biome-ignore lint/a11y/useSemanticElements: группа поиска и выбранной записи, не поле
          <div role="group" aria-label={label}>
            <RecordPicker
              kind="organization"
              value={asText(draft)}
              multiple={false}
              disabled={false}
              onChange={(value) => set(typeof value === 'string' ? value : '')}
            />
          </div>
        ),
        save: (draft) => save({ organizationId: asText(draft) === '' ? null : asText(draft) }),
      }
    }
    if (key === 'language') {
      return {
        initial: row.language ?? '',
        input: (draft, set) => (
          <ValueListSelect
            projectId={projectId}
            list="contactLanguages"
            current={row.language}
            emptyLabel={tCard('form.noLanguage')}
            size="sm"
            aria-label={label}
            value={asText(draft)}
            onChange={(event) => set(event.target.value)}
          />
        ),
        save: (draft) => save({ language: asText(draft) || null }),
      }
    }
    return null
  }

  function organizationEditor(key: string, row: OrganizationRow, label: string): CellEditor | null {
    const save = async (input: OrganizationInput) => {
      await contactsApi.updateOrganization(projectId, row.id, input)
      await refresh()
    }
    if (key === 'name') {
      return {
        initial: row.name,
        input: textInput(label, 'text'),
        save: (draft) => save({ name: required(label, draft) }),
      }
    }
    if (key === 'address' || key === 'website') {
      return {
        initial: row[key] ?? '',
        input: textInput(label, key === 'website' ? 'url' : 'text'),
        save: (draft) => {
          const value = asText(draft).trim()
          return save({ [key]: value === '' ? null : value })
        },
      }
    }
    return null
  }

  function editorFor(key: string, row: ContactRow | OrganizationRow, label: string) {
    if (!access || !entity) return null
    const { permissions } = access
    if (!can(permissions, entity, 'edit')) return null
    const own = fields.find((field) => customColumn(field) === key)
    if (own) {
      // Группа «только чтение» не правится; поля скрытых групп сервер в `fields` не отдаёт.
      if (fieldGroupAccess(permissions, { id: own.groupId, entity: record }) !== 'edit') {
        return null
      }
      return customEditor(own, label, row.custom?.[own.code], async (custom) => {
        await api.updateRelated(projectId, record, row.id, { custom })
        await refresh()
      })
    }
    return entity === 'contacts'
      ? contactEditor(key, row as ContactRow, label)
      : organizationEditor(key, row as OrganizationRow, label)
  }

  function cell(key: string, row: ContactRow | OrganizationRow, shown: ReactNode): ReactNode {
    const label = columnLabel(key)
    const editor = editorFor(key, row, label)
    if (!editor) return shown
    return (
      <InlineCell
        label={label}
        editor={editor}
        note={
          entity === 'contacts' &&
          key === 'phone' &&
          phoneNotes.note(row.id, row.id, (row as ContactRow).phone)
        }
        onFailed={(error) => onFailed(failText(label, error))}
      >
        {shown}
      </InlineCell>
    )
  }

  return { cell }
}

/** Отказ API записи из-за самого ввода (телефон, email, поля записи) — «неправильне значення». */
const INVALID_INPUT: readonly string[] = [
  'INVALID_PHONE',
  'INVALID_EMAIL',
  'INVALID_CONTACT',
  'INVALID_ORGANIZATION',
]

/**
 * Запись поля контакта или организации сделки: основной контакт в охвате (имя пришло) или
 * организация сделки; нет — ячейка не правится.
 */
function relatedId(row: DealRow, record: 'contact' | 'organization'): string | null {
  if (record === 'contact') return row.contactName === null ? null : row.primaryContactId
  return row.organizationId
}
