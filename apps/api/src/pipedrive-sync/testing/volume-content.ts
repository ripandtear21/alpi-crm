import { createHash } from 'node:crypto'
import type { Database } from '@alpi/db'
import { lineTotal, MAX_NOTE_LENGTH } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { FIELD_GROUPS, PIPEDRIVE_FIELD_GROUP } from '../field-groups.ts'
import {
  MANAGER,
  PERSON_LABELS,
  VOLUME_DEAL_FIELDS,
  VOLUME_PERSON_FIELDS,
  type Volume,
  volumeRecords,
} from './volume-fake.ts'

// Только для тестов и замеров (тикет crm-pipedrive-sync/37): дошло ли до CRM содержимое выгрузки
// volume-fake.ts. Каждая запись — строка текста: с одной стороны из записи Pipedrive, с другой — из
// базы; строки обязаны совпасть все. Правила перевода записаны здесь заново, а не взяты у загрузки:
// иначе её ошибка прошла бы с обеих сторон.
//
// База читается служебной ролью, запись находится по номеру Pipedrive. Проекты — `alpi` (воронка 1) и
// `franch` (воронка 2). Выгрузка — без изъянов (`every` = 0).

/** Одна сторона сравнения не совпала с другой. */
export interface ContentDiff {
  /** Что сравнивали. */
  kind: string
  /** Записей в Pipedrive. */
  expected: number
  /** Записей в CRM. */
  actual: number
  /** Строк Pipedrive, которых нет в CRM, и строк CRM, которых нет в Pipedrive. */
  missing: string[]
  extra: string[]
}

type Json = Record<string, unknown>
interface Kind {
  name: string
  expected(volume: Volume, places: Places): Iterable<string>
  actual(db: Kysely<Database>): Promise<string[]>
}

const line = (...parts: unknown[]) => parts.map((part) => String(part ?? '-')).join('|')
const seconds = (iso: string) => String(Date.parse(iso) / 1000)

function* each<T>({ count, make }: { count: number; make: (n: number) => T }) {
  for (let n = 1; n <= count; n++) yield make(n)
}
function* deals(volume: Volume) {
  const all = volumeRecords(volume)
  yield* each(all.deals)
  yield* each(all.archivedDeals)
}

// ─── Проекты записей ─────────────────────────────────────────────────────────────────────────

type Party = 'contact' | 'organization'
/** Где быть записям, которые в Pipedrive ни к какому проекту не относятся. */
interface Places {
  /** Проекты копий: дом и те, где копия — ради чужой сделки или лида. */
  copies(party: Party, id: number): string[]
  /** Ставит ли копия ответственного: проект сделок записи; без сделок — её единственный дом. */
  owned(party: Party, id: number, project: string): boolean
  /** Проект задачи и заметки не на сделке. */
  home(party: Party, id: number): string
}
const projectOf = (deal: { pipeline_id: number }) => (deal.pipeline_id === 1 ? 'alpi' : 'franch')

function placesOf(volume: Volume): Places {
  type Index = Record<Party, Map<number, Set<string>>>
  const index = (): Index => ({ contact: new Map(), organization: new Map() })
  /** Свои сделки; сделки людей организации; чужие сделки и лиды. */
  const [own, people, guest] = [index(), index(), index()]
  const add = (to: Index, party: Party, id: number | null, project: string) => {
    if (id === null) return
    to[party].set(id, (to[party].get(id) ?? new Set()).add(project))
  }
  const { whole, persons, leads } = volumeRecords(volume)
  for (const d of deals(volume)) {
    add(own, 'contact', d.person_id, projectOf(d))
    add(own, 'organization', d.org_id, projectOf(d))
    for (const id of whole.participantsOf(d.id).slice(1)) add(guest, 'contact', id, projectOf(d))
  }
  for (const l of each(leads)) {
    add(guest, 'contact', l.person_id, 'alpi')
    add(guest, 'organization', l.organization_id, 'alpi')
  }
  for (const p of each(persons)) {
    for (const project of own.contact.get(p.id) ?? ['alpi'])
      add(people, 'organization', p.org_id, project)
    for (const project of guest.contact.get(p.id) ?? [])
      add(guest, 'organization', p.org_id, project)
  }
  const homes = (party: Party, id: number) => {
    const found = [...(own[party].get(id) ?? []), ...(people[party].get(id) ?? [])]
    return found.length > 0 ? found : ['alpi']
  }
  return {
    copies: (party, id) => [...new Set([...homes(party, id), ...(guest[party].get(id) ?? [])])],
    owned: (party, id, project) =>
      own[party].get(id)?.has(project) ?? (project === 'alpi' && !people[party].has(id)),
    home: (party, id) => (homes(party, id).includes('alpi') ? 'alpi' : 'franch'),
  }
}

