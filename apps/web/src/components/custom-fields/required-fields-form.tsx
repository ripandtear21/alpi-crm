import {
  type FieldDefinitionSummary,
  fieldName,
  type RequiredFieldsMissing,
  type RolePermissions,
} from '@alpi/shared'
import { type FormEvent, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { Field } from '../../ui/field.tsx'
import type { CustomValues } from './custom-fields-api.tsx'
import { FieldEditor, type FieldMember, useFieldLocale } from './field-editor.tsx'
import { type FieldDraft, problemKey } from './field-values.ts'
import { type FillAttempt, type FilledValues, useFillAttempt } from './fill-attempt.ts'
import {
  collectRequired,
  mergeMissing,
  type RequiredFieldProblem,
  requiredDrafts,
  splitByAccess,
} from './required-fields.ts'
import {
  type DealFill,
  type FilledDeal,
  useSystemFieldName,
  useSystemFieldsForm,
} from './system-fields-form.tsx'
import './custom-fields.css'

// Форма заполнения обязательных полей (тикет crm-fields/04; spec.md MVP, раздел 5.1): канбан и
// карточка сделки открывают её на ответ 422 о незаполненных полях, «Зберегти» повторяет то же
// действие (смену этапа, выигрыш) вместе со значениями, отмена ничего не меняет. Поля ввода —
// общие редакторы тикета 06 (field-editor.tsx). Те же поля ввода показывают формы создания
// записей (RequiredFieldInputs). Системные поля сделки (тикет crm-fields/11, system-fields-form.tsx) — в
// той же форме, первыми. Форма остаётся открытой с введённым, пока действие не удалось.

/**
 * Список незаполненных полей для сообщения об отказе: названия на языке интерфейса и «ще N
 * полів, недоступних вашій ролі».
 */
export function useMissingFieldsText(): (missing: RequiredFieldsMissing) => string {
  const { t } = useTranslation('custom-fields')
  const locale = useFieldLocale()
  const systemName = useSystemFieldName()
  return (missing) =>
    [
      ...(missing.system ?? []).map((field) => systemName(field.code)),
      ...missing.names.map((name) => fieldName(name, locale)),
      ...(missing.hiddenCount > 0 ? [t('fill.more', { count: missing.hiddenCount })] : []),
    ].join(', ')
}

/**
 * Поля ввода обязательных полей с подписью и текстом ошибки у каждого. Поля групп «только
 * чтение» (`readOnly`) — без правки, строкой с их названиями: заполнить их может тот, у кого
 * есть право их менять.
 */
export function RequiredFieldInputs({
  fields,
  readOnly = [],
  drafts,
  onDraft,
  problems,
  members,
  values = {},
  autoFocus = false,
  optional = false,
}: {
  fields: readonly FieldDefinitionSummary[]
  readOnly?: readonly FieldDefinitionSummary[]
  drafts: Readonly<Record<string, FieldDraft>>
  onDraft: (code: string, draft: FieldDraft) => void
  problems: Readonly<Record<string, RequiredFieldProblem>>
  members: readonly FieldMember[]
  values?: CustomValues
  /** Фокус на первое поле (форма заполнения); в форме создания — нет. */
  autoFocus?: boolean
  /** Поля можно оставить пустыми: подпись без «*» (окно «Нова угода», тикет crm-deals/31). */
  optional?: boolean
}) {
  const { t } = useTranslation('custom-fields')
  const locale = useFieldLocale()
  return (
    <>
      {fields.map((field, index) => {
        const label = fieldName(field, locale)
        const problem = problems[field.code]
        return (
          <Field
            key={field.id}
            label={optional ? label : t('fill.label', { field: label })}
            error={
              problem === undefined
                ? undefined
                : problem === 'required'
                  ? t('fill.required')
                  : t(`problems.${problemKey(field.type, problem)}`)
            }
          >
            <FieldEditor
              field={field}
              label={label}
              draft={drafts[field.code] ?? ''}
              onDraft={(draft) => onDraft(field.code, draft)}
              value={values[field.code]}
              members={members}
              invalid={problem !== undefined}
              autoFocus={autoFocus && index === 0}
            />
          </Field>
        )
      })}
      {readOnly.length > 0 && (
        <p className="ui-notice">
          {t('fill.readOnly', {
            fields: readOnly.map((field) => fieldName(field, locale)).join(', '),
          })}
        </p>
      )}
    </>
  )
}

/**
 * Форма заполнения полей из ответа 422 (`missing`). `fields` — описания полей сущности, которые
 * пользователь видит: по ним — редакторы. Поле из ответа без описания (описания устарели), поля
 * групп «только чтение» (по `permissions`) и поля скрытых от роли групп заполнить здесь нельзя —
 * о них только строка; их значения форма не отправляет. Системные поля отдаются отдельно, `fill`;
 * `deal` и `userId` нужны им. Повтору отказали с другим списком (новый `missing`) — форма та же:
 * введённое на месте, новые поля добавлены (mergeMissing). Другое действие — другой `key`.
 */
export function RequiredFieldsDialog({
  projectId,
  title,
  missing: refused,
  fields,
  values = {},
  deal,
  permissions,
  members,
  userId,
  busy,
  error,
  onCancel,
  onSubmit,
}: {
  projectId: string
  title: string
  missing: RequiredFieldsMissing
  fields: readonly FieldDefinitionSummary[]
  values?: CustomValues
  deal: FilledDeal
  /** Права роли в проекте: доступ к группам полей; null — ещё не загружены. */
  permissions: RolePermissions | null
  members: readonly FieldMember[]
  /** Кто заполняет: без права «передача сделок» ответственным ставится только он сам. */
  userId: string
  busy?: boolean
  /** Отказ повторного запроса, кроме обязательных полей. */
  error?: string | null
  onCancel: () => void
  /** Значения и попытка формы: запрос уходит через неё (fill-attempt.ts). */
  onSubmit: (values: FilledValues, attempt: FillAttempt) => void
}) {
  const { t } = useTranslation('custom-fields')
  const locale = useFieldLocale()
  const formId = useId()
  const attempt = useFillAttempt()
  const describe = (codes: readonly string[]) =>
    splitByAccess(
      codes.flatMap((code) => fields.filter((f) => f.code === code)),
      permissions,
    )
  // Последний отказ и всё, о чём форма уже спрашивала: обновляются при отрисовке, а не эффектом, —
  // ни одного кадра без введённого.
  const [asked, setAsked] = useState({ refused, missing: refused })
  let { missing } = asked
  if (asked.refused !== refused) {
    const editable = describe(missing.fields).editable.map((field) => field.code)
    missing = mergeMissing(missing, refused, editable)
    setAsked({ refused, missing })
  }
  const { editable: shown, readOnly } = describe(missing.fields)
  const unknown = missing.names.filter((name) => !fields.some((f) => f.code === name.code))
  // Описания полей могут прийти позже формы: черновика поля нет — он из значения записи.
  const [edited, setEdited] = useState<Record<string, FieldDraft>>({})
  const drafts = { ...requiredDrafts(shown, values), ...edited }
  const [problems, setProblems] = useState<Record<string, RequiredFieldProblem>>({})
  const system = useSystemFieldsForm({
    projectId,
    missing: missing.system ?? [],
    deal,
    permissions,
    members,
    userId,
  })

  function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    // Обе части — сразу: ошибки видны у всех полей, а не по очереди.
    const collected = collectRequired(shown, drafts, values)
    const fill = system.collect()
    setProblems(collected.ok ? {} : collected.problems)
    if (!collected.ok || fill === null) return
    onSubmit({ custom: collected.custom, ...(system.fillable ? { fill } : {}) }, attempt)
  }

  return (
    <Dialog
      open
      onClose={onCancel}
      title={title}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel}>
            {t('cancel')}
          </Button>
          {(shown.length > 0 || system.fillable) && (
            <Button variant="primary" type="submit" form={formId} busy={busy ?? false}>
              {t('save')}
            </Button>
          )}
        </>
      }
    >
      <form id={formId} className="custom-fields__fill" onSubmit={submit} noValidate>
        <p>{t('fill.intro')}</p>
        {system.inputs}
        <RequiredFieldInputs
          fields={shown}
          readOnly={readOnly}
          drafts={drafts}
          onDraft={(code, draft) => setEdited((current) => ({ ...current, [code]: draft }))}
          problems={problems}
          members={members}
          values={values}
          autoFocus={!system.fillable}
        />
        {unknown.length > 0 && (
          <p className="ui-notice">
            {t('fill.reload', {
              fields: unknown.map((name) => fieldName(name, locale)).join(', '),
            })}
          </p>
        )}
        {missing.hiddenCount > 0 && (
          <p className="ui-notice">{t('fill.hidden', { count: missing.hiddenCount })}</p>
        )}
        {error && (
          <p className="ui-notice" role="alert">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  )
}
