import { type Database, withProject } from '@alpi/db'
import type { Kysely, Transaction } from 'kysely'
import type { Ctx } from '../contacts/http.ts'
import { loadApiKeyAccess, loadMemberAccess } from '../roles/access.ts'

/**
 * Порции выгрузки запроса `c`. `rootDb` — подключение ролью приложения: каждая порция читается в
 * своей транзакции проекта, потому что транзакция запроса закрывается, как только обработчик вернул
 * ответ, а файл ещё идёт. Поэтому доступ проверяется на каждой порции заново: человека отключили
 * или ключ отозвали посреди выгрузки — она обрывается (тикет crm-build/28).
 */
export function exportPortions(c: Ctx, rootDb: Kysely<Database>) {
  const projectId = c.get('projectId')
  const actor = c.get('actor')
  return <T>(read: (trx: Transaction<Database>) => Promise<T>): Promise<T> =>
    withProject(rootDb, projectId, async (trx) => {
      const access =
        actor.type === 'user'
          ? await loadMemberAccess(trx, actor.userId)
          : await loadApiKeyAccess(trx, actor.apiKeyId)
      if (!access) throw new Error('выгрузка: доступ к проекту закончился')
      return read(trx)
    })
}
