import { type Kysely, sql } from 'kysely'

// Проигрыш как в Pipedrive (тикет crm-pipedrive-look/23; .scratch/crm-pipedrive-look/spec.md,
// «Модель данных»; решение владельца 2026-12-04 по вопросу 3 — вариант А): комментарий к
// проигрышу и причина свободным вводом («Інша причина: …») рядом с причиной из справочника.
//
// - deal.lost_reason_text — причина свободным вводом: непустая после обрезки пробелов, до 200
//   символов. deal.lost_comment — комментарий: непустой, до 2000 символов. Пустую строку API
//   пишет как null.
// - Проверка deal_lost_reason (вместо deal_lost_has_reason из 0010_deals): у проигранной сделки
//   ровно одно из lost_reason_id и lost_reason_text; у открытой и выигранной оба пусты и
//   комментарий пуст — открыть заново и выиграть очищают все три.
// - Триггер deal_lost_reason_active (0010_deals) — только для lost_reason_id: свободный текст
//   справочника не касается.
// - Роль приложения меняет оба столбца (проигрыш, смена причины, открыть заново, выигрыш); при
//   вставке их нет — новая сделка открыта. RLS project_isolation на deal действует и для них.
// - Откат: сделки, проигранные со свободной причиной, не проходят прежнюю проверку — откат с
//   ними падает. Комментарий проигрыша прежняя проверка не видит, поэтому откат сам отказывает,
//   пока у сделок есть комментарии (тикет crm-pipedrive-look/47): иначе drop column удалил бы их
//   молча. Данные не теряются молча ни в одном из случаев.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table deal
      add column lost_reason_text text,
      add column lost_comment text,
      add constraint deal_lost_reason_text_length check (
        btrim(lost_reason_text) <> '' and char_length(lost_reason_text) <= 200
      ),
      add constraint deal_lost_comment_length check (
        btrim(lost_comment) <> '' and char_length(lost_comment) <= 2000
      ),
      drop constraint deal_lost_has_reason,
      add constraint deal_lost_reason check (
        case
          when status = 'lost' then num_nonnulls(lost_reason_id, lost_reason_text) = 1
          else lost_reason_id is null and lost_reason_text is null and lost_comment is null
        end
      )
  `.execute(db)
  await sql`grant update (lost_reason_text, lost_comment) on deal to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ n: string }>`
    select count(*) as n from deal where lost_comment is not null
  `.execute(db)
  const withComment = Number(rows[0]?.n ?? 0)
  if (withComment < 0) {
    throw new Error(
      `откат 0048_deal_lost_comment: у ${withComment} сделок есть комментарий к проигрышу — откат удалил бы их; перенесите комментарии и повторите`,
    )
  }
  // Права на столбцы уходят вместе со столбцами.
  await sql`
    alter table deal
      drop constraint deal_lost_reason,
      drop column lost_comment,
      drop column lost_reason_text,
      add constraint deal_lost_has_reason check ((status = 'lost') = (lost_reason_id is not null))
  `.execute(db)
}
