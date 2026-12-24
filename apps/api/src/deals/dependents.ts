import { can } from '@alpi/shared'
import { sql } from 'kysely'
import { type ChangeAuthor, recordChanges } from '../change-log/record.ts'
import { contactChains } from '../contacts/chains.ts'
import {
  type ContactDependents,
  DEALS_CHOICES,
  type DealsChoice,
  type DependentsActor,
} from '../contacts/dependents.ts'
import { holdsLeft, resolveLeft } from '../pipedrive-sync/left-records.ts'
import { OUT_OF_TRASH, trashedBy } from '../trash/mark.ts'
import { dealAllowed } from './scope.ts'

// Сделки, где удаляемый контакт основной (тикет crm-deals/20). Что с ними станет, выбирает
// пользователь: остаются без контакта (`keep`) или уходят в корзину вместе с ним (`trash`) — с той
// же отметкой deleted_at. Восстановление контакта возвращает удалённые вместе с ним (решено без
// владельца — подтвердить), а оставленным — его самого: какой контакт был, помнит
// `deal.trashed_contact_id`. Сделке уже поставили другой контакт — он остаётся. Сделки, удалённые в
// корзину раньше и отдельно, остаются в корзине.
// Прежнее «сделки удаляются только вместе с контактом» (ответ владельца, пункт 35) — отменено
// 2026-12-24, 13.0.5, тикет crm-deals/20.
//
// С каждой сделкой пользователь делает то же, что сделал бы с ней сам, иначе отказ без изменений
// (контакт остаётся, где был): удалить в корзину — право «сделки: удалять», оставить без контакта
// — «сделки: изменять», и в обоих случаях сделка в охвате изменения; восстановить — сделка в охвате
// изменения (право «корзина: изменять» проверил маршрут контакта).
//
// Окончательное удаление контакта сделок не удаляет: где он основной (удалённые вместе с ним,
// слитые), сделка остаётся без контакта, где участник — он убирается; то и другое — с записью в
// историю сделки (каскад внешнего ключа убрал бы его без следа). Прежнее «окончательное удаление
// контакта стирает его сделки» — отменено 2026-12-24, 13.0.5, тикет crm-deals/20.
//
// Сделки, слитые с другими (тикет crm-intake/02), скрыты: в корзину с контактом не уходят, из неё
// не возвращаются и контакт сохраняют, пока его не удалят окончательно. Скрытая, которая помнит
// контакт, получает его при восстановлении молча — откат слияния вернёт её с ним: права на неё не
// спрашиваются, и в счёт она не идёт.

const iso = (value: Date | string) => new Date(value).toISOString()

/**
 * Сделки `ids`, уже заблокированные, остаются без контакта `contactId` — с записью в историю каждой.
 * `remember` — запомнить контакт: он в корзине, и восстановление вернёт его. Общее для корзины,
 * окончательного удаления и фоновой очистки (trash/purgers.ts, CONTACT_PURGER). Время копии с
 * открытой CRM_RECORDS_LEFT прежнее: с новым она стала бы новее Pipedrive, и вернувшаяся в проект
 * сделка в неё не записалась бы (тикет crm-pipedrive-sync/42).
 */
export async function detachContact(
  actor: ChangeAuthor,
  contactId: string,
  ids: readonly string[],
  { remember = false }: { remember?: boolean } = {},
): Promise<void> {
  if (ids.length === 0) return
  await actor.db
    .updateTable('deal')
    .set({
      primary_contact_id: null,
      trashed_contact_id: remember ? contactId : null,
      updated_at: sql`case when ${holdsLeft} then deal.updated_at else now() end`,
    })
    .where('id', 'in', [...ids])
    .execute()
  for (const id of ids) {
    await recordChanges(actor, { type: 'deal', id }, [
      { field: 'primaryContactId', before: contactId, after: null },
    ])
  }
}

/** От чего зависит, вправе ли пользователь менять сделку. */
interface ScopedDeal {
  owner_id: string | null
  pipeline_id: string
}

/** Сделку пользователь меняет сам: она в охвате чтения и изменения. */
function writable(actor: DependentsActor, deal: ScopedDeal): boolean {
  const { read, write } = actor.permissions.scopes.deals
  return dealAllowed(deal, read, actor.viewer) && dealAllowed(deal, write, actor.viewer)
}

/**
 * Пользователь сам удалил бы каждую из сделок: право «сделки: удалять» и охват изменения. Общее для
 * удаления контакта и отката слияния, который кладёт сделки контакта в корзину (merge/contacts.ts).
 */
export function deletable(actor: DependentsActor, deals: readonly ScopedDeal[]) {
  return can(actor.permissions, 'deals', 'delete') && deals.every((d) => writable(actor, d))
}

