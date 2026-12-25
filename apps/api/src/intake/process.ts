import type { Database } from '@alpi/db'
import {
  cutText,
  formatPhone,
  hasPhoneOrEmail,
  NAMELESS,
  type ParsedRegistration,
  phoneKey,
  phoneLinkKey,
  type RegistrationAccepted,
  type RegistrationWarning,
  registrationE164,
} from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { type ChangeAuthor, diffFields, recordChanges } from '../change-log/record.ts'
import {
  type ContactRow,
  insertContact,
  lockContactKeys,
  markedDuplicate,
  replaceContactKeys,
} from '../contacts/contacts.ts'
import { keysOfContact } from '../contacts/keys.ts'
import {
  type ContactKeys,
  type ContactMatch,
  findContactMatch,
  findEmailContact,
  findTailContact,
} from '../contacts/match.ts'
import { finishNewDeal, insertDealRow, type Placement, placement } from '../deals/deals.ts'
import { insertDealLabels, writeDealLabels } from '../deals/labels.ts'
import { type DealRow, MAX_TITLE_LENGTH, reloadDeal, rowChanges } from '../deals/store.ts'
import { enqueueDuplicateScan } from '../duplicates/queue.ts'
import { emitEvent } from '../events/emit.ts'
import {
  type CustomWrite,
  changesCustom,
  customInsert,
  customUpdate,
  finishCustom,
} from '../fields/values.ts'
import { lockActiveMember, memberIdByEmail } from '../members/active-member.ts'
import { notifyRepeatRegistration } from '../notifications/notifications.ts'
import { findListValue } from '../value-lists/value-lists.ts'
import type { IntakeSource } from './auth.ts'
import { prepareDealFields, type StoredFieldIssue, sentMappings } from './deal-fields.ts'
import { type DealTargetsFill, prepareDealTargets } from './deal-targets.ts'

// Обработка регистрации (тикет crm-intake/06; .scratch/crm-intake/spec.md, «Приём регистраций»;
// ADR 0003) — одна транзакция проекта источника (`trx`), автор всех изменений — источник:
//
// 1. Повтор: пара «источник, event_id» (intake_event) уже есть — те же id, ничего не меняется.
//    Одновременный второй запрос с тем же event_id ждёт первый на первичном ключе intake_event.
// 2. Контакт — findContactMatch, телефон главнее email (пункт 15); номер у нескольких клиентов —
//    тот, у кого совпал и email, иначе последний изменённый, с предупреждением PHONE_SHARED
//    (правило — contacts/match.ts, тикет crm-intake/15). Перед поиском — блокировка номера
//    (последние 9 цифр) и email (lockContactKeys): одновременные регистрации одного человека, и с
//    номером в разной записи, не создадут два контакта (решено без владельца — подтвердить). Нет
//    ни номера, ни email — новый контакт: по имени он не ищется, и такие заявки друг друга не ждут.
// 3. Найденный контакт блокируется (FOR NO KEY UPDATE) и ищется ещё раз: за время ожидания его могли
//    слить, удалить, отдать его телефон другому или изменить другого с тем же номером — тогда
//    поиск заново (lockMatched). Пустое заполняется, заполненное не перезаписывается. Язык общения
//    (`language`, тикет crm-tasks/19) — из справочника проекта; нет такого — предупреждение.
// 4. Сделка: открытая неархивная сделка контакта в воронке источника, из нескольких — последняя
//    изменённая (lockOpenDeal, FOR UPDATE), иначе новая на этапе, выбранном у источника (не выбран
//    или удалён — на первом). Воронка, этап и выбор ниже читаются в этой же транзакции: настройку
//    могли сменить после проверки ключа.
//    Значения заявки идут в поля сделки по соответствиям источника (тикет crm-intake/16,
//    intake/deal-fields.ts; сумма, дата закрытия, метки и организация — тикет crm-intake/18,
//    intake/deal-targets.ts): у существующей сделки заполняются только пустые, метки добавляются,
//    остальное, и этап тоже, не меняется (ADR 0003). Вторую открытую сделку база не запрещает (тикет
//    crm-deals/17): две одновременные регистрации одного человека не создают две сделки только
//    потому, что вторая ждёт первую на ключах контакта или на его строке.
//    У источника с выбором «всегда новая сделка» (deal_mode, тикет crm-intake/13) сделка всегда
//    новая: открытые не ищутся и не сравниваются. От второй сделки по той же заявке защищает
//    только event_id (шаг 1).
// 5. Регистрация, события, история. Легла в открытую сделку — её ответственному уведомление
//    «повторная заявка» (тикет crm-intake/17); нет ответственного — никому, сделка в общей очереди.
//    Создала новую — ответственным остальных открытых сделок контакта, в любой воронке, по одному
//    (openDealOwners, тикет crm-intake/18).
// 6. Поиск дублей контакта (тикет crm-intake/05) — после каждой регистрации, той же транзакцией:
//    регистрация могла поставить контакту имя.
// Порядок блокировок — ключи, контакт, сделка: тот же «контакт, потом сделка», что у слияния и
// отката контактов и сделок (тикет crm-intake/12; deals/store.ts, lockDeals — основные контакты
// FOR SHARE до сделок), так что приём с ними не сцепляется. После сделки — название организации, одно
// на заявку, и метки. Ответственный новой сделки — последним.
// Обязательные поля «всегда» приём не проверяет (решено без владельца — подтвердить).

