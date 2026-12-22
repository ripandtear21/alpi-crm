import { type FieldEntity, fieldName } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { fieldsQueryKey } from '../custom-fields/custom-field-groups.tsx'
import { useCustomFieldsApi } from '../custom-fields/custom-fields-api.tsx'
import { useFieldLocale } from '../custom-fields/field-editor.tsx'

/**
 * Название пользовательского поля по коду для окна слияния контактов и сделок (тикет
 * crm-pipedrive-look/70): из описаний полей проекта, вместе с архивными — тот же запрос, что у
 * карточки. Пока описания грузятся — «…»; null — описания нет (поле удалено или список не
 * пришёл), тогда окно показывает код.
 */
export function useCustomFieldName(
  projectId: string,
  entity: FieldEntity,
): (code: string) => string | null {
  const api = useCustomFieldsApi()
  const locale = useFieldLocale()
  const fields = useQuery({
    queryKey: fieldsQueryKey(projectId, entity),
    queryFn: () => api.fields(projectId, entity),
    retry: false,
  })
  return (code) => {
    if (fields.isPending) return '…'
    const field = fields.data?.find((item) => item.code === code)
    return field ? fieldName(field, locale) : null
  }
}