/** Что пользователь вправе сделать с каждой из сделок удаляемого контакта; сделок нет — любое. */
function dealsChoices(
  actor: DependentsActor,
  deals: readonly ScopedDeal[],
): readonly DealsChoice[] {
  if (deals.length === 0) return DEALS_CHOICES
  const editable = can(actor.permissions, 'deals', 'edit') && deals.every((d) => writable(actor, d))
  return [
    ...(editable ? ['keep' as const] : []),
    ...(deletable(actor, deals) ? ['trash' as const] : []),
  ]
}

/** Участники сделки — как в ответе API (store.ts, dealViews): для истории «было → стало». */
async function participantsOf(actor: DependentsActor, dealId: string) {
  const rows = await actor.db
    .selectFrom('deal_participant')
    .select(['contact_id', 'role'])
    .where('deal_id', '=', dealId)
    .orderBy('created_at')
    .orderBy('contact_id')
    .execute()
  return rows.map((p) => ({ contactId: p.contact_id, role: p.role }))
}

/**
 * Восстановленный контакт `contactId` — снова основной в сделках, которые его помнят, кроме тех, где
 * уже другой основной или сам он теперь участник (после слияния сделок): там только стирается
 * память. Сделки заблокированы вызывающим; возвращает, скольким видимым контакт вернулся: скрытые
 * слиянием и лежащие в корзине (удалены потом отдельно, тикет crm-deals/27) в счёт не идут.
 */
async function giveContactBack(actor: DependentsActor, contactId: string): Promise<number> {
  const back = await actor.db
    .updateTable('deal')
    .set({ primary_contact_id: contactId, updated_at: sql`now()` })
    .where('trashed_contact_id', '=', contactId)
    .where('primary_contact_id', 'is', null)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('deal_participant as p')
            .select('p.id')
            .whereRef('p.deal_id', '=', 'deal.id')
            .where('p.contact_id', '=', contactId),
        ),
      ),
    )
    .returning(['id', 'merged_into_id', 'deleted_at'])
    .execute()
  for (const { id } of back) {
    await recordChanges(actor, { type: 'deal', id }, [
      { field: 'primaryContactId', before: null, after: contactId },
    ])
  }
  await actor.db
    .updateTable('deal')
    .set({ trashed_contact_id: null })
    .where('trashed_contact_id', '=', contactId)
    .execute()
  return back.filter((deal) => deal.merged_into_id === null && deal.deleted_at === null).length
}

