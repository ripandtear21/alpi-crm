# Канбан: переключатель видов иконками и шапки колонок цепочкой шевронов

Type: task
Status: done 2026-12-06T17:16Z
PR: #248
Branch: crm-pipedrive-look/11
Blocked by: 10
Source: решение владельца 2026-12-04 (пункт 1); .scratch/crm-pipedrive-look/spec.md («Канбан и боковая панель»; решение владельца 2026-12-04 по вопросу 2 — вариант А: «≈ N ₴ · M угод», суммы по валютам в подсказке); docs/research/pipedrive-parity.md (строки 3.1, 4.1, 4.2); экран Pipedrive — docs/research/pipedrive-screens.md (§2.1 панель над канбаном, §2.2 «Колонки этапов»); после `crm-filters/19`

## Что сделать

Повторяет панель и колонки канбана Pipedrive (`pipedrive-screens.md` §2.1, §2.2).

1. Новый компонент `components/view-switcher/` — две иконки «Воронка» и «Список» (группа переключателей, доступные имена, выбранная подсвечена). На канбане — слева на панели вместо ссылки «Список». Список подключает тикет 12.
2. Колонки (`kanban-page.tsx`, `StageColumn`; `kanban.css`): ширина около 150–200 px (на 1440 px помещается 6–7 колонок), лишние — под горизонтальную прокрутку. Шапки соединены шевроном: правый край шапки — стрелка, как у полосы этапов карточки сделки (`routes/deals/$dealId/deal-card.css`, `clip-path`).
3. Шапка: название этапа (обрезка с «…», полное — в подсказке), ниже серым одной строкой «≈ N ₴ · M угод» со склонением («1 угода», «2 угоди», «5 угод»). Суммы по валютам и дата курса НБУ — в подсказке (`list/uah-total.tsx`). Пустая колонка — «0 ₴ · 0 угод». Вопрос владельцу 2: при ответе Б строка показывает «€сумма» — меняется только функция итога.
4. На телефоне (вкладки этапов) — без изменений.
5. Переводы — `deals`.

## Where in code

- `apps/web/src/routes/deals/kanban-page.tsx`, `kanban.css`
- `apps/web/src/components/view-switcher/**` (новое)
- `apps/web/src/routes/deals/list/uah-total.tsx`
- `apps/web/src/locales/{uk,ru}/deals.json`
- `apps/web/src/components/deal-card/deal-card.css` (карточка тикета 10 в узкой колонке: перенос нижней строки)
- тесты рядом

## Done when

