# Code story — crm-pipedrive-look 11: Канбан: переключатель видов иконками и шапки колонок цепочкой шевронов

Kind: pr · Epic: crm-pipedrive-look · Ticket: 11 · PR: - · Language: ru

## 1. Что было не так

На панели канбана справа стояла кнопка «Список», переключателя видов не было. Колонки были шириной 272 px: на 1440 px помещалось четыре. Шапка колонки — название, справа число, ниже в несколько строк суммы по валютам и «≈ N ₴», у пустой — «сум немає». В Pipedrive слева на панели — иконки видов, колонки около 150 px, шапки сцеплены шевронами, под названием серым одной строкой «сумма · N сделок».
- Требование: [Что сделать](../issues/11-kanban-view-switcher-column-heads.md#что-сделать), [Канбан и боковая панель](../spec.md#канбан-и-боковая-панель-тикеты-09-10-11-13-опись-2123-31)

## 2. Переключатель видов — ссылки с отметкой выбранной

Code: `apps/web/src/components/view-switcher/view-switcher.tsx:21-40` · key lines: 24, 31, 32, 35
```tsx
export function ViewSwitcher({ current, hrefs }: ViewSwitcherProps) {
  const { t } = useTranslation('deals')
  return (
    <nav className="ui-segmented view-switcher" aria-label={t('views.label')}>
      {VIEWS.map((view) => (
        // Имя — скрытым текстом, а не aria-label: иначе поиск поля по подписи «Воронка»
        // (Playwright getByLabel в e2e) находил бы и ссылку рядом с выбором воронки.
        <a
          key={view}
          href={hrefs[view]}
          title={t(`views.${view}`)}
          aria-current={view === current ? 'page' : undefined}
        >
          {view === 'pipeline' ? <PipelineIcon /> : <ListIcon />}
          <span className="visually-hidden">{t(`views.${view}`)}</span>
        </a>
      ))}
    </nav>
  )
}
```
- Что делает: две ссылки-иконки «Воронка» и «Список» в группе `nav` «Вид угод». Выбранный вид отмечен `aria-current="page"` и подсвечен (CSS `view-switcher.css`). Ссылки проходятся Tab и открываются Enter, как любые ссылки. Адреса видов передаёт экран.
- Почему здесь: тикет, пункт 1, — новый компонент `components/view-switcher/`, его подключат канбан и (тикетом 12) список. Имя скрытым текстом, а не `aria-label`: e2e `acceptance.spec.ts`, `phone.spec.ts`, `fields-acceptance.spec.ts` выбирают воронку через `getByLabel('Воронка', { exact: true })`, а Playwright сопоставляет и `aria-label`.
- Без него: на канбане нет переключателя видов; с `aria-label` пять e2e-сценариев упали бы на двух совпадениях.
- Требование: [Что сделать](../issues/11-kanban-view-switcher-column-heads.md#что-сделать), пункт 1; [Done when](../issues/11-kanban-view-switcher-column-heads.md#done-when), пункты 2 и 3
- Риски и пробелы test-ов: мутант «отметка на невыбранном виде» красный в `view-switcher.test.tsx`. Переход по Enter в тесте — событие `click` на ссылке; настоящую навигацию happy-dom не выполняет.

## 3. Канбан: переключатель слева, «Список» с той же воронкой

Code: `apps/web/src/routes/deals/kanban-page.tsx:664-677` · key lines: 668, 671, 672
```tsx
      <div className="kanban-head">
        {/* Слева на панели — виды «Воронка / Список» (тикет crm-pipedrive-look/11). */}
        <div className="kanban-head__start">
          {pipeline && (
            <ViewSwitcher
              current="pipeline"
              hrefs={{
                pipeline: boardHref(projectCode, pipeline.id, searchOfView(view, sort)),
                list: listHref(projectCode, pipeline.id, undefined, menu),
              }}
            />
          )}
          <h1>{t('kanban.title')}</h1>
        </div>
```
- Что делает: переключатель стоит первым на панели, перед заголовком. «Список» ведёт по прежнему `listHref` — с воронкой канбана и выбором меню «Фільтр». «Воронка» ведёт на этот же канбан с выбором из адреса (новая `boardHref`). Прежняя кнопка «Список» справа убрана.
- Почему здесь: тикет, пункт 1, — «на канбане — слева на панели вместо ссылки «Список»».
- Без него: переключатель есть, но канбан его не показывает.
- Требование: [Что сделать](../issues/11-kanban-view-switcher-column-heads.md#что-сделать), пункт 1; [Done when](../issues/11-kanban-view-switcher-column-heads.md#done-when), пункт 1
- Риски и пробелы test-ов: тест канбана проверяет, что переключатель раньше заголовка в разметке, ссылка «Список» одна и её адрес — `/p/alpi/deals/list` с `pipeline`. Что он слева на экране — только раскладка, видна на скриншотах.

## 4. Шапка колонки: название и одна строка итога

Code: `apps/web/src/routes/deals/kanban-page.tsx:1404-1420` · key lines: 1407, 1415, 1419
```tsx
      {/* Шапка как в Pipedrive (тикет crm-pipedrive-look/11): шеврон, название с «…» и полным
          в подсказке, под ним серым одной строкой «≈ N ₴ · M угод». */}
      <header className="kanban-col__head">
        <h2 className="kanban-col__name" title={stage.name}>
          {stage.name}
        </h2>
        <p className="kanban-col__sums">
          <UahTotal
            sums={aggregate?.sums ?? {}}
            totalUah={aggregate?.totalUah}
            rateDate={rateDate}
            compact
          />
          {' · '}
          {/* Число — отдельным узлом: по нему e2e сверяет колонку со списком. */}
          <span className="kanban-col__count">{count}</span> {t('kanban.deals', { count })}
        </p>
```
- Что делает: название этапа с полным текстом в `title`, под ним строка «≈ N ₴ · M угод». Число — отдельный узел, слово склоняется ключом `kanban.deals_one/few/many/other` («1 угода», «2 угоди», «5 угод», «21 угода»).
- Почему здесь: тикет, пункт 3. Классы `.kanban-col__sums` и `.kanban-col__count` и число отдельным узлом сохранены, потому что e2e `crm-rates-acceptance.spec.ts` ищет `.kanban-col__sums .uah-total`, а `acceptance.spec.ts` и `crm-rates-acceptance.spec.ts` ждут в `.kanban-col__count` ровно число; e2e нет в списке файлов тикета.
- Без него: шапка остаётся в несколько строк, без склонения; с «N угод» в одном узле e2e сверки колонки со списком упали бы.
- Требование: [Что сделать](../issues/11-kanban-view-switcher-column-heads.md#что-сделать), пункт 3; [Done when](../issues/11-kanban-view-switcher-column-heads.md#done-when), пункт 1
- Риски и пробелы test-ов: мутанты «склонение всегда для 5» и «без `title` у названия» красные в `kanban-page.test.tsx`. Обрезка «…» одной строкой — CSS, его правила проверяет `kanban-css.test.ts`, саму раскладку happy-dom не считает.

## 5. Итог одной строкой: всё лишнее — в подсказку

Code: `apps/web/src/routes/deals/list/uah-total.tsx:32-59` · key lines: 33, 36, 49, 54
```tsx
  const rated = totalUah !== undefined && rateDate !== null
  if (compact && bySum.length === 0) {
    return <span className="uah-total">{format.formatMoney(0, 'UAH')}</span>
  }
  if (!rated && !compact) {
    return (
      <>
        {bySum.map(([currency, text]) => (
          <span key={currency}>{text}</span>
        ))}
        <span className="uah-total__no-rate">{t('totals.noRate')}</span>
      </>
    )
  }
  const hint = [
    ...bySum.map(([, text]) => text),
    // Дата курса — календарный день ГГГГ-ММ-ДД: модуль пишет его без сдвига пояса.
    rated ? t('totals.rate', { date: format.formatDate(rateDate) }) : t('totals.noRate'),
  ].join(' · ')
  // Подсказка — title для мыши и тот же текст скрыто для скринридера (title он читает не всегда).
  return (
    <span className="uah-total" title={hint}>
      {rated
        ? t('totals.uah', { amount: format.formatMoney(totalUah, 'UAH') })
        : bySum.map(([, text]) => text).join(' · ')}
      <span className="visually-hidden"> ({hint})</span>
    </span>
  )
```
- Что делает: вариант `compact` для шапки колонки. Есть курс — «≈ N ₴», подсказка — суммы по валютам и «курс НБУ на <дата>». Курса нет — суммы по валютам через «·», «курс НБУ недоступний» уходит в подсказку. Сумм нет — «0 ₴» без подсказки. Строка итогов списка сделок (без `compact`) не изменилась.
- Почему здесь: решение владельца 2026-12-04 по вопросу 2, вариант А: «≈ N ₴ · M угод», суммы по валютам — в подсказке. Тикет: при ответе Б меняется только функция итога — это она.
- Без него: в узкой колонке не помещается строка с суммами по валютам и пометкой о курсе; пустая колонка показывала бы «сум немає» вместо «0 ₴».
- Требование: [Что сделать](../issues/11-kanban-view-switcher-column-heads.md#что-сделать), пункт 3; [Канбан и боковая панель](../spec.md#канбан-и-боковая-панель-тикеты-09-10-11-13-опись-2123-31)
- Риски и пробелы test-ов: мутанты «без ветки пустой колонки» и «без ветки compact без курса» красные в `kanban-page.test.tsx`.

## 6. Колонки и шевроны

Code: `apps/web/src/routes/deals/kanban.css:59-70` · key lines: 64, 69
```css
.kanban-col__head {
  display: grid;
  gap: 2px;
  padding: 7px 16px 7px 18px;
  background: var(--hover);
  clip-path: polygon(0 0, calc(100% - 10px) 0, 100% 50%, calc(100% - 10px) 100%, 0 100%, 10px 50%);
}

.kanban-col:first-child .kanban-col__head {
  padding-left: 10px;
  clip-path: polygon(0 0, calc(100% - 10px) 0, 100% 50%, calc(100% - 10px) 100%, 0 100%);
}
```
- Что делает: шапка — шеврон: справа стрелка, слева выемка под стрелку соседа; у первой колонки выемки нет. Шапку отделяет фон `--hover`, а не рамка: рамку `clip-path` срезал бы. Колонки 164 px через 4 px, фон и рамка — у области карточек. На телефоне шапка прямоугольная.
- Почему здесь: тикет, пункт 2, — ширина 150–200 px, 6–7 колонок на 1440 px, шеврон как у полосы этапов карточки сделки (`deal-card.css`, `clip-path`). Почему именно 164 px: 7 колонок с промежутками — 1172 px, рабочая область на 1440 px без левой панели (216 px) и полей — около 1196 px.
- Без него: колонки по 272 px, шапки — прямоугольники в рамке.
- Требование: [Что сделать](../issues/11-kanban-view-switcher-column-heads.md#что-сделать), пункты 2 и 4
- Риски и пробелы test-ов: `kanban-css.test.ts` проверяет ширину 150–200 px, `clip-path` у шапок и обрезку строк. Как это выглядит в светлой и тёмной теме — только скриншоты.

## 7. Что сознательно не меняли

- Вкладки этапов на телефоне — как были (тикет, пункт 4).
- Строка итогов списка сделок (`deals-list-page.tsx`) — `UahTotal` без `compact`, поведение прежнее.
- Ключ `lists:listView` теперь не используется на канбане; `lists.json` вне списка файлов тикета.
- E2e-файлы не правились: разметка оставлена совместимой с ними (шаги 2 и 4).

## 8. Как проверено

- `pnpm vitest run apps/web/src/components/view-switcher/view-switcher.test.tsx apps/web/src/routes/deals/kanban-css.test.ts apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/i18n/i18n.test.ts` — exit 0, 78 тестов (под нагрузкой машины часть тестов канбана падала по таймауту и проходила при повторе; `kanban-page.test.tsx` отдельно — exit 0, 52 теста).
- `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx apps/web/src/routes/deals/deal-panel.test.tsx` — exit 0, 65 тестов.
- `gate fast` (lint и typecheck) — exit 0.

## Проверить себя

1. Почему у ссылок переключателя имя задано скрытым текстом, а не `aria-label`?
   - Ответ: e2e выбирает воронку через `getByLabel('Воронка')`, а Playwright сопоставляет и `aria-label`; ссылка «Воронка» дала бы второе совпадение и строгий режим упал бы.
   - Строки: `apps/web/src/components/view-switcher/view-switcher.tsx:26-35`
2. Почему склонение «угод» — отдельный ключ, а не готовый `count` («N угод»)?
   - Ответ: число должно остаться отдельным узлом `.kanban-col__count` — по нему e2e сверяет колонку со списком; `count` склеил бы число со словом.
   - Строки: `apps/web/src/routes/deals/kanban-page.tsx:1418-1419`
3. Что покажет шапка колонки, когда курса НБУ нет?
   - Ответ: суммы по валютам через «·» и число сделок; «курс НБУ недоступний» — только в подсказке и скрытом тексте.
   - Строки: `apps/web/src/routes/deals/list/uah-total.tsx:46-59`
