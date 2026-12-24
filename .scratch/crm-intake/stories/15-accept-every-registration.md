# Code story — crm-intake 15: Заявки: принимать всегда, даже с непонятным номером или без контактов

Kind: pr · Epic: crm-intake · Ticket: 15 · PR: - · Language: ru

## 1. Что было не так

Заявка с опечаткой в номере и без email получала отказ 400: человек оставил заявку, а менеджер о нём не узнавал. Номер, который есть у нескольких клиентов, всегда вёл к самому старому из них. А номер без кода страны приём считал украинским.
- Требование: [Что сделать](../issues/15-accept-every-registration.md#что-сделать)

## 2. Номер заявки: как прислан, страна не угадывается

Code: `packages/shared/src/intake/registration.ts:229-262` · key lines: 231, 251, 254, 259, 261
```ts
function dialDigits(dialCode: string | null): string {
  const code = dialCode?.replace(/\D/g, '').replace(/^0+/, '') ?? ''
  return code === '38' ? '380' : code
}

/**
 * Номер заявки для контакта: как прислан, страна не угадывается (решение владельца 2026-12-24,
 * 13.0.5). Код страны из `dial_code` — слова источника, а не догадка: с ним номер без «+» и «00»
 * становится международным (`0671234567` и `380`, `380671234567` и `+380` — `+380671234567`), если
 * такой номер бывает и он этой страны. Сначала номер берётся с нулём в начале: у Италии ноль — часть
 * номера, а лишний ноль других стран убирает разбор. Номер с добавочным остаётся как прислан: цифры
 * добавочного слились бы с ним. По тем же правилам разбирается просмотр вебинара (webinar-view.ts).
 * null — нет цифр или длиннее PHONE_MAX_LENGTH.
 */
export function registrationPhone(raw: string, dialCode: string | null): string | null {
  const text = phoneText(raw)
  if (text === null) return null
  const code = dialDigits(dialCode)
  const plain = text.normalize('NFKC')
  const digits = plain.replace(/\D/g, '')
  const abroad = /^\D*\+/.test(plain) || digits.startsWith('00')
  // «030/1234567» — разделитель, как и раньше, а не второй номер.
  if (code === '' || abroad || hasExtension(plain.replaceAll('/', ' '))) return text
  const candidates = [
    ...(digits.startsWith(code) ? [`+${digits}`] : []),
    `+${code}${digits}`,
    `+${code}${digits.replace(/^0/, '')}`,
  ]
  for (const candidate of candidates) {
    const parsed = parsePhoneNumberFromString(candidate)
    if (parsed?.isValid() && code.startsWith(parsed.countryCallingCode)) return parsed.number
  }
  return text
}
```
- Что делает: возвращает номер таким, каким его прислали. Только если источник передал `dial_code`, номер без «+» и «00» становится международным, и лишь когда такой номер бывает и он этой страны. «+38» — это украинский код, ноль которого остался в номере. Номер без цифр или длиннее 100 знаков контакту не записывается.
- Почему здесь: функция названа в тикете. Код страны из `dial_code` — слова источника, а не догадка CRM.
- Без него: «030 1234567» из Берлина снова стал бы украинским номером или пропал. «+38» с «067…» давал словенский номер, а у итальянского пропадал ноль.
- Требование: [Что сделать](../issues/15-accept-every-registration.md#что-сделать)
- Риски и пробелы test-ов: украинский городской номер без кода страны раньше получал +380, теперь пишется как прислан, с пометкой. Прежние записи не меняются. Если у клиента уже есть полный номер, новый контакт получит отметку «возможный дубль».

## 3. Клиент, если номер есть у нескольких

Code: `apps/api/src/contacts/match.ts:81-113` · key lines: 86, 92, 101, 110, 111
```ts
  const byPhone =
    phoneKeys.length === 0
      ? undefined
      : await liveContacts(db)
          .select('contact.id')
          .select(sql<boolean>`count(*) over () > 1`.as('shared'))
          // Подзапросом, а не соединением: у контакта бывает один номер в двух записях.
          .where('contact.id', 'in', (eb) =>
            eb.selectFrom('contact_phone').select('contact_id').where('phone_key', 'in', phoneKeys),
          )
          .where('contact.id', '<>', exclude)
          .$if(keys.emails.length > 0, (query) =>
            query.orderBy(
              sql`exists (
                select 1 from contact_email e
                where e.contact_id = contact.id and e.email = any(${[...keys.emails]}::text[])
              )`,
              'desc',
            ),
          )
          .$if(webinar !== undefined, (query) =>
            query.orderBy(
              sql`exists (
                select 1 from registration r
                where r.contact_id = contact.id and r.webinar = ${webinar}
              )`,
              'desc',
            ),
          )
          .orderBy('contact.updated_at', 'desc')
          .orderBy('contact.id', 'desc')
          .limit(1)
          .executeTakeFirst()
```
- Что делает: из контактов с этим номером берёт того, у кого совпал и email, иначе последнего изменённого; время равное — с большим id. Заодно отвечает, один ли контакт с этим номером.
- Почему здесь: поиск контакта один для приёма и для ручного создания, тикет называет этот файл. Условие `webinar` работает только у просмотра вебинара: он ищет заявку этого вебинара.
- Без него: порядок зависел бы от возраста контакта, а не от того, с кем работали последним. Без условия `webinar` просмотр терялся бы, как только изменили другого клиента с тем же номером.
- Требование: [Что сделать](../issues/15-accept-every-registration.md#что-сделать)
- Риски и пробелы test-ов: «последний изменённый» — любая правка контакта, не только человеком. На копии настоящих данных скорость запроса не измерялась; ключ номера — в индексе.

## 4. Найденный дополняется, иначе новый контакт

Code: `apps/api/src/intake/process.ts:249-280` · key lines: 255, 258, 265, 269
```ts
async function resolveContact(
  author: ChangeAuthor,
  reg: ParsedRegistration,
): Promise<{ row: ContactRow; created: boolean; shared: boolean }> {
  const phones = reg.phone === null ? [] : [reg.phone]
  const emails = reg.email === null ? [] : [reg.email]
  const phoneFinds = reg.phone !== null && phoneLinkKey(reg.phone) !== null
  for (let attempt = 0; attempt < MATCH_ATTEMPTS; attempt++) {
    const match = await findContactMatch(author.db, { phones, emails })
    if (match === null || (match.by === 'email' && phoneFinds)) {
      const row = await insertContact(author, {
        firstName: sentName(reg.text) ?? keyName(reg.phone, reg.email),
        phones,
        emails,
        duplicateOf:
          match?.contactId ??
          (reg.phone === null ? null : await findTailContact(author.db, reg.phone)),
      })
      return { row, created: true, shared: false }
    }
    const locked = await lockMatched(author.db, match, { phones, emails })
    if (!locked) continue
    await fillContact(author, locked, reg)
    const row = await author.db
      .selectFrom('contact')
      .selectAll()
      .where('id', '=', locked.id)
      .executeTakeFirstOrThrow()
    return { row, created: false, shared: match.shared }
  }
  throw new Error('контакт регистрации не найден: найденный каждый раз уходил до блокировки')
}
```
- Что делает: контакт найден — блокирует и дополняет его, не найден — заводит нового. Совпали только последние 9 цифр — новый контакт с отметкой «возможный дубль». Номер короче 9 цифр никого не находит; если при нём знакомый email, заявка идёт к клиенту с этим email.
- Почему здесь: функция названа в тикете. Правило короткого номера — решение исполнителя, в тикете его нет.
- Без него: каждая заявка человека с опечаткой в номере создавала бы ещё одного клиента, хотя email тот же.
- Требование: [Что сделать](../issues/15-accept-every-registration.md#что-сделать)
- Риски и пробелы test-ов: без телефона и email каждая заявка — новый контакт, по имени CRM не ищет. Пустые заявки от ботов сдерживают только ключ источника, предел запросов и `event_id`.

## 5. Выбор после блокировки

Code: `apps/api/src/intake/process.ts:155-177` · key lines: 168, 170, 171
```ts
async function lockMatched(
  trx: Kysely<Database>,
  found: ContactMatch,
  keys: ContactKeys,
): Promise<ContactRow | null> {
  await sql`savepoint intake_contact`.execute(trx)
  const row = await trx
    .selectFrom('contact')
    .selectAll()
    .where('id', '=', found.contactId)
    // Не FOR UPDATE: тот запер бы и ссылку на контакт. Две заявки, которые отмечают «возможный
    // дубль» друг на друга (телефон — у А, email — у Б, и наоборот), сцеплялись бы на ней. Приём,
    // слияние, корзина и правка друг друга ждут по-прежнему.
    .forNoKeyUpdate()
    .executeTakeFirst()
  const again = await findContactMatch(trx, keys)
  const same = again?.contactId === found.contactId && again.by === found.by
  await (same
    ? sql`release savepoint intake_contact`
    : sql`rollback to savepoint intake_contact`
  ).execute(trx)
  return same && row ? row : null
}
```
- Что делает: блокирует выбранного и ищет ещё раз. Ответ другой — отпускает строку, и поиск идёт заново.
- Почему здесь: пункт 5 тикета, проверить и обратный порядок — клиента изменили, пока заявка ждёт. Повторный поиск здесь был и раньше; изменился вид блокировки.
- Без него: с `FOR UPDATE` две заявки, которые отмечают «возможный дубль» друг на друга, сцеплялись: каждая ждала строку другой, и одну база откатывала.
- Требование: [Что сделать](../issues/15-accept-every-registration.md#что-сделать)
- Риски и пробелы test-ов: слияние, корзина и правка контакта по-прежнему ждут приём, а он их. Тесты держат обе очереди: ожидание ключа номера и ожидание строки клиента.

## 6. Взаимная блокировка — не потеря заявки

Code: `apps/api/src/intake/journal.ts:146-154` · key lines: 148, 150, 153
```ts
  try {
    return await withProject(db, source.projectId, async (trx) => {
      const done = await retryBusy(trx, async () => {
        const processed = await processRegistration(trx, source, parsed.value)
        if (!processed.ok) throw new ProcessingRefusal(processed)
        return ok(processed)
      })
      if (!done.ok) throw new Error('записи заняты: попытки кончились')
      const result = done.value
```
- Что делает: база откатила заявку из-за одновременной записи — заявка проводится ещё раз, до пяти попыток, той же транзакцией. Откат попытки снимает и пару «источник, `event_id`».
- Почему здесь: повтор `retryBusy` уже есть у смены ответственного и массовых действий. Свой цикл приёма заменён им.
- Без него: источник получал бы ответ 500 и терял заявку, если сам не повторяет запрос.
- Требование: [Что сделать](../issues/15-accept-every-registration.md#что-сделать)
- Риски и пробелы test-ов: попытки кончились — по-прежнему 500, строка в журнале входящих, заявку можно провести заново.

## 7. Пометки у заявки считаются при чтении

Code: `apps/api/src/registrations/registrations.ts:147-159` · key lines: 149, 156, 158
```ts
/** Номер регистрации, по которому приём искал контакт; null — его нет. */
const phoneOf = (row: Row): string | null =>
  row.phone ?? (row.phone_raw === null ? null : registrationPhone(row.phone_raw, row.dial_code))

/** Пометки регистрации: что проверить менеджеру; `shared` — ответ sharedPhoneKeys. */
function marksOf(row: Row, shared: ReadonlySet<string>): RegistrationMark[] {
  const phone = phoneOf(row)
  // Неразобранный email лежит в столбце как прислан.
  const email = row.email === null ? null : normalizeEmail(row.email)
  const marks = contactMarks({ phone, phoneRaw: row.phone_raw, email })
  const key = phone === null ? null : phoneLinkKey(phone)
  return key !== null && shared.has(key) ? [...marks, 'PHONE_SHARED'] : marks
}
```
- Что делает: «номер неполный» и «без контактов» видны из самой заявки, «номер у нескольких» — из контактов на сейчас. Первые две считает `contactMarks` — та же функция, что для ответа приёма и журнала. Объединили клиентов — пометка ушла.
- Почему здесь: пункт 8 тикета — без миграции и без нового столбца. Все предупреждения на момент приёма, словами, лежат в журнале входящих 30 дней.
- Без него: менеджер не узнал бы, что номер надо проверить: журнал лежит в настройках источников, за отдельным правом.
- Требование: [Что сделать](../issues/15-accept-every-registration.md#что-сделать)
- Риски и пробелы test-ов: у прежних заявок пометки появятся тоже. Кому контакт не виден, тому список в карточке пустой: пометка говорила бы о чужих клиентах. Журнал входящих открыт по праву «интеграции: смотреть», охват контактов на него не действует.

## 8. Просмотр вебинара: чей номер

Code: `apps/api/src/contacts/match.ts:174-195` · key lines: 186, 189, 192, 193, 194
```ts
export async function findPhoneOwners(
  db: Kysely<Database>,
  phone: string,
  email: string | null,
): Promise<string[]> {
  const key = phoneLinkKey(phone)
  if (key === null) return []
  const rows = await liveContacts(db)
    .innerJoin('contact_phone as k', 'k.contact_id', 'contact.id')
    .select(['contact.id', 'k.phone', 'k.phone_key'])
    .select(
      sql<boolean>`exists (
        select 1 from contact_email e where e.contact_id = contact.id and e.email = ${email}
      )`.as('has_email'),
    )
    .where('k.phone_tail', '=', phoneTail(key))
    .execute()
  const known = namesCountry(phone)
  const owners = rows.filter((row) => row.phone_key === key || !(known && namesCountry(row.phone)))
  const sameEmail = owners.filter((row) => row.has_email)
  return [...new Set((sameEmail.length > 0 ? sameEmail : owners).map((row) => row.id))]
}
```
- Что делает: возвращает всех, чей это номер, в любой записи. Если email просмотра есть у кого-то из них, остальные не подходят. Сначала просмотр идёт к клиенту с точно таким номером, без него — с таким email. Нет у него заявки на этот вебинар — к единственному из списка, у кого она есть. Одинаковые 9 цифр с разными названными странами — разные номера.
- Почему здесь: находки трёх проверок PR #482. Просмотр теперь принимает и `dial_code`, по тем же правилам, что заявка.
- Без него: заявка записана как «+380671234567», а просмотр с «671234567» молча получал `matched: false`. Без условия с email просмотр жены уходил в заявку мужа, если телефон у них один.
- Требование: [Что сделать](../issues/15-accept-every-registration.md#что-сделать)
- Риски и пробелы test-ов: email не прислан, а заявка на этот вебинар есть у двоих с этим номером. Записан одинаково с просмотром — берётся последний изменённый, как у заявок; записан иначе — просмотр остаётся без заявки. Тесты есть и на слитый контакт, и на другой проект. Первый найденный контакт отпускается до блокировки второго, чтобы не сцепиться со слиянием.

## 9. Карточка сделки: пометки и присланный номер

Code: `apps/web/src/routes/deals/$dealId/registrations/registrations.tsx:106-127` · key lines: 106, 122, 125
```tsx
      {r.warnings.length > 0 && (
        <div className="registrations__marks">
          {r.warnings.map((mark) => (
            <Badge key={mark} tone="ask">
              {t(`common:registrationWarnings.${mark}`)}
            </Badge>
          ))}
        </div>
      )}
      <dl className="registrations__rows">
        <Row label={t('registrations.fields.time')}>
          <time dateTime={r.registeredAt ?? r.createdAt}>
            {dateTime(r.registeredAt ?? r.createdAt)}
          </time>
        </Row>
        <Row label={t('registrations.fields.source')}>{r.sourceName}</Row>
        {r.warnings.length > 0 && r.phoneRaw && (
          <Row label={t('registrations.fields.phone')}>{r.phoneRaw}</Row>
        )}
        {r.warnings.length > 0 && r.email && (
          <Row label={t('registrations.fields.email')}>{r.email}</Row>
        )}
```
- Что делает: над заявкой — пометки словами, под ними номер и email так, как их прислал источник.
- Почему здесь: пункт 7 тикета. Номер без цифр контакту не записан, и увидеть его можно только здесь. Показ номера и email — решение исполнителя.
- Без него: пометка «номер неполный» была бы, а самого номера человек не видел бы.
- Требование: [Что сделать](../issues/15-accept-every-registration.md#что-сделать)
- Риски и пробелы test-ов: вид проверен снимками на настоящем сервере с выдуманными данными. «Номер у нескольких» и «без контактов» вместе не бывают, поэтому снимков карточки два.

## 10. Что сознательно не меняли

Миграции нет: контакт у заявки обязателен, как и был. Ключ источника, предел запросов, защита по `event_id`, режим источника, права и row-level security прежние. Просмотр вебинара без телефона и email отклоняется, как раньше. Название допродажи (`apps/api/src/deals/deals.ts`) обрезается прежним способом: это не приём заявок. Отклонённые раньше заявки сами не принимаются: администратор проводит их заново в «Налаштування → Джерела», если им не больше 30 дней.

## 11. Как проверено

- `gate fast` (lint и typecheck) — код выхода 0.
- Тесты затронутых модулей API, общего пакета и клиента — код выхода 0. Новый файл — `apps/api/src/intake/accept-every.test.ts`.
- Десять правил испорчены по очереди. Девять раз тесты падали сразу; предел 15 цифр не ловился, потому что номер в тесте был неверным. Номер исправлен, теперь падает и этот тест.
- По проверке PR #482: сначала написаны тесты, на прежнем коде падали четырнадцать. После правок ещё десять правил испорчены по очереди, каждый раз тесты падали. По второй проверке — то же: на прежнем коде падали три новых теста, испорчены ещё два правила. По третьей — таблица из двадцати сочетаний номера и email, на прежнем коде падали семь; испорчены ещё четыре правила.
- Снимки `15-*.png`: журнал входящих и карточка заявки, 390 и 1440 px, светлая тема на украинском, тёмная на русском. Горизонтальной прокрутки нет.
- Не проверено здесь: полный набор тестов и e2e, их запускает CI; копия настоящих данных.

## Проверить себя

1. Номер есть у трёх клиентов, email заявки — у четвёртого, у которого этого номера нет. К кому попадёт заявка?
   - Ответ: к последнему изменённому из трёх. Телефон главнее email; email решает только между теми, у кого номер совпал.
   - Строки: `apps/api/src/contacts/match.ts:81-113`
2. Почему один и тот же человек с номером «12-34» и знакомым email не становится новым клиентом при каждой заявке?
   - Ответ: такой номер никого не находит, и если считать его новым, контакт создавался бы каждый раз. Поэтому решает email, а номер дописывается к найденному клиенту.
   - Строки: `apps/api/src/intake/process.ts:249-280`
3. Клиентов с общим номером объединили. Что станет с пометкой у старой заявки?
   - Ответ: она уйдёт: пометка считается при чтении по нынешним контактам. В журнале входящих предупреждение останется таким, каким было при приёме.
   - Строки: `apps/api/src/registrations/registrations.ts:147-159`

## 12. Что нашёл review и что осталось

> VERIFIED
>
> PR #482, узкая перепроверка головы e5bb9043: все находки трёх кругов закрыты, просмотр вебинара при общем номере не уходит чужому клиенту.
>
> Act on: none
> CI: прогон 51512349833 на c53fb440 — зелёный.
>
> Could not verify: слияние контактов между шагами поиска — только по коду; скорость приёма на 150 тыс. контактов
> Consider: none
> Noted: `apps/api/src/intake/webinar.ts:155` — если заявка человека пришла без email и создала второй контакт, просмотр с его email получает `matched: false`: по данным случай не отличить от двух людей с одним номером
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 325448

Code: `apps/api/src/intake/webinar.ts:155-155` · key lines: 155

```ts
    // Номер у найденного тот же, а email просмотра — у другого с этим номером: просмотр не его.
```
