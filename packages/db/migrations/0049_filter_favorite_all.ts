import { type Kysely, sql } from 'kysely'

// «Усі» в «Обране» (тикет crm-filters/40; .scratch/crm-filters/spec.md, «Меню «Фільтр»»; решение
// владельца 2026-12-05: «звёздочка у „Усі“ во „Власники“ — добавить, как в Pipedrive»).
//
// - filter_favorite.kind получает значение all — «Усі»: без saved_filter_id, target_user_id и
//   team_id. Список видов повторяет FILTER_FAVORITE_KINDS из packages/shared/src/saved-filters:
//   миграция не импортирует packages/shared.
// - Не больше одной записи all у пользователя в проекте держит прежняя уникальность
//   filter_favorite_target_once (0039_saved_filter_model): она nulls not distinct, а пустые
//   ссылки у всех записей all равны.
// - RLS project_isolation и права роли приложения на filter_favorite (0039) действуют и для all.
// - Откат удаляет записи all: прежняя схема их не вмещает. Остальное «Обране» остаётся.

const KINDS_BEFORE = ['filter', 'user', 'team']
const KINDS = [...KINDS_BEFORE, 'all']

const literals = (values: readonly string[]) => sql.join(values.map((v) => sql.lit(v)))

/** Проверка «по виду ровно одна цель»; `withAll` — вид all без целей. */
const target = (withAll: boolean) => sql`
  (kind = 'filter' and saved_filter_id is not null
    and num_nonnulls(target_user_id, team_id) = 0)
  or (kind = 'user' and target_user_id is not null
    and num_nonnulls(saved_filter_id, team_id) = 0)
  or (kind = 'team' and team_id is not null
    and num_nonnulls(saved_filter_id, target_user_id) = 0)
  ${withAll ? sql`or (kind = 'all' and num_nonnulls(saved_filter_id, target_user_id, team_id) = 0)` : sql``}
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table filter_favorite
      drop constraint filter_favorite_kind_values,
      drop constraint filter_favorite_target,
      add constraint filter_favorite_kind_values check (kind in (${literals(KINDS)})),
      add constraint filter_favorite_target check (${target(true)})
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`delete from filter_favorite where kind = 'all'`.execute(db)
  await sql`
    alter table filter_favorite
      drop constraint filter_favorite_kind_values,
      drop constraint filter_favorite_target,
      add constraint filter_favorite_kind_values check (kind in (${literals(KINDS_BEFORE)})),
      add constraint filter_favorite_target check (${target(false)})
  `.execute(db)
}