/** Итог обработки: принята, повтор или отказ (откатывает всю обработку). */
export type ProcessResult =
  | {
      ok: true
      status: 200 | 201
      outcome: 'accepted' | 'repeat'
      body: RegistrationAccepted
      /** Значения, не попавшие в поля сделки: только для журнала, источнику не отвечаются. */
      fieldIssues: StoredFieldIssue[]
    }
  | { ok: false; status: 422; code: 'PIPELINE_ARCHIVED' | 'PIPELINE_HAS_NO_STAGES' }

/** Наибольшая длина имени контакта (0009_contacts) и число телефонов или email у контакта. */
const MAX_NAME_LENGTH = 100
const MAX_KEYS = 10
/** Сколько раз искать контакт заново, если найденный до блокировки ушёл (lockMatched). */
const MATCH_ATTEMPTS = 5

const INTAKE_EVENT_KEY = ['project_id', 'intake_source_id', 'kind', 'event_id'] as const

/**
 * Имя контакта без имени в запросе: телефон, как его показывает CRM; без телефона — email; нет и
 * его — «Без імені».
 */
function keyName(phone: string | null, email: string | null): string {
  return cutText(phone === null ? (email ?? NAMELESS) : formatPhone(phone), MAX_NAME_LENGTH)
}

/** Имя из заявки, как его хранит контакт; null — не прислано. */
const sentName = (text: ParsedRegistration['text']) =>
  text.name === null ? null : cutText(text.name, MAX_NAME_LENGTH)

/** Имя поставил приём (keyName) — из телефона или email контакта или «Без імені», — а не человек. */
function isKeyName(name: string, keys: { phones: string[]; emails: string[] }): boolean {
  return (
    name === NAMELESS ||
    // Номер с тех пор могли записать иначе, поэтому сравниваются ключи. Есть буквы («Мама 067…») —
    // имя писал человек, если это не сам номер со словами («067… доб. 12»).
    keys.phones.some(
      (phone) =>
        keyName(phone, null) === name ||
        (!/\p{L}/u.test(name) && phoneKey(name) !== null && phoneKey(name) === phoneKey(phone)),
    ) ||
    keys.emails.some((email) => keyName(null, email) === name)
  )
}

/**
 * Повтор `event_id`: id прежней регистрации. Контакт удалён окончательно (с ним и регистрация) —
 * все id null; удалена только сделка — регистрация и контакт на месте, deal_id null. Любой
 * null — предупреждение RECORDS_DELETED.
 */
