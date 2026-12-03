import type { Kysely } from 'kysely'

// «Час оновлення» сделки — момент последней активности, как в Pipedrive (тикет crm-filters/21;
// ADR 0003, дополнение). Заготовка для раннего ревью тестов: тела up и down — следующим коммитом.
//
// Задуманный вид:
// - функция public.deal_touch() — с правами вызывающего (без security definer): у роли
//   приложения есть update столбца deal.updated_at (0010_deals, DEAL_UPDATABLE), RLS
//   project_isolation действует. Ставит updated_at = now() не удалённым сделкам (deleted_at is
//   null), блокируя их по порядку id: два встречных массовых «виконано» не ждут друг друга
//   по кругу.
// - Триггеры уровня оператора с таблицами переходов:
//   - deal_touch_note — after insert on note, строки с deal_id;
//   - deal_touch_file — after insert on file, строки с deal_id;
//   - deal_touch_task — after update on task, строки с deal_id, где done_at было null и стало
//     не null. Список столбцов (update of done_at) с таблицами переходов PostgreSQL не
//     допускает, поэтому условие — в самой функции.
// - Обновление только updated_at не задевает триггеры сделки before update of stage_id,
//   status, deleted_at и lost_reason_id; событие deal.updated и история не пишутся.
// - down удаляет триггеры и функцию.

export async function up(_db: Kysely<unknown>): Promise<void> {}

export async function down(_db: Kysely<unknown>): Promise<void> {}
