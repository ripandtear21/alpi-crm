import { FIRST_NAMES, LAST_NAMES } from './names.ts'
import type { PlannedDeal, ProjectPlan } from './plan.ts'
import type { Random } from './random.ts'

// Данные эпика crm-history для pnpm seed (тикет crm-history/08) — чистая функция от плана
// проекта и генератора с зерном: те же сделки, люди и тексты при каждом запуске. Что создаётся
// (пишет history-store.ts функциями приложения):
//
// - Массовые операции разных действий: свежие (откат доступен) — смена этапа, архив, удаление в
//   корзину; старше 30 дней (откат недоступен) — передача сделок и смена ответственного. После
//   архива — ручные правки части сделок (предпросмотр отката показывает пропуски), после смены
//   этапа — тоже, и её seed сразу откатывает: готовый откат с отчётом «вернули и пропустили».
// - Тестовый ключ API «Автоматизація (тестові дані)» и серия его запросов за последние сутки: контакты,
//   сделки с новым контактом, заметки, смена этапа и ответственного; последними — правка одной
//   своей заметки и удаление другой (тикет crm-history/14): откат ключа за период, начатый после
//   этих заметок, возвращает текст и заметку из корзины. Потом — ручные правки части записей:
//   откат ключа за период показывает и возврат, и пропуски.
//
// Сделки операций — только из сделок плана людей и сделок (`deal-…` у контакта `contact-…`):
// открытые, не в архиве, на первом этапе основной воронки, с ответственным (ручную правку делает
// он). Сделки готовых дублей и слияний (тикет crm-intake/10) не берутся: слитая сделка в операцию
// не попадает. Наборы сделок разных операций и запросов ключа не пересекаются.

/**
 * Название тестового ключа API в каждом проекте seed. Не «Автоматизація (тест)»: этот ключ на
 * данных seed создаёт приёмка crm-api (`.scratch/crm-api/spec.md`, шаг 1; её автотест и e2e), а
 * название уникально среди неотозванных ключей проекта.
 */
export const SEED_API_KEY_NAME = 'Автоматизація (тестові дані)'

/** Шаблон роли тестового ключа: «Керівник» — сделки, контакты, заметки и передача сделок. */
export const SEED_API_KEY_ROLE = 'head'

export type PlannedBulkAction =
  | 'deals.archive'
  | 'deals.stage'
  | 'deals.trash'
  | 'deals.assign'
  | 'deals.transfer'

/** Ручная правка одной сделки после операции или запроса ключа. */
export interface PlannedEdit {
  key: string
  /** Сделка плана или сделка, созданная запросом ключа (ключ запроса). */
  deal: { dealKey: string } | { requestKey: string }
  /** Кто правит — ключ пользователя плана. */
  byKey: string
  change:
    | { kind: 'archive' }
    | { kind: 'unarchive' }
    | { kind: 'stage'; stageIndex: number }
    | { kind: 'owner'; ownerKey: string }
}

export interface PlannedOperation {
  key: string
  action: PlannedBulkAction
  initiatorKey: string
  /** Выбор — сделки плана; у передачи пусто: открытые сделки `fromKey` на момент запуска. */
  dealKeys: string[]
  params:
    | { kind: 'none' }
    | { kind: 'stage'; stageIndex: number }
    | { kind: 'owner'; ownerKey: string }
    | { kind: 'transfer'; fromKey: string; toKey: string }
  /** Сколько суток назад операция прошла: 0 — сейчас; больше 30 — откат уже недоступен. */
  ageDays: number
  /** Ручные правки части сделок после операции. */
  edits: PlannedEdit[]
  /** Откатить сразу после правок — от имени администратора seed. */
  undo: boolean
}

/** Новый контакт в запросе ключа: только выдуманные имя и email на example.com. */
export interface PlannedKeyContact {
  firstName: string
  lastName: string
  email: string
}

