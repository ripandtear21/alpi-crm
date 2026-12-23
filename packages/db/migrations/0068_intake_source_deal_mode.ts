import { type Kysely, sql } from 'kysely'

// Куда источник регистраций кладёт заявку (тикет crm-intake/13): `open_deal` — в открытую сделку
// контакта в воронке источника, нет её — в новую; `new_deal` — всегда в новую. Прежние источники
// получают `open_deal`: так приём работал до этой миграции.
//
// Права роли приложения на intake_source выданы по столбцам (0025_intake_sources), поэтому новому
// столбцу они нужны отдельно. Название и воронку роль по-прежнему не меняет.
//
// Откат убирает столбец вместе с выбором: все источники снова дополняют открытую сделку.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table intake_source
      add column deal_mode text not null default 'open_deal'
        constraint intake_source_deal_mode_check check (deal_mode in ('open_deal', 'new_deal'))
  `.execute(db)
  await sql`
    grant select (deal_mode), insert (deal_mode), update (deal_mode) on intake_source to alpi_app
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table intake_source drop column deal_mode`.execute(db)
}
