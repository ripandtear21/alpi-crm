import { type Kysely, type RawBuilder, sql } from 'kysely'

// Список валют проекта вместо трёх кодов в проверках базы (тикет crm-build/38; .scratch/crm-mvp/spec.md,
// 13.0.5, пункт 34). Образец — справочники 0088_value_lists.
//
// - Записи хранят код ISO 4217, как и раньше: суммы и валюты прежних записей не меняются. Проверки
//   deal_currency_check (0010) и intake_source_field_currency_values (0093) заменены внешними ключами на
//   список своего проекта. Названий здесь нет: их и число знаков после запятой даёт стандарт.
// - Начальный список — EUR, UAH, USD, по умолчанию EUR. Его получает каждый проект: существующие —
//   здесь, новые — триггером на project, каким бы путём проект ни создали.
// - is_default — валюта новой сделки, для которой её не назвали. Она одна на проект и не в архиве.
// - first_used_at — когда валюту впервые записали: в сделку, в деньги своего поля (внутри custom, там
//   внешнего ключа нет), в сумму источника заявок, в цену товара. Ставит триггер, с правами владельца.
//   Такая валюта не удаляется, только уходит в архив: её может вернуть отмена изменений. У прежних
//   записей отметка — по ним самим (и в корзине, и слитым) и по истории изменений.
// - Что ждёт. Мигратор ведёт все миграции одной транзакцией, поэтому взятая блокировка держится до её
//   конца. История — самая большая таблица, и читается она до всех этих блокировок. Дальше чтения идут, а
//   записи ждут: товаров, контактов и организаций — с установки их триггеров, источников и сделок — с
//   `lock table` (сделки последними; под ней таблица сделок просматривается дважды, отметкой и внешним
//   ключом, и третий раз, если у проекта есть денежные поля). Чтения сделок и источников ждут только
//   снятия прежних проверок: это последние команды, они таблиц не читают.
// - NOT VALID с отдельной VALIDATE записям ждать меньше не даёт: просмотр тот же, а блокировка от
//   ADD CONSTRAINT всё равно держится до конца транзакции. Чтениям внешний ключ не мешает и так.
// - `lock table … in exclusive mode`, а не блокировка от триггера: она дожидается тех, кто уже взял
//   сделку `for update`. Иначе такой запрос ждал бы миграцию, а она в конце — его. Сцепиться всё равно
//   может запрос, который сделки только прочитал и потом пишет в них, и запрос, который держит сделку или
//   источник и потом пишет в контакты, организации или товары (их триггеры ставятся раньше): одного из
//   двух база прервёт.
// - Курсы (exchange_rate, 0035) и столбцы цен товара (0011) остаются с прежними валютами: их меняют
//   crm-build/39 и crm-build/40.
// - Откат: валюту вне трёх прежняя схема не примет, поэтому откат с ней отказывает и ничего не меняет.
//   Порядок, валюта по умолчанию и архив уходят вместе со списком.

const STARTER = ['EUR', 'UAH', 'USD'] as const
const DEFAULT = 'EUR'

const starter = sql.join(
  STARTER.map(
    (code, index) => sql`(${sql.lit(code)}, ${sql.lit(index + 1)}, ${sql.lit(code === DEFAULT)})`,
  ),
)
const codes = sql.join(STARTER.map((code) => sql.lit(code)))

/** Записи со своими полями: деньги в `custom` — объект `{amount, currency}`. */
const CUSTOM_TABLES = ['contact', 'organization', 'deal'] as const

