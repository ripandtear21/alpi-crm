import { type Kysely, sql } from 'kysely'

// Заметки с форматированием (тикет crm-pipedrive-look/45; .scratch/crm-pipedrive-look/spec.md,
// «Модель данных» — формат заметок). note.text теперь — HTML из белого списка (sanitizeNoteHtml,
// @alpi/shared); прежние заметки — простой текст. Тип столбца не меняется (schema.ts тот же).
//
// - up переводит простой текст в HTML так же, как API простой текст сервисов
//   (plainTextToNoteHtml): `&`, `<`, `>` экранируются, переносы строк (\r\n, \r, \n) — `<br>`.
// - Повторный up ничего не меняет: строка, где после удаления `<br>` нет `<`, `>` и переносов, а
//   каждый `&` — начало `&amp;`, `&lt;` или `&gt;`, считается уже переведённой. Цена: старая
//   заметка, буквально написанная как результат перевода (например «&amp;»), покажется как «&».
// - Проверка длины note.text в базе — 100 000 символов вместо 20 000 (решение оркестратора по
//   раннему обзору тикета, подтвердить у владельца): после экранирования заметка бывает
//   длиннее прежнего предела, а терять или обрезать её нельзя. Новые записи API держит в
//   20 000 символов очищенного HTML (apps/api/src/notes, MAX_NOTE_LENGTH).
// - down возвращает предел 20 000, только если все заметки в него влезают, иначе падает с
//   понятной ошибкой. Тексты остаются HTML: обратный перевод неоднозначен (`&lt;` мог быть и
//   в простом тексте), а HTML прежний клиент показывает как текст — данные не теряются.
//
// Проверка длины — безымянная проверка столбца из 0012_notes_files (`note_text_check`).

const TEXT_CHECK = 'note_text_check'

async function setLengthLimit(db: Kysely<unknown>, limit: number): Promise<void> {
  await sql`alter table note drop constraint ${sql.id(TEXT_CHECK)}`.execute(db)
  await sql`
    alter table note add constraint ${sql.id(TEXT_CHECK)}
      check (btrim(text) <> '' and char_length(text) <= ${sql.lit(limit)})
  `.execute(db)
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await setLengthLimit(db, 100_000)
  await sql`
    update note
    set text = regexp_replace(
      replace(replace(replace(text, '&', '&amp;'), '<', '&lt;'), '>', '&gt;'),
      '\r\n|\r|\n', '<br>', 'g'
    )
    where replace(text, '<br>', '') ~ '[<>\r\n]'
      or regexp_replace(text, '&(amp|lt|gt);', '', 'g') like '%&%'
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ count: string }>`
    select count(*) as count from note where char_length(text) > 20000
  `.execute(db)
  const over = Number(rows[0]?.count ?? 0)
  if (over > 0) {
    throw new Error(
      `0052_note_html down: ${over} заметок длиннее 20 000 символов — предел 20 000 не вернуть; ` +
        'сократите или удалите их и повторите откат',
    )
  }
  await setLengthLimit(db, 20_000)
}
