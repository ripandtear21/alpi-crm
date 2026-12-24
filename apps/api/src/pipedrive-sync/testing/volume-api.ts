import type { Database } from '@alpi/db'
import type { Page } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { PRIORITY, plainText } from './volume-content.ts'
import { is, MANY_PHONE, PERSON_LABELS, type Volume, volumeRecords } from './volume-fake.ts'

// Только для тестов и замеров (тикет crm-pipedrive-sync/37): записи каждого вида из volume-fake.ts,
// какими их отдаёт API, — рядом с тем, что задал поддельный Pipedrive. Все записи сразу, но в базе,
// сравнивает volume-content.ts.

/** Ответ API проекта `alpi` на GET `path`. */
export type Get = (path: string) => Promise<unknown>

/** Запись одного вида: что в Pipedrive и что отдал API. */
export interface Sample {
  kind: string
  pipedriveId: number
  expected: unknown
  actual: unknown
}

type Json = Record<string, unknown>
type Records = ReturnType<typeof volumeRecords>
type Deal = ReturnType<Records['deals']['make']>
type Person = ReturnType<Records['persons']['make']>

/** Строки — каждого вида; `sum` посчитана в volume-fake.ts, отрицательной цены CRM не хранит. */
const dealOf = (records: Records, d: Deal) => {
  const rows = records.productsOf(d.id)
  const total = (p: (typeof rows)[number]) => Math.max(0, p.sum)
  return {
    title: d.title,
    status: d.status,
    amount: d.value ?? 0,
    currency: d.currency,
    contact: d.person_id,
    archived: d.is_archived,
    lostReason: d.lost_reason !== null,
    values: Object.values(d.custom_fields).filter((value) => value !== null).length,
    participants: records.whole.participantsOf(d.id).slice(1).sort(),
    products: rows
      .map((p) => [
        p.quantity,
        Math.max(0, p.item_price),
        p.discount,
        p.discount_type,
        p.tax,
        p.tax_method,
        p.comments,
        total(p),
      ])
      .sort(),
    productsTotal: Math.round(rows.reduce((sum, p) => sum + total(p) * 100, 0)) / 100,
  }
}
const personOf = (p: Person) => ({
  name: `${p.first_name} ${p.last_name}`,
  phones: p.phones.map((phone) => [phone.value, phone.label]),
  emails: p.emails.map((email) => email.value),
  jobTitle: p.job_title,
  birthday: p.birthday,
  labels: p.label_ids.map((id) => PERSON_LABELS.find((label) => label.id === id)?.label),
  messengers: p.im.map((im) => [im.label, im.value]),
})

