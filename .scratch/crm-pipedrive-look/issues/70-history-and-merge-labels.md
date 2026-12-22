# История и слияние: подписи вместо технических имён, лишний запрос в «Дублях»

Type: task
Status: done 2026-12-22T16:19Z
PR: #402
Blocked by: —
Source: проверка готовности MVP 2026-12-22 (`.scratch/crm-build/mvp-checklist.md`, № 3 (предложено считать блокирующим запуск), 6, 7, 11); заведён по поручению управляющей сессии, владелец ещё не разбирал

В истории проигранной сделки видны `lostComment` и `lostReasonText`. В окне слияния сделок и контактов вместо названия поля стоит его код. В истории контакта смена организации показана как «інша організація». После слияния в «Дублях» страница повторно запрашивает предпросмотр и получает 404.

## Что сделать

1. `lostComment` и `lostReasonText` в ленте сделки — с подписями на языке интерфейса. Проверить остальные поля, которые API пишет в историю сделки, контакта и организации: ни одно не выводится техническим именем.
2. Окно слияния: название поля из настроек проекта; код — только если поля больше нет.
3. Смена организации контакта: название организации, если она видна пользователю; иначе прежний нейтральный текст.
4. «Дублі»: после слияния предпросмотр объединённой пары не запрашивается. Замечено один раз: сначала воспроизвести тестом.

## Where in code

- `apps/web/src/routes/deals/$dealId/deal-changes.tsx`, `apps/web/src/components/timeline/timeline.tsx`
- `apps/web/src/routes/deals/$dealId/merge/merge-deal-dialog.tsx`, `apps/web/src/routes/contacts/merge/merge-dialog.tsx`
- `apps/web/src/routes/duplicates/duplicates-page.tsx`
- словари `uk` и `ru`

## Done when

- [ ] Тест ленты: у проигрыша с причиной и комментарием подписи есть, технических имён нет.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-changes.test.tsx --testTimeout 60000` exit 0 · mac - · 7029e0e6ddd99174e4cf3da128aca23b2d17ce68
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-changes.test.tsx --maxWorkers 1 --testTimeout 60000`, то же для `apps/web/src/components/timeline/timeline.test.tsx` exit 0 · mac - · fa1653c11ae7f8f7878095d3ed16894f2a07b665
  - evidence: review pass · PR #402 · - - · 63c4c69e4ad8b514c40f44e838399c0f35271bde
- [ ] Тест окна слияния: показано название своего поля.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx --testTimeout 60000`, то же для `apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx` exit 0 · mac - · 7029e0e6ddd99174e4cf3da128aca23b2d17ce68
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/contacts/$contactId/contact-card-page.test.tsx --maxWorkers 1 --testTimeout 60000` exit 0 · mac - · fa1653c11ae7f8f7878095d3ed16894f2a07b665
  - evidence: review pass · PR #402 · - - · 63c4c69e4ad8b514c40f44e838399c0f35271bde
- [ ] Тест «Дублів»: после слияния нет запроса с ответом 404.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/duplicates/duplicates-page.test.tsx --testTimeout 60000` exit 0 · mac - · 7029e0e6ddd99174e4cf3da128aca23b2d17ce68
  - evidence: review pass · PR #402 · - - · 63c4c69e4ad8b514c40f44e838399c0f35271bde
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/51104056943 · ci - · 63c4c69e4ad8b514c40f44e838399c0f35271bde

Проверка: линза правильности (`correctness`), по скриншотам — вид.

## Результат

Поля, которые API пишет в историю (`change_log`), сверены по коду `apps/api/src` с подписями ленты:

- Сделка, 23 поля: списки `LOGGED_FIELDS` (`deals/store.ts`), `products`, `labels`, `mergedDealId`, `mergedIntoId`, `notDuplicateOf`; перенос истории Pipedrive берёт те же имена. Без подписи были три: `lostReasonText`, `lostComment` и `notDuplicateOf` (его пишет «Не дубль» на экране «Дублі»). Теперь «Інша причина програшу», «Коментар до програшу» и «Не дубль угоди: — → інша угода».
- Контакт и организация: без подписи было `ownerId`. Теперь «Власник» с именем участника проекта. Имя — из того же списка участников, что у «Власника» в шапке; список закрыт или человека в нём нет — «інший менеджер».
- Будущее поле: `apps/web/src/test/api-history-fields.ts` собирает имена полей из исходников API, и тесты ленты требуют подпись для каждого. Новое поле в `LOGGED_FIELDS` или в строке `recordChanges` без подписи роняет тест. Разбор не теряет поля молча: пустой список, `...` внутри него, файл из списка пишущих историю без вызовов `recordChanges` и пропавшее обязательное поле (`products`, `labels`, `mergedDealId` и другие) — ошибка теста. Не увидит он поле, имя которого собрано на ходу, и новый файл, который пишет историю другой функцией. Незнакомое поле лента по-прежнему выводит как есть: прежний тест этого требует. Технических полей, которые лента скрывает намеренно, изменение не открывает: сервер не менялся.

Остальное:

- Окна «Об'єднати…» сделок и контактов: название своего поля — из описаний полей проекта, вместе с архивными; код — если описания нет (поле удалено) или список полей не загрузился. У контакта подписано и поле «Власник»: вместо него стоял код `ownerId`.
- Смена организации контакта: название берётся запросом `GET /v1/organizations/:id` с правами того, кто смотрит. Организация в корзине или удалённая (404), закрытая (403) — прежнее «інша організація». Без права «організації: бачити» запроса нет. Название берётся только из ответа, полученного этим экраном: пока ответа нет и после отказа повторного запроса стоит «інша організація», даже если в кэше лежит прежнее название (выход из учётной записи кэш не чистит). API не менялся. На удалённую организацию из истории браузер получает 404 — признака «удалена» в истории нет.
- «Дублі»: лишний запрос воспроизведён тестом (после слияния двух пар предпросмотров было 4 вместо 2) и происходил после каждого слияния: окно сбрасывало кэш всего экрана вместе с предпросмотром слитой пары. Теперь после слияния, отката и закрытия окна предпросмотр не запрашивается; если не слита ни одна пара (отказ сервера), перечитывается, как раньше.

Файлы вне списка тикета: `contact-card-page.tsx` и новый `contact-changes.tsx` (название организации), `organization-card-page.tsx` (имя вошедшего для «Власника»), новый `components/merge/custom-field-name.ts` (общий для двух окон).

Замечено рядом, не исправлено: итог «Скасувати об'єднання» (`components/merge/undo-merge.tsx`, `routes/contacts/merge/undo-merge.tsx`) всё ещё называет своё поле кодом, а владельца контакта — `ownerId`.
