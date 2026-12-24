import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { noteImageSrc, sanitizeNoteHtml } from '@alpi/shared'
import { sql } from 'kysely'
import { type FileStorage, localDiskStorage, objectKey } from '../storage/storage.ts'
import type { NotesPlan, PlannedNote } from './notes-plan.ts'
import { stripedPng } from './png.ts'
import { ensure, link, SEED_SOURCE, seededIds, type Trx } from './store.ts'

// Запись заметок сделок плана (notes-plan.ts, тикет crm-pipedrive-look/38) служебной ролью —
// внутри транзакции writeProject (store.ts), после сделок; сброс — внутри транзакции
// resetProjects, до сделок: заметка держит сделку (store.ts считает её ручной записью).
//
// - Заметка помечена ссылкой external_link (`note`, ключ плана `note-…`), как сделка; файл
//   картинки — тоже (`file`, ключ `note-…/image`).
// - Картинка — файл сделки заметки: содержимое кладётся в хранилище файлов (STORAGE_DIR
//   окружения seed, как у API) до строки file, в текст заметки — путь файла CRM
//   (`/v1/deals/<id>/files/<id>`, noteImageSrc). Без хранилища (STORAGE_DIR не задана) или если
//   хранилище не приняло картинку (каталог не создать, нет прав), заметка с картинкой не
//   создаётся, остальной seed идёт дальше; причина — в журнале seed (skipReason). Если транзакция seed потом откатится, содержимое останется в
//   хранилище без строки file — как у API при сбое после записи.
// - Заметка и файл сдвигают «Час оновлення» сделки (триггер deal_touch, 0040_deal_touch) на
//   «сейчас»; seed ставит его на время заметки, если оно позже прежнего: заметка seed — из
//   прошлого, сортировка канбана и сроки неактивности других сценариев не меняются.
// - Заметка у сделки, которой нет (база не приняла сделку плана), не создаётся.
// - --reset удаляет заметки и файлы seed; содержимое файлов удаляет resetProjects после
//   транзакции (resetNotes возвращает ключи). Заметки и файлы, добавленные руками, остаются и
//   держат свою сделку. Ручная заметка, куда вставили картинку seed, после сброса покажет
//   «Зображення недоступне».

export interface NotesCounts {
  notes: number
  images: number
  /** Заметки с картинкой, пропущенные: хранилища нет или запись в него не удалась. */
  skippedImages: number
  /** Причина первого пропуска картинки — для журнала seed; null — пропусков нет. */
  skipReason: string | null
}

/** Хранилище файлов API из окружения seed: STORAGE_DIR — абсолютный путь; иначе null. */
export function seedFileStorage(env: NodeJS.ProcessEnv): FileStorage | null {
  const dir = env.STORAGE_DIR ?? ''
  return path.isAbsolute(dir) ? localDiskStorage(dir) : null
}

/**
 * Досоздаёт заметки плана. `userIds` — id пользователей по ключу плана, `dealIds` — id сделок
 * seed по ключу плана.
 */
