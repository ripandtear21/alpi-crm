# Code story — crm-tasks 15: Полировка вида задач как в Pipedrive

Kind: pr · Epic: crm-tasks · Ticket: 15 · PR: - · Language: ru

## 1. Что было не так

Владелец при приёмке crm-tasks/13 (пункт 5) сравнил экраны задач с Pipedrive и собрал пять мелких замечаний: в колонке «Наступна задача» списка сделок видна только цветная метка без даты; задача на 15 минут в календаре — тонкая полоска без названия; «Типи задач» занимают по три строки на тип; сквозь окно «Колонки» на экране «Задачі» виден текст таблицы; появление строки «Вибрано» сдвигает таблицу под указателем, а список «Тип» не закрывается выбором и щелчком вне.
- Требование: [Что сделать](../issues/15-view-polish.md#что-сделать)

## 2. Дата ближайшей задачи рядом с меткой

Code: `apps/web/src/routes/deals/list/next-task-cell.tsx:11-33` · key lines: 19, 30, 31
```tsx
export function NextTaskCell(props: NextTaskBadgeProps) {
  const { i18n } = useTranslation()
  const { nextTask } = props
  if (!nextTask) return null
  const { startDate, startTime } = nextTask
  return (
    <span className="list-next-task">
      <NextTaskBadge {...props} />
      {startDate && (
        <time
          className="list-next-task__when"
          data-state={nextTask.state}
          dateTime={startTime ? `${startDate}T${startTime}` : startDate}
        >
          {/* Дата — календарная дата проекта: полдень UTC, чтобы пояс браузера не сдвинул день. */}
          {new Intl.DateTimeFormat(i18n.language, {
            day: 'numeric',
            month: 'short',
            timeZone: 'UTC',
          }).format(new Date(`${startDate}T12:00:00Z`))}
          {startTime ? `, ${startTime}` : ''}
        </time>
      )}
```
- Что делает: оборачивает прежнюю метку `NextTaskBadge` и добавляет `<time>` с датой ближайшей задачи («1 груд.») и временем, если оно есть («, 09:30»). Нет `startDate` — нет и даты: так у сделки без задач и у задачи вне охвата пользователя, которым API дату не отдаёт.
- Почему здесь: тикет называет ячейку колонки в `apps/web/src/routes/deals/list/**` и запрещает трогать `filter-options.ts`; сама метка лежит в `components/next-task/` — вне списка файлов, поэтому дата добавлена обёрткой в ячейке. Формат от полудня UTC повторяет окно метки (`next-task-badge.tsx`, `NearestTask`): дата в API — уже календарная дата проекта.
- Без него: в списке нельзя увидеть, когда следующая задача, не открывая окно метки.
- Требование: [Что сделать](../issues/15-view-polish.md#что-сделать), пункт 1; [Done when](../issues/15-view-polish.md#done-when), пункт 1
- Риски и пробелы test-ов: год не показывается — задача через год выглядит как задача этого года; почему без года — not recorded. Мутанты «дата всегда» и «время всегда» красные.

## 3. Короткий блок календаря — не тоньше строки

Code: `apps/web/src/components/task-calendar/day-column.tsx:66-72` · key lines: 70, 72
```tsx
/**
 * Блок не короче одной строки текста (тикет crm-tasks/15): 30 минут — 20 px сетки (40 px в час,
 * day-column.css), а строка блока — 18 px текста и 2 px рамки. Задача на 15 минут — не полоска.
 */
const MIN_BLOCK_MINUTES = 30
/** Короче часа — время и название в одну строку с обрезкой, как в Pipedrive. */
const SHORT_BLOCK_MINUTES = 60
```
- Что делает: самый короткий блок на сетке — 30 минут, то есть 20 px при 40 px в час; было 20 минут, 13 px, и строка текста в блок не помещалась. Порог «короче часа» отделяет блоки, которым нужна одна строка с обрезкой.
- Почему здесь: тикет называет `apps/web/src/components/task-calendar/**`; та же колонка рисует «День» и «Тиждень» календаря и день в форме задачи. Минимум считается в минутах, а не высотой в CSS, потому что по этим же минутам `blockLanes` раскладывает пересекающиеся задачи по дорожкам — блок, вылезший за свой конец только визуально, лёг бы поверх соседа.
- Без него: задача на 15 минут — полоска 13 px с обрезанным временем без названия.
- Требование: [Done when](../issues/15-view-polish.md#done-when), пункт 2
- Риски и пробелы test-ов: задачи 10:00–10:15 и 10:15–10:45 теперь пересекаются как блоки и встают рядом, а не друг под другом. Высоту в px тест считает из процента сетки (jsdom не верстает); настоящую высоту 20 px показал замер Playwright.

## 4. Блок короче часа — одна строка с обрезкой

Code: `apps/web/src/components/task-calendar/day-column.tsx:277-284` · key lines: 282
```tsx
  const blockClass = (task: DayColumnTask) => {
    const block = blocks.get(task.id) ?? timedBlock(task)
    return cx(
      itemClass(task, highlightId),
      'day-column__block',
      block.end - block.start < SHORT_BLOCK_MINUTES && 'day-column__block--short',
    )
  }
```
- Что делает: блок короче часа получает класс `day-column__block--short`: строка 18 px без отступов по вертикали, `nowrap` и «…» (`day-column.css`).
- Почему здесь: в тикете — «время и название в одну строку, с обрезкой» для задач короче часа; длинные блоки по-прежнему переносят текст.
- Без него: у блока 30–59 минут название уходило на вторую строку и обрезалось целиком.
- Требование: [Что сделать](../issues/15-view-polish.md#что-сделать), пункт 2
- Риски и пробелы test-ов: обрезку «…» проверяет только скриншот, тест — только класс. Мутант с обратным условием красный.

## 5. «Типи задач» — таблица, строка на тип

Code: `apps/web/src/routes/settings/task-types-page.tsx:167-174` · key lines: 167, 170
```tsx
          <table className="ui-table task-types" aria-label={t('taskTypes.title')}>
            <thead>
              <tr>
                <th scope="col">{t('taskTypes.icon')}</th>
                <th scope="col">{t('taskTypes.name')}</th>
                <th scope="col">{t('taskTypes.actions')}</th>
              </tr>
            </thead>
```
- Что делает: список `<ol>` с переносом стал таблицей `ui-table` со столбцами «Значок», «Назва», «Дії»; строка `TypeRow` — `<tr>` из трёх ячеек: значок с выбором значка, поле названия с «Перейменувати» и отметкой архива, «↑ ↓» и «В архів». Ячейки не переносятся (`task-types.css`), на узком экране таблица прокручивается вбок.
- Почему здесь: тикет называет `task-types-page.tsx`, его стили и тест; `directory.css` общий с воронками и причинами проигрыша, поэтому стили — в своём `task-types.css`.
- Без него: каждый тип занимал три строки — поля переносились.
- Требование: [Done when](../issues/15-view-polish.md#done-when), пункт 3
- Риски и пробелы test-ов: на 375 px таблица прокручивается вбок — скриншота телефона нет.

## 6. «Задачі»: списки фильтров закрываются щелчком вне

Code: `apps/web/src/routes/tasks/tasks-page-parts.tsx:40-49` · key lines: 45, 47
```tsx
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [open])
```
- Что делает: пока список открыт, нажатие указателя в любом месте вне блока фильтра закрывает его.
- Почему здесь: `MultiFilter` — общий компонент списков «Тип» и «Відповідальний»; тикет просит, чтобы список закрывался «как остальные списки экрана».
- Без него: открытый список висел над таблицей, пока не нажать кнопку ещё раз или Esc.
- Требование: [Что сделать](../issues/15-view-polish.md#что-сделать), пункт 5
- Риски и пробелы test-ов: мутант «никогда не закрывать» красный.

## 7. «Задачі»: выбор значения закрывает список

Code: `apps/web/src/routes/tasks/tasks-page-parts.tsx:75-83` · key lines: 76
```tsx
              onChange={() => {
                setOpen(false)
                onChange(
                  value.includes(option.id)
                    ? value.filter((id) => id !== option.id)
                    : [...value, option.id],
                )
              }}
            />
```
- Что делает: выбор значения закрывает список. Несколько значений по-прежнему можно выбрать — открыв список снова.
- Почему здесь: тикет: «закрывается выбором».
- Без него: после выбора список оставался открытым.
- Требование: [Что сделать](../issues/15-view-polish.md#что-сделать), пункт 5
- Риски и пробелы test-ов: это единственное изменение поведения в тикете: второе значение теперь стоит лишнего щелчка. Тест фильтров обновлён — второй тип выбирается после повторного открытия.

## 8. Место строки «Вибрано» и непрозрачное окно «Колонки»

Code: `apps/web/src/routes/tasks/tasks-page.css:78-103` · key lines: 81, 92, 96
```css
/* Место строки «Вибрано» (тикет crm-tasks/15): зарезервировано и без выбора — строка
   появляется, а таблица под указателем остаётся на месте. Высота — строка с кнопками sm. */
.tasks-selection-slot {
  min-height: 50px;
  margin-bottom: var(--s-3);
}

.tasks-selection-slot > .list-selection {
  margin-bottom: 0;
}

/* Окно «Колонки» (тикет crm-tasks/15): непрозрачное с первого кадра — появляется сдвигом, без
   нарастания прозрачности, и сквозь него не видно таблицу. */
.ui-dialog.tasks-columns {
  background: var(--surface);
}

.ui-dialog.tasks-columns[open] {
  animation-name: tasks-columns-in;
}

@keyframes tasks-columns-in {
  from {
    transform: scale(0.96);
  }
}
```
- Что делает: обёртка `tasks-selection-slot` вокруг строки «Вибрано» (`tasks-page.tsx`) всегда занимает 50 px, поэтому строка появляется в готовом месте. Окно «Колонки» получает класс `tasks-columns`: фон `--surface` и появление только сдвигом, без нарастания прозрачности общего `palette-in`.
- Почему здесь: тикет разрешает «строка поверх или место под неё зарезервировано»; выбрано место — фильтры остаются доступными при выборе, поведение не меняется. Общий `ui.css` вне списка файлов, поэтому окно правится своим классом.
- Без него: строка «Вибрано» сдвигала таблицу на 57 px, и следующий щелчок попадал не в ту строку.
- Требование: [Что сделать](../issues/15-view-polish.md#что-сделать), пункты 4 и 5
- Риски и пробелы test-ов: прозрачность окна в установившемся состоянии в Chromium не воспроизвелась (фон белый или `rgb(14, 15, 18)`, `opacity: 1`) — правка закрывает только 160 мс появления; если владелец видел другое, нужен его браузер. Пустое место 50 px видно и без выбора. Если строка с сообщением о лимите перенесётся на узком экране, она станет выше 50 px и сдвиг вернётся.

## 9. Что сознательно не меняли

- `apps/web/src/components/next-task/**` (метка и её окно), `filter-options.ts`, общий `ui.css` и `directory.css` — вне списка файлов тикета.
- Вид «Місяць» календаря — тикет говорит только о «День» и «Тиждень».

## 10. Как проверено

- `pnpm vitest run apps/web/src/routes/deals/list apps/web/src/components/task-calendar apps/web/src/routes/settings apps/web/src/routes/tasks apps/web/src/components/next-task apps/web/src/i18n` — exit 0 (22 файла, 253 теста).
- `pnpm verify` — exit 0 (153 файла, 1930 тестов); `gate fast` — exit 0, `[gate] green`.
- `pnpm e2e --project crm-tasks` — exit 0 (5 тестов).
- Скриншоты Playwright пяти мест в светлой и тёмной теме с замерами: блок 15 минут — 20 px, верх таблицы до и после выбора — 282.9 px, `opacity` окна «Колонки» в первом кадре — 1.
- Восемь мутантов (дата, время, минимум блока, порог «короче часа», закрытие выбором и щелчком вне, место «Вибрано», столбцы таблицы типов) — все красные.

## Проверить себя

1. Почему минимальную высоту блока подняли в минутах (`MIN_BLOCK_MINUTES`), а не через `min-height` в CSS?
   - Ответ: по этим минутам `blockLanes` решает, какие задачи пересекаются и встают рядом; блок, растянутый только в CSS, накрыл бы следующую задачу.
   - Строки: `apps/web/src/components/task-calendar/day-column.tsx:70`
2. У сделки ближайшая задача коллеги вне охвата пользователя. Что покажет ячейка и почему?
   - Ответ: только цветную метку: API не отдаёт `startDate` для задачи вне охвата, а дата рисуется только при `startDate`.
   - Строки: `apps/web/src/routes/deals/list/next-task-cell.tsx:19`
3. Почему строка «Вибрано» получила зарезервированное место, а не встала поверх панели фильтров?
   - Ответ: поверх панели она закрыла бы фильтры на время выбора — это изменение поведения; место под строку сдвиг убирает и ничего не прячет.
   - Строки: `apps/web/src/routes/tasks/tasks-page.css:80`

## 11. Что нашёл review и что осталось

> VERIFIED
> - .scratch/crm-tasks/issues/15-view-polish.md:33-41: [low] в строках evidence стоит sha 3a18329, а его нет в ветке после rebase (`git merge-base --is-ancestor` → 1). `git range-diff` показывает, что 3a18329 и 0993874 — один и тот же патч («=»), `ticket evidence` засчитывает 5 из 7 пунктов. Исправление: заменить sha на 0993874. Число тестов «1930» в evidence устарело: на def0a39 их 1929, как и в CI.
> - apps/web/src/routes/tasks/tasks-page.css:91-93: [low] правило `background: var(--surface)` ничего не меняет — тот же фон уже задан для всех окон в ui.css:477. Реально действует только анимация без нарастания прозрачности (:95-103). Значит, пункт 4 тикета (окно «Колонки» непрозрачное) исправлен только для 160 мс появления окна; причину, которую видел владелец, исполнитель воспроизвести не смог. Это остаётся на ручную сверку владельца. Исправление: убрать лишнее правило, в отчёте не называть его частью исправления.
> - apps/web/src/routes/tasks/tasks-page-parts.tsx:76: [low] общий компонент фильтра `MultiFilter` используется и в календаре задач (tasks-calendar-page.tsx:296, :309). Там «Тип» и «Відповідальний» тоже теперь закрываются после каждого выбора. Ни пункт 7 отчёта, ни шаги 6–7 Code story этого не называют. С тикетом («как остальные списки экрана») это не расходится. Ещё одно: при выборе с клавиатуры (Space) список исчезает, и фокус уходит в начало страницы. Исправление: после закрытия возвращать фокус на кнопку фильтра.
> - Пункты 1–10 отчёта проверены, расхождений нет:
>   1 — дата в поясе проекта: API отдаёт `to_char(start_date)` (apps/api/src/deals/next-task.ts:116), задаче вне охвата пользователя дату не отдаёт (:130), ячейка форматирует дату в UTC от полудня.
>   2 — минимум 30 минут — честное прочтение тикета: при 40 px в час 15 минут — это 10 px, а строке с рамкой нужно 20 px. Минимум задан в минутах, а не высотой в CSS, поэтому раскладка пересекающихся задач по дорожкам не даёт им лечь друг на друга. Побочное следствие — задачи впритык встают рядом.
>   3, 6, 7, 8 — строки кода и тесты на месте.
>   10 — `git range-diff`: все три коммита после rebase идентичны («=»).
> - Скриншоты открыл и посмотрел все 12 (/private/tmp/claude-502/alpi-crm-impl-15/shots/after-*-{light,dark}.png), в обеих темах вид одинаковый:
>   1-deals-next-task — у меток даты «17 груд., 09:30», «3 груд.»; у ⚠ даты нет; просроченная дата красная, сегодняшняя зелёная.
>   2-calendar-day — блок 10:00–10:15 в одну строку, название видно целиком.
>   2-calendar-week — блок той же высоты, название обрезано «Коротки…».
>   3-task-types — таблица Значок / Назва / Дії, одна строка на тип.
>   4-tasks-columns — окно непрозрачное поверх затемнения с размытием.
>   5-tasks-selected — строка «Вибрано: 1» над таблицей.
>   Цифры в after-facts.json совпадают с отчётом: блок 19.98 px, верх таблицы 282.92 px до и после выбора, opacity окна 1.
> - Мутации (копия в scratchpad, восстановлено из копии, `git status` чистый):
>   `MIN_BLOCK_MINUTES = 20` → day-column.test красный (exit 1);
>   без `setOpen(false)` (:76) → tasks-page.test красный, 2 теста (exit 1).
> Запускал:
> - `git diff --name-only origin/main...HEAD` — 18 файлов, все в разрешённых тикетом путях.
> - gate fast — EXIT=0, `[gate] green (fast)`: lint и typecheck.
> - story-check на def0a39 — exit 0, 7 фрагментов, `ok`.
> - `gh pr view 127` — headRefOid def0a39; ci-ok, verify и build, e2e, оба образа — SUCCESS. mergeStateStatus UNSTABLE только из-за статуса `review` в состоянии PENDING.
> - `pnpm verify` — первый прогон EXIT=1: взаимоблокировка базы (deadlock) в apps/api/src/webhook-endpoints/catch-up.test.ts:496, файла нет в диффе. Повтор этого файла — exit 0; повтор всего `pnpm verify` — EXIT=0, 1929/1929.
> - `pnpm e2e --project crm-tasks` — EXIT=0, 5 passed.
> Не смог проверить: вид «Типи задач» на ширине 375 px (прокрутка вбок) — свежих скриншотов не снимал, у исполнителя только 1440×900; прозрачность окна «Колонки», которую видел владелец, — это его браузер, ручной пункт.
> Больше ничего не найдено.

Code: `.scratch/crm-tasks/issues/15-view-polish.md:33-41` · key lines: 33

```md
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/deals/list/next-task-cell.test.tsx` exit 0 · mac - · 3a18329900f9fd0c4312b521d6a5de83e23d8701
- [ ] Тест: блок 15-минутной задачи в «День» не ниже строки текста и содержит название.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/components/task-calendar/day-column.test.tsx` exit 0 · mac - · 3a18329900f9fd0c4312b521d6a5de83e23d8701
- [ ] Тест страницы «Типи задач»: одна строка таблицы на тип.
  - evidence: test-run pass · `pnpm vitest run apps/web/src/routes/settings/task-types-page.test.tsx` exit 0 · mac - · 3a18329900f9fd0c4312b521d6a5de83e23d8701
- [ ] Скриншоты Playwright пяти мест в светлой и тёмной теме приложены к отчёту и показывают исправленный вид.
  - evidence: screenshot pass · Playwright 1440x900, светлая и тёмная тема, сборка ветки на стенде e2e: after-{1-deals-next-task,2-calendar-day,2-calendar-week,3-task-types,4-tasks-columns,5-tasks-selected}-{light,dark}.png и замеры after-facts.json в scratchpad исполнителя alpi-crm-impl-15/shots · mac dev · 3a18329900f9fd0c4312b521d6a5de83e23d8701
- [ ] `pnpm verify` зелёный; `pnpm e2e` (проект `crm-tasks`) зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 (1930 tests); `pnpm e2e --project crm-tasks` exit 0 (5 passed) · mac - · 3a18329900f9fd0c4312b521d6a5de83e23d8701
```

Code: `apps/web/src/routes/tasks/tasks-page.css:91-93` · key lines: 91

```css
.ui-dialog.tasks-columns {
  background: var(--surface);
}
```

Code: `apps/web/src/routes/tasks/tasks-page-parts.tsx:76-76` · key lines: 76

```tsx
                setOpen(false)
```

Code: `apps/api/src/deals/next-task.ts:116-116` · key lines: 116

```ts
    .select(sql<string>`to_char(t.start_date, 'YYYY-MM-DD')`.as('start_date'))
```

Code: `apps/api/src/webhook-endpoints/catch-up.test.ts:496-496` · key lines: 496

```ts
    const [first, second, ...fanned] = await Promise.all([
```
