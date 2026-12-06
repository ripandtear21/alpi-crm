import { sql } from 'kysely'
import type { LabelsPlan } from './labels-plan.ts'
import { ensure, SEED_SOURCE, type Trx } from './store.ts'

// Запись меток сделок плана (labels-plan.ts, тикет crm-pipedrive-look/43) служебной ролью —
// внутри транзакции writeProject (store.ts), после сделок; сброс — внутри транзакции
// resetProjects, после сделок seed.
//
// - Метка справочника помечена ссылкой external_link (`deal_label`, ключ плана `label-…`), как
//   сделка. Метка с тем же названием, заведённая руками, остаётся как есть: метка плана не
//   создаётся, на сделки не ставится и пометки не получает.
// - Метка на сделке своего id не имеет и не помечается. Повторный запуск ставит метку плана
//   только тогда, когда сделка или метка созданы этим запуском: метку, которую человек снял со
//   сделки seed, он не возвращает, а на базе, где сделки seed были до меток, ставит их.
// - --reset удаляет метки seed вместе со всеми их постановками (каскад deal_label_link_label_fkey),
//   кроме метки, стоящей на сделке не из seed: её держит ручная запись, как ручная запись держит
//   сделку seed. Метка снимается и со сделок seed, которые сброс оставил (в них руками добавлены
//   участник, строка товара, заметка): постановку метки руками от постановки seed не отличить.

/** Строк за один INSERT: у PostgreSQL не больше 65 535 параметров на запрос. */
const CHUNK = 1000

/**
 * Досоздаёт метки плана и ставит их сделкам плана. `dealIds` — id сделок seed по ключу плана,
 * `createdDeals` — ключи сделок, созданных этим запуском.
 */
export async function writeLabels(
  db: Trx,
  pid: string,
  plan: LabelsPlan,
  adminId: string,
  dealIds: ReadonlyMap<string, string>,
  createdDeals: ReadonlySet<string>,
): Promise<void> {
  // Новые метки — в конец справочника: после меток, которые уже есть (ручных и seed).
  const last = await db
    .selectFrom('deal_label')
    .select(({ fn }) => fn.max('position').as('position'))
    .where('project_id', '=', pid)
    .executeTakeFirst()
  let position = last?.position ?? 0
  const createdLabels = new Set<string>()
  const labels = await ensure(db, pid, 'deal_label', plan.labels, async (rows) => {
    const inserted = await db
      .insertInto('deal_label')
      .values(
        rows.map(({ id, item }) => {
          position += 1
          return {
            id,
            project_id: pid,
            name: item.name,
            color: item.color,
            position,
            created_by: adminId,
          }
        }),
      )
      // Метка с тем же названием, заведённая руками (deal_label_name_key), остаётся как есть.
      .onConflict((oc) => oc.doNothing())
      .returning('id')
      .execute()
    const done = new Set(inserted.map((r) => r.id))
    for (const { id, item } of rows) if (done.has(id)) createdLabels.add(item.key)
    return [...done]
  })

  const links = plan.deals.flatMap(({ dealKey, labelKeys }) => {
    const dealId = dealIds.get(dealKey)
    if (!dealId) return []
    return labelKeys.flatMap((labelKey) => {
      const labelId = labels.ids.get(labelKey)
      if (!labelId || !(createdDeals.has(dealKey) || createdLabels.has(labelKey))) return []
      return [{ project_id: pid, deal_id: dealId, label_id: labelId, created_by: adminId }]
    })
  })
  for (let i = 0; i < links.length; i += CHUNK) {
    await db
      .insertInto('deal_label_link')
      .values(links.slice(i, i + CHUNK))
      .onConflict((oc) => oc.doNothing())
      .execute()
  }
}

/** Удаляет метки seed проекта `pid`, кроме стоящих на сделках не из seed (см. заголовок). */
export async function resetLabels(db: Trx, pid: string): Promise<void> {
  const marked = (table: 'deal_label' | 'deal') => sql`(
    select l.entity_id from external_link l
    where l.project_id = ${pid} and l.source = ${SEED_SOURCE} and l.entity_type = ${table}
  )`
  await sql`
    delete from deal_label d
    where d.project_id = ${pid} and d.id::text in ${marked('deal_label')}
      and not exists (
        select 1 from deal_label_link x
        where x.label_id = d.id and x.deal_id::text not in ${marked('deal')}
      )
  `.execute(db)
}