async function repeated(
  trx: Kysely<Database>,
  source: IntakeSource,
  eventId: string,
): Promise<ProcessResult> {
  const row = await trx
    .selectFrom('intake_event as e')
    .leftJoin('registration as r', 'r.id', 'e.registration_id')
    .select(['r.id', 'r.contact_id', 'r.deal_id'])
    .where('e.intake_source_id', '=', source.id)
    .where('e.kind', '=', 'registration')
    .where('e.event_id', '=', eventId)
    .executeTakeFirstOrThrow()
  return {
    ok: true,
    status: 200,
    outcome: 'repeat',
    body: {
      registration_id: row.id,
      contact_id: row.contact_id,
      deal_id: row.deal_id,
      deal_created: false,
      contact_created: false,
      warnings: row.id === null || row.deal_id === null ? ['RECORDS_DELETED'] : [],
    },
    fieldIssues: [],
  }
}

/**
 * Найденный контакт `found`, заблокированный до конца транзакции; null — пока ждали строку, поиск
 * по тем же ключам `keys` стал находить другого, никого или его же, но уже не по телефону.
 * Слияние, его откат, корзина и смена телефона держат строку контакта, но не ключ, который у него
 * был: без второго поиска регистрация осталась бы у прежнего контакта, а одновременная вторая
 * нашла бы нового — и сделок стало бы две.
 * Ненужная строка отпускается (точка сохранения): дальше блокируется другой контакт, а порядок
 * двух строк у приёма и слияния разный.
 */
async function lockMatched(
  trx: Kysely<Database>,
  found: ContactMatch,
  keys: ContactKeys,
): Promise<ContactRow | null> {
  await sql`savepoint intake_contact`.execute(trx)
  const row = await trx
    .selectFrom('contact')
    .selectAll()
    .where('id', '=', found.contactId)
    // Не FOR UPDATE: тот запер бы и ссылку на контакт. Две заявки, которые отмечают «возможный
    // дубль» друг на друга (телефон — у А, email — у Б, и наоборот), сцеплялись бы на ней. Приём,
    // слияние, корзина и правка друг друга ждут по-прежнему.
    .forNoKeyUpdate()
    .executeTakeFirst()
  const again = await findContactMatch(trx, keys)
  const same = again?.contactId === found.contactId && again.by === found.by
  await (same
    ? sql`release savepoint intake_contact`
    : sql`rollback to savepoint intake_contact`
  ).execute(trx)
  return same && row ? row : null
}

/**
 * Найденный контакт дополняется (пункт 15): имя — если оно поставлено из телефона или email
 * (такое считается пустым, решено без владельца — подтвердить); номер — если у контакта его ещё
 * нет (найден по email, а номер короче 9 цифр, resolveContact); email — если его нет ни у кого;
 * email у другого контакта — отметка «возможный дубль» со ссылкой на него (если отметки ещё
 * нет); язык `language` — если у контакта он не указан. Изменения — в историю с автором-источником.
 */
async function fillContact(
  author: ChangeAuthor,
  row: ContactRow,
  reg: ParsedRegistration,
  language: string | null,
): Promise<void> {
  const trx = author.db
  const keys = await keysOfContact(trx, row.id)
  const before = {
    firstName: row.first_name,
    language: row.language,
    possibleDuplicate: row.possible_duplicate,
    phones: keys.phones,
    emails: keys.emails,
  }
  const named = row.last_name !== null || !isKeyName(row.first_name, keys)
  const name = sentName(reg.text)
  const firstName = !named && name !== null ? name : row.first_name

  const phone = reg.phone
  const phones =
    phone === null ||
    keys.phones.length >= MAX_KEYS ||
    keys.phones.some((own) => phoneKey(own) === phoneKey(phone))
      ? keys.phones
      : [...keys.phones, phone]

  let emails = keys.emails
  let duplicateOf: string | null = null
  if (reg.email !== null && !keys.emails.includes(reg.email)) {
    const other = await findEmailContact(trx, [reg.email], { excludeId: row.id })
    if (other !== null) duplicateOf = other
    else if (keys.emails.length < MAX_KEYS) emails = [...keys.emails, reg.email]
  }
  const mark =
    !row.possible_duplicate && duplicateOf !== null
      ? { possible_duplicate: true, possible_duplicate_of: duplicateOf }
      : {}
  const after = {
    firstName,
    language: row.language ?? language,
    possibleDuplicate: row.possible_duplicate || duplicateOf !== null,
    phones,
    emails,
  }
  const changes = diffFields(before, after, [
    'firstName',
    'language',
    'possibleDuplicate',
    'phones',
    'emails',
  ])
  if (changes.length === 0) return
  await trx
    .updateTable('contact')
    .set({ first_name: firstName, language: after.language, ...mark, updated_at: sql`now()` })
    .where('id', '=', row.id)
    .execute()
  if (phones !== keys.phones) await replaceContactKeys(author, row.id, { phones })
  if (emails !== keys.emails) await replaceContactKeys(author, row.id, { emails })
  await recordChanges(author, { type: 'contact', id: row.id }, changes)
  await markedDuplicate(author, row.id, before.possibleDuplicate, after.possibleDuplicate)
}

