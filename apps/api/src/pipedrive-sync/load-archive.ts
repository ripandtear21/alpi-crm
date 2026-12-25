import {
  type ArchiveList,
  appendList,
  countList,
  hasList,
  listItems,
  lookupList,
  readList,
  writeList,
} from './archive.ts'
import {
  type EntityDef,
  idField,
  type ListSource,
  LONG_LISTS,
  type LoadClient,
  type LoadContext,
  recordId,
} from './entities.ts'

// Архив одного запуска загрузки для записи в CRM (тикет crm-pipedrive-sync/31). Память загрузки не
// должна расти с числом записей: длинные списки (LONG_LISTS) пишутся в файл по мере выгрузки и
// читаются из него по записи, а держатся только наборы id. Файл — прежнего вида (archive.ts).

export interface LoadArchive extends ListSource {
  /** Выгружает список `name` из Pipedrive в архив; возвращает число записей. */
  fetch(name: ArchiveList, def: EntityDef, client: LoadClient, ctx: LoadContext): Promise<number>
  /** Дописывает в список записи, которых в нём ещё нет (по id, каждая один раз). */
  append(name: ArchiveList, items: readonly unknown[]): Promise<void>
  /** Дописывает новые записи, не перечитывая список; списка нет — создаёт. */
  extend(name: ArchiveList, items: readonly unknown[]): Promise<void>
}

/** Чем архив ночной сверки отличается от архива загрузки (reconcile-files.ts). */
export interface ArchiveOptions {
  /** Как дописывать список. */
  append?: typeof appendList
  /** Выполняется с записями списка перед тем, как они лягут в файл: каждая страница и дозапись. */
  onPage?: ((name: ArchiveList, items: readonly unknown[]) => Promise<void>) | undefined
}

/** Архив папки `run`; строки с `secret` (токен API) пишутся с `***`. */
export function loadArchive(
  root: string,
  run: string,
  secret: string,
  { append = appendList, onPage = async () => {} }: ArchiveOptions = {},
): LoadArchive {
  const counts = new Map<ArchiveList, number>()
  /** Короткие списки сущности, выгруженные вместе: описания полей и меток — один ответ. */
  let short: { def: EntityDef; lists: Promise<Partial<Record<ArchiveList, unknown[]>>> } | null =
    null
  const extend = async (name: ArchiveList, items: readonly unknown[]) => {
    await onPage(name, items)
    const known = counts.get(name)
    const exists = await hasList(root, run, name)
    const added = await (exists ? append : writeList)(root, run, name, items, secret)
    if (!exists) counts.set(name, added)
    else if (known !== undefined) counts.set(name, known + added)
  }
  return {
    extend,
    async read(name) {
      // Не «прочитать всё-таки целиком»: на полном объёме это гигабайты.
      if (LONG_LISTS.has(name)) throw new Error(`список ${name} читается только по записи`)
      return readList(root, run, name)
    },
    items: (name, skip, only) => listItems(root, run, name, skip, only),
    async count(name) {
      const known = counts.get(name) ?? (await countList(root, run, name))
      counts.set(name, known)
      return known
    },
    dealLines: () => lookupList(root, run, 'deal_products', (raw) => idField(raw, 'deal_id')),
    async fetch(name, def, client, ctx) {
      // Список, который уже пришёл вместе с соседними, второй раз не читается.
      const held = short?.def === def ? (await short.lists)[name] : undefined
      const pages = held ? undefined : def.pages?.[name]?.(client, ctx)
      if (!pages && short?.def !== def) short = { def, lists: def.fetchAll(client, ctx) }
      const items = pages ? records(name, pages, onPage) : ((await short?.lists)?.[name] ?? [])
      const count = await writeList(root, run, name, items, secret)
      counts.set(name, count)
      return count
    },
    async append(name, items) {
      const fresh = new Map<number | null, unknown>(items.map((raw) => [recordId(raw), raw]))
      for await (const raw of listItems(root, run, name)) fresh.delete(recordId(raw))
      if (fresh.size === 0) return
      await extend(name, [...fresh.values()])
    },
  }
}

async function* records(
  name: ArchiveList,
  pages: AsyncIterable<unknown[]>,
  onPage: NonNullable<ArchiveOptions['onPage']>,
): AsyncGenerator<unknown> {
  for await (const page of pages) {
    await onPage(name, page)
    yield* page
  }
}
