# Окна и боковые панели: кнопки сохранения всегда видны, подвал прилипает к низу

Type: task
Status: done 2026-12-07T02:01Z
PR: #267
Branch: crm-pipedrive-look/49
Blocked by: —
Source: отчёт о проверке вёрстки `/Users/Bogdan/projects/alpi-crm-screens/layout-fixes-2026-12-06.md` (п. 13; скриншоты `05-filter-editor`, `07-lost-dialog`, `08-new-deal-dialog`, `15-add-task-form`, `21-column-settings` в `/Users/Bogdan/projects/alpi-crm-screens/all/`), снят с main `cabf0c3b`; самый срочный пункт отчёта — без кнопок сохранения окно нельзя закончить

## Что сделать

Сейчас `.ui-dialog` (`apps/web/src/ui/ui.css:470`) прокручивается целиком (`overflow: auto`, `max-height: 84vh`), поэтому подвал уезжает вместе с телом: в «Новій угоді» и «Додати задачу» кнопок сохранения не видно, признака прокрутки нет; в панели фильтра кнопки едут с содержимым, ниже — пустота.

1. Окно — колонка: `max-height: calc(100vh - 48px)`, `display: flex; flex-direction: column`. Прокручивается только тело (`.ui-dialog__body`, `overflow: auto`); подвал (`.ui-dialog__foot`) всегда внизу окна, с разделителем сверху. Боковая панель (`.ui-dialog--side`) — так же: подвал прижат к низу экрана.
2. Окна, у которых кнопки внутри тела, а не в `footer` компонента `Dialog`, переносят их в `footer`: форма задачи (`task-form.tsx`, окно `task-dialog.tsx`), «Нова угода», редактор фильтра.
3. Подвал: «Скасувати» — вторичная кнопка, основное действие — с заливкой, высота 36 px, промежуток 8 px. «Попередній перегляд» в редакторе фильтра — ссылка слева в подвале, а не третья кнопка ряда.
4. Шапка окна: `align-items: center` (сейчас `flex-start`, крестик на 4 px выше центра заголовка), крестик нейтрально-серый во всех окнах (в `15-add-task-form` он фиолетовый).
5. Окно «Позначити як програну»: после тикета 24 (слит в `6047dd12`, позже снимка отчёта) «Скасувати» уже вторичная (`lost-dialog.tsx:109`). Остаётся главная кнопка: красная с заливкой, как в Pipedrive (`docs/research/pipedrive-screens.md` §3.5) и spec («Окно „Програно“»). Сейчас вариант `danger` — красная обводка без заливки (`ui.css:83`), и он же стоит на кнопках удаления в других окнах; новый вид — отдельный вариант (например `danger-solid`) или замена у всех — решить по дизайн-системе `docs/design/actum-design-system.md` и записать в «Результат».
6. «Налаштування стовпців» (`21-column-settings`: нет «Скасувати», флажки читаются зигзагом) здесь не правится: это окно заменяет панель тикета 15 со «Скасувати» и списком колонок. Пункт 1 этого тикета действует и на новую панель, если она — `Dialog`.

Экран Pipedrive: окна §3.5 «Проиграно» и §5.3 «Schedule an activity» (подвал «Отмена» и зелёная «Сохранить»).

## Where in code

- `apps/web/src/ui/ui.css` (`.ui-dialog`, `.ui-dialog__head`, `__body`, `__foot`, `.ui-button--danger`), `apps/web/src/ui/dialog.tsx`, `apps/web/src/ui/button.tsx`
- `apps/web/src/components/task-form/task-form.tsx`, `task-form.css`, `task-dialog.tsx`
- `apps/web/src/routes/deals/new-deal-dialog.tsx`
- `apps/web/src/routes/deals/list/filter-editor.tsx` (кнопки и «Попередній перегляд»; логику предпросмотра правит тикет 48, п. 1 — при конфликте брать его версию)
- `apps/web/src/routes/deals/lost-dialog.tsx`
- тесты рядом (`ui/dialog.test.tsx`)

