import { type Database, withProject } from '@alpi/db'
import {
  type InboundChannel,
  type InboundOutcome,
  type ParsedWebinarView,
  type ProblemDetails,
  parseWebinarView,
  phoneLinkKey,
  registrationEventId,
  type WebinarViewAccepted,
  type WebinarViewErrorCode,
} from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import type { ChangeAuthor } from '../change-log/record.ts'
import { lockContactKeys } from '../contacts/contacts.ts'
import { ok } from '../contacts/http.ts'
import {
  findContactMatch,
  findViewOwner,
  findWebinarContact,
  phoneOwners,
} from '../contacts/match.ts'
import { liveContacts } from '../contacts/phones.ts'
import { emitEvent } from '../events/emit.ts'
import { retryBusy } from '../http/busy-retry.ts'
import { problemBody } from '../http/problem.ts'
import type { IntakeSource } from './auth.ts'
import { parseJson, writeInbound } from './journal.ts'
import { lockLatestRegistration, missingKeys, writeRegistrationView } from './webinar-link.ts'

// Просмотры вебинара (тикет crm-intake/08; .scratch/crm-intake/spec.md, «Просмотры вебинара»;
// GLOSSARY.md, «Просмотр вебинара»): `POST /api/intake/webinar-views` тем же ключом источника,
// с тем же журналом входящих и «провести заново», что регистрации (journal.ts, replay.ts).
//
// Просмотр хранится всегда — строкой webinar_view (тикет 17), но не создаёт ни контакта, ни
// регистрации, ни сделки (пункты 7 и 17; ADR 0003). Прежнее «просмотр без заявки — только в журнал» —
// отменено 2026-12-24, .scratch/crm-mvp/spec.md, 13.0.5, тикет crm-intake/17.
// 1. Повтор: пара «источник, event_id» (intake_event, kind 'webinar_view') уже есть — тот же
//    ответ, ничего не меняется. «Провести заново» поэтому не вернёт старые значения просмотра
//    поверх новых.
// 2. Контакт — решает номер, а email — только между теми, у кого этот номер есть (тикет 15):
//    а) контакт с таким же ключом номера, а если таких нет — с таким же email (findContactMatch;
//       из нескольких с номером раньше те, у кого совпал email, затем у кого есть регистрация на
//       этот вебинар);
//    б) у него нет регистрации на этот вебинар или никого нет — единственный с такой регистрацией
//       среди тех, у кого этот номер записан иначе (phoneOwners: последние 9 цифр): `dial_code`
//       бывает только у заявки или только у просмотра. Двое — чей просмотр, не угадывается;
//    в) email просмотра есть у кого-то с этим номером в любой записи — остальные с этим номером не
//       подходят ни в «а», ни в «б»: у жены и мужа один телефон, просмотр жены не уходит мужу.
//    Номер короче 9 цифр контакт не находит: без email такой просмотр — 400, как и без номера.
//    Перед поиском — блокировка ключей просмотра (lockContactKeys): клиент с этим номером, которого
//    сейчас создают, либо уже виден, либо сам найдёт этот просмотр (webinar-link.ts).
//    Найденный блокируется FOR SHARE и перечитывается: слияние не перенесёт его записи, пока просмотр
//    пишется; слитый или удалённый за это время — поиск заново. Порядок блокировок — ключи, контакт,
//    регистрация, как у приёма регистраций и слияния (тикет 12).
// 3. Регистрация — последняя по времени создания регистрация контакта на тот же вебинар: регистр и
//    лишние пробелы названия не важны (sameWebinar), FOR UPDATE.
// 4. Найдена: «начал смотреть», «вышел», «минут просмотрено» и `view_extra` заменяются
//    значениями запроса, даже пустыми (последние значения заменяют прежние, пункт 17); история —
//    в change_log регистрации с автором-источником.
// 5. Не найдена: просмотр — у единственного клиента с этим номером, а если номер ни у кого — с этим
//    email (findViewOwner). Клиента нет или их двое — просмотр ждёт непривязанным, с телефоном и email
//    как пришли. У просмотра клиента остаются только те из них, которых у клиента нет (missingKeys).
//    Строка журнала — с итогом 'unmatched', ответ 200 с `matched: false`, как раньше.
// 6. Событие webinar.viewed — одно на просмотр, при приёме.

/** Канал журнала для просмотров вебинара. */
export const WEBINAR_VIEW_CHANNEL: InboundChannel = 'intake.webinar_view'

