import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'

// Только для тестов: какие сделки, задачи и заметки Pipedrive есть в CRM и с чем они связаны (тикет
// crm-pipedrive-sync/31). Сравнение двух загрузок — по этим наборам, а не по числу записей: лид на
// месте сделки числа не меняет. Записи названы номерами Pipedrive; запись без номера в набор не
// попадает (у загрузки таких нет, кроме заглушек контактов — они видны у своей сделки).

/** Номера Pipedrive записи `id` (сделка-лид — по ссылке `lead`). */
const numbers = (id: string) => sql`(
  select string_agg(l.entity_type || ' ' || l.external_id, ', ' order by l.entity_type, l.external_id)
  from external_link l
  where l.source = 'pipedrive' and l.entity_id = ${sql.ref(id)}::text
    and l.entity_type in ('deal', 'lead', 'contact', 'organization', 'task', 'note')
)`

/** Сделки (и сделки-лиды), задачи и заметки CRM: строка на запись, отсортированы. */
export async function recordSets(db: Kysely<Database>): Promise<string[]> {
  const { rows } = await sql<{ line: string | null }>`
    select concat_ws(' | ', p.code, ${numbers('d.id')}, d.status,
      case when d.archived_at is not null then 'в архиве CRM' end,
      case when d.deleted_at is not null then 'в корзине' end,
      'контакт: ' || ${numbers('d.primary_contact_id')},
      'организация: ' || ${numbers('d.organization_id')}) as line
    from deal d join project p on p.id = d.project_id
    where ${numbers('d.id')} is not null
    union all
    select concat_ws(' | ', p.code, ${numbers('t.id')},
      case when t.deleted_at is not null then 'в корзине' end,
      'сделка: ' || ${numbers('t.deal_id')},
      'организация: ' || ${numbers('t.organization_id')},
      'люди: ' || (
        select string_agg(${numbers('c.contact_id')}, '; ' order by ${numbers('c.contact_id')})
        from task_contact c where c.task_id = t.id
      ))
    from task t join project p on p.id = t.project_id
    where ${numbers('t.id')} is not null
    union all
    select concat_ws(' | ', p.code, ${numbers('n.id')},
      case when n.deleted_at is not null then 'в корзине' end,
      'сделка: ' || ${numbers('n.deal_id')},
      'контакт: ' || ${numbers('n.contact_id')},
      'организация: ' || ${numbers('n.organization_id')})
    from note n join project p on p.id = n.project_id
    where ${numbers('n.id')} is not null
  `.execute(db)
  return rows.map((row) => String(row.line)).sort()
}

/** Открытые проблемы записей: сущность, номер, код, блокирующая ли. */
export async function openIssueLines(db: Kysely<Database>): Promise<string[]> {
  const rows = await db
    .selectFrom('pipedrive_issue')
    .select(['entity', 'pipedrive_id', 'code', 'blocking'])
    .where('resolved_at', 'is', null)
    .execute()
  return rows
    .map((r) => `${r.entity} ${r.pipedrive_id} ${r.code}${r.blocking ? ' блокирует' : ''}`)
    .sort()
}
