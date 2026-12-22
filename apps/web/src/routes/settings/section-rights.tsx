import {
  type Action,
  can,
  hasStandalone,
  type ProjectAccess,
  type Resource,
  type RolePermissions,
  type StandalonePermission,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { projectQueryKey } from '../../components/project-switcher/current-project.tsx'

// Права пользователя для экранов настроек (тикет crm-pipedrive-look/72): какие плитки показать и
// какие кнопки есть в разделе. Источник — `GET /project/access`. Пока ответа нет или запрос
// отказал, не разрешено ничего: закрытое не мелькает. Каждый запрос всё равно проверяет сервер.

/** Какие изменения раздела разрешены — по ним экран показывает формы и кнопки. */
export interface AllowedActions {
  create: boolean
  edit: boolean
  delete: boolean
}

export interface SectionRights {
  /** Ответа ещё нет. */
  pending: boolean
  /** Запрос прав отказал, и прежнего ответа нет. */
  failed: boolean
  isAdmin: boolean
  userId: string | null
  /** Права роли; null — ответа ещё нет или запрос отказал. */
  permissions: RolePermissions | null
  can(resource: Resource, action: Action): boolean
  actions(resource: Resource): AllowedActions
  has(permission: StandalonePermission): boolean
}

export function useSectionRights(
  projectId: string,
  access: (projectId: string) => Promise<ProjectAccess>,
): SectionRights {
  // Ключ общий со всеми экранами проекта: ответ один и тот же.
  const { data, isPending } = useQuery({
    queryKey: projectQueryKey(projectId, 'access'),
    queryFn: () => access(projectId),
    retry: false,
    enabled: projectId !== '',
  })
  const allowed = (resource: Resource, action: Action) =>
    data !== undefined && can(data.permissions, resource, action)
  return {
    pending: isPending,
    failed: !isPending && data === undefined,
    isAdmin: data?.isAdmin === true,
    userId: data?.userId ?? null,
    permissions: data?.permissions ?? null,
    can: allowed,
    actions: (resource) => ({
      create: allowed(resource, 'create'),
      edit: allowed(resource, 'edit'),
      delete: allowed(resource, 'delete'),
    }),
    has: (permission) => data !== undefined && hasStandalone(data.permissions, permission),
  }
}

/** Права не пришли: без сообщения администратор не понял бы, куда делись разделы и кнопки. */
export function RightsFailed({ rights }: { rights: SectionRights }) {
  const { t } = useTranslation('settings')
  if (!rights.failed) return null
  return (
    <p className="ui-notice" role="alert">
      {t('rightsFailed')}
    </p>
  )
}