// ─── Значения пользовательских полей ─────────────────────────────────────────────────────────

interface FieldDef {
  field_code: string
  field_name: string
  field_type: string
  options: { id: number; label: string }[] | null
}
/** Вид поля CRM для типа Pipedrive и запись его значения одной строкой с каждой стороны. */
const TYPES: Record<string, { crm: string; pd: (v: unknown, def: FieldDef) => string }> = {
  varchar: { crm: 'text', pd: String },
  text: { crm: 'long_text', pd: String },
  double: { crm: 'number', pd: String },
  monetary: { crm: 'money', pd: (v) => `${(v as Json).value} ${(v as Json).currency}` },
  date: { crm: 'date', pd: String },
  daterange: { crm: 'date_range', pd: (v) => `${(v as Json).value}..${(v as Json).until}` },
  time: { crm: 'time', pd: (v) => String((v as Json).value).slice(0, 5) },
  address: { crm: 'address', pd: (v) => String((v as Json).value) },
  enum: { crm: 'single_option', pd: (v, def) => labels([v], def) },
  set: { crm: 'multi_option', pd: (v, def) => labels(v as unknown[], def) },
}
const labels = (ids: unknown[], def: FieldDef) =>
  ids
    .map((id) => def.options?.find((option) => option.id === id)?.label ?? `нет варианта ${id}`)
    .sort()
    .join(',')

function crmValue(type: string, value: unknown, options: ReadonlyMap<string, string>): string {
  const json = value as Json
  const name = (id: unknown) => options.get(String(id)) ?? `нет варианта ${id}`
  if (type === 'money') return `${json.amount} ${json.currency}`
  if (type === 'date_range') return `${json.from}..${json.to}`
  if (type === 'single_option') return name(value)
  if (type === 'multi_option') return (value as unknown[]).map(name).sort().join(',')
  return String(value)
}

const FIELDS = { deal: VOLUME_DEAL_FIELDS, contact: VOLUME_PERSON_FIELDS } as const
type Entity = keyof typeof FIELDS

const filled = (entity: Entity, record: { custom_fields: Json }) =>
  FIELDS[entity].filter((def) => record.custom_fields[def.field_code] !== null)

const entityRecords = (entity: Entity, volume: Volume) =>
  entity === 'deal' ? deals(volume) : each(volumeRecords(volume).persons)

/** Группа по осмотру аккаунта: название с типом есть ровно в одной. */
function groupOf(entity: Entity, def: FieldDef): string {
  const groups = Object.entries(FIELD_GROUPS[entity]).filter(([, types]) =>
    types[def.field_type]?.includes(def.field_name),
  )
  return groups.length === 1 ? (groups[0]?.[0] ?? '') : PIPEDRIVE_FIELD_GROUP
}

const values = (entity: Entity, name: string): Kind => ({
  name,
  *expected(volume) {
    for (const record of entityRecords(entity, volume)) {
      const parts = filled(entity, record).map(
        (def) =>
          `${def.field_code}=${TYPES[def.field_type]?.pd(record.custom_fields[def.field_code], def)}`,
      )
      if (parts.length > 0) yield line(record.id, parts.sort().join(';'))
    }
  },
  async actual(db) {
    const { rows: fields } = await sql<{ key: string; id: string; code: string; type: string }>`
      select l.external_id as key, f.project_id || ':' || f.code as code, f.id, f.type
      from external_link l join field_definition f on f.id = l.entity_id::uuid
      where l.entity_type = 'field' and f.entity = ${entity}
    `.execute(db)
    const byCode = new Map(fields.map((field) => [field.code, field]))
    const { rows: options } = await sql<{ id: string; name: string }>`
      select id, name_uk as name from field_option
    `.execute(db)
    const names = new Map(options.map((option) => [option.id, option.name]))
    const found = new Set<string>()
    const { rows } = await sql<{ pd: string; project: string; custom: Json }>`
      select l.external_id as pd, t.project_id as project, t.custom
      from external_link l join ${sql.table(entity)} t on t.id = l.entity_id::uuid
      where l.entity_type = ${entity} and l.source = 'pipedrive' and t.deleted_at is null
        and t.custom <> '{}'::jsonb
    `.execute(db)
    for (const { pd, project, custom } of rows) {
      const parts = Object.entries(custom).map(([code, value]) => {
        const field = byCode.get(`${project}:${code}`)
        return field ? `${field.key}=${crmValue(field.type, value, names)}` : `нет поля ${code}`
      })
      found.add(line(pd, parts.sort().join(';')))
    }
    return [...found]
  },
})