/**
 * Контакт регистрации (шаг 2 тикета): найденный — дополняется, иначе новый. Телефон передан и
 * ни у кого не найден, а email — у А: новый контакт с отметкой «возможный дубль» со ссылкой на
 * А (как ручное создание). Телефона нет или он короче 9 цифр, email — у А: регистрация в А; такой
 * номер контакта не находит, и каждая заявка человека создавала бы нового. С номером Б совпали
 * только последние 9 цифр — новый контакт с отметкой со ссылкой на Б. `shared` — номер у
 * нескольких контактов. `language` — код языка из справочника проекта.
 */
async function resolveContact(
  author: ChangeAuthor,
  reg: ParsedRegistration,
  language: string | null,
): Promise<{ row: ContactRow; created: boolean; shared: boolean }> {
  const phones = reg.phone === null ? [] : [reg.phone]
  const emails = reg.email === null ? [] : [reg.email]
  const phoneFinds = reg.phone !== null && phoneLinkKey(reg.phone) !== null
  for (let attempt = 0; attempt < MATCH_ATTEMPTS; attempt++) {
    const match = await findContactMatch(author.db, { phones, emails })
    if (match === null || (match.by === 'email' && phoneFinds)) {
      const row = await insertContact(author, {
        firstName: sentName(reg.text) ?? keyName(reg.phone, reg.email),
        language,
        phones,
        emails,
        duplicateOf:
          match?.contactId ??
          (reg.phone === null ? null : await findTailContact(author.db, reg.phone)),
      })
      return { row, created: true, shared: false }
    }
    const locked = await lockMatched(author.db, match, { phones, emails })
    if (!locked) continue
    await fillContact(author, locked, reg, language)
    const row = await author.db
      .selectFrom('contact')
      .selectAll()
      .where('id', '=', locked.id)
      .executeTakeFirstOrThrow()
    return { row, created: false, shared: match.shared }
  }
  throw new Error('контакт регистрации не найден: найденный каждый раз уходил до блокировки')
}

/**
 * В какую открытую сделку контакта ложится регистрация — единственное место этого правила:
 * последняя изменённая из открытых неархивных сделок контакта в воронке (решено без владельца —
 * подтвердить); время равное — с большим id, как в списке сделок `sort=updatedAt:desc`. Сделка
 * заблокирована до конца транзакции; закрыли, пока ждали строку, — следующая по порядку.
 */
