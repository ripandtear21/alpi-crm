# Code story — crm-integrations-api 16: Регистрации: персональные данные контакта из корзины закрыты

Kind: pr · Epic: crm-integrations-api · Ticket: 16 · PR: - · Language: ru

## 1. Что было не так

Контакт удалили в корзину, и его карточка отвечает 404. Но его регистрация осталась — без сделки или у живой сделки с другим основным контактом — и отдавала имя, телефон и email. Список за период отдавал их сразу по всем таким людям, и удалённый человек мог попасть в обзвон или выгрузку.
- Требование: [Регистрации: персональные данные контакта из корзины закрыты](../issues/16-registrations-trashed-contact.md#что-сделать)

## 2. Контакт в корзине не считается видимым

Code: `apps/api/src/registrations/registrations.ts:116-127` · key lines: 123
```ts
async function visibleContacts(reader: Reader, ids: string[]): Promise<Set<string>> {
  const { contactScope } = reader
  if (contactScope === null || ids.length === 0) return new Set()
  const rows = await reader.db
    .selectFrom('contact')
    .select('id')
    .where('id', 'in', [...new Set(ids)])
    .where('deleted_at', 'is', null)
    .where((eb) => contactScopePredicate(eb, contactScope, reader.viewer))
    .execute()
  return new Set(rows.map((row) => row.id))
}
```

- Что делает: не включает контакт из корзины в набор видимых. Регистрациям контактов вне этого набора `toView` ставит пустые значения в девять полей, сама строка остаётся в ответе. Условие добавлено в прежний запрос, новых запросов нет.
- Почему здесь: место называет тикет. Общий `contactScopePredicate` он менять запрещает: им пользуются корзина, слияние и история.
- Без него: при охвате «все» предикат отсекает только слитые контакты, и данные человека из корзины уходят в ответ.
- Требование: [Что сделать, п. 1–4](../issues/16-registrations-trashed-contact.md#что-сделать)
- Риски и пробелы test-ов: условие `registration.pageUrl` фильтра сделок повторяет это правило отдельным кодом (`apps/api/src/filters/compile.ts`) и корзину не учитывает: адрес страницы можно подобрать по частям. Это вне тикета и записано в его «Результате».

## 3. Описание API называет корзину

Code: `apps/api/src/registrations/openapi.ts:134-136` · key lines: 136
```ts
/** Когда персональные данные регистрации пусты (registrations.ts, visibleContacts). */
const PERSONAL_DATA_RULE =
  'Имя, телефон (и `phoneRaw`, `dialCode`), email, адрес страницы, referrer и `view.extra` — null, а `extra` — пустой объект, если контакт в корзине (при любом охвате, пока его не восстановят), вне охвата чтения контактов или у роли нет права «контакты: смотреть».'
```

- Что делает: одно правило входит в описания списка за период, регистрации по id и списка сделки. Описание списка контакта говорит о 404 отдельно.
- Почему здесь: файл называет тикет.
- Без него: разработчик интеграции видел бы null при охвате «все» и не знал бы причины.
- Требование: [Что сделать, п. 5](../issues/16-registrations-trashed-contact.md#что-сделать)
- Риски и пробелы test-ов: тест ищет в описаниях слова «контакт в корзине», полноту текста он не проверяет.

## 4. Что сознательно не меняли

- `phoneRaw`, `dialCode`, `pageUrl`, `referrer`, `extra` и `view.extra` закрыты вместе с именем, телефоном и email. Решение владельца касалось только последних трёх, остальные ждут его подтверждения.
- Слитый контакт ведёт себя как раньше: слияние переносит регистрации к оставшемуся. Если оставшийся в корзине, закрыты и они.
- `dealTitle` не скрывается: это данные сделки. Приём называет сделку по имени контакта, поэтому имя там может остаться.

## 5. Как проверено

- `pnpm vitest run apps/api/src/registrations/trashed-contact.test.ts` — exit 0, 6 тестов; до правки падали 5.
- `pnpm vitest run apps/api/src/registrations/registrations.test.ts` и `pnpm vitest run apps/api/src/registrations/period.test.ts` — exit 0, 12 и 27 тестов без изменения ожиданий.
- Мутант без условия `deleted_at` — exit 1, падают 4 теста.
- `gate fast` — exit 0.

## Проверить себя

1. Почему условие стоит в `visibleContacts`, а не в `contactScopePredicate`?
   - Ответ: предикат охвата общий, по нему ищут и саму корзину. С условием в нём контакт из корзины нельзя было бы ни увидеть там, ни восстановить.
   - Строки: `apps/api/src/registrations/registrations.ts:112-115`
2. Почему регистрация контакта из корзины остаётся в списке, а не пропадает из него?
   - Ответ: набор видимых контактов решает только, показать ли персональные поля; строки уже отобраны раньше, по сделке.
   - Строки: `apps/api/src/registrations/registrations.ts:182-188`

## 6. Что нашёл review и что осталось

> VERIFIED
>
> Тикет crm-integrations-api/16, проверена голова d195753a; голова PR 652f6597 — слияние свежего main, пять файлов тикета те же.
> - Девять персональных полей контакта из корзины пусты в списке за период, по id и в списке сделки, ключом и сессией; список самого контакта — 404.
> - После восстановления данные возвращаются, соседние регистрации не затронуты, запросов к базе не прибавилось.
> - Слитый контакт и контакт вне охвата ведут себя как раньше, `contacts/scope.ts` не менялся.
>
> Проверено: `trashed-contact` — 0 (6), `registrations` — 0 (12), `period` — 0 (27), gate fast — 0, story-check — 0; три мутанта красные.
>
> CI: прогон 50917967713 на 652f6597 — зелёный.
>
> Could not verify: число запросов проверено по коду, счётчиком не измерялось.
> Consider: none
> Noted: два места вне тикета, предложения отдельных тикетов: `apps/api/src/filters/compile.ts:785` — фильтром `registration.pageUrl` подбирается адрес страницы контакта из корзины; `apps/api/src/intake/process.ts:252` — имя, а у формы без имени телефон или email остаются в названии сделки.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 94062

Code: `apps/api/src/filters/compile.ts:785-785` · key lines: 785

```ts
function registrationContactScopeSql(viewer: FilterViewer): RawBuilder<SqlBool> {
```

Code: `apps/api/src/intake/process.ts:252-252` · key lines: 252

```ts
async function dealTitle(
```
