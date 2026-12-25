import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { type LoadContext, recordId } from './entities.ts'

// Итог сделок по воронкам и этапам в Pipedrive и в CRM: числа и суммы, по валютам отдельно
// (суммы разных валют не складываются). Его считают первичная загрузка (тикет 15, load.ts) и
// ночная сверка (тикет 16, reconcile.ts — отчёт сверки для тикета 21). Без персональных данных.

/** Сделки одного этапа и валюты: число и сумма (в копейках/центах). */
export interface PipelineRow {
  pipelineId: number | null
  stageId: number
  currency: string
  pipedrive: { count: number; cents: number }
  crm: { count: number; cents: number }
}

const cents = (value: unknown) => {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? Math.round(n * 100) : 0
}

/**
 * Pipedrive — живые сделки списка `deals` контекста (открытые и архивные; повтор id — последний),
 * по этапу и валюте; CRM — живые сделки со ссылкой Pipedrive проектов контекста по этапу
 * Pipedrive.
 */
export async function pipelineRows(ctx: LoadContext): Promise<PipelineRow[]> {
  const stagePipeline = new Map<number, number>()
  for (const raw of await ctx.list('stages')) {
    const stage = raw as { id?: unknown; pipeline_id?: unknown }
    if (typeof stage.id === 'number' && typeof stage.pipeline_id === 'number') {
      stagePipeline.set(stage.id, stage.pipeline_id)
    }
  }
  const rows = new Map<string, PipelineRow>()
  const row = (stageId: number, currency: string, pipelineId: number | null) => {
    const key = `${stageId}:${currency}`
    let r = rows.get(key)
    if (!r) {
      r = {
        pipelineId: pipelineId ?? stagePipeline.get(stageId) ?? null,
        stageId,
        currency,
        pipedrive: { count: 0, cents: 0 },
        crm: { count: 0, cents: 0 },
      }
      rows.set(key, r)
    }
    return r
  }
  // Pipedrive: живые сделки архива (открытые и архивные списки; повтор id — последний).
  // В памяти — только то, что попадёт в итог.
  const deals = new Map<
    number,
    { stage: number; currency: string; pipeline: number | null; cents: number } | null
  >()
  for await (const raw of ctx.brief('deals')) {
    const id = recordId(raw)
    if (!id) continue
    const deal = raw as Record<string, unknown>
    const live = deal.is_deleted !== true && deal.status !== 'deleted'
    deals.set(
      id,
      live && typeof deal.stage_id === 'number'
        ? {
            stage: deal.stage_id,
            currency: typeof deal.currency === 'string' ? deal.currency.trim() : '',
            pipeline: typeof deal.pipeline_id === 'number' ? deal.pipeline_id : null,
            cents: cents(deal.value),
          }
        : null,
    )
  }
  for (const deal of deals.values()) {
    if (!deal) continue
    const r = row(deal.stage, deal.currency, deal.pipeline)
    r.pipedrive.count += 1
    r.pipedrive.cents += deal.cents
  }
  // CRM: живые сделки со ссылкой Pipedrive (и архивные) по этапу Pipedrive.
  for (const projectId of ctx.projects) {
    const { rows: found } = await withProject(ctx.db, projectId, (trx) =>
      sql<{ stage: string; currency: string; n: number; total: string }>`
        select s.external_id as stage, d.currency, count(*)::int as n,
          coalesce(sum(d.amount), 0)::text as total
        from deal d
        join external_link s on s.project_id = d.project_id and s.entity_type = 'stage'
          and s.source = 'pipedrive' and s.entity_id = d.stage_id::text
        where d.deleted_at is null
          and exists (
            select 1 from external_link l
            where l.project_id = d.project_id and l.entity_type = 'deal'
              and l.source = 'pipedrive' and l.entity_id = d.id::text
          )
        group by 1, 2
      `.execute(trx),
    )
    for (const f of found) {
      const r = row(Number(f.stage), f.currency, null)
      r.crm.count += f.n
      r.crm.cents += cents(f.total)
    }
  }
  return [...rows.values()].sort(
    (a, b) =>
      (a.pipelineId ?? 0) - (b.pipelineId ?? 0) ||
      a.stageId - b.stageId ||
      a.currency.localeCompare(b.currency),
  )
}
