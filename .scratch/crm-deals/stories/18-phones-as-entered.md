# Code story — crm-deals 18: Телефоны: хранить номер как введён, один номер — у нескольких клиентов

Kind: pr · Epic: crm-deals · Ticket: 18 · PR: - · Language: ru

## 1. Что было не так

CRM считала номер без кода страны украинским, непонятный номер не сохраняла, а второму клиенту с тем же номером отказывала. Испанский «612 345 678» становился чужим украинским номером, короткий терялся, муж и жена с одним телефоном не помещались в базу. Владелец решил иначе: номер хранится как введён, а CRM только подсказывает.
- Требование: [Что сделать](../issues/18-phones-as-entered.md#что-сделать)

## 2. Ключ: у разных записей одного номера он один

Code: `packages/shared/src/phone.ts:83-99` · key lines: 91, 93, 95, 97, 98
```ts
export function phoneKey(input: string): string | null {
  const text = plain(input)
  const digits = text.replace(/\D/g, '')
  if (digits === '') return null
  const international = (value: string) => {
    const valid = validNumber(value)
    return startsWithEight(value) && valid !== `+${value}` ? value : (valid ?? `+${value}`)
  }
  if (hasPlus(text)) return international(digits)
  if (dialsAbroad(digits)) return international(digits.slice(2))
  if (/^380\d{9}$/.test(digits)) return `+${digits}`
  if (/^\d{11,15}$/.test(digits) && !startsWithEight(digits) && !hasExtension(text)) {
    if (validNumber(digits) === `+${digits}`) return `+${digits}`
  }
  if (/^0\d{9}$/.test(digits) && UA_MOBILE_CODES.includes(digits.slice(0, 3))) return `+38${digits}`
  return digits
}
```
- Что делает: возвращает ключ сравнения или `null`, если цифр нет. Правила идут по порядку, последнее оставляет сами цифры.
- Почему здесь: пункт 2 тикета называет место и правила. Замена на номер без лишнего нуля («+380 (067)…») и случаи, когда третье правило не действует, — решения исполнителя, они в «Результате».
- Без него: сравнивать пришлось бы текст, и «0671234567» не совпал бы с «+380671234567».
- Требование: [Что сделать](../issues/18-phones-as-entered.md#что-сделать)
- Риски и пробелы test-ов: французский мобильный без «+33» может совпасть с украинским. Это известный остаток из тикета, тест его фиксирует, а не исправляет.

## 3. Поиск по номеру: точные совпадения отдельно от похожих

Code: `apps/api/src/contacts/contacts.ts:1056-1080` · key lines: 1056, 1071, 1072, 1078
```ts
  const matched = key === undefined ? others : others.where('contact.id', 'in', withPhoneKey(key))
  const visible = async (query: typeof matched) =>
    contactViews(
      ctx,
      await query
        .selectAll('contact')
        .where((eb) => contactScopePredicate(eb, ctx.scope.read, ctx.viewer))
        .orderBy('contact.created_at')
        .orderBy('contact.id')
        .limit(PAGE_LIMIT_MAX)
        .execute(),
    )
  return ok({
    data: await visible(matched),
    next_cursor: null,
    outOfScope: await hiddenAmong(ctx, matched),
    possibleMatches:
      key === undefined || !phoneLinks(key)
        ? []
        : await visible(
            others
              .where('contact.id', 'in', withPhoneTail(phoneTail(key)))
              .where('contact.id', 'not in', withPhoneKey(key)),
          ),
  })
```
- Что делает: в `data` — видимые контакты с тем же ключом. В `possibleMatches` — видимые контакты, у которых совпали только последние 9 цифр. О контактах вне охвата говорит только `outOfScope`.
- Почему здесь: пункт 3 тикета требует, чтобы неоднозначные совпадения были отдельным полем.
- Без него: сервис получил бы в одном списке и того же человека, и чужого с похожим номером.
- Требование: [Что сделать](../issues/18-phones-as-entered.md#что-сделать)
- Риски и пробелы test-ов: страница — до 200 контактов без продолжения. Если номер стоит у большего числа, остальных ответ не покажет и не скажет о них.

## 4. Чужой клиент: наружу выходит только имя менеджера

Code: `apps/api/src/contacts/phones.ts:109-132` · key lines: 113, 119, 123, 127
```ts
export async function hiddenAmong(
  reader: PhoneReader,
  query: ReturnType<typeof liveContacts>,
): Promise<OutOfScope | null> {
  if (reader.scope.read === 'all') return null
  const hidden = await query
    .select('contact.id')
    // Не NOT: у ключа API нет пользователя, и правило охвата для него — null, а не false.
    .where(
      (eb) =>
        sql<boolean>`${contactScopePredicate(eb, reader.scope.read, reader.viewer)} is not true`,
    )
    .orderBy('contact.created_at')
    .orderBy('contact.id')
    .limit(HIDDEN_LIMIT)
    .execute()
  if (hidden.length === 0) return null
  return {
    managerName: await openDealManager(
      reader.db,
      hidden.map((row) => row.id),
    ),
  }
}
```
- Что делает: ищет среди совпавших контакты вне охвата роли и возвращает только имя менеджера их открытой сделки.
- Почему здесь: пункт 3 тикета: клиента вне доступа не раскрывать, только имя менеджера, как раньше. Функция общая для поиска и для подсказки при записи.
- Без него: подсказка «такой номер уже есть» либо молчала бы о чужом клиенте, либо раскрывала бы его.
- Требование: [Что сделать](../issues/18-phones-as-entered.md#что-сделать)
- Риски и пробелы test-ов: признак `shared` у номера говорит, что номер есть у кого-то ещё, в том числе вне охвата. Так требует тикет, и раньше то же говорил отказ.

## 5. Одновременные записи: блокировка по последним 9 цифрам

Code: `apps/api/src/contacts/contacts.ts:562-576` · key lines: 569, 572, 574
```ts
export async function lockContactKeys(
  author: Pick<ChangeAuthor, 'db' | 'projectId'>,
  phones: readonly string[],
  emails: readonly string[],
): Promise<void> {
  const keys = [
    ...phones.map(
      (phone) => `contact_phone:${author.projectId}:${phoneTail(phoneKey(phone) ?? phone)}`,
    ),
    ...emails.map((email) => `contact_email:${author.projectId}:${email}`),
  ].sort()
  for (const key of keys) {
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(author.db)
  }
}
```
- Что делает: берёт блокировки на email и на последние 9 цифр каждого номера, одним отсортированным списком.
- Почему здесь: пункт 4 тикета. Порядок «ключи, контакт, сделка» не изменился.
- Без него: два запроса с одним номером в разной записи не увидели бы друг друга, и подсказка о втором клиенте пропала бы.
- Требование: [Что сделать](../issues/18-phones-as-entered.md#что-сделать)
- Риски и пробелы test-ов: контакты из Pipedrive пишутся без этой блокировки. Так было и раньше.

## 6. Дубли: общий телефон офиса пар не даёт

Code: `apps/api/src/duplicates/finder.ts:69-82` · key lines: 78, 80
```ts
function commonPhones(contactId: string | null): RawBuilder<unknown> {
  const own =
    contactId === null
      ? sql`true`
      : sql`k.phone_tail in (select phone_tail from contact_phone where contact_id = ${contactId})`
  return sql`
    select k.phone_tail
    from contact_phone k
    join contact c on c.id = k.contact_id and ${LIVE('c')}
    where char_length(k.phone_tail) = ${PHONE_LINK_DIGITS} and ${own}
    group by k.phone_tail
    having count(distinct k.contact_id) > ${MAX_PHONE_CONTACTS}
  `
}
```
- Что делает: находит номера, которые стоят больше чем у `MAX_PHONE_CONTACTS` живых контактов. Из остальных строятся пары.
- Почему здесь: пункт 6 тикета: выше порога пары не строятся, иначе их число растёт квадратично.
- Без него: телефон у 5 000 контактов дал бы около 12 миллионов пар.
- Требование: [Что сделать](../issues/18-phones-as-entered.md#что-сделать)
- Риски и пробелы test-ов: когда номер становится общим, прежние пары остальных его контактов снимает только ночной проход.

## 7. Подпись номера переживает правку списка

Code: `apps/api/src/contacts/contacts.ts:596-609` · key lines: 601, 605
```ts
function keptLabels(
  rows: readonly { phone: string; phone_key: string; label: string | null }[],
  phones: readonly string[],
): (phone: string) => string | null {
  return (phone) => {
    const same = rows.find((row) => row.phone === phone)
    if (same) return same.label
    const { phone_key } = phoneRow(phone)
    const rewritten = rows.find(
      (row) => row.phone_key === phone_key && row.label !== null && !phones.includes(row.phone),
    )
    return rewritten?.label ?? null
  }
}
```
- Что делает: у номера с тем же текстом оставляет его подпись. У номера, который записали иначе, берёт подпись прежней записи.
- Почему здесь: пункт 1 тикета вводит подпись, пункт 7 требует возвращать все четыре значения. Правка заменяет список целиком, поэтому подпись нужно перенести явно; это решение исполнителя.
- Без него: любая правка телефонов в карточке стёрла бы подписи, которые запишет загрузка из Pipedrive.
- Требование: [Что сделать](../issues/18-phones-as-entered.md#что-сделать)
- Риски и пробелы test-ов: изменить подпись через API пока нельзя, её пишет только загрузка (crm-pipedrive-sync/35).

## 8. Откат миграции: отказ вместо потери

Code: `packages/db/migrations/0075_phones_as_entered.ts:92-101` · key lines: 94, 95, 97
```ts
export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи до конца миграции: иначе такие данные могли бы появиться после проверки.
  await sql`lock table contact, contact_phone, change_log in share row exclusive mode`.execute(db)
  const found = await newData(db)
  if (found.length > 0) {
    throw new Error(
      `откат 0075_phones_as_entered невозможен: прежняя схема не хранит эти данные (${found.join('; ')}). Сначала исправьте их; данные не изменены.`,
    )
  }
  await sql`alter table change_log drop column phone_labels`.execute(db)
```
- Что делает: запрещает запись до конца миграции, считает данные, которых прежняя схема не хранит, и отказывает с их числом по видам.
- Почему здесь: пункт 1 тикета: откат отказывает на номере другого вида, подписи и одном номере у двух контактов.
- Без него: подписи пропали бы молча, а на остальном откат упал бы с текстом базы.
- Требование: [Что сделать](../issues/18-phones-as-entered.md#что-сделать)
- Риски и пробелы test-ов: один номер у живого контакта и у контакта в корзине откату не мешает: прежний код такое допускал.

## 9. Отмена изменений ключа: общий номер не теряется

Code: `apps/api/src/history/key-undo/contact-keys.ts:307-319` · key lines: 316, 318
```ts
    const keeps = (id: string, slot: string): boolean => {
      const draft = drafts.get(id)
      if (draft?.plan.action.kind === 'trash') return false
      const back = draft?.back.get(slot.slice(0, slot.indexOf(':')) as KeyField)
      return back ? back.has(slot) : (holders.get(slot)?.has(id) ?? false)
    }
    const others = (id: string, slots: Slots, slot: string) =>
      [...(slots.get(slot) ?? [])].filter((other) => other !== id && keeps(other, slot))
    /** Пропадёт ли телефон или email, если `id` его отдаст. */
    const lostFrom = (id: string, field: KeyField, slot: string): boolean =>
      field === 'phones'
        ? [...(taken.get(slot) ?? [])].some((giver) => !keeps(giver, slot))
        : others(id, holders, slot).length + others(id, wanted, slot).length === 0
```
- Что делает: решает, пропадёт ли номер, если контакт его отдаст. Телефон пропадёт, если хотя бы у одного прежнего контакта его после отмены не будет.
- Почему здесь: пункт 7 тикета и правило crm-history/16: ключ перенёс номер, прежнему его не вернуть — номер остаётся у нового.
- Без него: номер мужа пропал бы молча, потому что такой же есть у жены.
- Требование: [Что сделать](../issues/18-phones-as-entered.md#что-сделать)
- Риски и пробелы test-ов: email проверяется по-прежнему: он признак одного человека, и третий контакт с ним считается возвратом.

## 10. Повтор «Зберегти» после обрыва связи

Code: `apps/web/src/create-attempt.ts:52-61` · key lines: 54, 58, 59
```ts
  async create(input: I, post: Post<I, R>): Promise<R> {
    try {
      return await this.send(input, post)
    } catch (error) {
      // Отказ — прошлой попытке; с тех пор права могли вернуть. Ключ уже новый: ответ будет свежим.
      if (isReplayed(error)) return this.send(input, post)
      if (!isReused(error)) throw error
      return this.afterReused(input, post, error)
    }
  }
```
- Что делает: пока исход неизвестен, шлёт один `Idempotency-Key`. Прошлый запрос прошёл с другими полями — узнаёт это повтором и говорит окну.
- Почему здесь: раньше второго клиента останавливал отказ «телефон уже есть», тикет его убрал. Правила те же, что у окна сделки, код общий.
- Без него: повтор после потерянного ответа создал бы второго клиента.
- Требование: [Что сделать](../issues/18-phones-as-entered.md#что-сделать)
- Риски и пробелы test-ов: быстрое добавление участника в карточке сделки ключа не шлёт.

## 11. Что сознательно не меняли

Email остался уникальным. Приём заявок и загрузка из Pipedrive по-прежнему считают номер без кода украинским: новое поведение — в crm-intake/15 и crm-pipedrive-sync/35. Экраны — в crm-deals/19. Прежние номера в базе не переписаны.
- Требование: [Что не менять](../issues/18-phones-as-entered.md#что-не-менять)

## 12. Как проверено

- `pnpm vitest run packages/shared/src/phone.test.ts` — код 0.
- `pnpm vitest run packages/db/src/phones-as-entered.test.ts packages/db/src/project-isolation.test.ts` — код 0.
- `pnpm vitest run apps/api/src/contacts apps/api/src/search apps/api/src/duplicates apps/api/src/merge apps/api/src/history` — код 0.
- Планы запросов — на 150 000 контактах, `apps/api/src/search/phones-plan.test.ts`.
- Полный набор тестов и e2e выполняет CI.

## Проверить себя

1. Почему условие «контакт вне охвата» записано как `is not true`, а не как `not`?
   - Ответ: у ключа API нет пользователя, и правило охвата для него даёт `null`. `not null` — снова `null`, и чужой клиент остался бы незамеченным.
   - Строки: `apps/api/src/contacts/phones.ts:116-119`
2. Два запроса одновременно создают контакты с «0671234567» и «+380671234567». Что не даёт им разойтись?
   - Ответ: оба ждут одну блокировку: последние 9 цифр у этих записей одинаковы. Второй увидит контакт первого и назовёт его в ответе.
   - Строки: `apps/api/src/contacts/contacts.ts:562-576`
3. Что ответит CRM на поиск «612345678», если в базе есть «+34612345678»?
   - Ответ: контакт придёт в `possibleMatches`, а не в `data`: ключи разные, совпали только последние 9 цифр.
   - Строки: `apps/api/src/contacts/contacts.ts:1056-1080`

## 13. Что нашёл review и что осталось

> VERIFIED
>
> PR #474, проверена голова ef3cda68. Телефон хранится и показывается так, как введён; страна не угадывается; один номер может быть у нескольких клиентов. Находки двух кругов исправлены: отмена изменений ключа не теряет общий номер, тест плана запроса больше не зависит от случайной выборки (300 повторов у автора и 60 у проверяющего без сбоя), «+8 800…» сходится с «8 800…». Миграция 0075.
>
> Act on: none
> CI: прогон 51490828090 на 3b83174f — зелёный.
>
> Could not verify: время миграции и блокировка таблиц на 150 тыс. контактов — увидим на пробной загрузке
> Consider: `packages/shared/src/phone.ts:89` — «+82 (0)2 312 3456» с нулём в скобках не сходится с записью без нуля
> Noted: `phone.ts:58` — литовский номер с междугородней восьмёркой после кода страны не сходится с записью без неё; участник в карточке сделки создаётся без ключа повтора — записано в crm-deals/19
> Dismissed: none
> Review depth: max — Risk: high в тикете, scale 2026-12
> Review tokens: 892351

Code: `packages/shared/src/phone.ts:89-89` · key lines: 89

```ts
    return startsWithEight(value) && valid !== `+${value}` ? value : (valid ?? `+${value}`)
```
