import type { RolePermissions } from '@alpi/shared'
import type { ChangeAuthor } from '../change-log/record.ts'
import type { Viewer } from '../roles/scope.ts'

// Что станет со сделками контакта, где он основной, при его удалении (тикет crm-deals/20): они
// остаются без контакта (`keep`) или уходят в корзину вместе с ним (`trash`) — выбирает
// пользователь. Прежнее «контакт удаляется только вместе со сделками» (ответ владельца, пункт
// 35) — отменено 2026-12-24, 13.0.5, тикет crm-deals/20.
// Реализация — apps/api/src/deals/dependents.ts, передаётся в createApp({ contactDependents }).
//
// Каждая функция вызывается в транзакции проекта того же запроса (`actor.db`): ошибка
// откатывает и действие с самим контактом (ответ 500).

/** Что станет со сделками удаляемого контакта: остаются без контакта или уходят вместе с ним. */
export const DEALS_CHOICES = ['keep', 'trash'] as const
export type DealsChoice = (typeof DEALS_CHOICES)[number]

/** Сделка, где удаляемый контакт основной. */
export interface DependentRecord {
  type: 'deal'
  id: string
  title: string
}

/**
 * Почему с зависимыми записями нельзя сделать то же, что с контактом: открытая сделка стоит
 * на удалённом этапе (`STAGE_DELETED`) или среди записей есть такие, которые пользователь сам
 * восстановить или удалить не может (`PERMISSION_DENIED`, без их данных).
 */
export type DependentRefusal =
  | { code: 'STAGE_DELETED'; dealId: string }
  | { code: 'PERMISSION_DENIED' }

/** Кто удаляет контакт: его права и охват решают, может ли он удалить и зависимые записи. */
export interface DependentsActor extends ChangeAuthor {
  permissions: RolePermissions
  viewer: Viewer
}

export interface ContactDependents {
  /**
   * Сделки контакта `contactId`, о которых спрашивает удаление, и `choices` — что пользователь
   * вправе с ними сделать. Среди сделок есть недоступная ему — вариантов нет и список пустой:
   * удаление контакта запрещено, чужие сделки не раскрываются.
   */
  pending(
    actor: DependentsActor,
    contactId: string,
  ): Promise<{ records: DependentRecord[]; choices: readonly DealsChoice[] }>
  /**
   * Контакт `contactId` только что ушёл в корзину с отметкой `deletedAt`. Зависимые записи
   * уходят в корзину с той же отметкой — по ней restore найдёт их.
   */
  trash(actor: ChangeAuthor, contactId: string, deletedAt: Date): Promise<void>
  /**
   * Контакт `contactId` только что ушёл в корзину, его сделки `dealIds` (из pending той же
   * транзакции, уже заблокированы) остаются — без контакта: restore вернёт его им.
   */
  keep(actor: ChangeAuthor, contactId: string, dealIds: readonly string[]): Promise<void>
  /**
   * Контакт `contactId` ещё в корзине и сейчас будет восстановлен: восстанавливаются записи,
   * удалённые вместе с ним, — с той же отметкой deleted_at (решение эпика — подтвердить), а
   * оставленным без него контакт возвращается (`returned` — скольким, без скрытых слиянием и
   * лежащих в корзине). Не восстановить запись (в том числе нет прав или охвата на неё) — отказ без
   * изменений: тогда и контакт остаётся в корзине.
   */
  restore(
    actor: DependentsActor,
    contactId: string,
  ): Promise<{ refusal: DependentRefusal } | { refusal: null; returned: number }>
  /**
   * Контакт сейчас будет удалён окончательно: из зависимых записей он убирается, сами они
   * остаются. Нет прав или охвата хотя бы на одну — отказ без изменений, контакт остаётся в
   * корзине.
   */
  purge(actor: DependentsActor, contactId: string): Promise<DependentRefusal | null>
}

/** Сделок у контакта нет: для тестов точки расширения. */
export const NO_CONTACT_DEPENDENTS: ContactDependents = {
  async pending() {
    return { records: [], choices: DEALS_CHOICES }
  },
  async trash() {},
  async keep() {},
  async restore() {
    return { refusal: null, returned: 0 }
  },
  async purge() {
    return null
  },
}
