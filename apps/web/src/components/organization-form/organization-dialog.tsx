import { type FieldDefinitionSummary, fieldName, type RolePermissions } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useHeld } from '../../held-data.ts'
import { useOfflineText } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { Field, Input } from '../../ui/field.tsx'
import {
  type ContactsApi,
  ContactsApiError,
  type OrganizationInput,
  type OrganizationRecord,
} from '../contact-form/contacts-api.ts'
import { fieldsQueryKey } from '../custom-fields/custom-field-groups.tsx'
import { type CustomValues, useCustomFieldsApi } from '../custom-fields/custom-fields-api.tsx'
import { FieldEditor, useFieldLocale } from '../custom-fields/field-editor.tsx'
import {
  checkDraft,
  type FieldDraft,
  isEmptyFieldValue,
  problemKey,
} from '../custom-fields/field-values.ts'
import { useProjectMembers } from '../custom-fields/project-members.ts'
import { RequiredFieldInputs } from '../custom-fields/required-field-inputs.tsx'
import {
  collectRequired,
  type RequiredFieldProblem,
  readRequiredFieldsMissing,
  requiredAlways,
  requiredDrafts,
  splitByAccess,
} from '../custom-fields/required-fields.ts'
import { useMissingFieldsText } from '../custom-fields/required-fields-form.tsx'
import '../contact-form/record-card.css'

// Окно новой организации (тикет crm-pipedrive-look/20; Pipedrive «+ Организация»): название
// (обязательно — без него «Зберегти» недоступна), адрес, сайт и свои поля организации — поля
// «всегда» (без них запрос не уходит, как в форме контакта) и поля, отмеченные важными (можно
// оставить пустыми). Важные поля групп, которые роль не может менять, не показываются: их
// значение сервер не примет. Открывают его список организаций и «+» в шапке (тикет 21).

/** Ввод организации вместе со своими полями: POST /v1/organizations принимает `custom`. */
type OrganizationCreateInput = OrganizationInput & { custom?: CustomValues }

/** Важные поля, которых нет среди обязательных: не архивные и доступные роли для правки. */
function importantFields(
  fields: readonly FieldDefinitionSummary[],
  required: readonly FieldDefinitionSummary[],
  permissions: RolePermissions | null,
): FieldDefinitionSummary[] {
  const requiredCodes = new Set(required.map((field) => field.code))
  const candidates = fields.filter(
    (field) =>
      field.isImportant &&
      field.archivedAt === null &&
      field.purgeRequestedAt === null &&
      !requiredCodes.has(field.code),
  )
  return splitByAccess(candidates, permissions).editable
}

