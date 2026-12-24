import type { Database } from '@alpi/db'
import type { Page, UnlinkedViewItem } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { decodePageCursor, encodePageCursor } from '../filters/page.ts'

// Просмотры вебинара источника, для которых клиент не нашёлся (тикет crm-intake/17): новые сверху, с
// телефоном и email как пришли. Видит тот, кто видит журнал входящих источника («интеграции:
// смотреть»): там те же данные. Появится клиент — просмотр уйдёт к нему (webinar-link.ts), через год —
// удалится (jobs/inbound-purge.ts).

const UNLINKED_SORT = 'createdAt:desc'

const iso = (value: Date | null) => (value === null ? null : new Date(value).toISOString())

/** Страница непривязанных просмотров источника `sourceId`; null — неверный курсор. */
export async function unlinkedViewsPage(
  db: Kysely<Database>,
  sourceId: string,
  query: { limit: number; cursor?: string },
): Promise<Page<UnlinkedViewItem> | null> {
  const cursor =
    query.cursor === undefined
      ? undefined
      : decodePageCursor(query.cursor, UNLINKED_SORT, 'timestamptz')
  if (query.cursor !== undefined && cursor === undefined) return null
  const { rows } = await sql<{
    id: string
    event_id: string | null
    webinar: string
    started_at: Date | null
    finished_at: Date | null
    minutes: number | null
    extra: Record<string, unknown>
    phone: string | null
    dial_code: string | null
    email: string | null
    created_at: Date
    cursor_at: string
  }>`
    select id, event_id, webinar, started_at, finished_at, minutes, extra, phone, dial_code, email,
      created_at,
      to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
    from webinar_view
    where intake_source_id = ${sourceId} and contact_id is null
      and ${
        cursor ? sql`(created_at, id) < (${cursor.v}::timestamptz, ${cursor.id}::uuid)` : sql`true`
      }
    order by created_at desc, id desc
    limit ${query.limit + 1}
  `.execute(db)
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return {
    data: page.map((row) => ({
      id: row.id,
      receivedAt: new Date(row.created_at).toISOString(),
      webinar: row.webinar,
      startedAt: iso(row.started_at),
      finishedAt: iso(row.finished_at),
      minutes: row.minutes,
      extra: row.extra,
      phone: row.phone,
      dialCode: row.dial_code,
      email: row.email,
      eventId: row.event_id,
    })),
    next_cursor:
      rows.length > query.limit && last
        ? encodePageCursor(UNLINKED_SORT, { v: last.cursor_at, id: last.id })
        : null,
  }
}
