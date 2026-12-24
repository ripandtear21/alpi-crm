# Code story — crm-deals 19: Телефоны на экранах: сохранять любой номер и подсказывать

Kind: pr · Epic: crm-deals · Ticket: 19 · PR: - · Language: ru

## 1. Что было не так

Сервер после crm-deals/18 принимает любой номер, а экраны проверяли его сами и непривычный не сохраняли. Окна новой сделки и слияния искали клиента только по имени или названию. И два остатка: 201-я метка в быстром условии молча снимала всё условие, а повтор после обрыва связи создавал второго клиента-участника.
- Требование: [Что сделать](../issues/19-phones-screens.md#что-сделать)

## 2. Подсказка под номером: говорит, но не мешает

Code: `apps/web/src/components/phone-field/phone-field.tsx:100-117` · key lines: 104, 111, 113
```tsx
  const incomplete = useIncompleteText(value)
  const key = phoneKey(value) ?? ''
  const settled = useSettled(value, HINT_DELAY_MS)
  // Короткий номер двух клиентов не связывает — то же правило, что у сервера.
  const known = phoneLinks(key) && phoneKey(settled) === key
  const holders = useQuery({
    queryKey: projectQueryKey(projectId, 'phone-holders', key),
    queryFn: () => api.phoneHolders(projectId, settled),
    enabled: known,
    retry: false,
  })
  if (incomplete !== null) return <span role="status">{incomplete}</span>
  if (!known || !holders.data) return undefined
  const contacts = holders.data.contacts.filter((contact) => contact.id !== contactId)
  const { outOfScope } = holders.data
  if (contacts.length === 0 && !outOfScope) return undefined
  return <PhoneMatchText match={{ contacts, hasMore: false, outOfScope }} />
}
```
- Что делает: решает, что показать под полем: «номер неполный», у кого номер уже есть или ничего. Спрашивает сервер, когда набор остановился и цифр хватает.
- Почему здесь: подсказки требуют пункты 1 и 2 тикета. Порог в 9 цифр — правило сервера из crm-deals/18. Пауза 300 мс — решение исполнителя, оно в «Результате».
- Без него: менеджер узнал бы о другом клиенте с тем же номером только после сохранения.
- Требование: [Что сделать](../issues/19-phones-screens.md#что-сделать)
- Риски и пробелы test-ов: запрос не удался — подсказки нет, и об этом не сказано. Это решение исполнителя; отдельного test-а на отказ нет.

## 3. Когда номер похож на неполный

Code: `packages/shared/src/phone.ts:143-156` · key lines: 144, 148, 153
```ts
export function isPhoneIncomplete(input: string): boolean {
  const key = phoneDial(input)
  if (key === null) return false
  const digits = key.replace('+', '')
  if (key.startsWith('+')) {
    if (validNumber(digits) !== null) return false
    const length = validatePhoneNumberLength(key)
    const short = digits.length < PHONE_LINK_DIGITS
    return short || length === 'TOO_SHORT' || length === 'INVALID_LENGTH'
  }
  if (digits.length < PHONE_LINK_DIGITS) return true
  const mobile = UA_MOBILE_CODES.includes(digits.slice(0, 3)) && digits.length < 10
  return mobile || (digits.startsWith('380') && digits.length < 12)
}
```
- Что делает: сравнивает номер без добавочного с длиной номеров его страны; у номера без кода считает цифры.
- Почему здесь: подсказку называет пункт 1 тикета. Границы — решение исполнителя, они в «Результате».
- Без него: подсказка была бы либо у каждого номера без «+», либо ни у одного.
- Требование: [Что сделать](../issues/19-phones-screens.md#что-сделать)
- Риски и пробелы test-ов: номер без кода от 9 цифр считается полным, даже если в его стране номера длиннее.

## 4. Сделка по номеру клиента: только если клиент виден

Code: `apps/api/src/search/search.ts:175-183` · key lines: 175, 182, 183
```ts
  if (scopes.contacts !== null) {
    const contactScope = scopes.contacts
    const contacts = db
      .selectFrom('contact')
      .select('id')
      .where('id', 'in', contactCandidates(query))
      .where('deleted_at', 'is', null)
      .where((eb) => contactScopePredicate(eb, contactScope, viewer))
    found = sql`${found} union (select d.id from deal d where d.primary_contact_id in ${contacts})`
```
- Что делает: добавляет к найденным сделкам те, чей основной контакт подошёл по телефону или email. Контакт должен быть в охвате чтения роли.
- Почему здесь: пункт 8 тикета: сделка находится по телефону и email основного контакта, контакт вне доступа не показан и не посчитан.
- Без него: по номеру чужого клиента можно было бы узнать, что у него есть сделка.
- Требование: [Что сделать](../issues/19-phones-screens.md#что-сделать)
- Риски и пробелы test-ов: начало «067» есть почти у каждого номера: поиск сделок по нему занимает 0,56 с на 150 тыс. контактов.

## 5. Новый участник: повтор не создаёт второго клиента

Code: `apps/web/src/components/participants/new-participant.ts:37-45` · key lines: 39, 42, 43
```ts
    const fields = JSON.stringify(input)
    const { waiting } = this
    if (waiting?.input === fields) return waiting.contact
    this.waiting = null
    // Поля исправили — прежний контакт уже есть: сказать о нём, а не молча создать второго.
    if (waiting) throw new ParticipantAlreadyCreatedError(waiting.contact)
    const contact = await this.creation.create(input, (sent, key) => post(sent as I, key))
    this.waiting = { input: fields, contact }
    return contact
```
- Что делает: помнит контакт, который уже создан, но участником не стал. Повтор с теми же полями берёт его, с другими — сообщает о нём.
- Почему здесь: пункт 11 тикета называет место и способ — `create-attempt.ts`. Память о созданном контакте нужна потому, что запросов два: ключ защищает только первый.
- Без него: обрыв на втором запросе и повтор дали бы второго клиента.
- Требование: [Что сделать](../issues/19-phones-screens.md#что-сделать)
- Риски и пробелы test-ов: форму закрыли и открыли снова — это новая попытка, контакт прошлой останется. Это записано в «Остатке».

## 6. Быстрое условие: лишнее значение его не снимает

Code: `apps/web/src/components/filter-menu/quick-conditions.tsx:109-117` · key lines: 111, 117
```tsx
  function exceededLimit(draft: Draft): number | undefined {
    const parsed = parse(draft)
    return parsed.ok ? undefined : parsed.error.listLimit
  }

  // Недописанная дата и лишнее значение списка (тикет crm-deals/19) условие не снимают: список не
  // должен вдруг показать все записи.
  const isBad = (draft: Draft) =>
    exceededLimit(draft) !== undefined || (hasBadDate(draft.value) && !complete(draft))
```
- Что делает: узнаёт, что условие отклонено из-за предела значений, и причисляет строку к «плохим»: у них действует последнее годное условие.
- Почему здесь: место названо в пункте 10 тикета. Для недописанной даты такое правило уже было.
- Без него: на 201-й метке список показал бы все сделки.
- Требование: [Что сделать](../issues/19-phones-screens.md#что-сделать)
- Риски и пробелы test-ов: другие причины отказа, кроме предела и даты, условие по-прежнему снимают.

## 7. Что сознательно не меняли

Базу, права и email с его отказом: так сказано в тикете. Поиск в шапке прежний: сделки по номеру клиента включает только параметр `deals_by_contact`. Своё поле «телефон» совпадений среди контактов не ищет.

## 8. Как проверено

- `pnpm vitest run apps/web/src packages/shared/src/phone.test.ts apps/api/src/search --maxWorkers 1 --testTimeout 60000` — exit 0, 2779 test-ов.
- `pnpm vitest run apps/api/src/contacts apps/api/src/search apps/api/src/merge/merge.test.ts packages/shared/src/phone.test.ts --maxWorkers 1 --testTimeout 60000` — exit 0, 385 test-ов.
- После доработки поиска — тесты затронутых экранов по файлам, exit 0.
- gate fast — exit 0.
- Высота варианта в пяти окнах поиска клиента измерена в браузере: 52 px (две строчки) на 390 px, 36 px на 1440 px, на сенсорном 1440 px — 44 px; с длинными именами, названиями и номерами с добавочным.
- Восемь правил сломаны по одному, каждый раз test краснел.
- Снимки 390 и 1440 px, обе темы: `.scratch/crm-deals/evidence/19-*`.

## Проверить себя

1. Роль видит все сделки, но только свои контакты. Она ищет вторую сделку по номеру чужого клиента. Что она увидит?
   - Ответ: ничего. Контакт сначала проверяется на охват чтения, и его сделка в найденное не попадает. По названию она найдётся, но без номера клиента.
   - Строки: `apps/api/src/search/search.ts:175-183`
2. Контакт создан, а ответ о добавлении участником потерялся. Почему одного `Idempotency-Key` мало?
   - Ответ: ключ защищает создание контакта, а оно уже завершилось успехом. Повтор — новое создание с новым ключом, поэтому форма помнит созданный контакт.
   - Строки: `apps/web/src/components/participants/new-participant.ts:37-45`
3. Почему у номера «12-34» есть подсказка «неполный», но нет «такой номер уже есть»?
   - Ответ: короткий номер двух клиентов не связывает, и сервер о нём не спрашивают.
   - Строки: `apps/web/src/components/phone-field/phone-field.tsx:100-117`

## 9. Что нашёл review и что осталось

> VERIFIED
>
> PR #480, проверена голова 0583d81b. Телефон на экранах показан и сохраняется как введён; номер, который уже есть у другого клиента, даёт подсказку, а не отказ; в окнах клиент находится по имени, телефону и email. Находки двух кругов исправлены: в окнах слияния видны пять строк целиком, на телефоне две сделки одного клиента различимы, поиск ждёт паузы в наборе.
>
> Act on: none
> CI: прогон 51505428993 на 0583d81b — зелёный.
>
> Could not verify: живая программа чтения с экрана; корзина и слитый контакт в новом поиске — только чтением кода
> Consider: `apps/web/src/ui/ui.css:521` — на широком экране при длинном названии и длинном тексте вместо номера начало названия пропадает
> Noted: на карточке организации список поиска открывается ниже края экрана телефона — так было до ветки; частое имя на 150 тыс. контактов ищется секунды — crm-build/26
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 670921

Code: `apps/web/src/ui/ui.css:521-521` · key lines: 521

```css
  display: flex;
```
