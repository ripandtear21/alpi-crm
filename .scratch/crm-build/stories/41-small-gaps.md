# Code story — crm-build 41: Мелочи после сверки 36 пунктов: деньги своих полей, валюты заявок, файл сделок, повторная заявка

Kind: pr · Epic: crm-build · Ticket: 41 · PR: - · Language: ru

## 1. Что было не так

Валюту добавили в список, а сумма своего поля сделки так и ждала правки в Pipedrive. Знак валюты в заявке узнавался только у трёх валют. Номер «+34.612.345.678» выходил в файл с апострофом. О повторной заявке узнавал ответственный только одной сделки клиента.
- Требование: [Что сделать](../issues/41-small-gaps.md#что-сделать)

## 2. Сверка дописывает ждавшие деньги, когда есть повод

Code: `apps/api/src/pipedrive-sync/reconcile.ts:949-962` · key lines: 951, 952, 955, 956
```ts
  for (const projectId of [...ctx.projects].sort()) {
    try {
      const state = await waitingMoneyState(db, projectId, fields)
      if (before[projectId] !== state) {
        for (const [entity, own] of fields) await fillAddedCurrencies(db, projectId, entity, own)
      }
      now[projectId] = state
    } catch (error) {
      log(
        `Сверка Pipedrive: деньги своих полей проекта ${projectId} не дописаны, повторит следующая сверка: ${(error as Error).message}`,
      )
    }
  }
  return now
```
- Что делает: сравнивает состояние проекта с тем, что запомнила прошлая сверка. Изменилось — дописывает суммы сделкам, контактам и организациям. Сбой пишет в журнал, состояние проекта не запоминает и идёт дальше.
- Почему здесь: `reconcile.ts` назван в тикете. Состояние хранится в итоге сверки, поэтому миграция не нужна.
- Без него: сумма ждала бы следующей правки записи в Pipedrive. Без сравнения таблица ждущих значений читалась бы каждую ночь.
- Требование: [Что сделать](../issues/41-small-gaps.md#что-сделать)
- Риски и пробелы test-ов: сбой виден только в журнале сервера, итог сверки — `done`. Замера на 220 тыс. сделок не было.

## 3. Что считается поводом

Code: `apps/api/src/pipedrive-sync/fields.ts:604-609` · key lines: 605, 607, 609
```ts
  const { currencies = null, undone = null, money = null } = rows[0] ?? {}
  const retyped = (money ?? []).filter(({ entity, key }) => {
    const pd = fields.get(entity)?.get(key)
    return pd && crmFieldType(pd.type) !== 'money'
  })
  return JSON.stringify([currencies, undone, retyped.map(({ entity, key }) => `${entity} ${key}`)])
```
- Что делает: складывает в одну строку список валют со временем добавления, последнюю отмену слияния и денежные поля, чей тип в Pipedrive сменился.
- Почему здесь: рядом с дописыванием, которое от этих трёх вещей и зависит.
- Без него: сумма, пропущенная из-за слияния или смены типа, не дописалась бы никогда: список валют к тому времени прежний.
- Требование: [Done when](../issues/41-small-gaps.md#done-when)
- Риски и пробелы test-ов: если слияние отменили и до ночи бывшую оставшуюся запись удалили окончательно, отметка об отмене исчезает вместе с ней.

## 4. Слитая запись остаётся нетронутой

Code: `apps/api/src/pipedrive-sync/fields.ts:501-502` · key lines: 502
```ts
  const unmerged =
    skipMerged && entity !== 'organization' ? sql`and t.merged_into_id is null` : sql``
```
- Что делает: убирает из дописывания сделки и контакты, слитые в CRM с другими.
- Почему здесь: `fillWaiting` — общий путь дописывания. Правило включает только сверка денег, проход полей работает как раньше.
- Без него: сумма легла бы в скрытую карточку, а из непринятых значений оставшейся пропала бы.
- Требование: [Done when](../issues/41-small-gaps.md#done-when)
- Риски и пробелы test-ов: слияние в тесте сделано прямо в базе, а не через API. Заведение нового поля и повторная `load` по-прежнему пишут в скрытую карточку, это в границах тикета.

## 5. Какую валюту называет знак

Code: `apps/api/src/intake/deal-fields.ts:210-219` · key lines: 212, 214, 219
```ts
function namedCurrency(sign: string, currencies: ProjectCurrencies): string {
  const code = sign.toUpperCase()
  if (currencies.has(code)) return code
  const own = OWN_SIGNS.get(sign)
  if (own === undefined && AMBIGUOUS_SIGN.test(sign)) return ''
  const [named = '', ...others] = [...currencies.keys()].filter(
    (listed) => listed === own || currencySigns(listed).has(sign),
  )
  return others.length === 0 && (own === undefined || own === named) ? named : ''
}
```
- Что делает: код из списка проекта главнее всего. Знак годится, если подходит ровно одной валюте списка, не принадлежит другой и не входит в неоднозначные.
- Почему здесь: `namedCurrency` названа в тикете. Правило одно для суммы сделки и для своих полей.
- Без него: «$100» при USD и CAD записалось бы в USD, а «1000 р.» — в белорусские рубли.
- Требование: [Что сделать](../issues/41-small-gaps.md#что-сделать)
- Риски и пробелы test-ов: неоднозначные знаки собраны вручную по списку `Intl` на uk, ru и en. Для знаков, которые `Intl` даёт двум валютам, есть отдельный тест.

## 6. «.50» — не пятьдесят

Code: `apps/api/src/intake/deal-fields.ts:227-236` · key lines: 230, 231, 233
```ts
function moneyOf(text: string, unnamed: string, currencies: ProjectCurrencies): unknown {
  const parts = /^([^\d-]*)(-?\d[\d\s.,]*)(\D*)$/.exec(text.trim())
  const sum = parts?.[2]?.trim()
  const unclear =
    /[.,]$|(?<!\p{L})[.,]/u.test(parts?.[1] ?? '') || /^-?[1-9]\d{0,2}[.,]\d{3}$/.test(sum ?? '')
  const amount = sum === undefined || unclear ? null : numberOf(sum)
  if (amount === null) return text
  const sign = signKey(`${parts?.[1] ?? ''}${parts?.[3] ?? ''}`)
  return { amount, currency: sign === '' ? unnamed : namedCurrency(sign, currencies) }
}
```
- Что делает: точка или запятая прямо перед числом, как и «1.500», — отказ: текст возвращается как есть, и проверка поля отвечает `type`.
- Почему здесь: `moneyOf` разбирает сумму до знака валюты. Точка после знака отбрасывается как сокращение, поэтому «$.50» превращалось в 50 долларов.
- Без него: сумма была бы в сто раз больше.
- Требование: [Результат](../issues/41-small-gaps.md#результат)
- Риски и пробелы test-ов: «грн.50» без пробела теперь тоже отказ. «грн. 50» работает.

## 7. Номер с точками без апострофа

Code: `apps/api/src/export/csv.ts:64-64` · key lines: 64
```ts
const DOTTED_PHONE = /^\+[1-9]\d{0,2}(?:\.\d{3}){3,4}$/
```
- Что делает: узнаёт международный номер: «+», от 10 до 15 цифр, после первых — только тройки через точку.
- Почему здесь: `csv.ts` назван в тикете. Правило действует только в колонках телефонов, остальные ячейки проверяются как раньше.
- Без него: «+34.612.345.678» выходил бы с апострофом. Шире нельзя: «+12.12.2025» и «+1.234» программа приняла бы за дату и число.
- Требование: [Что сделать](../issues/41-small-gaps.md#что-сделать)
- Риски и пробелы test-ов: файл не открывали в настоящем Excel.

## 8. Кому сказать о повторной заявке

Code: `apps/api/src/intake/process.ts:389-397` · key lines: 391, 392, 395, 396
```ts
  const best = new Map<string, { id: string; rank: number }>()
  for (const row of rows) {
    const rank = (seesOwnDeal(row, row.pipeline_id) ? 2 : 0) + (row.id === landedId ? 1 : 0)
    if (rank > (best.get(row.user_id)?.rank ?? -1)) best.set(row.user_id, { id: row.id, rank })
  }
  return [...best]
    .filter(([, { rank }]) => landedId === null || rank > 0)
    .map(([ownerId, { id }]) => ({ ownerId, openDealId: id === landedId ? null : id }))
}
```
- Что делает: из сделок каждого ответственного выбирает одну: сначала ту, что он видит, потом ту, куда легла заявка. Заявка легла в чужую сделку, а своей человек не видит — уведомления нет.
- Почему здесь: `repeatNotices` названа в тикете. Все сделки уже прочитаны одним запросом, выбор идёт в памяти.
- Без него: человек получил бы по уведомлению на каждую сделку или ссылку на сделку в закрытой воронке.
- Требование: [Что сделать](../issues/41-small-gaps.md#что-сделать)
- Риски и пробелы test-ов: число запросов сверено для двух и пяти ответственных.

## 9. О чужой сделке получателю не говорится

Code: `apps/api/src/notifications/routes.ts:228-243` · key lines: 232, 233, 240
```ts
const landedInOther = (alias: 'n' | 'notification') => sql<boolean>`(
  ${sql.ref(`${alias}.open_deal_id`)} is not null and exists (
    select 1 from registration lr
    where lr.id = ${sql.ref(`${alias}.registration_id`)} and lr.deal_id is not null
      and lr.deal_id is distinct from ${openDealNow(alias)}
      and not exists (
        with recursive part(id, created_at) as (
          select x.id, x.created_at from deal x where x.id = lr.deal_id
          union
          select x.id, x.created_at from deal x
          join part on x.project_id = lr.project_id and x.merged_into_id = part.id
        )
        select 1 from part where part.created_at = lr.created_at
      )
  )
)`
```
- Что делает: решает, легла ли заявка в чужую прежнюю сделку. Сделку, заведённую самой заявкой, узнаёт по времени создания и ищет среди слитых. Собственная сделка получателя чужой не считается.
- Почему здесь: в строке уведомления нет ничего о сделке, показ решает чтение.
- Без него: после слияния чужой сделки с более новой получатель увидел бы её название и форму.
- Требование: [Результат](../issues/41-small-gaps.md#результат)
- Риски и пробелы test-ов: оба случая слияния проверены через API.

## 10. Что сознательно не меняли

- Валюта для числа без валюты у своего денежного поля: нужна миграция, план — в границах тикета.
- Права ролей, защита от формул вне колонок телефонов, правило crm-intake/18 для заявки, которая создала новую сделку.
- Экраны.

## 11. Как проверено

- Локально ничего не запускали: так сказано в поручении. Всё шло на GitHub, на ветке `bench/crm-build-41-small-gaps`; в main её не вливают.
- Прогон [51812831272](https://github.com/ripandtear21/alpi-crm/actions/runs/51812831272), код `5064f053`: 42 поломки из 42 и пять частей тестов из шести зелёные. Формат и `load-resume.test.ts` были красными, исправлены.
- Прогон [51814553399](https://github.com/ripandtear21/alpi-crm/actions/runs/51814553399), код `48dff130`: формат, типы, полный набор тестов и 55 поломок из 55 зелёные.
- Прогон [51815330153](https://github.com/ripandtear21/alpi-crm/actions/runs/51815330153), код `223b5d4f`: формат, типы, тесты `intake` и `load-resume`, поломки разбора денег — зелёные. Остальное проверит CI запроса на слияние.

## Проверить себя

1. Валюту PLN добавили месяц назад. Сегодня отменили слияние сделок, и у отделённой ждёт сумма в PLN. Кто и когда её допишет?
   - Ответ: ближайшая ночная сверка. Список валют прежний, но время последней отмены слияния другое, поэтому состояние проекта изменилось.
   - Строки: `apps/api/src/pipedrive-sync/fields.ts:604-609`
2. В списке проекта EUR и BYN. Что станет с заявкой «1000 р.»?
   - Ответ: сумма не запишется. «р» принадлежит RUB, и другой валюте знак не достаётся, даже когда рубля в списке нет.
   - Строки: `apps/api/src/intake/deal-fields.ts:214-219`
3. Заявка легла в сделку Анны, а у Бориса с этим клиентом две свои: одна в закрытой ему воронке, изменена позже, другая видна. Куда ведёт его уведомление?
   - Ответ: в видимую. Видимость важнее времени изменения.
   - Строки: `apps/api/src/intake/process.ts:390-393`

## 12. Что нашёл review и что осталось

> VERIFIED
>
> Act on: none
> Consider: ждущая сумма стирается, если поле заполнило слияние, а потом слияние отменили (`pipedrive-sync/fields.ts:540`); отмена слияния и окончательное удаление бывшей оставшейся до ночи возвращают прежнюю отметку (`fields.ts:595`).
> Noted: сбой дописывания в одном проекте виден только в журнале; стоимость на 220 тыс. сделок не измерена; настоящий Excel не запускался.
> Dismissed: защита от формул, правка и очистка поля человеком, чужой проект, повтор заявки — проверены, ошибок нет.
>
> Review depth: max — риск тикета, scale 2026-12
> Review tokens: 750151