const groups = (entity: Entity, name: string): Kind => ({
  name,
  *expected(volume) {
    const seen = new Set<FieldDef>()
    for (const record of entityRecords(entity, volume)) {
      for (const def of filled(entity, record)) seen.add(def)
      if (seen.size === FIELDS[entity].length) break
    }
    for (const def of seen) {
      yield line(def.field_code, def.field_name, TYPES[def.field_type]?.crm, groupOf(entity, def))
    }
  },
  actual: (db) =>
    lines(
      db,
      sql`
        select distinct concat_ws('|', l.external_id, f.name_uk, f.type, g.name_uk)
        from external_link l join field_definition f on f.id = l.entity_id::uuid
        join field_group g on g.id = f.group_id
        where l.entity_type = 'field' and f.entity = ${entity}
      `,
    ),
})

// ─── Остальные записи ────────────────────────────────────────────────────────────────────────

async function lines(db: Kysely<Database>, query: ReturnType<typeof sql>): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`select q.line from (${query}) q (line)`.execute(db)
  return rows.map((row) => row.line)
}

const digest = (text: string) => createHash('md5').update(text).digest('hex')
/** Номер Pipedrive контакта, организации, сделки или пользователя (у него ссылка в каждом проекте) по столбцу `column`. */
const number = (type: string, column: string) => sql`coalesce((
  select x.external_id from external_link x
  where x.entity_type = ${type} and x.entity_id = ${sql.ref(column)}::text and x.source = 'pipedrive'
  limit 1
), '-')`

const KYIV = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Kyiv',
  dateStyle: 'short',
  timeStyle: 'short',
})
/** «ГГГГ-ММ-ДД ЧЧ:ММ» по Киеву. */
const kyiv = (at: number) => KYIV.format(at).split(' ')
/** Вариант важности Pipedrive → важность CRM; остальных CRM не знает. */
export const PRIORITY: Record<number, string> = { 261: 'low', 262: 'medium', 263: 'high' }
/** Текст заметки без тегов и пробелов. */
export const plainText = (html: string) => html.replace(/<[^>]*>|\s/g, '')

/** Проект задачи и заметки: сделки, а без неё — дом человека или организации. */
function attachedTo(
  places: Places,
  on: { deal_id: number | null; person_id: number | null; org_id: number | null },
): string {
  // Каждая десятая сделка — «Франча».
  if (on.deal_id !== null) return on.deal_id % 10 === 0 ? 'franch' : 'alpi'
  if (on.person_id !== null) return places.home('contact', on.person_id)
  return places.home('organization', on.org_id ?? 0)
}

