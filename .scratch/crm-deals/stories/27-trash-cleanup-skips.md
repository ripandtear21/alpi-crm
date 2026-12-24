# Code story — crm-deals 27: Ночная очистка корзины не останавливается на одной записи

Kind: pr · Epic: crm-deals · Ticket: 27 · PR: - · Language: ru

## 1. Что было не так

Корзина проекта чистится одной транзакцией. Отказ на одной записи откатывал всё, и для цепочки слитых контактов это повторялось каждую ночь. Сделка или организация, которую восстановили и снова удалили, пока очистка ждала блокировку, стиралась раньше своих 30 дней. Файл, который хранилище не смогло удалить, оставался на диске навсегда.
- Требование: [Что сделать](../issues/27-trash-cleanup-skips.md#что-сделать)

## 2. Срок проверяется у заблокированной строки

Code: `apps/api/src/trash/purgers.ts:40-52` · key lines: 48, 50
```ts
function lockExpired(
  trx: Transaction<Database>,
  table: 'contact' | 'organization',
  cutoff: Date,
): Promise<{ id: string; project_id: string }[]> {
  return trx
    .selectFrom(table)
    .select(['id', 'project_id'])
    .where('deleted_at', '<', cutoff)
    .orderBy('id')
    .forUpdate()
    .execute()
}
```
- Что делает: выбирает просроченные записи сразу с блокировкой. Если строку в это время менял кто-то другой, PostgreSQL ждёт его и проверяет условие ещё раз, уже по новой строке.
- Почему здесь: пункт 2 тикета требует перечитать запись после ожидания; файл назван в тикете. Одна функция служит контактам и организациям; заметки, файлы и задачи стирает `DELETE` с тем же условием, его база тоже проверяет заново.
- Без него: восстановленная запись срывала бы очистку проекта, а удалённая заново стиралась бы раньше срока.
- Требование: [Что сделать](../issues/27-trash-cleanup-skips.md#что-сделать)
- Риски и пробелы test-ов: ожидание проверено у сделок, организаций, контактов и заметок; у файлов и задач — нет, у них тот же `DELETE`.

## 3. У сделок — та же проверка после блокировки цепочки

Code: `apps/api/src/trash/purgers.ts:124-138` · key lines: 126, 131, 132
```ts
    // Сделки со слитыми в них — одним списком по id, как у отката слияния сделок (lockDeals):
    // purge_from_trash стирает цепочку и строки её слияний.
    const locked = await lockDealChains(
      trx,
      rows.map((row) => row.id),
    )
    // Отметка — у заблокированной строки: пока ждали, сделку могли восстановить (crm-deals/27).
    const expired = locked.filter(
      (row) => row.merged_into_id === null && row.deleted_at !== null && row.deleted_at < cutoff,
    )
    return purgeEach(trx, expired, failed, async ({ id }) => {
      await purgeRecord(trx, 'deal', id)
      return 1
    })
  },
```
- Что делает: блокирует сделки вместе со слитыми в них и оставляет только те, что после ожидания всё ещё в корзине и просрочены.
- Почему здесь: порядок блокировок «контакт, сделка» тикет менять запрещает, поэтому сделки по-прежнему блокирует общая `lockDealChains`, а срок сверяется по её ответу.
- Без него: сделка, которую восстановили и удалили заново, стиралась бы в ту же ночь.
- Требование: [Что не менять](../issues/27-trash-cleanup-skips.md#что-не-менять)
- Риски и пробелы test-ов: оба случая ожидания проверены в `apps/api/src/trash/cleanup.test.ts`.

## 4. Каждая запись — в своей точке сохранения

Code: `apps/api/src/trash/purgers.ts:59-76` · key lines: 68, 70, 72
```ts
async function purgeEach<T extends { id: string }>(
  trx: Transaction<Database>,
  records: readonly T[],
  failed: PurgeFailed | undefined,
  purge: (record: T) => Promise<number>,
): Promise<number> {
  let purged = 0
  for (const record of records) {
    try {
      purged += await inSavepoint(trx, () => purge(record))
    } catch (error) {
      if (sqlState(error) === NOT_IN_TRASH) continue
      if (!failed) throw error
      failed(record.id, error)
    }
  }
  return purged
}
```
- Что делает: стирает записи по одной. Ошибка возвращает базу к состоянию до этой записи. «Записи нет в корзине» — пропуск, остальные ошибки уходят в `failed`.
- Почему здесь: тикет требует, чтобы одна запись не останавливала очистку. Точка сохранения — уже готовая `inSavepoint`. Заметки, задачи и файлы стираются одним запросом на вид в одной точке: отдельная строка там отказать не может.
- Без него: один отказ снова откатывал бы корзину всего проекта.
- Требование: [Что сделать](../issues/27-trash-cleanup-skips.md#что-сделать)
- Риски и пробелы test-ов: отказ базы вызван триггером в тесте; обрыв соединения посреди очистки не проверялся, он по-прежнему откатывает проект целиком.

## 5. Цепочка слитых контактов стирается один раз

Code: `apps/api/src/trash/purgers.ts:183-199` · key lines: 187, 188, 197
```ts
    const expiredIds = new Set(expired.map((row) => row.id))
    const gone = new Set<string>()
    return purgeEach(trx, expired, failed, async (contact) => {
      // Уже стёрт вместе с контактом, в который слит.
      if (gone.has(contact.id)) return 0
      const chain = (chains.get(contact.id) ?? []).filter((id) => !gone.has(id))
      for (const id of chain) {
        await detachContact(
          { db: trx, projectId: contact.project_id, actorId: null },
          id,
          dealsOf.get(id) ?? [],
        )
      }
      await purgeRecord(trx, 'contact', contact.id)
      for (const id of chain) gone.add(id)
      return chain.filter((id) => expiredIds.has(id)).length
    })
```
- Что делает: перед стиранием контакта снимает со сделок его и всех слитых в него, потом запоминает стёртых. Когда очередь доходит до уже стёртого, он пропускается.
- Почему здесь: пункт 1 тикета. Функция базы стирает цепочку целиком, поэтому знать о стёртых должна очистка.
- Без него: сделка, где основным был слитый контакт, теряла бы его без записи в истории.
- Требование: [Что сделать](../issues/27-trash-cleanup-skips.md#что-сделать)
- Риски и пробелы test-ов: сам пропуск страхует и обработка `CL001`, поэтому поломка одной строки 187 тестом не ловится: исход тот же.

## 6. Слитые контакты блокируются до сделок

Code: `apps/api/src/contacts/chains.ts:29-37` · key lines: 33, 35
```ts
export async function lockContactChains(
  db: Kysely<Database>,
  ids: readonly string[],
): Promise<void> {
  const chained = [...new Set([...(await contactChains(db, ids)).values()].flat())]
  await sql`
    select id from contact where id = any (${chained}::uuid[]) order by id for update
  `.execute(db)
}
```
- Что делает: блокирует контакты и всех слитых в них одним запросом, по порядку id.
- Почему здесь: слитый контакт уходит вместе с оставшимся. Порядок «контакт, потом сделка» и «по id» — общий со слиянием и его откатом. Функция одна для очистки и для удаления вручную.
- Без него: очистка держала бы сделку и ждала слитый контакт, а человек — наоборот. База обрывает одного из них (`40P01`).
- Требование: [Что не менять](../issues/27-trash-cleanup-skips.md#что-не-менять)
- Риски и пробелы test-ов: проверены оба порядка — человек берёт сделку и берёт оставшегося, для очистки и для удаления вручную.

## 7. Ошибка видна в итоге запуска

Code: `apps/api/src/trash/purge.ts:67-84` · key lines: 70, 75, 78
```ts
  const deleted = await withProject(db, projectId, async (trx) => {
    const counts: Record<string, number> = {}
    for (const [entityType, purger] of registry) {
      counts[entityType] = await purger.purgeExpired(trx, cutoff, failedOf(entityType))
    }
    return counts
  })
  for (const [entityType, purger] of registry) {
    await purger.sweep?.(db, projectId, cutoff, failedOf(entityType))
  }
  if (failures.length > 0) {
    throw new PartialPurgeError(
      failures,
      `корзина проекта ${projectId}: не стёрто ${failures.length}`,
    )
  }
  return deleted
}
```
- Что делает: стирает корзину проекта и фиксирует её, потом запускает уборку хранилища. Были ошибки — бросает их перечень уже после фиксации.
- Почему здесь: файл назван в тикете. Задача `trash-purge` повторяется, только если запуск завершился ошибкой.
- Без него: неудача одной записи была бы видна только в журнале процесса. В журнал она пишется сразу и один раз, поэтому не пропадает и при срыве всей транзакции.
- Требование: [Что сделать](../issues/27-trash-cleanup-skips.md#что-сделать)
- Риски и пробелы test-ов: если фиксация не удалась, уборки хранилища в этот запуск нет.

## 8. Какие объекты считаются лишними

Code: `apps/api/src/files/orphans.ts:38-51` · key lines: 39, 44, 45, 46
```ts
  return withProject(db, projectId, async (trx) => {
    if (!(await trx.selectFrom('file').select('id').limit(1).executeTakeFirst())) return null
    const found: string[] = []
    for (let i = 0; i < keys.length; i += BATCH_SIZE) {
      const { rows } = await sql<{ key: string }>`
        select k.key from unnest(${keys.slice(i, i + BATCH_SIZE)}::text[]) as k(key)
        where current_setting('app.project_id', true) = ${projectId}
          and starts_with(k.key, ${projectId} || '/')
          and not exists (select from file f where f.storage_key = k.key)
      `.execute(trx)
      for (const row of rows) found.push(row.key)
    }
    return found
  })
```
- Что делает: называет ключи, у которых в проекте нет строки `file`. Если выставлен другой проект или ключ чужой, не называет ни одного. Если в проекте нет ни одной строки, отвечает «сверять не с чем».
- Почему здесь: роль приложения видит строки только своего проекта. Строка файла по правилу таблицы (миграция 0012) лежит в проекте из ключа, поэтому искать надо в нём.
- Без него: чужой файл выглядел бы файлом без строки и был бы стёрт, а пустая база означала бы «стереть всё».
- Требование: [Что сделать](../issues/27-trash-cleanup-skips.md#что-сделать)
- Риски и пробелы test-ов: чужой ключ и пустой проект проверены; сверку выставленного проекта (строка 44) тестом не вызвать, `withProject` ставит его всегда.

## 9. Сначала прочитать всё, потом стирать

Code: `apps/api/src/files/orphans.ts:66-90` · key lines: 70, 73, 76, 82
```ts
  let orphans: string[] | null
  try {
    const old: string[] = []
    for await (const { key, writtenAt } of storage.list(projectId)) {
      if (writtenAt < cutoff) old.push(key)
    }
    if (old.length === 0) return
    orphans = await withoutRow(db, projectId, old)
  } catch (error) {
    failed(`${projectId}/`, error)
    return
  }
  if (orphans === null) {
    console.warn(
      `хранилище проекта ${projectId}: в базе нет ни одного файла, старые объекты не убраны`,
    )
    return
  }
  for (const key of orphans) {
    try {
      await storage.delete(key)
    } catch (error) {
      failed(key, error)
    }
  }
```
- Что делает: собирает объекты старше срока корзины и сверяет их с базой. Стирает, только когда перечисление и сверка прошли целиком.
- Почему здесь: срок 30 дней и остановка при отказе — умолчания управляющей сессии, записаны в «Результате» тикета.
- Без него: после восстановления базы на прошлый момент более новые файлы стёрлись бы в ближайшую ночь, а не через месяц.
- Требование: [Результат](../issues/27-trash-cleanup-skips.md#результат)
- Риски и пробелы test-ов: каждую ночь читаются все файлы проекта; 50 000 файлов на локальном диске — 1,1 с, сетевое хранилище не измерялось.

## 10. Счёт возвращённых сделок

Code: `apps/api/src/deals/dependents.ts:139-145` · key lines: 144
```ts
  await actor.db
    .updateTable('deal')
    .set({ trashed_contact_id: null })
    .where('trashed_contact_id', '=', contactId)
    .execute()
  return back.filter((deal) => deal.merged_into_id === null && deal.deleted_at === null).length
}
```
- Что делает: считает только сделки, которые не слиты и не лежат в корзине.
- Почему здесь: пункт 3 тикета называет этот файл.
- Без него: ответ на восстановление контакта называл бы сделку, которой пользователь не видит.
- Требование: [Что сделать](../issues/27-trash-cleanup-skips.md#что-сделать)
- Риски и пробелы test-ов: на экранах это число пока не показывается.

## 11. Удаление вручную снимает со сделок и слитых

Code: `apps/api/src/deals/dependents.ts:290-298` · key lines: 291, 292
```ts
    // Хватает права на любой из двух исходов: до тикета crm-deals/20 здесь спрашивали «удалять».
    if (dealsChoices(actor, deals).length === 0) return { code: 'PERMISSION_DENIED' }
    for (const id of chain) {
      await detachContact(
        actor,
        id,
        deals.filter((d) => d.primary_contact_id === id).map((d) => d.id),
      )
    }
```
- Что делает: проверяет право на сделки контакта и всех слитых в него, потом снимает их со сделок с записью в истории.
- Почему здесь: правка по проверке PR, записана в «Результате» тикета. Правило то же, что в ночной очистке.
- Без него: если основной контакт сделки — слитый, база отказывала (`23503`), и человек получал `500`.
- Требование: [Результат](../issues/27-trash-cleanup-skips.md#результат)
- Риски и пробелы test-ов: такая сделка в тесте создана записью в базу: обычное слияние переносит сделки к оставшемуся.

## 12. Что сознательно не меняли

Срок 30 дней, права, изоляция проектов, порядок блокировок и функция `purge_from_trash` прежние; миграции нет. Удаление содержимого сразу после фиксации осталось, уборка только подбирает неудачи.
- Требование: [Что не менять](../issues/27-trash-cleanup-skips.md#что-не-менять)

## 13. Как проверено

- До правок: 13 новых тестов из 50 красные, среди них все про восстановление во время ожидания.
- `pnpm vitest run apps/api/src/trash apps/api/src/storage apps/api/src/deals/without-contact.test.ts apps/api/src/merge` — exit 0.
- `gate fast` — exit 0. Десять намеренных поломок правил, по одной: девять поймали тесты, десятая не меняет исход (шаг 5).
- После перехода на 30 дней: `pnpm vitest run apps/api/src/trash apps/api/src/storage` — exit 0; пять поломок правил уборки поймали тесты.
- После правок по проверке PR: восемь новых проверок сначала красные; тесты всех затронутых модулей — exit 0, 568 тестов; восемь поломок поймали тесты.
- Требование: [Done when](../issues/27-trash-cleanup-skips.md#done-when)

## Проверить себя

1. Почему для поиска строки файла хватает контекста одного проекта, хотя роль приложения чужих строк не видит?
   - Ответ: Строка может лежать только в проекте, с которого начинается ключ: так проверяет таблица `file`. Запрос сверяет, что выставлен именно он и что ключ его.
   - Строки: `apps/api/src/files/orphans.ts:38-51`
2. Сделку восстановили и снова удалили, пока очистка ждала её. Почему мало было поймать `CL001`?
   - Ответ: Функция базы проверяет только «в корзине», а не срок. Такая сделка в корзине, ошибки не будет, и она стёрлась бы раньше своих 30 дней.
   - Строки: `apps/api/src/trash/purgers.ts:124-138`
3. Одна организация не стирается из-за ошибки базы. Что станет с остальной корзиной и с задачей?
   - Ответ: Остальное стёрто и зафиксировано. Перечень ошибок бросается после фиксации, поэтому задача считается неудачной и повторяется.
   - Строки: `apps/api/src/trash/purgers.ts:59-76`, `apps/api/src/trash/purge.ts:67-84`

## 14. Что нашёл review и что осталось

> VERIFIED
>
> PR #488, узкая перепроверка головы 89cc8e30; после неё в 726552a0 добавлена одна правка, предложенная и проверенная проверяющим (очистка сделок блокирует всю цепочку контактов), с тестом. Управляющая сессия прочитала разницу.
>
> Act on: none
> CI: прогон 51527822714 на 1654a3a8 — зелёный.
>
> Could not verify: время очистки на полном объёме (измерено 30 тыс. записей — 18,8 с)
> Consider: none
> Noted: редкий случай взаимной блокировки остаётся — просроченная сделка привязана к слитому контакту, а его основной просрочен и стирается руками в ту же минуту: один отказ, данные целы, повтор проходит
> Dismissed: сверка часов сервера с временем файла — срок теперь 30 дней, свежая загрузка под него не попадает
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 229343
