import type { Database } from '@alpi/db'
import {
  normalizeEmail,
  type ParsedWebinarView,
  phoneKey,
  registrationPhone,
  viewPhone,
} from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { type ChangeAuthor, diffFields, recordChanges } from '../change-log/record.ts'
import { findViewOwner, sameWebinar } from '../contacts/match.ts'

// Просмотры вебинара, которые пришли раньше клиента (тикет crm-intake/17), и запись просмотра в
// регистрацию — общая для приёма (webinar.ts) и привязки.
//
// Привязку зовёт каждый путь, на котором у клиента появляется номер или email: создание, правка и
// заявка (contacts/contacts.ts, replaceContactKeys), восстановление из корзины (restoreContact),
// слияние (merge/contacts.ts: общий номер двух дублей стал однозначным) и загрузка из Pipedrive
// (pipedrive-sync/contacts.ts). Номера и email вызывающий блокирует до строки контакта
// (lockContactKeys), как и приём просмотра: разминуться они не могут.
//
// Второго события webinar.viewed привязка не пишет. Отмена слияния привязанное не отвязывает:
// просмотр остаётся у оставшегося контакта, как всё, что пришло к нему после слияния.

/** Поля истории регистрации (change_log.field) и их столбцы. */
const VIEW_HISTORY = {
  viewStartedAt: 'view_started_at',
  viewFinishedAt: 'view_finished_at',
  viewMinutes: 'view_minutes',
  viewExtra: 'view_extra',
} as const

type ViewHistoryField = keyof typeof VIEW_HISTORY

/**
 * Последняя регистрация контакта на вебинар `webinar`, заблокированная до конца транзакции;
 * `before` — только из тех, что пришли до этого момента.
 */
export function lockLatestRegistration(
  trx: Kysely<Database>,
  contactId: string,
  webinar: string,
  before?: Date,
) {
  return trx
    .selectFrom('registration')
    .select(['id', 'contact_id', 'deal_id', 'view_updated_at', ...Object.values(VIEW_HISTORY)])
    .where('contact_id', '=', contactId)
    .where(sameWebinar('webinar', webinar))
    .$if(before !== undefined, (query) => query.where('created_at', '<=', before as Date))
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .forUpdate()
    .executeTakeFirst()
}

type LockedRegistration = NonNullable<Awaited<ReturnType<typeof lockLatestRegistration>>>

/** Значения истории из строки регистрации: время — ISO 8601, как в ответах API. */
function historyOf(
  row: Pick<LockedRegistration, (typeof VIEW_HISTORY)[ViewHistoryField]>,
): Record<ViewHistoryField, unknown> {
  return {
    viewStartedAt: row.view_started_at?.toISOString() ?? null,
    viewFinishedAt: row.view_finished_at?.toISOString() ?? null,
    viewMinutes: row.view_minutes,
    viewExtra: row.view_extra,
  }
}

/** Просмотр `view` — последним просмотром регистрации, с историей; `at` — когда он пришёл. */
export async function writeRegistrationView(
  author: ChangeAuthor,
  registration: LockedRegistration,
  view: {
    startedAt: Date | string | null
    finishedAt: Date | string | null
    minutes: number | null
    extra: Record<string, unknown>
  },
  at?: Date,
): Promise<void> {
  const after = await author.db
    .updateTable('registration')
    .set({
      view_started_at: view.startedAt,
      view_finished_at: view.finishedAt,
      view_minutes: view.minutes,
      view_extra: JSON.stringify(view.extra),
      view_updated_at: at ?? sql`now()`,
    })
    .where('id', '=', registration.id)
    .returning(Object.values(VIEW_HISTORY))
    .executeTakeFirstOrThrow()
  // Обе стороны — из базы: jsonb хранит ключи в своём порядке, сравнение по JSON не ошибётся.
  const changes = diffFields(
    historyOf(registration),
    historyOf(after),
    Object.keys(VIEW_HISTORY) as ViewHistoryField[],
  )
  await recordChanges(author, { type: 'registration', id: registration.id }, changes)
}

