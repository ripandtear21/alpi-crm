# Code story — crm-pipedrive-look 33: Чипы «Історії»: порядок Pipedrive и счётчики

Kind: pr · Epic: crm-pipedrive-look · Ticket: 33 · PR: - · Language: ru

## 1. Что было не так

Чипы «Історії» стояли в порядке «Усе | Нотатки | Файли | Журнал змін | Задачі» и были без чисел. В Pipedrive порядок другой: «Все», «Заметки (2)», «Задачи (12)», «Файлы», «Журнал изменений», и у чипов есть счётчики. Тикет требует такой же порядок, числа по видам в той же выдаче первой страницы ленты, без отдельного запроса на каждый чип, и «(0)» у пустого вида.
- Требование: [Что сделать](../issues/33-history-chips-order-counts.md#что-сделать), [Карточка сделки](../spec.md#карточка-сделки-тикеты-26-28-29-31-32-33-34-опись-3234)

## 2. Числа одним запросом: корзина не считается, задачи — в охвате чтения

Code: `apps/api/src/timeline/timeline.ts:184-208` · key lines: 194, 197, 198, 200
```ts
async function countsOf(
  c: Ctx,
  type: EntityType,
  id: string,
  taskScope: TaskScopeRole,
): Promise<TimelineCounts> {
  const column = ENTITY_COLUMN[type]
  const { rows } = await sql<{ note: string; task: string; file: string }>`
    select
      (select count(*) from note n
        where ${sql.ref(`n.${column}`)} = ${id} and n.deleted_at is null) as note,
      (select count(*) from task tk
        where ${taskLinked(type, id)}
          and tk.done_at is not null and tk.deleted_at is null
          and ${taskReadPredicate(taskScope, sql.ref('tk.owner_id'))}) as task,
      (select count(*) from file f
        where ${sql.ref(`f.${column}`)} = ${id} and f.deleted_at is null) as file
  `.execute(c.get('db'))
  const row = rows[0]
  return {
    note: Number(row?.note ?? 0),
    task: Number(row?.task ?? 0),
    file: Number(row?.file ?? 0),
  }
}
```
- Что делает: три подзапроса `count(*)` в одном `select`. Заметки и файлы записи считаются без корзины (`deleted_at is null`). Задачи считаются только выполненные, не в корзине и в охвате чтения задач роли: тот же `taskReadPredicate`, что у задач ленты, и та же привязка к записи (`taskLinked`, у контакта — через `task_contact`).
- Почему здесь: тикет называет `apps/api/src/timeline/timeline.ts` среди своих файлов. Правило «удалённые в корзину не считаются» записано в пункте 1 раздела Done when. `taskReadPredicate` вместо простого охвата владельца потребовало раннее ревью: без права «задачи: смотреть» число задач должно быть ноль.
- Без него: заметка или файл в корзине и задача в корзине попали бы в число (каждый такой мутант красит тест API). Без `taskReadPredicate` число показало бы задачи коллеги менеджеру с охватом «свои» и задачи роли без права их видеть (мутант красит тест).
- Требование: [Done when](../issues/33-history-chips-order-counts.md#done-when), пункт 1
- Риски и пробелы test-ов: «Задачі (N)» считает только выполненные задачи, а список под этим чипом показывает и удалённые в корзину. Поэтому N может быть меньше числа строк под чипом. Это сознательное решение: тикет требует не считать корзину. Заметки и файлы слитых сделок не считаются, как их нет и в ленте.

## 3. Числа только у первой страницы и независимо от фильтра

Code: `apps/api/src/timeline/timeline.ts:392-403` · key lines: 394, 401
```ts
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  const counts = firstPage && taskScope ? await countsOf(c, type, entity.value.id, taskScope) : null
  return ok({
    data: page.map(item),
    next_cursor:
      rows.length > limit && last
        ? encodePageCursor(TIMELINE_SORT, { v: last.cursor_at, id: last.id })
        : null,
    ...(counts ? { counts } : {}),
  })
}
```
- Что делает: поле `counts` добавляется к ответу, только когда запрос пришёл без `cursor`. Охват задач (`taskScope`) теперь вычисляется и для первой страницы при любом `?type=`, а не только когда в фильтре есть `task`. Поэтому числа одинаковы у «Усе», «Нотатки» и «Журнал змін».
- Почему здесь: тикет требует числа «в той же выдаче первой страницы, без отдельного запроса на каждый чип».
- Без него: каждая страница «Показати ще» заново считала бы три `count(*)`. Если убрать условие `firstPage`, тест API краснеет на второй странице.
- Требование: [Что сделать](../issues/33-history-chips-order-counts.md#что-сделать), пункт 2
- Риски и пробелы test-ов: на первой странице добавляется один запрос с тремя подзапросами. Индексы под них не проверялись.

## 4. Экран: порядок Pipedrive, число в имени кнопки, без мигания при смене фильтра

Code: `apps/web/src/components/timeline/timeline.tsx:80-107` · key lines: 83, 85, 105, 106
```tsx
  const pages = useHistoryPages(props, filter, root)
  // Числа приходят с первой страницей выбранного фильтра; пока грузится страница другого
  // фильтра, чипы держат прошлые числа, а не мигают без них.
  const fresh = pages.data?.pages[0]?.counts
  const [counts, setCounts] = useState<TimelineCounts | undefined>(fresh)
  if (fresh && fresh !== counts) setCounts(fresh)

  return (
    <div className="timeline">
      {props.canWrite && <Composer {...props} onAdded={refresh} />}
      {props.focus}
      <section className="timeline__history" aria-labelledby="timeline-history">
        <h2 id="timeline-history" className="timeline__title">
          {t('history')}
        </h2>
        <fieldset className="timeline__chips">
          <legend className="visually-hidden">{t('filter.label')}</legend>
          {FILTERS.map((value) => (
            <button
              key={value}
              type="button"
              className={cx('timeline__chip', filter === value && 'timeline__chip--on')}
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {isCounted(value) && counts
                ? t('filter.counted', { label: t(`filter.${value}`), n: counts[value] })
                : t(`filter.${value}`)}
```
- Что делает: запрос страниц «Історії» перенесён из `History` в `Timeline` (`useHistoryPages`), чтобы чипы читали числа первой страницы. Последние полученные числа хранятся в состоянии, поэтому при смене фильтра чипы не теряют числа, пока грузится новая страница. Число стоит в тексте кнопки («Нотатки (2)») и поэтому входит в её доступное имя. После добавления заметки лента сбрасывает кэш, первая страница приходит заново, и счётчик растёт. Порядок задаёт `FILTERS = ['all', 'note', 'task', 'file', 'change']`.
- Почему здесь: тикет называет `timeline.tsx` и пишет, что порядок задаётся в `FILTERS`. Число не скрыто через `aria-hidden`: так велел оркестратор после раннего ревью, чтобы видимая подпись совпадала с доступным именем (WCAG 2.5.3).
- Без него: если сбрасывать числа при смене фильтра, кнопки на время загрузки показывали бы «Нотатки» без числа (мутант красит тест экрана).
- Требование: [Done when](../issues/33-history-chips-order-counts.md#done-when), пункты 2 и 3
- Риски и пробелы test-ов: тесты `deal-card-page.test.tsx` и `focus.test.tsx` теперь ищут чипы по имени с числом («Нотатки (2)», «Задачі (1)»). Скриншоты светлой и тёмной темы при 1440 px здесь не сняты: проверку в интерфейсе делает не исполнитель.

## 5. Что сознательно не меняли

Чипов WhatsApp, писем, документов и счетов нет: в спецификации их функций нет в MVP. Стили чипов (`timeline.css`) не трогали. Подставной клиент ленты отдаёт числа, как API: только без курсора, задачи — только выполненные.

## 6. Как проверено

`pnpm vitest run apps/api/src/timeline/records.test.ts` — exit 0, 17 тестов. `pnpm vitest run apps/web/src/components/timeline/ apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx apps/web/src/i18n/i18n.test.ts` — exit 0. `gate fast` (lint и typecheck) — exit 0. Восемь мутантов (корзина заметок, файлов и задач; невыполненные задачи; охват задач; числа на второй странице; сброс чисел при смене фильтра; число 0 вместо настоящего) — каждый красит тест.

## Проверить себя

1. Почему у роли с охватом задач «все», но без права «задачи: смотреть», «Задачі» показывает 0?
   - Ответ: число задач строится на `taskReadPredicate`, а он без права `tasks.view` даёт `false`, как и для строк задач в ленте.
   - Строки: `apps/api/src/timeline/timeline.ts:195-198`
2. Почему чип «Нотатки (2)» не превращается в «Нотатки» на время загрузки страницы фильтра?
   - Ответ: экран хранит последние полученные числа в состоянии и заменяет их только новыми числами, а не пустым значением страницы, которая ещё грузится.
   - Строки: `apps/web/src/components/timeline/timeline.tsx:83-85`
3. Почему «Задачі (N)» может быть меньше числа строк под этим чипом?
   - Ответ: список задач в ленте показывает и выполненные, и удалённые в корзину, а число считает только выполненные не в корзине.
   - Строки: `apps/api/src/timeline/timeline.ts:195-198`

## 7. Что нашёл review и что осталось

> VERIFIED (48f3047)
>
> Линза «отчёт исполнителя». Подтверждено: countsOf (timeline.ts:184-208) — один SQL с тремя count(*); заметки и файлы без корзины; задачи — только выполненные, не в корзине, через taskReadPredicate (роль без tasks.view → 0); числа только на первой странице и не зависят от ?type=. Утечки нет: те же условия, что у строк ленты, плюс entityFor(…,'read') до подсчёта; тест покрывает охват «свои», «Керівника» и роль без права задач. e2e не ищут чип по точному имени; ключ кэша не изменился. «Задачі (N)» без корзины — так требует п. 1 «Done when».
> Мутант «удержание чисел при смене фильтра» (timeline.tsx:105-106) повторён — тест красный.
> Скриншоты 1440/390, светлая/тёмная — /tmp/claude-502/verify-33/screens/ (390 px: две строки чипов, без горизонтальной прокрутки).
> vitest 96/96; gate fast EXIT=0; build EXIT=0; story-check EXIT=0; CI зелёный.
> Не проверено: остальные 7 мутантов; время подсчёта на большой записи; полный test/e2e локально (правило проекта).
>
> Не проверено: 7 из 8 мутантов (повторён один); индексы и время запроса подсчёта на большой записи; полный test/e2e локально (правило проекта).
