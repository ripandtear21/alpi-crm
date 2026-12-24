import { type Kysely, sql } from 'kysely'

// Справочники проекта вместо списков в проверках базы (тикет crm-tasks/19; .scratch/crm-mvp/spec.md,
// 13.0.5, пункт 34): результаты задач (task.result) и языки контакта (contact.language).
//
// - Запись хранит код значения, как и раньше: коды и значения прежних записей не меняются. Код
//   уникален в проекте и после создания не меняется — права на его правку у роли приложения нет.
//   Проверки task_result_values (0036) и contact_language_check (0009) заменены составными внешними
//   ключами на справочник своего проекта.
// - Начальный список — прежние значения с прежними названиями на двух языках. Его получает каждый
//   проект: существующие — здесь, новые — триггером на project, каким бы путём проект ни создали: без
//   строк справочника не записать ни языка, ни результата.
// - first_used_at — когда значение впервые записали в контакт или задачу; ставит триггер, с правами
//   владельца. Такое значение не удаляется, только уходит в архив (приложение удаляет строки без
//   отметки): его название нужно истории, а отмена изменений и отмена слияния могут его вернуть.
//   У прежних значений отметка — по записям (и в корзине, и слитым) и по истории изменений.
// - Блокировки. История — самая большая таблица, поэтому она читается до первой блокировки задач и
//   контактов; под блокировкой каждая из них просматривается дважды: отметка и проверка внешнего
//   ключа. NOT VALID с отдельной VALIDATE ждать меньше не даёт: мигратор ведёт все миграции одной
//   транзакцией, и блокировка держится до её конца.
// - Откат: значение с новым кодом прежняя схема не примет, поэтому откат с ним отказывает и ничего не
//   меняет. Новые названия, порядок и архив прежних значений уходят вместе со справочниками.

interface List {
  /** Таблица справочника. */
  table: string
  /** Где лежит код: таблица, столбец, поле в истории. */
  used: { table: string; column: string; field: string }
  /** Проверка базы, которую заменяет справочник. */
  check: string
  values: readonly (readonly [code: string, nameUk: string, nameRu: string])[]
}

const LISTS: readonly List[] = [
  {
    table: 'task_result',
    used: { table: 'task', column: 'result', field: 'result' },
    check: 'task_result_values',
    values: [
      ['connected', 'Підключено', 'Подключено'],
      ['voicemail', 'Голосове повідомлення', 'Голосовое сообщение'],
      ['no_answer', 'Не відповідає', 'Не отвечает'],
      ['completed', 'Завершено', 'Завершено'],
      ['rescheduled', 'Перенесено', 'Перенесено'],
      ['no_show', 'Неявка', 'Неявка'],
      ['cancelled', 'Скасовано', 'Отменено'],
    ],
  },
  {
    table: 'contact_language',
    used: { table: 'contact', column: 'language', field: 'language' },
    check: 'contact_language_check',
    values: [
      ['uk', 'Українська', 'Украинский'],
      ['ru', 'Російська', 'Русский'],
    ],
  },
]

const INSERTABLE = 'project_id, code, name_uk, name_ru, position'
const UPDATABLE = 'name_uk, name_ru, position, archived_at, updated_at'

/** Начальные значения справочника строками SQL: код, названия, порядок. */
const starter = ({ values }: List) =>
  sql.join(
    values.map(
      ([code, uk, ru], index) =>
        sql`(${sql.lit(code)}, ${sql.lit(uk)}, ${sql.lit(ru)}, ${sql.lit(index + 1)})`,
    ),
  )