const KINDS: Kind[] = [
  {
    name: 'сделки',
    *expected(volume) {
      for (const d of deals(volume)) {
        yield line(
          d.id,
          projectOf(d),
          d.owner_id,
          d.stage_id,
          d.title,
          d.status,
          d.value ?? 0,
          d.currency,
          d.person_id,
          d.org_id,
          d.lost_reason,
          d.is_archived,
          seconds(d.add_time),
          seconds(d.update_time),
        )
      }
    },
    actual: (db) =>
      lines(
        db,
        sql`
          select concat_ws('|', l.external_id, p.code, ${number('user', 'd.owner_id')}, s.external_id, d.title, d.status,
            d.amount::float8, d.currency, ${number('contact', 'd.primary_contact_id')},
            ${number('organization', 'd.organization_id')}, coalesce(r.name, d.lost_reason_text, '-'),
            case when d.archived_at is null then 'false' else 'true' end,
            extract(epoch from d.created_at)::bigint, extract(epoch from d.updated_at)::bigint)
          from external_link l join deal d on d.id = l.entity_id::uuid
          join project p on p.id = d.project_id
          left join lost_reason r on r.id = d.lost_reason_id
          join external_link s on s.entity_type = 'stage' and s.entity_id = d.stage_id::text
          where l.entity_type = 'deal' and l.source = 'pipedrive' and d.deleted_at is null
        `,
      ),
  },
  {
    name: 'активные лиды',
    *expected(volume, places) {
      for (const l of each(volumeRecords(volume).leads)) {
        const client =
          l.person_id === null
            ? places.home('organization', l.organization_id ?? 0)
            : places.home('contact', l.person_id)
        // Лид человека из «Франча» ответственному участия в ALPI не заводит.
        const owner = client === 'alpi' ? l.owner_id : null
        yield line(l.id, 'alpi', owner, l.title, 'open', l.person_id, l.organization_id)
      }
    },
    actual: (db) =>
      lines(
        db,
        sql`
          select concat_ws('|', l.external_id, p.code, ${number('user', 'd.owner_id')}, d.title, d.status,
            ${number('contact', 'd.primary_contact_id')}, ${number('organization', 'd.organization_id')})
          from external_link l join deal d on d.id = l.entity_id::uuid
          join project p on p.id = d.project_id
          where l.entity_type = 'lead' and d.deleted_at is null
        `,
      ),
  },
  {
    name: 'участники сделок, кроме основного контакта',
    *expected(volume) {
      const { participantsOf } = volumeRecords(volume).whole
      for (const d of deals(volume)) {
        for (const person of participantsOf(d.id).slice(1)) yield line(d.id, person)
      }
    },
    actual: (db) =>
      lines(
        db,
        sql`
          select concat_ws('|', ${number('deal', 't.deal_id')}, ${number('contact', 't.contact_id')})
          from deal_participant t
        `,
      ),
  },
  {
    name: 'строки товаров',
    *expected(volume) {
      const { productsOf } = volumeRecords(volume)
      for (const d of deals(volume)) {
        for (const p of productsOf(d.id)) {
          yield line(
            p.id,
            d.id,
            p.product_id,
            p.quantity,
            Math.max(0, p.item_price),
            p.discount,
            p.discount_type,
            p.tax,
            p.tax_method,
            p.comments,
            // Отрицательной цены CRM не хранит: в строке 0, а сама цена — среди непереносимого.
            Math.max(0, p.sum),
            p.item_price < 0 ? p.item_price : null,
          )
        }
      }
    },
    async actual(db) {
      const { rows } = await sql<{
        head: string
        quantity: string
        price: string
        discount: string
        kind: 'percentage' | 'amount'
        tax: string
        method: 'none' | 'inclusive' | 'exclusive'
        comment: string | null
        left: string | null
      }>`
        select concat_ws('|', l.external_id, dl.external_id, pl.external_id) as head, t.quantity,
          t.unit_price as price, t.discount, t.discount_type as kind, t.tax, t.tax_method as method,
          t.comment, u.data -> 'deal_products' -> l.external_id ->> 'item_price' as "left"
        from external_link l join deal_product t on t.id = l.entity_id::uuid
        join external_link dl on dl.entity_type = 'deal' and dl.entity_id = t.deal_id::text
        join external_link pl on pl.entity_type = 'product' and pl.entity_id = t.product_id::text
        left join pipedrive_unmapped u on u.project_id = l.project_id and u.entity_type = 'deal'
          and u.entity_id = dl.external_id
        where l.entity_type = 'deal_product'
      `.execute(db)
      return rows.map((r) =>
        line(
          r.head,
          Number(r.quantity),
          Number(r.price),
          Number(r.discount),
          r.kind,
          Number(r.tax),
          r.method,
          r.comment,
          lineTotal({
            quantity: r.quantity,
            unitPrice: r.price,
            discount: r.discount,
            discountType: r.kind,
            tax: r.tax,
            taxMethod: r.method,
          }),
          r.left,
        ),
      )
    },
  },
  {
    name: 'организации',
    *expected(volume, places) {
      for (const o of each(volumeRecords(volume).organizations)) {
        for (const project of places.copies('organization', o.id)) {
          const owner = places.owned('organization', o.id, project) ? o.owner_id : null
          yield line(o.id, project, owner, o.name, seconds(o.add_time), seconds(o.update_time))
        }
      }
    },
    actual: (db) =>
      lines(
        db,
        sql`
          select concat_ws('|', l.external_id, p.code, ${number('user', 'o.owner_id')}, o.name,
            extract(epoch from o.created_at)::bigint, extract(epoch from o.updated_at)::bigint)
          from external_link l join organization o on o.id = l.entity_id::uuid
          join project p on p.id = o.project_id
          where l.entity_type = 'organization' and l.source = 'pipedrive' and o.deleted_at is null
        `,
      ),
  },
  {
    // Строка — копия: в каждом проекте, где она нужна.
    name: 'контакты',
    *expected(volume, places) {
      for (const p of each(volumeRecords(volume).persons)) {
        for (const project of places.copies('contact', p.id))
          yield line(
            p.id,
            project,
            places.owned('contact', p.id, project) ? p.owner_id : null,
            p.first_name,
            p.last_name,
            p.org_id,
            p.job_title,
            p.birthday,
            p.phones.map((phone) => `${phone.value} (${phone.label})`).join(','),
            p.emails.map((email) => email.value).join(','),
            p.label_ids
              .map((id) => PERSON_LABELS.find((label) => label.id === id)?.label)
              .join(','),
            p.im.map((im) => `${im.label} ${im.value}`).join(','),
            seconds(p.add_time),
            seconds(p.update_time),
          )
      }
    },
    actual: (db) =>
      lines(
        db,
        sql`
          select concat_ws('|', l.external_id, p.code, ${number('user', 'c.owner_id')}, c.first_name, coalesce(c.last_name, '-'),
            ${number('organization', 'c.organization_id')}, coalesce(c.job_title, '-'),
            coalesce(to_char(c.birthday, 'YYYY-MM-DD'), '-'),
            coalesce((select string_agg(h.phone || ' (' || coalesce(h.label, '-') || ')', ',' order by h.is_primary desc, h.phone)
              from contact_phone h where h.contact_id = c.id), ''),
            coalesce((select string_agg(e.email, ',' order by e.is_primary desc, e.email)
              from contact_email e where e.contact_id = c.id), ''),
            coalesce((select string_agg(x.value, ',' order by x.n)
              from jsonb_array_elements_text(u.data -> 'contact_info' -> 'labels') with ordinality x (value, n)), ''),
            coalesce((select string_agg((x.value ->> 'label') || ' ' || (x.value ->> 'value'), ',' order by x.n)
              from jsonb_array_elements(u.data -> 'contact_info' -> 'messengers') with ordinality x (value, n)), ''),
            extract(epoch from c.created_at)::bigint, extract(epoch from c.updated_at)::bigint)
          from external_link l join contact c on c.id = l.entity_id::uuid
          join project p on p.id = c.project_id
          left join pipedrive_unmapped u on u.project_id = l.project_id and u.entity_type = 'contact'
            and u.entity_id = l.external_id
          where l.entity_type = 'contact' and l.source = 'pipedrive' and c.deleted_at is null
        `,
      ),
  },
  {
    name: 'задачи',
    *expected(volume, places) {
      for (const t of each(volumeRecords(volume).activities)) {
        const start = t.due_time ? Date.parse(`${t.due_date}T${t.due_time}Z`) : null
        const [date, from] = start === null ? [t.due_date, null] : kyiv(start)
        const [, to] = start === null ? [] : kyiv(start + 45 * 60_000)
        yield line(
          t.id,
          attachedTo(places, t),
          t.owner_id,
          t.subject,
          date,
          from,
          to,
          PRIORITY[t.priority ?? 0],
          t.location?.value,
          t.note?.replace(/<[^>]+>/g, '').trim(),
          t.done,
          t.deal_id,
          t.org_id,
          t.person_id,
        )
      }
    },
    actual: (db) =>
      lines(
        db,
        sql`
          select concat_ws('|', l.external_id, p.code, ${number('user', 't.owner_id')}, t.subject, coalesce(to_char(t.start_date, 'YYYY-MM-DD'), '-'),
            coalesce(to_char(t.start_time, 'HH24:MI'), '-'), coalesce(to_char(t.end_time, 'HH24:MI'), '-'),
            coalesce(t.priority, '-'), coalesce(t.location, '-'), coalesce(t.note, '-'),
            case when t.done_at is null then 'false' else 'true' end, ${number('deal', 't.deal_id')},
            ${number('organization', 't.organization_id')},
            coalesce((select string_agg(x.external_id, ',') from task_contact tc
              join external_link x on x.entity_type = 'contact' and x.entity_id = tc.contact_id::text
              where tc.task_id = t.id), '-'))
          from external_link l join task t on t.id = l.entity_id::uuid
          join project p on p.id = t.project_id
          where l.entity_type = 'task' and t.deleted_at is null
        `,
      ),
  },
  {
    // Текст без тегов и пробелов — отпечатком: заметки длинные.
    name: 'заметки (кроме тех, что длиннее предела)',
    *expected(volume, places) {
      for (const n of each(volumeRecords(volume).notes)) {
        if (n.content.length > MAX_NOTE_LENGTH) continue
        const text = plainText(n.content)
        yield line(
          n.id,
          attachedTo(places, n),
          n.user_id,
          n.deal_id,
          n.person_id,
          n.org_id,
          n.content.includes('<table'),
          text.length,
          digest(text),
        )
      }
    },
    actual: (db) =>
      lines(
        db,
        sql`
          select concat_ws('|', l.external_id, p.code, ${number('user', 't.author_id')},
            ${number('deal', 't.deal_id')}, ${number('contact', 't.contact_id')},
            ${number('organization', 't.organization_id')},
            case when t.text like '%<table%' then 'true' else 'false' end,
            length(plain.text), md5(plain.text))
          from external_link l join note t on t.id = l.entity_id::uuid
          join project p on p.id = t.project_id,
            lateral (select regexp_replace(t.text, '<[^>]*>|\\s', '', 'g') as text) plain
          where l.entity_type = 'note' and t.deleted_at is null
        `,
      ),
  },
  {
    // Общий ответственный (OWNER) может быть в обоих; у MANAGER участие в чужом проекте — ошибка.
    name: 'участие ответственных одного проекта',
    *expected(volume, places) {
      const found = new Set<string>()
      for (const d of deals(volume)) found.add(line(d.owner_id, projectOf(d)))
      for (const p of each(volumeRecords(volume).persons)) {
        for (const project of places.copies('contact', p.id)) {
          if (places.owned('contact', p.id, project)) found.add(line(p.owner_id, project))
        }
      }
      const shared = (text: string) => !Object.values(MANAGER).includes(Number(text.split('|')[0]))
      for (const text of found) if (!shared(text)) yield text
    },
    actual: (db) =>
      lines(
        db,
        sql`
          select concat_ws('|', l.external_id, p.code)
          from project_member m join project p on p.id = m.project_id
          join external_link l on l.entity_type = 'user' and l.entity_id = m.user_id::text
            and l.project_id = m.project_id
          where m.disabled_at is null and l.external_id in (${sql.join(Object.values(MANAGER).map(String))})
        `,
      ),
  },
  values('deal', 'значения полей сделок'),
  values('contact', 'значения полей контактов'),
  groups('deal', 'поля сделок и их группы'),
  groups('contact', 'поля контактов и их группы'),
]