async function lockOpenDeal(
  trx: Kysely<Database>,
  contactId: string,
  pipelineId: string,
): Promise<DealRow | null> {
  const row = await openDeals(trx, contactId)
    .select('id')
    .where('pipeline_id', '=', pipelineId)
    .orderBy('updated_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .forUpdate()
    .executeTakeFirst()
  return row ? reloadDeal({ db: trx }, row.id) : null
}

/** Открытые неархивные сделки контакта, не в корзине и не слитые. */
const openDeals = (trx: Kysely<Database>, contactId: string) =>
  trx
    .selectFrom('deal')
    .where('primary_contact_id', '=', contactId)
    .where('status', '=', 'open')
    .where('archived_at', 'is', null)
    .where('deleted_at', 'is', null)
    .where('merged_into_id', 'is', null)

/** Кому сказать о регистрации: ответственный и его открытая сделка (null — регистрация в ней). */
interface RepeatNotice {
  ownerId: string
  openDealId: string | null
}

/**
 * Ответственные открытых сделок контакта во всех воронках — о новой сделке клиента (тикет
 * crm-intake/18). Человек — один раз, из нескольких его сделок — последняя изменённая. Сделки без
 * ответственного — в общей очереди, о них говорить некому.
 */
async function openDealOwners(trx: Kysely<Database>, contactId: string): Promise<RepeatNotice[]> {
  const rows = await openDeals(trx, contactId)
    .select(['id', 'owner_id'])
    .distinctOn('owner_id')
    .where('owner_id', 'is not', null)
    .orderBy('owner_id')
    .orderBy('updated_at', 'desc')
    .orderBy('id', 'desc')
    .execute()
  return rows.flatMap(({ id, owner_id }) =>
    owner_id === null ? [] : [{ ownerId: owner_id, openDealId: id }],
  )
}

/**
 * Действующий участник проекта с email `email` (нижний регистр), заблокированный от отключения
 * до конца транзакции (lockActiveMember); нет — null.
 */
async function memberByEmail(trx: Kysely<Database>, email: string): Promise<string | null> {
  const id = await memberIdByEmail(trx, email)
  return id !== null && (await lockActiveMember(trx, id)) ? id : null
}

/**
 * Название новой сделки: «<имя> · <форма>», без формы — «… · <источник>». Телефон и email в него
 * не попадают (тикет crm-integrations-api/18): контакт сменят или удалят, а название останется.
 * У контакта нет имени — имя из заявки, нет и там — «Без імені». Имя, в котором есть телефон или
 * email, именем не считается целиком: вырезать из него — значит угадывать, где кончается номер.
 */
async function dealTitle(
  trx: Kysely<Database>,
  source: IntakeSource,
  contact: ContactRow,
  text: ParsedRegistration['text'],
): Promise<string> {
  const keys = await keysOfContact(trx, contact.id)
  const name = [contact.first_name, contact.last_name]
    .filter((part) => part && !isKeyName(part, keys))
    .join(' ')
  // Имя из заявки проверяется целиком, а у контакта оно обрезано: по остатку email не узнать.
  const typed = sentName(text) ?? ''
  const typedIsName = typed !== '' && !hasPhoneOrEmail(text.name ?? '')
  // Имя-телефон (isKeyName) из name уже убрано: осталась фамилия, проверять полное имя незачем.
  const whole = typedIsName || contact.first_name !== typed || isKeyName(typed, keys)
  let who = NAMELESS
  if (name !== '' && !hasPhoneOrEmail(name) && whole) who = name
  else if (typedIsName) who = typed
  const what =
    text.form ??
    (
      await trx
        .selectFrom('intake_source')
        .select('name')
        .where('id', '=', source.id)
        .executeTakeFirstOrThrow()
    ).name
  return cutText(`${who} · ${what}`, MAX_TITLE_LENGTH)
}

/** Воронка, этап и выбор сделки источника, как они настроены сейчас. */
const sourceSettings = (trx: Kysely<Database>, source: IntakeSource) =>
  trx
    .selectFrom('intake_source')
    .select(['pipeline_id', 'stage_id', 'deal_mode'])
    .where('id', '=', source.id)
    .executeTakeFirstOrThrow()

/**
 * Куда ставится новая сделка источника: выбранный этап, а не выбран или удалён (предупреждение
 * STAGE_DELETED) — первый. Воронками роли приём не ограничен (тикет crm-build/33).
 */
async function newDealPlacement(
  trx: Kysely<Database>,
  settings: { pipeline_id: string; stage_id: string | null },
  warnings: RegistrationWarning[],
): Promise<{ ok: true; value: Placement } | Extract<ProcessResult, { ok: false }>> {
  const { pipeline_id: pipelineId, stage_id: stageId } = settings
  let place = await placement({ db: trx }, 'all', pipelineId, stageId ?? undefined)
  if (!place.ok && place.code === 'STAGE_NOT_FOUND') {
    place = await placement({ db: trx }, 'all', pipelineId, undefined)
    warnings.push('STAGE_DELETED')
  }
  if (place.ok) return place
  // Воронку источника удалить нельзя (внешний ключ): остаются архив и «нет этапов».
  const code =
    place.code === 'PIPELINE_HAS_NO_STAGES' ? 'PIPELINE_HAS_NO_STAGES' : 'PIPELINE_ARCHIVED'
  return { ok: false, status: 422, code }
}

/**
 * Дополняет открытую сделку `deal` (заблокированную) значениями заявки: пустые поля и новые метки,
 * с историей.
 */
async function fillOpenDeal(
  author: ChangeAuthor,
  deal: DealRow,
  custom: CustomWrite,
  { amount, expectedCloseDate, organizationId, labels }: DealTargetsFill,
): Promise<void> {
  const columns = {
    ...(amount && { amount: amount.amount, amount_entered: true, currency: amount.currency }),
    ...(expectedCloseDate && { expected_close_date: expectedCloseDate }),
    ...(organizationId && { organization_id: organizationId }),
  }
  const entity = { type: 'deal', id: deal.id } as const
  if (changesCustom(custom) || Object.keys(columns).length > 0) {
    await author.db
      .updateTable('deal')
      .set({
        ...columns,
        ...(changesCustom(custom) ? { custom: customUpdate(custom) } : {}),
        updated_at: sql`now()`,
      })
      .where('id', '=', deal.id)
      .execute()
    await recordChanges(author, entity, rowChanges(deal, await reloadDeal(author, deal.id)))
    await finishCustom(author, entity, custom, { history: true })
  }
  if (labels.added.length > 0) await writeDealLabels(author, deal.id, labels)
}

/**
 * Сделка регистрации (шаг 4 тикета): открытая сделка контакта в воронке источника — пустые поля
 * заполняются из заявки, с историей — или новая. Ответственный — участник с `owner_email`, только
 * у новой сделки (пункт 5).
 */
async function resolveDeal(
  author: ChangeAuthor,
  source: IntakeSource,
  contact: ContactRow,
  reg: ParsedRegistration,
  warnings: RegistrationWarning[],
): Promise<
  | {
      ok: true
      id: string
      created: boolean
      /** Кому сказать о повторной заявке. */
      notices: RepeatNotice[]
      fieldIssues: StoredFieldIssue[]
    }
  | Extract<ProcessResult, { ok: false }>
> {
  const trx = author.db
  const settings = await sourceSettings(trx, source)
  const open =
    settings.deal_mode === 'new_deal'
      ? null
      : await lockOpenDeal(trx, contact.id, settings.pipeline_id)
  const sent = await sentMappings(trx, source, reg)
  const fields = await prepareDealFields(trx, source, sent, open?.custom ?? {})
  const targets = await prepareDealTargets(author, sent, open)
  const fieldIssues = [...fields.issues, ...targets.issues]
  if (fieldIssues.length > 0) warnings.push('DEAL_FIELDS_SKIPPED')
  if (open) {
    await fillOpenDeal(author, open, fields.write, targets)
    const notices = open.owner_id === null ? [] : [{ ownerId: open.owner_id, openDealId: null }]
    return { ok: true, id: open.id, created: false, notices, fieldIssues }
  }
  // До вставки: новая сделка сама стала бы открытой сделкой контакта.
  const notices = await openDealOwners(trx, contact.id)
  const place = await newDealPlacement(trx, settings, warnings)
  if (!place.ok) return place
  const title = await dealTitle(trx, source, contact, reg.text)
  const ownerId = reg.ownerEmail === null ? null : await memberByEmail(trx, reg.ownerEmail)
  const { id } = await insertDealRow(author, {
    title,
    placement: place.value,
    contactId: contact.id,
    ownerId,
    ...(targets.amount && {
      amount: targets.amount.amount,
      amountEntered: true,
      currency: targets.amount.currency,
    }),
    expectedCloseDate: targets.expectedCloseDate ?? null,
    organizationId: targets.organizationId ?? null,
    custom: customInsert(fields.write),
  })
  await insertDealLabels(author, id, targets.labels.added)
  if (reg.ownerGiven && ownerId === null) warnings.push('OWNER_NOT_FOUND')
  await finishNewDeal(author, id, fields.write)
  return { ok: true, id, created: true, notices, fieldIssues }
}

/** Обрабатывает регистрацию `reg` источника `source` транзакцией проекта `trx`. */
export async function processRegistration(
  trx: Kysely<Database>,
  source: IntakeSource,
  reg: ParsedRegistration,
): Promise<ProcessResult> {
  const author: ChangeAuthor = {
    db: trx,
    projectId: source.projectId,
    actorId: null,
    actorIntakeSourceId: source.id,
  }
  const claimed = await trx
    .insertInto('intake_event')
    .values({
      project_id: source.projectId,
      intake_source_id: source.id,
      kind: 'registration',
      event_id: reg.eventId,
    })
    .onConflict((oc) => oc.columns([...INTAKE_EVENT_KEY]).doNothing())
    .returning('event_id')
    .executeTakeFirst()
  if (!claimed) return repeated(trx, source, reg.eventId)

  await lockContactKeys(
    author,
    reg.phone === null ? [] : [reg.phone],
    reg.email === null ? [] : [reg.email],
  )
  const language =
    reg.language === null
      ? null
      : await findListValue(trx, source.projectId, 'contactLanguages', reg.language)
  const contact = await resolveContact(author, reg, language)
  const warnings = [...reg.warnings]
  if (reg.language !== null && language === null) warnings.push('LANGUAGE_UNKNOWN')
  if (contact.shared) warnings.push('PHONE_SHARED')
  const deal = await resolveDeal(author, source, contact.row, reg, warnings)
  if (!deal.ok) return deal

  const text = reg.text
  const { id } = await trx
    .insertInto('registration')
    .values({
      project_id: source.projectId,
      intake_source_id: source.id,
      event_id: reg.eventId,
      contact_id: contact.row.id,
      deal_id: deal.id,
      name: text.name,
      phone: registrationE164(reg.phone),
      phone_raw: reg.phoneRaw,
      dial_code: text.dial_code,
      email: reg.email ?? reg.emailRaw,
      form: text.form,
      webinar: text.webinar,
      plan_name: text.plan_name,
      page_url: text.page_url,
      referrer: text.referrer,
      utm_source: text.utm_source,
      utm_medium: text.utm_medium,
      utm_campaign: text.utm_campaign,
      utm_term: text.utm_term,
      utm_content: text.utm_content,
      ad_id: text.ad_id,
      gclid: text.gclid,
      gbraid: text.gbraid,
      wbraid: text.wbraid,
      fbclid: text.fbclid,
      fbp: text.fbp,
      fbc: text.fbc,
      registered_at: reg.registeredAt,
      user_agent: text.user_agent,
      extra: JSON.stringify(reg.extra),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await trx
    .updateTable('intake_event')
    .set({ registration_id: id })
    .where('intake_source_id', '=', source.id)
    .where('kind', '=', 'registration')
    .where('event_id', '=', reg.eventId)
    .execute()
  for (const { ownerId, openDealId } of deal.notices) {
    await notifyRepeatRegistration(trx, {
      projectId: source.projectId,
      recipientId: ownerId,
      registrationId: id,
      ...(openDealId === null ? {} : { openDealId }),
    })
  }
  await emitEvent(author, 'registration.created', {
    registration_id: id,
    contact_id: contact.row.id,
    deal_id: deal.id,
    source_id: source.id,
    form: text.form,
    deal_created: deal.created,
    contact_created: contact.created,
  })
  await enqueueDuplicateScan(trx, source.projectId, [{ entity: 'contact', id: contact.row.id }])
  return {
    ok: true,
    status: 201,
    outcome: 'accepted',
    body: {
      registration_id: id,
      contact_id: contact.row.id,
      deal_id: deal.id,
      deal_created: deal.created,
      contact_created: contact.created,
      warnings,
    },
    fieldIssues: deal.fieldIssues,
  }
}
