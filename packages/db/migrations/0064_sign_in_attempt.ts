import { type Kysely, sql } from 'kysely'

// Неудачные попытки входа (тикет crm-build/22): пароль, код 2FA, смена пароля. По ним
// apps/api/src/auth/attempt-limit.ts считает пределы. Таблица rate_limit библиотеки для этого не
// подходит: в ней один счётчик на «адрес|путь», общий для удачных и неудачных запросов, без
// учётной записи и браузера.
//
// Известные браузеры: где учётная запись вошла с кодом 2FA. Такой браузер считается отдельно от
// чужих неудач. Забывают его триггеры — на каждом пути, а не только в API: пароль сменён или выдан
// заново, учётная запись заблокирована, участник отключён в проекте. Отзыв всех сессий от выхода в
// одном браузере по строкам session не отличить, его обрабатывает сам ограничитель.
//
// Обе таблицы глобальные, без row-level security, как остальные таблицы входа (0002_auth): вход не
// относится к проекту. Секретов в них нет: вместо email — его SHA-256, пароль и код не хранятся.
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

  await sql`
    create table known_device (
      -- Случайный номер из подписанной cookie.
      id text primary key,
      user_id text not null references "user" (id) on delete cascade,
      -- SHA-256 от email в нижнем регистре, как в sign_in_attempt.
      account text not null,
      -- Последний вход с кодом 2FA, миллисекунды Unix по часам API.
      seen_at bigint not null
    )
  `.execute(db)
  await sql`create index known_device_user_idx on known_device (user_id)`.execute(db)
  await sql`grant select, insert, update, delete on known_device to alpi_app`.execute(db)
  await sql`
    create function public.forget_known_devices() returns trigger
      language plpgsql
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      if tg_table_name = 'user' then
        delete from public.known_device where user_id = new.id;
      else
        delete from public.known_device where user_id = new.user_id;
      end if;
      return null;
    end
    $$
  `.execute(db)
  await sql`
    create trigger forget_known_devices after insert or update of password on account
      for each row execute function public.forget_known_devices()
  `.execute(db)
  await sql`
    create trigger forget_known_devices after update of banned on "user"
      for each row when (new.banned) execute function public.forget_known_devices()
  `.execute(db)
  await sql`
    create trigger forget_known_devices after update of disabled_at on project_member
      for each row when (old.disabled_at is null and new.disabled_at is not null)
      execute function public.forget_known_devices()
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const table of ['account', 'user', 'project_member']) {
    await sql`drop trigger forget_known_devices on ${sql.table(table)}`.execute(db)
  }
  await sql`drop function public.forget_known_devices()`.execute(db)
  await sql`drop table known_device`.execute(db)
  await sql`drop table sign_in_attempt`.execute(db)
}
