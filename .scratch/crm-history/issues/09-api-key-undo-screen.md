# «Скасувати зміни за період…» на экране ключей API

Type: task
Status: done 2026-12-02T10:42Z
PR: #71
Branch: crm-history/09
Blocked by: 05, 07
Source: .scratch/crm-build/issues/15-history-undo-epic-scope.md (Ответы владельца (2026-12-02), пункты 4, 5, 11); .scratch/crm-history/spec.md («Экраны»)

## Что сделать

На экране ключей API (`apps/web/src/routes/settings/api-keys-page.tsx`) у каждого ключа, в том числе отозванного, — «Скасувати зміни за період…». Кнопка только у администратора проекта (пункт 4).

- Окно: выбор «з — по» (дата и время; начало — не раньше 30 дней назад; по умолчанию — последний час), затем предпросмотр, подтверждение, прогресс и отчёт — общий компонент окна отката тикета 07 через `POST /api/v1/api-keys/:id/undo/preview` и `/undo` (тикет 05).
- Отчёт показывает и раздел слияний ключа со ссылкой на «Скасувати об'єднання» (пункт 12), и «не відкочується» для правок заметок.
- Отозванный ключ — с той же кнопкой: ошибку автоматизации часто находят, уже отозвав ключ.
- Тексты — uk и ru; работает на 375 px.

## Where in code

- `apps/web/src/routes/settings/api-keys-page.tsx` — кнопка и окно периода
- `apps/web/src/routes/settings/api-keys-api.ts` — запросы предпросмотра и запуска
- `apps/web/src/routes/settings/fake-api-keys-api.ts` — поддельный клиент для тестов
- `apps/web/src/routes/settings/api-keys.css` — вид окна периода
- `apps/web/src/routes/settings/api-keys-page.test.tsx` — тесты экрана
- `apps/web/src/locales/{uk,ru}/settings.json` — тексты кнопки и окна
- `apps/web/src/routes/settings/history/undo-dialog.tsx`, `history-api.tsx`, `fake-history-api.ts` — общее окно отката тикета 07: строки раздела слияний не идут в списки отчёта, свой раздел отчёта — пропсом `reportSection`; подставной клиент не считает строки слияний, как API

## Done when

- [ ] Тест экрана: администратор выбирает период, видит предпросмотр, запускает и видит отчёт с вернувшимися, пропущенными и разделом слияний.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/api-keys-page.test.tsx apps/web/src/routes/settings/history` exit 0 · mac - · a49f0fe86a74be755a1f3b57c0605db4a19ed674
  - evidence: review pass · PR #71 · - - · fc7c93f95eb87bee0b156bb0637a36c854a442e8
- [ ] Тест: не-администратор кнопки не видит; начало периода раньше 30 дней выбрать нельзя.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/api-keys-page.test.tsx apps/web/src/routes/settings/history` exit 0 · mac - · a49f0fe86a74be755a1f3b57c0605db4a19ed674
  - evidence: review pass · PR #71 · - - · fc7c93f95eb87bee0b156bb0637a36c854a442e8
- [ ] Тексты uk и ru; окно работает на 375 px.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/api-keys-page.test.tsx` exit 0 (тексты uk во всех тестах, ru — тест «отказ предпросмотра… тексты на русском») · mac - · c0290d1b4745c149950b585b966d8e8dbbd3ef0f
  - evidence: test-run pass · `node impl-09/shots/run.mjs` (Playwright, сборка ветки, стенд e2e/support/stack-process.ts, 375x812: окно периода, предпросмотр, отчёт с разделом слияний — страница и окно не шире экрана) exit 0 · mac dev · c0290d1b4745c149950b585b966d8e8dbbd3ef0f
  - evidence: review pass · PR #71 · - - · fc7c93f95eb87bee0b156bb0637a36c854a442e8
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 (1540 тестов в 115 файлах) · mac - · c0290d1b4745c149950b585b966d8e8dbbd3ef0f
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46850670317 · ci - · fc7c93f95eb87bee0b156bb0637a36c854a442e8

Проверка: нужна линза безопасности (`security`) — кнопка удаления данных только администратору.

## Результат

Решено без владельца — подтвердить:

- Администратор ли пользователь, экран узнаёт тремя запросами (`isAdmin` в `api-keys-api.ts`): свой id — `GET /project/access`, своя роль — `GET /members`, её признак `isAdmin` — `GET /roles`. Признака «администратор» в `GET /project/access` нет, а менять API тикет не разрешает. Оба списка требуют права «пользователи и роли», которое у администратора есть всегда, поэтому 403 значит «не администратор». Кнопку прячет экран; запрос всё равно проверяет сервер (403 `UNDO_FORBIDDEN`, тикет 05). Проще было бы отдавать `isAdmin` в `GET /project/access` — это правка API и `ProjectAccess` вне trail.
- Предпросмотр делает окно периода, а не общее окно отката: отказ (`NOTHING_TO_UNDO`, `UNDO_TOO_LARGE`, `UNDO_EXPIRED`, `UNDO_FORBIDDEN`) показывается текстами экрана ключей, и период можно поправить, не закрывая окно. Тексты отказов общего окна (`history.json`) написаны для массовой операции и не входят в trail. Общее окно открывается уже с посчитанным предпросмотром.
- По умолчанию период — последний час: «з» — минута час назад, «по» — следующая целая минута. Начало раньше 30 дней (`UNDO_WINDOW_DAYS`) экран не отправляет; срок считается на момент нажатия «Переглянути».
- Раздел слияний — строки отчёта с видом `merge`. У каждой строки — «Скасувати об'єднання» с подтверждением в строке, общий `POST /v1/merges/:id/undo`. Вид слитых записей (контакт или сделка) строка отчёта не передаёт, поэтому ссылки на карточку нет — только начала id слияния и оставшейся записи. Общее окно отката не показывает строки `merge` в списках «вернули / пропустили» ни для какого отката.
- Правка заметки ключом в отчёте — строка «Нотатка … — Не скасовується»: текст причины `NOT_UNDOABLE` из общего окна тикета 07.
