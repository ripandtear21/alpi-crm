# Code story — crm-pipedrive-sync 19: История сделок из changelog Pipedrive: изменения полей и этапы с исходным временем и автором

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 19 · PR: - · Language: ru

## 1. Что было не так

Зеркало Pipedrive переносило сделки только в их текущем виде: прошлое сделки (кто и когда менял сумму, этап, поля) оставалось в Pipedrive. Лента карточки была пустой до перехода, а фильтры «Етап — був» и «увійшов на етап» (`crm-filters/15`) не находили старые сделки. Решение владельца 2026-12-04 (ADR 0008): история изменений сделок переносится с исходным временем и автором. Роль приложения не может удалять строки `change_log` и писать в `deal_stage_entry` — замену делают функции базы.
- Требование: [Что сделать](../issues/19-deal-history.md#что-сделать)

## 2. Функции истории пишут только в своём проекте зеркала и только из синхронизации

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
- Требование: [Что сделать, п. 2](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: проверка ссылки Pipedrive не отличает основную ссылку от слитой. Это делает `history.ts` (`dealCopies`, `pipedriveIds`) до вызова.

## 3. Пометку «из Pipedrive» ставит только функция

Code: `packages/db/migrations/0061_pipedrive_deal_history.ts:87-104` · key lines: 89, 93, 100
```ts
  await sql`
    alter table change_log add column source text
      constraint change_log_source_check check (source is null or source = 'pipedrive')
  `.execute(db)
  // Вставка роли приложения — все столбцы, кроме source (список — из каталога, чтобы не
  // разойтись со столбцами прежних миграций).
  await sql`revoke insert on change_log from alpi_app`.execute(db)
  await sql`
    do $$
    begin
      execute format('grant insert (%s) on change_log to alpi_app', (
        select string_agg(quote_ident(column_name), ', ' order by ordinal_position)
        from information_schema.columns
        where table_schema = 'public' and table_name = 'change_log' and column_name <> 'source'
      ));
    end
    $$
  `.execute(db)
```

- Что делает: добавляет столбец `source`. Табличное право `INSERT` роли приложения заменено правом по столбцам — всем, кроме `source`.
- Почему здесь: тикет требует, чтобы права роли не расширялись. Почему сужено именно `INSERT`, в тикете не записано: это решение реализации, оно вынесено в «Решено без владельца».
- Без него: код приложения мог бы вставить строку с `source = 'pipedrive'`, и откат её бы не тронул — так правку можно было бы спрятать от отката.
- Требование: [Что сделать, п. 2](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: список столбцов берётся на момент миграции. Столбец, добавленный позже, получит право только через `GRANT` своей миграции.

## 4. Вход в этап строится по каждой стороне смены отдельно

Code: `apps/api/src/pipedrive-sync/history.ts:321-351` · key lines: 324, 326, 327, 349, 351
```ts
    const at = entry.at.toISOString()
    // Входы в этапы — по каждой стороне отдельно: этап, удалённый в Pipedrive или из воронки
    // другого проекта, не выбрасывает вход в сопоставленный этап другой стороны.
    if (field === 'stageId' && before !== after) {
      stages.push({
        before: typeof before === 'string' ? before : null,
        after: typeof after === 'string' ? after : null,
        at,
      })
    }
    if (before === undefined || after === undefined) {
      skip('unmapped_value')
      continue
    }
    if (JSON.stringify(before) === JSON.stringify(after)) {
      skip('same_value')
      continue
    }
    rows.push({
      occurred_at: at,
      actor_id: entry.actor === null ? null : (actors.get(entry.actor) ?? null),
      field,
      before,
      after,
    })
  }
  // Первый этап — до первой смены, со временем создания сделки; затем каждая смена.
  const entriesOut: StageEntry[] = []
  const first = stages[0]?.before
  if (first) entriesOut.push({ stage_id: first, entered_at: deal.createdAt.toISOString() })
  for (const s of stages) if (s.after) entriesOut.push({ stage_id: s.after, entered_at: s.at })
```

- Что делает: смена этапа запоминается до проверки «обе стороны сопоставлены». Сама строка истории со стороной без пары пропускается, а вход в сопоставленный этап остаётся.
- Почему здесь: тикет, п. 3 — по входам в этапы работают условия «етап — був» и «увійшов на етап». Ошибку нашёл круг 1 ревью: смена 12 → удалённый этап → 11 теряла вход в 12.
- Без него: сделка, проходившая через этап, удалённый в Pipedrive, не находится фильтром «Етап — був 12» (мутант роняет `history.test.ts`).
- Требование: [Что сделать, п. 3](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: время пребывания на несопоставленном этапе не хранится: вход в него просто пропущен.

## 5. Отказ по одной сделке не останавливает загрузку

Code: `apps/api/src/pipedrive-sync/history.ts:610-635` · key lines: 611, 612, 617, 630, 631
```ts
function isFatal(error: unknown): boolean {
  if (pipedriveEndsPass(error)) return true
  if (error instanceof PipedriveError) return false
  const code = sqlState(error)
  if (typeof code === 'string') {
    // Классы SQLSTATE 08 (соединение), 57P (остановка сервера), 53300 (нет соединений) и коды
    // сокета Node (ECONNRESET…).
    return /^(08|57P)/.test(code) || code === '53300' || /^E[A-Z]+$/.test(code)
  }
  return error instanceof Error && /Connection terminated/i.test(error.message)
}

/**
 * Код отказа по сделке: HTTP_<код> (Pipedrive), PD_UNAVAILABLE (сеть до Pipedrive), PD_TIMEOUT
 * (Pipedrive не ответил вовремя), PD_PROTOCOL (ответ Pipedrive не того вида), DB_<SQLSTATE>
 * (база), ERROR (другое).
 */
function failureCode(error: unknown): string {
  const status = pipedriveStatus(error)
  if (status !== null) return `HTTP_${status}`
  if (error instanceof PipedriveUnavailable) return 'PD_UNAVAILABLE'
  if (error instanceof PipedriveTimeout) return 'PD_TIMEOUT'
  if (error instanceof PipedriveError) return 'PD_PROTOCOL'
  const code = sqlState(error)
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? `DB_${code}` : 'ERROR'
}
```

- Что делает: решает, чем считать ошибку при обработке сделки. Запуск сразу обрывают только остановка расхода, 401, 429 без конца, сеть до Pipedrive (общий с опросом предикат `pipedriveEndsPass`, `poll.ts`) и сбой соединения с базой. Всё остальное — отказ по этой сделке с кодом: `HTTP_<код>`, `PD_TIMEOUT` (Pipedrive не ответил за время клиента), `PD_PROTOCOL` (не JSON, не список, тот же курсор, повтор страниц), `DB_<SQLSTATE>`, `ERROR`. Отказ пишется в итог и в `failures` состояния; запуск идёт к следующей сделке. Следующий запуск повторяет сделку, пока попыток меньше `HISTORY_MAX_ATTEMPTS` (3); удачная запись снимает отказ. Сделка в отказах или в очереди повтора не считается пройденной в `done` хода прохода (экран состояния, тикет 21).
- Почему здесь: круг 1 ревью — сделка с ошибкой базы вставала первой в очередь, и каждую ночь задача падала на ней же. Круг 2 — то же у ошибок Pipedrive без HTTP-кода. Круг 3 — `done` считал сделки в отказах пройденными, и экран показывал 50 из 50 при ни одной записанной истории.
- Без него: одна сделка с битым changelog навсегда останавливает загрузку истории. Мутанты «ошибка Pipedrive без кода обрывает запуск», «таймаут как PD_PROTOCOL», «сеть — не обрыв», «401 — не обрыв» и «done считает отказы» роняют `history.test.ts` и `poll.test.ts`.
- Требование: [Что сделать, п. 4](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: сделка, исчерпавшая 3 попытки, выпадает из повторов: её история не загружается, пока сделка не изменится в Pipedrive (тогда опрос или сверка снова поставят её в очередь). До этого она видна только в `failures` состояния и как недостающая в `done`. Классификация «сбой соединения с базой» проверена только на кодах из теста.

## 6. Обрыв запуска засчитывает попытку сделке только за неожиданную ошибку

Code: `apps/api/src/pipedrive-sync/history.ts:911-932` · key lines: 917, 923, 926
```ts
  } catch (error) {
    // Сделка в работе — в начало повтора. Попытка ей засчитывается только за неожиданную ошибку
    // (не остановка расхода, не 401/429, не сеть до Pipedrive, не соединение с базой — в них она
    // ни при чём): сделка, на которой запуск обрывается раз за разом, после HISTORY_MAX_ATTEMPTS
    // остаётся в отказах, а не первой в очереди каждую ночь.
    const stop = isPipedriveStop(error)
    const blamed = !isFatal(error)
    await updateState(db, (s) => {
      const id = s.inFlight
      if (id === null) return finish(s, null)
      const key = String(id)
      const attempts = (s.failures[key]?.attempts ?? 0) + 1
      const failures = blamed
        ? { ...s.failures, [key]: { code: failureCode(error), attempts } }
        : s.failures
      const again = (!blamed || attempts < HISTORY_MAX_ATTEMPTS) && !s.retry.includes(id)
      return { ...finish(s, null, again ? [id, ...s.retry] : s.retry), failures }
    })
    if (!stop) {
      await recordRun(db, lastRun('error')).catch(() => undefined)
      throw error
    }
```

- Что делает: когда запуск обрывается, сделка в работе (`inFlight`) возвращается в начало очереди повтора. При обрыве из `isFatal` (остановка расхода, 401, 429, сеть до Pipedrive, соединение с базой) попытка ей не засчитывается: она ни при чём и пойдёт первой, когда сбой пройдёт. Неожиданная ошибка между сделками засчитывает попытку; после трёх таких сделка остаётся в отказах и в начало очереди не ставится.
- Почему здесь: круг 2 ревью попросил защиту от сделки, на которой запуск обрывается каждую ночь. Круг 3 сузил её: три ночи сбоя сети не должны выбивать невиновную сделку.
- Без него: сделка, на которой запуск падает неожиданной ошибкой, держалась бы первой в очереди каждую ночь. С попыткой за сбой сети здоровая сделка выпадала бы после трёх сбоев. Мутанты «попытка и за сеть», «попытка никогда» и «остановка считает попытку» роняют `history.test.ts`.
- Требование: [Что сделать, п. 4](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: неожиданная ошибка в тесте — сбой чтения списка проектов, подставленный через плагин Kysely; других мест между сделками тест не проверяет. Сделку, на которой процесс умер целиком (без catch), `begun` ставит в очередь без счёта попыток.

## 7. Серия отказов «Pipedrive не отвечает» проверяется тем же методом Pipedrive

Code: `apps/api/src/pipedrive-sync/history.ts:888-909` · key lines: 888, 892, 896, 897, 898, 902, 906
```ts
      if (!PIPEDRIVE_DOWN_CODE.test(code)) {
        streak.length = 0
        continue
      }
      streak.push({ id: dealId, before, after: passFrom })
      if (streak.length >= HISTORY_FAILURE_STREAK) {
        // Серия — только подозрение. Метод changelog отвечает на заведомо живой сделке —
        // виноваты сами сделки серии: их попытки засчитаны, проход идёт дальше.
        const { lastGoodDeal } = await historyState(db)
        const answer = await pipedriveAnswers(client, lastGoodDeal).catch((error: unknown) => error)
        if (answer === true) {
          streak.length = 0
          continue
        }
        await undoStreak(db, streak, finish)
        const ids = new Set(streak.map((d) => d.id))
        result.failed = result.failed.filter((f) => !ids.has(f.id))
        if (answer !== false) throw answer
        throw new PipedriveNotResponding(
          `Pipedrive не отвечает: ${streak.length} сделок подряд без ответа (${code}) и проверочный запрос тоже — запуск остановлен, попытки этих сделок не засчитаны`,
        )
      }
```

- Что делает: считает отказы подряд с кодом «Pipedrive не отвечает» (`PD_TIMEOUT`, `PD_PROTOCOL`, `HTTP_5xx`). Серию прерывает удачная сделка и отказ другого рода (403, база). На `HISTORY_FAILURE_STREAK` (5) подряд задача проверяет тот же метод: одна страница changelog сделки `lastGoodDeal` (последней, чей changelog ответил, — хранится в состоянии истории, переживает запуски). Пока такой сделки нет (первые сделки первого запуска), проверка — `GET /users`. Проверка идёт через бюджет и общий ограничитель клиента. Ответ с кодом меньше 500, и 404 тоже (сделку удалили), — метод жив: виноваты сами сделки серии, их попытки засчитаны, счётчик серии сброшен, проход идёт дальше. Таймаут, 5xx, ответ не того вида — метод лежит: `undoStreak` отменяет попытки сделок серии, возвращает место прохода `after` до первой сделки серии из прохода, ставит сделки серии из очереди повтора снова в её начало, и запуск обрывается ошибкой `PipedriveNotResponding` (статус `error`). Остановка расхода, 401, 429 или сеть на проверке — тоже отмена серии и обрыв.
- Почему здесь: круг 3 ревью — при подвисшем Pipedrive каждая сделка получала попытку по таймауту. Круг 4 — простая отмена серии навсегда стопорила проход на пяти плохих сделках; проверочный `GET /users` отличил плохие сделки от простоя. Круг 5 — самый вероятный сбой другой: `/users` жив, а тяжёлый метод changelog отвечает 502 или молчит. Поэтому проверка бьёт в тот же метод (решение оркестратора).
- Без него: либо сбой changelog за три ночи молча оставляет все сделки без истории, либо пять плохих сделок навсегда останавливают проход. Мутанты «проверка всегда через /users», «404 — метод лежит», «lastGoodDeal не обновляется», «без запасного /users», «без проверки», «без серии», «удачная сделка и 403 не прерывают серию», «отмена оставляет попытки серии» роняют `history.test.ts`.
- Требование: [Что сделать, п. 4](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: если отказывает именно changelog сделки `lastGoodDeal`, а остальные отвечают, серия плохих сделок примется за простой и будет отменяться, пока `lastGoodDeal` не сменится удачной сделкой. Каждые пять плохих сделок подряд стоят одного лишнего запроса. Сделки, исчерпавшие 3 попытки, назад в очередь вручную не вернуть — команды нет (записано в «Не сделано»).

## 8. История и опрос делят один лимит запросов токена

Code: `apps/api/src/pipedrive-filters/client.ts:121-145` · key lines: 127, 134, 136, 141
```ts
export function createRateGate(
  requestsPerSecond = PIPEDRIVE_REQUESTS_PER_SECOND,
): PipedriveRateGate {
  if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0) {
    throw new PipedriveError('requestsPerSecond — положительное число')
  }
  const interval = 1000 / requestsPerSecond
  let last: number | null = null
  // Очередь ожидающих: каждый следующий ждёт предыдущего, поэтому два клиента не выходят разом.
  let tail: Promise<void> = Promise.resolve()
  return {
    rateLimited: false,
    slot(sleep, now) {
      const mine = tail.then(async () => {
        if (last !== null) {
          const wait = last + interval - now()
          if (wait > 0) await sleep(wait)
        }
        last = now()
      })
      tail = mine.catch(() => undefined)
      return mine
    },
  }
}
```

- Что делает: общий для клиентов одного токена порядок запросов и признак «последний ответ — 429». `pipedriveClients` (`jobs.ts`) отдаёт его всем клиентам задач синхронизации процесса. Опрос, сверка, перечитывание и история вместе делают не больше 10 запросов в секунду. Своих запросов у истории — не больше 5 в секунду. `403` после `429` любого клиента — блокировка для всех.
- Почему здесь: spec.md, «Лимиты API»: всплеск не больше 10 в секунду, у опроса и сверки приоритет. Ревью круга 1 предложило два варианта. Выбран общий ограничитель, а не блокировка синхронизации: опрос и сверка при занятой блокировке пропускают запуск. Решение записано в «Решено без владельца».
- Без него: 5 запросов истории плюс 10 опроса дают 15 в секунду. Опрос принял бы `403` после `429` истории за отказ по одной записи. Мутанты «без общего gate» и «признак 429 свой у клиента» роняют `jobs.test.ts` и `client.test.ts`. Тест ограничителя в `client.test.ts` идёт на поддельных таймерах vitest (круг 2 ревью: на настоящих часах он был нестабилен): промежутки между запросами двух клиентов — ровно 100 мс.
- Требование: [Что сделать, п. 4](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: порядок общий только в одном процессе. Второй процесс с задачами Pipedrive делил бы лимит Pipedrive без него.

## 9. Опрос ставит изменённые сделки на повтор

Code: `apps/api/src/pipedrive-sync/poll.ts:498-509` · key lines: 505, 507, 509
```ts
    // История сделок (тикет 19): сделка не старше курсора, уже пройденная историей, — на повтор;
    // до сохранения курсора: падение между ними не теряет постановку (опрос перечитает сделки).
    const since = cursors.get('deal') ?? new Date(0)
    await queueDealHistory(
      opts.db,
      deals.flatMap((raw) => {
        const at = updateTime(raw)
        return at !== null && at >= since ? (recordId(raw) ?? []) : []
      }),
      opts.log,
    )
    await done('deal', deals, result)
```

- Что делает: сделки, изменённые не раньше курсора опроса, попадают в очередь повтора ночной задачи до сохранения курсора. Сделка, изменённая в ту же секунду, что курсор, тоже ставится. `queueDealHistory` (`history-state.ts`) берёт только уже пройденные сделки (до остальных проход дойдёт сам) и держит очередь не длиннее 1000; число не поставленных из-за полной очереди пишет в журнал задачи. Сверка так же ставит переписанные ею сделки (`reconcile.ts`).
- Почему здесь: тикет, п. 4 — «сделки, изменённые после их прохода, — в очередь на повтор». Бриф волны — «опрос и сверку расширить точкой, без копии прохода». Запись в журнал добавил круг 2 ревью: раньше лишние сделки отбрасывались молча.
- Без него: история сделки, изменённой после прохода, отставала бы от Pipedrive навсегда. Мутанты «опрос не ставит», «сверка не ставит», «> вместо >=», «ставятся и непройденные», «без предела очереди» и «без записи в журнал» роняют `history.test.ts`.
- Требование: [Что сделать, п. 4](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: порядок «постановка до сохранения курсора» тестом не проверен — падение между ними тест не воспроизводит. Сделка ровно на курсоре ставится каждым опросом; повтор её changelog стоит 20 токенов за ночь.

## 10. Откат не считает перенесённые строки правками после

Code: `apps/api/src/history/undo/engine.ts:456-464` · key lines: 460, 463
```ts
    join (
      select entity_id, field, max(${at('')}) as last_at
      from change_log
      where entity_type = ${type} and entity_id in (${inIds})
        and ${anyOf('operation_id', operationIds)} and source is null
      group by entity_id, field
    ) t on t.entity_id = c.entity_id and t.field = c.field
    where c.entity_type = ${type} and ${at('c.')} >= t.last_at and c.source is null
      and (c.operation_id is null or not ${anyOf('c.operation_id', operationIds)})
```

- Что делает: поиск «изменено после» смотрит только строки CRM. Строка Pipedrive, записанная ночью позже операции, не блокирует откат поля.
- Почему здесь: тикет, п. 5 — перенесённое прошлое не изменение в CRM (ADR 0008, «Consequences»).
- Без него: после ночной загрузки истории откат ключа API за период пропускал бы поле с причиной «змінено після» (мутант роняет `key-undo.test.ts`).
- Требование: [Что сделать, п. 5](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: то же условие стоит в запросах первых значений и правок после создания; мутантом проверен только этот запрос.

## 11. Отчёт отката называет перенесённую историю

Code: `apps/api/src/history/undo/engine.ts:591-603` · key lines: 591, 593, 598
```ts
  const imported = await pipedriveHistoryIn(trx, type, changedIds, operationIds)
  for (const plan of plans) {
    if (imported.has(plan.ref.entityId) && plan.items.every((i) => i.field !== null)) {
      plan.items.push(
        item(plan.ref, null, {
          outcome: 'skipped',
          reason: 'NOT_UNDOABLE',
          detail: PIPEDRIVE_HISTORY_DETAIL,
        }),
      )
    }
  }
  return plans
```

- Что делает: запись, у которой есть строки Pipedrive за время откатываемых операций, получает одну строку отчёта «не откатывается» с кодом `PIPEDRIVE_HISTORY`. Ограничение `history_undo_item_detail` расширено в миграции 0061.
- Почему здесь: тикет, п. 5 — «движок отката пропускает такие строки и называет их в отчёте».
- Без него: отчёт молчал бы о строках, которые откат сознательно не тронул (мутант роняет `key-undo.test.ts`).
- Требование: [Что сделать, п. 5](../issues/19-deal-history.md#что-сделать)
- Риски и пробелы test-ов: экран отчёта (веб) показывает `detail` только у отказа, поэтому строка видна как «Не скасовується» без пояснения. Это вне маршрута тикета.

## 12. Что сознательно не меняли

- Лента карточки (`apps/api/src/timeline/timeline.ts`) не правилась: она читает `change_log` без условия на `source` и сортирует по времени, поэтому перенесённая история уже видна тем же видом.
- Роль приложения не получила `DELETE` на `change_log` и записи в `deal_stage_entry` — тест базы это проверяет.
- Задача истории не берёт общую блокировку синхронизации: приоритет опроса держит общий порядок запросов (шаг 8). Сделка пишется своей транзакцией.
- Отложено в новый тикет (ревью круга 1): общее преобразование полей сделки для `deals.ts` и `history.ts`, денежные поля и `*_until` в changelog v1, доля от `x-daily-requests-left`, история проектов, загруженных после конца прохода.
- Отложено в новый тикет (ревью круга 2): двойной интервал в клиенте (свой и общий), `LOAD_MAX_PAGES` у опроса и перечитывания, чужой `403` после общего `429`, `'infinity'`/`'now'` и поле `source` в функции базы.

## 13. Как проверено

- Тесты круга 5: тот же набор `pnpm vitest run` — exit 0, 61 файл, 1053 теста. Новые: `/users` жив, а changelog всех сделок отвечает 502 или молчит — обрыв без попыток, следующей ночью всё записано; плохие сделки при живом методе проверяются changelog живой сделки (и при её 404); первый запуск без живой сделки проверяет `/users`.
- Мутанты круга 5: 5 мутантов (проверка всегда через `/users`, 404 — метод лежит, `lastGoodDeal` не обновляется, без запасного `/users`, без проверки) — каждый роняет свой тест.
- Тесты круга 4: тот же набор `pnpm vitest run` — exit 0, 61 файл, 1051 тест. Новые тесты: пять сделок подряд в начале прохода и пять разрозненных, вставших подряд в очередь повтора, при живом Pipedrive — через три ночи они в отказах, остальные записаны; полный простой Pipedrive (и проверочного запроса) не теряет историю.
- Мутанты круга 4: 9 мутантов в копии дерева (без проверки, проверка всегда «жив», проверка всегда «мёртв», `done` считает очередь повтора, и заново: без серии, удача и 403 не прерывают серию, отмена оставляет попытки, `done` считает отказы) — каждый роняет свой тест.
- Тесты круга 3: тот же набор `pnpm vitest run` — exit 0, 61 файл, 1049 тестов.
- Мутанты круга 3: 14 мутантов в копии дерева (таймаут как `PD_PROTOCOL`, без серии, 5xx не в серии, отмена без отказов до запуска, отмена оставляет попытки серии, отмена без места прохода, отмена без очереди, удачная сделка не прерывает серию, 403 не прерывает серию, попытка и за сеть, попытка никогда, `done` считает отказы, таймаут — простая ошибка в клиенте, отказы серии в итоге) — каждый роняет свой тест.
- Тесты круга 2: `pnpm vitest run` по `pipedrive-sync/**`, `jobs`, `history/**`, `pipedrive-filters/**`, `project-isolation.test.ts`, `timeline`, `deals`, `filters/stage-history.test.ts`, `http/http.test.ts` — exit 0, 61 файл, 1043 теста. Тест общего ограничителя — 10 из 10 по `-t 'общий gate'` и 10 из 10 целым файлом `client.test.ts`.
- Мутанты круга 2: 10 мутантов в копии дерева (ошибка без кода обрывает запуск, без попытки в общем catch, в начало очереди всегда, остановка считает попытку, сеть — не обрыв, без общего gate в клиенте, сеть — простая ошибка, молчаливый отброс очереди, `oneRecord` без обрыва на ошибке без кода, 401 — не обрыв) — каждый роняет свой тест.
- `pnpm vitest run` по `history.test.ts`, `jobs`, `history/**`, `pipedrive-filters/**`, `project-isolation.test.ts`, `poll.test.ts`, `reconcile.test.ts`, `fields.test.ts`, `entities.test.ts` — exit 0, 23 файла, 398 тестов.
- `pnpm vitest run` по `pipedrive-sync/**`, `timeline`, `deals`, `cli`, `filters/stage-history.test.ts`, `config.test.ts` — exit 0, 46 файлов, 746 тестов.
- Круг 1: 16 мутантов в копии дерева (проверка зеркала в функции, список проектов перед сделкой, отказ по сделке, предел попыток, U+0000, цепочка этапов, `MAX_AMOUNT`, копии до запроса, регистр email, ровно 100 страниц, `done`/`total`, «только пройденные», предел очереди, `>=` в опросе, общий gate в `jobs.ts`, общий признак 429) — каждый роняет свой тест. Первый круг: 8 мутантов, все красные.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему ночная задача, начатая до перехода проекта на CRM, не сотрёт входы в этапы, которые люди записали после перехода?
   - Ответ: функции базы отказывают, если проект транзакции уже не в зеркале. Задача перед каждой сделкой заново читает список проектов зеркала.
   - Строки: `packages/db/migrations/0061_pipedrive_deal_history.ts:45-84`
2. Почему сделка, на чей changelog Pipedrive отвечает не JSON или тем же курсором, больше не останавливает загрузку истории каждую ночь?
   - Ответ: ошибка Pipedrive без HTTP-кода не входит в `isFatal` и становится отказом `PD_PROTOCOL` по этой сделке. Запуск идёт дальше, а сделка повторяется не больше трёх запусков; потом выпадает до следующего изменения в Pipedrive.
   - Строки: `apps/api/src/pipedrive-sync/history.ts:610-635`
4. Почему три ночи простоя Pipedrive не оставляют все сделки без истории?
   - Ответ: после пяти отказов «Pipedrive не отвечает» подряд задача проверяет тот же метод — changelog последней сделки, чей changelog уже отвечал. Не ответил и он — запуск обрывается со статусом `error`, попытки этих сделок отменяются, место прохода возвращается, и следующая ночь начинает с них же. Ответил — виноваты сами сделки, и проход идёт дальше.
   - Строки: `apps/api/src/pipedrive-sync/history.ts:888-909`
3. Почему приоритет опроса обеспечен общим ограничителем запросов, а не блокировкой синхронизации?
   - Ответ: при занятой блокировке опрос и сверка пропускают запуск. Общий порядок запросов оставляет им не меньше половины лимита токена и общий признак 429.
   - Строки: `apps/api/src/pipedrive-filters/client.ts:121-145`

## 14. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг 6 на голове 281472dc (корректность Sonnet и проверяющий; корректность Opus — VERIFIED в круге 3; упрощение ×2 и безопасность — VERIFIED в круге 2).
>
> - Проверка после серии из 5 отказов бьёт в тот же метод: changelog сделки lastGoodDeal (history.ts:660-674, :888-909). Код < 500, включая 404, — метод жив, попытки засчитываются, проход идёт дальше. Таймаут, 5xx, протокол — undoStreak и обрыв PipedriveNotResponding без потери попыток.
> - Пробы ревьюеров:
>   - P6/E (/users жив, changelog лежит): обрыв, после восстановления записано 50 из 50;
>   - A/P7 (лежит всё): то же;
>   - C/P5 (отдельные плохие сделки): проход идёт дальше, плохие уходят в отказы за 3 ночи;
>   - P8 (бюджет во время проверки): статус budget, состояние восстановлено.
> - done честный: не считает отказы и очередь повтора.
> - Evidence на 3b598b57 — предок головы (merge-base --is-ancestor = 0). story-check --head 281472dc — exit 0, 10 фрагментов.
>
> Ran:
> - pnpm lint — 0; pnpm typecheck — 0;
> - pnpm vitest run по history, poll, status-routes, pipedrive-filters, jobs — 0 (182 теста); history, poll, client — 0 (72 теста);
> - пробы — 0.
>
> Мутанты исполнителя круга 5 (T1–T4, S1) — красные.
> CI 49219992608 — зелёный.
>
> Consider [low], в долг: lastGoodDeal = null → проверка через /users; сломан changelog самой lastGoodDeal при серии из очереди повтора.
