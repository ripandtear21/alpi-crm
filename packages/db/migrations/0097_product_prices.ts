import { type Kysely, sql } from 'kysely'

// Цены товара — отдельной таблицей вместо трёх столбцов product (тикет crm-build/39;
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 34): цена бывает в любой валюте списка проекта (0096).
//
// - Строка — цена товара в одной валюте. Цены нет — нет строки; ноль — это цена, строка с нулём.
// - Валюту держит внешний ключ на список своего проекта. Отметку «использована» ставит тот же триггер,
//   что у сделок: стёртую цену может вернуть отмена, поэтому удалить такую валюту нельзя и после.
// - Ссылка прямо на project — не лишняя: при удалении проекта цены уходят вместе со списком валют, до
//   проверки ссылки на валюту. Без неё цены ушли бы через товар, а это зависит от очереди каскадов: её
//   задают номера внутренних триггеров, свои в каждой базе. Список раньше товара — и удаление отменено.
// - Значения переносятся здесь же, столбцы удаляются: цена живёт в одном месте. Строки сделок хранят
//   свою цену сами, их миграция не трогает. История товара хранит имена полей API (priceEur) — тоже.
// - Цена могла остаться в валюте, которую после 0096 удалили из списка: столбцы её не проверяли. Такая
//   валюта возвращается в список архивной, и цена не теряется.
// - Что ждёт. Записи товаров и новые строки сделок (они запирают товар) — всю миграцию, запись валюты
//   в сделку — тоже: внешнему ключу нужна блокировка списка. Каталог — сотни строк, таблица сделок не
//   читается. Чтения товаров ждут только последнего шага: столбцы удаляются без просмотра таблицы.
// - Список валют запирается раньше товаров: так же идёт создание сделки с товарами (валюта, потом
//   товар). Копия сделки и правка цены идут наоборот и могут сцепиться с миграцией: база прервёт запрос
//   или миграцию, она откатится целиком. `exclusive` у товаров ждёт и тех, кто товар уже запер.
// - Откат: цену в валюте вне трёх столбцы не примут, поэтому откат с ней отказывает и ничего не меняет.
//   Столбцы возвращаются в конец таблицы.

const COLUMNS = [
  ['EUR', 'price_eur'],
  ['UAH', 'price_uah'],
  ['USD', 'price_usd'],
] as const

/** Отметка использованной валюты из 0096; `price` — её ветка для столбцов цен. */
const usedCurrency = (price: string) => sql`
    create or replace function project_currency_used() returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      codes text[];
    begin
      if tg_argv[0] = 'custom' then
        select array_agg(v.value ->> 'currency') into codes from jsonb_each(new.custom) v;
${sql.raw(price)}      else
        codes := array[new.currency];
      end if;
      update public.project_currency c set first_used_at = now()
        where c.project_id = new.project_id and c.code = any (codes) and c.first_used_at is null;
      return null;
    end
    $$
  `

const PRICE_BRANCH = `      elsif tg_argv[0] = 'price' then
        codes := array[
          case when new.price_eur is not null then 'EUR' end,
          case when new.price_uah is not null then 'UAH' end,
          case when new.price_usd is not null then 'USD' end
        ];
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`lock table project_currency in share row exclusive mode`.execute(db)
  await sql`lock table product in exclusive mode`.execute(db)
  await sql`
    create table product_price (
      project_id uuid not null references project (id) on delete cascade,
      product_id uuid not null,
      currency text not null,
      price numeric(14, 2) not null,
      primary key (project_id, product_id, currency),
      constraint product_price_not_negative check (price >= 0),
      foreign key (project_id, product_id) references product (project_id, id) on delete cascade,
      foreign key (project_id, currency) references project_currency (project_id, code)
    )
  `.execute(db)

  /** Цены из столбцов: товар `p`, валюта `v.code`, цена `v.price`. */
  const prices = sql`
    product p cross join lateral (
      values ('EUR', p.price_eur), ('UAH', p.price_uah), ('USD', p.price_usd)
    ) as v (code, price)
    where v.price is not null
  `
  await sql`
    insert into project_currency (project_id, code, position, archived_at, first_used_at)
    select lost.project_id, lost.code,
        (select coalesce(max(c.position), 0) from project_currency c
          where c.project_id = lost.project_id)
          + row_number() over (partition by lost.project_id order by lost.code),
        now(), now()
      from (select distinct p.project_id, v.code from ${prices}) lost
      where not exists (
        select from project_currency c
          where c.project_id = lost.project_id and c.code = lost.code
      )
  `.execute(db)
  await sql`
    insert into product_price (project_id, product_id, currency, price)
    select p.project_id, p.id, v.code, v.price from ${prices}
  `.execute(db)
  await sql`
    create trigger project_currency_used after insert or update of currency on product_price
      for each row execute function project_currency_used('currency')
  `.execute(db)

  await sql`alter table product_price enable row level security`.execute(db)
  await sql`
    create policy project_isolation on product_price
      using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
      with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
  `.execute(db)
  // Стереть цену — удалить строку; у товара, как и раньше, удаления нет.
  await sql`grant select, insert, delete on product_price to alpi_app`.execute(db)
  await sql`grant update (price) on product_price to alpi_app`.execute(db)

  // Последними: они останавливают и чтения товаров, до конца транзакции.
  await sql`drop trigger project_currency_price on product`.execute(db)
  await sql`
    alter table product drop column price_eur, drop column price_uah, drop column price_usd
  `.execute(db)
  await usedCurrency('').execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Сначала блокировка: цена в четвёртой валюте не появится между проверкой и переносом.
  await sql`lock table product in exclusive mode`.execute(db)
  await sql`lock table product_price in exclusive mode`.execute(db)
  const { rows } = await sql<{ currency: string }>`
    select distinct currency from product_price
      where currency not in (${sql.join(COLUMNS.map(([code]) => sql.lit(code)))})
      order by currency
  `.execute(db)
  if (rows.length > 0) {
    throw new Error(
      `откат 0097_product_prices: у товаров есть цены в других валютах (${rows
        .map((row) => row.currency)
        .join(', ')}), прежняя схема их не хранит`,
    )
  }
  await sql`
    alter table product
      add column price_eur numeric(14, 2) check (price_eur >= 0),
      add column price_uah numeric(14, 2) check (price_uah >= 0),
      add column price_usd numeric(14, 2) check (price_usd >= 0)
  `.execute(db)
  for (const [code, column] of COLUMNS) {
    await sql`
      update product p set ${sql.ref(column)} = pp.price from product_price pp
        where pp.project_id = p.project_id and pp.product_id = p.id
          and pp.currency = ${sql.lit(code)}
    `.execute(db)
  }
  await sql`drop table product_price`.execute(db)
  await usedCurrency(PRICE_BRANCH).execute(db)
  await sql`
    create trigger project_currency_price after insert or update of price_eur, price_uah, price_usd
      on product for each row
      when (num_nonnulls(new.price_eur, new.price_uah, new.price_usd) > 0)
      execute function project_currency_used('price')
  `.execute(db)
}