const codes = ({ values }: List) => sql.join(values.map(([code]) => sql.lit(code)))

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const list of LISTS) {
    const table = sql.table(list.table)
    await sql`
      create table ${table} (
        id uuid primary key default gen_random_uuid(),
        project_id uuid not null references project (id) on delete cascade,
        code text not null,
        name_uk text not null,
        name_ru text,
        position integer not null default 0,
        archived_at timestamptz,
        first_used_at timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        constraint ${sql.id(`${list.table}_code_key`)} unique (project_id, code),
        constraint ${sql.id(`${list.table}_code_valid`)} check (code ~ '^[a-z][a-z0-9_]{0,62}$'),
        constraint ${sql.id(`${list.table}_name_valid`)} check (
          btrim(name_uk) <> '' and char_length(name_uk) <= 100
          and (name_ru is null or (btrim(name_ru) <> '' and char_length(name_ru) <= 100))
        )
      )
    `.execute(db)
    // Мигратор — владелец таблиц: политики RLS на него не действуют, вставка идёт во все проекты.
    await sql`
      insert into ${table} (project_id, code, name_uk, name_ru, position)
      select p.id, s.code, s.name_uk, s.name_ru, s.position
      from project p cross join (values ${starter(list)}) as s (code, name_uk, name_ru, position)
      order by p.id, s.position
    `.execute(db)
    await sql`
      update ${table} t set first_used_at = now()
        from (
          select distinct l.project_id, v.code from change_log l
            cross join lateral (values (l.before #>> '{}'), (l.after #>> '{}')) as v (code)
            where l.entity_type = ${sql.lit(list.used.table)}
              and l.field = ${sql.lit(list.used.field)} and v.code is not null
        ) used
        where used.project_id = t.project_id and used.code = t.code
    `.execute(db)

    await sql`alter table ${table} enable row level security`.execute(db)
    await sql`
      create policy project_isolation on ${table}
        using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
        with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
    `.execute(db)
    await sql`grant select, delete on ${table} to alpi_app`.execute(db)
    await sql`grant insert (${sql.raw(INSERTABLE)}) on ${table} to alpi_app`.execute(db)
    await sql`grant update (${sql.raw(UPDATABLE)}) on ${table} to alpi_app`.execute(db)
  }

  for (const list of LISTS) {
    const table = sql.table(list.table)
    const used = sql.table(list.used.table)
    const column = sql.ref(list.used.column)
    // Отсюда и до конца транзакции записи `used` ждут. Отметка по ним — уже под блокировкой: значение,
    // которое записали во время чтения истории, она не пропустит.
    await sql`alter table ${used} drop constraint ${sql.id(list.check)}`.execute(db)
    await sql`
      update ${table} t set first_used_at = now()
        from (
          select distinct project_id, ${column} as code from ${used} where ${column} is not null
        ) used
        where used.project_id = t.project_id and used.code = t.code and t.first_used_at is null
    `.execute(db)
    await sql`
      alter table ${used} add constraint ${sql.id(`${list.table}_fkey`)}
        foreign key (project_id, ${column}) references ${table} (project_id, code)
    `.execute(db)
    const mark = `${list.table}_used`
    await sql`
      create function ${sql.id(mark)}() returns trigger
        language plpgsql
        security definer
        set search_path = pg_catalog, pg_temp
      as $$
      begin
        update public.${table} v set first_used_at = now()
          where v.project_id = new.project_id
            and v.code = new.${column}
            and v.first_used_at is null;
        return null;
      end
      $$
    `.execute(db)
    await sql`revoke all on function ${sql.id(mark)}() from public`.execute(db)
    await sql`
      create trigger ${sql.id(mark)} after insert or update of ${column} on ${used}
        for each row when (new.${column} is not null) execute function ${sql.id(mark)}()
    `.execute(db)
  }

  const inserts = LISTS.map(
    (list) => sql`
      insert into public.${sql.table(list.table)} (project_id, code, name_uk, name_ru, position)
        select new.id, s.code, s.name_uk, s.name_ru, s.position
        from (values ${starter(list)}) as s (code, name_uk, name_ru, position);
    `,
  )
  await sql`
    create function project_starter_lists() returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      ${sql.join(inserts, sql` `)}
      return null;
    end
    $$
  `.execute(db)
  await sql`revoke all on function project_starter_lists() from public`.execute(db)
  await sql`
    create trigger project_starter_lists after insert on project
      for each row execute function project_starter_lists()
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const list of LISTS) {
    const { rows } = await sql<{ code: string }>`
      select distinct code from ${sql.table(list.table)} where code not in (${codes(list)})
      order by code
    `.execute(db)
    if (rows.length > 0) {
      throw new Error(
        `откат 0088_value_lists: в ${list.table} есть новые значения (${rows
          .map((row) => row.code)
          .join(', ')}), прежняя схема их не хранит`,
      )
    }
  }
  await sql`drop trigger project_starter_lists on project`.execute(db)
  await sql`drop function project_starter_lists()`.execute(db)
  for (const list of LISTS) {
    const used = sql.table(list.used.table)
    const mark = sql.id(`${list.table}_used`)
    await sql`drop trigger ${mark} on ${used}`.execute(db)
    await sql`drop function ${mark}()`.execute(db)
    await sql`alter table ${used} drop constraint ${sql.id(`${list.table}_fkey`)}`.execute(db)
    await sql`
      alter table ${used} add constraint ${sql.id(list.check)}
        check (${sql.ref(list.used.column)} in (${codes(list)}))
    `.execute(db)
    await sql`drop table ${sql.table(list.table)}`.execute(db)
  }
}
