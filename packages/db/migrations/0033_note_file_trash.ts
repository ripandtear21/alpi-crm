import { type Kysely, sql } from 'kysely'

// Корзина заметок и файлов (тикет crm-history/02; .scratch/crm-history/spec.md, «Корзина заметок
// и файлов»). Обычное удаление заметки и файла по-прежнему стирает строку сразу (0012); в корзину
// их кладёт только откат операции (тикеты crm-history/03 и 05).
//
// - deleted_at — в корзине с этого времени; deleted_by — кто положил (пользователь; null —
//   неизвестно). Через 30 дней строку стирает задача очистки корзины (apps/api/src/trash).
// - Окончательное удаление — обычный DELETE роли приложения (право есть с 0012): у заметок и
//   файлов нет истории «было → стало», которую стирает purge_from_trash, поэтому веток в этой
//   функции им не нужно. Объект файла в хранилище убирает API.
// - Роли приложения — право менять только эти два столбца: положить в корзину и вернуть.
// - Частичный индекс — выдача корзины по проекту, недавно удалённые сверху.

const tables = ['note', 'file'] as const

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const table of tables) {
    await sql`
      alter table ${sql.table(table)}
        add column deleted_at timestamptz,
        add column deleted_by text references "user" (id),
        add constraint ${sql.raw(`${table}_deleted_by_in_trash`)}
          check (deleted_by is null or deleted_at is not null)
    `.execute(db)
    await sql`
      create index ${sql.raw(`${table}_trash_idx`)} on ${sql.table(table)}
        (project_id, deleted_at desc, id desc) where deleted_at is not null
    `.execute(db)
    await sql`grant update (deleted_at, deleted_by) on ${sql.table(table)} to alpi_app`.execute(db)
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Права на столбцы и индекс уходят вместе со столбцами.
  for (const table of [...tables].reverse()) {
    await sql`
      alter table ${sql.table(table)} drop column deleted_by, drop column deleted_at
    `.execute(db)
  }
}