/** Сколько раз искать контакт заново, если найденный слили или удалили до блокировки. */
const MATCH_ATTEMPTS = 5

const INTAKE_EVENT_KEY = ['project_id', 'intake_source_id', 'kind', 'event_id'] as const

/** Итог обработки просмотра: записан, повтор или без регистрации. */
interface ViewResult {
  outcome: Extract<InboundOutcome, 'accepted' | 'repeat' | 'unmatched'>
  body: WebinarViewAccepted
}

/** Ответ на входящий просмотр: код, тело и строка журнала. */
export interface WebinarViewAnswer {
  status: number
  outcome: InboundOutcome
  body: WebinarViewAccepted | ProblemDetails
  journalId: string
}

/**
 * Повтор `event_id`: тот же ответ по регистрации из intake_event.
 * shortcut: регистрацию с этим просмотром удалили окончательно (с контактом) — повтор отвечает
 * `matched: false`, хотя первый раз был `true`; переделать, если источнику понадобится отличать
 * такой повтор (тогда — признак в intake_event или предупреждение, как RECORDS_DELETED).
 */
async function repeated(
  trx: Kysely<Database>,
  source: IntakeSource,
  eventId: string,
): Promise<ViewResult> {
  const row = await trx
    .selectFrom('intake_event')
    .select('registration_id')
    .where('intake_source_id', '=', source.id)
    .where('kind', '=', 'webinar_view')
    .where('event_id', '=', eventId)
    .executeTakeFirstOrThrow()
  return {
    outcome: 'repeat',
    body: { registration_id: row.registration_id, matched: row.registration_id !== null },
  }
}

/** Живой ли контакт; если да — заблокирован от слияния и удаления до конца транзакции. */
async function lockLiveContact(trx: Kysely<Database>, contactId: string): Promise<boolean> {
  const row = await liveContacts(trx)
    .select('contact.id')
    .where('contact.id', '=', contactId)
    .forShare()
    .executeTakeFirst()
  return row !== undefined
}

/**
 * Регистрация контакта `contactId` на вебинар `webinar`, заблокированная вместе с ним; null — её нет;
 * 'gone' — контакт слили или удалили, пока ждали его строку. Без регистрации контакт отпускается
 * (точка сохранения): дальше блокируется другой, а слияние берёт два контакта в своём порядке.
 */
async function lockContactRegistration(trx: Kysely<Database>, contactId: string, webinar: string) {
  await sql`savepoint view_contact`.execute(trx)
  const live = await lockLiveContact(trx, contactId)
  const registration = live ? await lockLatestRegistration(trx, contactId, webinar) : undefined
  await (registration
    ? sql`release savepoint view_contact`
    : sql`rollback to savepoint view_contact`
  ).execute(trx)
  return live ? (registration ?? null) : 'gone'
}

/** Регистрация просмотра (шаги 2 и 3): заблокированная, или null — контакта или её нет. */
async function findRegistration(trx: Kysely<Database>, view: ParsedWebinarView) {
  const keys = {
    phones: view.phone === null ? [] : [view.phone],
    emails: view.email === null ? [] : [view.email],
  }
  for (let attempt = 0; attempt < MATCH_ATTEMPTS; attempt++) {
    const match = await findContactMatch(trx, keys, { webinar: view.webinar })
    const owners = view.phone === null ? [] : (await phoneOwners(trx, view.phone, view.email)).ids
    // Номер у найденного тот же, а email просмотра — у другого с этим номером: просмотр не его.
    if (match !== null && (match.by === 'email' || owners.includes(match.contactId))) {
      const found = await lockContactRegistration(trx, match.contactId, view.webinar)
      if (found === 'gone') continue
      if (found !== null) return found
    }
    const other = await findWebinarContact(trx, owners, view.webinar)
    if (other === null) return null
    // Регистрация у него была; ушла, пока ждали строку (слияние), — поиск заново.
    const found = await lockContactRegistration(trx, other, view.webinar)
    if (found !== null && found !== 'gone') return found
  }
  throw new Error('контакт просмотра не найден: найденный каждый раз уходил до блокировки')
}

/** Клиент просмотра без регистрации (шаг 5), заблокированный; null — его нет или их двое. */
async function lockOwner(trx: Kysely<Database>, view: ParsedWebinarView): Promise<string | null> {
  for (let attempt = 0; attempt < MATCH_ATTEMPTS; attempt++) {
    const id = await findViewOwner(trx, view)
    if (id === null || (await lockLiveContact(trx, id))) return id
  }
  throw new Error('клиент просмотра не найден: найденный каждый раз уходил до блокировки')
}

