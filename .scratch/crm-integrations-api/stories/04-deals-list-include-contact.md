# Code story — crm-integrations-api 04: Телефоны и email основного контакта в списке сделок: include=contact

Kind: pr · Epic: crm-integrations-api · Ticket: 04 · PR: - · Language: ru

## 1. Что было не так

Сервису обзвона нужны телефоны клиентов сразу из списка сделок. Список отдавал только имя основного контакта и, по `columns=`, один его телефон и один email. За остальными номерами сервис ходил бы в карточку каждого контакта отдельным запросом.
- Требование: [Что сделать](../issues/04-deals-list-include-contact.md#что-сделать)

## 2. Право — до запроса телефонов, охват — из уже отобранных контактов

Code: `apps/api/src/deals/board.ts:936-947` · key lines: 937, 940, 946
```ts
  const keys =
    includeContact && can(ctx.permissions, 'contacts', 'view')
      ? await contactKeys(
          ctx.db,
          [...contacts].flatMap(([id, contact]) => (contact.inTrash ? [] : [id])),
        )
      : new Map<string, Pick<DealContact, 'phones' | 'emails'>>()
  const contactOf = (id: string): DealContact | null => {
    const contact = contacts.get(id)
    const found = keys.get(id)
    return contact && found ? { id, name: contact.name, ...found } : null
  }
```

- Что делает: без права «контакты: смотреть» телефоны и email не читаются вовсе. С правом они читаются только для контактов из `contacts`: этот список уже отобран запросом имён по охвату роли (`contactScopePredicate`), слитые контакты туда не попадают. Контакт в корзине отсеивается здесь. Нет контакта в `keys` — в строке `contact: null`.
- Почему здесь: тикет называет `board.ts` и требует проверять право явно, до запроса телефонов. `contactName` права не проверяет, а поле `contact` требует и права, и охвата.
- Без него: роль, которой контакты закрыты, получила бы телефоны и email клиентов всех видимых ей сделок.
- Требование: [Что сделать, п. 2](../issues/04-deals-list-include-contact.md#что-сделать)
- Риски и пробелы test-ов: тесты ищут скрытые телефоны и email во всём теле ответа, а не только в `contact`. Охват «команда» отдельно не проверен: условие охвата общее с `contactName` и не менялось.

## 3. Все телефоны и email страницы — двумя запросами

Code: `apps/api/src/deals/board.ts:778-787` · key lines: 781, 782, 783
```ts
  const phones = await db
    .selectFrom('contact_phone')
    .select(['contact_id', 'phone', 'is_primary'])
    .where('contact_id', 'in', contactIds)
    .orderBy('is_primary', 'desc')
    .orderBy('phone')
    .execute()
  for (const { contact_id, phone, is_primary } of phones) {
    byContact.get(contact_id)?.phones.push({ phone, isPrimary: is_primary })
  }
```

- Что делает: читает телефоны всех контактов страницы сразу и раскладывает по контактам. Порядок тот же, что в карточке контакта: основной первым, дальше по алфавиту. Следом таким же запросом читаются email.
- Почему здесь: тикет требует двух запросов на страницу по списку id, без запроса на каждую строку.
- Без него: страница из 200 сделок делала бы до 400 лишних запросов.
- Требование: [Что сделать, п. 3](../issues/04-deals-list-include-contact.md#что-сделать)
- Риски и пробелы test-ов: тест считает запросы на 5 и на 200 строках и сверяет, что к прежним добавилось ровно два. Время ответа не измерялось.

## 4. Поле получает только список

Code: `apps/api/src/deals/board.ts:1114-1124` · key lines: 1115, 1120, 1122
```ts
  const include = c.req.query('include')
  if (include !== undefined && !DEAL_INCLUDES.some((value) => value === include)) {
    return invalid('include')
  }
  const view = c.req.query('view')
  if (view === undefined) {
    const includeContact = include === 'contact'
    return ok(
      withUnavailable(await listDealsPage(ctx, filters, { ...page, includeContact }), filters),
    )
  }
```

- Что делает: проверяет значение и передаёт его только в ветку списка. Канбан (`view=kanban`) с `include=contact` отвечает как раньше, без поля. Неизвестное значение — 400 `INVALID_DEAL` с путём `include`, у канбана тоже: маршрут один.
- Почему здесь: тикет исключает канбан и счётчик. Разбор стоит в `listDeals`, а не в `readDealsQuery`, потому что `readDealsQuery` читает и выгрузка.
- Без него: опечатка в значении молча дала бы ответ без поля, и сервис решил бы, что телефонов нет.
- Требование: [Что сделать, п. 4](../issues/04-deals-list-include-contact.md#что-сделать)
- Риски и пробелы test-ов: счётчик пропускает любое значение `include`, как и `columns`; тестом проверено только `include=contact`. Итоги, агрегаты и выгрузка с `include` отдельно не проверены.

## 5. Что сознательно не меняли

- `contactName` по-прежнему виден роли без права «контакты: смотреть», если контакт в её охвате: так велит тикет.
- Колонки `contact.phone` и `contact.email` (`columns=`) работают как раньше. В отличие от `contact` они отдают телефон и email контакта, лежащего в корзине.
- Код ошибки — `INVALID_DEAL`, а не `INVALID_INPUT` из тикета: так отвечают все параметры сделок, и так решено в тикете 05.

## 6. Как проверено

- `pnpm vitest run apps/api/src/deals apps/api/src/export apps/api/src/http apps/api/src/openapi` — exit 0, 279 тестов; прежние ожидания не менялись.
- До реализации 10 из 11 новых тестов были красными; одиннадцатый (канбан и счётчик поля не получают) описывает прежнее поведение.
- `gate fast` (lint и typecheck) — exit 0.
- Восемь мутантов в копии дерева, все красные: снято право; снят охват; отдаётся контакт в корзине; телефоны читаются без `include`; основной телефон не первым; основной email не первым; канбан отдаёт контакт; неизвестное значение пропускается.

## Проверить себя

1. Роль видит сделку и имя клиента в `contactName`, но `contact` равен null. Как так вышло?
   - Ответ: `contactName` проверяет только охват, а `contact` — ещё и право «контакты: смотреть». Второй случай — контакт в корзине: имя в списке остаётся, а `contact` пуст.
   - Строки: `apps/api/src/deals/board.ts:934-947`
2. Почему проверка права стоит перед запросом телефонов, а не при сборке строк?
   - Ответ: без права телефоны и email не попадают даже в память процесса, поэтому ошибка в сборке ответа не сможет их выдать. Заодно нет двух лишних запросов.
   - Строки: `apps/api/src/deals/board.ts:936-942`

## 7. Что нашёл review и что осталось

> VERIFIED
>
> Тикет crm-integrations-api/04, голова 229f24e5: отчёт исполнителя подтверждён.
> - 11 тестов include-contact.test.ts — 0; 279 тестов модулей deals, export, http, openapi зелёные (четыре файла повторены по одному: в общем прогоне были таймауты от нагрузки на машину).
> - Пять мутантов проверяющего красные: право, охват, корзина, порядок основного телефона, запрос на каждый контакт.
> - gate fast — 0, story-check — 0. Полное ревью — в комментарии MAX-REVIEW.
> CI: прогон 50906526982 на 229f24e5 — зелёный.
>
> Принятые отступления от тикета: код `INVALID_DEAL` вместо `INVALID_INPUT` (единый код сделок); контакт в корзине — `contact: null` (решено без владельца, на подтверждение).
>
> Could not verify: время ответа на большой базе не измерялось.
> Consider: none
> Noted: мелкие упрощения — в комментарии MAX-REVIEW.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 80318