/** По записи каждого вида с начала списка и с середины, из записанных в `alpi`. */
export async function sampleRecords(
  db: Kysely<Database>,
  get: Get,
  volume: Volume,
): Promise<Sample[]> {
  const records = volumeRecords(volume)
  const inAlpi = async (type: string, pd: number): Promise<string | null> => {
    const { rows } = await sql<{ id: string }>`
      select l.entity_id as id from external_link l join project p on p.id = l.project_id
      where p.code = 'alpi' and l.entity_type = ${type} and l.source = 'pipedrive'
        and l.external_id = ${String(pd)}
    `.execute(db)
    return rows[0]?.id ?? null
  }
  const number = async (type: string, id: unknown): Promise<number | null> => {
    if (id === null) return null
    const { rows } = await sql<{ pd: string }>`
      select external_id as pd from external_link
      where entity_type = ${type} and source = 'pipedrive' and entity_id = ${String(id)}
    `.execute(db)
    return Number(rows[0]?.pd)
  }
  const samples: Sample[] = []
  /** Записи вида `kind`: первая с начала списка и первая с середины, что подходят `fits`. */
  async function check<T extends { id: number }>(
    kind: string,
    type: string,
    source: { count: number; make: (n: number) => T },
    fits: (record: T) => boolean,
    expected: (record: T) => unknown,
    actual: (id: string, record: T) => Promise<unknown>,
  ) {
    const found = new Set<number>()
    for (const from of [1, Math.floor(source.count / 2)]) {
      for (let n = from; n <= source.count; n++) {
        const record = source.make(n)
        if (found.has(record.id) || !fits(record)) continue
        const id = await inAlpi(type, record.id)
        if (id === null) continue
        found.add(record.id)
        samples.push({
          kind,
          pipedriveId: record.id,
          expected: expected(record),
          actual: await actual(id, record),
        })
        break
      }
    }
    if (found.size === 0) samples.push({ kind, pipedriveId: 0, expected: 'есть', actual: 'нет' })
  }

  const deal = async (id: string) => {
    const d = (await get(`/v1/deals/${id}`)) as Json & {
      participants: { contactId: string }[]
      products: Json[]
      custom: Json
    }
    const participants: (number | null)[] = []
    for (const p of d.participants) participants.push(await number('contact', p.contactId))
    return {
      title: d.title,
      status: d.status,
      amount: d.amount,
      currency: d.currency,
      contact: await number('contact', d.primaryContactId),
      archived: d.archivedAt !== null,
      lostReason: (d.lostReasonId ?? d.lostReasonText) !== null,
      values: Object.keys(d.custom).length,
      participants: participants.sort(),
      products: d.products
        .map((p) => [
          p.quantity,
          p.unitPrice,
          p.discount,
          p.discountType,
          p.tax,
          p.taxMethod,
          p.comment,
          p.total,
        ])
        .sort(),
      productsTotal: d.productsTotal,
    }
  }
  const deals: [string, (d: Deal) => boolean][] = [
    ['сделка без контакта', (d) => is('dealWithoutPerson', d.id)],
    ['сделка только с названием', (d) => is('titleOnly', d.id)],
    ['проиграна без причины', (d) => d.status === 'lost' && d.lost_reason === null],
    ['двое участников', (d) => d.participants_count === 2],
    ['пятеро участников', (d) => d.participants_count === 5],
    ['строка товара', (d) => d.products_count === 1],
    ['три строки товаров', (d) => d.products_count === 3],
  ]
  for (const [kind, fits] of deals) {
    await check(kind, 'deal', records.deals, fits, (d) => dealOf(records, d), deal)
  }
  await check(
    'сделка из архива',
    'deal',
    records.archivedDeals,
    () => true,
    (d) => dealOf(records, d),
    deal,
  )

  const phone = (start: string) => (p: Person) => p.phones[0]?.value.startsWith(start) === true
  const persons: [string, (p: Person) => boolean][] = [
    ['иностранный номер', phone('+44')],
    ['короткий номер', (p) => p.phones[0]?.value.length === 3],
    ['номер «067…»', phone('067')],
    ['номер с добавочным', (p) => p.phones[0]?.value.includes('доб.') === true],
    ['без номера', (p) => p.phones.length === 0],
    ['номер у троих', phone('+38063')],
    ['номер у пятисот', phone(MANY_PHONE)],
    ['должность, день рождения', (p) => p.job_title !== null && p.birthday !== null],
    ['метки и мессенджеры', (p) => p.label_ids.length > 0 && p.im.length > 0],
  ]
  for (const [kind, fits] of persons) {
    await check(kind, 'contact', records.persons, fits, personOf, async (id) => {
      const c = (await get(`/v1/contacts/${id}`)) as Json & {
        phoneDetails: { phone: string; label: string }[]
        fromPipedrive: { labels: string[]; messengers: { label: string; value: string }[] } | null
      }
      return {
        name: `${c.firstName} ${c.lastName}`,
        phones: c.phoneDetails.map((p) => [p.phone, p.label]),
        emails: c.emails,
        jobTitle: c.jobTitle,
        birthday: c.birthday,
        labels: c.fromPipedrive?.labels ?? [],
        messengers: c.fromPipedrive?.messengers.map((m) => [m.label, m.value]) ?? [],
      }
    })
  }

  type Task = ReturnType<Records['activities']['make']>
  const tasks: [string, (t: Task) => boolean][] = [
    ['задача без даты', (t) => t.due_date === null],
    ['задача со временем и местом', (t) => t.due_time !== null && t.location !== null],
    ['важность', (t) => t.priority === 263],
    ['важность, которой CRM не знает', (t) => t.priority === 264],
  ]
  for (const [kind, fits] of tasks) {
    await check(
      kind,
      'task',
      records.activities,
      fits,
      (t) => ({
        subject: t.subject,
        date: t.due_date,
        timed: t.due_time !== null,
        priority: PRIORITY[t.priority ?? 0] ?? null,
        location: t.location?.value ?? null,
        done: t.done,
        deal: t.deal_id,
      }),
      async (id) => {
        const t = (await get(`/v1/tasks/${id}`)) as Json
        return {
          subject: t.subject,
          date: t.startDate,
          timed: t.startTime !== null && t.endTime !== null,
          priority: t.priority,
          location: t.location,
          done: t.doneAt !== null,
          deal: await number('deal', t.dealId),
        }
      },
    )
  }

  type Note = ReturnType<Records['notes']['make']>
  const notes: [string, (n: Note) => boolean][] = [
    ['заметка с таблицей', (n) => is('noteTable', n.id)],
    ['заметка предельной длины', (n) => is('noteLongest', n.id)],
  ]
  for (const [kind, fits] of notes) {
    await check(
      kind,
      'note',
      records.notes,
      (n) => fits(n) && n.deal_id !== null,
      (n) => ({ text: plainText(n.content), table: n.content.includes('<table') }),
      async (id, n) => {
        const on = await inAlpi('deal', n.deal_id ?? 0)
        const note = (await get(`/v1/deals/${on}/notes/${id}`)) as { text: string }
        return { text: plainText(note.text), table: note.text.includes('<table') }
      },
    )
  }
  await check(
    'ссылка Google Drive',
    'file',
    records.files,
    (f) => f.deal_id !== null,
    (f) => [f.file_name, `https://drive.google.com/open?id=${f.remote_id}`],
    async (id, f) => {
      const on = await inAlpi('deal', f.deal_id ?? 0)
      const list: Json[] = []
      let cursor: string | null = ''
      while (cursor !== null) {
        const next = cursor && `?cursor=${encodeURIComponent(cursor)}`
        const page = (await get(`/v1/deals/${on}/files${next}`)) as Page<Json>
        list.push(...page.data)
        cursor = page.next_cursor
      }
      const file = list.find((item) => item.id === id)
      return [file?.name, file?.url]
    },
  )
  return samples
}
