import { deal, USERS } from '../load-fake.ts'
import { FAKE_API_HOST, type FakePipedrive, fakePipedrive } from './fake-pipedrive.ts'

// Данные приёмки эпика crm-pipedrive-sync (тикет 23) поверх данных первичной загрузки
// (load-fake.ts: 2 воронки, 50 сделок, 31 персона, 5 организаций, задачи, заметки, лид): то, что
// проверяют пункты «Приёмки владельцем» spec.md. Один набор — для acceptance.test.ts и для
// локального стенда со снимками экранов (пункты 9–12 на поддельных данных). Все данные выдуманы.

const key = (letter: string, n: number) => `${letter}${String(n).padStart(39, '0')}`

/** Ключи полей сделки Pipedrive (40 символов, как у Pipedrive). */
export const FIELD_KEYS = {
  package: key('p', 1),
  bookingDate: key('p', 2),
  payPage: key('p', 3),
  wfp: key('p', 4),
  branch: key('b', 5),
} as const

/** Старая (выигранная) сделка ALPI: метки, закреплённые заметки, бронь, пакет, история. */
export const OLD_DEAL = 1031
/** Сделка «Франча» с его собственным полем «Філія». */
export const FRANCH_DEAL = 1002
/** Вторая открытая сделка персоны 903 в воронке ALPI (первая — 1003). */
export const SECOND_OPEN_DEAL = 1051
/** Сделка отключённого в Pipedrive пользователя (602). */
export const DISABLED_OWNER_DEAL = 1050

/** Варианты меток Pipedrive (поле `label`). */
export const LABEL_OPTIONS = [
  { id: 1, label: 'Гаряча', color: 'red' },
  { id: 2, label: 'Повторна', color: 'blue' },
  { id: 3, label: 'Партнер', color: 'brown' },
]
export const OLD_DEAL_LABELS = [1, 2]

export const PACKAGE_PRO = 21
export const BOOKING_DATE = '2025-03-15'
export const PAY_PAGE = 'https://pay.example.test/vygadka'
export const WFP_DEAL = 'WFP-0001'
export const BRANCH_LVIV = 31

/** Закреплённая заметка старой сделки: форматирование, `<script>`, картинки. */
export const PINNED_NOTE = 4101
export const PLAIN_NOTE = 4102
/** Картинка заметки — файл Pipedrive; второй файл — PDF сделки. */
export const NOTE_IMAGE_FILE = 7101
export const DEAL_PDF_FILE = 7102
/** Внешний адрес картинки в заметке: его никто не должен запрашивать. */
export const EXTERNAL_IMAGE_HOST = 'images.example.test'

export const PINNED_NOTE_HTML = [
  '<p><b>Важливо:</b> клієнт просив зателефонувати.</p>',
  '<ul><li>перший пункт</li><li>другий пункт</li></ul>',
  '<p><a href="https://example.test/dogovir">договір</a></p>',
  '<script>alert("vygadka")</script>',
  `<p><img src="https://vygadka.pipedrive.com/api/v1/files/${NOTE_IMAGE_FILE}/download"></p>`,
  `<p><img src="https://${EXTERNAL_IMAGE_HOST}/foto.png"></p>`,
].join('')

/** Файл-картинка заметки: настоящий PNG 48×24 (две цветные полосы) — браузер стенда его покажет. */
export const NOTE_IMAGE_BYTES = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAADAAAAAYCAIAAAAzn+mLAAAAMklEQVR42u3OMQ0AMAgAMBxhAWlInBYUYIJvTSqgkf1OTNeJEBISEhISEhISEhIS+iu0Rycuqg8kk1AAAAAASUVORK5CYII=',
    'base64',
  ),
)

/** Язык пользователей Pipedrive: менеджер 603 — русский, владелец токена 601 — украинский. */
const LOCALES: Record<number, string> = { 601: 'uk_UA', 602: 'uk_UA', 603: 'ru_RU' }

function file(id: number, extra: Record<string, unknown>) {
  return {
    id,
    user_id: 601,
    deal_id: OLD_DEAL,
    person_id: null,
    org_id: null,
    lead_id: null,
    note_id: null,
    activity_id: null,
    product_id: null,
    remote_location: 's3',
    url: `https://${FAKE_API_HOST}/v1/files/${id}/download`,
    add_time: '2025-04-01 09:00:00',
    update_time: '2025-04-01 09:00:00',
    active_flag: true,
    inline_flag: false,
    ...extra,
  }
}

