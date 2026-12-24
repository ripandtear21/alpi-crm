import { can, hasStandalone, type ProjectAccess } from '@alpi/shared'
import type { DealCard } from './deal-card-api.ts'

// Что пользователь может сделать с этой сделкой — чтобы не показывать кнопки без права
// (тикет crm-deals/13). Решает всё равно сервер (apps/api/src/deals/deals.ts): здесь только
// видимость кнопок. Те же права решают, какие ячейки строки правятся в списке сделок (тикет
// crm-pipedrive-look/17): строке списка хватает ответственного.

export interface DealRights {
  /** Менять поля, этап, статус, участников, товары, заметки и файлы. */
  edit: boolean
  /** Сменить ответственного: свою сделку — всегда, чужую — с правом «передача сделок». */
  transfer: boolean
  /**
   * Передать любому действующему участнику проекта, а не только людям в охвате: своя сделка
   * (тикет crm-pipedrive-look/78).
   */
  transferToAnyone: boolean
  /** Снять ответственного, вернуть сделку в общую очередь (право «передача сделок»). */
  release: boolean
  /** Взять сделку общей очереди в работу. */
  take: boolean
  /** Удалить сделку в корзину; удалить чужие заметки и файлы. */
  remove: boolean
  /**
   * Создать из сделки новую — копию («Дублювати») или допродажу (тикет crm-deals/32). Статус не
   * важен, менять исходную сделку не нужно: она не меняется.
   */
  copy: boolean
  /** «Перенести товари» в допродаже: товары новой сделки требуют права менять сделки. */
  copyProducts: boolean
}

export function dealRights(access: ProjectAccess, deal: Pick<DealCard, 'ownerId'>): DealRights {
  const { permissions, userId } = access
  const scope = permissions.scopes.deals.write
  // Сделку общей очереди меняет каждый с правом на сделки; свою — всегда.
  // shortcut: охват «команда» не проверяется, переделать, когда API скажет, в охвате ли запись.
  // Состава команд клиент не знает: при охвате «команда» кнопки видны у любой чужой сделки, а
  // лишнюю сервер отклонит ответом 403.
  const inScope = deal.ownerId === null || deal.ownerId === userId || scope !== 'own'
  const edit = can(permissions, 'deals', 'edit') && inScope
  const own = edit && deal.ownerId === userId
  const release = edit && hasStandalone(permissions, 'transfer_deals')
  return {
    edit,
    transfer: own || release,
    transferToAnyone: own,
    release,
    take: edit && deal.ownerId === null,
    remove: can(permissions, 'deals', 'delete') && inScope,
    copy: can(permissions, 'deals', 'create'),
    copyProducts: can(permissions, 'deals', 'create') && can(permissions, 'deals', 'edit'),
  }
}
