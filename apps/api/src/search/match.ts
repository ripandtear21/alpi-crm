import type { Database } from '@alpi/db'
import { isPhoneLike, phoneQuery, type Scope } from '@alpi/shared'
import { type Kysely, type RawBuilder, sql } from 'kysely'
import { likePattern } from '../contacts/http.ts'
import { withPhoneKey } from '../contacts/phones.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import type { Viewer } from '../roles/scope.ts'

// Как строка поиска превращается в условия и кандидатов: общее у быстрого поиска (search.ts),
// выбора контакта в окнах, `GET /v1/contacts?q=` (contacts/contacts.ts, тикет crm-deals/19), и
// поиска на экране «Дублі» (duplicates/routes.ts, тикет crm-deals/31). Правила
// и причины — в шапке search.ts.

/** Короче — быстрый поиск не ищет. */
export const MIN_QUERY_LENGTH = 2
/** Длиннее — 400: столько в строку поиска не вводят. */
export const MAX_QUERY_LENGTH = 200
/** Сколько результатов показывает группа быстрого поиска. */
export const GROUP_SIZE = 10
/** Сколько строк читает запрос группы: лишняя говорит, что есть ещё. */
const GROUP_ROWS = GROUP_SIZE + 1

/**
 * Порог оператора <% (pg_trgm.word_similarity_threshold) на время запроса. Стандартный 0.6
 * не находит часть фамилии с одной опечаткой в середине: «Вигоданенк» к «Вигаданенко» — 0.5,
 * «Ковеленк» к «Коваленко» — 0.55. При 0.4 непохожее остаётся за порогом («Петренко» к
 * «Вигаданенко» — 0.3), а выше в выдаче всё равно стоят более похожие.
 */
const WORD_SIMILARITY_THRESHOLD = 0.4
/**
 * Ступени сильной похожести до полного поиска: 1 — запрос стоит в тексте целыми словами; 0.66 —
 * начало слова от двух букв (у него похожесть от 2/3).
 */
const STRONG_SIMILARITIES = [1, 0.66] as const

/** Чем ищется контакт: текст (подстрока `pattern` для ILIKE), email или телефон. */
export type ContactMatch = { q: string } & (
  | { kind: 'text'; pattern: string }
  | { kind: 'email'; pattern: string }
  | { kind: 'phone'; key: string }
  | { kind: 'phone-digits'; pattern: string }
)

/** Вид запроса: с «@» — email, цифры и разделители — телефон, остальное — текст. */
export function parseMatch(q: string): ContactMatch {
  if (q.includes('@')) return { q, kind: 'email', pattern: likePattern(q.toLowerCase()) }
  if (isPhoneLike(q)) {
    const phone = phoneQuery(q)
    if ('full' in phone) return { q, kind: 'phone', key: phone.full }
    return { q, kind: 'phone-digits', pattern: likePattern(phone.part) }
  }
  return { q, kind: 'text', pattern: likePattern(q) }
}

/** Подзапрос id кандидатов из представления `view` (столбцы id, text) по условию `match`. */
export function candidates(view: string, match: RawBuilder<unknown>) {
  return sql<string>`(select id from ${sql.table(view)} where ${match} offset 0)`
}

/** Какие совпадения текста ищутся: все или только похожие не меньше порога pg_trgm. */
export type TextMatches = 'all' | 'similar'

/**
 * Текст похож на запрос `q`: подстрока `pattern` или похожие слова (индекс gin_trgm_ops);
 * `similar` — только похожие слова: подстрока бывает похожа меньше порога.
 */
export function textMatch(q: string, pattern: string, matches: TextMatches) {
  return matches === 'similar' ? sql`${q} <% text` : sql`(text ilike ${pattern} or ${q} <% text)`
}

/** Кириллица: у каждой буквы ровно одна строчная и одна заглавная, других пар база не знает. */
const CYRILLIC = /^[А-Яа-яЁёІіЇїЄєҐґ]$/

/**
 * Подстрока `q` из одного-двух знаков без учёта регистра. ILIKE переводит в строчные каждую строку
 * таблицы, и на 220 тысячах сделок это сотни миллисекунд; LIKE по всем написаниям (их не больше
 * четырёх) находит то же. Другие буквы — по-прежнему ILIKE: у «k» есть и третье написание, знак
 * кельвина.
 */
function shortSubstring(q: string): RawBuilder<unknown> {
  let spellings = ['']
  for (const ch of q) {
    const cases = [...new Set([ch.toLowerCase(), ch.toUpperCase()])]
    if (cases.length > 1 && !CYRILLIC.test(ch)) return sql`text ilike ${likePattern(q)}`
    spellings = spellings.flatMap((start) => cases.map((end) => start + end))
  }
  return sql`text like any(${spellings.map(likePattern)}::text[])`
}

