# Список сделок: телефон, email и адрес страницы контакта из корзины закрыты

Type: task
Status: done 2026-12-22T01:12Z
PR: #387
Branch: crm-integrations-api/17
Blocked by: 16
Source: ответ владельца 2026-12-22 «Да, принять все» (передан сессией worfy master) на вопросы 1 и 4 отчёта по волне 1 эпика; находки проверки тикетов 04 и 16 (PR #374, #379)

Контакт удалили в корзину, а сделка с ним осталась живой. Колонки «телефон» и «email» списка сделок по-прежнему показывают его данные. Фильтр по адресу страницы регистрации находит сделку по части адреса, а в адресе бывают email и телефон: их можно подобрать по частям. Регистрации эти данные уже закрывают (тикет 16).

## Что сделать

1. **Колонки** `contact.phone` и `contact.email` (`GET /v1/deals?columns=…`, свойства `contactPhone` и `contactEmail`): у контакта в корзине — `null`, при любом охвате, у сессии и у ключа API.
2. **Фильтр** `registration.pageUrl`: регистрация контакта в корзине условию не подходит, как регистрация контакта вне охвата. Тот же код обслуживает `deal.registration.pageUrl` в фильтрах контактов и организаций. Правило должно совпасть с `visibleContacts` в `apps/api/src/registrations/registrations.ts`.
3. **Другие места того же списка.** Проверить, не отдаёт ли список сделок телефон и email контакта из корзины иначе: выгрузка CSV, канбан, условия фильтра `contact.phone` и `contact.email` (подбор по частям), поиск, сортировка. Найденное с телефоном и email закрыть здесь же. Найденное с другими данными контакта (имя, пользовательские поля) не менять, а назвать в «Результате».
4. После восстановления контакта данные снова видны. В базе ничего не стирается.
5. Общий `contactScopePredicate` (`apps/api/src/contacts/scope.ts`) не менять: им пользуются корзина, слияние и история. Число запросов к базе на страницу списка не растёт.
6. Описания `contactPhone` и `contactEmail` в OpenAPI называют корзину среди причин `null`; комментарии у правила в `compile.ts` верны.

## Where in code

- `apps/api/src/filters/compile.ts`
- `apps/api/src/deals/board.ts`
- `apps/api/src/deals/openapi.ts` — описания
- `apps/api/src/export/**` — если выгрузка берёт данные не через `board.ts`
- `apps/api/src/deals/trashed-contact-columns.test.ts` — новое
- `apps/api/src/filters/trashed-contact.test.ts` — новое

## Done when

- [ ] Тест на embedded PostgreSQL сессией и ключом с охватом «все»: живая сделка, основной контакт в корзине — `contactPhone` и `contactEmail` равны `null`, в тексте ответа нет телефона и email; у соседней сделки с обычным контактом данные есть.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/trashed-contact-columns.test.ts` exit 0 · mac - · f0930b42bd83c9f10e04b60f7b2ed64f39ce255b
  - evidence: review pass · PR #387 · - - · e4710ac80b306feb9642954fe88eb6532b2ca632
- [ ] Тест: выгрузка списка сделок не отдаёт телефон и email контакта из корзины; на колонки `contact.phone` и `contact.email` отвечает 400, как раньше.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/trashed-contact-columns.test.ts` exit 0 · mac - · f0930b42bd83c9f10e04b60f7b2ed64f39ce255b
  - evidence: review pass · PR #387 · - - · e4710ac80b306feb9642954fe88eb6532b2ca632
- [ ] Тест: `registration.pageUrl contains …` не находит сделку по регистрации контакта из корзины; то же для `deal.registration.pageUrl` в фильтре контактов или организаций.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/trashed-contact.test.ts` exit 0 · mac - · f0930b42bd83c9f10e04b60f7b2ed64f39ce255b
  - evidence: review pass · PR #387 · - - · e4710ac80b306feb9642954fe88eb6532b2ca632
- [ ] Тест: условия `contact.phone` и `contact.email` не находят сделку по данным контакта из корзины.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/trashed-contact.test.ts` exit 0 · mac - · f0930b42bd83c9f10e04b60f7b2ed64f39ce255b
  - evidence: review pass · PR #387 · - - · e4710ac80b306feb9642954fe88eb6532b2ca632
- [ ] Тест: после восстановления контакта колонки и фильтры снова работают.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/deals/trashed-contact-columns.test.ts`, `pnpm vitest run apps/api/src/filters/trashed-contact.test.ts` exit 0 · mac - · f0930b42bd83c9f10e04b60f7b2ed64f39ce255b
  - evidence: review pass · PR #387 · - - · e4710ac80b306feb9642954fe88eb6532b2ca632
- [ ] Прежние тесты модулей `deals`, `filters`, `export` проходят; изменённое ожидание названо в «Результате».
  - evidence: test-run pass · `pnpm vitest run <file>` по одному файлу: 18 файлов apps/api/src/deals, 11 файлов apps/api/src/filters, exit 0 · mac - · f0930b42bd83c9f10e04b60f7b2ed64f39ce255b
  - evidence: review pass · PR #387 · - - · e4710ac80b306feb9642954fe88eb6532b2ca632
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/50938213964 · ci - · e4710ac80b306feb9642954fe88eb6532b2ca632

Проверка: линза безопасности (`security`) — персональные данные удалённых людей.

## Результат

**Сделано.**

- **Колонки.** `contactPhone` и `contactEmail` в `GET /v1/deals?columns=…` равны null, если основной контакт сделки в корзине: у сессии и у ключа, при охвате контактов «все» и «свои», в списке и в канбане (`view=kanban`). Признак корзины уже читался тем же запросом для `include=contact`, новых запросов к базе нет (`apps/api/src/deals/board.ts`, `relatedOf`).
- **Адрес страницы.** `registration.pageUrl` не проверяет регистрации контакта из корзины. То же у `deal.registration.pageUrl` в фильтрах контактов и организаций: код общий. Условие стоит в `registrationContactScopeSql` (`apps/api/src/filters/compile.ts`) и совпадает с `visibleContacts` регистраций. `contactScopeSql` и `contactScopePredicate` не менялись.
- **«Порожньо» и «не …» у адреса страницы** ведут себя как у контакта вне охвата. «Порожньо» находит сделку, если открытых адресов у неё нет, и закрытый адрес не отличается от пустого. «Не дорівнює» и «не містить» её не находят.
- После восстановления контакта колонки и фильтры работают как до удаления. В базе ничего не стирается.
- OpenAPI называет корзину среди причин null у обоих полей.
- Ожидания прежних тестов не менялись.

**Расхождения тикета с кодом.**

- **Колонок телефона и email у выгрузки нет.** `GET /v1/deals/export.csv?columns=contact.phone` отвечает 400: так решено в тикете crm-pipedrive-look/16 (`readColumns`, `apps/api/src/export/csv.ts`). Это прежнее поведение, тикет его не менял. Пункт 2 «Done when» сначала ждал пустых ячеек, оркестратор исправил его формулировку. Тест проверяет, что обе колонки получают 400, а в файле с колонками по умолчанию телефона и email контакта из корзины нет.
- **Условий `contact.phone` и `contact.email` в фильтре нет**, такой фильтр отвечает 400. Подбирать можно было бы только через свои поля контакта типа «телефон» и «email» (`contact.custom.<код>`), но условия `contact.*` не смотрели контакт из корзины и раньше. Такая сделка не подходит ни одному оператору, и «порожньо», и «не дорівнює» тоже, как сделка с контактом вне охвата. Код не менялся, поведение закреплено тестом.

**Проверено и закрытия не требует.** Поиска по тексту у списка сделок нет, а общий поиск (`apps/api/src/search/search.ts`) контакты из корзины не находит. Сортировки по телефону и email нет. Колонки контакта в списке задач (`apps/api/src/tasks/list.ts`) корзину уже учитывают.

**Осталось открытым: другие данные контакта из корзины.** Владелец их не разбирал, поведение не менялось:

- имя: `contactName` в списке, канбане и выгрузке, сортировка `contact`. **У контакта без имени это его телефон или email:** если заявка пришла без имени, приём заявок записывает в имя телефон, а без телефона — email (`keyName`, `apps/api/src/intake/process.ts`). Поэтому у такого контакта из корзины телефон или email по-прежнему видны через имя;
- свои поля контакта: колонки `contact.custom.<код>` (`contactCustom`). Среди них бывают поля типа «телефон» и «email», и их значения список по-прежнему показывает;
- название сделки (`title`): в старых сделках от приёма заявок в нём бывает телефон или email контакта. Новые сделки закрывает тикет 18, старые не трогаем (решение владельца 2026-12-22).

Попутно поправлена строка в `docs/adr/0007-otnositelnye-daty-v-filtrakh.md`.

**Вопрос владельцу:** закрывать ли у контакта из корзины имя (хотя бы когда вместо него телефон или email) и свои поля типа «телефон» и «email»?
