import type { ProjectPlan } from './plan.ts'
import type { Rgb } from './png.ts'

// Заметки сделок для pnpm seed (тикет crm-pipedrive-look/38; .scratch/crm-pipedrive-look/spec.md,
// «Приёмка владельцем», пункты 8, 14, 16) — чистая функция от плана проекта и «сейчас», без
// генератора: при том же зерне — те же заметки у тех же сделок. Пишет notes-store.ts прямой
// вставкой служебной ролью, как сделки (store.ts).
//
// - Заметки — у открытых сделок воронки проекта, которые ведёт `authorKey` (в ALPI —
//   seed.manager02@example.com, менеджер сценария приёмки e2e/crm-pipedrive-look-acceptance.spec.ts);
//   автор заметки — он же.
// - Пять заметок на пяти разных сделках: закреплённая (видна в «Фокусе» сверху), с
//   форматированием (жирный, список, ссылка), с картинкой — файлом этой же сделки, с таблицей и
//   длинная — лента показывает её начало (тикет crm-deals/24). Тексты — HTML белого списка
//   (sanitizeNoteHtml, @alpi/shared): очистка их не меняет.
// - Ключи заметок (`note-…`) стабильны: по ним повторный запуск находит созданное (external_link,
//   как у сделок).

/** Картинка заметки: PNG в две полосы (png.ts), файл сделки заметки. */
export interface PlannedNoteImage {
  /** Имя файла сделки и подпись картинки (alt). */
  name: string
  width: number
  height: number
  top: Rgb
  bottom: Rgb
}

export interface PlannedNote {
  key: string
  /** Сделка плана, к которой заметка. */
  dealKey: string
  /** Автор — пользователь плана. */
  authorKey: string
  /** HTML белого списка без картинки; картинка — в конце, отдельным абзацем (notes-store.ts). */
  html: string
  pinned: boolean
  /** Картинка из файла сделки; без хранилища файлов такая заметка не создаётся. */
  image: PlannedNoteImage | null
  createdAt: Date
}

export interface NotesPlan {
  notes: PlannedNote[]
}

export function emptyNotes(): NotesPlan {
  return { notes: [] }
}

/** Отличительные строки текстов заметок seed: по ним их находит сценарий приёмки. */
export const SEED_NOTE_MARKS = {
  pinned: 'дзвонити лише після 14:00',
  formatted: 'Підсумок зустрічі',
  image: 'Схема підключення від клієнта',
  table: 'Порівняння курсів для клієнта',
  long: 'Розшифровка довгої розмови',
} as const

export interface NotesOptions {
  /** Чьи сделки и кто автор; null — в проекте заметок seed нет. */
  authorKey: string | null
  now: Date
}

/** Сделки, которые меняют операции и запросы тестового ключа API (history-plan.ts). */
function busyDeals(project: ProjectPlan): Set<string> {
  const keys = new Set<string>()
  const edit = (deal: { dealKey: string } | { requestKey: string }) => {
    if ('dealKey' in deal) keys.add(deal.dealKey)
  }
  for (const operation of project.history.operations) {
    for (const key of operation.dealKeys) keys.add(key)
    for (const change of operation.edits) edit(change.deal)
  }
  for (const request of project.history.apiKey.requests) {
    if (request.kind === 'stage' || request.kind === 'owner') keys.add(request.dealKey)
    if (request.kind === 'note') edit(request.deal)
  }
  for (const change of project.history.apiKey.edits) edit(change.deal)
  return keys
}

const HOUR = 3_600_000

/** Таблица шире телефона: в заметке она прокручивается в своём блоке. */
const COURSES = [
  ['Курс', 'Рівень', 'Формат', 'Занять', 'Тривалість', 'Викладач', 'Ціна'],
  ['Англійська', 'B1', 'Група до 8 осіб', '48', '6 місяців', 'Вигадана Олена', '300 €'],
  ['Англійська', 'B1', 'Індивідуально', '32', '4 місяці', 'Вигаданий Павло', '640 €'],
  ['Німецька', 'A2', 'Група до 6 осіб', '40', '5 місяців', 'Вигадана Ірина', '350 €'],
]

function tableHtml([head = [], ...rows]: string[][]): string {
  const row = (tag: string, cells: string[]) =>
    `<tr>${cells.map((cell) => `<${tag}>${cell}</${tag}>`).join('')}</tr>`
  return `<table>${row('th', head)}${rows.map((cells) => row('td', cells)).join('')}</table>`
}

/** Около 30 000 символов: больше прежнего предела заметки в 20 000. */
const LONG_TALK = Array.from(
  { length: 200 },
  (_, n) =>
    `<p><b>Репліка ${n + 1}.</b> Клієнт розповідає про свої цілі, менеджер уточнює розклад, рівень і бюджет навчання та записує домовленості.</p>`,
).join('')

/**
 * Заполняет `project.notes`: пять заметок на открытых сделках `authorKey` в основной воронке
 * проекта (см. заголовок). Берутся только сделки основного плана (`deal-…`; сделки приёма
 * сливаются и скрываются) и не те, что трогают операции и запросы ключа: операция могла бы
 * передать сделку другому менеджеру или закрыть её.
 */
export function addNotes(project: ProjectPlan, options: NotesOptions): void {
  const { authorKey, now } = options
  if (authorKey === null) {
    project.notes = emptyNotes()
    return
  }
  const busy = busyDeals(project)
  const deals = project.deals.filter(
    (deal) =>
      deal.ownerKey === authorKey &&
      deal.status === 'open' &&
      !deal.archived &&
      deal.pipelineCode === project.code &&
      deal.key.startsWith('deal-') &&
      !busy.has(deal.key),
  )
  const texts: Omit<PlannedNote, 'key' | 'dealKey' | 'authorKey' | 'createdAt'>[] = [
    {
      html: `<p><b>Важливо:</b> клієнт просить ${SEED_NOTE_MARKS.pinned}.</p>`,
      pinned: true,
      image: null,
    },
    {
      html:
        `<p>${SEED_NOTE_MARKS.formatted} <b>з клієнтом</b>:</p>` +
        '<ul><li>надіслати договір</li><li>погодити графік навчання</li></ul>' +
        '<p>Деталі — у <a href="https://example.com/brief">брифі клієнта</a>.</p>',
      pinned: false,
      image: null,
    },
    {
      html: `<p>${SEED_NOTE_MARKS.image}:</p>`,
      pinned: false,
      image: {
        name: 'схема-підключення.png',
        width: 320,
        height: 180,
        top: [37, 99, 235],
        bottom: [250, 204, 21],
      },
    },
    {
      html: `<p>${SEED_NOTE_MARKS.table}:</p>${tableHtml(COURSES)}`,
      pinned: false,
      image: null,
    },
    {
      html: `<p>${SEED_NOTE_MARKS.long}:</p>${LONG_TALK}`,
      pinned: false,
      image: null,
    },
  ]
  project.notes = {
    notes: deals.flatMap((deal, n) => {
      const text = texts[n]
      if (!text) return []
      // Позже сделки и раньше «сейчас»: заметка — за последние часы.
      const created = Math.min(
        Math.max(deal.createdAt.getTime() + 60_000, now.getTime() - (n + 1) * HOUR),
        now.getTime() - 60_000,
      )
      return [
        {
          key: `note-${String(n + 1).padStart(2, '0')}`,
          dealKey: deal.key,
          authorKey,
          ...text,
          createdAt: new Date(created),
        },
      ]
    }),
  }
}