/** Ссылки Google Drive: их переносит runFiles (files.ts), а не загрузка. */
const DRIVE_LINKS: Kind = {
  name: 'ссылки Google Drive',
  *expected(volume) {
    for (const f of each(volumeRecords(volume).files)) {
      yield line(
        f.id,
        f.file_name,
        `https://drive.google.com/open?id=${f.remote_id}`,
        f.deal_id,
        f.person_id,
      )
    }
  },
  actual: (db) =>
    lines(
      db,
      sql`
        select distinct concat_ws('|', l.external_id, t.name, t.external_url,
          ${number('deal', 't.deal_id')}, ${number('contact', 't.contact_id')})
        from external_link l join file t on t.id = l.entity_id::uuid
        where l.entity_type = 'file' and t.deleted_at is null
      `,
    ),
}

/** Сравнивает базу `db` с выгрузкой `volume`; `files` — вместе со ссылками Google Drive. */
export async function* compareContent(
  db: Kysely<Database>,
  volume: Volume,
  { files = false }: { files?: boolean } = {},
): AsyncGenerator<ContentDiff> {
  const places = placesOf(volume)
  for (const kind of files ? [...KINDS, DRIVE_LINKS] : KINDS) {
    const found = await kind.actual(db)
    /** Строка → сколько раз она в CRM сверх Pipedrive. */
    const left = new Map<string, number>()
    for (const text of found) left.set(text, (left.get(text) ?? 0) + 1)
    const missing: string[] = []
    let expected = 0
    for (const text of kind.expected(volume, places)) {
      expected += 1
      const n = left.get(text)
      if (n === undefined) missing.push(text)
      else if (n === 1) left.delete(text)
      else left.set(text, n - 1)
    }
    yield {
      kind: kind.name,
      expected,
      actual: found.length,
      missing,
      extra: [...left].flatMap(([text, n]) => Array.from({ length: n }, () => text)),
    }
  }
}