export const DEAL_CONTACT_DEPENDENTS: ContactDependents = {
  async pending(actor, contactId) {
    // Сделки блокируются по id — как на всех путях, что блокируют несколько сделок (restore,
    // purge): в другом порядке одновременное «стереть» контакта-участника этих сделок дало бы
    // взаимоблокировку. Список для ответа 409 — по времени создания, следующим запросом.
    await actor.db
      .selectFrom('deal')
      .select('id')
      .where('primary_contact_id', '=', contactId)
      .where('deleted_at', 'is', null)
      .where('merged_into_id', 'is', null)
      .orderBy('id')
      .forUpdate()
      .execute()
    const rows = await actor.db
      .selectFrom('deal')
      .select(['id', 'title', 'owner_id', 'pipeline_id'])
      .where('primary_contact_id', '=', contactId)
      .where('deleted_at', 'is', null)
      .where('merged_into_id', 'is', null)
      .orderBy('created_at')
      .orderBy('id')
      .execute()
    const choices = dealsChoices(actor, rows)
    if (choices.length === 0) return { records: [], choices }
    return {
      records: rows.map((r) => ({ type: 'deal' as const, id: r.id, title: r.title })),
      choices,
    }
  },

  async trash(actor, contactId) {
    const trashed = await actor.db
      .updateTable('deal')
      .set({
        deleted_at: sql`(select c.deleted_at from contact c where c.id = ${contactId})`,
        ...trashedBy(actor),
      })
      .where('primary_contact_id', '=', contactId)
      .where('deleted_at', 'is', null)
      .where('merged_into_id', 'is', null)
      .returning(['id', 'deleted_at'])
      .execute()
    for (const deal of trashed) {
      await recordChanges(actor, { type: 'deal', id: deal.id }, [
        { field: 'deletedAt', before: null, after: deal.deleted_at && iso(deal.deleted_at) },
      ])
    }
  },

  async keep(actor, contactId, dealIds) {
    await detachContact(actor, contactId, dealIds, { remember: true })
  },

  async restore(actor, contactId) {
    // Удалена вместе с контактом — отметка та же; у удалённой отдельно она своя.
    const removedTogether = sql<boolean>`(
      deal.primary_contact_id = ${contactId} and deal.merged_into_id is null
      and deal.deleted_at = (select c.deleted_at from contact c where c.id = ${contactId})
    )`
    // Удалённые вместе с контактом и помнящие его — одним запросом по id: порядок блокировок.
    const deals = await actor.db
      .selectFrom('deal')
      .select([
        'id',
        'deleted_at',
        'owner_id',
        'pipeline_id',
        'primary_contact_id',
        'merged_into_id',
      ])
      .select(removedTogether.as('together'))
      .where((eb) => eb.or([eb('trashed_contact_id', '=', contactId), removedTogether]))
      .orderBy('id')
      .forUpdate()
      .execute()
    if (deals.length === 0) return { refusal: null, returned: 0 }
    const together = deals.filter((d) => d.together)
    // Сделка, где уже есть основной контакт, и скрытая слиянием для пользователя не меняются: их
    // охват не нужен.
    const waiting = deals.filter((d) => d.primary_contact_id === null && d.merged_into_id === null)
    if (![...together, ...waiting].every((d) => writable(actor, d))) {
      return { refusal: { code: 'PERMISSION_DENIED' } }
    }
    if (together.length > 0) {
      const ids = together.map((d) => d.id)
      // Открытая сделка в корзине держит свой этап (pipelines/stage-deals.ts), так что этот
      // отказ — на случай данных, записанных в обход API: открытой на удалённом этапе сделка
      // не встанет (триггер deal_stage_live), и лучше 409, чем 500.
      const blocked = await actor.db
        .selectFrom('deal as d')
        .innerJoin('stage as s', 's.id', 'd.stage_id')
        .select('d.id')
        .where('d.id', 'in', ids)
        .where('d.status', '=', 'open')
        .where('s.deleted_at', 'is not', null)
        .orderBy('d.id')
        .limit(1)
        .executeTakeFirst()
      if (blocked) return { refusal: { code: 'STAGE_DELETED', dealId: blocked.id } }
      await actor.db
        .updateTable('deal')
        .set({ ...OUT_OF_TRASH, updated_at: sql`now()` })
        .where('id', 'in', ids)
        .execute()
      await resolveLeft(actor.db, ids)
      for (const deal of together) {
        await recordChanges(actor, { type: 'deal', id: deal.id }, [
          { field: 'deletedAt', before: deal.deleted_at && iso(deal.deleted_at), after: null },
        ])
      }
    }
    return { refusal: null, returned: await giveContactBack(actor, contactId) }
  },

  async purge(actor, contactId) {
    // Слитые в контакт стираются вместе с ним (purge_from_trash): со сделок снимаются и они, тем же
    // правилом, что в ночной очистке (trash/purgers.ts; тикет crm-deals/27). Цепочка заблокирована
    // вызывающим (contacts/contacts.ts, purgeContact).
    const chain = (await contactChains(actor.db, [contactId])).get(contactId.toLowerCase()) ?? [
      contactId,
    ]
    // Все сделки этих контактов — где они основные, где участники и что их помнят (память очистит
    // внешний ключ) — блокируются одним запросом по id, до первого изменения: двумя заходами два
    // одновременных «стереть» контактов, участников сделок друг друга, взяли бы сделки в разном
    // порядке — взаимоблокировка.
    await actor.db
      .selectFrom('deal')
      .select('id')
      .where((eb) =>
        eb.or([
          eb('primary_contact_id', 'in', chain),
          eb('trashed_contact_id', 'in', chain),
          eb.exists(
            eb
              .selectFrom('deal_participant as p')
              .select('p.id')
              .whereRef('p.deal_id', '=', 'deal.id')
              .where('p.contact_id', 'in', chain),
          ),
        ]),
      )
      .orderBy('id')
      .forUpdate()
      .execute()
    const deals = await actor.db
      .selectFrom('deal')
      .select(['id', 'owner_id', 'pipeline_id', 'primary_contact_id'])
      .where('primary_contact_id', 'in', chain)
      .orderBy('id')
      .execute()
    // Хватает права на любой из двух исходов: до тикета crm-deals/20 здесь спрашивали «удалять».
    if (dealsChoices(actor, deals).length === 0) return { code: 'PERMISSION_DENIED' }
    for (const id of chain) {
      await detachContact(
        actor,
        id,
        deals.filter((d) => d.primary_contact_id === id).map((d) => d.id),
      )
    }
    // Сделки, где эти контакты участники: строки сделок блокируются (как при изменении участников в
    // deals.ts), чтобы «было» в истории не устарело до записи.
    const involved = await actor.db
      .selectFrom('deal')
      .select('id')
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('deal_participant as p')
            .select('p.id')
            .whereRef('p.deal_id', '=', 'deal.id')
            .where('p.contact_id', 'in', chain),
        ),
      )
      .orderBy('id')
      .forUpdate()
      .execute()
    for (const { id } of involved) {
      const before = await participantsOf(actor, id)
      await actor.db
        .deleteFrom('deal_participant')
        .where('deal_id', '=', id)
        .where('contact_id', 'in', chain)
        .execute()
      const after = await participantsOf(actor, id)
      await recordChanges(actor, { type: 'deal', id }, [{ field: 'participants', before, after }])
    }
    return null
  },
}