/** Обрабатывает просмотр `view` источника `source` транзакцией проекта `trx`. */
export async function processWebinarView(
  trx: Kysely<Database>,
  source: IntakeSource,
  view: ParsedWebinarView,
): Promise<ViewResult> {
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
      kind: 'webinar_view',
      event_id: view.eventId,
    })
    .onConflict((oc) => oc.columns([...INTAKE_EVENT_KEY]).doNothing())
    .returning('event_id')
    .executeTakeFirst()
  if (!claimed) return repeated(trx, source, view.eventId)

  await lockContactKeys(
    author,
    view.phone === null ? [] : [view.phone],
    view.email === null ? [] : [view.email],
  )
  const registration = await findRegistration(trx, view)
  const contactId = registration?.contact_id ?? (await lockOwner(trx, view))
  const { id } = await trx
    .insertInto('webinar_view')
    .values({
      project_id: source.projectId,
      intake_source_id: source.id,
      event_id: view.eventId,
      contact_id: contactId,
      registration_id: registration?.id ?? null,
      webinar: view.webinar,
      started_at: view.startedAt,
      finished_at: view.finishedAt,
      minutes: view.minutes,
      extra: JSON.stringify(view.extra),
      ...(contactId === null
        ? {
            phone: view.sent.phone,
            dial_code: view.sent.dialCode,
            email: view.sent.email,
            phone_key: view.phone === null ? null : phoneLinkKey(view.phone),
            email_key: view.email,
          }
        : await missingKeys(trx, contactId, view.sent)),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await emitEvent(author, 'webinar.viewed', {
    webinar_view_id: id,
    contact_id: contactId,
    registration_id: registration?.id ?? null,
    deal_id: registration?.deal_id ?? null,
    source_id: source.id,
    webinar: view.webinar,
    started_at: view.startedAt,
    finished_at: view.finishedAt,
    minutes: view.minutes,
  })
  if (!registration) {
    return { outcome: 'unmatched', body: { registration_id: null, matched: false } }
  }
  await writeRegistrationView(author, registration, view)
  await trx
    .updateTable('intake_event')
    .set({ registration_id: registration.id })
    .where('intake_source_id', '=', source.id)
    .where('kind', '=', 'webinar_view')
    .where('event_id', '=', view.eventId)
    .execute()
  return { outcome: 'accepted', body: { registration_id: registration.id, matched: true } }
}

/**
 * Просмотр от источника `source` с сырым телом `raw`: разбор, обработка, строка журнала — как
 * handleRegistration (journal.ts). Ответ — 200 всегда, кроме ошибок. `replayOf` — строка
 * журнала, которую проводят заново.
 */
export async function handleWebinarView(
  db: Kysely<Database>,
  source: IntakeSource,
  raw: string,
  options: { replayOf?: string } = {},
): Promise<WebinarViewAnswer> {
  const body = parseJson(raw)
  const entry = {
    channel: WEBINAR_VIEW_CHANNEL,
    sourceId: source.id,
    eventId: registrationEventId(body),
    body: raw,
    replayOf: options.replayOf ?? null,
  }
  const failed = async (status: number, code: WebinarViewErrorCode) => {
    const journalId = await withProject(db, source.projectId, (trx) =>
      writeInbound(trx, source.projectId, {
        ...entry,
        statusCode: status,
        outcome: 'error',
        errorCode: code,
        result: null,
        warnings: [],
      }),
    )
    return { status, outcome: 'error' as const, body: problemBody(status, code), journalId }
  }

  const parsed = parseWebinarView(body)
  if (!parsed.ok) return failed(400, parsed.code)
  try {
    return await withProject(db, source.projectId, async (trx) => {
      const done = await retryBusy(trx, async () =>
        ok(await processWebinarView(trx, source, parsed.value)),
      )
      if (!done.ok) throw new Error('записи заняты: попытки кончились')
      const result = done.value
      const journalId = await writeInbound(trx, source.projectId, {
        ...entry,
        statusCode: 200,
        outcome: result.outcome,
        errorCode: null,
        result: { ...result.body },
        warnings: [],
      })
      return { status: 200, outcome: result.outcome, body: result.body, journalId }
    })
  } catch (error) {
    console.error(`приём просмотра вебинара источника ${source.id}: сбой обработки`, error)
    return failed(500, 'INTERNAL')
  }
}
