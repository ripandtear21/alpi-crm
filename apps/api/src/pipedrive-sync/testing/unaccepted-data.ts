import type { FakePipedrive } from './fake-pipedrive.ts'
import type { Base, Raw } from './load-bench.ts'
import { addFile } from './moved-deal.ts'

// Только для тестов (тикет crm-pipedrive-sync/45): выдуманные записи Pipedrive, у которых есть значение в
// каждом разделе `pipedrive_unmapped`, и сами разделы — в том виде, в каком их пишет загрузка кода
// 6de299d2 и нынешнего.

export const DEAL = 1001
export const PERSON = 901
export const ORGANIZATION = 801
export const TASK = 3001
const NOTE = 4001
export const LINE = 7001
export const LEAD = '5f1d2c3b-0a1b-4c2d-8e3f-000000000045'

/** Свои поля сделки: список, дата и бронь; у последнего ключа поля CRM нет. */
export const SOURCE_FIELD = 'a'.repeat(40)
export const START_FIELD = 'b'.repeat(40)
export const BOOKING_FIELD = 'd'.repeat(40)
export const UNKNOWN_FIELD = 'f'.repeat(40)

/** Больше предела загрузки файла CRM. */
export const BIG = 30 * 1024 * 1024
const BAD_DAY = '20265-01-10'
const long = (letter: string, length = 300) => letter.repeat(length)

/** Номера сверх десяти, которые хранит контакт: первый — в `phones` персоны выше. */
const MORE_PHONES = Array.from({ length: 10 }, (_, i) => `+3805000000${10 + i}`)

export function unacceptedState({ state, extra }: Pick<FakePipedrive, 'state' | 'extra'>): void {
  const own = { is_custom_field: true, options: null, important_fields: { enabled: false } }
  extra.dealFields.push(
    {
      ...own,
      field_name: 'Джерело угоди',
      field_code: SOURCE_FIELD,
      field_type: 'enum',
      options: [{ id: 11, label: 'Сайт' }],
    },
    { ...own, field_name: 'Дата старту', field_code: START_FIELD, field_type: 'date' },
    { ...own, field_name: 'Дата брони', field_code: BOOKING_FIELD, field_type: 'date' },
  )
  const change = (map: Map<number, Raw>, id: number, patch: Raw) =>
    map.set(id, { ...map.get(id), ...patch })
  change(state.deals, DEAL, {
    title: long('Д'),
    value: -5,
    expected_close_date: BAD_DAY,
    org_id: ORGANIZATION,
    custom_fields: {
      [SOURCE_FIELD]: 99,
      [START_FIELD]: BAD_DAY,
      [BOOKING_FIELD]: '2026-05-05',
      [UNKNOWN_FIELD]: 'без поля',
    },
  })
  change(state.persons, PERSON, {
    name: long('І', 150),
    first_name: long('І', 150),
    last_name: 'Вигадана',
    phones: [
      { value: '+380501112233', primary: true, label: 'work' },
      { value: '+380501112233', primary: false, label: 'home' },
      { value: 'немає', primary: false, label: 'other' },
      { value: 'уточнити' },
      ...MORE_PHONES.map((value) => ({ value, primary: false, label: 'mobile' })),
    ],
    emails: [{ value: 'osoba@example.test', primary: true, label: 'work' }, { value: 'не пошта' }],
    job_title: long('П'),
    birthday: '0000-00-00',
    label_ids: [5],
    im: [{ value: '@vygadana', primary: true, label: 'telegram' }],
    custom_fields: { [UNKNOWN_FIELD]: 'персона' },
  })
  change(state.organizations, ORGANIZATION, {
    name: long('О'),
    address: long('А', 600),
    custom_fields: { [UNKNOWN_FIELD]: 'організація' },
  })
  change(state.activities, TASK, {
    subject: long('З'),
    due_date: '20265-03-10',
    due_time: '10:00',
    duration: '00:30',
    priority: 264,
    note: `<p>${long('н', 100_001)}</p>`,
    location: long('м', 1001),
    lead_id: LEAD,
  })
  change(state.dealProducts, LINE, {
    product_variation_id: 77,
    is_enabled: false,
    quantity: 0,
    item_price: -5,
    discount: 150,
    discount_type: 'percentage',
    tax: 200,
    tax_method: 'inclusive',
    comments: long('к', 5001),
  })
  change(state.notes, NOTE, { content: '<p>Нотатка</p>' })
  state.leads.clear()
  state.leads.set(LEAD, {
    id: LEAD,
    title: long('Л'),
    owner_id: 601,
    creator_id: 603,
    person_id: PERSON,
    organization_id: null,
    value: { amount: -1, currency: 'UAH' },
    expected_close_date: BAD_DAY,
    is_archived: false,
    was_seen: true,
    label_ids: [],
    source_name: 'Вебсайт',
    origin: 'ManuallyCreated',
    channel: 'Реклама',
    add_time: '2025-03-01T08:00:00Z',
    update_time: '2025-03-01T08:00:00Z',
    [SOURCE_FIELD]: 98,
  })
}

