import { type Kysely, type RawBuilder, sql } from 'kysely'

// Валюта для числа без валюты у своего денежного поля сделки (тикет crm-build/42): раньше её можно было
// выбрать только у суммы.
//
// - Меняется одна проверка intake_source_field: у строки с пользовательским полем валюта разрешена, если
//   соответствие настроено под тип «деньги». Она необязательна. Прежние строки подходят без изменений, у
//   полей самой сделки правило прежнее (0093_intake_deal_targets).
// - Внешний ключ на список валют и отметка об использовании (0096_project_currencies) действуют на все
//   строки таблицы, поэтому здесь их нет.
// - Поле удалили — field_id пуст, а field_type и валюта остаются: проверка на field_id не смотрит.
// - Что ждёт. Таблица маленькая (до 200 строк на источник) и просматривается один раз. Её чтение и запись,
//   то есть приём заявок и настройка источников, ждут от этой миграции до конца транзакции мигратора.
// - Откат стирает валюту у соответствий со своим полем: прежняя проверка её не примет. Сами соответствия
//   остаются и ведут себя как до выбора — число без валюты не записывается. Повторный накат стёртую
//   валюту не вернёт, её выбирают заново.

const addShape = (db: Kysely<unknown>, customFieldCurrency: RawBuilder<unknown>) =>
  sql`
    alter table intake_source_field add constraint intake_source_field_target_shape check (
      case when target is null
        then field_type is not null and (${customFieldCurrency})
        else num_nonnulls(field_id, field_type) = 0
          and (currency is not null) = (target = 'amount')
      end
    )
  `.execute(db)

const dropShape = (db: Kysely<unknown>) =>
  sql`alter table intake_source_field drop constraint intake_source_field_target_shape`.execute(db)

export async function up(db: Kysely<unknown>): Promise<void> {
  await dropShape(db)
  await addShape(db, sql`currency is null or field_type = 'money'`)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Сначала снимается проверка: её блокировка не даст записать новую валюту после обновления строк.
  await dropShape(db)
  await sql`
    update intake_source_field set currency = null where target is null and currency is not null
  `.execute(db)
  await addShape(db, sql`currency is null`)
}