export type PlannedKeyRequest = { key: string; hoursAgo: number } & (
  | { kind: 'contact'; contact: PlannedKeyContact }
  | { kind: 'deal'; title: string; contact: PlannedKeyContact; stageIndex: number }
  | { kind: 'note'; deal: PlannedEdit['deal']; text: string }
  | { kind: 'stage'; dealKey: string; stageIndex: number }
  | { kind: 'owner'; dealKey: string; ownerKey: string }
  /** Новый текст заметки, которую ключ написал раньше (`noteKey` — ключ того запроса). */
  | { kind: 'note-edit'; noteKey: string; text: string }
  /** Удаление заметки, которую ключ написал раньше: она уходит в корзину. */
  | { kind: 'note-delete'; noteKey: string }
)

export interface HistoryPlan {
  /** Код основной воронки проекта: этапы операций и запросов ключа — её. */
  pipelineCode: string
  /** Массовые операции в порядке выполнения (от старых к свежим). */
  operations: PlannedOperation[]
  apiKey: {
    name: string
    /** Запросы в порядке выполнения (от ранних к поздним). */
    requests: PlannedKeyRequest[]
    /** Ручные правки после запросов. */
    edits: PlannedEdit[]
  }
}

/** План без данных эпика: его заполняет addHistory. */
export function emptyHistory(): HistoryPlan {
  return {
    pipelineCode: '',
    operations: [],
    apiKey: { name: SEED_API_KEY_NAME, requests: [], edits: [] },
  }
}

/** Сколько сделок берёт каждая операция и запрос ключа проекта (меньше, если сделок мало). */
export interface HistorySizes {
  archive: number
  stage: number
  trash: number
  assign: number
  keyStage: number
  keyOwner: number
  keyDeals: number
  keyContacts: number
}

export interface HistoryProfile {
  mainPipeline: string
  sizes: HistorySizes
  /** Кто запускает массовые операции (нужно право «массовые операции»). */
  initiatorKey: string
  /** Передача: кто передаёт, чьи открытые сделки и кому. */
  transfer: { initiatorKey: string; fromKey: string; toKey: string }
  /** Новый ответственный старой смены ответственного. */
  assignTo: string
  /** Кому ключ передаёт сделки; кто «берёт в работу» созданную ключом сделку. */
  keyOwnerTo: string
  /** Префикс email контактов ключа (уникален в проекте). */
  emailPrefix: string
}

/** Профиль ALPI: операции запускает администратор seed `adminKey`. */
export function alpiHistory(adminKey: string): HistoryProfile {
  return {
    mainPipeline: 'alpi',
    sizes: {
      archive: 20,
      stage: 10,
      trash: 5,
      assign: 8,
      keyStage: 3,
      keyOwner: 2,
      keyDeals: 3,
      keyContacts: 2,
    },
    initiatorKey: adminKey,
    // Тимлид второй команды передаёт сделки ушедшего менеджера коллеге из своей команды.
    transfer: { initiatorKey: 'manager-06', fromKey: 'manager-10', toKey: 'manager-09' },
    assignTo: 'manager-03',
    keyOwnerTo: 'manager-04',
    emailPrefix: 'alpi.auto',
  }
}

/** Профиль «Франча»: у его менеджеров нет права передачи — передаёт администратор. */
export function franchHistory(adminKey: string): HistoryProfile {
  return {
    mainPipeline: 'franch',
    // Сделок у «Франча» в десять раз меньше: операции — по нескольку сделок.
    sizes: {
      archive: 3,
      stage: 3,
      trash: 1,
      assign: 2,
      keyStage: 1,
      keyOwner: 1,
      keyDeals: 2,
      keyContacts: 1,
    },
    initiatorKey: adminKey,
    transfer: { initiatorKey: adminKey, fromKey: 'manager-07', toKey: 'manager-03' },
    assignTo: 'manager-02',
    keyOwnerTo: 'manager-02',
    emailPrefix: 'franch.auto',
  }
}

/** Этап (номер в основной воронке), на который переводят операция и ключ; ручная правка — на 0. */
const STAGE_TO = 1

