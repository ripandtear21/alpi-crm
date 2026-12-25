# Code story — crm-deals 35: Обязательные поля: организация нового контакта и заполнение при массовой смене этапа

Kind: pr · Epic: crm-deals · Ticket: 35 · PR: - · Language: ru

## 1. Что было не так

Этап мог требовать поле, которое негде заполнить. В окне «Нова угода» организацию получала сделка, но не новый контакт. При массовой смене этапа и массовом выигрыше сделки без обязательных полей уходили в ошибки, а формы, как у массового переноса, не было.
- Требование: [Что сделать](../issues/35-required-forms.md#что-сделать)

## 2. Организация сделки — и новому контакту

Code: `apps/web/src/routes/deals/new-deal-dialog.tsx:621-639` · key lines: 631, 632, 633

```tsx
      ...(createsContact
        ? {
            contact: {
              firstName: firstName.trim(),
              lastName: lastName.trim() || null,
              phones: filled(phones).map((row) => row.value.trim()),
              ...(contactEmails.length > 0 ? { emails: contactEmails } : {}),
              ...(jobTitle.trim() === '' ? {} : { jobTitle: jobTitle.trim() }),
              ...(birthday === '' ? {} : { birthday }),
              ...(language === '' ? {} : { language }),
              // Организация сделки — и новому контакту: иначе этап, которому нужна организация
              // контакта, не принял бы сделку (тикет crm-deals/35). Имеющийся контакт не меняется.
              ...(organization ? { organizationId: organization.id } : {}),
              ...(Object.keys(contactCustom).length > 0 ? { custom: contactCustom } : {}),
            },
          }
        : primaryId !== null
          ? { contactId: primaryId }
          : {}),
```

- Что делает: кладёт выбранную организацию в данные нового контакта. У имеющегося контакта отправляется только его id.
- Почему здесь: сервер поле `contact.organizationId` уже принимал, поэтому меняется экран, а не `POST /v1/deals`: прежние запросы ключом API работают так же.
- Без него: этап, которому нужна организация контакта, не принял бы сделку с новым контактом.
- Требование: [Что сделать](../issues/35-required-forms.md#что-сделать)
- Риски и пробелы test-ов: создание контакта из карточки сделки не менялось. Тесты сервера проверяют организацию в корзине и чужого проекта, ключ API и повтор с тем же `Idempotency-Key`.

## 3. Заполняется только пустое

Code: `apps/api/src/deals/bulk-fill.ts:128-159` · key lines: 139, 140, 143, 144, 145

```ts
async function emptyFields(
  ctx: DealContext,
  row: DealRow,
  { fields, labels = [] }: DealFill,
  { system: needs }: Needs,
): Promise<DealFill> {
  const { amount, currency, expectedCloseDate, organizationId, ownerId } = fields
  const sum =
    needs('amount') &&
    amount != null &&
    currency &&
    !hasAmount(row) &&
    !(await hasDealRow(ctx.db, 'deal_product', row.id))
      ? { amount, currency }
      : {}
  const closing = needs('expectedCloseDate') && row.expected_close_date === null
  const organized = needs('organizationId') && row.organization_id === null
  const owned = needs('ownerId') && row.owner_id === null
  const labelled =
    needs('labels') &&
    labels.length > 0 &&
    ((await dealLabelIds(ctx.db, [row.id])).get(row.id) ?? []).length === 0
  return {
    fields: {
      ...sum,
      ...(expectedCloseDate && closing ? { expectedCloseDate } : {}),
      ...(organizationId && organized ? { organizationId } : {}),
      ...(ownerId && owned ? { ownerId } : {}),
    },
    labels: labelled ? labels : [],
  }
}
```

- Что делает: оставляет из введённого только то, чего у сделки нет и что ей нужно. Сделке со строками товаров сумма и валюта не пишутся.
- Почему здесь: тикет требует одну логику без второй копии, поэтому правила перенесены из массового переноса в общий файл. Ими пользуются все три действия.
- Без него: массовая операция затёрла бы то, что человек уже ввёл, а у сделки с товарами сменилась бы валюта цен.
- Требование: [Что сделать](../issues/35-required-forms.md#что-сделать)
- Риски и пробелы test-ов: поля контакта, участники и товары у каждой сделки свои, форма их называет, но не заполняет.

## 4. Выигрыш: каждой сделке — только то, что требует её воронка

Code: `apps/api/src/deals/bulk-fill.ts:177-183` · key lines: 178, 179, 182

```ts
async function winNeeds(ctx: DealContext, row: DealRow): Promise<Needs> {
  const target = { pipelineId: row.pipeline_id, won: true } as const
  const missing = await STAGE_FIELD_REQUIREMENTS.missingFields(ctx, target, row.custom, row)
  const system = new Set<string>(missing.system?.map((field) => field.code))
  const custom = new Set(missing.fields.map((field) => field.code))
  return { system: (code) => system.has(code), custom: (code) => custom.has(code) }
}
```

- Что делает: спрашивает у общей проверки обязательных полей, чего не хватает сделке для выигрыша, и отдаёт два условия — для системных и для своих полей.
- Почему здесь: выигрывают сделки разных воронок сразу, а форма показывает объединение полей. Нужное каждой сделке выбирает сервер.
- Без него: сделка одной воронки получила бы поле, которого требует только другая.
- Требование: [Что сделать](../issues/35-required-forms.md#что-сделать)
- Риски и пробелы test-ов: берутся все правила воронки, а не этапа, на котором стоит сделка: так же работает одиночный выигрыш. Это решение исполнителя, записано в тикете.

## 5. Смена этапа без значений идёт прежним путём

Code: `apps/api/src/deals/bulk.ts:325-347` · key lines: 328, 344, 345, 346

```ts
    const values = parsedParams(readBulkValues(ctx.params))
    const deal = await lockDeal(trx, id)
    // Сделке, которая уже на этом этапе, значения нужны тоже: так же заполняет и перенос.
    if (deal.stage_id === stageId && values === undefined) return
    const stage = await trx
      .selectFrom('stage')
      .select(['pipeline_id', 'deleted_at'])
      .where('id', '=', stageId)
      // Этап скрытой воронки — как несуществующий (тикет crm-build/33).
      .where(pipelineInAccess(sql.ref('pipeline_id'), ctx.viewer.pipelines))
      .executeTakeFirst()
    if (!stage || stage.deleted_at !== null) throw new BulkRecordError('STAGE_NOT_FOUND')
    // Смена этапа — только в пределах воронки сделки; перенос между воронками — своё действие
    // (deals.move, bulk-change.ts).
    if (stage.pipeline_id !== deal.pipeline_id) {
      throw new BulkRecordError('STAGE_NOT_IN_PIPELINE', 'этап другой воронки')
    }
    const who = { ...ctx, projectId: deal.project_id, actorId: ctx.initiatorId }
    const card = dealContextOf(trx, who)
    if (values !== undefined) {
      applied(await placeOnStage(card, id, stageId, emptyValues(card, values)), requirementsText)
      return
    }
```

- Что делает: если в запросе нет ни `custom`, ни `fill`, действие работает как раньше. Со значениями сделка идёт тем же путём, что и смена этапа в карточке.
- Почему здесь: тикет требует, чтобы операция без `fill` давала тот же результат и не стала медленнее больше чем на 20 %.
- Без него: каждая массовая смена этапа платила бы за проверки, которые ей не нужны.
- Требование: [Что не менять](../issues/35-required-forms.md#что-не-менять)
- Риски и пробелы test-ов: незнакомый ключ в параметрах `deals.stage` по-прежнему пропускается, а не отклоняется.

## 6. Какие воронки у выбранных сделок

Code: `apps/web/src/routes/deals/list/selected-pipelines.ts:31-44` · key lines: 31, 33, 41, 42

```ts
  if (pipelines === undefined) {
    const read = async () => {
      const all = await api.pipelines(projectId)
      return selectedPipelines({ api, projectId, pipelines: all, rows, selection }).read()
    }
    return { key: `unread ${JSON.stringify(selection)}`, read }
  }
  if ('ids' in selection) {
    const pipelineOf = new Map(rows.map((row) => [row.id, row.pipelineId]))
    const known = new Set(selection.ids.map((id) => pipelineOf.get(id)))
    // Отмеченная строка ушла из загруженных (список пересортировали): её воронка неизвестна.
    const found = pipelines.filter((pipeline) => known.has(undefined) || known.has(pipeline.id))
    return { key: found.map((pipeline) => pipeline.id).join(), read: async () => found }
  }
```

- Что делает: берёт воронки отмеченных сделок из строк списка. Экран не прочитал воронки — читает их сам. Воронку строки узнать нельзя — считает нужными все.
- Почему здесь: форма выигрыша до запуска должна знать, чьи поля показать.
- Без него: при сбое чтения воронок форма молчала бы, будто ничего не требуется.
- Требование: [Результат](../issues/35-required-forms.md#результат)
- Риски и пробелы test-ов: выбор сделан по фильтру — на каждую воронку уходит по одному запросу счётчика.

## 7. Форма выигрыша говорит о том, чего не узнала

Code: `apps/web/src/routes/deals/list/bulk-forms.tsx:241-270` · key lines: 246, 247, 261, 264, 265

```tsx
  const pipelines = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'selected-pipelines', selected.key),
    queryFn: selected.read,
    // Сделки переходят из воронки в воронку: у каждого открытия окна — свой ответ. Пока окно открыто,
    // он тот же: иначе счётчики всех воронок считались бы заново, сколько бы раз сюда ни вернулись.
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  })
  const required = useRequiredFill({
    sources,
    places: (pipelines.data ?? []).map((pipeline) => ({ pipeline, to: { won: true } })),
  })
  const read = () => {
    const at = wonAt.read()
    const values = required.read()
    if (at === null || values === null) return null
    return { ...(at === '' ? {} : { wonAt: at }), ...values }
  }
  return (
    <BulkForm {...form} blocked={pipelines.isPending || required.pending} read={read}>
      <MomentInput label={t('fields.wonAt')} field={wonAt} />
      {pipelines.isPending && <Progress label={tLists('bulk.requiredLoading')} />}
      {pipelines.isError && (
        <RequiredFailed busy={pipelines.isFetching} onRetry={() => void pipelines.refetch()} />
      )}
      {required.view}
    </BulkForm>
  )
}
```

- Что делает: читает воронки один раз на открытие окна и ждёт ответа до запуска. При отказе показывает предупреждение с повтором, а запуск разрешает.
- Почему здесь: по решению в тикете непрочитанные правила запуск не запрещают: сервер проверит всё сам.
- Без него: счётчики всех воронок считались бы заново при каждом возврате в окно браузера.
- Требование: [Результат](../issues/35-required-forms.md#результат)
- Риски и пробелы test-ов: снимка предупреждения нет, оно проверено тестами.

## 8. Отмена: сменили ли этап или статус после операции

Code: `apps/api/src/history/bulk-undo/deal-fields.ts:315-340` · key lines: 324, 335, 336, 337

```ts
async function movedAfter(
  trx: Transaction<Database>,
  ids: readonly string[],
  operationIds: readonly string[],
): Promise<Map<string, LaterRow>> {
  const { rows } = await sql<LaterRow>`
    with own as (
      select entity_id, max(coalesce(recorded_at, occurred_at)) as last_at
      from change_log
      where entity_type = 'deal' and ${anyOf('entity_id', ids)}
        and ${anyOf('operation_id', operationIds)}
      group by entity_id
    )
    select distinct on (c.entity_id) c.id, c.entity_id, c.field,
      coalesce(c.recorded_at, c.occurred_at) as occurred_at,
      c.actor_id, c.actor_api_key_id, c.actor_intake_source_id
    from change_log c
    join own on own.entity_id = c.entity_id
    where c.entity_type = 'deal' and ${anyOf('c.entity_id', ids)} and c.source is null
      and c.field in ('stageId', 'status')
      and coalesce(c.recorded_at, c.occurred_at) >= own.last_at
      and (c.operation_id is null or not ${anyOf('c.operation_id', operationIds)})
    order by c.entity_id, coalesce(c.recorded_at, c.occurred_at) desc, c.id desc
  `.execute(trx)
  return new Map(rows.map((row) => [row.entity_id, row]))
}
```

- Что делает: ищет в истории сделки последнюю смену этапа или статуса после отменяемой операции. Смена воронки всегда меняет и этап, поэтому отдельно не ищется.
- Почему здесь: «после» определяется так же, как в общем движке отмены, — по времени вставки строки истории.
- Без него: выиграли с суммой, потом поставили на этап, где сумма обязательна, — отмена выигрыша стёрла бы сумму.
- Требование: [Результат](../issues/35-required-forms.md#результат)
- Риски и пробелы test-ов: строки второй операции и её отмены тоже считаются сменой, поэтому при отмене двух операций в обратном порядке заполненное первой остаётся. Смену этапа из Pipedrive отмена не видит, а статус оттуда — если операция сама статуса не писала. Обе границы — в тикете.

## 9. Отмена: заполненное остаётся, место возвращается

Code: `apps/api/src/history/bulk-undo/deal-fields.ts:349-368` · key lines: 353, 355, 356, 358

```ts
function keepFilled(plan: RecordPlan, moved: LaterRow | undefined): RecordPlan {
  const { action } = plan
  if (action.kind !== 'revert') return plan
  const stays =
    moved === undefined
      ? plan.items.find((i) => i.field === 'status' && i.outcome === 'skipped')
      : { reason: 'CHANGED_AFTER' as const, laterEdit: laterEdit(moved), laterChangeId: moved.id }
  if (!stays) return plan
  const values = action.values.filter(({ field }) => !isFilled(field))
  return {
    ...plan,
    items: plan.items.map((i) =>
      isFilled(i.field) && i.outcome === 'reverted'
        ? { ...i, ...stays, field: i.field, outcome: 'skipped', change: null }
        : i,
    ),
    action: values.length > 0 ? { kind: 'revert', values } : { kind: 'none' },
  }
}

```

- Что делает: убирает заполненные поля из того, что вернёт отмена, и показывает их в отчёте пропущенными. Этап или статус самой операции возвращается, если их не меняли.
- Почему здесь: правило действует только для переноса, смены этапа и выигрыша: они заполняют поля. Отмену массовой суммы или ответственного оно не касается.
- Без него: сделка осталась бы на этапе или выигранной с пустым обязательным полем.
- Требование: [Результат](../issues/35-required-forms.md#результат)
- Риски и пробелы test-ов: статус, который сменил Pipedrive, замечается, только если его писала сама операция; граница записана в тикете.

## 10. Что сознательно не меняли

- `POST /v1/deals`: организация сделки сама новому контакту не ставится, её называют в запросе.
- Общий движок отмены и правило ADR 0006 «поле, изменённое после операции, не трогается». Возможное продолжение описано в границах тикета.
- Уведомления о задачах: ответственный ставится только сделке без ответственного, а с ней задачи не переходят.

## 11. Как проверено

- Прогон [51812874671](https://github.com/ripandtear21/alpi-crm/actions/runs/51812874671), код `4f49da47` (до правок после проверки), зелёный: формат, типы, все тесты в шести частях, 36 поломок из 36 пойманы, замер, снимки.
- Замер в нём, 1000 сделок без `fill`, медиана main → тикет: смена этапа 4555 → 4486 мс, выигрыш 3853 → 3797 мс.
- Прогон [51815318063](https://github.com/ripandtear21/alpi-crm/actions/runs/51815318063), код `e2ced1c4` (с правками после проверки): формат, типы, все тесты в шести частях, замер и снимки зелёные. Замер на 1000 сделок без `fill`, main → тикет: смена этапа 3217 → 3374 мс (+4,9 %), выигрыш 2828 → 2873 мс (+1,6 %). Три задания поломок из пяти красные, в каждом по одной поломке: нужный тест падал, но скрипт его не узнал. Vitest сокращает до 40 знаков имя, которое `it.each` собирает из `$name`.
- Прогон [51816265612](https://github.com/ripandtear21/alpi-crm/actions/runs/51816265612), код `5947fbad` (добавлен тест отмены массовой смены ответственного), зелёный: только поломки, 53 из 53 пойманы. Предел длины имён на ветке bench снят, имена берутся из отчёта JSON.
- Локально тесты не запускались.

## Проверить себя

1. Сделку массово выиграли и заполнили сумму, потом перевели на другой этап. Что вернёт отмена выигрыша и что оставит?
   - Ответ: сделка снова станет открытой, потому что статус после операции никто не менял. Сумма останется: этап сменили, и там она может быть обязательной.
   - Строки: `apps/api/src/history/bulk-undo/deal-fields.ts:334-337`, `apps/api/src/history/bulk-undo/deal-fields.ts:352-368`
2. Массово выигрывают сделки двух воронок. Дату закрытия требует только вторая, а в форме её ввели. Почему сделка первой воронки её не получит?
   - Ответ: перед записью сервер узнаёт, чего не хватает именно этой сделке для выигрыша в её воронке. Дата в этот список не входит.
   - Строки: `apps/api/src/deals/bulk-fill.ts:143-143`, `apps/api/src/deals/bulk-fill.ts:177-183`
3. Список воронок не прочитался, и повтор тоже не удался. Можно ли запустить массовый выигрыш и что будет со сделками без обязательных полей?
   - Ответ: можно. Форма предупредит, но не запретит, а проверит сервер: такие сделки останутся на месте и попадут в журнал ошибок.
   - Строки: `apps/web/src/routes/deals/list/bulk-forms.tsx:261-266`

## 12. Что нашёл review и что осталось

> VERIFIED
>
> Act on: none
> Consider: две массовые операции, отменённые в обратном порядке, у первой не возвращают этап (так было и раньше) и не очищают заполненное — отдельный тикет в общем механизме отмены.
> Noted: смену этапа или статуса, пришедшую из Pipedrive, отмена не замечает; время отмены большой операции с заполнением не измерено.
> Dismissed: права, корзина, чужой проект, сделки с товарами, прежний `POST /v1/deals` — проверены, ошибок нет.
>
> Review depth: max — риск тикета, scale 2026-12
> Review tokens: 830967