export async function writeNotes(
  db: Trx,
  pid: string,
  plan: NotesPlan,
  userIds: ReadonlyMap<string, string>,
  dealIds: ReadonlyMap<string, string>,
  storage: FileStorage | null,
): Promise<NotesCounts> {
  const counts: NotesCounts = { notes: 0, images: 0, skippedImages: 0, skipReason: null }
  const items = plan.notes.filter((note) => dealIds.has(note.dealKey))
  const touched = new Map<string, Date>()
  const { created } = await ensure(db, pid, 'note', items, async (rows) => {
    const done: string[] = []
    for (const { id, item } of rows) {
      const dealId = dealIds.get(item.dealKey) ?? ''
      const authorId = userIds.get(item.authorKey)
      if (!authorId) throw new Error(`нет пользователя ${item.authorKey}`)
      // «Час оновлення» сделки — до writeImage: строка file запускает deal_touch и ставит «сейчас».
      const deal = await db
        .selectFrom('deal')
        .select('updated_at')
        .where('id', '=', dealId)
        .executeTakeFirstOrThrow()
      let html = item.html
      if (item.image) {
        const image = storage
          ? await writeImage(db, pid, item, dealId, authorId, storage)
          : { error: 'не задана STORAGE_DIR' }
        if ('error' in image) {
          counts.skippedImages += 1
          counts.skipReason ??= image.error
          continue
        }
        html = sanitizeNoteHtml(
          `${html}<p><img src="${noteImageSrc({ record: 'deals', recordId: dealId, fileId: image.fileId })}" alt="${item.image.name}"></p>`,
        )
        counts.images += 1
      }
      // Картинку пропустили (continue выше) — сделку не трогаем.
      const before = new Date(touched.get(dealId) ?? deal.updated_at)
      touched.set(dealId, before > item.createdAt ? before : item.createdAt)
      await db
        .insertInto('note')
        .values({
          id,
          project_id: pid,
          deal_id: dealId,
          text: html,
          author_id: authorId,
          created_at: item.createdAt,
          updated_at: item.createdAt,
          pinned_at: item.pinned ? item.createdAt : null,
        })
        .execute()
      done.push(id)
    }
    return done
  })
  // «Час оновлення» сделок — прежний или время заметки, если оно позже (см. заголовок).
  for (const [dealId, at] of touched) {
    await db.updateTable('deal').set({ updated_at: at }).where('id', '=', dealId).execute()
  }
  counts.notes = created
  return counts
}

/**
 * Картинка заметки — файл сделки: содержимое в хранилище, затем строка file с пометкой.
 * Запись в хранилище не удалась (каталог STORAGE_DIR не создать, нет прав) — `{ error }`: в базу
 * ничего не пишется, транзакция seed цела (хранилище — вне SQL), заметка пропускается.
 */
async function writeImage(
  db: Trx,
  pid: string,
  note: PlannedNote,
  dealId: string,
  authorId: string,
  storage: FileStorage,
): Promise<{ fileId: string } | { error: string }> {
  const image = note.image
  if (!image) throw new Error(`у заметки ${note.key} нет картинки`)
  const key = `${note.key}/image`
  // Файл уже есть (заметку удалили руками, файл остался) — заметка ссылается на него.
  const known = (await seededIds(db, pid, 'file')).get(key)
  if (known) return { fileId: known }
  const id = randomUUID()
  const content = stripedPng(image.width, image.height, image.top, image.bottom)
  const storageKey = objectKey(pid, id)
  try {
    await storage.put(
      storageKey,
      (async function* () {
        yield content
      })(),
    )
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { error: `хранилище файлов не приняло картинку: ${reason}` }
  }
  await db
    .insertInto('file')
    .values({
      id,
      project_id: pid,
      deal_id: dealId,
      name: image.name,
      content_type: 'image/png',
      size: content.length,
      storage_key: storageKey,
      author_id: authorId,
      created_at: note.createdAt,
    })
    .execute()
  await link(db, pid, 'file', [{ id, key }])
  return { fileId: id }
}

/**
 * Удаляет заметки и файлы seed проекта `pid` (см. заголовок). Возвращает ключи хранилища
 * удалённых файлов: содержимое удаляется после транзакции.
 */
export async function resetNotes(db: Trx, pid: string): Promise<string[]> {
  const marked = (table: 'note' | 'file') => sql`(
    select l.entity_id::uuid from external_link l
    where l.project_id = ${pid} and l.source = ${SEED_SOURCE} and l.entity_type = ${table}
  )`
  await sql`delete from note where project_id = ${pid} and id in ${marked('note')}`.execute(db)
  const files = await sql<{ storage_key: string | null }>`
    delete from file where project_id = ${pid} and id in ${marked('file')} returning storage_key
  `.execute(db)
  // У файла-ссылки содержимого в хранилище нет.
  return files.rows.flatMap((r) => r.storage_key ?? [])
}
