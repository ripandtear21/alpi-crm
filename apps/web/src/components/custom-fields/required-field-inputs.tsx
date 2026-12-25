import { type FieldDefinitionSummary, fieldName } from '@alpi/shared'
import { useTranslation } from 'react-i18next'
import { Field } from '../../ui/field.tsx'
import type { CustomValues } from './custom-fields-api.tsx'
import { FieldEditor, type FieldMember, useFieldLocale } from './field-editor.tsx'
import { type FieldDraft, problemKey } from './field-values.ts'
import type { RequiredFieldProblem } from './required-fields.ts'

/**
 * Поля ввода обязательных полей с подписью и текстом ошибки у каждого. Поля групп «только
 * чтение» (`readOnly`) — без правки, строкой с их названиями: заполнить их может тот, у кого
 * есть право их менять.
 */
export function RequiredFieldInputs({
  projectId,
  fields,
  readOnly = [],
  drafts,
  onDraft,
  problems,
  members,
  values = {},
  autoFocus = false,
  optional = false,
  labelOf = (name) => name,
}: {
  projectId: string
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
  /** Подпись по названию поля: чьё оно, если запись не сделка (тикет crm-fields/12). */
  labelOf?: (name: string) => string
}) {
  const { t } = useTranslation('custom-fields')
  const locale = useFieldLocale()
  return (
    <>
      {fields.map((field, index) => {
        const label = labelOf(fieldName(field, locale))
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
              projectId={projectId}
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