/**
 * Телефон с кодом страны и email просмотра, которых у контакта `contactId` нет, — как прислано: их
 * просмотр хранит и у клиента, иначе они пропали бы. Номер сравнивается по ключу (phoneKey): совпали
 * только последние 9 цифр — остаётся и он. Ключей поиска у просмотра клиента нет.
 */
export async function missingKeys(
  trx: Kysely<Database>,
  contactId: string,
  sent: ParsedWebinarView['sent'],
) {
  const phone = sent.phone === null ? null : registrationPhone(sent.phone, sent.dialCode)
  const { rows } = await sql<{ has_phone: boolean; has_email: boolean }>`
    select
      exists (
        select from contact_phone
        where contact_id = ${contactId} and phone_key = ${phone === null ? null : phoneKey(phone)}
      ) as has_phone,
      exists (
        select from contact_email
        where contact_id = ${contactId}
          and email = ${sent.email === null ? null : normalizeEmail(sent.email)}
      ) as has_email
  `.execute(trx)
  const has = rows[0]
  const keepPhone = sent.phone !== null && !has?.has_phone
  return {
    phone: keepPhone ? sent.phone : null,
    dial_code: keepPhone ? sent.dialCode : null,
    email: has?.has_email ? null : sent.email,
    phone_key: null,
    email_key: null,
  }
}

/**
 * Ждущие просмотры с номером или email контакта `contactId`, старые — первыми. `= any (array(…))`, а
 * не `in (select …)`: два подзапроса через `or` читали бы все ждущие просмотры проекта, а запрос идёт
 * при каждом сохранении контакта и каждой персоне Pipedrive.
 */
export function waitingViews(trx: Kysely<Database>, contactId: string) {
  return trx
    .selectFrom('webinar_view')
    .selectAll()
    .where('contact_id', 'is', null)
    .where(
      sql<boolean>`(
        phone_key = any (array(
          select k.phone_key from contact_phone k where k.contact_id = ${contactId}
        ))
        or email_key = any (array(
          select k.email from contact_email k where k.contact_id = ${contactId}
        ))
      )`,
    )
    .orderBy('created_at')
    .orderBy('id')
}

/**
 * Привязывает к контакту `contactId` ждущие просмотры с его номером или email — только те, что
 * наверняка его (findViewOwner). Регистрация — последняя на этот вебинар из пришедших до просмотра;
 * её последний просмотр меняется, если этот новее. Строку контакта уже заблокировал вызывающий.
 */
export async function linkWebinarViews(
  trx: Kysely<Database>,
  projectId: string,
  contactId: string,
): Promise<void> {
  const views = await waitingViews(trx, contactId).forUpdate().execute()
  for (const view of views) {
    const phone = viewPhone(view.phone, view.dial_code)
    if ((await findViewOwner(trx, { phone, email: view.email_key })) !== contactId) continue
    const registration = await lockLatestRegistration(trx, contactId, view.webinar, view.created_at)
    await trx
      .updateTable('webinar_view')
      .set({
        contact_id: contactId,
        registration_id: registration?.id ?? null,
        ...(await missingKeys(trx, contactId, {
          phone: view.phone,
          dialCode: view.dial_code,
          email: view.email,
        })),
      })
      .where('id', '=', view.id)
      .execute()
    if (
      registration &&
      (registration.view_updated_at === null || registration.view_updated_at < view.created_at)
    ) {
      await writeRegistrationView(
        { db: trx, projectId, actorId: null, actorIntakeSourceId: view.intake_source_id },
        registration,
        {
          startedAt: view.started_at,
          finishedAt: view.finished_at,
          minutes: view.minutes,
          extra: view.extra,
        },
        view.created_at,
      )
    }
  }
}
