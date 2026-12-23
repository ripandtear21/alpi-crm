import { type Kysely, sql } from 'kysely'

// Задачи, оставшиеся на скрытых записях прежних слияний (тикет crm-pipedrive-look/88; ADR 0005):
// до тикета слияние переносило заметки и файлы, а задачи — нет, и они выпадали из работы вместе со
// скрытой сделкой или контактом. Миграция делает с ними то же, что теперь делает само слияние
// (apps/api/src/merge/tasks.ts), и пишет перешедшее в merge_moved_item: прежнее слияние
// отменяется, как и раньше, и возвращает второй записи её задачи.
//
// - Куда перенести, не угадывается: это survivor_id слияния, которое скрыло запись
//   (merged_into_id = survivor_id, отката не было). Цепочка A → B → C идёт по шагам, в порядке
//   слияний: у каждого шага — своя строка перешедшего, и откат снимает их по одному. Скрытая
//   запись без такого слияния (не бывает у записей, слитых в CRM) не трогается.
// - Ответственный, срок, состояние и корзина прежние. task.updated_at не сдвигается: задачу никто
//   не правил. История задачи — строка с автором «система» (actor_id null): по ней отмена
//   массовой передачи узнаёт прежнюю сделку (apps/api/src/tasks/deal-transfer.ts).
// - Только данные, без DDL: таблицы сделок и задач не блокируются. Скрытых записей мало, их
//   находят чтением без блокировок; под блокировкой строк — только записи этих слияний и их
//   задачи. Порядок — как у слияния: контакты, сделки, задачи, внутри — по id.
// - Задачи сделки ищутся отдельно живые и в корзине: индекс по сделке держит только живые
//   (0041_task_deal_idx), корзину — task_trash_idx (0036_tasks). Одно условие без deleted_at
//   читало бы все задачи на каждое слияние.
// - Мигратор — владелец таблиц, политики row-level security на него не действуют: проект — явное
//   условие каждого запроса.

type Entity = 'deal' | 'contact'

interface Merge {
  id: string
  project_id: string
  survivor_id: string
  merged_id: string
}

/** Записи с оставшимися задачами и все, в кого они слиты, — под блокировкой строк, по id. */
async function lockChain(db: Kysely<unknown>, entity: Entity): Promise<string[]> {
  // limit 1, а не exists: exists Postgres вправе свернуть в чтение всей таблицы задач.
  const linked =
    entity === 'deal'
      ? sql`(
          select from task t
            where t.project_id = e.project_id and t.deal_id = e.id and t.deleted_at is null
            limit 1
        ) union all (
          select from task t
            where t.project_id = e.project_id and t.deal_id = e.id and t.deleted_at is not null
            limit 1
        )`
      : sql`select from task_contact tc
          where tc.project_id = e.project_id and tc.contact_id = e.id
          limit 1`
  const { rows } = await sql<{ id: string }>`
    with recursive chain (project_id, id, next) as (
      select e.project_id, e.id, e.merged_into_id
        from ${sql.table(entity)} e
        cross join lateral (${linked}) linked
        where e.merged_into_id is not null
      union
      select e.project_id, e.id, e.merged_into_id
        from chain c
        join ${sql.table(entity)} e on e.project_id = c.project_id and e.id = c.next
    )
    select id from chain
  `.execute(db)
  const ids = rows.map((row) => row.id)
  await sql`
    select id from ${sql.table(entity)} where id = any (${ids}::uuid[]) order by id
      for no key update
  `.execute(db)
  return ids
}

/** Слияния, которые и сейчас скрывают записи `ids`, — по порядку слияний. */
async function mergesOf(db: Kysely<unknown>, entity: Entity, ids: string[]): Promise<Merge[]> {
  const { rows } = await sql<Merge>`
    select m.id, m.project_id, m.survivor_id, m.merged_id
      from merge_record m
      join ${sql.table(entity)} e on e.project_id = m.project_id and e.id = m.merged_id
      where m.entity_type = ${entity}
        and m.undone_at is null
        and e.merged_into_id = m.survivor_id
        and m.merged_id = any (${ids}::uuid[])
        and m.survivor_id = any (${ids}::uuid[])
      order by m.merged_at, m.id
  `.execute(db)
  return rows
}

