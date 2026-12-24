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

Code: `apps/api/src/contacts/birthdays.ts:9-22` · key lines: 17
```ts
export async function birthdaysOf(
  db: Kysely<Database>,
  rows: readonly Pick<Selectable<ContactTable>, 'id' | 'birthday'>[],
): Promise<Map<string, string>> {
  const ids = rows.flatMap((row) => (row.birthday === null ? [] : [row.id]))
  if (ids.length === 0) return new Map()
  const days = await db
    .selectFrom('contact')
    .select(['id', sql<string>`to_char(birthday, 'YYYY-MM-DD')`.as('day')])
    .where('id', 'in', ids)
    .where('birthday', 'is not', null)
    .execute()
  return new Map(days.map((row) => [row.id, row.day]))
}
```
- Что делает: читает день из базы готовым текстом `ГГГГ-ММ-ДД`.
- Почему здесь: драйвер базы превращает дату в момент времени по поясу процесса; пункт 1 тикета называет поле датой.
- Без него: на сервере с другим поясом день рождения уезжал бы на сутки.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: тест меняет часовой пояс процесса: `apps/api/src/contacts/pipedrive-fields.test.ts`. На страницу списка — один дополнительный запрос.

## 4. Блок «З Pipedrive»: белый список

Code: `apps/api/src/contacts/pipedrive-info.ts:36-39` · key lines: 37, 38
```ts
const InfoSchema = z.object({
  labels: z.array(Text).catch([]),
  messengers: z.array(z.object({ label: Text.nullable().catch(null), value: Text })).catch([]),
})
```
- Что делает: берёт из служебной строки только названия меток, подписи и значения мессенджеров. Остальные ключи отбрасывает.
- Почему здесь: пункт 3 тикета: блок не обходит скрытые группы полей, служебные данные в ответ не попадают. В той же строке `pipedrive_unmapped` лежат значения полей скрытых групп, поэтому раздел отдельный.
- Без него: вместе с метками роль увидела бы id и всё, что загрузка положит рядом.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: проверено ролью со скрытой группой и испорченным разделом. Сама загрузка пока ничего в раздел не пишет.

## 5. Блок читает и слитые контакты

Code: `apps/api/src/contacts/pipedrive-info.ts:50-66` · key lines: 54, 62
```ts
  const { rows } = await sql<{ info: unknown }>`
    with recursive chain(id) as (
      select cast(${id} as uuid)
      union
      select c.id from contact c join chain on c.merged_into_id = chain.id
    )
    select u.data -> ${CONTACT_INFO_KEY}::text as info
    from chain
    join external_link l
      on l.entity_type = 'contact' and l.source = ${PIPEDRIVE_SOURCE} and l.entity_id = chain.id::text
    join pipedrive_unmapped u
      on u.project_id = l.project_id and u.entity_type = l.entity_type and u.entity_id = l.external_id
    where u.data ? ${CONTACT_INFO_KEY}::text
    order by (chain.id = cast(${id} as uuid)) desc, l.created_at, l.external_id
  `.execute(db)
  const labels = new Set<string>()
  const messengers = new Map<string, PipedriveMessenger>()
```
- Что делает: собирает разделы самого контакта и всех, кого в него слили.
- Почему здесь: пункт 6 тикета: метки и мессенджеры объединяются, откат возвращает всё.
- Без него: после слияния метки второго контакта пропали бы с экрана. Если их копировать, откату пришлось бы разбирать, чьи они.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: слияние, вложенное слияние и откат — в `apps/api/src/contacts/pipedrive-fields.test.ts`.

## 6. Окончательное удаление стирает и данные слитых

Code: `apps/api/src/change-log/record.ts:114-121` · key lines: 118, 120
```ts
export async function purgeFromTrash(
  author: ChangeAuthor,
  entity: { type: ChangeLogEntity; id: string },
): Promise<void> {
  const ids = await recordWithMerged(author.db, entity)
  await sql`select purge_from_trash(${entity.type}, ${entity.id}::uuid)`.execute(author.db)
  await purgeRecordUnmapped(author.db, entity.type, ids)
}
```
- Что делает: до стирания запоминает всю цепочку слитых записей, после — удаляет служебные строки каждой.
- Почему здесь: пункт 7 тикета: это личные данные. Цепочку читают заранее: после стирания её уже нет.
- Без него: метки и мессенджеры слитого контакта лежали бы в базе до ночной очистки корзины.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: правило действует и для сделок: там раньше тоже ждали очистки.

## 7. Адрес внешней ссылки

Code: `apps/api/src/files/external-url.ts:9-14` · key lines: 12
```ts
export function readExternalUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return undefined
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined
  return url.href.length > MAX_EXTERNAL_URL_LENGTH ? undefined : url.href
}
```
- Что делает: принимает только `https` без имени и пароля в адресе и возвращает его в едином виде.
- Почему здесь: пункт 1 тикета: адрес `https`. Запрет имени и пароля — уточнение к тикету.
- Без него: в карточку попал бы `javascript:` или адрес, где настоящий сайт спрятан после «@».
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: сервер по адресу не ходит: жива ли ссылка, CRM не знает.

## 8. Хранилище у ссылки не трогают

Code: `apps/api/src/trash/purgers.ts:183-185` · key lines: 184
```ts
      for (const { storage_key: key } of rows) {
        if (key !== null) afterCommit(trx, () => storage.delete(key))
      }
```
- Что делает: при очистке корзины стирает содержимое только у строк, где оно есть.
- Почему здесь: у ссылки ключа хранилища нет. Содержимое стирается после фиксации — правило crm-build/28.
- Без него: очистка обращалась бы к хранилищу с пустым ключом.
- Требование: [Что сделать](../issues/23-fields-from-pipedrive.md#что-сделать)
- Риски и пробелы test-ов: хранилище теста отказывает на любой вызов: `apps/api/src/files/link.test.ts`. Удаление вручную устроено так же.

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

Code: `apps/web/src/ui/external-link.tsx:9-23` · key lines: 11, 13, 19
```tsx
export function httpsUrl(text: string | null): URL | null {
  const value = text?.trim() ?? ''
  if (!/^https:\/\/\S+$/i.test(value) || !URL.canParse(value)) return null
  const url = new URL(value)
  return url.username === '' && url.password === '' ? url : null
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
- Восемь правил по очереди ломали — каждый раз падал тест.
- Полный набор тестов и e2e выполняет CI.

## Проверить себя

1. Контакт А слили в контакт Б и потом откатили. Как метки А вернулись к нему?
   - Ответ: их никуда не переносили. Карточка Б читала раздел А по цепочке слияния; откат её разорвал.
   - Строки: `apps/api/src/contacts/pipedrive-info.ts:50-66`
2. Почему раздел с метками отдельный, а не весь `pipedrive_unmapped`?
   - Ответ: рядом лежат значения полей из скрытых групп. Блок показал бы роли то, что ей закрыто.
   - Строки: `apps/api/src/contacts/pipedrive-info.ts:36-39`
3. Почему в базе две проверки у файла, а не одна проверка адреса?
   - Ответ: вторая держит «либо содержимое, либо ссылка»: без неё была бы возможна строка без того и другого.
   - Строки: `packages/db/migrations/0079_fields_from_pipedrive.ts:49-60`
