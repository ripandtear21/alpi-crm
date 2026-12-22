import { can, hasPhoneOrEmail, NAMELESS, type RolePermissions } from '@alpi/shared'
import { type Query, useQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { contactName } from '../contact-form/contact-form.tsx'
import { projectQueryKey } from '../project-switcher/current-project.tsx'

// Название организации и имя контакта в строке истории (тикеты crm-pipedrive-look/70 и 75): в
// истории лежат id, название берётся запросом самой записи (`GET /v1/organizations/:id`,
// `GET /v1/contacts/:id`) — с правами того, кто смотрит. Запись в корзине, удалённая, слитая или
// закрытая — нейтральный текст строки; то же — пока этот экран не получил ответ: в кэше может
// лежать название, открытое раньше.
//
// Запрос уходит, только когда такая строка на экране, и один на запись: ответ (и отказ),
// полученный после открытия карточки, годится всем её строкам — и тем, что появились позже.

type RecordKind = 'organization' | 'contact'

interface Organization {
  name: string
}
interface Contact {
  firstName: string
  lastName: string | null
}

export interface RecordNameSource {
  /** Клиент карточки: контакта или сделки. */
  api: {
    organization(projectId: string, id: string): Promise<Organization>
    contact(projectId: string, id: string): Promise<Contact>
  }
  projectId: string
  /** Права роли; пока не пришли или права «бачити» нет — название не запрашивается. */
  permissions: RolePermissions | undefined
}

const SECTIONS = { organization: 'organizations', contact: 'contacts' } as const

/**
 * Название записи `id` в строке истории карточки; `hidden` — нейтральный текст. Вызывается
 * экраном карточки: «после открытия» считается от его появления.
 */
export function useRecordNames({
  api,
  projectId,
  permissions,
}: RecordNameSource): (kind: RecordKind, id: string, hidden: string) => ReactNode {
  const [openedAt] = useState(() => Date.now())
  return (kind, id, hidden) => (
    <RecordName
      kind={kind}
      id={id}
      hidden={hidden}
      api={api}
      projectId={projectId}
      canView={permissions !== undefined && can(permissions, SECTIONS[kind], 'view')}
      openedAt={openedAt}
    />
  )
}

function RecordName({
  kind,
  id,
  hidden,
  api,
  projectId,
  canView,
  openedAt,
}: Pick<RecordNameSource, 'api' | 'projectId'> & {
  kind: RecordKind
  id: string
  hidden: string
  canView: boolean
  openedAt: number
}) {
  /** Ответ или отказ получен после открытия карточки: заново не спрашиваем. */
  const answered = ({ state }: Query<Organization | Contact>) =>
    Math.max(state.dataUpdatedAt, state.errorUpdatedAt) > openedAt
  // Ключ — тот же, что у полей и карточек контакта и организации: ответ один и тот же.
  const record = useQuery<Organization | Contact>({
    queryKey: projectQueryKey(projectId, kind, id),
    queryFn: () => api[kind](projectId, id),
    enabled: canView,
    retry: false,
    refetchOnMount: (query) => (answered(query) ? false : 'always'),
    retryOnMount: (query) => !answered(query),
  })
  // isSuccess: после отказа (запись удалили) в data остаётся старый ответ.
  const known =
    canView && record.isSuccess && (record.isFetchedAfterMount || record.dataUpdatedAt > openedAt)
  return known ? nameOf(record.data) : hidden
}

/** Имя контакта с телефоном или email — «Без імені», как в названиях сделок (crm-integrations-api/21). */
function nameOf(record: Organization | Contact): string {
  if ('name' in record) return record.name
  const name = contactName(record)
  return hasPhoneOrEmail(name) ? NAMELESS : name
}