- [ ] Тест канбана: переключатель видов слева, «Список» ведёт на список с той же воронкой; шапка колонки — название и одна строка итога с числом и склонением для 1, 2, 5, 21 сделки; подсказка — суммы по валютам.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/kanban-page.test.tsx` exit 0 · mac - · ebdc4c125d73fe1a4246a339d0222ec2df0c8f7a
  - evidence: review pass · PR #248 · - - · 7d6d08c4c957b6769cbd461db015fa8615d1cefe
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47671720219 · ci - · 7d6d08c4c957b6769cbd461db015fa8615d1cefe
- [ ] Тест переключателя видов: управляется с клавиатуры, выбранный вид отмечен.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/view-switcher/view-switcher.test.tsx` exit 0 · mac - · ebdc4c125d73fe1a4246a339d0222ec2df0c8f7a
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/view-switcher/view-switcher.test.tsx apps/web/src/components/view-switcher/view-switcher-css.test.ts` exit 0 · mac - · 28898d9dd73365fc719c022ef66245ac32a9cb5b
  - evidence: review pass · PR #248 · - - · 7d6d08c4c957b6769cbd461db015fa8615d1cefe
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47671720219 · ci - · 7d6d08c4c957b6769cbd461db015fa8615d1cefe
- [ ] Проверка axe без нарушений (как в существующих тестах экранов).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/view-switcher/view-switcher.test.tsx apps/web/src/routes/deals/kanban-page.test.tsx` exit 0 (axe) · mac - · ebdc4c125d73fe1a4246a339d0222ec2df0c8f7a
  - evidence: review pass · PR #248 · - - · 7d6d08c4c957b6769cbd461db015fa8615d1cefe
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47671720219 · ci - · 7d6d08c4c957b6769cbd461db015fa8615d1cefe
- [ ] Скриншоты светлой и тёмной темы приложены к отчёту (1440 px).
- [ ] Переводы uk и ru полные (тест `apps/web/src/i18n/i18n.test.ts`).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts` exit 0 · mac - · ebdc4c125d73fe1a4246a339d0222ec2df0c8f7a
  - evidence: review pass · PR #248 · - - · 7d6d08c4c957b6769cbd461db015fa8615d1cefe
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47671720219 · ci - · 7d6d08c4c957b6769cbd461db015fa8615d1cefe
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47671720219 · ci - · 7d6d08c4c957b6769cbd461db015fa8615d1cefe

## Результат

- Переключатель видов — `apps/web/src/components/view-switcher/view-switcher.tsx`: `nav` «Вид угод» с двумя ссылками-иконками «Воронка» и «Список», выбранная отмечена `aria-current="page"` и подсвечена. Имя ссылки — скрытым текстом, а не `aria-label`: e2e ищет выбор воронки через `getByLabel('Воронка')`, и `aria-label` у ссылки дал бы второе совпадение. На канбане стоит слева от заголовка «Угоди»; прежняя кнопка «Список» на панели убрана. «Воронка» ведёт на тот же канбан с выбором из адреса, «Список» — на список с той же воронкой и фильтром (`listHref`).
- Колонки — 184 px через 4 px: на 1440 px (левая панель 56 px, ширина доски 1356 px) видно 7 колонок целиком и край восьмой — по нему видно, что дальше прокрутка. При 164 px целиком помещалось 8 колонок из 9, тикет просит 6–7. Шапка — шеврон через `clip-path`, у первой колонки без выемки слева; фон шапки — `--line-2` (серый `--hover` на светлой странице давал ~1.04:1, шевронов не было видно). На телефоне шапка прямоугольная, вкладки этапов не менялись.
- Название этапа — 14px/600 шрифтом интерфейса (`--ff-text`). Селектор `.kanban-col__head .kanban-col__name` (вес 0-2-0) сильнее `.app-layout__main h2` (0-1-1): с прежним `.kanban-col__name` название было 20px Display 500 и обрезалось после 9–10 знаков.
- Выбранный вид — токены текущего пункта `--nav-on` и `--nav-on-ink` (в светлой теме сиреневая пилюля, в тёмной как прежде).
- Карточка тикета 10 в узкой колонке (`components/deal-card/deal-card.css`): нижняя строка переносится, у сделки без ответственного «без відповідального» и «Взяти в роботу» стоят над меткой задачи и «⋯»; сетка карточек колонки и сетка карточки — `minmax(0, 1fr)`, широкая карточка колонку больше не раздвигает.
- Шапка: название с «…» и полным в `title`, ниже серым одной строкой «≈ N ₴ · M угод». Суммы по валютам и дата курса НБУ — в подсказке (`UahTotal` с `compact`). Без курса строка — суммы по валютам через «·», «курс НБУ недоступний» — в подсказке. Пустая колонка — «0 ₴ · 0 угод».
- Число сделок осталось отдельным узлом `.kanban-col__count`, строка итога — классом `.kanban-col__sums`: по ним сверяют колонку e2e `acceptance.spec.ts` и `crm-rates-acceptance.spec.ts`. Поэтому склонение — отдельный ключ `kanban.deals_*` («угода / угоди / угод»), а не общий `count`.
- Ключ `kanban.noSums` («сум немає») удалён. Ключ `lists:listView` больше не используется на канбане; файл `lists.json` вне трассы тикета, ключ оставлен — список подключит переключатель в тикете 12.