export function OrganizationDialog({
  api,
  projectId,
  permissions,
  onClose,
  onSaved,
}: {
  api: ContactsApi
  projectId: string
  /** Права роли: по ним важные поля групп «только чтение» не показываются; null — все. */
  permissions: RolePermissions | null
  onClose: () => void
  onSaved: (organization: OrganizationRecord) => void
}) {
  const { t } = useTranslation('lists')
  const { t: tf } = useTranslation('custom-fields')
  const offlineText = useOfflineText()
  const locale = useFieldLocale()
  const formId = useId()
  // Фокус на названии — эффектом, а не autoFocus: тот сработал бы раньше, чем Dialog запомнит
  // кнопку, из которой окно открыли, и после закрытия фокус терялся бы (тикет
  // crm-pipedrive-look/86). Эффект Dialog идёт первым.
  const nameInput = useRef<HTMLInputElement>(null)
  useEffect(() => nameInput.current?.focus(), [])
  const [name, setName] = useState('')
  const [address, setAddress] = useState('')
  const [website, setWebsite] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const missingText = useMissingFieldsText()

  const fieldsApi = useCustomFieldsApi()
  const fieldDefinitions = useQuery({
    queryKey: fieldsQueryKey(projectId, 'organization'),
    queryFn: () => fieldsApi.fields(projectId, 'organization'),
    retry: false,
  })
  const definitions = useHeld(fieldDefinitions.data) ?? []
  const required = requiredAlways(definitions)
  const important = importantFields(definitions, required, permissions)
  const project = useProjectMembers(
    fieldsApi,
    projectId,
    permissions,
    [...required, ...important].some((field) => field.type === 'user'),
  )
  const members = useHeld(project.members ?? undefined)
  const [edited, setEdited] = useState<Record<string, FieldDraft>>({})
  const drafts = { ...requiredDrafts([...required, ...important]), ...edited }
  const [problems, setProblems] = useState<Record<string, RequiredFieldProblem>>({})
  const onDraft = (code: string, draft: FieldDraft) =>
    setEdited((current) => ({ ...current, [code]: draft }))

  /** Значения важных полей: пустые не уходят, неверные — ошибка у поля. */
  function collectImportant() {
    const custom: CustomValues = {}
    const found: Record<string, RequiredFieldProblem> = {}
    for (const field of important) {
      const draft = drafts[field.code]
      if (draft === undefined) continue
      const checked = checkDraft(field, draft)
      if (!checked.ok) found[field.code] = checked.problem
      else if (!isEmptyFieldValue(checked.value)) custom[field.code] = checked.value
    }
    return { custom, problems: found }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    const title = name.trim()
    if (title === '') return
    const collected = collectRequired(required, drafts)
    const optional = collectImportant()
    const found = { ...(collected.ok ? {} : collected.problems), ...optional.problems }
    setProblems(found)
    if (!collected.ok || Object.keys(found).length > 0) return

    const custom = { ...collected.custom, ...optional.custom }
    const input: OrganizationCreateInput = {
      name: title,
      address: address.trim() || null,
      website: website.trim() || null,
      ...(Object.keys(custom).length > 0 ? { custom } : {}),
    }
    setSending(true)
    try {
      onSaved(await api.createOrganization(projectId, input))
    } catch (failure) {
      setError(organizationError(failure))
    } finally {
      setSending(false)
    }
  }

  function organizationError(failure: unknown): string {
    if (!(failure instanceof ContactsApiError)) {
      return offlineText(failure) ?? t('organizationForm.errors.unknown')
    }
    const missing = readRequiredFieldsMissing(failure.code, failure.details)
    if (missing) {
      return t('organizationForm.errors.REQUIRED_FIELDS_MISSING', { fields: missingText(missing) })
    }
    return t(`organizationForm.errors.${failure.code}`, {
      defaultValue: t('organizationForm.errors.unknown'),
    })
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('organizationForm.title')}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('organizationForm.cancel')}
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            busy={sending}
            disabled={name.trim() === ''}
          >
            {t('organizationForm.save')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="record-form"
        aria-label={t('organizationForm.title')}
        noValidate
        onSubmit={(e) => void submit(e)}
      >
        <Field label={t('organizationForm.name')}>
          <Input
            ref={nameInput}
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={200}
            required
          />
        </Field>
        <Field label={t('organizationForm.address')}>
          <Input value={address} onChange={(e) => setAddress(e.target.value)} maxLength={500} />
        </Field>
        <Field label={t('organizationForm.website')}>
          <Input value={website} onChange={(e) => setWebsite(e.target.value)} maxLength={500} />
        </Field>
        <RequiredFieldInputs
          projectId={projectId}
          fields={required}
          drafts={drafts}
          onDraft={onDraft}
          problems={problems}
          members={members ?? []}
        />
        {important.map((field) => {
          const label = fieldName(field, locale)
          const problem = problems[field.code]
          return (
            <Field
              key={field.id}
              label={label}
              error={
                problem === undefined || problem === 'required'
                  ? undefined
                  : tf(`problems.${problemKey(field.type, problem)}`)
              }
            >
              <FieldEditor
                projectId={projectId}
                field={field}
                label={label}
                draft={drafts[field.code] ?? ''}
                onDraft={(draft) => onDraft(field.code, draft)}
                value={undefined}
                members={members ?? []}
                invalid={problem !== undefined}
              />
            </Field>
          )
        })}
        {error && (
          <p className="ui-notice" role="alert">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  )
}