/** Возраст старых операций в сутках: откат доступен 30 суток. */
const TRANSFER_AGE_DAYS = 45
const ASSIGN_AGE_DAYS = 35

/** Запросы ключа — с этого часа назад до этого (последние сутки, не последний час). */
const KEY_FIRST_HOURS_AGO = 22
const KEY_LAST_HOURS_AGO = 2

/** Новый текст заметки key-note-1 (правка ключом) и текст заметки, которую ключ потом удалит. */
const NOTE_EDIT_TEXT = 'Автоматизація: клієнт передзвонив сам, розмову перенесено на завтра'
const NOTE_REMOVED_TEXT = 'Автоматизація: повідомлення надіслано двічі — дубль'

const NOTE_TEXTS = [
  'Автоматизація: клієнт заповнив форму на сайті, передзвонити протягом дня',
  'Автоматизація: лист із програмою курсу надіслано',
  'Автоматизація: дзвінок не відбувся, повторити завтра',
  'Автоматизація: клієнт відкрив лист і перейшов за посиланням',
]

function person(random: Random) {
  const [firstName, firstLatin] = random.pick(FIRST_NAMES)
  const [lastName, lastLatin] = random.pick(LAST_NAMES)
  return { firstName, lastName, latin: `${firstLatin}.${lastLatin}`.toLowerCase() }
}

/** Перемешивание Фишера — Йейтса генератором с зерном. */
function shuffled<T>(random: Random, items: readonly T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = random.int(0, i)
    const a = out[i] as T
    out[i] = out[j] as T
    out[j] = a
  }
  return out
}

/**
 * Добавляет в план проекта данные эпика crm-history. Вызывается после людей, сделок и данных
 * приёма (addIntake): сделки готовых дублей и слияний уже известны и не берутся.
 */