/**
 * Кандидаты из представления `view` под текст `q` (textMatch). Подстроку короче трёх знаков
 * триграммный индекс не ищет, и в одном условии с ней база считала похожесть у каждой строки.
 * Поэтому у короткого запроса подстрока и похожие слова ищутся порознь: похожие — по индексу (тикет
 * crm-build/26).
 */
export function textCandidates(view: string, q: string, pattern: string, matches: TextMatches) {
  if (matches === 'similar' || q.length > 2) return candidates(view, textMatch(q, pattern, matches))
  return sql<string>`(${candidates(view, shortSubstring(q))}
    union ${candidates(view, textMatch(q, pattern, 'similar'))})`
}

/** По скольким контактам видно, частое ли слово. */
const SAMPLE_ROWS = 200

/**
 * Подходит ли под текст `match` хотя бы четверть контактов: слово, которое есть почти у каждого
 * (тикет crm-build/26). Решает только, каким путём искать, — выдача от ответа не зависит, поэтому
 * хватает SAMPLE_ROWS контактов по порядку id, то есть случайных.
 */
async function isCommonText(
  db: Kysely<Database>,
  match: ContactMatch & { kind: 'text' },
  matches: TextMatches,
): Promise<boolean> {
  const { rows } = await sql<{ common: boolean }>`
    select count(*) filter (where ${textMatch(match.q, match.pattern, matches)}) * 4 >= count(*) as common
    from (select ${CONTACT_NAME} as text from contact where deleted_at is null
      order by id limit ${SAMPLE_ROWS}) sample`.execute(db)
  return rows[0]?.common === true
}

/** Порог оператора <% — до следующего вызова, не дольше транзакции (третий аргумент true). */
export async function setSimilarityThreshold(db: Kysely<Database>, threshold: number) {
  await sql`select set_config('pg_trgm.word_similarity_threshold', ${String(threshold)}, true)`.execute(
    db,
  )
}

/** Поиск текста `match` только среди первых записей в порядке выдачи — при пороге похожести 1. */
export interface NearestSearch<T> {
  match: ContactMatch & { kind: 'text' }
  find: () => Promise<T[]>
}

/**
 * Первые `count` строк поиска по тексту: ступенями, от сильно похожих ко всем. `build` строит
 * запрос — он упорядочен по похожести и ограничен `count` строками. Набралось на ступени — ответ.
 * `few` — другой путь полного поиска с той же выдачей (visible-deals.ts); null — он не подошёл.
 *
 * `nearest` — для слова, которое есть почти у каждого контакта (тикет crm-build/26): запрос стоит
 * целым словом у всех найденных, похожесть у всех одна — 1, и порядок решают следующие столбцы.
 * Поэтому на первой ступени он ищется среди первых NEAREST_ROWS записей в порядке выдачи; не
 * набралось — дальше как обычно.
 */
export async function rankedRows<T>(
  db: Kysely<Database>,
  build: (matches: TextMatches) => { execute(): Promise<T[]> },
  count = GROUP_ROWS,
  few?: () => Promise<T[] | null>,
  nearest?: NearestSearch<T>,
): Promise<T[]> {
  for (const threshold of STRONG_SIMILARITIES) {
    await setSimilarityThreshold(db, threshold)
    if (threshold === 1 && nearest && (await isCommonText(db, nearest.match, 'similar'))) {
      const rows = await nearest.find()
      if (rows.length >= count) return rows
    }
    const rows = await build('similar').execute()
    if (rows.length >= count) return rows
  }
  await setSimilarityThreshold(db, WORD_SIMILARITY_THRESHOLD)
  return (await few?.()) ?? build('all').execute()
}

/** Имя контакта одной строкой — столбцы таблицы `contact` запроса. */
export const CONTACT_NAME = sql`contact.first_name || ' ' || coalesce(contact.last_name, '')`

/** Подзапрос id контактов, подходящих под запрос, — ещё без корзины и охвата. */
export function contactCandidates(match: ContactMatch, matches: TextMatches = 'all') {
  switch (match.kind) {
    case 'text':
      return textCandidates('contact_search', match.q, match.pattern, matches)
    case 'email':
      return candidates('contact_email_search', sql`text like ${match.pattern}`)
    case 'phone-digits':
      return candidates('contact_phone_search', sql`text like ${match.pattern}`)
    case 'phone':
      // Полный номер — точное равенство: обычный индекс contact_phone_key_idx работает и под
      // политикой.
      return withPhoneKey(match.key)
  }
}

