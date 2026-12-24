# Code story — crm-build 33: Доступ к воронке по роли

Kind: pr · Epic: crm-build · Ticket: 33 · PR: - · Language: ru

## 1. Что было не так

Воронки и их сделки видел каждый, у кого есть право смотреть сделки. Закрыть одну воронку для роли было нельзя: охват «свои», «команда», «все» смотрит только на ответственного, а сделки общей очереди видны всем.
- Требование: [Что сделать](../issues/33-pipeline-access.md#что-сделать)

## 2. Охват сделки спрашивает и воронку

Code: `apps/api/src/deals/scope.ts:112-120` · key lines: 117, 118, 119
```ts
export function dealInScope(deal: DealColumns, scope: Scope, viewer: Viewer): RawBuilder<SqlBool> {
  const owner =
    scope === 'all'
      ? undefined
      : sql<SqlBool>`(${deal.owner} is null or ${ownerInScope(deal.owner, scope, viewer)})`
  if (viewer.pipelines === 'all') return owner ?? sql<SqlBool>`true`
  const pipeline = pipelineInAccess(deal.pipeline, viewer.pipelines)
  return owner === undefined ? pipeline : sql<SqlBool>`(${owner} and ${pipeline})`
}
```
- Что делает: к условию об ответственном добавляет условие «воронка сделки открыта роли». Общая очередь стоит внутри первой половины, поэтому закрытую воронку она не открывает. У роли «все воронки» запрос прежний.
- Почему здесь: пункт 3 тикета требует одного правила в общих функциях охвата. Файл назван в тикете.
- Без него: списки, счётчики, суммы, поиск и карточка показывали бы закрытые сделки.
- Требование: [Что сделать](../issues/33-pipeline-access.md#что-сделать), [Скорость](../issues/33-pipeline-access.md#скорость)
- Риски и пробелы test-ов: условие с несколькими воронками читает больше строк; замер — в «Результате» тикета.

## 3. Роль без нового ключа видит все воронки

Code: `packages/shared/src/permissions.ts:213-224` · key lines: 213, 217, 223
```ts
  const rawPipelines = input.pipelines === undefined ? 'all' : input.pipelines
  let pipelines: PipelineAccess = 'all'
  if (rawPipelines !== 'all') {
    if (!Array.isArray(rawPipelines)) return fail('pipelines', 'ожидается «all» или список')
    if (rawPipelines.length === 0) return fail('pipelines', 'нужна хотя бы одна воронка')
    const ids = new Set<string>()
    for (const id of rawPipelines) {
      if (typeof id !== 'string' || !UUID.test(id)) return fail('pipelines', 'ожидается id воронки')
      ids.add(id.toLowerCase())
    }
    pipelines = [...ids].sort()
  }
```
- Что делает: читает воронки роли: нет ключа — все, есть список — хотя бы один id. Другое значение, в том числе `null`, — отказ.
- Почему здесь: роли хранятся в JSON, и сохранённые раньше ключа не имеют. Файл назван в тикете.
- Без него: прежние роли потеряли бы доступ к сделкам или понадобилась бы миграция.
- Требование: [Что сделать](../issues/33-pipeline-access.md#что-сделать), [Done when](../issues/33-pipeline-access.md#done-when)
- Риски и пробелы test-ов: пустой список приходит только в обход экрана: экран его не отправляет.

## 4. Закрытая воронка — как несуществующая

Code: `apps/api/src/pipelines/access.ts:15-28` · key lines: 26
```ts
export async function findPipeline(
  db: Kysely<Database>,
  access: PipelineAccess,
  id: string,
  { lock = false }: { lock?: boolean } = {},
) {
  if (!UUID.test(id)) return undefined
  const query = db
    .selectFrom('pipeline')
    .select(['id', 'code', 'name', 'position', 'is_upsell', 'archived_at'])
    .where('id', '=', id)
    .where(pipelineInAccess(sql.ref('pipeline.id'), access))
  return (lock ? query.forUpdate() : query).executeTakeFirst()
}
```
- Что делает: находит воронку, если она открыта роли. Иначе ответ тот же, что для несуществующего id.
- Почему здесь: пункты 2 и 6 тикета: по прямой ссылке — 404, а перенос, создание и допродажа требуют доступа к воронке назначения.
- Без него: сделку можно было бы создать в закрытой воронке или перенести туда.
- Требование: [Что сделать](../issues/33-pipeline-access.md#что-сделать)
- Риски и пробелы test-ов: код новой воронки, занятый закрытой, по-прежнему отвечает 409: по нему можно догадаться, что она есть.

## 5. Своей ролью доступ не расширить

Code: `apps/api/src/roles/guard.ts:101-105` · key lines: 103, 104
```ts
function opensPipelines(actor: PipelineAccess, before: PipelineAccess, after: PipelineAccess) {
  if (actor === 'all' || before === 'all') return false
  if (after === 'all') return true
  return after.some((id) => !before.includes(id) && !actor.includes(id))
}
```
- Что делает: не даёт редактору роли открыть кому-либо воронку, закрытую ему самому. Убрать воронку из роли он может.
- Почему здесь: пункт 10 тикета: доступ меняет тот, кто меняет роли, а не сама закрытая роль.
- Без него: руководитель с правом на роли открыл бы закрытую воронку через роль другого участника.
- Требование: [Что сделать](../issues/33-pipeline-access.md#что-сделать)
- Риски и пробелы test-ов: нет.

## 6. Строка остаётся, закрытая сделка в ней — нет

Code: `apps/api/src/deals/scope.ts:55-62` · key lines: 59, 60
```ts
export function dealInClosedPipeline(
  dealId: RawBuilder<unknown>,
  access: PipelineAccess,
): RawBuilder<SqlBool> {
  if (access === 'all') return sql<SqlBool>`false`
  return sql<SqlBool>`exists (select 1 from deal closed where closed.id = ${dealId}
    and not ${pipelineInAccess(sql.ref('closed.pipeline_id'), access)})`
}
```
- Что делает: отвечает, стоит ли сделка, на которую ссылается строка, в закрытой воронке. По нему задача, уведомление, журнал и доставка вебхука не называют сделку.
- Почему здесь: пункт 5 тикета: исполнитель видит задачу без названия и ссылки на сделку.
- Без него: название закрытой сделки читалось бы в списке задач, а id — в журнале.
- Требование: [Что сделать](../issues/33-pipeline-access.md#что-сделать)
- Риски и пробелы test-ов: стёртую сделку условие не узнаёт: журнал проекта прячет строки о ней от роли со списком отдельно.

## 7. Общий фильтр не выдаёт закрытое

Code: `apps/api/src/filters/closed-refs.ts:13-30` · key lines: 18, 19, 29
```ts
export async function closedRefs(
  c: Ctx,
  filters: readonly FilterGroup[],
): Promise<ReadonlySet<string>> {
  const pipelines = await requestPipelines(c)
  if (pipelines === 'all') return new Set()
  const named = [...new Set(JSON.stringify(filters).toLowerCase().match(UUIDS) ?? [])]
  if (named.length === 0) return new Set()
  const db = c.get('db')
  const places = await db
    .selectFrom('pipeline')
    .select(['id', 'id as pipeline_id'])
    .where('id', 'in', named)
    .unionAll(db.selectFrom('stage').select(['id', 'pipeline_id']).where('id', 'in', named))
    .execute()
  const closed = places.filter((place) => !pipelineAllowed(pipelines, place.pipeline_id))
  return new Set([...closed.map(({ id }) => id), ...(await closedDealIds(db, pipelines, named))])
}
```
- Что делает: находит в условиях сохранённого фильтра id закрытых воронок, их этапов и сделок. Такие условия не применяются и в ответ не попадают, их число — в `unavailableConditions`.
- Почему здесь: пункт 2 тикета называет сохранённые фильтры. Правило то же, что у условий по скрытым полям.
- Без него: фильтр администратора показал бы роли id закрытой воронки.
- Требование: [Что сделать](../issues/33-pipeline-access.md#что-сделать)
- Риски и пробелы test-ов: фильтр «воронка = закрытая» показывает роли все доступные ей сделки и пометку об условии.

## 8. Журнал проекта ищет закрытое и в подробностях

Code: `apps/api/src/audit/routes.ts:199-217` · key lines: 203, 213, 215
```ts
function visibleRow(access: PipelineAccess) {
  if (access === 'all') return sql<SqlBool>`true`
  const open = (column: string) => pipelineInAccess(sql.ref(column), access)
  return sql<SqlBool>`(l.action <> 'project.preset_applied'
    and case l.entity_type
      when 'pipeline' then ${pipelineInAccess(sql`l.entity_id::uuid`, access)}
      when 'stage' then exists (select 1 from stage s
        where s.id = l.entity_id::uuid and ${open('s.pipeline_id')})
      when 'intake_source' then exists (select 1 from intake_source s
        where s.id = l.entity_id::uuid and ${open('s.pipeline_id')})
      else true end
    and (${ROW_DEAL} is null
      or exists (select 1 from deal d where d.id = ${ROW_DEAL} and ${open('d.pipeline_id')}))
    and not ${dealInClosedPipeline(sql`(l.details ->> 'mergedDealId')::uuid`, access)}
    and not exists (select 1 from pipeline p left join stage s on s.pipeline_id = p.id
      where not ${open('p.id')}
        and (strpos(lower(l.details::text), p.id::text) > 0
          or strpos(lower(l.details::text), s.id::text) > 0)))`
}
```
- Что делает: убирает записи о закрытых воронках, этапах, источниках и сделках и записи, где их id есть в подробностях.
- Почему здесь: проверка по всем маршрутам нашла id закрытой воронки в записи о создании поля.
- Без него: участник с правом на настройки проекта узнавал бы закрытые воронки из журнала.
- Требование: [Что сделать](../issues/33-pipeline-access.md#что-сделать)
- Риски и пробелы test-ов: записи о правах роли, где названа закрытая воронка, такому участнику тоже не видны.

## 9. Поиск идёт от видимых сделок

Code: `apps/api/src/search/visible-deals.ts:83-97` · key lines: 84, 88, 97
```ts
  const { rows } = await sql<{ n: number } & (DealRow | { [column in keyof DealRow]: null })>`
    with visible as materialized (
      select id, title, status, archived_at, primary_contact_id from deal
      where deleted_at is null and merged_into_id is null
        and ${dealInScope(dealColumns(), scopes.deals, viewer)}
      limit ${limit + 1}
    ), size as materialized (select count(*)::int as n from visible)${contacts},
    found as (${found})
    select size.n, r.* from size left join (
      select v.id, v.title, v.status, v.archived_at, v.primary_contact_id, f.rank, ${first} as linked
      from (select id, max(rank) as rank from found group by id) f join visible v on v.id = f.id
      order by linked desc, f.rank desc, v.title, v.id limit ${GROUP_SIZE + 1}
    ) r on true
    order by r.linked desc, r.rank desc, r.title, r.id`.execute(db)
  if ((rows[0]?.n ?? 0) > limit) return null
```
- Что делает: сначала собирает видимые роли сделки и только у них считает похожесть на запрос. Видимых больше предела — ответа нет, и ищет обычный запрос.
- Почему здесь: раздел «Скорость» тикета называет поиск. Обычный запрос перебирает похожие сделки всего проекта и отбрасывает закрытые последними.
- Без него: у роли с одной малой воронкой поиск по фамилии занимал до 0,9 с.
- Требование: [Скорость](../issues/33-pipeline-access.md#скорость)
- Риски и пробелы test-ов: тест сверяет выдачу с обычным запросом, а скорость проверил только замер — числа в «Результате» тикета.

## 10. Ответственный вне доступа — предупреждение

Code: `apps/api/src/deals/owner-access.ts:25-35` · key lines: 30, 33
```ts
export async function ownerAccessWarning(
  { db, actorId }: { db: Kysely<Database>; actorId: string | null },
  ownerId: string | null,
  pipelineId: string,
): Promise<DealWarnings> {
  if (ownerId === null || ownerId === actorId) return {}
  const access = await loadMemberAccess(db, ownerId)
  return access !== null && !pipelineAllowed(access.permissions.pipelines, pipelineId)
    ? { warnings: ['OWNER_PIPELINE_HIDDEN'] }
    : {}
}
```
- Что делает: после назначения проверяет роль нового ответственного. Закрыта воронка — ответ несёт предупреждение, экран показывает его.
- Почему здесь: пункт 9 тикета: назначение не запрещается.
- Без него: сделка ушла бы человеку, который её не увидит, и никто бы об этом не узнал.
- Требование: [Что сделать](../issues/33-pipeline-access.md#что-сделать)
- Риски и пробелы test-ов: перенос в другую воронку, если ответственного не меняют, и массовая передача не предупреждают.

## 11. Новый маршрут не пройдёт мимо проверки

Code: `apps/api/src/deals/pipeline-access.test.ts:822-837` · key lines: 827, 829
```ts
  it('маршрут с прямым чтением сделок не остаётся без проверки', () => {
    const app = createApp({ auth: {} as never, db: {} as never })
    const routes = [
      ...new Set(app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`)),
    ]
    const listed = (route: string) => NO_DEALS.has(route) || Object.hasOwn(CHECKED, route)
    expect(
      routes.filter((route) => !listed(route)),
      'маршрута нет в списках: покажет ли он сделку закрытой воронки?',
    ).toEqual([])
    expect(
      [...NO_DEALS, ...Object.keys(CHECKED)].filter((route) => !routes.includes(route)),
      'маршрута больше нет в приложении',
    ).toEqual([])
    expect(Object.keys(CHECKED).filter((route) => NO_DEALS.has(route))).toEqual([])
  })
```
- Что делает: сверяет маршруты приложения со списками теста: «сделок нет» и «проверен двумя ролями». Маршрут вне списков — красный тест.
- Почему здесь: «Done when» тикета требует этого прямо.
- Без него: новый маршрут, который читает сделки, показал бы закрытые, и тесты остались бы зелёными.
- Требование: [Done when](../issues/33-pipeline-access.md#done-when)
- Риски и пробелы test-ов: маршрут, ошибочно внесённый в «сделок нет», тест не ловит.

## 12. Что сознательно не меняли

Приём заявок, загрузка и синхронизация с Pipedrive воронками роли не ограничены. События уходят на адрес проекта обо всех сделках, как раньше: это описано в `docs/setup/integrations-api.md`. Остальные права ролей, row-level security и применённые миграции не тронуты; новая миграция 0090 добавляет только индекс.
- Требование: [Что не менять](../issues/33-pipeline-access.md#что-не-менять)

## 13. Как проверено

- Локально тесты не запускались: их, lint и typecheck прогоняет GitHub.
- Временная ветка `bench/crm-build-33-checks`, прогон 51668530480, код с #520 и миграцией 0090: `pnpm typecheck` — exit 0, формат без правок, `pnpm vitest run` по 24 путям — exit 0, 3853 test-а прошли, 1 пропущен. Дальше добавились слияние #523 и предел 5000: их проверил CI на `72fd424b`.
- После замечаний проверки PR, код с #522: прогон 51677008545 — `pnpm typecheck` — exit 0, `pnpm vitest run` — exit 0, 274 файла, 5183 test-а прошли, 2 пропущены. Потом менялись только документы и переносы строк от форматтера.
- Временная ветка `bench/crm-build-33-mutants`: намеренные поломки по одной правке. Прогоны 51651772804 и 51652101675 — пойманы 10, прогон 51665243462 — ещё 7: предел и охват в поиске от видимых, правило контакта, связи сделок в истории, отчёте отмены и списке слияний. Прогон 51677009039 — ещё 12, все пойманы: «Позначити все прочитаним», роль пропала, id заглавными буквами в журнале, предупреждения, числа отмены, доставки за сутки, порядок воронок поля, маршруты воронки.
- Замер на 220 тысячах выдуманных сделок, прогон 51664885160, — в «Результате» тикета. Ровно с пределом 5000 полные запросы не гонялись.
- 8 снимков роли и создания воронки: `.scratch/crm-build/evidence/33-*.png`, 390 и 1440 px, светлая и тёмная тема, выдуманные данные, без сервера.

## Проверить себя

1. Менеджер отвечает за сделку в воронке, закрытой его роли. Что он увидит?
   - Ответ: саму сделку — нет, даже по ссылке; задачу к ней — да, без названия сделки. Охват «свои» воронку не открывает.
   - Строки: `apps/api/src/deals/scope.ts:135-144`
2. Почему у роли «все воронки» запросы к базе не изменились?
   - Ответ: условие о воронке добавляется только роли со списком; у остальных возвращается прежнее условие об ответственном.
   - Строки: `apps/api/src/deals/scope.ts:112-120`
3. Руководитель видит одну воронку из двух и меняет роль менеджера. Что ему запрещено?
   - Ответ: открыть менеджеру воронку, закрытую ему самому, или все сразу. Убрать воронку он может.
   - Строки: `apps/api/src/roles/guard.ts:101-105`

## 14. Что нашёл review и что осталось

> VERIFIED
>
> Повторная проверка исправлений и слияния с #522 на 6b5a02e2: скрытые уведомления не считаются и не отмечаются прочитанными, новых утечек закрытой воронки нет, обязательные системные поля работают; 12 из 12 поломок пойманы.
> Act on: none
> CI: прогон 51679258950 на 6b5a02e2 — зелёный.
>
> Could not verify: скорость изменённых запросов задач и счётчика доставок `deliveries24h` на большом журнале — только оценка по коду
> Consider: `apps/api/src/deals/scope.ts:91` — каждый id идёт отдельным параметром: отмена операции больше чем на 65 535 сделок человеком со списком воронок ответит 500, данные не меняются; `apps/api/src/fields/fields.ts` — архив и удаление поля, частично закрытого роли
> Noted: тикет, строка 108 — порядок записи телефона контакта описан неточно, итог верный
> Dismissed: none
> Review depth: max — полное ревью ветки, затем узкая перепроверка исправлений, scale 2026-12
> Review tokens: not measured

Code: `apps/api/src/deals/scope.ts:91-91` · key lines: 91

```ts
    .where('id', 'in', asked)
```