export function addHistory(project: ProjectPlan, random: Random, profile: HistoryProfile): void {
  const { sizes } = profile
  const merged = new Set(project.intake.merges.flatMap((m) => [m.survivorKey, m.mergedKey]))
  const eligible = (deal: PlannedDeal): deal is PlannedDeal & { contactKey: string } =>
    deal.key.startsWith('deal-') &&
    deal.contactKey !== null &&
    deal.contactKey.startsWith('contact-') &&
    !merged.has(deal.contactKey) &&
    deal.pipelineCode === profile.mainPipeline &&
    !deal.archived &&
    deal.ownerKey !== null &&
    // Сделки уходящего менеджера целиком забирает передача.
    deal.ownerKey !== profile.transfer.fromKey
  const seen = new Set<string>()
  const pool = shuffled(
    random,
    project.deals.filter(eligible).filter((d) => !seen.has(d.contactKey) && seen.add(d.contactKey)),
  )
  const take = (n: number, also: (deal: PlannedDeal) => boolean = () => true) => {
    const taken: PlannedDeal[] = []
    for (let i = 0; i < pool.length && taken.length < n; ) {
      const deal = pool[i] as PlannedDeal
      if (also(deal)) {
        taken.push(deal)
        pool.splice(i, 1)
      } else i++
    }
    return taken
  }
  /**
   * Открытая сделка на первом этапе: её этап операция и ключ переводят вперёд. Сделку с
   * дальнего этапа назад не двигают — там суммы и заполненные поля этапа (правила плана).
   */
  const movable = (deal: PlannedDeal) => deal.status === 'open' && deal.stageIndex === 0
  // Сначала то, чему нужны открытые сделки (смена этапа и ответственного), — при нехватке
  // сделок в маленьком проекте; архив, корзина и старая смена ответственного берут любые.
  const staged = take(sizes.stage, movable)
  const keyStaged = take(sizes.keyStage, movable)
  const keyOwned = take(
    sizes.keyOwner,
    (d) => d.status === 'open' && d.ownerKey !== profile.keyOwnerTo,
  )
  const archived = take(sizes.archive)
  const keyNoted = take(1)
  const trashed = take(sizes.trash)
  const assigned = take(sizes.assign, (d) => d.ownerKey !== profile.assignTo)

  const operations: PlannedOperation[] = []
  const op = (
    key: string,
    action: PlannedBulkAction,
    deals: PlannedDeal[],
    rest: Partial<PlannedOperation> = {},
  ) => {
    if (deals.length === 0 && action !== 'deals.transfer') return
    operations.push({
      key,
      action,
      initiatorKey: profile.initiatorKey,
      dealKeys: deals.map((d) => d.key),
      params: { kind: 'none' },
      ageDays: 0,
      edits: [],
      undo: false,
      ...rest,
    })
  }
  const ownerOf = (deal: PlannedDeal) => deal.ownerKey ?? profile.initiatorKey
  // Старые — первыми: время операции сдвигается в прошлое после выполнения, и порядок записей
  // истории совпадает с порядком выполнения.
  op('history-transfer', 'deals.transfer', [], {
    initiatorKey: profile.transfer.initiatorKey,
    params: { kind: 'transfer', fromKey: profile.transfer.fromKey, toKey: profile.transfer.toKey },
    ageDays: TRANSFER_AGE_DAYS,
  })
  op('history-assign', 'deals.assign', assigned, {
    params: { kind: 'owner', ownerKey: profile.assignTo },
    ageDays: ASSIGN_AGE_DAYS,
  })

  // Запросы ключа — между старыми и свежими операциями: их время сдвигается на часы назад.
  const requests: PlannedKeyRequest[] = []
  const contact = (n: number): PlannedKeyContact => {
    const p = person(random)
    return {
      firstName: p.firstName,
      lastName: p.lastName,
      email: `${profile.emailPrefix}.${p.latin}.${n}@example.com`,
    }
  }
  for (let i = 1; i <= sizes.keyContacts; i++) {
    requests.push({ key: `key-contact-${i}`, hoursAgo: 0, kind: 'contact', contact: contact(i) })
  }
  for (let i = 1; i <= sizes.keyDeals; i++) {
    const c = contact(sizes.keyContacts + i)
    requests.push({
      key: `key-deal-${i}`,
      hoursAgo: 0,
      kind: 'deal',
      title: `${c.firstName} ${c.lastName} — заявка з сайту`,
      contact: c,
      // Сразу «в работу», не на первый этап: «Новий лід» — только сделки, созданные до сегодня
      // (на этом держится массовый архив шага 7 e2e/acceptance.spec.ts).
      stageIndex: STAGE_TO,
    })
  }
  const noteText = (i: number) => NOTE_TEXTS[i % NOTE_TEXTS.length] as string
  if (sizes.keyDeals > 0) {
    requests.push({
      key: 'key-note-1',
      hoursAgo: 0,
      kind: 'note',
      deal: { requestKey: 'key-deal-1' },
      text: noteText(0),
    })
    // Её ключ удалит в конце серии.
    requests.push({
      key: 'key-note-removed',
      hoursAgo: 0,
      kind: 'note',
      deal: { requestKey: 'key-deal-1' },
      text: NOTE_REMOVED_TEXT,
    })
  }
  for (const [i, deal] of keyNoted.entries()) {
    requests.push({
      key: `key-note-${i + 2}`,
      hoursAgo: 0,
      kind: 'note',
      deal: { dealKey: deal.key },
      text: noteText(i + 1),
    })
  }
  for (const [i, deal] of keyStaged.entries()) {
    requests.push({
      key: `key-stage-${i + 1}`,
      hoursAgo: 0,
      kind: 'stage',
      dealKey: deal.key,
      stageIndex: STAGE_TO,
    })
  }
  for (const [i, deal] of keyOwned.entries()) {
    requests.push({
      key: `key-owner-${i + 1}`,
      hoursAgo: 0,
      kind: 'owner',
      dealKey: deal.key,
      ownerKey: profile.keyOwnerTo,
    })
  }
  if (sizes.keyDeals > 0) {
    // Последними: правка и удаление своих заметок (у заметок к сделке плана в маленьком проекте
    // может не хватить сделок — заметки к первой сделке ключа).
    requests.push(
      {
        key: 'key-note-edit',
        hoursAgo: 0,
        kind: 'note-edit',
        noteKey: 'key-note-1',
        text: NOTE_EDIT_TEXT,
      },
      { key: 'key-note-delete', hoursAgo: 0, kind: 'note-delete', noteKey: 'key-note-removed' },
    )
  }
  // Время — равномерно от KEY_FIRST_HOURS_AGO до KEY_LAST_HOURS_AGO часов назад.
  const span = KEY_FIRST_HOURS_AGO - KEY_LAST_HOURS_AGO
  for (const [i, request] of requests.entries()) {
    const step = requests.length > 1 ? (span * i) / (requests.length - 1) : 0
    request.hoursAgo = Math.round((KEY_FIRST_HOURS_AGO - step) * 100) / 100
  }
  const keyEdits: PlannedEdit[] = []
  const firstStaged = keyStaged[0]
  if (firstStaged) {
    // Человек вернул сделку на первый этап после ключа: откат ключа её пропустит.
    keyEdits.push({
      key: 'key-edit-stage',
      deal: { dealKey: firstStaged.key },
      byKey: ownerOf(firstStaged),
      change: { kind: 'stage', stageIndex: 0 },
    })
  }
  if (sizes.keyDeals >= 2) {
    // Созданную ключом сделку взяли в работу руками: откат ключа её не удалит.
    keyEdits.push({
      key: 'key-edit-owner',
      deal: { requestKey: 'key-deal-2' },
      byKey: profile.initiatorKey,
      change: { kind: 'owner', ownerKey: profile.keyOwnerTo },
    })
  }

  // Свежие: смена этапа (сразу откатывается), архив (ждёт отката владельцем), корзина.
  const stageEdits = staged.slice(0, 2).map(
    (deal, i): PlannedEdit => ({
      key: `history-stage/edit-${i + 1}`,
      deal: { dealKey: deal.key },
      byKey: ownerOf(deal),
      change: { kind: 'stage', stageIndex: 0 },
    }),
  )
  op('history-stage', 'deals.stage', staged, {
    params: { kind: 'stage', stageIndex: STAGE_TO },
    // Откат с отчётом «вернули и пропустили» — только если есть что вернуть после правок.
    edits: staged.length > stageEdits.length ? stageEdits : [],
    undo: staged.length > stageEdits.length,
  })
  const [unarchivedByHand] = archived
  const stagedByHand = archived.slice(1).find((d) => d.stageIndex === 0)
  const archiveEdits: PlannedEdit[] = []
  if (unarchivedByHand && archived.length > 1) {
    // Как шаг 2 сценария приёмки: менеджер снял архив и снова заархивировал — поле изменено
    // после операции; другой сделке сменил этап — это поле операция не меняла.
    archiveEdits.push(
      {
        key: 'history-archive/edit-1',
        deal: { dealKey: unarchivedByHand.key },
        byKey: ownerOf(unarchivedByHand),
        change: { kind: 'unarchive' },
      },
      {
        key: 'history-archive/edit-2',
        deal: { dealKey: unarchivedByHand.key },
        byKey: ownerOf(unarchivedByHand),
        change: { kind: 'archive' },
      },
    )
    if (stagedByHand) {
      archiveEdits.push({
        key: 'history-archive/edit-3',
        deal: { dealKey: stagedByHand.key },
        byKey: ownerOf(stagedByHand),
        change: { kind: 'stage', stageIndex: STAGE_TO },
      })
    }
  }
  op('history-archive', 'deals.archive', archived, { edits: archiveEdits })
  op('history-trash', 'deals.trash', trashed)

  project.history = {
    pipelineCode: profile.mainPipeline,
    operations,
    apiKey: { name: SEED_API_KEY_NAME, requests, edits: keyEdits },
  }
}
