import type { RolePermissions } from '@alpi/shared'
import type { ReactNode } from 'react'
import type { TimelineApi, TimelineEntity } from './timeline-api.ts'

// Блок «Фокус» карточки сделки, контакта и организации (тикет crm-tasks/06): над историей ленты —
// невыполненные задачи записи в охвате чтения задач, по времени начала.

export interface FocusProps {
  api: TimelineApi
  projectId: string
  entity: TimelineEntity
  id: string
  currentUserId: string
  /** Права роли: без «задачи: смотреть» блока нет; создать, изменить, удалить — по праву. */
  permissions: RolePermissions
}

export function Focus(_props: FocusProps): ReactNode {
  return null
}
