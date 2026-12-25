import { useQuery } from '@tanstack/react-query'
import { contactName } from '../../components/contact-form/contact-form.tsx'
import { contactHint } from '../../components/phone-field/contact-hint.tsx'
import { projectQueryKey } from '../../components/project-switcher/current-project.tsx'
import type { ComboboxOption } from '../../ui/combobox.tsx'
import { useSearchReady } from '../../use-settled.ts'
import type { ContactOption, DealsApi } from './deals-api.ts'

/**
 * Поиск контакта `search` в окне «Нова угода»: основной контакт и участники — по одним правилам и из
 * одного кэша. `enabled: false` — искать незачем: контакт уже выбран или вводят нового.
 */
export function useContactSearch({
  api,
  projectId,
  search,
  enabled = true,
}: {
  api: Pick<DealsApi, 'searchContacts'>
  projectId: string
  search: string
  enabled?: boolean
}) {
  const text = search.trim()
  const ready = useSearchReady(text)
  const { data, isSuccess } = useQuery({
    queryKey: projectQueryKey(projectId, 'deals', 'contact-search', text),
    queryFn: () => api.searchContacts(projectId, text),
    enabled: enabled && ready && text.length >= 2,
    retry: false,
  })
  return {
    found: data ?? [],
    /** Ответ есть: пустой список — «ничего не нашлось». */
    answered: isSuccess,
    option: (contact: ContactOption): ComboboxOption => ({
      id: contact.id,
      label: contactName(contact),
      hint: contactHint(contact, text),
    }),
  }
}
