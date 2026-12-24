# Code story — crm-deals 23: Должность, день рождения, место задачи и блок «Из Pipedrive»

Kind: pr · Epic: crm-deals · Ticket: 23 · PR: - · Language: ru

## 1. Что было не так

Часть данных Pipedrive в CRM некуда было положить: должность, день рождения, метки и мессенджеры контакта, место встречи, ссылки на внешние файлы. Теперь у них есть место в базе, API и на экране. Переносит их следующий тикет, crm-pipedrive-sync/36.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)

## 2. База: файл — либо содержимое, либо ссылка

Code: `packages/db/migrations/0079_fields_from_pipedrive.ts:49-60` · key lines: 50, 54, 57
```ts
      alter table file
        alter column content_type drop not null,
        alter column size drop not null,
        alter column storage_key drop not null,
        add column external_url text,
        add constraint file_external_url_valid check (
          starts_with(external_url, 'https://') and char_length(external_url) <= ${MAX_URL}
        ),
        add constraint file_content_or_link check (
          num_nonnulls(storage_key, content_type, size)
            = case when external_url is null then 3 else 0 end
        )
```
- Что делает: разрешает строку файла без типа, размера и ключа хранилища, но только если у неё есть адрес `https`.
- Почему здесь: пункт 1 тикета: строка-ссылка без содержимого. Проверка в базе — решение исполнителя.
- Без него: могла бы появиться строка без содержимого и без адреса, которую нельзя ни открыть, ни скачать.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: откат отказывает, пока заполнено хоть одно новое поле; оба случая — в `packages/db/src/fields-from-pipedrive.test.ts`.

## 3. День рождения не сдвигается поясом

Code: `apps/api/src/contacts/birthdays.ts:8-8` · key lines: 8
```ts
export const BIRTHDAY_DAY = sql<string | null>`to_char(contact.birthday, 'YYYY-MM-DD')`
```
- Что делает: читает день из базы готовым текстом `ГГГГ-ММ-ДД`.
- Почему здесь: драйвер базы превращает дату в момент времени по поясу процесса; пункт 1 тикета называет поле датой.
- Без него: на сервере с другим поясом день рождения уезжал бы на сутки.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: тест меняет часовой пояс процесса: `apps/api/src/contacts/pipedrive-fields.test.ts`. В списке это столбец того же запроса.

## 4. Блок «З Pipedrive»: белый список

Code: `apps/api/src/contacts/pipedrive-info.ts:37-51` · key lines: 49, 50
```ts
const each = <T>(item: z.ZodType<T>) =>
  z
    .array(z.unknown())
    .catch([])
    .transform((list) =>
      list.flatMap((value) => {
        const read = item.safeParse(value)
        return read.success ? [read.data] : []
      }),
    )

const InfoSchema = z.object({
  labels: each(Text),
  messengers: each(z.object({ label: Text.nullable().catch(null), value: Text })),
})
```
- Что делает: берёт из служебной строки только названия меток, подписи и значения мессенджеров. Остальные ключи отбрасывает, негодный элемент пропускает.
- Почему здесь: пункт 3 тикета: блок не обходит скрытые группы полей, служебные данные в ответ не попадают. В той же строке `pipedrive_unmapped` лежат значения полей скрытых групп, поэтому раздел отдельный.
- Без него: вместе с метками роль увидела бы id и всё, что загрузка положит рядом.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: проверено ролью со скрытой группой и испорченным разделом. Сама загрузка пока ничего в раздел не пишет.

## 5. Блок читает и слитые контакты

Code: `apps/api/src/contacts/pipedrive-info.ts:65-75` · key lines: 65, 72
```ts
  const ids = (await contactChains(db, [id])).get(id) ?? [id]
  const { rows } = await sql<{ info: unknown }>`
    select u.data -> ${CONTACT_INFO_KEY}::text as info
    from external_link l
    join pipedrive_unmapped u
      on u.project_id = l.project_id and u.entity_type = l.entity_type and u.entity_id = l.external_id
    where l.entity_type = 'contact' and l.source = ${PIPEDRIVE_SOURCE}
      and l.entity_id = any(cast(${ids} as text[]))
      and u.data ? ${CONTACT_INFO_KEY}::text
    order by (l.entity_id = ${id}) desc, l.created_at, l.external_id
  `.execute(db)
```
- Что делает: собирает разделы самого контакта и всех, кого в него слили. id передаёт готовым текстом, чтобы сработал индекс.
- Почему здесь: пункт 6 тикета: метки и мессенджеры объединяются, откат возвращает всё.
- Без него: после слияния метки второго контакта пропали бы с экрана. Если их копировать, откату пришлось бы разбирать, чьи они.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: слияние, вложенное слияние и откат — в `apps/api/src/contacts/pipedrive-fields.test.ts`. Без индекса карточка на 150 тыс. контактов открывалась бы больше полсекунды; план закреплён в `apps/api/src/contacts/pipedrive-info-plan.test.ts`.

## 6. Окончательное удаление стирает и данные слитых

Code: `apps/api/src/change-log/record.ts:115-122` · key lines: 118, 121
```ts
export async function purgeFromTrash(
  author: ChangeAuthor,
  entity: { type: ChangeLogEntity; id: string },
  chain: readonly string[] = [entity.id],
): Promise<void> {
  await sql`select purge_from_trash(${entity.type}, ${entity.id}::uuid)`.execute(author.db)
  await purgeRecordUnmapped(author.db, entity.type, chain)
}
```
- Что делает: получает всю цепочку слитых записей и после стирания удаляет служебные строки каждой.
- Почему здесь: пункт 7 тикета: это личные данные. Цепочку читает вызывающий, до стирания: после него её уже нет.
- Без него: метки и мессенджеры слитого контакта лежали бы в базе до ночной очистки корзины.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: правило действует и для сделок: там раньше тоже ждали очистки.