async function moveDealTasks(db: Kysely<unknown>, merge: Merge): Promise<void> {
  await sql`
    with moved as (
      update task set deal_id = ${merge.survivor_id}
        where id in (
          select id from task
            where project_id = ${merge.project_id} and deal_id = ${merge.merged_id}
              and deleted_at is null
          union all
          select id from task
            where project_id = ${merge.project_id} and deal_id = ${merge.merged_id}
              and deleted_at is not null
        )
        returning id
    ), item as (
      insert into merge_moved_item (project_id, merge_id, kind, item_id)
        select ${merge.project_id}, ${merge.id}, 'task', id from moved
    )
    insert into change_log (project_id, entity_type, entity_id, field, before, after)
      select ${merge.project_id}, 'task', id, 'dealId',
          to_jsonb(${merge.merged_id}::text), to_jsonb(${merge.survivor_id}::text)
        from moved
  `.execute(db)
}

async function moveContactLinks(db: Kysely<unknown>, merge: Merge): Promise<void> {
  // before и after считаются по связям до изменений: все части запроса видят один снимок.
  await sql`
    with link as (
      select tc.task_id,
          exists (
            select from task_contact s
              where s.task_id = tc.task_id and s.contact_id = ${merge.survivor_id}
          ) as shared,
          (
            select jsonb_agg(p.contact_id::text order by p.contact_id)
              from task_contact p where p.task_id = tc.task_id
          ) as before,
          (
            select jsonb_agg(p.contact_id::text order by p.contact_id)
              from (
                select contact_id from task_contact
                  where task_id = tc.task_id and contact_id <> ${merge.merged_id}
                union
                select ${merge.survivor_id}::uuid
              ) p
          ) as after
        from task_contact tc
        where tc.project_id = ${merge.project_id} and tc.contact_id = ${merge.merged_id}
    ), removed as (
      delete from task_contact tc using link
        where tc.task_id = link.task_id and tc.contact_id = ${merge.merged_id}
    ), added as (
      insert into task_contact (project_id, task_id, contact_id)
        select ${merge.project_id}, task_id, ${merge.survivor_id} from link where not shared
    ), item as (
      insert into merge_moved_item (project_id, merge_id, kind, item_id, value)
        select ${merge.project_id}, ${merge.id}, 'task_contact', task_id,
            jsonb_build_object('shared', shared)
          from link
    )
    insert into change_log (project_id, entity_type, entity_id, field, before, after)
      select ${merge.project_id}, 'task', task_id, 'contactIds', before, after from link
  `.execute(db)
}

export async function up(db: Kysely<unknown>): Promise<void> {
  const contacts = await lockChain(db, 'contact')
  const deals = await lockChain(db, 'deal')
  if (contacts.length + deals.length === 0) return
  // Задачи — одним списком и до первого изменения: дальше блокировок никто не ждёт.
  const { rows: tasks } = await sql<{ id: string }>`
    select t.id from deal d
      join task t on t.project_id = d.project_id and t.deal_id = d.id and t.deleted_at is null
      where d.id = any (${deals}::uuid[])
    union
    select t.id from deal d
      join task t on t.project_id = d.project_id and t.deal_id = d.id and t.deleted_at is not null
      where d.id = any (${deals}::uuid[])
    union
    select tc.task_id from contact c
      join task_contact tc on tc.project_id = c.project_id and tc.contact_id = c.id
      where c.id = any (${contacts}::uuid[])
  `.execute(db)
  const ids = tasks.map((row) => row.id)
  await sql`
    select id from task where id = any (${ids}::uuid[]) order by id for update
  `.execute(db)
  for (const merge of await mergesOf(db, 'deal', deals)) await moveDealTasks(db, merge)
  for (const merge of await mergesOf(db, 'contact', contacts)) await moveContactLinks(db, merge)
}

/**
 * Откат задачи обратно не прячет: прежний код отменяет слияние и с этими строками (вид, которого
 * нет в его реестре, он пропускает), а задачи у оставшейся записи видны. Повторный up ничего не
 * меняет: на скрытых записях задач уже нет.
 */
export async function down(_db: Kysely<unknown>): Promise<void> {}
