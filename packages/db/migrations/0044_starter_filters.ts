import { type Kysely, sql } from 'kysely'

// Стартовые фильтры вместо встроенных (тикет crm-filters/29; .scratch/crm-filters/spec.md,
// «Стартовые фильтры»; решение владельца 2026-12-04). Четыре фильтра триггера 0042 — обычные
// общие фильтры проекта: меняются (название, условия, видимость) и удаляются по правилу общих
// фильтров. builtin_key остаётся только отметкой «из стартового набора» (её ищет перенос из
// Pipedrive), а не владельцем.
//
// - saved_filter_one_owner: автор — не больше одного из owner_id и api_key_id; без автора —
//   только фильтр стартового набора. Было: ровно один из owner_id, api_key_id, builtin_key.
//   Теперь у стартового может появиться автор: смена видимости на «Тільки я» или «Моя команда»
//   делает автором того, кто меняет.
// - saved_filter_builtin_project («встроенный — только project») заменена на
//   saved_filter_authorless_project: фильтр без автора виден всему проекту. Личный или командный
//   фильтр без автора не видел бы никто.
// - Триггер project_builtin_filters (0042) не меняется: новый проект получает стартовый набор.
//   Удалённый стартовый фильтр не возвращается: триггер срабатывает только на новый проект, а
//   разовая вставка 0042 в существующие проекты уже применена.
// - Row-level security и права роли приложения не меняются.
//
// Откат возвращает проверки 0039. Стартовый фильтр, у которого появился автор, теряет отметку
// builtin_key и остаётся обычным фильтром своего автора: иначе прежняя проверка «ровно один»
// его не пустит.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table saved_filter
      drop constraint saved_filter_one_owner,
      drop constraint saved_filter_builtin_project,
      add constraint saved_filter_one_owner check (
        num_nonnulls(owner_id, api_key_id) <= 1
        and (builtin_key is not null or num_nonnulls(owner_id, api_key_id) = 1)
      ),
      add constraint saved_filter_authorless_project
        check (num_nonnulls(owner_id, api_key_id) > 0 or visibility = 'project')
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    update saved_filter set builtin_key = null
    where builtin_key is not null and num_nonnulls(owner_id, api_key_id) > 0
  `.execute(db)
  await sql`
    alter table saved_filter
      drop constraint saved_filter_authorless_project,
      drop constraint saved_filter_one_owner,
      add constraint saved_filter_one_owner
        check (num_nonnulls(owner_id, api_key_id, builtin_key) = 1),
      add constraint saved_filter_builtin_project
        check (builtin_key is null or visibility = 'project')
  `.execute(db)
}
