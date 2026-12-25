import { can, type RolePermissions } from '@alpi/shared'
import type { Task } from './tasks-api.ts'

/** Охват записи задач без состава команд: «команда» — как «все», лишнее отклонит сервер. */
export function taskRight(
  permissions: RolePermissions,
  action: 'edit' | 'delete',
  task: Pick<Task, 'ownerId'>,
  currentUserId: string,
): boolean {
  // shortcut: охват «команда» не проверяется (клиент не знает состава команд), переделать,
  // когда API скажет, можно ли менять задачу; до тех пор лишнее отклоняет сервер ответом 403.
  const scope = permissions.scopes.tasks.write
  return can(permissions, 'tasks', action) && (scope !== 'own' || task.ownerId === currentUserId)
}
