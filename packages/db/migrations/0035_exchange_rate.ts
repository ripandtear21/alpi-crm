import { type Kysely, sql } from 'kysely'

// Официальные курсы НБУ по датам (тикет crm-rates/01; .scratch/crm-rates/spec.md, «Модель»).
//
// - exchange_rate — гривен за единицу валюты на дату, как публикует НБУ. Только EUR и USD:
//   других валют у сделок нет, UAH — всегда 1 и не хранится.
// - source: 'nbu' — загружено фоновой задачей rates-nbu (apps/api/src/rates/load.ts), 'seed' —
//   выдуманный курс `pnpm seed`. Загрузка считает «последнюю сохранённую дату» только по строкам
//   'nbu' и перезаписывает строки 'seed' своими.
// - Таблица общая для всех проектов: курс НБУ — справочник, а не данные проекта, поэтому без
//   project_id и RLS (как служебные таблицы, раздел 3.1 спецификации MVP). Роли приложения —
//   select, insert, update: задача пишет и уточняет курс; удаления нет.
// - down: таблица уходит вместе с курсами — их заново загрузит задача.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table exchange_rate (
      rate_date date not null,
      currency text not null check (currency in ('EUR', 'USD')),
      rate numeric(18, 6) not null check (rate > 0),
      source text not null default 'nbu' check (source in ('nbu', 'seed')),
      fetched_at timestamptz not null default now(),
      primary key (rate_date, currency)
    )
  `.execute(db)
  await sql`grant select, insert, update on exchange_rate to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table exchange_rate`.execute(db)
}
