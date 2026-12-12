# Code story — crm-pipedrive-look 60: Таблица задач: ширины колонок, обрезка текста, горизонтальная прокрутка

Kind: pr · Epic: crm-pipedrive-look · Ticket: 60 · PR: - · Language: ru

## 1. Что было не так

Колонка «Тема» была шириной 120 px, поэтому тема переносилась и строка вырастала до 90–110 px. Колонка email занимала 260 px почти пустых. Последняя колонка обрезалась правым краем, признака прокрутки не было. Метка «Нове» стояла отдельно от темы. После тикета 59 строки списков стали 34 px, а строка задач на стенде была 38 px.
- Требование: [Что сделать](../issues/60-tasks-table-columns.md#что-сделать)

## 2. Текст ячейки — в одну строку, полный — в title

Code: `apps/web/src/routes/tasks/tasks-page.tsx:554-565` · key lines: 558, 559, 564, 565
```tsx
  /**
   * Текст ячейки — в одну строку: не влез — многоточие, полный текст — в подсказке title (тикет
   * crm-pipedrive-look/60). Пустой ячейке подсказка не нужна.
   */
  const clip = (text: string, className?: string, content: ReactNode = text) => (
    <span className={cx('tasks-clip', className)} title={text === '' ? undefined : text}>
      {content}
    </span>
  )
  /** Сделка и люди просроченной задачи — цветом опасности, как тема (класс строки). */
  const overdueClip = (task: TaskListRow, text: string, className?: string) =>
    clip(text, cx(className, task.overdue && text !== '' && 'tasks-overdue'))
```
- Что делает: оборачивает текст ячейки в блок `.tasks-clip` с подсказкой `title`. Блок обрезает текст многоточием. У пустой ячейки подсказки нет. Ссылки email и телефона передаются третьим аргументом, а `title` берёт их текст. `overdueClip` заменил прежний `overdueMark`: класс `.tasks-overdue` теперь на том же блоке, поэтому сделка и контакт просроченной задачи по-прежнему красные.
- Почему здесь: `tasks-page.tsx` назван в «Where in code». Ячейки строит таблица `cells` в этом файле.
- Без него: длинное название сделки, список людей или email раздвигают колонку, а обрезанный текст не прочитать.
- Требование: [Что сделать, п. 2](../issues/60-tasks-table-columns.md#что-сделать)
- Риски и пробелы test-ов: `tasks-page.test.tsx` проверяет `title` у сделки, контакта, типа, организации, ответственного и email. Многоточие проверяет только правило CSS: happy-dom ширин не считает. Пока имя сделки грузится, в ячейке и в подсказке «…».

## 3. Тема с подсказкой, «Нове» за ней, блок сделки в каждой строке

Code: `apps/web/src/routes/tasks/tasks-page.tsx:582-609` · key lines: 587, 598, 607, 609
```tsx
        <span className="tasks-subject-cell">
          {icon && <TaskTypeIcon icon={icon} size={16} />}
          <button
            type="button"
            className="tasks-subject"
            title={task.subject}
            aria-describedby={task.overdue ? overdueId : undefined}
            onClick={() => setOpenTaskId(task.id)}
          >
            {task.subject}
          </button>
          {task.overdue && (
            <span id={overdueId} className="visually-hidden">
              {t('screen.overdue')}
            </span>
          )}
          {now - Date.parse(task.createdAt) < NEW_TASK_MS && (
            <Badge tone="win" className="tasks-new">
              {t('screen.new')}
            </Badge>
          )}
        </span>
      )
    },
    type: (task) => clip(typeNames.get(task.typeId) ?? ''),
    // Пустая сделка — тоже блок 180 px: колонка не сужается, даже если сделки нет ни у одной задачи.
    deal: (task) =>
      overdueClip(task, task.dealId ? linkName('deal', task.dealId) : '', 'tasks-clip--deal'),
```
- Что делает: кнопка темы получает `title` с полной темой. «Нове» по-прежнему внутри ячейки темы сразу за кнопкой: место метки дала CSS-раскладка шага 4, разметка не менялась. Сделка всегда отдаёт блок `.tasks-clip--deal`, и у задачи без сделки тоже.
- Почему здесь: файл назван в «Where in code». Почему 180 px держит блок внутри ячейки, а не `min-width` у `<td>`, — шаг 4.
- Без него: обрезанную тему нельзя прочитать без открытия задачи. Если ни у одной задачи на экране нет сделки, колонка «Угода» сжимается до подписи.
- Требование: [Что сделать, п. 1, 2, 4](../issues/60-tasks-table-columns.md#что-сделать); [Done when, п. 1](../issues/60-tasks-table-columns.md#done-when)
- Риски и пробелы test-ов: тест проверяет, что «Нове» — следующий элемент после кнопки темы. У просроченной задачи между ними стоит скрытое «Прострочено» (`visually-hidden`, вне потока). На экране метка всё равно в 8 px от текста — это замер на стенде, не тест.

## 4. Ширины колонок и многоточие

Code: `apps/web/src/routes/tasks/tasks-page.css:229-281` · key lines: 232, 233, 241, 246, 247, 254, 255, 272, 275, 276, 280
```css
/* Ячейка с текстом: не шире 240 px — длинное название, список людей или email; короткое — по
   содержимому. */
.tasks-clip {
  display: block;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* «Угода» — не уже 180 px, и пустая тоже (блок есть в каждой строке). */
.tasks-clip--deal {
  min-width: 180px;
  max-width: 260px;
}

.tasks-subject {
  min-width: 0;
  overflow: hidden;
  padding: 0;
  border: 0;
  background: none;
  color: var(--ink);
  font: inherit;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.tasks-subject:hover,
.tasks-subject:focus-visible {
  text-decoration: underline;
}

.tasks-row--done .tasks-subject {
  color: var(--ink-3);
  text-decoration: line-through;
}

/* Тема со значком типа и меткой «Нове» (тикет crm-pipedrive-look/36). Колонка — от 240 до 280 px
   (тикет crm-pipedrive-look/60): сжимается только текст темы, значок и «Нове» стоят сразу за ним. */
.tasks-subject-cell {
  display: flex;
  align-items: center;
  gap: var(--s-2);
  min-width: 240px;
  max-width: 280px;
}

.tasks-subject-cell > :is(svg, .tasks-new) {
  flex: none;
}
```
- Что делает: ширины заданы блокам внутри ячеек. `min-width` и `max-width` блока ограничивают его вклад в ширину колонки при автоматической раскладке таблицы. Тема — гибкий ряд от 240 до 280 px: сжимается только кнопка темы (`min-width: 0`, многоточие), значок и «Нове» не сжимаются и стоят сразу за текстом. Остальные текстовые ячейки — не шире 240 px, короче — по содержимому. Сделка — от 180 до 260 px. На стенде при 1440 px колонки: «Тема» 304 px с отступами ячейки, «Угода» 253, «Email контакту» 264 (самый длинный email), «Телефон контакту» 131.
- Почему здесь: `tasks-page.css` назван в «Where in code»; `task-columns.ts` ширин не хранит, поэтому не менялся. Почему ширина задана блоку, а не `<td>`: не записано в тикете; у `min-width` и `max-width` ячейки таблицы в CSS 2.1 поведение не определено.
- Без него: тема в 120 px переносится на несколько строк, «Нове» уезжает от текста.
- Требование: [Что сделать, п. 1, 2, 4](../issues/60-tasks-table-columns.md#что-сделать)
- Риски и пробелы test-ов: `tasks-page-css.test.ts` проверяет правила файла, ширины на экране замерены Playwright-скриптом вне репозитория. Пределы 240 px для ячеек и 260 px для сделки тикет не задаёт, их выбрал исполнитель. На стенде 195 из 239 тем обрезаны многоточием: темы сида длинные («Мессенджер — Дарина Литвиненко»).

## 5. Прокручиваемая область — в порядке Tab и с именем

Code: `apps/web/src/routes/tasks/tasks-page.tsx:869-880` · key lines: 871, 873, 875, 878
```tsx
        {/* Таблица шире экрана прокручивается вбок (тикет crm-pipedrive-look/60): область в порядке
            Tab, чтобы прокрутить её стрелками, и с именем таблицы (<section> с именем — region). */}
        <section
          className="ui-table-wrap tasks-table-wrap"
          aria-labelledby={captionId}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: прокручиваемая область должна быть доступна с клавиатуры (axe scrollable-region-focusable)
          tabIndex={0}
        >
          <table className="ui-table list-table">
            <caption id={captionId} className="visually-hidden">
              {t('screen.caption')}
            </caption>
```
- Что делает: обёртка `.ui-table-wrap` (у неё уже был `overflow-x: auto`) стала `<section>` с именем из подписи таблицы — это landmark region «Задачі». `tabIndex={0}` ставит её в порядок Tab: стрелки прокручивают таблицу вбок. Новых строк перевода нет, имя — тот же `screen.caption`.
- Почему здесь: файл назван в «Where in code». Biome просит `<section>` вместо `role="region"` (`useSemanticElements`), а `tabIndex` на неинтерактивном элементе запрещает правилом `noNoninteractiveTabindex` — отсюда подавление с причиной.
- Без него: у области прокрутки нет имени, а прокрутить её с клавиатуры можно только переходом по кнопкам внутри.
- Требование: [Что сделать, п. 3](../issues/60-tasks-table-columns.md#что-сделать); [Done when, п. 3](../issues/60-tasks-table-columns.md#done-when)
- Риски и пробелы test-ов: тест проверяет роль, имя, `tabIndex` и axe в happy-dom (без контраста). На стенде после Tab в область две стрелки вправо сдвинули таблицу на 80 px; axe в Chromium по области — без нарушений.

## 6. Тень у правого края и строка 34 px

Code: `apps/web/src/routes/tasks/tasks-page.css:204-227` · key lines: 206, 207, 208, 219, 220, 221, 225, 226
```css
.tasks-table-wrap {
  background:
    linear-gradient(to right, transparent, var(--surface) 50%) 100% 0 / 48px 100% no-repeat local,
    linear-gradient(to left, color-mix(in srgb, var(--ink) 16%, transparent), transparent) 100% 0 /
    24px 100% no-repeat scroll,
    var(--surface);
}

.tasks-table-wrap:focus-visible {
  outline: var(--focus-w) solid var(--accent);
  outline-offset: var(--focus-offset);
}

/* Галочка «Виконано» — по центру строки, как флажок выбора (.list-table__check, lists.css): поле
   .ui-check в строке текста на базовой линии и с отступом сверху вырастило строку до 38 px. */
.tasks-page .list-table td > .ui-check {
  display: flex;
  align-items: center;
  margin: 0;
}

.tasks-page .list-table td > .ui-check input {
  margin: 0;
}
```
- Что делает: тень — фон обёртки из двух слоёв, тот же приём, что `.ui-scroll-shadow` в `ui.css`, только по горизонтали. Полоса 24 px привязана к окну прокрутки (`scroll`), заглушка цвета таблицы — к концу содержимого (`local`). Докрутили до конца — заглушка закрывает полосу; прокрутки нет — полосы не видно. Ячейки прозрачные, поэтому фон виден под ними. Цвет тени — цвет текста 16 %: `--line-2` в тёмной теме на стенде был почти не виден. Галочка «Виконано» стала по центру, как флажок выбора тикета 59: строка задач 34,2 px, как строка контактов (34,2 px).
- Почему здесь: `ui.css` и `lists.css` не в «Where in code», поэтому правила — в `tasks-page.css` под классом страницы.
- Без него: признака, что справа есть ещё колонки, нет; строка задач на 4 px выше строк остальных списков.
- Требование: [Что сделать, п. 3](../issues/60-tasks-table-columns.md#что-сделать); [Done when, п. 2](../issues/60-tasks-table-columns.md#done-when)
- Риски и пробелы test-ов: тест проверяет правила файла. Видимость тени проверена глазами на скриншотах, автоматического сравнения нет. Строка под курсором (`--hover`) рисуется поверх фона обёртки и может приглушить тень на своей высоте.

## 7. Что сознательно не меняли

- `task-columns.ts`: ширин колонок там нет, порядок колонок хранит тикет 14.
- `ui.css` (`.ui-table-wrap`) и `lists.css`: тень и центровка галочки нужны только задачам, а файлы не в «Where in code». Другие таблицы прокручиваются без тени.
- `tasks-page-parts.tsx`: ячейки строятся в `tasks-page.tsx`, файл частей не понадобился. Из-за этого `tasks-page.tsx` вырос до 1039 строк, и gate предупреждает о файле больше 1000 строк.

## 8. Как проверено

- `pnpm vitest run apps/web/src/routes/tasks/` — exit 0, 99 тестов.
- gate fast (lint и typecheck) — exit 0.
- Семь мутантов (подсказка ячейки, подсказка темы, `tabIndex` области, класс блока сделки, `min-width` темы, центровка галочки, слой тени `scroll`) — все роняют тесты.
- Локальный стенд `e2e/support/stack-process.ts` и Playwright: 239 задач сида, светлая и тёмная тема, 1440 и 390 px. Строки 34,2–34,7 px. Таблица 2273 px в окне 1356 и 358 px прокручивается, докрученная до конца — последняя колонка видна и тени нет. «Нове» в 8 px от текста темы. axe по области — без нарушений; по всей странице одно нарушение вне тикета: `label-content-name-mismatch` у кнопки «Профіль» в шапке приложения.

## Проверить себя

1. Почему колонка «Угода» не сужается до подписи, даже если ни у одной задачи на экране нет сделки?
   - Ответ: ячейка сделки всегда отдаёт блок `.tasks-clip--deal` с `min-width: 180px`, и пустая тоже; ширина задана блоку, а не ячейке.
   - Строки: `apps/web/src/routes/tasks/tasks-page.tsx:607-609`, `apps/web/src/routes/tasks/tasks-page.css:239-243`
2. Почему тень у правого края исчезает, когда таблицу докрутили до конца, без единой строки JavaScript?
   - Ответ: заглушка цвета таблицы привязана к концу содержимого (`local`) и в конце прокрутки ложится поверх полосы, привязанной к окну (`scroll`).
   - Строки: `apps/web/src/routes/tasks/tasks-page.css:204-210`
3. Что делало строку задач на 4 px выше строк других списков?
   - Ответ: галочка «Виконано» — `.ui-check` в строке текста на базовой линии с отступом 3 px сверху у поля. Её сделали гибким блоком по центру без отступов.
   - Строки: `apps/web/src/routes/tasks/tasks-page.css:217-227`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] тень у правого края в тёмной теме едва различима (apps/web/src/routes/tasks/tasks-page.css:204-210, цвет текста 16 %); пределы ширины 240 px для текстовых ячеек и 260 px для сделки выбрал исполнитель, в тикете их нет; tasks-page.tsx вырос до 1039 строк — gate fast предупреждает о файле больше 1000 строк
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 67100
> Не смог проверить: axe в Chromium (только happy-dom, тест tasks-page.test.tsx:1305).

Code: `apps/web/src/routes/tasks/tasks-page.css:204-210` · key lines: 204

```css
.tasks-table-wrap {
  background:
    linear-gradient(to right, transparent, var(--surface) 50%) 100% 0 / 48px 100% no-repeat local,
    linear-gradient(to left, color-mix(in srgb, var(--ink) 16%, transparent), transparent) 100% 0 /
    24px 100% no-repeat scroll,
    var(--surface);
}
```
