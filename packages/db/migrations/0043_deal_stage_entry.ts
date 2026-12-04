import { type Kysely, sql } from 'kysely'

// История этапов сделки (тикет crm-filters/15; .scratch/crm-filters/spec.md, «История этапов»):
// условия фильтра «етап — був» и «увійшов на етап» (apps/api/src/filters/compile.ts).
//
// - deal_stage_entry — вход сделки на этап: сделка, этап, время входа. Производная таблица:
//   сделку она не меняет (ADR 0003), строки пишет только триггер базы. Ключ deal_id на deal (id)
//   — строки уходят вместе со сделкой (purge_from_trash); составной ключ (project_id, stage_id) на
//   stage — этап своего проекта. Проект строки — проект самой сделки: его берёт триггер из NEW.
//   Составной ключ (project_id, deal_id), который просил тикет, не годится: при вставке пачки
//   сделок нового проекта (импорт, приём заявок) проверка такого ключа на каждую строку шла по
//   индексу с project_id впереди и фильтром по id — проекта нет в статистике, планировщик считает
//   его сделки единицами, а их тысячи, и вставка 100 тыс. сделок не укладывалась в 5 минут. По
//   первичному ключу проверка — один спуск по индексу. Уникальный индекс
//   (project_id, deal_id, stage_id, entered_at desc): «последний вход на этап» — первая строка
//   индекса, а повторная вставка того же входа (заполнение прошлого ещё раз) — no-op.
// - Row-level security project_isolation, как в 0001_project_isolation. Роль приложения строки
//   только читает: писать историю в обход триггера ей нечем.
// - Запись — триггеры на deal: after insert (уровня оператора, с таблицей переходов: импорт и
//   приём заявок вставляют сделки пачками, одна вставка истории на оператор) и after update of
//   stage_id (строчный, когда этап изменился; список столбцов PostgreSQL с таблицами переходов не
//   допускает). Так строку получают все пути смены этапа — карточка, массовая операция, канбан,
//   ключ API, откат. Время входа — deal.stage_changed_at. Сделку триггер не трогает, поэтому рекурсии
//   нет; «Час оновлення» (0040_deal_touch) меняет только updated_at и этот триггер не будит.
//   Тот же вход ещё раз (A → B → A в одной транзакции: stage_changed_at = now() у обоих входов
//   на A) — on conflict do nothing: вход на A с этим временем уже записан.
// - Функция триггера — SECURITY DEFINER (правила — 0003_projects): роль приложения не имеет
//   права писать в таблицу, функция пишет от владельца таблиц ровно одну строку из NEW. Проект
//   строки — new.project_id: сделку роль приложения записала через политику project_isolation,
//   значит, это проект текущего контекста. EXECUTE у PUBLIC отозван (функцию типа trigger и так
//   нельзя вызвать напрямую). plan_cache_mode = force_custom_plan — для проверок внешних ключей
//   вставленных строк: общий план, закэшированный соединением, пока deal была маленькой, —
//   полный просмотр deal на каждую строку; свой план видит нынешний размер таблицы.
// - Прошлое — из change_log (entity_type 'deal', field 'stageId'): начальный этап — before первой
//   смены со временем создания сделки, каждая смена — after со временем occurred_at; текущий этап
//   сделки (stage_changed_at) — если история им не кончается (смена прошла мимо change_log) или
//   смен нет. Учитываются только смены, чей этап есть в проекте сделки. Повторное заполнение —
//   on conflict do nothing по уникальному индексу.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table deal_stage_entry (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      deal_id uuid not null,
      stage_id uuid not null,
      entered_at timestamptz not null,
      constraint deal_stage_entry_deal_fkey foreign key (deal_id)
        references deal (id) on delete cascade,
      constraint deal_stage_entry_stage_fkey foreign key (project_id, stage_id)
        references stage (project_id, id)
    )
  `.execute(db)
  await sql`
    create unique index deal_stage_entry_idx
      on deal_stage_entry (project_id, deal_id, stage_id, entered_at desc)
  `.execute(db)
  await sql`alter table deal_stage_entry enable row level security`.execute(db)
  await sql`
    create policy project_isolation on deal_stage_entry
      using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
      with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
  `.execute(db)
  await sql`grant select on deal_stage_entry to alpi_app`.execute(db)
  await backfillStageEntries(db)

  await sql`
    create function public.deal_stage_entry_record() returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
      set plan_cache_mode = force_custom_plan
    as $$
    begin
      if tg_level = 'STATEMENT' then
        insert into public.deal_stage_entry (project_id, deal_id, stage_id, entered_at)
          select n.project_id, n.id, n.stage_id, n.stage_changed_at from new_rows n
          on conflict do nothing;
      else
        insert into public.deal_stage_entry (project_id, deal_id, stage_id, entered_at)
          values (new.project_id, new.id, new.stage_id, new.stage_changed_at)
          on conflict do nothing;
      end if;
      return null;
    end
    $$
  `.execute(db)
  await sql`revoke execute on function public.deal_stage_entry_record() from public`.execute(db)
  await sql`
    create trigger deal_stage_entry_insert after insert on deal
      referencing new table as new_rows
      for each statement execute function public.deal_stage_entry_record()
  `.execute(db)
  await sql`
    create trigger deal_stage_entry_update after update of stage_id on deal
      for each row when (old.stage_id is distinct from new.stage_id)
      execute function public.deal_stage_entry_record()
  `.execute(db)
}

/**
 * Заполняет deal_stage_entry прошлым: этапы из change_log и текущий этап сделки. Повторный
 * вызов строк не дублирует.
 */
export async function backfillStageEntries(db: Kysely<unknown>): Promise<void> {
  await sql`
    with change as (
      -- Смены этапа с этапом проекта сделки (id сравнивается текстом: в истории — строка JSON).
      select c.project_id, c.entity_id as deal_id, c.before #>> '{}' as before_stage,
        s.id as stage_id, c.occurred_at,
        row_number() over (
          partition by c.project_id, c.entity_id order by c.occurred_at, c.id
        ) as n,
        count(*) over (partition by c.project_id, c.entity_id) as total
      from public.change_log c
      join public.stage s on s.project_id = c.project_id and s.id::text = c.after #>> '{}'
      where c.entity_type = 'deal' and c.field = 'stageId' and jsonb_typeof(c.after) = 'string'
    ),
    entry as (
      -- Начальный этап — before первой смены, вход — создание сделки.
      select d.project_id, d.id as deal_id, s.id as stage_id, d.created_at as entered_at
      from change ch
      join public.deal d on d.project_id = ch.project_id and d.id = ch.deal_id
      join public.stage s on s.project_id = ch.project_id and s.id::text = ch.before_stage
      where ch.n = 1
      union all
      -- Каждая смена — вход на этап after.
      select ch.project_id, ch.deal_id, ch.stage_id, ch.occurred_at
      from change ch
      join public.deal d on d.project_id = ch.project_id and d.id = ch.deal_id
      union all
      -- Текущий этап — если смен нет или последняя смена ведёт не на него.
      select d.project_id, d.id, d.stage_id, d.stage_changed_at
      from public.deal d
      where not exists (
        select from change ch
        where ch.project_id = d.project_id and ch.deal_id = d.id
          and ch.n = ch.total and ch.stage_id = d.stage_id
      )
    )
    insert into public.deal_stage_entry (project_id, deal_id, stage_id, entered_at)
    select project_id, deal_id, stage_id, entered_at from entry
    on conflict do nothing
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop trigger deal_stage_entry_update on deal`.execute(db)
  await sql`drop trigger deal_stage_entry_insert on deal`.execute(db)
  await sql`drop function public.deal_stage_entry_record()`.execute(db)
  await sql`drop table deal_stage_entry`.execute(db)
}
