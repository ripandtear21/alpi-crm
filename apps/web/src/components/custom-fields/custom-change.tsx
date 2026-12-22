import { type FieldEntity, fieldName, type RolePermissions } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { PhoneNumber } from '../../ui/phone-number.tsx'
import type { TimelineItem } from '../timeline/timeline-api.ts'
import { fieldsQueryKey } from './custom-field-groups.tsx'
import { useCustomFieldsApi } from './custom-fields-api.tsx'
import { useFieldLocale, useFormatFieldValue } from './field-editor.tsx'
import { useProjectMembers } from './project-members.ts'

// Изменение пользовательского поля в ленте записи (тикет crm-fields/06): строка change_log с
// полем `custom.<код>` (apps/api/src/fields/values.ts) показывается как остальные «було → стало»
// — с текущим названием поля и названиями вариантов (у вариантов в истории лежат id). Описания
// полей — вместе с архивными: их изменения в ленте остаются.

type Change = NonNullable<TimelineItem['change']>

/** Префикс поля строки истории у пользовательских полей. */
export const CUSTOM_CHANGE_PREFIX = 'custom.'

/**
 * Описание изменения пользовательского поля; не пользовательское поле или описания поля нет
 * (ещё грузится, удалено) — null, и лента показывает строку по-своему. `permissions` — права
 * роли: от них зависит источник имён поля «користувач» (project-members.ts).
 */
export function useDescribeCustomChange(
  projectId: string,
  entity: FieldEntity,
  permissions: RolePermissions | undefined,
): (change: Change) => ReactNode | null {
  const api = useCustomFieldsApi()
  const locale = useFieldLocale()
  const format = useFormatFieldValue()
  const fields = useQuery({
    queryKey: fieldsQueryKey(projectId, entity),
    queryFn: () => api.fields(projectId, entity),
    retry: false,
  })
  const { members } = useProjectMembers(
    api,
    projectId,
    permissions,
    (fields.data ?? []).some((field) => field.type === 'user'),
  )

  return (change) => {
    if (!change.field.startsWith(CUSTOM_CHANGE_PREFIX)) return null
    const code = change.field.slice(CUSTOM_CHANGE_PREFIX.length)
    const field = fields.data?.find((item) => item.code === code)
    if (!field) return null
    const shown = (value: unknown) =>
      field.type === 'phone' && typeof value === 'string' && value !== '' ? (
        <PhoneNumber value={value} />
      ) : (
        format(field, value, members)
      )
    return (
      <>
        {fieldName(field, locale)}: <b>{shown(change.before)}</b> → <b>{shown(change.after)}</b>
      </>
    )
  }
}
