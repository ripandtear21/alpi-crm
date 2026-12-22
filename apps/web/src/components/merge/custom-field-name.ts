import { type FieldEntity, fieldName } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { fieldsQueryKey } from '../custom-fields/custom-field-groups.tsx'
import { useCustomFieldsApi } from '../custom-fields/custom-fields-api.tsx'
import { useFieldLocale } from '../custom-fields/field-editor.tsx'

/**
 * Название пользовательского поля по коду для окна слияния контактов и сделок (тикет
 * crm-pipedrive-look/70) и итога отмены (тикет 75): из описаний полей проекта, вместе с архивными
 * — тот же запрос, что у карточки. Пока окно не получило ответ — «…», прежний список из кэша не в
 * счёт: поле могли удалить или закрыть. null — описания нет (поле удалено или список не пришёл),
 * тогда окно показывает код. `enabled: false` — своих полей в окне нет, запроса тоже.
 */
export function useCustomFieldName(
  projectId: string,
  entity: FieldEntity,
  { enabled = true }: { enabled?: boolean } = {},
): (code: string) => string | null {
  const api = useCustomFieldsApi()
  const locale = useFieldLocale()
  const fields = useQuery({
    queryKey: fieldsQueryKey(projectId, entity),
    queryFn: () => api.fields(projectId, entity),
    enabled,
    retry: false,
    refetchOnMount: 'always',
  })
  return (code) => {
    if (!fields.isFetchedAfterMount) return '…'
    // После отказа в data остаётся прежний список.
    const field = fields.isSuccess ? fields.data.find((item) => item.code === code) : undefined
    return field ? fieldName(field, locale) : null
  }
}
