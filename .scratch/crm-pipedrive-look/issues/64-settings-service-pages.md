# Настройки воронок и меток, дубли, личные настройки, плитки настроек — выравнивание и сетки

Type: task
Status: done 2026-12-07T02:01Z
PR: #270
Branch: crm-pipedrive-look/64
Blocked by: —
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 17, 24; скриншоты `17b-settings-pipelines`, `17c-settings-labels`, `19-duplicates`, `16b-personal-settings`, `17-settings-main`, `23-manager-settings` в `/Users/Bogdan/projects/alpi-crm-screens/all/`). Экранов Pipedrive у этих страниц в описи нет — раскладка по дизайн-системе `docs/design/actum-design-system.md`.

## Что сделать

Настройки воронок и меток (п. 17): флажок и «Зберегти» на 15 px выше полей; в строках этапов поле «Неактивна (днів)» с подписью ниже остальных контролов; «Видалити етап» уходит отдельной строкой; выключенные стрелки без рамки, активные в круге; поле «Нова мітка» шириной 170 px против 490 px в списке.

1. Этапы воронки — таблица с одной строкой заголовков вместо подписи у каждого поля; строки `align-items: center`, контролы 32 px, «Видалити» — иконкой в конце строки.
2. Выключенные стрелки порядка — с той же рамкой и `opacity: .4`.
3. «Нова мітка» — по сетке строки списка меток; список меток — в карточке.

Служебные страницы (п. 24): карточки дублей прозрачные; «Не дубль» стоит в 1250 px от своей пары, неясно, к какой паре относится «Об'єднати»; селекты личных настроек шириной 536 px под значения вроде «24 години»; подписи «Ім'я» и «Email» на 1–2 px выше значений; плитки настроек занимают 960 из 1356 px.

4. Дубли: карточка пары — фон поверхности, padding 16 px; «Не дубль» и «Об'єднати» — в строке своей пары.
5. Личные настройки: селектам `max-width: 320px`; парам подпись — значение `align-items: baseline`.
6. Главная настроек: плитки `repeat(auto-fill, minmax(260px, 1fr))` (или 3 колонки) с иконкой и описанием.

## Where in code

- `apps/web/src/routes/settings/pipelines-page.tsx`, `apps/web/src/routes/settings/directory.css` (классы `directory__*`; их же берут другие страницы справочников — проверить их скриншоты)
- `apps/web/src/routes/settings/labels-page.tsx`, `labels.css`
- `apps/web/src/routes/duplicates/duplicates-page.tsx`, `duplicates.css`
- `apps/web/src/routes/profile/profile-page.tsx`, `profile.css`
- `apps/web/src/routes/settings/settings-page.tsx`, `settings.css`
- `apps/web/src/locales/{uk,ru}/settings.json`, `duplicates.json` (если меняются подписи)
- тесты рядом

## Done when

- [ ] Тест воронок: у таблицы этапов одна строка заголовков, у полей строк доступные имена (подпись не потеряна при переносе в заголовок); «Видалити етап» — кнопка с доступным именем.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/pipelines-page.test.tsx` exit 0 · mac - · b3baa090e3aa6914ec61ea6aa1dea2ec2c68ff2f
  - evidence: review pass · PR #270 · - - · c2d6c12a1dc618d311e47d7d8db995de5382fdd8
- [ ] Тест дублей: «Не дубль» и «Об'єднати» внутри своей пары (в пределах её элемента).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/duplicates/duplicates-page.test.tsx` exit 0 · mac - · b3baa090e3aa6914ec61ea6aa1dea2ec2c68ff2f
  - evidence: review pass · PR #270 · - - · c2d6c12a1dc618d311e47d7d8db995de5382fdd8
- [ ] Скриншоты светлой и тёмной темы 1440 px и 390 px: воронки, метки, дубли, личные настройки, главная настроек; плюс другие страницы на `directory.css` — без поломок.
- [ ] Проверка axe без нарушений.
  - evidence: test-run pass · `pnpm vitest run` pipelines-page, duplicates-page, labels-page tests (axe) exit 0 · mac - · b3baa090e3aa6914ec61ea6aa1dea2ec2c68ff2f
  - evidence: review pass · PR #270 · - - · c2d6c12a1dc618d311e47d7d8db995de5382fdd8
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · b3baa090e3aa6914ec61ea6aa1dea2ec2c68ff2f
  - evidence: review pass · PR #270 · - - · c2d6c12a1dc618d311e47d7d8db995de5382fdd8
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47728970152 · ci - · c2d6c12a1dc618d311e47d7d8db995de5382fdd8

## Результат
