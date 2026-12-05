# Code story — crm-filters 11: Приёмка: меню «Фільтр», канбан, условия, фильтры задач, контактов и организаций, столбцы и предпросмотр, filter_id и /v1/filters ключом, перенос

Kind: pr · Epic: crm-filters · Ticket: 11 · PR: - · Language: ru

## 1. Что было не так

Тикеты 01–29 эпика фильтров сделаны, но сценария приёмки из `spec.md` не было. Ни один тест не проходил все шаги подряд на настоящем API, данных `pnpm seed` и ключе API. Не было и прогона экранов Playwright для меню «Фільтр», канбана, экрана «Задачі» и редактора. Поломка видимости `filter_id` или охвата на стыке тикетов ничем не ловилась сквозным сценарием.
- Требование: [Что сделать](../issues/11-acceptance-e2e.md#что-сделать), [Приёмка владельцем](../spec.md#приёмка-владельцем)

## 2. Ожидаемые наборы считаются по таблицам базы, а не построителем фильтров

Code: `apps/api/src/acceptance/crm-filters.acceptance.test.ts:233-250` · key lines: 234, 237, 245, 246
```ts
  /** Сделки, видные в списке без условия по архиву: не в архиве. */
  const listed = async () => (await dealRows()).filter((d) => !d.archived)

  /** Охват «свои» (deals/scope.ts): свои сделки и общая очередь. */
  const ownScope = (who: Session) => (d: DealRow) => d.ownerId === who.id || d.ownerId === null

  /** Сделки с невыполненной задачей не в корзине — у них «Наступна задача» не пуста. */
  async function dealsWithOpenTasks(): Promise<Set<string>> {
    const rows = await h.owner
      .selectFrom('task')
      .select('deal_id')
      .where('project_id', '=', projectId)
      .where('deleted_at', 'is', null)
      .where('done_at', 'is', null)
      .where('deal_id', 'is not', null)
      .execute()
    return new Set(rows.map((r) => r.deal_id as string))
  }
```
- Что делает: читает сделки и задачи проекта служебной ролью и даёт тесту простые определения: «в списке» — не в архиве; охват «свои» — свои сделки и общая очередь; «Наступна задача — порожньо» — нет невыполненной задачи не в корзине. Шаги сравнивают выдачу API с набором, посчитанным по этим определениям.
- Почему здесь: тикет требует, чтобы набор совпадал «с ожидаемым, посчитанным тестом» (шаг 3). Почему именно прямым чтением таблиц, а не другим способом, — не записано.
- Без него: тест сравнивал бы API с самим собой (тот же `compileFilter`), и ошибка построителя прошла бы незамеченной.
- Требование: [Что сделать](../issues/11-acceptance-e2e.md#что-сделать), шаг 3
- Риски и пробелы test-ов: определения повторяют правила `deals/board.ts` и `deals/scope.ts` своими словами. Если правило поменяют намеренно, тест упадёт и его придётся поправить вместе с правилом.

## 3. «Сьогодні» у полуночи по Киеву — подмена только `Date`

Code: `apps/api/src/acceptance/crm-filters.acceptance.test.ts:767-789` · key lines: 770, 771, 783, 784, 785, 786
```ts
    // «Створено — сьогодні» у полуночи: «сегодня» — день по Киеву, а не по UTC (ADR 0007).
    const afterMidnight = await createDeal(admin, `Північ ${TAG} після`)
    const beforeMidnight = await createDeal(admin, `Північ ${TAG} до`)
    for (const [deal, at] of [
      [afterMidnight, zonedInstant(today, '00:10')],
      [beforeMidnight, zonedInstant(addDays(today, -1), '23:50')],
    ] as const) {
      await h.owner.updateTable('deal').set({ created_at: at }).where('id', '=', deal.id).execute()
    }
    const createdToday = `status=any&filter=${filterParam({
      and: [
        { field: 'createdAt', op: 'eq', value: { relative: 'today' } },
        { field: 'title', op: 'starts_with', value: `Північ ${TAG}` },
      ],
    })}`
    try {
      vi.useFakeTimers({ toFake: ['Date'], now: zonedInstant(today, '00:30') })
      expect(await dealIds(admin, createdToday)).toEqual([afterMidnight.id])
      vi.setSystemTime(zonedInstant(addDays(today, -1), '23:55'))
      expect(await dealIds(admin, createdToday)).toEqual([beforeMidnight.id])
    } finally {
      vi.useRealTimers()
    }
```
- Что делает: ставит двум сделкам время создания 00:10 сегодня и 23:50 вчера по Киеву. Затем подменяет только `Date` на 00:30 сегодня и на 23:55 вчера. Фильтр «Створено — сьогодні» каждый раз находит ровно одну сделку.
- Почему здесь: шаг 6 тикета требует «сьогодні» по поясу проекта у полуночи по Киеву. ADR 0007 записывает, что момент запроса и края дней идут в SQL параметрами из кода, поэтому подмены `Date` достаточно. Подмена только `Date` — образец crm-rates/03.
- Без него: расчёт «сегодня» по UTC (в 00:30 по Киеву в UTC ещё вчера) не ловился бы: обе сделки попадали бы в один UTC-день.
- Требование: [Что сделать](../issues/11-acceptance-e2e.md#что-сделать), шаг 6
- Риски и пробелы test-ов: подмена держится до `finally`. Если API начнёт брать «сейчас» из `now()` базы, подмена перестанет действовать, и шаг упадёт.

## 4. Ключ API: чужой личный фильтр — 404 на всех путях

Code: `apps/api/src/acceptance/crm-filters.acceptance.test.ts:1027-1044` · key lines: 1034, 1035, 1036, 1037, 1038, 1041
```ts
    // Чужие личные — 404: менеджера (шаг 3) и тестового ключа seed.
    const seedKeyFilter = await h.owner
      .selectFrom('saved_filter')
      .select('id')
      .where('project_id', '=', projectId)
      .where('name', '=', 'Ключ API: нові ліди за 7 днів')
      .executeTakeFirstOrThrow()
    for (const id of [managerFilter.id, seedKeyFilter.id]) {
      for (const answer of [
        await n8n.getFilter(id),
        await n8n.page('deals', { filter_id: id }),
        await n8n.updateFilter(id, { name: 'Чужий' }),
        await n8n.deleteFilter(id),
      ]) {
        expect(answer.status, JSON.stringify(answer.body)).toBe(404)
        expect((answer.body as { code: string }).code).toBe('FILTER_NOT_FOUND')
      }
    }
```
- Что делает: ключ «как n8n» (`filterAutomation`, настоящий `fetch` к API на своём порту) обращается к личному фильтру менеджера и к личному фильтру ключа seed: чтение, выдача `/v1/deals?filter_id=`, правка и удаление. Каждый раз ожидается `404 FILTER_NOT_FOUND`.
- Почему здесь: шаг 10 тикета — «чужой личный — 404». Пункт 3 Done when требует, чтобы именно шаг 10 краснел, когда `filter_id` перестаёт проверять видимость.
- Без него: мутант без проверки видимости в `readFilterId` (`apps/api/src/contacts/list.ts:104`) выжил бы. С этой проверкой он даёт `expected 200 to be 404`.
- Требование: [Done when](../issues/11-acceptance-e2e.md#done-when), пункт 3
- Риски и пробелы test-ов: командный фильтр чужой команды проверяет шаг 8, а не ключ: у ключа команды нет.

## 5. Организации — в «Франче», выигранную сделку делает сам сценарий

Code: `apps/api/src/acceptance/crm-filters.acceptance.test.ts:1189-1201` · key lines: 1189, 1190, 1196, 1197, 1201
```ts
    // При объёме 1/20 выигранных сделок у «Франча» может не быть (5 % из 15): администратор
    // выигрывает одну открытую сделку организации, как сделал бы менеджер.
    const toWin = await h.owner
      .selectFrom('deal')
      .select('id')
      .where('project_id', '=', franch)
      .where('deleted_at', 'is', null)
      .where('status', '=', 'open')
      .where('archived_at', 'is', null)
      .where('organization_id', 'is not', null)
      .orderBy('created_at')
      .executeTakeFirstOrThrow()
    await json(await admin.api('POST', `/v1/deals/${toWin.id}/win`, { ...inFranch, body: {} }))
```
- Что делает: перед проверкой условия «Угода: статус = Виграно» администратор выигрывает одну открытую сделку организации в проекте «Франч».
- Почему здесь: у ALPI в seed организаций нет, они есть только у «Франча». При объёме 1/20 у «Франча» 15 сделок, выигранных — 5 %, и в этом прогоне их не было. Требование и цифры записаны в «Результат» тикета.
- Без него: ожидаемый набор был бы пуст, и проверка `toBeGreaterThan(0)` падала бы на данных, а не на поведении.
- Требование: [Приёмка владельцем](../spec.md#приёмка-владельцем), шаг 13
- Риски и пробелы test-ов: страница организаций ключа ALPI в шаге 10 пустая. Её непустоту проверяет только шаг 12 сессией в «Франче».

## 6. Свой проект Playwright `crm-filters`

Code: `playwright.config.ts:80-90` · key lines: 87, 88, 89
```ts
    {
      // Экраны сценария приёмки crm-filters (тикет crm-filters/11): меню «Фільтр» с вкладками и
      // поиском, новый фильтр с относительной датой и группой «АБО», возврат из карточки сделки
      // и переход в канбан, закреплённые, сортировка, «Показати закриті угоди» и отметка
      // застоявшейся сделки на канбане, меню экрана «Задачі», «Попередній перегляд» и столбцы
      // фильтра. Свой стенд и своя база; пояс браузера — пояс проекта seed. Трасса и снимки при
      // падении — общие настройки `use` выше.
      name: 'crm-filters',
      testMatch: 'crm-filters-acceptance.spec.ts',
      use: { viewport: { width: 1440, height: 900 }, timezoneId: 'Europe/Kyiv' },
    },
```
- Что делает: подключает `e2e/crm-filters-acceptance.spec.ts` отдельным проектом со своим стендом и базой. Пояс браузера — Europe/Kyiv, как у проекта seed. Трасса и снимки при падении — из общих настроек `use`.
- Почему здесь: тикет называет `playwright.config.ts` и требует проект `crm-filters` со своим стендом, как у `crm-history`. Комментарий конфига велит ставить новый проект перед `desktop`.
- Без него: экраны шагов 1, 3, 4, 7, 9, 13 и возврат из карточки сделки не попали бы в `pnpm e2e`.
- Требование: [Что сделать](../issues/11-acceptance-e2e.md#что-сделать), «Короткий прогон экранов на Playwright»
- Риски и пробелы test-ов: проект попадает в шард 3/3 (21 тест и 3 стенда против 12 тестов в шарде 2). Время шардов надо сверить по запуску CI. Отметка застоя на канбане лежит рядом с карточкой, а не внутри неё. Первая версия теста искала её внутри и упала в CI.

## 7. Что сознательно не меняли

- Код приложения и seed не менялись. Расхождений поведения со spec не найдено.
- Текст шага 4 тикета («в колонке — по ближайшей следующей задаче») устарел. Тест проверяет решение владельца из spec и тикета 24: «Створено», новые сверху.

## 8. Как проверено

- `pnpm vitest run apps/api/src/acceptance/crm-filters.acceptance.test.ts` — exit 0, 14 тестов.
- Мутации, по одной временной правке, затем откат:
  - `readFilterId` без `findVisibleFilter` (`apps/api/src/contacts/list.ts:104`) — exit 1, красные шаги 8 и 10;
  - `dealsWhere` без охвата при заданном фильтре (`apps/api/src/deals/board.ts:322`) — exit 1, красные шаги 2, 3 и 11.
- `pnpm lint`, `pnpm typecheck` — exit 0; `gate fast` — exit 0.
- `pnpm e2e --project crm-filters` и `pnpm verify` — в CI PR.

## Проверить себя

1. Почему ожидаемые наборы считаются по таблицам базы, а не вторым запросом к API?
   - Ответ: второй запрос прошёл бы через тот же построитель фильтров, и ошибка построителя совпала бы с ожиданием. Простые определения по таблицам независимы от него.
   - Строки: `apps/api/src/acceptance/crm-filters.acceptance.test.ts:233-250`
2. Какую ошибку ловит подмена времени на 00:30 по Киеву и почему не ловит запуск днём?
   - Ответ: «сегодня» по UTC. В 00:30 по Киеву в UTC ещё вчера, и обе сделки — 22:10 и 21:50 UTC — попадали бы в один UTC-день. Днём дни по Киеву и UTC совпадают.
   - Строки: `apps/api/src/acceptance/crm-filters.acceptance.test.ts:767-789`
3. Почему фильтр организаций «Угода: статус = Виграно» проверяется в «Франче», а не в ALPI?
   - Ответ: у ALPI в seed нет организаций. У «Франча» при объёме 1/20 нет выигранных сделок, поэтому сценарий сам выигрывает одну.
   - Строки: `apps/api/src/acceptance/crm-filters.acceptance.test.ts:1189-1201`

## 9. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] у пунктов «Задание CI зелёное», «pnpm verify зелёный» и «pnpm e2e проходит» нет evidence ci-check со ссылкой на зелёный CI — строки ci-check pass на запуск 47467361334 добавит документный PR при закрытии тикета.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 104574 + 50574 = 155148
> Не проверял: мутант list.ts:104 (шаги 8 и 10) — при глубине low повторён один мутант из двух; мутант без RottenMark в e2e — полный pnpm e2e локально запрещён; падение crm-history в запуске 47465757608 на 3510ae8; ручная приёмка владельцем.