## Done when

- [ ] Тест `Dialog`: подвал вне прокручиваемого тела; при высоком теле кнопки подвала в пределах окна (проверка разметки и классов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/ui/dialog.test.tsx` exit 0 (40 tests) · mac - · e78d9ffdff5f6af9a5b9d762eb1f2fd8785a4c96
  - evidence: review pass · PR #267 · - - · 8290c7f728d6895284d938c456facbc813d91d24
- [ ] Скриншоты светлой и тёмной темы 1440 px × 800 px и 390 px: «Нова угода», «Додати задачу», редактор фильтра, «Позначити як програну» — кнопки сохранения видны без прокрутки, тело прокручивается.
- [ ] Проверка axe без нарушений на окнах выше.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/task-form apps/web/src/routes/deals/list/filter-editor.test.tsx apps/web/src/routes/deals/lost-dialog.test.tsx apps/web/src/routes/deals/new-deal-dialog.test.tsx` exit 0 (axe-core в happy-dom, без правила контраста) · mac - · e78d9ffdff5f6af9a5b9d762eb1f2fd8785a4c96
  - evidence: review pass · PR #267 · - - · 8290c7f728d6895284d938c456facbc813d91d24
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47729483476 · ci - · 8290c7f728d6895284d938c456facbc813d91d24

## Результат

- Окно (`.ui-dialog[open]`) — колонка `display: flex; flex-direction: column`, `max-height: calc(100dvh - 48px)`, само не прокручивается (`overflow: hidden`); прокручивается только `.ui-dialog__body` (`flex: 1 1 auto; min-height: 0; overflow: auto`), шапка и подвал `flex: none`. `display` задан только открытому окну: у закрытого `<dialog>` он перебил бы `display: none` браузера. Высота — `dvh`, а не `vh`: на телефоне `100vh` выше видимой части экрана, и подвал ушёл бы под панель браузера; по той же причине боковая панель — `height: 100dvh`. Окно стоит по центру (`margin: auto`) вместо прежнего отступа 10vh сверху: с отступом 10vh высокое окно в `100dvh - 48px` вышло бы за нижний край.
- Подвал `.ui-dialog__foot` всегда на странице, пустой скрыт правилом `:empty`. Новый `DialogActions` (`ui/dialog.tsx`) переносит кнопки формы из тела в подвал окна порталом; вне окна (вкладка «Задача» ленты) кнопки остаются в форме. Кнопке отправки вне `<form>` нужен атрибут `form`.
- Форма задачи: в окне «Додати задачу» / «Змінити задачу» и «Запланувати наступну задачу» — «Скасувати» (вторичная) и «Зберегти» (основная) обычной высоты 36 px в подвале; во вкладке ленты — как было, маленькие в форме.
- «Нова угода»: кнопки уже стояли в `footer` (вторичная «Скасувати» и основная «Створити угоду»), правки компонента не понадобилось — их скрывала прокрутка всего окна, её убрала раскладка.
- Редактор фильтра: «Попередній перегляд» — тихая кнопка-ссылка слева в подвале (`.ui-dialog__foot-start`, `margin-right: auto`), результат перегляда — в теле панели.
- Шапка окна `align-items: center`; крестик — класс `.ui-dialog__close`, цвет `--ink-3`, при наведении `--ink` на `--hover` без подчёркивания, во всех окнах.
- Красная кнопка «Позначити як програну»: отдельный вариант `danger-solid` (заливка `--danger`, текст `--danger-ink`), а не замена `danger` у всех. Причина: дизайн-система Actum (`docs/design/actum-design-system.md`, `--danger`) отводит красному ошибки и не описывает разрушительную кнопку с заливкой; заливка — исключение по Pipedrive (§3.5) и spec («Окно „Програно“») только для этого окна. Кнопки удаления в других окнах остаются обводкой `danger`, чтобы не менять вид десятков окон вне тикета.