/** Поддельный Pipedrive с данными приёмки. */
export function acceptancePipedrive(): FakePipedrive {
  const fake = fakePipedrive()
  const { state, extra } = fake

  state.users = USERS.map((u) => ({ ...u, locale: LOCALES[u.id] ?? 'uk_UA' }))
  extra.me = state.users.find((u) => u.id === 601) ?? null
  extra.userSettings = { deal_list_columns: ['title', 'value', 'label'] }

  extra.dealFields.push(
    {
      field_name: 'Мітка',
      field_code: 'label',
      field_type: 'set',
      options: LABEL_OPTIONS,
      is_custom_field: false,
    },
    {
      field_name: 'Пакет',
      field_code: FIELD_KEYS.package,
      field_type: 'enum',
      options: [
        { id: PACKAGE_PRO, label: 'PRO' },
        { id: 22, label: 'BASIC' },
      ],
      is_custom_field: true,
    },
    {
      field_name: 'Дата брони',
      field_code: FIELD_KEYS.bookingDate,
      field_type: 'date',
      options: null,
      is_custom_field: true,
    },
    {
      field_name: 'Страница оплаты',
      field_code: FIELD_KEYS.payPage,
      field_type: 'varchar',
      options: null,
      is_custom_field: true,
    },
    {
      field_name: 'Сделка WFP',
      field_code: FIELD_KEYS.wfp,
      field_type: 'varchar',
      options: null,
      is_custom_field: true,
    },
    {
      field_name: 'Філія',
      field_code: FIELD_KEYS.branch,
      field_type: 'enum',
      options: [
        { id: BRANCH_LVIV, label: 'Львів' },
        { id: 32, label: 'Одеса' },
      ],
      is_custom_field: true,
    },
  )

  state.products.push({
    id: 502,
    name: 'PRO',
    is_deleted: false,
    prices: [{ currency: 'UAH', price: 5000 }],
  })

  state.deals.set(
    OLD_DEAL,
    deal(31, {
      label_ids: OLD_DEAL_LABELS,
      custom_fields: {
        [FIELD_KEYS.package]: PACKAGE_PRO,
        [FIELD_KEYS.bookingDate]: BOOKING_DATE,
        [FIELD_KEYS.payPage]: PAY_PAGE,
        [FIELD_KEYS.wfp]: WFP_DEAL,
      },
    }),
  )
  state.deals.set(FRANCH_DEAL, deal(2, { custom_fields: { [FIELD_KEYS.branch]: BRANCH_LVIV } }))
  state.deals.set(DISABLED_OWNER_DEAL, deal(50, { owner_id: 602 }))
  state.deals.set(
    SECOND_OPEN_DEAL,
    deal(51, {
      person_id: 903,
      stage_id: 11,
      status: 'open',
      lost_time: null,
      close_time: null,
      lost_reason: null,
      add_time: '2025-05-03T10:45:00Z',
      update_time: '2025-05-03T10:45:00Z',
    }),
  )

  const note = (id: number, content: string, pinned: boolean) => ({
    id,
    user_id: 603,
    deal_id: OLD_DEAL,
    person_id: null,
    org_id: null,
    lead_id: null,
    content,
    add_time: '2025-04-01 09:00:00',
    update_time: '2025-04-01 09:00:00',
    active_flag: true,
    pinned_to_deal_flag: pinned,
  })
  state.notes.set(PINNED_NOTE, note(PINNED_NOTE, PINNED_NOTE_HTML, true))
  state.notes.set(PLAIN_NOTE, note(PLAIN_NOTE, '<p>Звичайна нотатка</p>', false))

  extra.files.set(
    NOTE_IMAGE_FILE,
    file(NOTE_IMAGE_FILE, {
      note_id: PINNED_NOTE,
      file_name: 'foto.png',
      name: 'foto.png',
      file_type: 'png',
      file_size: NOTE_IMAGE_BYTES.length,
      inline_flag: true,
    }),
  )
  extra.fileContents.set(NOTE_IMAGE_FILE, NOTE_IMAGE_BYTES)
  const pdf = new TextEncoder().encode('%PDF-1.4\n% Вигаданий договір\n%%EOF\n')
  extra.files.set(
    DEAL_PDF_FILE,
    file(DEAL_PDF_FILE, {
      file_name: 'Договір.pdf',
      name: 'Договір.pdf',
      file_type: 'pdf',
      file_size: pdf.length,
    }),
  )
  extra.fileContents.set(DEAL_PDF_FILE, pdf)

  // История старой сделки: этап «Новий» (11) → «Зустріч» (12), сумма 300 → 310.
  extra.changelogs.set(OLD_DEAL, [
    {
      field_key: 'stage_id',
      old_value: '11',
      new_value: '12',
      time: '2025-03-10 10:00:00',
      actor_user_id: 603,
    },
    {
      field_key: 'value',
      old_value: '300',
      new_value: '310',
      time: '2025-03-12 11:00:00',
      actor_user_id: 601,
    },
  ])
  return fake
}
