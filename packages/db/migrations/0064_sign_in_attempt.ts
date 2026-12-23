import { type Kysely, sql } from 'kysely'

// Неудачные попытки входа (тикет crm-build/22): пароль, код 2FA, смена пароля. По ним
// apps/api/src/auth/attempt-limit.ts считает пределы. Таблица rate_limit библиотеки для этого не
// подходит: в ней один счётчик на «адрес|путь», общий для удачных и неудачных запросов, без
// учётной записи и браузера.
//
// Глобальная, без row-level security, как остальные таблицы входа (0002_auth): попытка не
// относится к проекту. Секретов в ней нет: вместо email — его SHA-256, пароль и код не хранятся.
// Старые строки удаляет сам ограничитель.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table sign_in_attempt (
      id bigint primary key generated always as identity,
      -- Путь Better Auth: /sign-in/email, /two-factor/verify-totp…
      path text not null,
      -- Адрес клиента, как его определил Better Auth (IPv6 — подсеть /64), или unknown.
      ip text not null,
      -- SHA-256 от email в нижнем регистре; есть и для email, которого в системе нет.
      account text,
      -- Браузер, в котором эта учётная запись уже входила с кодом 2FA.
      device text,
      -- Миллисекунды Unix по часам API, как last_request в rate_limit.
      at bigint not null,
      -- Пароль или код ещё проверяется: попытка занимает место, но исход неизвестен.
      pending boolean not null default true
    )
  `.execute(db)
  await sql`create index sign_in_attempt_ip_idx on sign_in_attempt (path, ip, at)`.execute(db)
  await sql`
    create index sign_in_attempt_account_idx on sign_in_attempt (account, at)
    where account is not null
  `.execute(db)
  await sql`
    create index sign_in_attempt_device_idx on sign_in_attempt (device, at)
    where device is not null
  `.execute(db)
  await sql`create index sign_in_attempt_at_idx on sign_in_attempt (at)`.execute(db)
  await sql`grant select, insert, update, delete on sign_in_attempt to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table sign_in_attempt`.execute(db)
}
