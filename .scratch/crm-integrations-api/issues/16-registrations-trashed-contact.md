# Регистрации: персональные данные контакта из корзины закрыты

Type: task
Status: done 2026-12-21T22:59Z
PR: #379
Branch: crm-integrations-api/16
Blocked by: 03
Source: ответ владельца 2026-12-21 «Да на оба» (передан сессией worfy master) на вопрос, закрыть ли в регистрациях персональные данные контакта, который лежит в корзине; находка расширенного ревью тикета 03 (PR #372)

Контакт удалили в корзину, а его регистрация осталась: без сделки или у живой сделки с другим основным контактом. Карточка такого контакта отвечает 404, а регистрация отдаёт его имя, телефон и email. Со списком за период (тикет 03) эти данные приходят всем списком, и удалённый человек может попасть в обзвон или выгрузку.

## Что сделать

1. Если контакт регистрации в корзине (`contact.deleted_at` не пуст), регистрация отдаётся, а персональные данные в ней пусты — так же, как у контакта вне охвата. Правило действует при любом охвате, у сессии и у ключа API.
2. Маршруты — все четыре: `GET /v1/registrations`, `GET /v1/registrations/{id}`, `GET /v1/deals/{id}/registrations`, `GET /v1/contacts/{id}/registrations`. Последний для контакта в корзине отвечает 404, как раньше.
3. Место правки — `visibleContacts` в `apps/api/src/registrations/registrations.ts`. Общий `contactScopePredicate` (`apps/api/src/contacts/scope.ts`) не менять: им пользуются корзина, слияние и история.
4. После восстановления контакта из корзины данные снова видны. В базе ничего не стирается.
5. Описания маршрутов в OpenAPI называют корзину среди причин, по которым поля пусты.

Закрываются поля:
- имя, телефон, email — решение владельца 2026-12-21;
- `phoneRaw`, `dialCode`, `pageUrl`, `referrer`, `extra`, `view.extra` — решено без владельца, подтверждено владельцем 2026-12-22: эти поля уже закрываются вместе с именем у контакта вне охвата, в них бывают те же телефон и email.

## Where in code

- `apps/api/src/registrations/registrations.ts`
- `apps/api/src/registrations/openapi.ts` — описания
- `apps/api/src/registrations/trashed-contact.test.ts` — новое

## Done when

- [ ] Тест на embedded PostgreSQL ключом и сессией с охватом «все»: контакт в корзине, регистрация без сделки и регистрация живой сделки — в списке за период и по id регистрация есть, все девять полей пусты (`extra` — `{}`), в тексте ответа нет имени, телефона и email.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/registrations/trashed-contact.test.ts` exit 0 · mac - · bcf5b49883fc2b0dbc2860b8f6b23c0205f5d613
  - evidence: review pass · PR #379 · - - · 652f65976212b72fcd3d42ce7a0770b0a15f148c
- [ ] Тест: то же в `GET /v1/deals/{id}/registrations`; `GET /v1/contacts/{id}/registrations` контакта в корзине — 404.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/registrations/trashed-contact.test.ts` exit 0 · mac - · bcf5b49883fc2b0dbc2860b8f6b23c0205f5d613
  - evidence: review pass · PR #379 · - - · 652f65976212b72fcd3d42ce7a0770b0a15f148c
- [ ] Тест: на одной странице регистрация обычного контакта отдаёт данные, контакта в корзине — нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/registrations/trashed-contact.test.ts` exit 0 · mac - · bcf5b49883fc2b0dbc2860b8f6b23c0205f5d613
  - evidence: review pass · PR #379 · - - · 652f65976212b72fcd3d42ce7a0770b0a15f148c
- [ ] Тест: после восстановления контакта данные снова видны.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/registrations/trashed-contact.test.ts` exit 0 · mac - · bcf5b49883fc2b0dbc2860b8f6b23c0205f5d613
  - evidence: review pass · PR #379 · - - · 652f65976212b72fcd3d42ce7a0770b0a15f148c
- [ ] Прежние тесты модуля `registrations` проходят; если в них ждали данные контакта из корзины, изменённое ожидание названо в «Результате».
  - evidence: test-run pass · `pnpm vitest run apps/api/src/registrations/registrations.test.ts`, `pnpm vitest run apps/api/src/registrations/period.test.ts` exit 0 · mac - · bcf5b49883fc2b0dbc2860b8f6b23c0205f5d613
  - evidence: review pass · PR #379 · - - · 652f65976212b72fcd3d42ce7a0770b0a15f148c
- [ ] `GET /v1/openapi.json` называет корзину в описаниях маршрутов.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/registrations/trashed-contact.test.ts` exit 0 · mac - · bcf5b49883fc2b0dbc2860b8f6b23c0205f5d613
  - evidence: review pass · PR #379 · - - · 652f65976212b72fcd3d42ce7a0770b0a15f148c
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/50917967713 · ci - · 652f65976212b72fcd3d42ce7a0770b0a15f148c

Проверка: линза безопасности (`security`) — персональные данные удалённых людей.

## Результат

**Сделано.** Если контакт регистрации в корзине, регистрация отдаётся, а девять полей пусты: `name`, `phone`, `phoneRaw`, `dialCode`, `email`, `pageUrl`, `referrer` и `view.extra` — null, `extra` — `{}`. Так у сессии и у ключа, при охвате контактов «все» и «свои». `GET /v1/contacts/{id}/registrations` такого контакта по-прежнему отвечает 404.

- Правка — одно условие `deleted_at is null` в `visibleContacts` (`apps/api/src/registrations/registrations.ts`). Это тот же запрос, который и раньше искал видимые контакты страницы: запросов к базе не прибавилось. `apps/api/src/contacts/scope.ts` не менялся.
- В базе ничего не стирается: после восстановления контакта ответ совпадает с ответом до удаления.
- Описания всех четырёх маршрутов в OpenAPI и описания полей называют корзину. Описание списка сделки раньше о пустых персональных данных не говорило вовсе, теперь говорит.
- Прежние тесты модуля прошли без изменений: данных контакта из корзины в них не ждали.

**Решение владельца 2026-12-21:** закрыты имя, телефон и email.

**Решено без владельца, подтверждено владельцем 2026-12-22 («Да, принять все»):** вместе с ними закрыты `phoneRaw`, `dialCode`, `pageUrl`, `referrer`, `extra` и `view.extra`. Они уже закрывались у контакта вне охвата, в них бывают те же телефон и email.

**Контакт, слитый с другим** (поведение тикет не менял). Слияние переносит регистрации к оставшемуся контакту, и их данные видны по нему. Теперь, если в корзину уходит оставшийся, закрываются и перешедшие к нему регистрации. Если бы строка осталась у самого слитого контакта, её данные были бы закрыты при любом охвате и до этого тикета: слитых отсекает `contactScopePredicate`. Оба случая есть в `trashed-contact.test.ts`.

**Можно ли угадать закрытые данные через список регистраций — нет.** Параметры `GET /v1/registrations` — только `from`, `to`, `source`, `limit` и `cursor`. Поиска и фильтра по персональным полям нет, неизвестные параметры (`search`, `q`, `email`, `name`, `filter`) выдачу не меняют (проверено запросами).

**Замечено вне тикета, не исправлено:**

- **Адрес страницы можно подобрать фильтром сделок.** Условие `registration.pageUrl` в `GET /v1/deals` по-прежнему проверяет регистрации контакта из корзины. Проверено на тестовой базе: `contains "email=olena@example"` находит живую сделку, `contains "email=petro@example"` — нет, ключом и сессией. Так по частям восстанавливаются email и телефон из строки запроса. Причина — `registrationContactScopeSql` в `apps/api/src/filters/compile.ts`: она повторяет правило `visibleContacts`, но корзину не учитывает. Нужен отдельный тикет.
- **Имя может остаться в `dealTitle`.** Приём называет новую сделку «имя · форма» (`dealTitle` в `apps/api/src/intake/process.ts`). Если у такой сделки сменили основной контакт, а прежний ушёл в корзину, его имя (а если форма пришла без имени — телефон или email, `process.ts:65`, `:203`) видно в названии сделки, в том числе в поле `dealTitle` регистрации. Название — данные сделки, у контакта вне охвата оно тоже не скрывается.
