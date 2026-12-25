# Code story — crm-pipedrive-sync

Kind: epic · Epic: crm-pipedrive-sync · Language: ru

## Начало

Компания переходит из Pipedrive в свою CRM. К дню перехода в CRM должны лежать все данные Pipedrive в том же виде: пользователи, воронки, поля, организации, контакты, сделки с товарами, задачи, заметки, метки, файлы и история сделок. Эпик `crm-pipedrive-sync` сверяет CRM с Pipedrive и переносит данные. До дня перехода проект CRM работает как зеркало: данные приходят только из Pipedrive, а менеджеры, ключи API и приём регистраций менять их не могут.

Что сделано. Клиент Pipedrive на API v2 с учётом суточного бюджета запросов. Модель синхронизации в базе: флаг зеркала, маршрут воронки, курсоры, проблемы синхронизации. Запись каждой сущности отдельным модулем. Команда `pipedrive-sync` с пробным прогоном, первичной загрузкой и отчётом. Фоновые задачи: опрос изменений, ночная сверка, история сделок и файлы. Экран состояния для администратора. Локальный стенд, на котором владелец может попробовать загрузку. Потом тикеты 30–44: локальный стенд, скорость загрузки и исправления по итогам пробных загрузок на данных, похожих на настоящие.

- Требование: [Приёмка владельцем](spec.md#приёмка-владельцем)

Все сорок два PR эпика имеют свою story: её написал исполнитель и влил в тот же PR. Поэтому ни одна глава ниже не собрана по diff. Главы идут в порядке слияния PR в `main`, а не по номерам тикетов. Номеров 18 и 22 в эпике нет: приёмник вебхука и день перехода по отзыву критика ушли в эпик запуска, их тексты лежат в `.scratch/crm-pipedrive-sync/for-launch/`. Тикеты 30–44 добавлены по ходу эпика: тикет 30 — локальный стенд, 31 — скорость загрузки, 32 и 33 — расширение пробного прогона, остальные — ошибки, найденные пробной загрузкой.

Каждый PR тикета — отдельная глава, в каждой по одному главному шагу с кодом: проверка story требует хотя бы один шаг в главе, поэтому шагов здесь столько же, сколько глав, а не пять–десять. Шаг взят из story этого PR, полный разбор тикета лежит в `stories/<номер>-….md`. Ключевые для понимания эпика шаги: учёт бюджета запросов (01), время из Pipedrive (02), режим зеркала (04), первичная загрузка (15), ночная сверка (16), скорость поиска ссылок (31), выбор проекта записи (39) и память сверки (40). Каждый шаг читается по голове своего PR — последнему коммиту его ветки. Тикет 40 (PR #532) в `main` ещё помечен как открытый: его story не получила шага о результате ревью, потому что отметка «готово» и этот шаг приходят в том же документальном PR, что и эта story.

## PR #316 · 01 — Клиент Pipedrive: API v2, страницы курсором, учёт бюджета токенов

Клиент, который уже ходил в Pipedrive за фильтрами, умел только API v1 и не считал расход суточного бюджета токенов. Основные сущности Pipedrive (сделки, контакты, организации, задачи) с 2026-08-01 доступны только в v2, а v2 листает курсором. Теперь клиент обходит списки курсором, считает вес каждого запроса в токенах, не отправляет запрос сверх заданного предела, а `403` после `429` принимает за остановку, а не за обычную ошибку.

### 1. Счётчик расхода и предел maxTokens

Code: `apps/api/src/pipedrive-filters/client.ts:161-175` · key lines: 161
```ts
  function charge(weight: number, what: string): void {
    if (blocked) throw blockedError()
    if (maxTokens !== null && spent + weight > maxTokens) {
      throw new PipedriveBudgetExceeded(
        `Бюджет токенов Pipedrive исчерпан: израсходовано ${spent} из ${maxTokens}, ${what} стоит ${weight}`,
      )
    }
    const day = utcDay(now())
    if (day !== today) {
      today = day
      spentToday = 0
    }
    spent += weight
    spentToday += weight
  }
```
- Что делает: перед каждой отправкой, включая повтор после `429`, проверяет блокировку и предел. Если запрос вывел бы расход за `maxTokens`, бросает `PipedriveBudgetExceeded`, и `fetch` не вызывается. Иначе прибавляет вес к общему счётчику и к счётчику суток (UTC); со сменой суток дневной счётчик обнуляется.
- Почему здесь: п. 3 и 4 тикета; проверка стоит до `send`, поэтому запрос сверх предела не уходит.
- Без него: фоновые загрузки (тикеты 19, 20) не смогут остановиться на своей доле суток.
- Требование: [Что сделать, п. 3–4](issues/01-pipedrive-client-v2-budget.md#что-сделать); [Лимиты API](spec.md#лимиты-api-тикеты-01-19-20)
- Риски и пробелы test-ов: вес списывается до ответа — и за запрос, который упал по сети. Сутки считаются по UTC; Pipedrive сбрасывает бюджет в полночь по поясу своего сервера, этот пояс не записан. Остаток самого Pipedrive (`x-ratelimit-*`, `x-daily-requests-left`) запоминается в `remember` и виден в `budget()`; название дневного заголовка `x-daily-requests-left` в документах проекта не подтверждено — его снимет тикет 05.


## PR #318 · 03 — Номер Pipedrive в карточке и поиске; сделка, контакт и организация по pipedrive_id через API

Сервисы компании хранят числовые id сделок и персон Pipedrive, а менеджеры привыкли искать сделку по номеру. Номер берётся из `external_link` (таблица «id записи CRM — id в другой системе»). Он показан строкой в карточке сделки, ищется в быстром поиске и отбирается параметром `pipedrive_id` в списках сделок, контактов и организаций. Если у записи две ссылки на Pipedrive, показывается самая ранняя; ревью отметило, что после объединения записей это зависит от того, как тикет 02 ведёт время ссылки.

### 2. Отбор по номеру — подзапрос по ссылке под RLS

Code: `apps/api/src/contacts/contacts.ts:381-388` · key lines: 383, 384, 385, 386
```ts
export function pipedriveLinked(entity: PipedriveEntity, pipedriveId: number) {
  return sql<string>`(
    select entity_id::uuid from external_link
    where entity_type = ${entity}
      and source = ${PIPEDRIVE_SOURCE}
      and external_id = ${String(pipedriveId)}
  )`
}
```

- Что делает: даёт подзапрос id записи `entity` со ссылкой Pipedrive `pipedriveId`. Его ставят в `where('id', 'in', …)` список сделок, поиск контакта, список организаций и быстрый поиск. Номер сравнивается строкой в десятичной записи.
- Почему здесь: тикет говорит, что id Pipedrive — внешняя ссылка, отдельного столбца нет; spec («Модель данных») — «Отдельных столбцов `pipedrive_id` нет». Таблица `external_link` под row-level security (ADR 0001), поэтому ссылка другого проекта не видна. Место — `contacts/contacts.ts`: сделки и организации уже берут общее из `contacts/*`; ранняя проверка это решение приняла.
- Без него: отбора по номеру нет, а условие на проект пришлось бы писать вручную в каждом маршруте.
- Требование: [Что сделать, п. 2](issues/03-pipedrive-deal-number.md#что-сделать)
- Риски и пробелы test-ов: изоляция держится только на политике RLS, явного `project_id` в подзапросе нет. Тест «ключ проекта B находит только свои записи с тем же номером» это проверяет. Ссылка, записанная с нулями впереди («012345»), отбором не найдётся.


## PR #317 · 02 — Модель синхронизации: флаг зеркала, маршрут воронок, курсоры, вебхуки, проблемы, несопоставленные значения, время из Pipedrive

Это основа всего эпика. Миграция 0059 добавляет флаг `project.pipedrive_mirror`, маршрут воронки в проект, курсоры опроса, входящие события вебхука, проблемы синхронизации (хранят только id и код, без имён и телефонов) и таблицу значений, которым нет места в CRM. Две вещи сделаны отдельно. Время создания и изменения записи из Pipedrive роль приложения вставить не может, поэтому его пишет функция с проверками. Триггер `deal_touch`, который двигал «Час оновлення» сделки при каждой заметке, пропускает транзакцию синхронизации.

### 3. Время из Pipedrive: проверки до записи

Code: `packages/db/migrations/0059_pipedrive_sync_model.ts:267-314` · key lines: 267, 272, 276, 286, 296, 308
```ts
      if coalesce(current_setting('app.sync_source', true), '') <> 'pipedrive' then
        raise exception
          'время Pipedrive пишется только в транзакции синхронизации (app.sync_source = pipedrive)'
          using errcode = 'insufficient_privilege';
      end if;
      v_project := nullif(current_setting('app.project_id', true), '')::uuid;
      if v_project is null then
        raise exception 'проект не выставлен' using errcode = 'insufficient_privilege';
      end if;
      v_allowed := case p_entity ${allowed} else null end;
      if v_allowed is null then
        raise exception 'сущность % не принимает время Pipedrive', p_entity
          using errcode = 'invalid_parameter_value';
      end if;
      if p_times is null or jsonb_typeof(p_times) <> 'object' or p_times = '{}'::jsonb then
        raise exception 'пустой набор: % не принимает время Pipedrive без столбцов', p_entity
          using errcode = 'invalid_parameter_value';
      end if;
      for v_key in select k from jsonb_object_keys(p_times) as k loop
        if not (v_key = any (v_allowed)) then
          raise exception 'столбец %.% не принимает время Pipedrive', p_entity, v_key
            using errcode = 'invalid_parameter_value';
        end if;
        if jsonb_typeof(p_times -> v_key) <> 'string' then
          raise exception 'столбец %.% не принимает время Pipedrive: нужна строка времени',
            p_entity, v_key
            using errcode = 'invalid_parameter_value';
        end if;
      end loop;
      if not exists (
        select from public.external_link l
        where l.project_id = v_project and l.entity_type = p_entity and l.source = 'pipedrive'
          and l.entity_id = p_id::text
      ) then
        raise exception 'запись % % не связана с Pipedrive в текущем проекте', p_entity, p_id
          using errcode = 'insufficient_privilege';
      end if;
      -- Имена столбцов — из белого списка (проверены выше) и всё равно через %I.
      select string_agg(format('%I = ($1 ->> %L)::timestamptz', k, k), ', ')
        into v_set
        from jsonb_object_keys(p_times) as k;
      execute format('update public.%I set %s where id = $2 and project_id = $3', p_entity, v_set)
        using p_times, p_id, v_project;
      get diagnostics v_count = row_count;
      if v_count = 0 then
        raise exception 'запись % % не связана с Pipedrive в текущем проекте', p_entity, p_id
          using errcode = 'insufficient_privilege';
      end if;
```
- Что делает: `pipedrive_apply_source_times(p_entity, p_id, p_times)` пишет время записи из Pipedrive. Перед записью идут проверки по порядку: флаг синхронизации, проект транзакции, сущность и столбцы из белого списка `SOURCE_TIMES`, ссылка `external_link` с `source = 'pipedrive'` в этом проекте, сама запись в этом проекте. Любая неудача — исключение, ничего не изменено. После `stage_changed_at` сделки функция ставит то же время последнему входу в текущий этап (`deal_stage_entry`). Триггер 0043 при вставке записал этот вход «сейчас».
- Почему здесь: тикет, п. 6. Белый список — столбцы `created_at`/`updated_at`/`stage_changed_at`, на которые у роли приложения нет права `INSERT`. Это сверено тестом с правами базы. `deal_product.created_at` роль вставляет сама, его в списке нет.
- Без него: без условия `project_id = $3` подложная ссылка в проекте A на сделку проекта B меняла бы время сделки B (тест «сделка другого проекта» ловит такой мутант).
- Требование: [Что сделать, п. 6](issues/02-sync-model.md#что-сделать)
- Риски и пробелы test-ов: флаг `app.sync_source` защитой не является — его выставляет любая роль. Защита — проверка проекта и ссылки; это записано в комментарии миграции. Время контакта, организации, файла и задачи проверено только белым списком, без отдельного теста записи.


## PR #322 · 07 — Справочники 1:1: маршрут воронок, воронки и этапы, причины проигрыша, типы задач, каталог товаров

Без воронок, этапов, причин проигрыша, типов задач и товаров нельзя записать ни сделку, ни задачу, ни строку товара. Модуль пишет справочники в CRM: воронки только по маршруту и с кодом маршрута, пустые воронки — в архив, причины проигрыша — группой и причиной по префиксу, отключённые типы задач — в архив. Удалённое в Pipedrive уходит в архив или в корзину, если CRM оно не нужно. Ревью не нашло теста на воронку, удалённую в Pipedrive, и не смогло проверить, возвращает ли v2 удалённые записи: токена не было.

### 4. Воронки: только по маршруту, код маршрута, пустые — в архив

Code: `apps/api/src/pipedrive-sync/dictionaries.ts:274-296` · key lines: 275, 277, 284, 295
```ts
  const linkedStages = await linkedIds(trx, 'stage')
  for (const route of input.routes) {
    const pd = live.get(route.pipedrivePipelineId)
    if (!pd) continue
    let pipelineId = await findLinked(trx, 'pipeline', pd.id)
    const holder = await trx
      .selectFrom('pipeline')
      .select('id')
      .where('code', '=', route.pipelineCode)
      .executeTakeFirst()
    if (holder && holder.id !== pipelineId) {
      pass.issues.push({
        entity: 'pipeline',
        pipedriveId: pd.id,
        code: PIPELINE_CODE_TAKEN,
        blocking: true,
      })
      continue
    }
    const name = fitName(pd.name, NAME_MAX, `Pipedrive ${pd.id}`)
    const position = pd.order_nr ?? 0
    const archived = input.pipelinesWithDeals && !input.pipelinesWithDeals.has(pd.id)
    if (pipelineId === null) {
```

- Что делает: обходит маршруты проекта, а не воронки Pipedrive. Поэтому воронка без маршрута в CRM не появляется, и проблема `NO_ROUTE` здесь не поднимается. Если код маршрута занят другой воронкой проекта, воронка не пишется, и поднимается блокирующая проблема `PIPELINE_CODE_TAKEN`. Если переданы сделки, воронка без сделок становится архивной; без сделок (опрос, тикет 16) архив по пустоте не трогается. Этапы пишутся в порядке `order_nr` Pipedrive, срок неактивности — `rottingDays` (1…3650, иначе `null`).
- Почему здесь: тикет — «воронка без маршрута по-прежнему — проблема `NO_ROUTE`», проверка — «проблема `NO_ROUTE` не поднимается до появления её сделок». Решение владельца по В1 — «пустые — архивными». Почему сделки передаются входом, а не читаются из Pipedrive здесь: тикет говорит «из архива или выборки», и архив делает тикет 15.
- Без него: воронка «без маршрута» оказалась бы в каком-то проекте; при занятом коде вставка падала бы на `unique (project_id, code)` и откатывала весь проект.
- Требование: [Что сделать, п. 2](issues/07-dictionaries-and-routes.md#что-сделать)
- Риски и пробелы test-ов: имена Pipedrive длиннее 80 знаков обрезаются (ограничение `pipeline.name`). Поля v2 (`order_nr`, `is_deal_rot_enabled`, `days_to_rotten`, `is_deleted`) взяты из документации, на настоящем Pipedrive не проверены — это ручная проверка тикета 23.


## PR #323 · 08 — Поля 1:1 как в Pipedrive, в том числе поля «Франча»

Владелец решил, что на время перехода поля переносятся один к одному. В проекте заводятся только поля, у которых есть данные. Поля брони и пакетов не заводятся: их заменяют строки товаров (тикет 27). Поля об оплате остаются обычными полями сделки. Значения ложатся в `custom` записи, а то, что не нашло пары, — в `pipedrive_unmapped`. Если тип поля в Pipedrive сменился, тип в CRM остаётся прежним, проход не падает, а открывается проблема `FIELD_TYPE_CHANGED`.

### 5. Значения записи в `custom`, остальное — в `pipedrive_unmapped`

Code: `apps/api/src/pipedrive-sync/fields.ts:548-574` · key lines: 553, 554, 560, 563, 566, 568, 569, 573
```ts
  const custom: Record<string, FieldValue> = {}
  const unmapped: Record<string, unknown> = {}
  const unmappedFields: string[] = []
  for (const [key, raw] of values) {
    const pd = fields.get(key)
    if (pd && isPurchaseField(entity, pd.name)) {
      unmapped[key] = raw
      continue
    }
    const linkedId = fieldLinks.get(key)
    const crm = linkedId === undefined ? undefined : crmFields.get(linkedId)
    // Тип в Pipedrive сменился (FIELD_TYPE_CHANGED) — значение нового вида в CRM не пишется.
    const sameType = !pd || crmFieldType(pd.type) === crm?.type
    const value =
      crm && sameType
        ? await convert(trx, key, crm.type as FieldType, raw, optionLinks, pd?.options ?? [])
        : null
    if (crm && value !== null) {
      custom[crm.code] = value
    } else {
      unmapped[key] = raw
      unmappedFields.push(key)
    }
  }

  await writeUnmapped(trx, entity, String(pdId), unmapped)
  return { custom, unmappedFields }
```

- Что делает: каждое непустое значение записи Pipedrive v2 переводит по ссылке поля в значение CRM (`convert`): вариант по id Pipedrive, несколько вариантов, сумма с валютой, интервал дат, время, адрес, пользователь по ссылке `user`. Остальные типы проверяет `normalizeFieldValue`. Если тип поля в Pipedrive не совпадает с типом в CRM, значение не переводится. Что не легло, уходит в `pipedrive_unmapped`: поле без ссылки, неизвестный вариант, валюта вне EUR/UAH/USD, пользователь без ссылки. Ключ этого поля возвращается для проблемы `UNMAPPED_FIELD`. Значения брони и пакетов тоже уходят в `pipedrive_unmapped`, но без проблемы.
- Почему здесь: тикет, п. 4 — функция `mapCustomValues`, которой пользуются тикеты 09 и 11. Четвёртый аргумент — описания полей: без них не отличить поле брони от нового поля. Проблемы поднимает вызывающий (`raiseUnmappedFields`) после своей транзакции: `raiseIssue` пишет своей транзакцией (тикет 02).
- Без него: значения полей Pipedrive не попали бы в карточку, а непереносимые потерялись бы.
- Требование: [Что сделать, п. 4, 6](issues/08-fields-one-to-one.md#что-сделать)
- Риски и пробелы test-ов: форма составных значений v2 (`value`/`until`, `value`/`currency`, адрес с `value`) взята из руководства Pipedrive по переходу на v2. На настоящих данных её не проверяли: это сделает тикет 23 у владельца. Ссылки полей читаются на каждую запись (комментарий `shortcut:`).


## PR #324 · 04 — Режим зеркала: записи из Pipedrive только для чтения до дня перехода

Флаг зеркала лежал в базе, но API его не читал: сессия и ключ могли менять сделки зеркала, а приём регистраций писал во входящие. Теперь слой после контекста проекта и до `Idempotency-Key` отвечает `409 PROJECT_MIRROR_READ_ONLY` на запись в разделы из одного списка, а тест перебирает все маршруты приложения. Приём регистраций тоже отказывает, `GET /project` отдаёт режим, над страницей показана полоса. Слой действует только на HTTP: фоновые задачи, поставленные до включения зеркала, дорабатывают; это отдано тикету 15.

### 6. Слой: флаг проекта и отказ 409

Code: `apps/api/src/middleware/mirror-mode.ts:90-105` · key lines: 92, 93, 98, 99, 100
```ts
export function mirrorMode() {
  return createMiddleware<ProjectEnv>(async (c, next) => {
    if (isMirrorWrite(c)) {
      const project = await c
        .get('db')
        .selectFrom('project')
        .select('pipedrive_mirror')
        .where('id', '=', c.get('projectId'))
        .executeTakeFirst()
      if (project?.pipedrive_mirror !== false) {
        return problem(c, 409, 'PROJECT_MIRROR_READ_ONLY')
      }
    }
    await next()
  })
}
```

- Что делает: только у запроса записи к разделу из списка читает `pipedrive_mirror` транзакцией проекта и отвечает `409 PROJECT_MIRROR_READ_ONLY` (RFC 9457). Нет строки проекта — тоже отказ.
- Почему здесь: тикет называет файл и код ответа; роль приложения читает `project` (0059 права не меняла).
- Без него: флаг зеркала ничего не делает.
- Требование: [Что сделать, п. 1](issues/04-mirror-read-only.md#что-сделать)
- Риски и пробелы test-ов: запись в обход HTTP (синхронизация, фоновые задачи pg-boss, поставленные до включения зеркала) слой не останавливает — по п. 6 тикета это так и задумано для синхронизации; про задачи, поставленные раньше, — в разделе «Что сознательно не меняли».


## PR #325 · 05 — Пробный прогон: числа нашего Pipedrive без персональных данных

Решения владельца зависели от чисел, которых не было: сколько сделок без контакта, какие валюты, какой расход бюджета. Команда `pipedrive-sync probe` снимает их, не записывая в отчёт ни имён, ни телефонов, ни токена. Шаг, который не удался, не останавливает прогон, и его число в отчёте — «не посчитано», а не 0. Остановка по бюджету, блокировке и дневному лимиту идёт отдельными ошибками. Известный долг: отказ списка архивных сделок убирает из отчёта все числа сделок.

### 7. Товары, участники, подписчики сделок и неудавшийся шаг «сделки» — «не посчитано», а не 0

Code: `apps/api/src/pipedrive-sync/probe.ts:408-418` · key lines: 408, 416, 417
```ts
  const known = (field: keyof typeof missing, n: number) => (missing[field] === 0 ? n : null)
  deals.withProducts = known('products', above.products0)
  deals.participantsAbove0 = known('participants', above.participants0)
  deals.participantsAbove1 = known('participants', above.participants1)
  deals.followersAbove0 = known('followers', above.followers0)
  deals.followersAbove1 = known('followers', above.followers1)
  // Шаг «сделки» или «поля» не прошёл целиком — числа неполные: в отчёт они не идут (шаг уже в
  // разделе «Не посчитано»), а не выдаются за настоящие нули.
  const dealNumbersKnown = dealsRead && fieldsRead
  if (dealsRead) result.deals = deals
  if (dealNumbersKnown) result.dealFields = dealCounter.stats()
```
- Что делает: `missing` — сколько сделок пришло без `products_count`, без `participants_count`, без `followers_count`, по каждому полю отдельно. Хоть одна сделка без поля — его числа `null` и печатаются как «не посчитано» в разделе сделок и в итоге; без `products_count` — ещё и «с товарами» в разделе «Пакет» (`probe.ts:474-475`). Шаг «сделки» не прошёл целиком — сделки, заполненность полей, поля брони и пакетов, раздел «Пакет» и changelog в результат не попадают; шаг «поля» не прошёл — нет заполненности полей сделок, контактов, организаций и полей брони и пакетов.
- Почему здесь: тикет просит «не посчитано» для чисел, которые не сосчитать (п. 1), и решение владельца 2026-12-13: «неизвестное — "не посчитано", а не 0». Считать каждое поле отдельно и не выдавать числа неудавшегося шага — замечания max-review (PR #325, оба круга).
- Без него: при отказе Pipedrive прислать одно из полей отчёт показывал бы 0 — например, «из них с товарами: 0», и владелец решил бы, что у сделок с «Пакетом» нет товаров; при обрыве списка сделок — неполные числа как настоящие.
- Требование: [Что сделать, п. 1 и 3](issues/05-probe.md#что-сделать); [Done when — решение владельца 2026-12-13](issues/05-probe.md#done-when)
- Риски и пробелы test-ов: проверено на подделке, где `products_count` убран у всех сделок; где `participants_count` убран у обычных, а `followers_count` — у архивных сделок; на `404` архивных сделок и `404` полей контактов. Отказ одного только списка архивных сделок убирает все числа сделок — это долг, записанный в тикете.


## PR #326 · 06 — Пользователи Pipedrive: активные и отключённые, участие в проектах

Ответственный сделки и автор заметки — участники проекта, поэтому пользователи Pipedrive должны попасть в CRM, отключённые — отключёнными. Синхронизация блокирует только ту учётную запись, которую сама создала, чужую не трогает. Конфликт ссылок — блокирующая проблема `UNKNOWN_USER`. Новое участие учётной записи с несменённым временным паролем создаётся отключённым, с проблемой `MEMBER_NEEDS_REVIEW`. Администратор может выдать перенесённому менеджеру временный пароль, чтобы тот заранее посмотрел CRM. После четырёх кругов ревью исправлена гонка двух одновременных записей одного нового пользователя.

### 8. Блокировка — только учётной записи, созданной синхронизацией

Code: `apps/api/src/pipedrive-sync/users.ts:187-213` · key lines: 187, 188, 193, 195, 200, 201, 209, 211
```ts
    const ban = banned && !existing.banned
    const unban = !banned && existing.banned && existing.banReason === SYNC_BAN_REASON
    // Блокировку синхронизация меняет только у учётной записи без пароля и только если та не
    // связана с другим пользователем Pipedrive: при таком конфликте (п. 4 тикета) ensureMember
    // вернёт UNKNOWN_USER, а чужую учётную запись блокировать или разблокировать нельзя.
    if (
      !existing.hasPassword &&
      (ban || unban) &&
      !(await linkedToOtherPipedriveUser(trx, existing.id, pdUser.id))
    ) {
      await trx
        .updateTable('user')
        .set({
          banned: ban,
          ban_reason: ban ? SYNC_BAN_REASON : null,
          updated_at: sql`now()`,
        })
        .where('id', '=', existing.id)
        .execute()
    }
    return { pipedriveId: pdUser.id, userId: existing.id, active: pdUser.active, created: false }
  })
  await resolveIssue(db, { ...key, code: 'UNKNOWN_USER' })
  if (synced.created && synced.active) {
    await raiseIssue(db, { ...key, code: 'NEW_USER', blocking: false })
  }
  return synced
```

- Что делает: учётную запись без строки `account` (её завела синхронизация: другие пути создают её сразу с паролем) блокирует, когда пользователь отключён в Pipedrive, и снимает только свою блокировку (`SYNC_BAN_REASON`); учётную запись, связанную с другим пользователем Pipedrive, не трогает (шаг 4). `existing` приходит из `lockAccount` (шаг 2). Закрывает проблему `UNKNOWN_USER` прежнего прохода и открывает `NEW_USER` для нового активного пользователя.
- Почему здесь: тикет, п. 2 — «`banned = true` только если пользователь создан синхронизацией»; признака «создан синхронизацией» в базе нет, а миграции брифом запрещены, поэтому признак — отсутствие пароля. Снятие своей блокировки при обратном включении тикет не описывает: без него перенесённый менеджер, которого включили обратно, не вошёл бы в день перехода.
- Без него: синхронизация заблокировала бы существующего участника CRM с тем же email, а пользователь, включённый обратно в Pipedrive, остался бы заблокированным навсегда.
- Требование: [Что сделать, п. 2 и 5](issues/06-users.md#что-сделать)
- Риски и пробелы test-ов: после временного пароля (п. 6) у пользователя есть `account`, и отключение в Pipedrive его уже не блокирует, только отключает участие через `ensureMember` — это долг тикету 16. Поэтому заблокированной учётной записи пароль не выдаётся (`409 MEMBER_BANNED`, шаг 9). Гонку с выдачей пароля проверяет тест «отключён в Pipedrive, пока администратор выдаёт пароль».


## PR #331 · 10 — Перенос фильтров Pipedrive сопоставляет поля по ссылкам синхронизации

Перенос фильтров находил поле CRM по названию, вариант списка по названию, пользователя по email. Поле, переименованное в Pipedrive, он не находил. Теперь сначала идут ссылки синхронизации (`field`, `field_option`, `user`), и только потом прежняя таблица. Воронки, этапы и причины проигрыша по-прежнему сопоставляются по названию: тикет просил ссылки только для трёх видов.

### 9. Поле — сначала по ссылке, потом по таблице

Code: `apps/api/src/pipedrive-filters/map.ts:448-461` · key lines: 456, 457, 458, 459
```ts
  private resolve(
    object: PdObject,
    field: PdField,
    prefix: string,
    label: string,
  ): Resolved | null {
    const entity = CUSTOM_ENTITY[object]
    const via = entity === OWN_ENTITY[this.entity] ? '' : `${entity}.`
    const linkedId = this.target.links.fields.get(field.key)
    const linked = this.target.customFields.find((f) => f.id === linkedId && f.entity === entity)
    if (linked) {
      this.usedLink = true
      return { custom: linked, field: `${via}custom.${linked.id}` }
    }
```

- Что делает: ищет поле CRM, связанное с ключом поля Pipedrive, среди действующих полей проекта той же сущности; нашлось — условие идёт в это пользовательское поле. Иначе — прежний путь: системное поле по ключу или названию, пользовательское по таблице `PD_CUSTOM_FIELD_CODES`.
- Почему здесь: тикет, п. 1 — «сначала искать ссылку `pipedrive` в проекте переноса; нет ссылки — прежняя таблица». Ссылка на архивное или удалённое поле (его нет в каталоге) и на поле другой сущности не берётся — тогда тоже таблица.
- Без него: поле с новым названием в Pipedrive — «нет поля», фильтр не переносится.
- Требование: [Что сделать, п. 1](issues/10-filters-import-field-links.md#что-сделать)
- Риски и пробелы test-ов: ссылка проверяется раньше `systemOf`, поэтому поля, которые таблица вела в поля регистрации («UTM Source», «Форма», «URL», «Дата регистрации»), при ссылке идут в связанное пользовательское поле, где лежат значения синхронизации (тест с «UTM Source»). Системные поля Pipedrive ссылок не имеют: тикет 08 связывает только пользовательские. Настоящая выгрузка Pipedrive со ссылками не проверялась — данные тестов выдуманные.


## PR #332 · 09 — Организации и контакты: копия в каждом проекте со сделками

Копия контакта и организации создаётся в каждом проекте, где у них есть сделки; контакт без сделок идёт в ALPI. Ответственный из Pipedrive становится владельцем записи CRM, но только там, где ему можно завести участие. Удаление в Pipedrive кладёт запись в корзину, объединение переводит связанные записи к победителю. Три долга ушли дальше: очистка `pipedrive_unmapped` (тикет 28), перенос сделок и заметок проигравшей организации и выбор проекта по умолчанию (тикет 16).

### 10. Владелец там, где участие заводить нельзя

Code: `apps/api/src/pipedrive-sync/contacts.ts:494-506` · key lines: 495, 499, 506
```ts
  if (!addMember) {
    if (!user) return { ownerId: undefined, blocked: false }
    // Ссылка пользователя в проекте ведёт на другую учётную запись — тот же конфликт, что
    // ensureMember называет UNKNOWN_USER: владельца не меняем.
    const linked = await findLinked(trx, 'user', ownerPipedriveId)
    if (linked !== null && linked !== user.userId) return { ownerId: undefined, blocked: false }
    const member = await trx
      .selectFrom('project_member')
      .select('user_id')
      .where('project_id', '=', projectId)
      .where('user_id', '=', user.userId)
      .executeTakeFirst()
    return { ownerId: member ? user.userId : null, blocked: false }
```

- Что делает: в проекте без права участия владельцем ставится только уже существующий участник этого пользователя; не участник — копия без владельца и без проблемы. Ответственного нельзя сопоставить (нет учётной записи, конфликт ссылки) — `ownerId` не задан, и прежний владелец копии не меняется. В остальных проектах работает `ensureMember` (тикет 06): отключённый в Pipedrive — отключённым участником, `UNKNOWN_USER` блокирует копию. Копия без владельца получает его и при той же версии Pipedrive, когда в проекте появилось право на участие (`fillMissingOwner`, строка 728), — `updated_at` не меняется.
- Почему здесь: тикет, п. 1 — владелец через `ensureMember`; ограничение участия и сохранение прежнего владельца — находки ревью безопасности (сообщения координатора, «как сделано» записано в «Результате» тикета).
- Без него: синхронизация заводила бы участие менеджера в проекте, где у него нет ни одной сделки; копия, записанная без владельца, оставалась бы без него до следующего изменения в Pipedrive.
- Требование: [Что сделать, п. 1](issues/09-organizations-contacts.md#что-сделать)
- Риски и пробелы test-ов: копия, которую заблокировал `UNKNOWN_USER`, остаётся старой до следующего изменения в Pipedrive, даже когда пользователя уже исправили.


## PR #335 · 28 — Очистка pipedrive_unmapped при окончательном удалении записи

Строки `pipedrive_unmapped` хранят телефоны, email и значения полей, которым не нашлось места. Ни очистка корзины через 30 дней, ни ручное «стереть из корзины» их не трогали: чужие телефоны жили, пока жив проект. Теперь строка уходит, когда в проекте нет ссылки Pipedrive на живую запись; один крючок стоит последним в реестре, а ручное стирание чистит строки записи в той же транзакции. Ссылки `external_link` стёртых записей не трогаются: их держит синхронизация.

### 11. Строка уходит, когда в проекте нет ссылки Pipedrive на живую запись

Code: `apps/api/src/trash/unmapped.ts:28-54` · key lines: 41, 45, 46, 47
```ts
export async function purgeOrphanUnmapped(
  trx: Kysely<Database>,
  types: readonly string[],
): Promise<number> {
  let deleted = 0
  for (const type of types) {
    // r.id::text, а не l.entity_id::uuid: ссылка с id не в виде uuid не обрывает очистку
    // проекта ошибкой приведения (записи с таким id в таблице всё равно нет). Тип ссылки
    // сравнивается и ради уникального ключа external_link (project_id, entity_type, source,
    // external_id): поиск ссылки строки идёт по нему.
    const { rows } = await sql<{ id: string }>`
      delete from pipedrive_unmapped u
      where u.entity_type = ${type}
        and not exists (
          select from external_link l
          where l.project_id = u.project_id
            and l.entity_type = u.entity_type
            and l.source = ${PIPEDRIVE_SOURCE}
            and l.external_id = u.entity_id
            and exists (select from ${sql.table(type)} r where r.id::text = l.entity_id)
        )
      returning u.id
    `.execute(trx)
    deleted += rows.length
  }
  return deleted
}
```

- Что делает: для каждого типа записей реестра корзины стирает строки `pipedrive_unmapped`, у которых в проекте нет ссылки Pipedrive того же типа (`external_link`, `source = 'pipedrive'`, `external_id` = id Pipedrive строки), ведущей на существующую запись. Два случая: ссылка ведёт на стёртую запись (после окончательного удаления ссылка остаётся — её держит синхронизация, `trashLinked`) или ссылки нет вовсе (её сняла синхронизация для слитого id). Возвращает число стёртых строк.
- Почему здесь: тикет называет `apps/api/src/trash/purgers.ts`. Функция вынесена в `unmapped.ts`, потому что её соседку зовёт и `change-log/record.ts` (шаг 4), а `purgers.ts` сам импортирует `record.ts`. Стирать строку без ссылки безопасно: синхронизация пишет строку только в транзакции, где ссылка уже есть или создаётся (`mapCustomValues` перед `relink` новой записи, `writeStandardUnmapped` после него — `pipedrive-sync/contacts.ts`, `upsertOrganization`, `upsertContact`). Ссылка, переведённая объединением на другую копию (`relink`, `mergeLinked`), ведёт на живую запись — строка остаётся (тикет, п. 3). Имя таблицы = тип ссылки — так в `SOURCE_TIMES` миграции 0059 и `PartyEntity` в `contacts.ts`.
- Без него: телефоны, email и имена из Pipedrive живут после стирания записи (находка S2 ревью тикета 09), а строки слитых id — вечно.
- Требование: [Что сделать, п. 1 и 3](issues/28-purge-pipedrive-unmapped.md#что-сделать)
- Риски и пробелы test-ов: мутант без `l.entity_type = u.entity_type` тесты не роняют — он равносилен: запись ищется в таблице типа `type`, и ссылка другого типа на неё вести не может (uuid разных таблиц не совпадают); условие держит поиск по уникальному ключу. Гонка не проверялась: синхронизация, которая в этот момент заново связывает слитый id и обновляет его строку, может потерять обновление строки до следующей записи этой записи синхронизацией. Сделки тикета 11 пишутся параллельно — что их запись идёт тем же порядком, здесь не проверено.


## PR #336 · 11 — Сделки: запись 1:1 с датами Pipedrive, правила CRM как проблемы синхронизации

Сделка попадает в проект маршрута своей воронки со временем из Pipedrive. Устаревшая версия ничего не пишет. Правило CRM, которое запись не может выполнить, не ломает загрузку, а становится проблемой синхронизации: сделка без маршрута, неизвестная валюта, проигравшая сделка. Копии в других проектах уходят в корзину. На момент PR действовало правило «одна открытая сделка у человека в воронке»; позже владелец его отменил (тикет crm-deals/17), и такая сделка пишется открытой.

### 12. Проект — по маршруту, устаревшая версия ничего не пишет

Code: `apps/api/src/pipedrive-sync/deals.ts:954-983` · key lines: 956, 958, 981, 983
```ts
export async function upsertDeal(ctx: DealSyncContext, raw: unknown): Promise<DealWrite[]> {
  const pd = toDeal(raw)
  if (pd.deleted) return deleteDeal(ctx.db, pd)
  const route = await findRoute(ctx.db, pd.pipelinePipedriveId)
  if (!route) {
    await raiseIssue(ctx.db, { ...dealKey(null, pd.pipedriveId, NO_ROUTE), blocking: true })
    return [{ projectId: null, id: null, outcome: 'blocked' }]
  }
  await resolveIssue(ctx.db, dealKey(null, pd.pipedriveId, NO_ROUTE))
  const { projectId } = route

  // Один проход по проектам: копии сделки и её открытые проблемы. Копия в другом проекте новее
  // этой версии — версия устаревшая (сделку с тех пор перенесли): в проекте маршрута не пишется,
  // иначе живых копий было бы две.
  const others: { projectId: string; copy: boolean; issues: boolean }[] = []
  let own: DealRow | null = null
  let stale = false
  for (const id of await projectIds(ctx.db)) {
    const seen = await withProject(ctx.db, id, async (trx) => ({
      row: await dealRow(trx, pd.pipedriveId),
      issues: id !== projectId && (await hasDealIssues(trx, pd.pipedriveId)),
    }))
    if (id === projectId) {
      own = seen.row
      continue
    }
    others.push({ projectId: id, copy: seen.row !== null, issues: seen.issues })
    if (seen.row && isNewer(seen.row.updated_at, pd.updatedAt)) stale = true
  }
  if (stale) return [{ projectId, id: own?.id ?? null, outcome: 'unchanged' }]
```

- Что делает: удалённую в Pipedrive сделку отдаёт `deleteDeal`; иначе находит маршрут воронки. Маршрута нет — проблема аккаунта `NO_ROUTE`, ничего не пишется. Один проход по проектам читает копии сделки: копия в другом проекте новее пришедшей версии — версия устаревшая, в проекте маршрута не пишется.
- Почему здесь: тикет, п. 1 и 4 — проект по маршруту, перенос между проектами; проект выбирает модуль, а не вызывающий (урок ревью тикета 09: запись не принимает «голые» id проектов, дающие право на участие). Проверка устаревшей версии — решение без владельца, записано в «Результате» тикета.
- Без него: опоздавшая старая версия сделки, уже перенесённой во «Франч», завела бы вторую живую копию в ALPI.
- Требование: [Что сделать, п. 1, 4](issues/11-deals.md#что-сделать)
- Риски и пробелы test-ов: копии читаются и проблемы закрываются по транзакции на проект на каждую сделку (`shortcut:` у `projectIds`) — скорость первичной загрузки не проверялась.


## PR #339 · 29 — Общие помощники синхронизации: удаление, объединение, владелец, проблемы

Модуль сделок повторял из модуля контактов 200–250 строк: снятие ссылок, корзину, объединение, выбор владельца, проблемы прохода, запись `pipedrive_unmapped`. Они вынесены в общие помощники, ожидания прежних тестов не менялись. Заодно закрыт долг: несопоставимый ответственный больше не стирает прежнего владельца. Модули задач, заметок и товаров построены уже на этих помощниках.

### 13. Корзину решает основная ссылка — одна функция для всех сущностей

Code: `apps/api/src/pipedrive-sync/trash-links.ts:95-105` · key lines: 101, 102, 103
```ts
export async function unlinkMerged(
  trx: Transaction<Database>,
  entity: CopyEntity,
  id: string,
  pipedriveId: number,
): Promise<boolean> {
  const primary = (await pipedriveIds(trx, entity, [id])).get(id)
  if (primary === undefined || primary === pipedriveId) return false
  await unlink(trx, entity, pipedriveId)
  return true
}
```

- Что делает: удалён id Pipedrive копии. Если он не основной (основной — тот, чей номер показывает карточка: самая ранняя ссылка, при равенстве — меньший номер, `pipedriveIds` тикета 03), снимается только его ссылка, и вызывающий не кладёт копию в корзину. Основной — `false`: копия идёт в корзину (`trashRow`), ссылки перенесённых в неё id снимаются (`unlinkAbsorbed`). Рядом в том же файле — `trashRow` (один запрос на таблицу сущности), `otherPipedriveIds`, `projectsWithLink`, `projectIds`, `promoteWinner`. Отбор «ссылки копии, кроме id X» один на три запроса — приватный `otherLinks`; `unlink` не экспортируется.
- Почему здесь: тикет называет `links.ts` или новый `trash-links.ts`; выбран новый файл: `links.ts` остаётся нижним слоем (ссылки и проблемы), а этим помощникам нужны `pipedriveIds` (contacts/contacts.ts) и `withSyncProject` (context.ts).
- Без него: каждая следующая сущность (тикеты 12–14) копирует правило, а расхождение копий — это сделка, которую удаление проигравшего после объединения кладёт в корзину вместе с победителем.
- Требование: [Что сделать, п. 1](issues/29-sync-shared-helpers.md#что-сделать)
- Риски и пробелы test-ов: `trash-links.test.ts` проверяет правило для контакта и сделки; организация проверяется только тестами `contacts.test.ts`.


## PR #341 · 12 — Товары сделок: строки в копии сделки, состав как в Pipedrive

Строки товаров приходят из Pipedrive отдельным списком, до 100 сделок за запрос. Модуль пишет строки `deal_product` в живую копию сделки, при повторе приводит состав к Pipedrive, не трогает ручные строки и не пересчитывает сумму сделки (ADR 0003: сумма приходит из Pipedrive). Остался долг: строка, которую не записали из-за товара вне каталога, не сдвигает своё время, и опоздавшая версия может её переписать.

### 14. Добавить, обновить не старше, заменить, удалить

Code: `apps/api/src/pipedrive-sync/deal-products.ts:509-582` · key lines: 511, 516, 526, 527, 528, 538, 539, 558, 559, 565, 573, 574
```ts
  // Раздел DEAL_PRODUCTS_KEY — от той версии строки, что записана в CRM: версия, которая строку
  // не записала (старше или товара нет), оставляет прежнюю запись раздела.
  const previous = await unmappedSection(trx, dealPipedriveId)
  const unmapped: Record<string, unknown> = {}
  for (const item of expected) {
    const pdKey = String(item.pipedriveId)
    const keepRecord = () => {
      if (previous[pdKey] !== undefined) unmapped[pdKey] = previous[pdKey]
    }
    if (Object.keys(item.unmapped).length > 0) unmapped[pdKey] = item.unmapped
    const line = byPipedriveId.get(pdKey)
    const older =
      line !== undefined &&
      item.updatedAt !== null &&
      isNewer(new Date(line.updatedAt), item.updatedAt)
    // Записанная версия новее (у этой сделки или у другой, куда строку перенёс Pipedrive) —
    // строка остаётся как есть.
    if (older) {
      delete unmapped[pdKey]
      keepRecord()
      result.unchanged += 1
      continue
    }
    const linkedProduct = await findLinked(trx, 'product', item.productPipedriveId)

    if (line && line.dealId === deal.id && line.productId === linkedProduct) {
      // Та же строка: количество и цена; те же числа в более новой версии — только её время,
      // иначе опоздавшая версия между записанной и этой прошла бы проверку `older`.
      const same = line.quantity === item.quantity && Number(line.unitPrice) === item.unitPrice
      const newer = item.updatedAt !== null && isNewer(item.updatedAt, new Date(line.updatedAt))
      if (same && !newer) {
        result.unchanged += 1
        continue
      }
      await trx
        .updateTable('deal_product')
        .set({
          quantity: item.quantity,
          unit_price: item.unitPrice,
          updated_at: item.updatedAt ?? sql`now()`,
        })
        .where('id', '=', line.id)
        .execute()
      result.updated += 1
      continue
    }
    const productId = await catalogProduct(trx, linkedProduct)
    if (productId === null) {
      // Прежняя строка (с прежним товаром) и её запись раздела остаются до записи этой.
      delete unmapped[pdKey]
      keepRecord()
      result.pending += 1
      continue
    }
    // Товар строки не меняется (права роли приложения): строка заменяется под той же ссылкой.
    // Строка у другой сделки — Pipedrive перенёс её при объединении сделок.
    if (line) await trx.deleteFrom('deal_product').where('id', '=', line.id).execute()
    await insertLine(trx, projectId, deal.id, productId, item)
    if (line && line.dealId === deal.id) result.updated += 1
    else result.created += 1
  }

  const keep = new Set(wanted)
  for (const line of current) {
    if (line.dealId !== deal.id || keep.has(line.pipedriveId)) continue
    await trx.deleteFrom('deal_product').where('id', '=', line.id).execute()
    await trx
      .deleteFrom('external_link')
      .where('entity_type', '=', ENTITY)
      .where('source', '=', PIPEDRIVE_SOURCE)
      .where('external_id', '=', line.pipedriveId)
      .execute()
    result.deleted += 1
  }
```

- Что делает: версия строки Pipedrive старше записанной в CRM (`update_time` против `updated_at`) — строка остаётся как есть, и у этой сделки, и у другой, где строка уже лежит. Та же строка — количество и цена; те же числа в более новой версии сдвигают только `updated_at`, иначе опоздавшая версия между записанной и этой прошла бы проверку и перезаписала строку. Товар сменился — строка заменяется под той же ссылкой: у роли приложения есть `UPDATE` только на количество, цену и время (`0011_products.ts`), а товар строки не меняется. Товара нет в каталоге проекта или он в архиве — строка не пишется (`pending`, затем `PENDING_LINK`), прежняя остаётся. Раздел `deal_products` в `pipedrive_unmapped` сделки — от той версии, что записана в CRM: версия, которая строку не записала (старше или `pending`), оставляет прежнюю запись раздела. Строки синхронизации, которых в Pipedrive больше нет, удаляются вместе со ссылкой. Сумма сделки нигде не трогается.
- Почему здесь: тикет, п. 2–4; правило «более старый `update_time` не перезаписывает новый» — общие правила эпика (`spec.md`). Сдвиг времени при тех же числах, раздел от записанной версии и проверка версии у строки другой сделки — находки проверки отчёта (PR #341).
- Без него: старый ответ Pipedrive перезаписал бы новую строку или стёр бы скидку новой версии из раздела; старый список товаров другой сделки забрал бы строку обратно. Мутанты (`same && !newer` → `same`; без сохранения прежней записи у старой версии и у `pending`; проверка версии только у своей сделки) роняют тесты «те же числа в более новой версии…» и «старый список другой сделки…».
- Требование: [Что сделать, п. 3](issues/12-deal-products.md#что-сделать)
- Риски и пробелы test-ов: у удаления строки нет времени Pipedrive — удаляет любой ответ, где строки нет. Опоздавший старый ответ может удалить строку, добавленную позже; следующий проход её вернёт. Строка `pending` не сдвигает своё время: опоздавшая версия между записанной и незаписанной может её переписать.


## PR #342 · 13 — Задачи (activities)

Задача CRM требует тип, ответственного-участника и срок в часовом поясе проекта. Pipedrive отдаёт тип ключом, срок — датой и временем в UTC с длительностью, а задача может быть без сделки. Проект задачи выбирается по её данным, срок переводится в пояс проекта. Копии в других проектах уходят в корзину, когда в проекте задачи есть живая копия этой версии.

### 15. Сроки — в часовом поясе проекта

Code: `apps/api/src/pipedrive-sync/tasks.ts:278-296` · key lines: 282, 283, 286, 289, 291, 294
```ts
export function scheduleOf(
  pd: Pick<PdTask, 'dueDate' | 'dueTime' | 'durationMinutes' | 'createdAt'>,
  timeZone: string,
): Schedule {
  if (pd.dueDate === null) {
    const { date } = zoned(pd.createdAt, timeZone)
    return { start_date: date, start_time: null, end_date: date, end_time: null }
  }
  if (pd.dueTime === null) {
    return { start_date: pd.dueDate, start_time: null, end_date: pd.dueDate, end_time: null }
  }
  const start = new Date(`${pd.dueDate}T${pd.dueTime}Z`)
  const from = zoned(start, timeZone)
  if (!pd.durationMinutes) {
    return { start_date: from.date, start_time: from.time, end_date: from.date, end_time: null }
  }
  const to = zoned(new Date(start.getTime() + pd.durationMinutes * 60_000), timeZone)
  return { start_date: from.date, start_time: from.time, end_date: to.date, end_time: to.time }
}
```

- Что делает: `due_date` + `due_time` Pipedrive — момент UTC; начало и конец (через длительность) переводятся в пояс проекта (`project.timezone`) и могут уйти на следующий день. Без `due_time` — задача на день с той же датой; без длительности — без времени конца (как задача CRM без `endTime`); без даты — день создания (в CRM дата обязательна).
- Почему здесь: модель задачи `crm-tasks` хранит время в поясе проекта (`0036_tasks.ts`, .scratch/crm-tasks/spec.md); то, что `due_time` в UTC, — `docs/research/integrations/franch-server.md`. Задача без даты на день создания — решено без владельца, записано в «Результат» тикета.
- Без него: задача на 07:30 UTC показывалась бы в Киеве в 07:30 вместо 09:30 (зимой) или 10:30 (летом).
- Требование: [Что сделать, п. 1](issues/13-tasks.md#что-сделать)
- Риски и пробелы test-ов: имена и формат полей v2 (`due_time` `HH:MM`, `duration` `HH:MM`) взяты из документации, настоящего ответа нет — проверят тикеты 05 и 15.


## PR #343 · 14 — Заметки

Заметки в Pipedrive — HTML с форматированием и картинками. По решению владельца они переносятся с форматированием, а картинки показываются только из файлов CRM. Текст чистится теми же функциями, что при записи заметки через API, предел длины применяется после очистки. Адрес файла Pipedrive в теге `img` заменяется на путь файла CRM до очистки. Заметка привязывается ровно к одной записи одного проекта. Известный дефект малой важности: тег `img` с символом `>` в значении атрибута до `src` разбирается неверно, и картинка пропадает молча.

### 16. Картинки — адрес файла Pipedrive в img меняется на путь файла CRM до очистки

Code: `apps/api/src/pipedrive-sync/notes.ts:323-332` · key lines: 325, 327, 328, 329, 331
```ts
function mapImgTags(html: string, fn: (attributes: string) => string): string {
  return html
    .split('>')
    .map((chunk) => {
      const start = chunk.lastIndexOf('<')
      if (start === -1 || !IMG_START.test(chunk.slice(start, start + 5))) return chunk
      return chunk.slice(0, start) + fn(chunk.slice(start))
    })
    .join('>')
}
```

- Что делает: находит атрибуты тегов `img` без разбора HTML: режет по `>` и смотрит хвост каждого куска от последнего `<`. В этих атрибутах `withCrmImages` ищет абсолютные адреса `src`; id файла Pipedrive даёт `classifyImageUrl` пробного прогона (только хост `pipedrive.com` и число после `files`), и по ссылкам `file` проекта заметки (`crmFileSources`, один запрос) адрес меняется на `/v1/{deals|contacts|organizations}/<запись>/files/<файл>`. Файла ещё нет — адрес остаётся (очистка удалит картинку) и `pending`: исходный HTML уйдёт в `pipedrive_unmapped`, если он не длиннее 100 000 символов, иначе — `NOTE_SOURCE_TOO_LONG`.
- Почему здесь: тикет, п. 2 — переписать `img` на путь файла CRM до очистки, иначе очистка его удалит. Один проход по строке — время линейно; ошибка резки (атрибут с `>`) уходит в безопасную сторону: адрес не заменён, картинку удаляет очистка, а годится ли файл (проект, тип), решает она же с проверкой по базе.
- Без него: картинки, вставленные в заметки Pipedrive, пропали бы при переносе.
- Требование: [Что сделать, п. 2](issues/14-notes.md#что-сделать), [Done when, п. 4](issues/14-notes.md#done-when)
- Риски и пробелы test-ов: вид адреса картинки Pipedrive взят из пробного прогона (тикет 05) и поддельных данных; настоящие адреса сверит прогон с токеном. Тег `img` с `>` в атрибуте до `src` теряет картинку молча — без строки `pipedrive_unmapped` и без проблемы (долг в «Результате»).


## PR #347 · 15 — Первичная загрузка: архив, запись по порядку зависимостей, продолжение после обрыва

Модули сущностей умели писать одну запись, а команды, которая переносит весь Pipedrive в пустые проекты, не было. Загрузка выгружает списки в архив — файл, который появляется только целым и не содержит токена, — записывает их по реестру в порядке зависимостей и после обрыва продолжает с места. Режим `--dry-run` проходит запись одной транзакцией и всегда откатывает её. Лиды, файлы и история сделок сознательно оставлены следующим тикетам.

### 17. Зеркало — после выгрузки архива, перед первой записью

Code: `apps/api/src/pipedrive-sync/load.ts:739-748` · key lines: 740, 741, 743, 744
```ts
  // Зеркало — после выгрузки и до первой записи: ошибка выгрузки проекты не закрывает.
  if (!options.dryRun) {
    for (const id of ids) await setPipedriveMirror(options.serviceDb, id, true)
  }
  const pendingJobs = await countPendingJobs(options.serviceDb, ids)
  if (pendingJobs > 0 && !options.dryRun) {
    throw new LoadError(
      `В очереди ${pendingJobs} фоновых задач проектов, которые меняют данные (массовые операции, удаление или смена типа поля, повтор входящих). Зеркало уже включено, новых таких задач не будет: дождитесь их конца и запустите load снова — архив выгружен, повтор продолжит с записи`,
    )
  }
```

- Что делает: когда архив выгружен, служебной ролью (`MIGRATION_DATABASE_URL`) ставит `pipedrive_mirror = true` проектам загрузки, затем считает в `pgboss.job` незаконченные задачи очередей `bulk-job`, `field-purge`, `field-retype`, `inbound-replay` этих проектов. Есть — запись не начинается; зеркало остаётся включённым, новых задач не будет, а повтор продолжит ту же папку архива с записи.
- Почему здесь: тикет, п. 4 — зеркало до первой записи функцией `setPipedriveMirror`. Ревью круга 1: раньше зеркало включалось до проверки `--from-archive` и до первого запроса — опечатка, неверный токен или исчерпанный лимит оставляли проекты «только для чтения». Проверка очереди — долг тикета 04: задача, поставленная до зеркала, писала бы параллельно загрузке.
- Без него: пользователи меняли бы данные во время записи, а массовая операция из очереди перезаписала бы перенесённое.
- Требование: [Что сделать, п. 4](issues/15-initial-load.md#что-сделать), [Done when, п. 1](issues/15-initial-load.md#done-when)
- Риски и пробелы test-ов: гонка «запрос прошёл проверку зеркала до его включения, а задачу поставил после подсчёта» не закрыта — оставлена тикету 16. `--dry-run` зеркало не включает и очередь только считает.


## PR #349 · 26 — Личные настройки вида из Pipedrive: колонки, сортировка, выбранный фильтр, язык и формат

Язык и формат даты и денег переносятся всем пользователям, настройки вида (колонки, воронка канбана) — только владельцу токена, чьи настройки отдаёт Pipedrive. Они записываются новой строкой в проекте маршрута и только пользователю, который сам ничего не менял: повтор не затирает его выбор.

### 18. Только пользователю без своих настроек

Code: `apps/api/src/pipedrive-sync/view-settings.ts:301-334` · key lines: 307, 312, 328
```ts
async function writePreferences(
  db: Kysely<Database>,
  users: readonly PdUserLocale[],
  result: ViewSettingsResult,
): Promise<void> {
  for (const user of users) {
    const userId = await accountId(db, user.email)
    if (userId === null) {
      result.unmatched += 1
      continue
    }
    if (
      user.language === null &&
      user.dateFormat === DEFAULT_DATE_FORMAT &&
      user.timeFormat === DEFAULT_TIME_FORMAT
    ) {
      result.preferencesDefault += 1
      continue
    }
    const inserted = await db
      .insertInto('user_preference')
      .values({
        user_id: userId,
        language: user.language,
        date_format: user.dateFormat,
        time_format: user.timeFormat,
      })
      .onConflict((oc) => oc.column('user_id').doNothing())
      .returning('user_id')
      .executeTakeFirst()
    if (inserted) result.preferencesSet += 1
    else result.preferencesKept += 1
  }
}
```

- Что делает: находит учётную запись CRM по нормализованному email (как `upsertUser` в `users.ts`) и вставляет строку `user_preference`, только если её ещё нет; всё по умолчанию — ничего не пишет.
- Почему здесь: «только если у пользователя их ещё нет» и «повтор не перезаписывает» — пункты 1 и 4 тикета; одна вставка `on conflict do nothing` держит оба и не ломается, если пользователь сохранил настройки между чтением и записью.
- Без него: повтор или запуск после того, как менеджер выбрал украинский в CRM, вернул бы язык из Pipedrive.
- Требование: [Done when](issues/26-user-view-settings.md#done-when)
- Риски и пробелы test-ов: пользователь, который вернул всё к значениям по умолчанию, всё равно имеет строку и считается поменявшим — так и задумано; учётная запись, у которой email в Pipedrive сменили на чужой, сопоставится по новому email (тот же риск, что у `upsertUser`).


## PR #352 · 17 — Лиды Pipedrive (Leads Inbox)

Около 9,7 тысячи лидов должны стать сделками: сущности «лид» в CRM нет. Активный лид пишется сделкой на первом этапе основной воронки ALPI с меткой. Архивные лиды остаются только в архиве JSON. Лид, исчезнувший из Pipedrive, убирает свою сделку в корзину. Известный долг: `created_at` такой сделки — время записи, а не время создания лида, потому что функция записи времени принимает только ссылку `deal`.

### 19. Основная воронка ALPI и её первый этап

Code: `apps/api/src/pipedrive-sync/leads.ts:257-276` · key lines: 260, 261, 266, 267, 268, 269, 270, 272
```ts
export async function mainStage(
  trx: Transaction<Database>,
): Promise<{ pipelineId: string; stageId: string } | null> {
  const pipelines = [...(await linkedIds(trx, 'pipeline')).values()]
  if (pipelines.length === 0) return null
  const row = await trx
    .selectFrom('pipeline as p')
    .innerJoin('stage as s', 's.pipeline_id', 'p.id')
    .select(['p.id as pipelineId', 's.id as stageId'])
    .where('p.id', 'in', pipelines)
    .where('p.archived_at', 'is', null)
    .where('p.is_upsell', '=', false)
    .where('s.deleted_at', 'is', null)
    .orderBy('p.position')
    .orderBy('p.id')
    .orderBy('s.position')
    .orderBy('s.id')
    .executeTakeFirst()
  return row ?? null
}
```

- Что делает: среди воронок проекта, пришедших из Pipedrive (ссылка `pipeline`), не архивных и не допродажных, берёт первую по порядку Pipedrive (`order_nr` справочник пишет в `position`), в ней — первый живой этап. Нет ни одной — null: лид получает блокирующую PENDING_LINK.
- Почему здесь: тикет, п. 1 и `spec.md`, «Воронка лидов» — у лида Pipedrive воронки нет, лиды идут на первый этап основной воронки ALPI. Что такое «основная воронка», не записано: выбор «первая по порядку Pipedrive» — решение без владельца, в «Результат» тикета.
- Без него: лиду некуда встать — у сделки CRM воронка и этап обязательны.
- Требование: [Что сделать, п. 1](issues/17-leads.md#что-сделать)
- Риски и пробелы test-ов: в тесте основная воронка — Pipedrive 4 с `order_nr` 1, вторая — 1 с `order_nr` 2, этапы основной перечислены не по порядку; мутанты порядка воронок и этапов красные. Архивная и допродажная основная воронка (лид идёт во вторую) и удалённый первый этап (следующий живой) — в тесте «основная воронка»; мутанты этих трёх условий красные.


## PR #350 · 25 — Закреплённые заметки из Pipedrive

Флаги закрепления заметки Pipedrive не читались, `note.pinned_at` оставался пустым. Теперь закрепление читается и сохраняется при смене организации или автора, когда заметка пересоздаётся. Предел — 100 закреплённых у записи, как в API: закрепляются первые по времени, остальные ждут с проблемой `NOTE_PIN_LIMIT`. Не проверено на настоящем Pipedrive: имена флагов и сдвигается ли `update_time` заметки при закреплении.

### 20. Предел 100 — первые по времени, остальные ждут с проблемой

Code: `apps/api/src/pipedrive-sync/notes.ts:358-380` · key lines: 359, 360, 364, 366, 368, 369, 373, 377, 378
```ts
    ) candidate
    where pinned_at is not null or waiting
    order by coalesce(pinned_at, updated_at), id
  `.execute(trx)
  // Заметки CRM без ссылки Pipedrive (закреплены в CRM) занимают место, но не вытесняются:
  // проблему им не поставить, и место к ним уже не вернулось бы.
  let used = rows.filter((row) => row.pipedrive_id === null).length
  for (const row of rows) {
    if (row.pipedrive_id === null) continue
    const key = noteKey(projectId, Number(row.pipedrive_id), NOTE_PIN_LIMIT)
    const pinned = used < MAX_PINNED_NOTES
    if (pinned) used += 1
    if (pinned !== (row.pinned_at !== null)) {
      await trx
        .updateTable('note')
        .set({ pinned_at: pinned ? row.updated_at : null })
        .where('id', '=', row.id)
        .execute()
    }
    if (!pinned) issues.raise.push({ ...key, blocking: false })
    else if (row.waiting) issues.resolve.push(key)
  }
}
```

- Что делает: `balancePins` берёт живые заметки записи, которые закреплены или ждут (открыта `NOTE_PIN_LIMIT`), и сортирует по времени закрепления (у ждущей — её `updated_at`, время версии Pipedrive). Заметки CRM без ссылки Pipedrive, закреплённые в CRM, сразу занимают места и не вытесняются. Заметки Pipedrive по порядку получают оставшиеся из `MAX_PINNED_NOTES` (100, та же константа, что у API); остальные открепляются и получают не блокирующую `NOTE_PIN_LIMIT`. Открытая проблема и есть признак «закреплена в Pipedrive, ждёт места»: отдельного столбца нет. Счёт идёт под той же рекомендательной блокировкой записи `note_pin:<id>`, что `pinAllowed` в API; тест держит её из другой транзакции и проверяет, что запись синхронизации ждёт.
- Почему здесь: тикет, п. 2 — «больше 100 закреплённых у записи — первые 100 по времени, проблема не блокирующая». Хранить ожидание в проблеме, а не в новом столбце, — потому что тикет разрешает править только `notes.ts` и тест (миграции в нём нет); решение не записано отдельно, оно в «Результате».
- Без него: сто первая закреплённая заметка нарушила бы предел API (`PIN_LIMIT_REACHED`), а заметка, вытесненная за предел, не вернулась бы, когда место освободилось.
- Требование: [Что сделать, п. 2](issues/25-pinned-notes.md#что-сделать)
- Риски и пробелы test-ов: проблемы пишутся после коммита своей транзакцией; сбой на этом шаге теряет признак ожидания (долг [low] в «Результате»). При равном времени порядок — по uuid заметки CRM. `writeNote` обновляет свою строку `note` до блокировки записи, чужие — под ней: две одновременные записи синхронизации по одной сделке могут взаимно заблокироваться (долг тикета 16, п. 9, назван в «Результате»).


## PR #355 · 16 — Опрос изменений и ночная полная сверка: удаления, объединения, очередь перечитывания

После первичной загрузки CRM не узнавала об изменениях в Pipedrive. Опрос читает изменённое с курсора, ночная сверка находит удалённое, объединённое и пропущенное, а очередь `pipedrive_inbox` наконец разбирается. Сверка кладёт запись в корзину только после проверки по id. Лид уходит в корзину после двух сверок подряд без него. Тот же PR закрыл двенадцать долгов прошлых тикетов; среди них версия у проблемы синхронизации (миграция 0060) и правило отключения пользователей.

### 21. Сверка удаляет только после проверки по id

Code: `apps/api/src/pipedrive-sync/reconcile.ts:250-279` · key lines: 257, 263, 271, 272
```ts
  // Живые копии, которых нет в полном списке: перечитать по id. Ссылка проигравшей объединения
  // ведёт на копию победителя (mergeLinked) — это копия записи из списка, не исчезнувшая.
  const listed = new Set<string>()
  for (const [id, found] of copies) {
    if (!pd.has(id)) continue
    for (const c of found) if (c.live) listed.add(`${c.projectId}:${c.entityId}`)
  }
  const gone = [...copies]
    .filter(
      ([id, found]) =>
        !pd.has(id) && found.some((c) => c.live && !listed.has(`${c.projectId}:${c.entityId}`)),
    )
    .map(([id]) => id)
  const liveCount = [...copies.values()].filter((found) => found.some((c) => c.live)).length
  if (gone.length > SUSPICIOUS_GONE && gone.length > liveCount / 5) {
    opts.log(
      `Сверка Pipedrive: ${def.name} — ${gone.length} живых копий нет в списке Pipedrive (из ${liveCount}); удаление пропущено, проверьте список`,
    )
    return entry
  }
  for (const id of gone) {
    const outcome = await oneRecord(failed, entity, id, () => refreshRecord(opts, ctx, entity, id))
    if (outcome !== null) entry.gone[outcome] += 1
  }
  // Перечитывание заменило список сущности одной записью: следующим шагам нужен полный.
  if (gone.length > 0) {
    ctx.setList(list, records)
    if (entity === 'deal') ctx.setList('deal_products', dealProducts)
  }
  return entry
```

- Что делает: живая копия, которой нет в полном списке Pipedrive, перечитывается по id (шаг 4) — в корзину она уходит только по ответу 404/410. Подозрительно много таких копий (больше 200 и больше пятой части живых) — шаг удаления пропускается с записью в журнал. Ссылка проигравшей объединения, которая уже ведёт на копию победителя, исчезнувшей не считается. После каждой сущности сверка отпускает списки, которые следующим шагам не нужны (`releaseExcept`).
- Почему здесь: тикет, п. 2 (удаление — `trashLinked`, объединение — `mergeLinked`); проверка удаления по id и порог — решение без владельца, в «Результат». Линза безопасности тикета — «удаления и объединения (потеря данных)».
- Без него: неполный список Pipedrive (обрыв страниц, сбой API) уводил бы в корзину живые записи; объединённая запись перечитывалась бы каждую ночь.
- Требование: [Что сделать, п. 2](issues/16-poll-and-nightly-reconcile.md#что-сделать)
- Риски и пробелы test-ов: `reconcile.test.ts` — удалённая сделка, объединённые контакт, организация и сделка, заглушка `no-person:`. Порог SUSPICIOUS_GONE тестом не покрыт: в фейке 50 сделок. Освобождение списков тестом не проверяется — только что сверка проходит до конца.


## PR #358 · 27 — Бронь и пакеты из полей Pipedrive — строками товаров сделки

По решению владельца бронь и пакеты — покупки внутри сделки, то есть строки товаров. Поля «Пакет», «Пакет послуг», «Дата брони» и «Після броні» поэтому не заводятся полями. Строки из них пишет тот же модуль товаров сделок и в той же транзакции копии; время строки «Бронь» — полночь даты брони. Если дату брони убрали, а «Після броні» осталось «Так», строка заводится заново со временем изменения сделки.

### 22. Без дублей со строками Pipedrive

Code: `apps/api/src/pipedrive-sync/purchases.ts:293-302` · key lines: 293, 300
```ts
    if (pdNames.has(nameKey(line.name))) continue
    let product = catalog.get(nameKey(line.name))
    if (!product) {
      product = await createProduct(trx, projectId, line.name, line.productLink)
      catalog.set(nameKey(line.name), product)
    }
    // Товар уже в строке Pipedrive или в другой строке из полей этой сделки — без дубля.
    if (pdProducts.has(product.id) || taken.has(product.id)) continue
    taken.add(product.id)
    keep.add(line.key)
```

- Что делает: строка Pipedrive этого товара (тот же товар или то же название без регистра и пробелов) у сделки уже есть — строка из поля не создаётся, а прежняя строка из поля удаляется, потому что её ключ не попал в `keep`. Тот же товар в «Пакете» и «Пакете послуг» — одна строка.
- Почему здесь: тикет, п. 3. Сравнение по названию нужно, когда товар «pro» завела синхронизация, а потом каталог Pipedrive принёс свой «PRO»: товары разные, покупка одна.
- Без него: «PRO» из поля и «PRO» из товаров Pipedrive стояли бы в сделке дважды (мутанты по названию и по товару красные).
- Требование: [Что сделать, п. 3](issues/27-purchases-from-fields.md#что-сделать), [Done when, п. 4](issues/27-purchases-from-fields.md#done-when)
- Риски и пробелы test-ов: одна строка на товар у полей — решено без владельца, записано в «Результате».


## PR #357 · 24 — Метки сделок из Pipedrive

Модель меток уже была в CRM, но синхронизация метки не переносила, и пункт приёмки о метках был недостижим. Справочник меток берётся из того же ответа, что описания полей: из вариантов поля «Мітка». Метки сделки пишутся после самой сделки; состав — как в Pipedrive, первые 20. Обмен названиями между двумя вариантами идёт через временное название. Проблемы меток закрывает сама сделка, когда уходит.

### 23. Обмен названиями между вариантами — через временное название

Code: `apps/api/src/pipedrive-sync/labels.ts:287-308` · key lines: 292, 293, 301, 302, 303, 308
```ts
  // Оставить только переименования, чьё название свободно или его держит другое такое же.
  for (let changed = true; changed; ) {
    changed = false
    for (const [id, key] of moves) {
      const holder = nameOwner.get(key)
      if (holder !== undefined && holder !== id && !moves.has(holder)) {
        moves.delete(id)
        changed = true
      }
    }
  }
  const wanted = new Set(moves.values())
  for (const id of moves.keys()) {
    const row = byId.get(id)
    if (!row || !wanted.has(row.name.toLowerCase())) continue
    const temp = swapName(id)
    await trx.updateTable('deal_label').set({ name: temp }).where('id', '=', id).execute()
    nameOwner.delete(row.name.toLowerCase())
    nameOwner.set(temp.toLowerCase(), id)
    row.name = temp
  }
  return new Map([...moves].map(([id, key]) => [key, id]))
```

- Что делает: `freeSwappedNames` собирает переименования по ссылкам (`moves`) и оставляет только те, чьё новое название свободно или занято другой меткой, которая тоже переименовывается. Повторяет, пока список меняется. Переименование в название метки лида в список не попадает вовсе. Метка, чьё название нужно другой метке из списка, на время транзакции получает название `~<id метки>`. Функция возвращает закреплённые названия: новое название → метка, которая его получит; основной проход (раздел 5) отдаёт такое название только ей.
- Почему здесь: находка 4 ревью круга 1 — при обмене названиями оба варианта навсегда уходили в `UNMAPPED_FIELD`, хотя связь ведётся по id варианта. Находка 2 ревью круга 2 — новый вариант с тем же названием, стоящий в списке раньше, занимал его, и метка оставалась с `~<id>` навсегда. Ревью предлагало вернуть прежнее название; в его же сценарии прежнее название уже у партнёра по обмену, поэтому название закрепляется заранее — решено без владельца, в «Результате».
- Без него: обмен А↔Б оставлял бы обе метки с прежними названиями. Без фильтра (строка 292) переименование, которое упирается в чужую метку, оставалось бы с временным названием `~<id>`; без возврата закреплённых названий (строка 308) — то же при новом варианте с таким названием.
- Требование: [Что сделать, п. 1](issues/24-deal-labels.md#что-сделать)
- Риски и пробелы test-ов: проверены обмен двух вариантов, обмен с новым вариантом раньше в списке и цепочка, упёршаяся в название метки лида (в проекте с меткой лида и без неё). Цикл из трёх и больше вариантов отдельным тестом не проверен, путь тот же.


## PR #361 · 21 — Состояние синхронизации, проблемы и отчёт сверки для администратора

Перед днём перехода нужны 0 расхождений и 0 блокирующих проблем, а увидеть их было негде. Теперь администратор проекта видит экран: проблемы синхронизации, отчёт сверки (число и сумма сделок по воронкам и этапам) и ход загрузки истории и файлов. Часть аккаунта показывается только администратору системы, проектам вне зеркала таблицы аккаунта не показываются. Отказы триггеров записи стали блокирующими проблемами, а сверка сохраняет неудачные записи. Токен и настройки сервис `api` получает из окружения.

### 24. Только администратор проекта и только сессией

Code: `apps/api/src/pipedrive-sync/status-routes.ts:146-158` · key lines: 152, 153
```ts
export const syncStatusRoute = createRoute({
  method: 'get',
  path: '/status',
  tags: ['Синхронизация с Pipedrive'],
  summary: 'Состояние синхронизации проекта',
  description: `Проект в зеркале ли, время последнего опроса, полной сверки и события вебхука, предупреждения, открытые проблемы по кодам (блокирующие отдельно), отчёт последней сверки по воронкам и этапам проекта (число и сумма сделок в CRM и в Pipedrive, разница), ход загрузки истории и файлов. ${ACCESS_NOTE}`,
  security: [{ [SESSION]: [] }],
  middleware: [requireProjectAdmin],
  responses: {
    ...SESSION_RESPONSES,
    200: { description: 'Состояние', content: jsonContent(SyncStatusSchema, STATUS_EXAMPLE) },
  },
})
```

- Что делает: оба маршрута проверяют `is_admin` роли участника (`requireProjectAdmin`, `status-routes.ts:33-37`) и отвечают `403 PERMISSION_DENIED` менеджеру. Маршруты не отмечены `apiKeyRoute`, поэтому ключ API получает `403 API_KEY_NOT_ALLOWED` раньше этой проверки при любой роли. В OpenAPI у них схема безопасности `session` (cookie входа), а не `bearer`.
- Почему здесь: тикет называет `status-routes.ts` и требует «только администратор проекта сессией; ключу API — 403». Почему администратор — именно `is_admin` роли, не записано: так же решён повтор регистраций, в «Результате» — «Решено без владельца, подтвердить».
- Без него: менеджер видел бы проблемы синхронизации всего проекта, а ключ с правами чтения — состояние зеркала.
- Требование: [Что сделать, п. 2](issues/21-sync-status-and-report.md#что-сделать)
- Риски и пробелы test-ов: контракт `http.test.ts` раньше требовал, чтобы в описании были только маршруты ключа; теперь маршруты со схемой `session` разрешены, и тест сверяет, что их ровно два и ни один не открыт ключу.


## PR #360 · 19 — История сделок из changelog Pipedrive: изменения полей и этапы с исходным временем и автором

Лента карточки была пустой до перехода, а фильтры по этапам не находили старые сделки. История переносится в `change_log` и `deal_stage_entry` с исходным временем и автором функциями базы, которые пишут только в проекте зеркала и только из синхронизации. Отказ по одной сделке не останавливает загрузку; серия отказов «Pipedrive не отвечает» проверяется тем же методом Pipedrive. История и опрос делят один лимит запросов токена. Откат больше не считает перенесённые строки правками «после». Известный долг: нет команды, которая возвращала бы сделки из отказов в очередь повтора.

### 25. Функции истории пишут только в своём проекте зеркала и только из синхронизации

Code: `packages/db/migrations/0061_pipedrive_deal_history.ts:45-84` · key lines: 46, 51, 58, 66, 74, 78
```ts
const GUARDS = sql.raw(`
      if coalesce(current_setting('app.sync_source', true), '') <> 'pipedrive' then
        raise exception
          'история Pipedrive пишется только в транзакции синхронизации (app.sync_source = pipedrive)'
          using errcode = 'insufficient_privilege';
      end if;
      v_project := nullif(current_setting('app.project_id', true), '')::uuid;
      if v_project is null then
        raise exception 'проект не выставлен' using errcode = 'insufficient_privilege';
      end if;
      -- Проект, вышедший из зеркала (переход, тикет 22), ведёт CRM: его историю и входы в этапы
      -- Pipedrive больше не переписывает.
      if not exists (
        select from public.project p where p.id = v_project and p.pipedrive_mirror
      ) then
        raise exception 'проект % не в зеркале Pipedrive', v_project
          using errcode = 'insufficient_privilege';
      end if;
      if p_items is null or jsonb_typeof(p_items) <> 'array' then
        raise exception 'ожидается массив строк' using errcode = 'invalid_parameter_value';
      end if;
      if jsonb_array_length(p_items) > ${MAX_ROWS} then
        raise exception 'больше ${MAX_ROWS} строк за вызов: %', jsonb_array_length(p_items)
          using errcode = 'program_limit_exceeded';
      end if;
      if exists (select from jsonb_array_elements(p_items) r where jsonb_typeof(r) <> 'object') then
        raise exception 'строка — не объект' using errcode = 'invalid_parameter_value';
      end if;
      perform 1 from public.deal d
        where d.id = p_deal_id and d.project_id = v_project
        for no key update;
      if not found or not exists (
        select from public.external_link l
        where l.project_id = v_project and l.entity_type = 'deal' and l.source = 'pipedrive'
          and l.entity_id = p_deal_id::text
      ) then
        raise exception 'сделка % не связана с Pipedrive в текущем проекте', p_deal_id
          using errcode = 'insufficient_privilege';
      end if;
`)
```

- Что делает: общие проверки обеих функций `security definer`. Вызов разрешён только в транзакции `withSyncProject` (флаг `app.sync_source`). Проект берётся только из `app.project_id` и должен быть в зеркале. Строк — не больше 10 000. Сделка должна принадлежать текущему проекту и иметь ссылку Pipedrive; её строка блокируется до конца транзакции.
- Почему здесь: функции работают с правами владельца и обходят RLS (защиту строк по проекту), поэтому изоляцию проектов держат только эти проверки. Требования перечислены в тикете (п. 2). Проверку зеркала добавил круг 1 ревью: проект может выйти из зеркала (тикет 22), пока идёт ночной запуск.
- Без него: вызов из любого кода приложения или с id сделки чужого проекта переписал бы чужую историю. Задача, начатая до перехода, стёрла бы входы в этапы, которые CRM записала после него. Мутанты «без флага», «без проверки проекта» и «без проверки зеркала» роняют тесты `history.test.ts`.
- Требование: [Что сделать, п. 2](issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: проверка ссылки Pipedrive не отличает основную ссылку от слитой. Это делает `history.ts` (`dealCopies`, `pipedriveIds`) до вызова.


## PR #365 · 20 — Файлы Pipedrive: перенос фоном в пределах бюджета

Вложения клиентов оставались в Pipedrive, а картинки заметок — исходным HTML. Теперь файлы скачиваются фоном в хранилище CRM в пределах доли суточного лимита. Путь выбирается только из id CRM, размер ограничен, тип определяется по содержимому, токен уходит только на адрес API. Перенаправление допустимо только по https на разрешённые хосты, не больше трёх; на чужой хост — остановка и блокирующая проблема `FILES_REDIRECT`. Картинки заметок идут первыми. Остались долги: файл, удалённый в Pipedrive, не уходит в корзину CRM, а список чужих картинок заметок растёт без предела.

### 26. Перенаправления скачивания: только https на хосты DOWNLOAD_HOSTS, не больше трёх

Code: `apps/api/src/pipedrive-filters/client.ts:361-390` · key lines: 374, 376, 377, 379, 383
```ts
  async function follow(first: Response, from: URL, what: string): Promise<Response> {
    let res = first
    let url = from
    for (let hop = 0; REDIRECT_STATUSES.has(res.status); hop++) {
      const location = res.headers.get('location')
      await res.body?.cancel()
      let next: URL | null = null
      try {
        next = location ? new URL(location, url) : null
      } catch {
        next = null
      }
      if (
        hop >= DOWNLOAD_MAX_REDIRECTS ||
        next === null ||
        next.protocol !== 'https:' ||
        next.username !== '' ||
        next.password !== '' ||
        !downloadHost(next.hostname)
      ) {
        throw new PipedriveRedirect(
          `Pipedrive перенаправил скачивание не на разрешённый адрес (${res.status}): ${what}`,
          next === null || next.hostname === '' ? null : next.hostname,
        )
      }
      url = next
      res = await send(url, what, true)
    }
    return res
  }
```

- Что делает: ответ 301/302/303/307/308 на скачивание проходится вручную: адрес из `location` должен быть https, без логина и пароля, на хосте из `DOWNLOAD_HOSTS` (сейчас `pipedrive.com`) или его поддомене; переходов — не больше `DOWNLOAD_MAX_REDIRECTS` (3). Иначе — `PipedriveRedirect` с одним именем хоста (без пути и подписи адреса), запрос туда не уходит.
- Почему здесь: бриф волны (безопасность): «редирект не уносит токен на чужой хост». Список хостов — константа по решению оркестратора в круге 1 ревью (линза безопасности): не ходить на любой хост, а дописать хост хранилища Pipedrive после пробного запуска с настоящим токеном.
- Без него: ответ Pipedrive мог бы отправить сервер CRM по любому адресу, в том числе по http или во внутреннюю сеть. Мутанты «чужой хост», «http», «без предела переходов» роняют `client.test.ts`.
- Требование: [Что сделать, п. 2](issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: куда на деле перенаправляет `/v1/files/{id}/download` настоящего Pipedrive, не проверено: настоящего токена нет. Тест расширения `DOWNLOAD_HOSTS` новым хостом нет — список константный.


## PR #367 · 23 — Приёмка: весь путь на поддельном Pipedrive и пробный перенос владельцем

Автоматические пункты приёмки до этого проверялись по частям. Сквозной тест на одном поддельном Pipedrive проходит «загрузка, опрос, сверка, история, файлы, API» и нашёл ошибку эпика: организация, попавшая в проект только через своих персон, оставалась без владельца. Её исправили: загрузка после записи всех сущностей повторяет организации без владельца. Ручные пункты владельца 8–12 (пробный прогон своим токеном, загрузка в локальную базу, номер сделки, история, менеджер с временным паролем) описаны инструкцией; отметок об их прохождении в тикете нет.

### 27. Ошибка эпика: владелец ставится и тогда, когда ответственный стал участником позже

Code: `apps/api/src/pipedrive-sync/contacts.ts:533-537` · key lines: 534, 535, 536
```ts
  if (row.deleted_at !== null || row.owner_id !== null || pd.ownerPipedriveId === null) return
  const ownerId = target.addOwnerMember
    ? (await ensureOwner(trx, target.projectId, pd.ownerPipedriveId, users, issues)).ownerId
    : await existingOwner(trx, target.projectId, pd.ownerPipedriveId, users)
  if (!ownerId) return
```

- Что делает: копия контакта или организации без владельца, та же версия Pipedrive. Где участие можно завести — как раньше `ensureOwner`. Где нельзя (организация попала в проект только через персон) — теперь владелец ставится, если ответственный уже участник проекта; нового участия нет.
- Почему здесь: `fillMissingOwner` — единственное место, где та же версия дописывает владельца. Правило «в проектах, куда запись попала иначе, владелец — только уже существующий участник» записано в заголовке `contacts.ts`; раньше оно проверялось только при первой записи.
- Без него: пункт 18 — в карточке и колонке «Власник» организации пусто, хотя ответственный работает в проекте (мутант роняет пункты 1 и 18).
- Требование: [Результат, «Ошибка кода эпика»](issues/23-acceptance.md#результат)
- Риски и пробелы test-ов: ночная сверка такие копии не перечитывает (`ownerProjects` в `reconcile.ts` их не выбирает) — владелец, ставший участником после загрузки, появится только при изменении организации или следующем `load`.


## PR #430 · 30 — Локальный стенд с постоянной базой для пробной загрузки из Pipedrive

Стенд для тестов держит базу во временной папке и наполняет её выдуманными данными, поэтому загрузка на нём исчезала бы. Новый стенд хранит базу между запусками, гасит себя сам, слушает только 127.0.0.1, не берёт ничего из окружения терминала и удаляет только то, что создал. Это путь, которым владелец может запустить `pipedrive-sync` на своём компьютере. Замер на поддельном Pipedrive показал, что полная загрузка идёт медленно, и это стало тикетом 31.

### 28. Стенд гасит себя сам, что бы ни случилось с окном

Code: `apps/api/src/cli/local-stand.ts:131-139` · key lines: 131, 134, 135, 138, 139
```ts
  const server = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env,
    detached: true,
    stdio: ['pipe', 'inherit', 'inherit'],
  })
  server.stdin?.on('error', () => {})
  const stop = () => server.stdin?.end()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, stop)
```

- Что делает: база и API живут в отдельном процессе со своей группой, а его stdin — канал управления. Ctrl+C доходит только до внешнего процесса, он закрывает канал, и стенд гасит по порядку клиент, API и PostgreSQL. Окно закрыли или процесс убили — канал закроет сама ОС.
- Почему здесь: порядок остановки тот же, что у стенда e2e; причина отдельной группы записана в комментарии рядом.
- Без него: Ctrl+C пришёл бы сразу всем, и PostgreSQL закрывался бы под ещё работающим API.
- Требование: [Что сделать, п. 1](issues/30-local-stand.md#что-сделать)
- Риски и пробелы test-ов: Ctrl+C, убитое окно и убитый стенд проверяет `local-stand.test.ts`; перезагрузка компьютера не проверена.


## PR #437 · 31 — Ускорить запись pipedrive-sync load

По первому расчёту полная загрузка шла бы 14–24 часа. Две вещи дорожали с каждой записью: поиск ссылки по id Pipedrive без статистики PostgreSQL и поиск закреплённых заметок. Тикет заменил индекс, чтобы поиск не зависел от статистики, перестал читать все ссылки проекта на каждую заметку, пишет частями и продолжает прерванную загрузку с прежними настройками. Проверка архива с CRM и перебор обрывов подтвердили, что содержимое базы то же.

### 29. Поиск ссылки не зависит от статистики

Code: `packages/db/migrations/0069_external_link_record_idx.ts:15-21` · key lines: 18, 20
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create index external_link_record_idx
      on external_link (project_id, entity_id, entity_type, source)
  `.execute(db)
  await sql`drop index external_link_entity_idx`.execute(db)
}
```

- Что делает: заменяет индекс `external_link` на такой, который начинается с id записи CRM. Для поиска по id Pipedrive остаётся один подходящий — уникальный ключ таблицы.
- Почему здесь: прежний индекс и уникальный ключ начинались одинаково, и без статистики PostgreSQL выбирал не тот; причина записана в комментарии миграции. Применённая миграция 0059 не переписывалась.
- Без него: в `load --dry-run` и в первые минуты `load` каждая запись перебирала бы все ссылки своего типа.
- Требование: [Что сделать, п. 1](issues/31-load-speed.md#что-сделать)
- Риски и пробелы test-ов: план без статистики проверяет `project-isolation.test.ts`. Один запрос стал медленнее — очистка корзины на 20 тыс. записей, 21 → 42 мс.


## PR #463 · 32 — Пробный прогон Pipedrive: id воронки и наличие маршрута рядом с числом открытых сделок

По отчёту пробного прогона владелец решает, какие воронки не переносить, но отчёт не показывал, привязана ли воронка к проекту. Теперь в таблице у каждой воронки видно, какой у неё маршрут: проект и код, «нет», «не переносить» или «не проверено». Открытые сделки считаются так же, как их посчитает загрузка. Прогон читает базу только на чтение с ожиданием до пяти секунд. Ошибка из проверки предыдущего тикета — пустая копия воронки в прежнем проекте скрывала заполненные поля — тоже исправлена.

### 30. Открытые сделки считаются так же, как их посчитает загрузка

Code: `apps/api/src/pipedrive-sync/probe.ts:353-365` · key lines: 353, 354, 364
```ts
    const open = isOpenDeal(d)
    const column: DealColumn = open
      ? 'open'
      : archived
        ? 'archived'
        : d.is_deleted !== true && (status === 'won' || status === 'lost')
          ? status
          : 'deleted'
    deals.total++
    const row = deals.byPipeline.get(pipeline) ?? emptyRow()
    row[column]++
    if (open && archived) row.openArchived++
    deals.byPipeline.set(pipeline, row)
```

- Что делает: открытая сделка остаётся открытой, даже если лежит в архиве Pipedrive; сколько таких, считается отдельно. Правило `isOpenDeal` — одно на прогон и на сверку загрузки, оно переехало в `deals.ts`.
- Почему здесь: первая версия считала такие сделки архивными, и проверка PR это нашла: отчёт писал 0, а загрузка потом — 15 неперенесённых.
- Без него: владелец решил бы не переносить воронку, думая, что открытых сделок в ней нет.
- Требование: [Результат, «Доработка по проверке»](issues/32-probe-routes.md#результат)
- Риски и пробелы test-ов: `pipedrive-sync.test.ts` сверяет число прогона с числом загрузки на одних данных, для воронки без маршрута и для «не переносить». Между прогоном и загрузкой сделки в Pipedrive могут измениться.


## PR #467 · 33 — Пробный прогон Pipedrive: сколько записей CRM переносит с изменениями

Загрузка переносит часть записей не один к одному: скидка в цену строки не входит, отрицательная цена становится нулём, у сделки остаются первые 20 меток, результат и важность задачи теряются. Пробный прогон теперь считает, сколько таких записей, и сверяет сумму строки. Правила вынесены из загрузки, загрузка переносит всё как раньше. Каждая сделка спрашивается один раз; неполное число — «не посчитано», а не ноль; прогон переживает короткий сбой и не теряет посчитанное при обрыве.

### 31. Строку товара судит сама загрузка

Code: `apps/api/src/pipedrive-sync/probe.ts:965-985` · key lines: 968, 970, 973, 978
```ts
function countLine(stat: DealLineStat, dealId: number, item: Rec): void {
  let unmapped: Rec
  try {
    unmapped = toDealProduct(item).unmapped
  } catch {
    stat.unreadable++
    return
  }
  const price = numberOrNull(unmapped.item_price)
  if (price !== null && price < 0) {
    stat.negativePrice.lines++
    stat.negativePrice.deals.add(dealId)
  }
  if (unmapped.discount === undefined || unmapped.discount_type !== 'amount') return
  stat.amountDiscount.lines++
  stat.amountDiscount.deals.add(dealId)
  const { match, withTax } = matchSum(item)
  stat.sums[match]++
  if (withTax) stat.withTax++
  if (match === 'none' && unmapped.tax !== undefined) stat.noneTaxed++
}
```

- Что делает: отдаёт строку той же функции, которой её разбирает загрузка. Что она отложила как «не легло в CRM», то прогон и считает. Строка, которую загрузка не разберёт, прогон не роняет, а идёт в отдельное число.
- Почему здесь: `probe.ts` назван в тикете, и там же сказано, что второй копии правил быть не должно.
- Без него: прогон и загрузка со временем разошлись бы. Например, цену −0,001 загрузка округляет до нуля, а своё правило назвало бы её отрицательной.
- Требование: [Что сделать, п. 1](issues/33-probe-counts.md#что-сделать)
- Риски и пробелы test-ов: `probe.test.ts` проверяет скидку суммой и процентом, цену −0,001, строку не той формы и товары удалённой сделки. Скидки на всю сделку прогон не видит: Pipedrive отдаёт их отдельным дорогим запросом.


## PR #470 · 38 — Загрузка из Pipedrive: важность задачи не теряется

Pipedrive отдаёт важность задачи номером варианта, а загрузка понимала только слова low, medium и high. Важность каждой загруженной задачи оставалась пустой, и отчёт об этом молчал. Теперь важность сопоставляется по названию варианта, пустая дописывается той же версией, значение, которое поставил менеджер, не затирается, а ночная сверка находит такие задачи сама. Пробный прогон называет неприсланные поля, а отчёт показывает каждое сопоставление.

### 32. Важность — по названию варианта

Code: `apps/api/src/pipedrive-sync/task-priority.ts:50-57` · key lines: 53, 56, 57
```ts
function levelOf(text: string): TaskPriority | null {
  const words =
    text
      .normalize('NFC')
      .toLowerCase()
      .match(/\p{L}+/gu) ?? []
  const [word, ...rest] = words.filter((w) => !NOISE.has(w))
  return word === undefined || rest.length > 0 ? null : (LEVEL_OF.get(word) ?? null)
```

- Что делает: берёт название варианта, отбрасывает слова вроде «пріоритет» и смотрит на остаток. Осталось ровно одно слово, и оно среди слов важности — это она. Иначе вариант не понят.
- Почему здесь: в описании API номер варианта связан только с его названием, а что значат порядок и цвет, не сказано. По справке Pipedrive названий три: High, Medium и Low. Про перевод там молчат, поэтому понятны и украинские, и русские формы.
- Без него: пришлось бы угадывать по порядку или цвету. Ошибка была бы не видна: «Low» стала бы высокой у тысяч задач.
- Требование: [Как сопоставляется важность](issues/38-task-priority.md#как-сопоставляется-важность)
- Риски и пробелы test-ов: тесты проверяют три языка, оба вида номера, «Вище середнього», «High / Low» и пустое название. Настоящих названий никто не видел; на другом языке вариант останется непонятым, и отчёт его назовёт.


## PR #476 · 34 — Загрузка: разложить поля по группам, как в Pipedrive

После загрузки все поля лежали в одной группе «Pipedrive»: около 140 полей сделки подряд. API Pipedrive группу поля не отдаёт, поэтому группа выбирается по записи, типу и названию из таблицы. Группу получает только новое поле, переименованная группа не появляется второй раз, а поле не становится доступнее роли. Итог загрузки называет поля без пары, а пробный прогон показывает раскладку заранее. Таблицу групп ещё надо сверить с настоящим аккаунтом.

### 33. Группа поля — по записи, типу и названию

Code: `apps/api/src/pipedrive-sync/field-groups.ts:236-241` · key lines: 238, 241
```ts
  const [group, ...others] = Object.entries(table[entity])
    .filter(([, types]) =>
      Object.entries(types).some(([type, names]) => type === field.type && names.includes(name)),
    )
    .map(([found]) => found)
  return group !== undefined && others.length === 0 ? group : null
```

- Что делает: ищет поле в таблице `FIELD_GROUPS` и отдаёт группу, только если строка ровно одна. Нет строки или их две — `null`, то есть «Pipedrive».
- Почему здесь: тикет просит ключ «запись, название и тип»: «Локация» есть в двух группах с разными типами. Ключей полей в таблице нет, потому что репозиторий публичный.
- Без него: поле с неоднозначным названием попало бы в случайную группу, и этого никто бы не заметил.
- Требование: [Что сделать, пп. 1 и 2](issues/34-field-groups.md#что-сделать)
- Риски и пробелы test-ов: тесты проверяют одно название с разными типами, две строки и ни одной, лишние пробелы. Сама таблица — по осмотру 3–4 ноября; изменилось ли что-то в аккаунте с тех пор, тест не узнает, это покажет `probe`.


## PR #492 · 35 — Загрузка: телефоны как есть, сделки и лиды без контакта, задачи без даты

CRM уже хранила любой номер, сделку без контакта и задачу без даты, а загрузка подгоняла данные под прежние правила: прятала странный номер в служебную таблицу, заводила сделке без человека ложный контакт, пропускала лид без человека, ставила задаче без даты день создания. Теперь телефон пишется как есть вместе с подписью, отсутствие человека отличается от «контакт ещё не записан», а ложные заглушки прежней загрузки снимаются. Отказ справочника не останавливает опрос.

### 34. Нет человека, нет контакта и «контакт ещё не записан» — разные случаи

Code: `apps/api/src/pipedrive-sync/deals.ts:493-504` · key lines: 493, 496, 499, 503
```ts
  if (personPipedriveId === null) {
    const current = row?.primary_contact_id ?? null
    const kept = (await stubState(trx, current)) === 'edited'
    return { contactId: kept ? current : null, trashedContactId: null }
  }
  const removed = row?.trashed_contact_id ?? null
  if (removed !== null && removed === (await findLinked(trx, 'contact', personPipedriveId))) {
    return { contactId: null, trashedContactId: removed }
  }
  const contactId = await linkedParty(trx, 'contact', personPipedriveId)
  return contactId === null ? null : { contactId, trashedContactId: null }
}
```

- Что делает: человека в Pipedrive нет — сделка без контакта. Человека удалил из CRM пользователь — сделка остаётся без него. Копии человека нет — ответ `null`, и сделка ждёт с проблемой `PENDING_LINK`.
- Почему здесь: правило одно на сделки и лиды: `leads.ts` зовёт ту же функцию.
- Без него: сделка, чей контакт ещё не записан, молча осталась бы без него, а удалённый пользователем контакт вернулся бы.
- Требование: [Что сделать, п. 2–4](issues/35-load-main-records.md#что-сделать)
- Риски и пробелы test-ов: тесты проходят все случаи у сделок и у лидов. Удалённый контакт сделка помнит, пока он в корзине: через 30 дней или после «удалить окончательно» он вернётся со следующим изменением сделки.


## PR #497 · 36 — Загрузка: товары, участники, поля, ссылки Drive и длинные заметки

В CRM появилось место для скидок, участников сделки, должности и дня рождения контакта, места встречи, файлов-ссылок и длинных заметок, а загрузка о них не знала. Теперь она переносит скидку строки и сверяет сумму строки с Pipedrive, читает участников сделок, день рождения, метки и мессенджеры контакта и ссылки на внешние файлы; предел заметки — 100 000 знаков. Убирается только своё; убранное человеком не возвращается. Вопрос, входит ли основной контакт в `participants_count`, ждёт настоящего Pipedrive.

### 35. Скидка строки товара

Code: `apps/api/src/pipedrive-sync/deal-products.ts:177-195` · key lines: 189, 192
```ts
  const discountType = DISCOUNT_TYPES.find((type) => type === (pd.discount_type ?? 'percentage'))
  const discount =
    discountType === 'amount'
      ? within(pd.discount ?? 0, MAX_AMOUNT, 2)
      : within(pd.discount ?? 0, 100, LINE_PERCENT_DECIMALS)
  let terms: { discount: number; discountType: DiscountType } = {
    discount: 0,
    discountType: 'percentage',
  }
  if (pd.discount) {
    const own = discountType && discount !== null ? { discount, discountType } : null
    // Скидка больше самой строки (в том числе у цены, которую CRM не хранит) суммы не имеет.
    const fits = own && discountFits({ quantity, unitPrice, ...own })
    if (fits) terms = own
    if (!fits || own.discount !== pd.discount) {
      unmapped.discount = pd.discount
      unmapped.discount_type = pd.discount_type ?? null
    }
  }
```

- Что делает: читает скидку Pipedrive: процент или сумму. Скидка, которую CRM не примет или с которой строка ушла бы в минус, в строку не пишется, а остаётся в служебной таблице. Туда же идёт исходное число, если его пришлось округлить.
- Почему здесь: файл назван в тикете; помещается ли скидка, решает общая `discountFits`, та же, что у ручного ввода.
- Без него: строка показывала бы цену до скидки, и сумма товаров не сходилась бы с суммой сделки.
- Требование: [Что сделать, п. 1](issues/36-load-lost-data.md#что-сделать)
- Риски и пробелы test-ов: тесты: процент, сумма, налог двух видов, 2,5 штуки, примечание, смена одной скидки, смена товара. Настоящих строк Pipedrive не видели.


## PR #502 · 37 — Пробная загрузка полного объёма с новыми видами данных

Полную загрузку мерили на простых данных. На данных, похожих на жизнь, нашлись ошибки: терялись лиды клиентов «Франча», их задачи и заметки уходили в ALPI, сделка, один раз пропавшая из ответа Pipedrive, оставалась в корзине, а ночная сверка принимала пустой список сделок за полный. Все три исправлены. Замер на 100 % объёма идёт в CI на выдуманных данных, а сравнивается содержимое базы, а не число строк. Повтор загрузки и опрос после неё на 100 % остались без доказательства; слияние согласовано с управляющей сессией.

### 36. Копия контакта там, где его лид

Code: `apps/api/src/pipedrive-sync/contacts.ts:470-487` · key lines: 480, 485
```ts
export function neededProjects(
  entity: PartyEntity,
  pipedriveId: number,
  index: DealIndex,
  routes: ReadonlyMap<number, string>,
  fallback: string,
): Set<string> {
  const persons =
    entity === 'contact' ? [pipedriveId] : [...(index.organizationPersons.get(pipedriveId) ?? [])]
  const projects = new Set(
    persons.flatMap((id) => [...routeProjects(routes, index.participants.get(id))]),
  )
  const ofLead =
    persons.some((id) => index.leadPersons.has(id)) ||
    (entity === 'organization' && index.leadOrganizations.has(pipedriveId))
  if (ofLead) projects.add(fallback)
  return projects
}
```

- Что делает: называет проекты, где копия контакта или организации нужна чужим записям: сделкам, где он участник, и активному лиду. Лиды пишутся в проект по умолчанию, ALPI.
- Почему здесь: правило участников сделки уже стояло здесь; лид добавлен к нему решением управляющей сессии, записанным в «Результате».
- Без него: лид человека, чьи сделки только во «Франче», ждал бы контакта с `PENDING_LINK` и в CRM не попал бы никогда.
- Требование: [Что сделать, п. 1 и 3](issues/37-trial-load-new-data.md#что-сделать)
- Риски и пробелы test-ов: `lead-parties.test.ts`: загрузка, опрос, сверка, повтор, уже застрявший лид, лид исчез, в архиве, стал сделкой. Сколько таких лидов на самом деле, скажет `probe`.


## PR #509 · 39 — Контакты и организации, живые в Pipedrive, возвращаются из корзины сами

Pipedrive один раз не отдал контакт, синхронизация положила его в корзину CRM, а обратно не вернула: через 30 дней живой клиент стёрся бы. Теперь новая версия возвращает копию; более старая возвращает после чтения по id. Правка, сделанная в CRM, переживает корзину. Два дополнительных места, где участие записывалось не в тот проект, закрыты правилом «не уверен — не переноси». Повторная загрузка больше не верит неполному списку.

### 37. Не уверен — не переноси

Code: `apps/api/src/pipedrive-sync/contacts.ts:828-845` · key lines: 835, 840, 842, 844
```ts
export async function homeProject(
  db: Kysely<Database>,
  copies: readonly string[],
  homes: PartyHomes | undefined,
  [entity, pipedriveId]: readonly [PartyEntity, number],
  current: string | null,
): Promise<string | null> {
  if (copies.length <= 1 || !homes) return chooseProject(db, copies)
  const { projects, proven } = await homes.of(entity, pipedriveId)
  const own = copies.filter((projectId) => projects.has(projectId))
  const chosen = await chooseProject(db, own.length > 0 ? own : copies)
  if (proven === null || chosen === null) return chosen
  const unaccepted = await homes.unaccepted()
  if (current !== null && copies.includes(current)) {
    return unaccepted || !proven.has(chosen) ? current : chosen
  }
  return unaccepted ? null : chosen
}
```

- Что делает: выбирает проект задачи и заметки. CRM держит непринятые сделки или проект ими не подтверждён — записанная остаётся, где была. Новая при непринятых сделках ждёт ночной сверки. Копия клиента одна — запись идёт в её проект.
- Почему здесь: правило «дома» записи уже стояло здесь; им пользуются задачи, заметки и лиды.
- Без него: сделка «Франча» с неизвестной валютой опросу не видна: правленая задача ушла бы в ALPI, а её ответственный стал бы участником ALPI. И наоборот: не принята сделка ALPI — задача ушла бы во «Франч».
- Требование: [Что сделать, п. 8](issues/39-returned-records.md#что-сделать)
- Риски и пробелы test-ов: `record-home.test.ts`: правленое, новое и лид, в обе стороны. Чья непринятая сделка, проблема не помнит, поэтому ждут и чужие новые записи. Сделка, не записанная из-за ошибки одной записи, проблемы не оставляет и в счёт не идёт.


## PR #520 · 41 — Заметка, исправленная в CRM, переезжает вместе со сделкой

Сделка ушла в другой проект, а её заметку до этого исправили в CRM. Версия Pipedrive была старше правки, поэтому синхронизация отвечала «без изменений», и заметка оставалась у копии в корзине, а через 30 дней стиралась. Теперь заметка уезжает такой, какой её оставили. То же сделано для задачи, строки товаров, участника и файла; файл едет внутри хранилища, а ссылка помнит удалённый файл. Системная строка истории правкой не считается.

### 38. Заметка уезжает такой, какой её оставили

Code: `apps/api/src/pipedrive-sync/notes.ts:766-804` · key lines: 782, 790, 793, 799, 801
```ts
async function crmVersion(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdNote,
  row: NoteRow,
): Promise<{ pd: PdNote; carried: CarriedNote } | null> {
  const number = async (entity: TargetKind, id: string | null) =>
    id === null ? null : ((await pipedriveIds(trx, entity, [id])).get(id) ?? null)
  const deal = await number('deal', row.deal_id)
  const lead =
    deal === null &&
    row.deal_id !== null &&
    pd.leadPipedriveId !== null &&
    (await findLinked(trx, 'lead', pd.leadPipedriveId)) === row.deal_id
      ? pd.leadPipedriveId
      : null
  const source = await pendingSourceHtml(trx, pd.pipedriveId, row)
  const version: PdNote = {
    ...pd,
    dealPipedriveId: deal,
    leadPipedriveId: lead,
    personPipedriveId: await number('contact', row.contact_id),
    organizationPipedriveId: await number('organization', row.organization_id),
    content:
      source === null || source.stale ? await withPipedriveImages(trx, row.text) : source.content,
    updatedAt: new Date(row.updated_at),
  }
  if (!attached(version)) return null
  const { edited_by } = row
  return {
    pd: version,
    carried: {
      projectId,
      copies: sameContent(row, await readCarried(trx, 'note', pd.pipedriveId)),
      edited: { edited_by, edited_at: edited_by === null ? null : row.edited_at },
      pinnedAt: pinOf(row),
    },
  }
}
```

- Что делает: собирает из копии CRM версию заметки: текст, время, закрепление, отметку «исправлена» и номера Pipedrive записей, к которым заметка привязана. По этим номерам дальше находится новый проект.
- Почему здесь: дальше работает прежний путь записи (`placeNote`, `writeNote`) с его очисткой текста и проверкой прав; второго пути записи нет.
- Без него: текст человека остался бы в корзине прежнего проекта.
- Требование: [Что сделать, п. 1](issues/41-edited-note-moves.md#что-сделать)
- Риски и пробелы test-ов: картинка, загруженная в CRM, не едет; заметка из одной такой картинки остаётся на месте с проблемой `NOTE_TEXT_INVALID`. Своего теста на это нет.


## PR #523 · 43 — Значение нового поля Pipedrive не теряется между опросами

Описания полей опрос читает раз в час и сразу считал их свежими. Если проход обрывался до записи полей, новое поле в CRM не появлялось, а сделка, изменённая в этот час, записывалась без его значения: оно ложилось в `pipedrive_unmapped`, и никто его не дописывал. Теперь описания свежие только после записи полей, поле заводится и ради того, кто его ждёт, а значение дописывается в запись. Поле лида, о котором CRM ещё не знает, обрабатывается так же.

### 39. Описания свежие, когда поля записаны

Code: `apps/api/src/pipedrive-sync/poll.ts:387-424` · key lines: 403, 418, 420, 423
```ts
export async function prepareContext(
  opts: SyncOptions,
  projects: ReadonlySet<string>,
): Promise<{ ctx: LoadContext; writeFields: (() => Promise<EntityResult>) | null }> {
  const ctx = createLoadContext(opts.db, projects, async () => null)
  ctx.fresh = true
  const put = (lists: Partial<Record<ArchiveList, unknown[]>>) => {
    for (const [list, items] of Object.entries(lists)) ctx.setList(list as ArchiveList, items ?? [])
  }
  put(await entityDef('user').fetchAll(opts.client, ctx))
  put(await entityDef('dictionary').fetchAll(opts.client, ctx))
  const fields = entityDef('field')
  const cache = opts.fieldCache ?? newFieldCache()
  const now = opts.now()
  const fresh = cache.at !== null && now.getTime() - cache.at.getTime() < FIELDS_EVERY_MS
  if (!fresh) {
    cache.at = null
    const known = cache.lists.activity_fields ?? []
    cache.lists = await fetchFieldLists(opts.client, async (client) => {
      try {
        return await fetchTaskFields(client)
      } catch (error) {
        // Справочник нужен только важности задач: без него опрос и сверка идут дальше (тикет 35), а
        // стоящую важность не трогают (task-priority.ts).
        if (pipedriveEndsPass(error) || !refused(error)) throw error
        opts.log(`Справочник полей задач не прочитан: ${(error as Error).message}`)
        return known
      }
    })
  }
  for (const list of fields.lists) ctx.setList(list, cache.lists[list] ?? [])
  const writeFields = async () => {
    const result = await fields.write(ctx)
    cache.at = now
    return result
  }
  return { ctx, writeFields: fresh ? null : writeFields }
}
```

- Что делает: читает описания, а вызывающему отдаёт функцию записи полей. Время чтения запоминается только после неё.
- Почему здесь: по тикету описания считаются свежими только после записи в базу; прежде время ставилось в этой же функции.
- Без него: проход, оборванный тайм-аутом, прятал бы новое поле на час.
- Требование: [Что сделать, п. 1](issues/43-new-field-values.md#что-сделать)
- Риски и пробелы test-ов: обрыв проверен на тайм-ауте списка сделок; обрыв самой записи полей отдельным тестом не проверен.


## PR #524 · 42 — Непереехавшие записи CRM не стираются молча

Сделку в Pipedrive перенесли в воронку другого проекта. Записи Pipedrive уехали за ней, а созданные в самой CRM заметки, задачи, файлы, строки товаров, участники и свои поля остались у копии в корзине и через 30 дней стёрлись бы. Эти записи не переезжают: в зеркале их создать нельзя, и перенос добавил бы сложный код ради редкого случая. Вместо этого у прежнего проекта открывается неблокирующая проблема `CRM_RECORDS_LEFT` с номером сделки, видом и числом, а очистка корзины такую копию не стирает, пока человек не закроет строку.

### 40. Кого не стирает очистка

Code: `apps/api/src/pipedrive-sync/left-records.ts:132-143` · key lines: 134, 135, 137
```ts
export async function heldInTrash(trx: Transaction<Database>): Promise<Set<string>> {
  const { rows } = await sql<{ id: string }>`
    with recursive held(id) as (
      select i.pipedrive_id::uuid from pipedrive_issue i where ${openLeft}
      union
      select d.merged_into_id from deal d join held on held.id = d.id
      where d.merged_into_id is not null
    )
    select id from held
  `.execute(trx)
  return new Set(rows.map((row) => row.id))
}
```

- Что делает: находит сделки, у которых строка открыта, и все, в которые такую сделку слили. Очистка корзины их пропускает.
- Почему здесь: слитая сделка скрыта и стирается вместе с оставшейся, поэтому держать надо всю цепочку.
- Без него: копию со строкой слили в другую, ту отправили в корзину — и через 30 дней стёрлись бы обе.
- Требование: [Что сделать, п. 2](issues/42-crm-made-records-move.md#что-сделать)
- Риски и пробелы test-ов: очистка спрашивает о строках после блокировки сделок; сам переезд во время очистки тест не запускает.


## PR #528 · 44 — Запись строк товаров не перебирает все строки проекта

Запись товаров искала строки сделки по ссылкам и соединяла два столбца разных типов, а под row-level security (база сама показывает только строки своего проекта) такое сравнение не идёт в индекс. На полном объёме шаг занимал 167 секунд, хотя менять было нечего. Теперь ссылки ищутся по готовому списку строк сделки, это же сделано для строк из полей «Пакет» и «Бронь». Тест считает прочитанные строки, а не время. Сделки, у которых ничего не изменилось, по-прежнему проходят запись целиком: отсюда оставшиеся 73 секунды.

### 41. Искать ссылки по готовому списку строк

Code: `apps/api/src/pipedrive-sync/deal-products.ts:394-405` · key lines: 396, 405
```ts
export const linesOfDeals = (dealIds: readonly string[]) =>
  sql<{ id: string }>`
    select own.id from deal_product own where own.deal_id = any(cast(${dealIds} as uuid[]))
  `

/**
 * Условие «ссылка `link` ведёт на строку из `lines`» готовыми значениями id — в дополнение к соединению
 * ссылки со строкой. Соединение приводит uuid к text, под row-level security оно не уходит в индекс, и без
 * этого условия на каждую сделку читались бы ссылки всех строк проекта (тикет 44).
 */
export const linkOfLine = (link: string, lines: RawBuilder<{ id: string }>) =>
  sql<boolean>`${sql.ref(`${link}.entity_id`)} = any(array(select line.id::text from (${lines}) line))`
```

- Что делает: первая функция отдаёт id строк товаров нужных сделок, вторая требует, чтобы ссылка вела на одну из них. Список id база собирает один раз и ищет по нему ссылки в индексе.
- Почему здесь: файл назван в тикете. Приведение `uuid` к `text` здесь стоит у значений списка, а не у столбца таблицы, поэтому индексу не мешает.
- Без него: база читала бы ссылки всех строк проекта на каждую сделку.
- Требование: [Что сделать, п. 2](issues/44-product-lines-query.md#что-сделать)
- Риски и пробелы test-ов: выбор плана зависит от объёма; тест проверяет его на 5 тыс. сделок, замер — на 220 тыс.


## PR #532 · 40 — Ночная сверка с Pipedrive не держит все списки в памяти

Ночная сверка работает внутри процесса `api` и держала списки сделок, контактов, задач и заметок в памяти целиком: на 220 тысячах сделок процесс занимал около 4 ГБ, и нехватка памяти ночью уронила бы весь сервер. Теперь длинные списки пишутся во временные файлы тем же архивом, что и загрузка, и читаются по записи; копии CRM читаются порциями по 1000. Если файл пропал или изменился, сверка останавливается и ничего по нему не удаляет. При нехватке места появляется проблема `NO_DISK_SPACE`.

### 42. Неполному файлу сверка не верит

Code: `apps/api/src/pipedrive-sync/reconcile-files.ts:271-287` · key lines: 274, 275
```ts
  const check = async (list: ArchiveList) => {
    // Файла ещё не было: первая дозапись его создаст.
    if (!written.has(list) && !(await hasList(root, run, list))) return
    if (written.get(list) === (await stamp(list))) return
    throw new ArchiveError(
      `Временный файл списка ${list} пропал или изменился: сверка остановлена, по нему ничего не удаляется`,
    )
  }
  const checked: ReconcileLists = {
    ...archive,
    async *items(list, skip, only) {
      if (written.get(list) === null) return
      await check(list)
      yield* archive.items(list, skip, only)
      await check(list)
    },
    count: async (list) => (written.get(list) === null ? 0 : archive.count(list)),
```

- Что делает: запоминает размер и время файла после своей записи и сверяет их до и после каждого чтения. Не сошлось — ошибка.
- Почему здесь: чего нет в списке Pipedrive, то сверка проверяет по номеру и убирает в корзину. Файл мог пропасть или обрезаться между чтениями.
- Без него: по короткому списку живые записи выглядели бы удалёнными.
- Требование: [Что сделать, п. 2](issues/40-reconcile-memory.md#что-сделать)
- Риски и пробелы test-ов: файл, который подменили с тем же размером и временем, проверка не заметит.


## 43. Стыки между Ticket-ами

Тикеты передают друг другу готовые части: основу (01 клиент, 02 модель синхронизации), справочники и поля (07, 08), записи сущностей (09, 11–14, 17, 24, 25, 27), общий код (29), загрузку (15), фоновые задачи (16, 19, 20), экран (21), приёмку (23) и тикеты по итогам пробных загрузок (30–44). Ниже — передачи, которые видны в историях тикетов. Передача с `done: no` не доделана; причина записана рядом.
- 01 → 05: счётчик токенов и предел расхода клиента — пробный прогон останавливается на пределе, а дневной лимит ловит отдельной ошибкой · done: yes
- 01 → 19: тот же счётчик — история сделок берёт долю суточного бюджета · done: yes
- 01 → 20: тот же счётчик — перенос файлов берёт остаток доли суток после истории · done: yes
- 02 → 03: индекс `external_link_entity_idx` по записи CRM — поиск номера Pipedrive на каждом ответе · done: yes
- 02 → 31: тикет 31 заменил этот индекс на `external_link_record_idx` (миграция 0069): без статистики PostgreSQL выбирал не тот индекс · done: yes
- 02 → 04: флаг `pipedrive_mirror` — слой режима зеркала, который отвечает 409 на запись · done: yes
- 02 → 11: функция записи времени Pipedrive и проблемы синхронизации — запись сделок с исходными датами · done: yes
- 02 → 17: функция времени принимает только ссылку `deal`, поэтому `created_at` сделки-лида — время записи, а не создания лида; нужна миграция · done: no — номера миграции в волне не было, и ни один другой тикет эпика её не добавил
- 04 → 15: фоновые задачи очереди, поставленные до включения зеркала — загрузка считает их до записи и не начинает, пока они есть · done: yes
- 15 → 16: гонка «запрос прошёл проверку зеркала до его включения, а задачу поставили после подсчёта» · done: no — тикет 16 её не упоминает, закрытие не найдено
- 15 → 16: объединения записей приходят событиями опроса, загрузка их не вызывает · done: yes
- 15 → 17: лиды в реестре загрузки · done: yes
- 15 → 19: история сделок · done: yes
- 15 → 20: файлы · done: yes
- 06 → 16: отключение пользователя в Pipedrive не лишало входа тех, кому выдали пароль; теперь сессии отключённого пропадают, когда у него нет включённого участия ни в одном проекте · done: yes
- 08 → 10: ссылки `field`, `field_option` и `user` — перенос фильтров сопоставляет по ним · done: yes
- 08 → 27: поля брони и пакетов не заводятся полями — строки товаров из них пишет тикет 27 · done: yes
- 09 → 28: строки `pipedrive_unmapped` не чистились при окончательном удалении записи · done: yes
- 09 → 16: сделки, заметки и задачи организации, исчезнувшей при объединении; ночная сверка пишет их заново на победителя (`reconcile.ts`, тест в `reconcile.test.ts`) · done: yes
- 11 → 16: вытесненная сделка перечитывается, когда соперницу закрыли; правило одной открытой сделки позже отменил владелец · done: yes
- 11 → 29: повторяющиеся шаги удаления, объединения, владельца и проблем — общие помощники · done: yes
- 12 → 27: строки из полей «Пакет» и «Бронь» пишет тот же модуль товаров, в той же транзакции · done: yes
- 14 → 20: картинки заметок берутся из файлов CRM, перенесённых тикетом 20 · done: yes
- 14 → 25: закрепление заметок · done: yes
- 14 → 36: заметки длиннее 20 000 знаков не переносились — предел стал 100 000 · done: yes
- 16 → 21: переменные `PIPEDRIVE_*` для сервиса `api` и экран состояния · done: yes
- 16 → 18: событие вебхука о лиде только отмечается, приёмнику нужно разрешить «-» в пути клиента · done: no — приёмник вебхука (18) перенесён в эпик запуска
- 17 → 37: лиды клиентов «Франча» терялись, их задачи и заметки уходили в ALPI · done: yes
- 19 → 21: ход загрузки истории (`done` и `total`) на экране · done: yes
- 19 → 21: команда, которая возвращает сделки из отказов в очередь повтора · done: no — такой команды нет, сделка ждёт следующего изменения в Pipedrive
- 20 → 21: ход переноса файлов на экране · done: yes
- 20 → 41: файлы переехавшей сделки остаются у прежней копии · done: yes
- 23 → 30: пробный перенос владельцем на своём компьютере — локальный стенд · done: yes
- 23 → 37: ручная приёмка владельца, пункты 8–12, на настоящем Pipedrive · done: no — отметок о прохождении в тикетах эпика нет
- 30 → 31: замер на стенде — полная загрузка идёт слишком долго · done: yes
- 31 → 37: быстрая загрузка — полный замер на 100 % объёма · done: yes
- 05 → 32: числа пробного прогона — таблица маршрутов воронок · done: yes
- 05 → 33: отказ списка архивных сделок убирает из отчёта все числа сделок · done: no — тикет 33 называет это долгом тикета 05
- 24 → 33: у сделки остаются первые 20 меток — пробный прогон считает, сколько таких сделок · done: yes
- 33 → 36: скидка в цене строки не переносилась · done: yes
- 33 → 38: важность задачи терялась · done: yes
- 34 → 37: группы полей — проверка в пробной загрузке · done: yes
- 35 → 37: телефоны как есть, сделки и лиды без контакта, задачи без даты · done: yes
- 37 → 39: ночная сверка принимала пустой список за полный, сделка, один раз пропавшая из ответа, оставалась в корзине; тикет 39 распространил возврат на контакты и организации · done: yes
- 39 → 40: копия человека без сделок, удалённая администратором ALPI, считается «он там есть»; новый клиент с непрочитанной сделкой получает копию в ALPI · done: no — тикет 40 про память сверки и этого не касается
- 39 → 41: правка в CRM переживает корзину — то же для заметки и задачи при переезде сделки · done: yes
- 41 → 42: переезд записей, созданных в CRM, за сделкой · done: no — тикет 42 их не переносит: открывает проблему `CRM_RECORDS_LEFT` и не даёт очистке стереть копию
- 44 → 40: быстрая запись товаров — сверка меряется «до» на коде уже с ней · done: yes

## Итог

CRM может принять данные Pipedrive: команда `pipedrive-sync` делает пробный прогон без персональных данных в отчёте и первичную загрузку, а опрос изменений и ночная сверка держат CRM в соответствии с Pipedrive. История сделок и файлы догружаются фоном в пределах доли суточного бюджета. Пока проект — зеркало, записи из Pipedrive нельзя менять ни из интерфейса, ни ключом API, ни приёмом регистраций. Администратор видит проблемы синхронизации и отчёт сверки, а владелец может попробовать загрузку на локальном стенде.

Главные решения. Запись идёт отдельной транзакцией на запись, а версию записи решает время Pipedrive. Что нельзя записать как есть, становится проблемой синхронизации, а не частичной записью. Удаление идёт только после проверки по id. Что CRM не может принять, лежит в `pipedrive_unmapped` и не теряется. При сомнении запись остаётся, где была («не уверен — не переноси»). Неполный список не считается полным.

Осталось открытым:

- ручная приёмка владельца (пункты 8–12 тикета 23) не отмечена, и настоящий Pipedrive ни один тикет эпика не читал: все числа получены на поддельном Pipedrive и выдуманных данных;
- `created_at` сделки-лида — время записи, а не создания лида (нужна миграция функции времени);
- нет команды возврата сделок из отказов истории в очередь повтора;
- файл, удалённый в Pipedrive, не уходит в корзину CRM; список чужих картинок заметок растёт без предела;
- гонка «задачу очереди поставили после проверки зеркала» не закрыта;
- два долга тикета 39: копия человека без сделок, удалённая администратором, и клиент с непрочитанной единственной сделкой;
- созданные в CRM записи не переезжают за сделкой: их показывает проблема `CRM_RECORDS_LEFT`, а закрывает человек;
- отказ списка архивных сделок в пробном прогоне убирает все числа сделок;
- таблицу групп полей и названия вариантов важности ещё надо сверить с настоящим аккаунтом;
- приёмник вебхука и день перехода лежат в эпике запуска, не здесь.

## Проверка

Эпик целиком проверяет тикет 23: тест `apps/api/src/pipedrive-sync/acceptance.test.ts` проходит загрузку, опрос, сверку, историю, файлы и API на одном поддельном Pipedrive, 15 тестов, exit 0. Три мутанта кода в копии дерева делают его красным. Каждый PR с кодом прошёл проверку: в историях сорока одного PR стоит `VERIFIED` (в восемнадцати из них суженный, `NARROW`), для PR #532 тикета 40 результат ревью ещё не записан. Локально полные тесты в эпике не запускали: по условию поручения они идут только в CI.

Скорость и память измерены на поддельном Pipedrive, 100 % объёма, на выдуманных данных. Тикет 37 сравнил содержимое базы после загрузки и после повтора, расхождений нет. Тикет 40 снял память сверки на одной машине до и после: пик процесса 3 988 МБ против 498 МБ, время 185 с против 219 с, база после сверки та же.

Не проверено: настоящий Pipedrive; повтор загрузки, опрос и сверка после него на 100 % (тикет 37); настоящая заполненность диска и массовое удаление на полном объёме (тикет 40); одновременная правка человеком и дописывание значений (тикеты 43, 44); ручной проход владельца.

## Проверить себя

1. Ночная сверка получила неполный список сделок из Pipedrive. Что она сделает с живыми копиями, которых в списке нет?
   - Ответ: перечитает каждую по id и положит в корзину только по ответу 404 или 410. Если таких копий больше 200 и больше пятой части живых, шаг удаления пропускается с записью в журнал. Если временный файл списка пропал или изменился между чтениями, сверка останавливается и по нему ничего не удаляет.
   - Строки: `apps/api/src/pipedrive-sync/reconcile.ts:250-279`, `apps/api/src/pipedrive-sync/reconcile-files.ts:271-287`
2. Менеджер или ключ API пытается изменить сделку в проекте, который ещё зеркало Pipedrive. Что произойдёт и почему синхронизацию это не останавливает?
   - Ответ: слой отвечает `409 PROJECT_MIRROR_READ_ONLY`, а если строки проекта нет, тоже отказывает. Слой стоит только на HTTP, а синхронизация пишет в базу напрямую, поэтому ей он не мешает.
   - Строки: `apps/api/src/middleware/mirror-mode.ts:90-105`
3. Загрузка оборвалась, а в очереди проекта остались фоновые задачи массовых операций. Можно ли запустить загрузку снова?
   - Ответ: зеркало уже включено, а запись не начнётся, пока такие задачи есть. Архив выгружен, и повтор продолжит с записи, когда очередь опустеет. Гонку «задачу поставили после подсчёта» код не закрывает.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:739-748`