## 7. Адрес внешней ссылки

Code: `packages/shared/src/https-url.ts:22-26` · key lines: 25
```ts
export function parseHttpsUrl(text: string): HttpsUrl | null {
  if (!URL.canParse(text)) return null
  const url = new URL(text)
  return url.protocol === 'https:' && url.username === '' && url.password === '' ? url : null
}
```
- Что делает: принимает только `https` без имени и пароля в адресе и возвращает его в едином виде.
- Почему здесь: пункт 1 тикета: адрес `https`. Запрет имени и пароля — уточнение к тикету. Сервер и экран проверяют одной функцией.
- Без него: в карточку попал бы `javascript:` или адрес, где настоящий сайт спрятан после «@».
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: сервер по адресу не ходит: жива ли ссылка, CRM не знает.

## 8. Хранилище у ссылки не трогают

Code: `apps/api/src/files/content.ts:10-16` · key lines: 15
```ts
export function deleteContentAfterCommit(
  db: Kysely<Database>,
  storage: FileStorage,
  { storage_key: key }: { storage_key: string | null },
): void {
  if (key !== null) afterCommit(db, () => storage.delete(key))
}
```
- Что делает: стирает содержимое только у строк, где оно есть. Эту функцию вызывают удаление, корзина и ночная очистка.
- Почему здесь: у ссылки ключа хранилища нет. Содержимое стирается после фиксации — правило crm-build/28.
- Без него: очистка обращалась бы к хранилищу с пустым ключом.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: хранилище теста отказывает на любой вызов: `apps/api/src/files/link.test.ts`. Уборка объектов без строки ссылки за файлы с содержимым не считает: `apps/api/src/trash/cleanup.test.ts`.

## 9. Фильтр по дню рождения

Code: `apps/api/src/filters/compile.ts:1016-1025` · key lines: 1019, 1021
```ts
  if (spec?.type === 'day') {
    if (isRelativeDate(condition.value)) {
      const clock = { timezone: viewer.timezone, now: viewer.now ?? new Date() }
      return relativeDaySql(condition.op, condition.value, clock)(column)
    }
    if (condition.op === 'between') {
      const [from, to] = list.map(CAST.text)
      return sql<SqlBool>`(${column} between ${from} and ${to})`
    }
  }
```
- Что делает: считает относительную дату и «между» по дню, без времени.
- Почему здесь: пункт 5 тикета: фильтр по дню рождения. Прежний тип «дата» сравнивает моменты с поясом, поэтому у дня свой тип.
- Без него: «между» и «сьогодні» у дня рождения не работали бы.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: чужой контакт фильтром не перебрать: сделки и задачи проверяют охват контакта, это закреплено тестом.

## 10. Внешняя ссылка на экране

Code: `apps/web/src/ui/external-link.tsx:7-19` · key lines: 9, 15
```tsx
export function httpsUrl(text: string | null): HttpsUrl | null {
  const value = text?.trim() ?? ''
  return /^https:\/\/\S+$/i.test(value) ? parseHttpsUrl(value) : null
}

/** Новая вкладка; сайту не передаётся ни адрес страницы CRM, ни доступ к её окну. */
export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}
```
- Что делает: ссылкой показывает только целый адрес `https`, остальное — текстом. Открывает в новой вкладке.
- Почему здесь: пункт 4 тикета: новая вкладка без передачи адреса CRM. Место задачи — любой текст, поэтому проверка нужна и на экране.
- Без него: чужой сайт узнал бы адрес карточки в CRM.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: текст с адресом внутри ссылкой не становится: место «https://… кімната 2» остаётся текстом.

## 11. Что сознательно не меняли

Загрузка новые поля пока не заполняет: в ней добавлен только тип раздела. Прежние поля событий те же, метки контакта в метки сделок не превращаются. Формы добавления ссылки на экране нет: тикет её не просит.
- Требование: [Что не менять](../issues/23-fields-from-pipedrive.md#что-не-менять)

## 12. Как проверено

- `pnpm vitest run packages/db packages/shared` — код 0.
- `pnpm vitest run apps/api/src/contacts apps/api/src/files apps/api/src/tasks apps/api/src/merge apps/api/src/trash apps/api/src/history` — код 0.
- `gate fast` — код 0.
- Двенадцать правил по очереди ломали — каждый раз падал тест.
- Полный набор тестов и e2e выполняет CI.

## Проверить себя

1. Контакт А слили в контакт Б и потом откатили. Как метки А вернулись к нему?
   - Ответ: их никуда не переносили. Карточка Б читала раздел А по цепочке слияния; откат её разорвал.
   - Строки: `apps/api/src/contacts/pipedrive-info.ts:65-75`
2. Почему раздел с метками отдельный, а не весь `pipedrive_unmapped`?
   - Ответ: рядом лежат значения полей из скрытых групп. Блок показал бы роли то, что ей закрыто.
   - Строки: `apps/api/src/contacts/pipedrive-info.ts:37-51`
3. Почему в базе две проверки у файла, а не одна проверка адреса?
   - Ответ: вторая держит «либо содержимое, либо ссылка»: без неё была бы возможна строка без того и другого.
   - Строки: `packages/db/migrations/0079_fields_from_pipedrive.ts:49-60`

## 13. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка головы 838d0cc4 после доработки: все находки прошлого круга исправлены. Карточка контакта на 150 тыс. контактов отвечает за 7–8 мс вместо 560–778 мс.
>
> Act on: none
> CI: прогон 51532183660 на 838d0cc4 — зелёный.
>
> Could not verify: гонка ручного удаления с ночной очисткой отдельной пробой — только чтение кода и готовые тесты
> Consider: none
> Noted: none
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 100280