export function unacceptedFiles(base: Base): void {
  const big = { file_size: BIG }
  addFile(base, 5002, { ...big, file_name: 'відео.mp4' })
  addFile(base, 5003, { file_size: 100, file_name: 'таблиця.gsheet', remote_location: 'dropbox' })
  addFile(base, 5004, { ...big, file_name: 'запис.mp3', deal_id: null, note_id: NOTE })
  addFile(base, 5005, { ...big, file_name: 'паспорт.tiff', deal_id: null, person_id: PERSON })
  const empty = { file_size: 0, file_name: 'порожній.txt', deal_id: null, org_id: ORGANIZATION }
  addFile(base, 5006, empty, new Uint8Array())
  addFile(base, 5007, { ...big, file_name: 'бриф.zip', deal_id: null, lead_id: LEAD })
}

/** Разделы, как они лежат в `pipedrive_unmapped`: «тип/id» → `data`. */
export const SECTIONS: Record<string, unknown> = {
  [`deal/${DEAL}`]: {
    standard_fields: { title: long('Д'), value: -5, expected_close_date: BAD_DAY },
    custom_fields: {
      [SOURCE_FIELD]: 99,
      [START_FIELD]: BAD_DAY,
      [BOOKING_FIELD]: '2026-05-05',
      [UNKNOWN_FIELD]: 'без поля',
    },
    deal_products: {
      [LINE]: {
        product_variation_id: 77,
        is_enabled: false,
        quantity: 0,
        item_price: -5,
        discount: 150,
        discount_type: 'percentage',
        tax: 200,
        tax_method: 'inclusive',
        comments: long('к', 5001),
      },
    },
    files: {
      5002: { name: 'відео.mp4', reason: 'too_large', size: BIG },
      5003: { name: 'таблиця.gsheet', reason: 'no_url', remote: 'dropbox', size: 100 },
    },
  },
  [`lead/${LEAD}`]: {
    standard_fields: {
      title: long('Л'),
      value: { amount: -1, currency: 'UAH' },
      expected_close_date: BAD_DAY,
      source_name: 'Вебсайт',
      origin: 'ManuallyCreated',
      channel: 'Реклама',
      add_time: '2025-03-01T08:00:00Z',
    },
    custom_fields: { [SOURCE_FIELD]: 98 },
    files: { 5007: { name: 'бриф.zip', reason: 'too_large', size: BIG } },
  },
  [`contact/${PERSON}`]: {
    standard_fields: {
      name: { name: long('І', 150), first_name: long('І', 150), last_name: 'Вигадана' },
      phones: [
        { value: '+380501112233', label: 'home' },
        { value: 'немає', label: 'other' },
        'уточнити',
        { value: MORE_PHONES.at(-1), label: 'mobile' },
      ],
      emails: ['не пошта'],
      job_title: long('П'),
      birthday: '0000-00-00',
      label_ids: [5],
    },
    custom_fields: { [UNKNOWN_FIELD]: 'персона' },
    contact_info: { messengers: [{ label: 'telegram', value: '@vygadana' }] },
    files: { 5005: { name: 'паспорт.tiff', reason: 'too_large', size: BIG } },
  },
  [`organization/${ORGANIZATION}`]: {
    standard_fields: { name: long('О'), address: long('А', 600) },
    custom_fields: { [UNKNOWN_FIELD]: 'організація' },
    files: { 5006: { name: 'порожній.txt', reason: 'empty', size: 0 } },
  },
  [`task/${TASK}`]: {
    standard_fields: {
      subject: long('З'),
      due_date: '20265-03-10',
      due_time: '10:00',
      duration: '00:30',
      priority: 264,
      note: `<p>${long('н', 100_001)}</p>`,
      location: long('м', 1001),
      lead_id: LEAD,
    },
  },
  [`note/${NOTE}`]: {
    files: { 5004: { name: 'запис.mp3', reason: 'too_large', size: BIG } },
  },
}
