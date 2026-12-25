import { type Kysely, type RawBuilder, sql } from 'kysely'

// Курс НБУ для любой валюты проектов (тикет crm-build/40): раньше таблица принимала только EUR и USD.
//
// - Гривна по-прежнему не хранится: её курс всегда 1.
// - Что ждёт. Меняется одна проверка общей маленькой таблицы (строка на валюту и день): до конца
//   транзакции ждут только чтения и записи курсов. Таблицы проектов не затронуты.
// - Откат стирает курсы остальных валют: прежняя проверка их не примет. Это справочник НБУ, а не данные
//   проектов; после возврата миграции его заново загрузит задача rates-nbu.

const replaceCheck = (db: Kysely<unknown>, condition: RawBuilder<unknown>) =>
  sql`
    alter table exchange_rate drop constraint exchange_rate_currency_check,
      add constraint exchange_rate_currency_check check (${condition})
  `.execute(db)

export async function up(db: Kysely<unknown>): Promise<void> {
  await replaceCheck(db, sql`currency ~ '^[A-Z]{3}$' and currency <> 'UAH'`)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`delete from exchange_rate where currency not in ('EUR', 'USD')`.execute(db)
  await replaceCheck(db, sql`currency in ('EUR', 'USD')`)
}
