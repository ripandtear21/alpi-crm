import { can, type MemberSummary, type RolePermissions } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import type { FieldMember } from './field-editor.tsx'

// Люди проекта для карточек и форм (тикет crm-pipedrive-look/68): имена ответственных, выбор
// владельца и поле «користувач». Источник выбирает право роли, а не ответ 403:
// - с правом «користувачі і ролі: бачити» — `GET /members`: все участники, и отключённые;
// - без него — `GET /v1/deals/owners`: действующие участники в охвате чтения сделок, те же
//   люди, что у ячейки «Відповідальний» списка сделок. `/members` тогда не запрашивается;
// - без права смотреть и сделки — никого.
// Имя того, кого в списке нет (отключён или вне охвата), сервер отдаёт в строке списка записей,
// где он ответственный: оттуда его берёт useOwnerName.

/** Участник из `GET /v1/deals/owners`. */
export interface ProjectOwner {
  id: string
  name: string
}

/** Клиент API, который отдаёт людей проекта: карточка сделки и пользовательские поля. */
export interface MembersSource {
  /** Участники проекта — только с правом «користувачі і ролі: бачити», иначе 403. */
  members(projectId: string): Promise<MemberSummary[]>
  /** Кому можно передать сделку: действующие участники в охвате (`GET /v1/deals/owners`). */
  owners(projectId: string): Promise<ProjectOwner[]>
}

type Permissions = RolePermissions | null | undefined

/**
 * Люди проекта: null — списка нет (грузится, отказ, нет права); `settled` — ждать нечего. Сервер
 * отказал после ответа (право отняли) — прежний список тоже null; фоновый запрос без отказа его
 * не прячет.
 */
export interface ProjectMembers {
  members: FieldMember[] | null
  settled: boolean
}

const seesMembers = (permissions: Permissions) =>
  permissions != null && can(permissions, 'users_roles', 'view')

/** Действующие участники `owners` — людьми для выбора и для значений полей «користувач». */
export const membersOf = (owners: readonly ProjectOwner[]): FieldMember[] =>
  owners.map((owner) => ({ userId: owner.id, name: owner.name, disabled: false }))

/** Кому можно передать сделку — тот же список, что в ячейке «Відповідальний» списка сделок. */
export function useDealOwners(
  api: Pick<MembersSource, 'owners'>,
  projectId: string,
  enabled = true,
): ProjectMembers {
  const owners = useQuery({
    queryKey: projectQueryKey(projectId, 'deals', 'owners'),
    queryFn: () => api.owners(projectId),
    enabled,
    retry: false,
  })
  return {
    members: owners.isSuccess ? membersOf(owners.data) : null,
    settled: !owners.isPending,
  }
}

/**
 * Кому ответственный может передать свою сделку (тикет crm-pipedrive-look/78): все действующие
 * участники проекта. Отдельно от useDealOwners: тот список — ещё и фильтр «Власники» и имена.
 */
export function useTransferOwners(
  api: { transferOwners(projectId: string): Promise<ProjectOwner[]> },
  projectId: string,
  enabled: boolean,
): ProjectOwner[] | null {
  const owners = useQuery({
    queryKey: projectQueryKey(projectId, 'deal-transfer-owners'),
    queryFn: () => api.transferOwners(projectId),
    enabled,
    retry: false,
  })
  return enabled && owners.isSuccess ? owners.data : null
}

/** Все участники проекта. Нет права их видеть — запроса нет, список null. */
export function useAllMembers(
  api: Pick<MembersSource, 'members'>,
  projectId: string,
  permissions: Permissions,
  enabled = true,
): ProjectMembers {
  const allowed = seesMembers(permissions)
  const members = useQuery({
    // Тот же ключ, что у настроек «Користувачі»: ответ один и тот же.
    queryKey: projectQueryKey(projectId, 'members'),
    queryFn: () => api.members(projectId),
    enabled: enabled && allowed,
    retry: false,
  })
  if (!allowed) return { members: null, settled: permissions != null }
  return { members: members.isSuccess ? members.data : null, settled: !members.isPending }
}

/**
 * Люди проекта, которых роль вправе видеть. Нет `permissions` — права ещё не загружены: запросов
 * нет. `enabled: false` — список сейчас не нужен.
 */
export function useProjectMembers(
  api: MembersSource,
  projectId: string,
  permissions: Permissions,
  enabled = true,
): ProjectMembers {
  const scoped =
    permissions != null && !seesMembers(permissions) && can(permissions, 'deals', 'view')
  const all = useAllMembers(api, projectId, permissions, enabled)
  const owners = useDealOwners(api, projectId, enabled && scoped)
  return scoped ? owners : all
}

/**
 * Имя ответственного, которого нет среди известных людей. `load` берёт его из строки списка
 * записей (`ownerName`): сервер отдаёт её, только если такую запись пользователь видит. null —
 * имя уже известно, ещё грузится, его нет или сервер отказал; тогда карточка показывает нейтральную подпись.
 */
export function useOwnerName({
  projectId,
  entity,
  ownerId,
  userId,
  known,
  load,
}: {
  projectId: string
  entity: 'deals' | 'contacts' | 'organizations'
  ownerId: string | null
  /** Вошедший пользователь: его имя известно всегда. */
  userId: string
  known: ProjectMembers
  load: (ownerId: string) => Promise<string | null>
}): string | null {
  const unknown =
    ownerId !== null &&
    ownerId !== userId &&
    known.settled &&
    !known.members?.some((member) => member.userId === ownerId)
  const found = useQuery({
    queryKey: projectQueryKey(projectId, 'owner-name', entity, ownerId),
    queryFn: () => load(ownerId ?? ''),
    enabled: unknown,
    retry: false,
  })
  return found.isSuccess ? found.data : null
}
