# Code story — crm-pipedrive-look 16: Колонки полей контакта и организации в списке сделок

Kind: pr · Epic: crm-pipedrive-look · Ticket: 16 · PR: - · Language: ru

## 1. Что было не так

В списке сделок не было колонок полей основного контакта и организации. В Pipedrive они есть: «Телефон (Person)», «Адрес электронной почты (Person)» со значком человека (сверка 5.5). Выдача `GET /v1/deals` отдавала только имя контакта и название организации. Панель «Налаштування стовпців» у сделок показывала одну вкладку «Угода».
- Требование: [Что сделать](../issues/16-deal-list-contact-org-columns.md#что-сделать)

## 2. Ключи колонок: стандартные поля и свои поля записей сделки

Code: `packages/shared/src/filters/index.ts:1044-1050` · key lines: 1045, 1046, 1049
```ts
  for (const column of raw) {
    const ref = parseCustomRef(column) ?? relatedColumnRef(entity, column)
    const found = ref && !ref.part ? findCustomField(custom, ref.key, ref.via) : undefined
    if (ref && !found) return { ok: false, unknownCustomField: column }
    if (!ref && !known.includes(column)) return { ok: false }
    const key = found ? customFieldKey(found.id, undefined, ref?.via) : column
    if (!columns.includes(key)) columns.push(key)
```
- Что делает: `LIST_COLUMNS.deals` получает `contact.phone`, `contact.email`, `organization.address`, `organization.website` (`DEAL_RELATED_COLUMNS`). `relatedColumnRef` узнаёт `contact.custom.<id|код>` и `organization.custom.<id|код>`, но только у сделок. Поле ищется в каталоге с той же отметкой `via`, ключ в ответе — с id. Поле не из каталога (скрыто от роли, в архиве, нет права смотреть записи) — `unknownCustomField`, то есть 422.
- Почему здесь: тикет называет `LIST_COLUMNS` в `packages/shared/src/filters/index.ts`. Этот же разбор используют выдача и выгрузка. Каталог сделок уже содержит поля контакта и организации с `via` (тикет crm-filters/16), поэтому новых запросов к базе нет.
- Без него: `columns=contact.custom.<id>` получал бы 400 как незнакомая колонка, а код поля не превращался бы в id.
- Требование: [Что сделать](../issues/16-deal-list-contact-org-columns.md#что-сделать), п. 1
- Риски и пробелы test-ов: `deal-related-columns.test.ts` проверяет ключи, поле чужой записи, поле не из каталога и отсутствие сортировки. Сортировки по этим колонкам нет (п. 4 тикета): они в `DEAL_UNSORTED`.

## 3. Колонки панели и фильтра на сервере принимают те же ключи

Code: `packages/shared/src/saved-filters/columns.ts:91-101` · key lines: 92, 96, 100
```ts
    // У сделок — ещё свои поля основного контакта и организации (тикет crm-pipedrive-look/16).
    const ref = type === 'tasks' ? null : (parseCustomRef(column) ?? relatedColumnRef(type, column))
    let key = column
    if (ref) {
      if (ref.part) return { ok: false, path, message: 'неизвестный столбец' }
      const found = findCustomField(custom, ref.key, ref.via)
      if (!found) {
        return { ok: false, path, message: 'неизвестное поле', unknownCustomField: column }
      }
      key = customFieldKey(found.id, undefined, ref.via)
    } else if (!known.includes(column)) {
```
- Что делает: `parseFilterColumns` разбирает колонки, которые `PUT /v1/view-settings/columns/deals` сохраняет за пользователем, и столбцы сохранённого фильтра. Теперь он принимает свои поля контакта и организации сделки. `availableFilterColumns` при чтении убирает такую колонку, если поле стало невидимым.
- Почему здесь: вердикт раннего просмотра. Без этого «Зберегти» в панели получал 400 на `contact.custom.<id>`. `apps/api/src/view-settings/routes.ts` менять не пришлось: его каталог (`loadConditionCatalog`) уже с полями контакта и организации.
- Без него: колонку своего поля контакта или организации нельзя было бы сохранить. Тест списка проходил только на подставном API.
- Требование: [Результат](../issues/16-deal-list-contact-org-columns.md#результат)
- Риски и пробелы test-ов: `view-settings.test.ts` сохраняет и читает обратно `contact.custom.<код>` и `organization.custom.<id>`. После скрытия группы от роли колонка при чтении пропадает, а сохранить её нельзя (400).

## 4. Выдача: значения тем же запросом, что имена, и только с правом смотреть записи

Code: `apps/api/src/deals/board.ts:799-822` · key lines: 799, 802, 805, 815, 822
```ts
  const want = relatedRequest(columns, filters.custom ?? [])
  const contactDetails =
    (want.contactPhone || want.contactEmail || want.contactCustom !== null) &&
    can(ctx.permissions, 'contacts', 'view')
  const organizationDetails =
    (want.organizationAddress || want.organizationWebsite || want.organizationCustom !== null) &&
    can(ctx.permissions, 'organizations', 'view')
  // Имя контакта — только если пользователь видит сам контакт (охват контактов бывает уже).
  const contactIds = [...new Set(page.map((row) => row.primary_contact_id))]
  const contacts = new Map(
    contactIds.length === 0
      ? []
      : (
          await ctx.db
            .selectFrom('contact')
            .select(['contact.id', 'contact.first_name', 'contact.last_name'])
            .$if(contactDetails, (qb) =>
              qb.select([
                'contact.custom',
                firstOf('contact_phone', 'phone').as('phone'),
                firstOf('contact_email', 'email').as('email'),
              ]),
            )
            .where('contact.id', 'in', contactIds)
```
- Что делает: `relatedRequest` раскладывает `columns` на нужные свойства. Запрос контактов страницы (он уже читал имена, с охватом контактов роли) берёт ещё `custom` и основные телефон и email подзапросами `firstOf`. Подзапросы стоят в том же SELECT: число запросов к базе не зависит от размера страницы. Стандартные поля читаются только с правом «контакти: дивитись». С организациями то же: адрес, сайт, `custom` и право «організації: дивитись».
- Почему здесь: тикет требует «одним запросом без N+1» и «контакт вне охвата не отдаётся (как `contactName`)». Охват уже стоит в этом запросе. Основной телефон — первым, затем по алфавиту, как в списке контактов (`contacts/list.ts`) и задачах (`tasks/list.ts`).
- Без него: колонка по запросу на каждую строку дала бы N+1. Без проверки права роль без доступа к контактам видела бы их телефоны.
- Требование: [Что сделать](../issues/16-deal-list-contact-org-columns.md#что-сделать), п. 2
- Риски и пробелы test-ов: `related-columns.test.ts` считает запросы плагином Kysely: 50 строк против 5, три колонки, число запросов одинаковое. Мутанты «без проверки права контактов» и «без проверки права организаций» роняют тест роли только со сделками.

## 5. Свойства строки — только запрошенные

Code: `apps/api/src/deals/board.ts:855-870` · key lines: 856, 860, 862, 867
```ts
  const relatedOf = (contactId: string, organizationId: string | null) => {
    const contact = contactDetails ? contacts.get(contactId) : undefined
    const organization =
      organizationDetails && organizationId !== null ? organizations.get(organizationId) : undefined
    return {
      ...(want.contactPhone ? { contactPhone: contact?.phone ?? null } : {}),
      ...(want.contactEmail ? { contactEmail: contact?.email ?? null } : {}),
      ...(want.contactCustom
        ? { contactCustom: pickCustom(contact?.custom, want.contactCustom) }
        : {}),
      ...(want.organizationAddress ? { organizationAddress: organization?.address ?? null } : {}),
      ...(want.organizationWebsite ? { organizationWebsite: organization?.website ?? null } : {}),
      ...(want.organizationCustom
        ? { organizationCustom: pickCustom(organization?.custom, want.organizationCustom) }
        : {}),
    }
```
- Что делает: строка получает `contactPhone`, `contactEmail`, `contactCustom`, `organizationAddress`, `organizationWebsite`, `organizationCustom` только для колонок из `columns`. Контакт вне охвата, нет права или нет организации — `null` и `{}`. В `contactCustom` попадают только запрошенные коды (`pickCustom`), даже если у контакта есть и другие значения.
- Почему здесь: тикет: «значения этих колонок только когда они запрошены».
- Без него: каждая страница канбана и списка тащила бы телефоны и поля контактов, которых никто не показывает.
- Требование: [Что сделать](../issues/16-deal-list-contact-org-columns.md#что-сделать), п. 2
- Риски и пробелы test-ов: без `columns=` свойств нет — проверено тестом. Значения своего поля, скрытого от роли, не уходят, а колонка по нему — 422.

## 6. Выгрузка CSV на такие колонки отвечает 400

Code: `apps/api/src/export/csv.ts:62-64` · key lines: 62, 63
```ts
  if (chosen.ok && chosen.columns.some((column) => parseDealRelatedColumn(column) !== null)) {
    return { ok: false }
  }
```
- Что делает: `readColumns` выгрузки сделок отказывает (400 `INVALID_DEAL`, путь `columns`), если среди колонок есть поле контакта или организации.
- Почему здесь: вердикт раннего просмотра: выгрузка не в тикете, нужно выбрать «400 или пропуск» и закрепить тестом. Выбран отказ: клиент ключа API узнаёт, что колонки нет, вместо пустого столбца с ключом в заголовке.
- Без него: общий `parseColumns` пропустил бы `contact.phone`, и в файле был бы пустой столбец с заголовком `contact.phone`.
- Требование: [Результат](../issues/16-deal-list-contact-org-columns.md#результат)
- Риски и пробелы test-ов: сама выгрузка этих колонок не сделана — это отдельная работа.

## 7. Список: колонки в запросе страницы и не в выгрузке

Code: `apps/web/src/routes/deals/list/list-view.tsx:420-439` · key lines: 422, 423, 429, 439
```tsx
  const shownColumns = visible.filter((key) => allColumns[key])
  // Колонки контакта и организации на экране — в запрос выдачи: без них сервер их не отдаёт.
  const requestedColumns = shownColumns.filter((key) => allColumns[key]?.record)
  const page = useInfiniteQuery({
    queryKey: [...listKey, 'page', scopeKey, sort, requestedColumns.join(',')],
    queryFn: ({ pageParam }) =>
      api.page(projectId, entity, {
        ...scope,
        sort,
        ...(requestedColumns.length > 0 ? { columns: requestedColumns } : {}),
        ...(pageParam === null ? {} : { cursor: pageParam }),
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    retry: false,
    // Выбранная колонка своего поля контакта или организации ждёт, пока грузятся поля
    // связанных записей: иначе выдача ушла бы без неё и тут же повторилась. Только пока запрос
    // идёт: упал — выдача без колонок, которые не удалось разобрать (их нет в allColumns), а не
    // вечная загрузка. От полей самой сделки выдача не зависит, как до тикета 16.
    enabled: ready && !(relatedPending && visible.some(isRelatedCustomColumn)),
```
- Что делает: колонки с `record` (контакт или организация) из видимых уходят в `columns` запроса страницы и в ключ кэша. Если выбрана колонка своего поля контакта или организации, страница ждёт, пока идёт запрос полей контакта и организации, иначе выдача ушла бы без неё и сразу повторилась. Запрос упал — выдача уходит без колонок, которые не удалось разобрать. От полей самой сделки выдача не зависит: их отказ не задерживает таблицу (доработка после проверки, раунд 1). «Вивантажити CSV» передаёт видимые колонки без этих. Вкладка панели — `record` колонки. В шапке перед подписью «Телефон (Контакт)» — значок человека или здания (`components/column-panel/record-icon.tsx`). Телефон и email — ссылки `tel:` и `mailto:`.
- Почему здесь: тикет называет `list-view.tsx`. Колонки собирает общий список, а не страница сделок.
- Без него: сервер не отдал бы значения, и ячейки были бы пустыми. Выгрузка получила бы 400.
- Требование: [Что сделать](../issues/16-deal-list-contact-org-columns.md#что-сделать), п. 3
- Риски и пробелы test-ов: `lists.test.tsx` проверяет вкладки, `tel:`, `mailto:`, своё поле организации в ячейке, запрос `columns`, вызов выгрузки без колонок контакта, axe таблицы и панели, а также таблицу при 500 на поля сделки и при обрыве сети на поля контакта. Если колонки пользователя приходят с сервера позже первой выдачи и среди них есть колонки контакта, выдача повторяется уже с ними. Скриншоты светлой и тёмной темы не сняты.

## 8. Что сознательно не меняли

- Сортировки по колонкам контакта и организации нет (п. 4 тикета).
- Выгрузка CSV этих колонок не делает (шаг 6).
- `apps/web/src/routes/deals/list/deals-list-page.tsx` не тронут: колонки контакта и организации добавляет общий `ListView` для `entity === 'deals'`.

## 9. Как проверено

- `pnpm vitest run apps/api/src/deals/related-columns.test.ts apps/api/src/view-settings/view-settings.test.ts` — exit 0.
- `pnpm vitest run` файлов `packages/shared/src/filters` и `packages/shared/src/saved-filters` — exit 0.
- `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx` — exit 0; `apps/web/src/i18n/i18n.test.ts` — exit 0.
- Тесты API модулей сделок, выгрузки, колонок контактов и сохранённых фильтров — exit 0 (`list-actions.test.ts` — отдельным прогоном: в общем прогоне массовое действие на 2 000 сделок не уложилось в 120 с).
- Восемь мутантов (право контактов, право организаций, только запрошенные коды, свойство без запроса, отказ выгрузки, ключи колонок панели, колонки в запросе списка, колонки в выгрузке) — каждый роняет тесты. Раунд 1: два мутанта ожидания выдачи (ждать полей сделки; ждать успеха, а не конца запроса полей контакта) роняют тесты отказа полей.
- `gate fast` (lint, typecheck) — exit 0.

## Проверить себя

1. Почему у роли без права «контакти: дивитись» колонка `contact.phone` приходит пустой, а `contact.custom.<id>` — с ответом 422?
   - Ответ: стандартное поле — колонка списка, его значение просто не читается без права. Свои поля записей без права смотреть их в каталог сделок не попадают, а колонка по полю не из каталога — 422, как у скрытой группы.
   - Строки: `apps/api/src/deals/board.ts:800-805`
2. Почему телефоны 50 строк не дают 50 запросов?
   - Ответ: основной телефон и email читаются подзапросами в том же SELECT контактов страницы, который уже читал имена.
   - Строки: `apps/api/src/deals/board.ts:813-820`
3. Что случится, если клиент ключа API попросит выгрузку с `contact.phone`?
   - Ответ: 400 `INVALID_DEAL` с путём `columns`: выгрузка этих колонок не делает и не пишет пустой столбец.
   - Строки: `apps/api/src/export/csv.ts:62-64`

## 10. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] после отказа запроса полей контакта колонка своего поля контакта возвращается только после перезагрузки (retry: false, как у остальных запросов списка); первый запрос страницы до прихода колонок пользователя — лишний, без повторов
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 52154
>
> Could not verify: полный pnpm test и e2e локально не запускались (CI зелёный); ячейка своего поля организации на живом стенде не проверена — в тестовых данных нет таких полей, покрыто тестом lists.test.tsx.