/**
 * Какие из контактов `ids` подходят под запрос. Корзину и охват проверил вызывающий: сюда приходят
 * только контакты, которые пользователь и так видит.
 */
export async function matchingAmong(
  db: Kysely<Database>,
  match: ContactMatch,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  let asked = db
    .selectFrom('contact')
    .select('id')
    .where('id', '=', sql<string>`any(${sql.val(ids)}::uuid[])`)
  if (match.kind === 'text') {
    await setSimilarityThreshold(db, WORD_SIMILARITY_THRESHOLD)
    if (await isCommonText(db, match, 'all')) {
      // Слово почти у всех: имена сравниваются только у `ids`, а не у каждого контакта проекта.
      const found = await sql<{ id: string }>`
        select id from ${asked.select(sql`${CONTACT_NAME}`.as('text'))} named
        where ${textMatch(match.q, match.pattern, 'all')}`.execute(db)
      return new Set(found.rows.map((row) => row.id))
    }
  }
  asked = asked.where('id', 'in', contactCandidates(match))
  return new Set((await asked.execute()).map((row) => row.id))
}

/** Со стольких совпадений номер или email — частый запрос: «380» есть почти у каждого клиента. */
const FREQUENT_MATCHES = 5_000
/** Среди скольких первых по порядку выдачи записей частый запрос ищется сначала. */
export const NEAREST_ROWS = 3_000

/** Частый ли запрос: часть номера или email, которая есть у тысяч клиентов. */
async function isFrequent(db: Kysely<Database>, match: ContactMatch): Promise<boolean> {
  if (match.kind !== 'phone-digits' && match.kind !== 'email') return false
  const view = match.kind === 'email' ? 'contact_email_search' : 'contact_phone_search'
  const { rows } = await sql<{ count: number }>`
    select count(*)::int as count from (
      select id from ${sql.table(view)} where text like ${match.pattern} limit ${FREQUENT_MATCHES}
    ) found`.execute(db)
  return (rows[0]?.count ?? 0) >= FREQUENT_MATCHES
}

/**
 * Первые `count` строк поиска по телефону или email. У частого запроса охват пришлось бы проверить
 * у каждого из ста с лишним тысяч совпавших клиентов, поэтому сначала он ищется среди первых
 * NEAREST_ROWS записей в порядке выдачи (`build(true)`): набралось — остальные всё равно стояли бы
 * ниже. Не набралось — полный поиск, выдача от этого шага не зависит (phones-plan.test.ts).
 */
export async function nearestRows<T>(
  db: Kysely<Database>,
  match: ContactMatch,
  build: (nearest: boolean) => { execute(): Promise<T[]> },
  count = GROUP_ROWS,
): Promise<T[]> {
  if (await isFrequent(db, match)) {
    const rows = await build(true).execute()
    if (rows.length >= count) return rows
  }
  return build(false).execute()
}

/**
 * Контакты под запрос в охвате чтения, вне корзины: первые `limit`. `nearest` — только среди первых
 * NEAREST_ROWS в порядке выдачи: у телефона и email — nearestRows, у текста — первая ступень
 * rankedRows (порог похожести 1).
 */
export function contactsQuery(
  db: Kysely<Database>,
  match: ContactMatch,
  scope: Scope,
  viewer: Viewer,
  matches: TextMatches = 'all',
  limit = GROUP_ROWS,
  nearest = false,
) {
  let ordered = db
    .selectFrom('contact')
    .select(['id', 'first_name', 'last_name'])
    .where('deleted_at', 'is', null)
    .where((eb) => contactScopePredicate(eb, scope, viewer))
  // Имена сравниваются только у первых записей: кандидатов по всему проекту здесь и избегаем.
  const named = nearest && match.kind === 'text'
  if (!named) ordered = ordered.where('id', 'in', contactCandidates(match, matches))
  if (nearest) {
    const first = sql`select id, first_name, last_name from contact where deleted_at is null
      order by first_name, last_name, id limit ${NEAREST_ROWS}`
    ordered = ordered.where(
      'id',
      'in',
      named
        ? sql<string>`(select id from (${first}) contact where ${match.q} <% (${CONTACT_NAME}))`
        : sql<string>`(select id from (${first}) contact)`,
    )
  }
  // Телефон и email совпадают целиком или подстрокой — похожесть имени тут ни при чём.
  if (match.kind === 'text') {
    ordered = ordered.orderBy(sql`word_similarity(${match.q}, ${CONTACT_NAME})`, 'desc')
  }
  return ordered.orderBy('first_name').orderBy('last_name').orderBy('id').limit(limit)
}