/** Отмечает валюты, которые нашёл запрос `used` (project_id, code). */
const mark = (db: Kysely<unknown>, used: RawBuilder<unknown>) =>
  sql`
    update project_currency c set first_used_at = now()
      from (${used}) used
      where used.project_id = c.project_id and used.code = c.code and c.first_used_at is null
  `.execute(db)

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table project_currency (
      project_id uuid not null references project (id) on delete cascade,
      code text not null,
      position integer not null default 0,
      is_default boolean not null default false,
      archived_at timestamptz,
      first_used_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      primary key (project_id, code),
      constraint project_currency_code_valid check (code ~ '^[A-Z]{3}$'),
      constraint project_currency_default_active check (not is_default or archived_at is null)
    )
  `.execute(db)
  await sql`
    create unique index project_currency_default_idx on project_currency (project_id) where is_default
  `.execute(db)
  // Мигратор — владелец таблиц: политики RLS на него не действуют, вставка идёт во все проекты.
  await sql`
    insert into project_currency (project_id, code, position, is_default)
    select p.id, s.code, s.position, s.is_default
    from project p cross join (values ${starter}) as s (code, position, is_default)
  `.execute(db)
  await mark(
    db,
    sql`
      select distinct l.project_id,
          case
            when l.entity_type = 'product' then upper(right(l.field, 3))
            when l.field = 'currency' then v.value #>> '{}'
            else v.value ->> 'currency'
          end as code
        from change_log l cross join lateral (values (l.before), (l.after)) as v (value)
        where (l.entity_type in ('deal', 'contact', 'organization')
            and (l.field = 'currency' or l.field like 'custom.%'))
          -- Цену, которую стёрли, может вернуть отмена правок ключа API (products.ts, productHistory).
          or (l.entity_type = 'product' and l.field in ('priceEur', 'priceUah', 'priceUsd'))
    `,
  )

  await sql`alter table project_currency enable row level security`.execute(db)
  await sql`
    create policy project_isolation on project_currency
      using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
      with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
  `.execute(db)
  await sql`grant select, delete on project_currency to alpi_app`.execute(db)
  await sql`grant insert (project_id, code, position, archived_at) on project_currency to alpi_app`.execute(
    db,
  )
  await sql`
    grant update (position, is_default, archived_at, updated_at) on project_currency to alpi_app
  `.execute(db)

  // Одна функция на все таблицы: аргумент триггера говорит, где в строке валюта.
  await sql`
    create function project_currency_used() returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      codes text[];
    begin
      if tg_argv[0] = 'custom' then
        select array_agg(v.value ->> 'currency') into codes from jsonb_each(new.custom) v;
      elsif tg_argv[0] = 'price' then
        codes := array[
          case when new.price_eur is not null then 'EUR' end,
          case when new.price_uah is not null then 'UAH' end,
          case when new.price_usd is not null then 'USD' end
        ];
      else
        codes := array[new.currency];
      end if;
      update public.project_currency c set first_used_at = now()
        where c.project_id = new.project_id and c.code = any (codes) and c.first_used_at is null;
      return null;
    end
    $$
  `.execute(db)
  await sql`revoke all on function project_currency_used() from public`.execute(db)

  await sql`
    create trigger project_currency_price after insert or update of price_eur, price_uah, price_usd
      on product for each row
      when (num_nonnulls(new.price_eur, new.price_uah, new.price_usd) > 0)
      execute function project_currency_used('price')
  `.execute(db)
  await mark(
    db,
    sql`
      select distinct p.project_id, v.code
        from product p cross join lateral (
          values ('EUR', p.price_eur), ('UAH', p.price_uah), ('USD', p.price_usd)
        ) as v (code, price)
        where v.price is not null
    `,
  )

  await sql`lock table intake_source_field in exclusive mode`.execute(db)
  await mark(
    db,
    sql`
      select distinct project_id, currency as code from intake_source_field where currency is not null
    `,
  )
  await sql`
    alter table intake_source_field add constraint intake_source_field_currency_fkey
      foreign key (project_id, currency) references project_currency (project_id, code)
  `.execute(db)
  await sql`
    create trigger project_currency_used after insert or update of currency on intake_source_field
      for each row when (new.currency is not null) execute function project_currency_used('currency')
  `.execute(db)

  for (const name of CUSTOM_TABLES) {
    const table = sql.table(name)
    // Отметка по сделкам — уже под блокировкой: валюту, которую записали во время чтения истории, она
    // не пропустит.
    if (name === 'deal') {
      await sql`lock table deal in exclusive mode`.execute(db)
      await mark(db, sql`select distinct project_id, currency as code from deal`)
      await sql`
        alter table deal add constraint deal_currency_fkey
          foreign key (project_id, currency) references project_currency (project_id, code)
      `.execute(db)
      await sql`
        create trigger project_currency_used after insert or update of currency on deal
          for each row execute function project_currency_used('currency')
      `.execute(db)
    }
    await sql`
      create trigger project_currency_custom after insert or update of custom on ${table}
        for each row when (jsonb_path_exists(new.custom, '$.*.currency'))
        execute function project_currency_used('custom')
    `.execute(db)
    // Нет денежных полей — таблица не читается вовсе.
    await mark(
      db,
      sql`
        select distinct r.project_id, r.custom -> f.code ->> 'currency' as code
          from field_definition f join ${table} r on r.project_id = f.project_id
          where f.type = 'money' and f.entity = ${sql.lit(name)} and r.custom ? f.code
      `,
    )
  }

  await sql`
    create function project_starter_currencies() returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      insert into public.project_currency (project_id, code, position, is_default)
        select new.id, s.code, s.position, s.is_default
        from (values ${starter}) as s (code, position, is_default);
      return null;
    end
    $$
  `.execute(db)
  await sql`revoke all on function project_starter_currencies() from public`.execute(db)
  await sql`
    create trigger project_starter_currencies after insert on project
      for each row execute function project_starter_currencies()
  `.execute(db)

  // Последними: DROP CONSTRAINT останавливает и чтения, до конца транзакции.
  await sql`
    alter table intake_source_field drop constraint intake_source_field_currency_values
  `.execute(db)
  await sql`alter table deal drop constraint deal_currency_check`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Записанная валюта есть в списке всегда: в сделке и источнике её держит внешний ключ, в деньгах
  // своего поля — отметка first_used_at. Поэтому довольно списка.
  const { rows } = await sql<{ code: string }>`
    select distinct code from project_currency where code not in (${codes}) order by code
  `.execute(db)
  if (rows.length > 0) {
    throw new Error(
      `откат 0096_project_currencies: в списках проектов есть другие валюты (${rows
        .map((row) => row.code)
        .join(', ')}), прежняя схема их не хранит`,
    )
  }
  await sql`drop trigger project_starter_currencies on project`.execute(db)
  await sql`drop function project_starter_currencies()`.execute(db)
  await sql`drop trigger project_currency_price on product`.execute(db)
  for (const name of CUSTOM_TABLES) {
    await sql`drop trigger project_currency_custom on ${sql.table(name)}`.execute(db)
  }
  for (const name of ['intake_source_field', 'deal']) {
    await sql`drop trigger project_currency_used on ${sql.table(name)}`.execute(db)
    await sql`
      alter table ${sql.table(name)} drop constraint ${sql.id(`${name}_currency_fkey`)}
    `.execute(db)
  }
  await sql`drop function project_currency_used()`.execute(db)
  await sql`
    alter table intake_source_field add constraint intake_source_field_currency_values
      check (currency in (${codes}))
  `.execute(db)
  await sql`
    alter table deal add constraint deal_currency_check check (currency in (${codes}))
  `.execute(db)
  await sql`drop table project_currency`.execute(db)
}
