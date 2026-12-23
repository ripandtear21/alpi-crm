# Code story — crm-build 24: Контакты, поиск и задачи менеджера быстры на настоящем объёме данных

Kind: pr · Epic: crm-build · Ticket: 24 · PR: - · Language: ru

## 1. Что было не так

На 220 тыс. сделок менеджер ждал канбан больше секунды, контакты — 8 секунд, а счётчик контактов, поиск по фамилии и «Дублі» не отвечали за 30 секунд. Для каждого контакта база заново перебирала все сделки менеджера, чтобы решить, виден ли он. Проверка PR нашла ещё два случая: фильтр «имя человека АБО другое условие» в «Задачах» обрывался через 10 секунд, а счётчик показывал ≈ 114 тыс. контактов вместо 37 тыс. Несколько таких запросов занимали все соединения, и ждали уже все.
- Требование: [Что сделать](../issues/24-manager-speed-real-volume.md#что-сделать)

## 2. Правило видимости контактов разложено на части

Code: `apps/api/src/contacts/scope.ts:46-64` · key lines: 49, 54, 60, 61, 62
```ts
export const DEAL_RULE: ContactScopeRule = (eb, scope, viewer) => {
  const primary = (state: RawBuilder<SqlBool>) => sql<SqlBool>`exists (
    select 1 from deal d
    where d.primary_contact_id = contact.id and ${state}
      and d.merged_into_id is null and ${dealInScope(sql.ref('d.owner_id'), scope, viewer)}
  )`
  const participant = (state: RawBuilder<SqlBool>) => sql<SqlBool>`exists (
    select 1 from deal_participant p join deal d on d.id = p.deal_id
    where p.contact_id = contact.id and ${state}
      and d.merged_into_id is null and ${dealInScope(sql.ref('d.owner_id'), scope, viewer)}
  )`
  const live = sql<SqlBool>`d.deleted_at is null`
  const together = sql<SqlBool>`d.deleted_at = contact.deleted_at`
  return eb.or([
    primary(live),
    participant(live),
    sql<SqlBool>`(contact.deleted_at is not null and (${primary(together)} or ${participant(together)}))`,
  ])
}
```
- Что делает: контакт виден, если он основной в доступной сделке, или участник доступной сделки, или ушёл в корзину вместе с такой сделкой. Раньше это было одно условие, теперь — отдельные, и в каждом контакт ищется равенством по id.
- Почему здесь: файл назван в тикете, и правило здесь одно для списка, счётчика, поиска, фильтра, дублей и корзины. При равенстве база сама выбирает: пойти по индексу от одного контакта или один раз собрать контакты всех доступных сделок. Корзина отдельно, потому что сравнивает отметку самого контакта и собрать её заранее нельзя.
- Без него: время растёт как число контактов, умноженное на число сделок.
- Требование: [Что сделать, п. 1](../issues/24-manager-speed-real-volume.md#что-сделать)
- Риски и пробелы test-ов: `scope.test.ts` сравнивает с прежним правилом все сочетания. Какой план выберет база, зависит от её статистики: сразу после большой загрузки, до обновления статистики, он может быть хуже.

## 3. Поиск ступенями

Code: `apps/api/src/search/search.ts:160-171` · key lines: 164, 167, 169
```ts
export async function rankedRows<T>(
  db: Kysely<Database>,
  build: (matches: TextMatches) => { execute(): Promise<T[]> },
): Promise<T[]> {
  for (const threshold of STRONG_SIMILARITIES) {
    await setSimilarityThreshold(db, threshold)
    const rows = await build('similar').execute()
    if (rows.length > GROUP_SIZE) return rows
  }
  await setSimilarityThreshold(db, WORD_SIMILARITY_THRESHOLD)
  return build('all').execute()
}
```
- Что делает: сначала ищет только сильно похожие имена и названия. Набралось больше десяти — это и есть ответ. Нет — ищет всё, как раньше.
- Почему здесь: файл назван в тикете. Выдача упорядочена по похожести, поэтому менее похожие всё равно стояли бы ниже полной группы.
- Без него: на частую фамилию база проверяла доступ и считала похожесть у десятков тысяч записей ради десяти строк.
- Требование: [Что сделать, п. 2](../issues/24-manager-speed-real-volume.md#что-сделать)
- Риски и пробелы test-ов: редкий запрос проходит до трёх поисков вместо одного; по номеру сделки в малой базе это 12 мс вместо 5. Совпадение выдачи с полным поиском держит `search.test.ts`.

## 4. Связанная запись в фильтре — набор, а не поиск для каждой строки

Code: `apps/api/src/filters/compile.ts:752-756` · key lines: 753, 755, 756
```ts
const dealContactExists: RecordExists = (own, scope, viewer) => sql<SqlBool>`(
  (deal.primary_contact_id in (
    select contact.id from contact
    where contact.deleted_at is null and contact.merged_into_id is null and ${own}) is true)
  and (${dealShowsContactSql(viewer)} or ${rowExists(sql`${RELATED_ROWS.contact} and ${scope}`)}))`
```
- Что делает: один раз собирает подходящих людей и смотрит, есть ли среди них контакт сделки. Право видеть контакт чаще всего решает сама сделка, и только иначе его ищут отдельно. `is true` не даёт базе превратить условие в соединение таблиц. Организация сделки и люди задачи — тоже набором.
- Почему здесь: файл назван в тикете, условия фильтра собираются в нём для всех списков.
- Без него: сколько людей найдёт «містить …», база не знает. У «Задач» она перебирала 1,5 млрд пар «связь задачи — человек», а у сделок искала контакт заново для каждой и читала в 12–17 раз больше страниц базы, чем первая версия PR.
- Требование: [Что сделать, п. 2](../issues/24-manager-speed-real-volume.md#что-сделать)
- Риски и пробелы test-ов: у страницы сделок с обязательным условием по контакту осталось соединение (`joinedDealContact`), потому что оно останавливается на последней строке страницы. Равенство выдачи обеих форм держит `related-rows.test.ts`, чтения — `read-volume.test.ts`; у самой этой страницы чтения сравнены только замером в тикете.

## 5. Счётчик говорит правду

Code: `apps/api/src/filters/page.ts:185-188` · key lines: 185, 186, 188
```ts
  const exact = await withinTime(db, exactMs, () => count(rows))
  if (exact !== null) return { count: exact, approximate: false }
  const capped = await count(rows.limit(EXACT_COUNT_LIMIT))
  return { count: capped, approximate: capped === EXACT_COUNT_LIMIT }
```
- Что делает: считает все строки, но не дольше секунды. Не успел — считает до 10 000 и, если набралось, отвечает «не меньше 10 000»; экран пишет «10 000+».
- Почему здесь: файл назван в замечании проверки PR; функция одна у счётчиков сделок, контактов и организаций.
- Без него: выше 10 000 отвечала оценка планировщика, и у менеджера она ошибалась втрое.
- Требование: [Условия замера](../issues/24-manager-speed-real-volume.md#условия-замера)
- Риски и пробелы test-ов: на 220 тыс. сделок точный счёт всегда успевал, запасной путь проверен только в `query-limit.test.ts`. Не успевший счётчик стоит до секунды сверх обычного.

## 6. Названия связей задач — вместе со списком

Code: `apps/api/src/tasks/list.ts:175-200` · key lines: 176, 185, 188
```ts
export async function withLinkNames(c: Ctx, page: TaskListPage): Promise<TaskListPage> {
  const titles = await recordTitles(
    c,
    page.data.flatMap((task) => [
      ...(task.dealId === null ? [] : [{ entityType: 'deal', entityId: task.dealId }]),
      ...(task.organizationId === null
        ? []
        : [{ entityType: 'organization', entityId: task.organizationId }]),
      ...task.contactIds.map((entityId) => ({ entityType: 'contact', entityId })),
    ]),
    { live: true },
  )
  const name = (type: string, id: string | null) =>
    id === null ? null : (titles.get(titleKey(type, id)) ?? null)
  return {
    ...page,
    data: page.data.map((task) => ({
      ...task,
      names: {
        deal: name('deal', task.dealId),
        organization: name('organization', task.organizationId),
        contacts: task.contactIds.map((id) => name('contact', id)),
      },
    })),
  }
}
```
- Что делает: собирает сделки, организации и людей всей страницы и узнаёт их названия тремя запросами к базе. Записи не видно — `null`, экран пишет «Немає доступу».
- Почему здесь: названия берёт та же функция, что и отчёт отката: права и имя в ней уже проверены. `live` добавлен, потому что у задачи запись из корзины названия не раскрывает, как и её карточка.
- Без него: экран спрашивал карточку каждой связи отдельно, 489 задач давали 507 запросов, а закрытые записи — 404 в консоли.
- Требование: [Что сделать, п. 3](../issues/24-manager-speed-real-volume.md#что-сделать)
- Риски и пробелы test-ов: названия приходят только с `include=names`, ответ без него прежний. `list-names.test.ts` сверяет названия с тем, какие карточки человек может открыть.

## 7. Предел времени у чтения

Code: `apps/api/src/http/query-limit.ts:32-40` · key lines: 37, 38, 39
```ts
/** Настройки чтения транзакции `trx`: предел команды, без JIT и память на наборы. */
export async function limitReadQueries(
  trx: Transaction<Database>,
  timeoutMs: number,
): Promise<void> {
  await sql`select set_config('statement_timeout', ${String(timeoutMs)}, true),
    set_config('jit', 'off', true),
    set_config('hash_mem_multiplier', ${HASH_MEM_MULTIPLIER}, true)`.execute(trx)
}
```
- Что делает: командам чтения ставит предел (по умолчанию 10 секунд), выключает JIT — компиляцию плана — и даёт больше памяти на наборы из шага 4. Последний аргумент `true` значит «до конца транзакции»: соединение уходит в пул без этих настроек.
- Почему здесь: вызов стоит в открытии транзакции запроса. Фоновые задачи, миграции и загрузка из Pipedrive её не открывают, а запись эту функцию не вызывает. Выгрузка CSV сделок и выбор массовой операции берут только память, `roomForSets`.
- Без него: один медленный запрос держит соединение сколько угодно, и остальные люди ждут.
- Требование: [Что сделать, п. 4](../issues/24-manager-speed-real-volume.md#что-сделать)
- Риски и пробелы test-ов: предел — у каждой команды SQL, а не у запроса целиком. Число 10 секунд — значение по умолчанию, принято управляющей сессией 2026-12-23, не решение владельца. Память у выбора массовой операции тестом не держится. Польза от выключенного JIT не измерена: на стенде его не было.

## 8. Понятный отказ

Code: `apps/api/src/app.ts:367-376` · key lines: 368, 371, 372
```ts
        if (isQueryTimeout(error)) {
          console.warn(`API: запрос дольше предела времени: ${c.req.method} ${c.req.path}`)
          // У записи предел есть только у отката изменений ключа (history/key-undo): фильтра там
          // нет, короче нужен период.
          return problem(c, 503, 'QUERY_TIMEOUT', {
            detail: SAFE_METHODS.has(c.req.method)
              ? 'The query took too long. Narrow the filter and try again.'
              : 'The operation took too long; nothing was changed. Choose a shorter period and try again.',
          })
        }
```
- Что делает: остановленный базой запрос отвечает `503 QUERY_TIMEOUT` с советом сузить фильтр. У записи предел есть только у отката изменений ключа, и там совет — период короче. В журнал идут только метод и путь.
- Почему здесь: это общий обработчик ошибок API, и отказ одинаков у всех разделов.
- Без него: человек видел бы общую ошибку 500, а в журнал попал бы текст SQL.
- Требование: [Что сделать, п. 4](../issues/24-manager-speed-real-volume.md#что-сделать)
- Риски и пробелы test-ов: тот же код базы приходит, если запрос отменил её администратор; ответ будет таким же.

## 9. Экран говорит, что ещё считает

Code: `apps/web/src/routes/deals/list/list-view.tsx:710-714` · key lines: 710, 712
```tsx
              {!denied && !known && (
                <span className="list-count list-count--none">
                  {t(count.isError ? 'countFailed' : 'countPending')}
                </span>
              )}
```
- Что делает: пока счётчика нет, на его месте «Рахуємо…»; не пришёл — «Кількість невідома», и прежнее число не остаётся. Список роли закрыт — о числе ни слова. В выборе «всё по фильтру» неизвестное число тоже словами.
- Почему здесь: счётчик и раньше шёл отдельным запросом, строки его не ждали. Не хватало слов и постоянного места.
- Без него: число появлялось внезапно и сдвигало соседние кнопки, а при отказе не было ничего.
- Требование: [Условия замера](../issues/24-manager-speed-real-volume.md#условия-замера)
- Риски и пробелы test-ов: сдвиг проверен в Chromium на 1440 и 375 px; автотест держит слова, а не положение.

## 10. Защита от возврата

Code: `apps/api/src/contacts/read-volume.test.ts:227-252` · key lines: 235, 242, 246, 247
```ts
  async function heaviest(
    path: string,
    person = manager,
  ): Promise<{ rows: number; pages: number; text: string; body: unknown }> {
    commands = []
    const res = await person.call(app, 'GET', path, { project: projectId })
    const body: unknown = await res.json()
    expect(res.status, JSON.stringify(body)).toBe(200)
    const asked = commands.filter(({ sql: text }) => /^\s*(select|with)\b.*\bfrom\b/is.test(text))
    expect(asked.length).toBeGreaterThan(0)
    let worst = { rows: 0, text: '' }
    let pages = 0
    await withProject(h.appDb, projectId, async (trx) => {
      for (const { sql: text, parameters } of asked) {
        const { rows } = await trx.executeQuery<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
          CompiledQuery.raw(`explain (analyze, buffers, format json) ${text}`, [...parameters]),
        )
        const plan = rows[0]?.['QUERY PLAN'][0]?.Plan
        if (!plan) throw new Error('нет плана')
        pages = Math.max(pages, pagesRead(plan))
        const read = rowsRead(plan)
        if (read > worst.rows) worst = { rows: read, text }
      }
    })
    return { ...worst, pages, body }
  }
```
- Что делает: выполняет запрос экрана, повторяет каждую его команду SQL с настоящим планом, складывает прочитанные строки и берёт страницы базы. Больше четырёх проходов по данным, а у пары условий по связям — восьми, — тест красный. У условия по контакту или организации сделки страниц — не больше, чем без него, плюс проход по таблицам.
- Почему здесь: условие требует проверять план или число строк, а не секунды: время зависит от машины. Поиск по индексу у каждой сделки строк почти не читает, поэтому там считаются страницы.
- Без него: следующее условие «или» в правиле вернуло бы перебор, и на малых данных этого никто бы не заметил.
- Требование: [Условия замера](../issues/24-manager-speed-real-volume.md#условия-замера)
- Риски и пробелы test-ов: на коде до тикета красные 15 запросов из 19, на первой версии PR — пары условий у «Задач» и «Организаций», на второй — страницы у сделок. Рост медленнее «контакты × сделки» тест может пропустить.

## 11. Что сознательно не меняли

Модель прав, row-level security, схема базы и индексы. Цель достигнута без новых индексов, поэтому запись и загрузка из Pipedrive не замедлились.

## 12. Как проверено

- `pnpm vitest run apps/api/src/contacts/scope.test.ts --maxWorkers 1` exit 0: прежнее правило против нового.
- `pnpm vitest run apps/api/src/contacts/read-volume.test.ts --maxWorkers 1` exit 0: прочитанные строки и страницы, память выгрузки CSV.
- `pnpm vitest run apps/api/src/tasks/list-names.test.ts --maxWorkers 1` exit 0: названия связей.
- `pnpm vitest run apps/api/src/http/query-limit.test.ts --maxWorkers 1` exit 0: предел, пул, запись и CSV без предела.
- `pnpm vitest run apps/api/src/search/search.test.ts --maxWorkers 1` exit 0: выдача поиска прежняя.
- `pnpm vitest run apps/api/src/filters/related-rows.test.ts --maxWorkers 1` exit 0: прежние условия по связям против новых.
- `pnpm vitest run apps/web/src/routes/deals/list/lists.test.tsx --maxWorkers 1` exit 0: «10 000+», отказ счётчика, итог под отказом, выбор без числа.
- Прежний и новый сервер на одной базе: 3813 одинаковых ответов из 3813 по ролям и ключам. Мутанты: 24 из 24 пойманы, у двух доработок — 28 из 28 и 11 из 11. Замеры — в «Результате» тикета.

## Проверить себя

1. Почему условие корзины вынесено отдельно, а не оставлено рядом с «сделка не в корзине»?
   - Ответ: оно сравнивает отметку удаления самого контакта, и с ним база не может один раз собрать контакты доступных сделок.
   - Строки: `apps/api/src/contacts/scope.ts:46-64`
2. Почему полная группа на первой ступени поиска — окончательный ответ?
   - Ответ: выдача упорядочена по похожести, а всё, что ступень отсекла, похоже меньше и стояло бы ниже.
   - Строки: `apps/api/src/search/search.ts:160-171`
3. Почему предел не портит следующий запрос на том же соединении?
   - Ответ: настройка действует до конца транзакции, а запись её не получает вовсе.
   - Строки: `apps/api/src/http/query-limit.ts:32-40`

## 13. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Тикет crm-build/24. Проверены правки запросов до 952a0f01 двумя проверяющими; после них — слияние main без конфликтов и документы, голова 351ef114. Полное ревью записано отдельным комментарием `MAX-REVIEW: VERIFIED`.
>
> Act on: none
> CI: прогон 51396013845 на 351ef114 — зелёный.
>
> Could not verify: второй замер ещё идёт; скорость Railway не измерялась.
> Consider: none
> Noted: остатки — в тикете crm-build/26: три запроса под нагрузкой 20 менеджеров дольше 2 с, редкие сочетания фильтров, выгрузка CSV при «контакт або інше».
> Dismissed: none
> Review depth: max — Risk: high в тикете, scale 2026-12
> Review tokens: 262495
