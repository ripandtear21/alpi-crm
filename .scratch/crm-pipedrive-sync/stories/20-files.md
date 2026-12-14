# Code story — crm-pipedrive-sync 20: Файлы Pipedrive: перенос фоном в пределах бюджета

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 20 · PR: - · Language: ru

## 1. Что было не так

Зеркало Pipedrive переносило сделки, контакты, заметки и историю, но не файлы: вложения клиентов оставались только в Pipedrive, а картинки, вставленные в заметки, — исходным HTML в `pipedrive_unmapped` (тикет 14). Решение владельца 2026-12-04 (ADR 0008, вопрос В3 спецификации): файлы переносятся сами, фоном до перехода, в пределах доли суточного лимита Pipedrive (В5 — 50 %).
- Требование: [Что сделать](../issues/20-files.md#что-сделать)

## 2. Скачивание: путь только из id CRM, предел размера, тип по содержимому

Code: `apps/api/src/pipedrive-sync/files.ts:415-454` · key lines: 422, 427, 434, 453
```ts
async function download(
  ctx: FilesContext,
  client: FilesClient,
  projectId: string,
  pd: PdFile,
): Promise<Stored | 'too_large' | 'empty'> {
  const answer = await client.download(`/v1/files/${pd.pipedriveId}/download`)
  if (answer.length !== null && answer.length > MAX_FILE_BYTES) {
    await answer.cancel()
    return 'too_large'
  }
  const id = randomUUID()
  const key = objectKey(projectId, id)
  let size = 0
  const head: Uint8Array[] = []
  let headBytes = 0
  async function* limited(): AsyncGenerator<Uint8Array> {
    for await (const chunk of answer.body) {
      size += chunk.byteLength
      if (size > MAX_FILE_BYTES) throw new TooLarge()
      if (headBytes < SNIFF_BYTES) {
        head.push(chunk)
        headBytes += chunk.byteLength
      }
      yield chunk
    }
  }
  try {
    await ctx.storage.put(key, limited())
  } catch (error) {
    if (error instanceof TooLarge) return 'too_large'
    throw error
  }
  if (size === 0) {
    await ctx.storage.delete(key)
    return 'empty'
  }
  const contentType =
    detectContentType(concat(head).subarray(0, SNIFF_BYTES), pd.name) ?? OCTET_STREAM
  return { id, key, contentType, size }
```

- Что делает: ключ объекта хранилища — `objectKey(<id проекта>, <новый uuid>)`; имя файла из Pipedrive сюда не попадает. Файл больше `MAX_FILE_BYTES` (предел загрузки CRM) отсекается по `Content-Length` до чтения и по прочитанным байтам во время записи; недописанный объект хранилище удаляет само (`storage.ts`, запись во временный файл и переименование). Тип — по первым байтам (`detectContentType` загрузки CRM), заголовку Pipedrive не верим; тип не распознан — `application/octet-stream`.
- Почему здесь: тикет, п. 2 и п. 5: «размер больше предела загрузки CRM — `FILE_TOO_LARGE`», «имя файла из Pipedrive не попадает в путь на диске (путь — по id CRM)». Почему тип не берётся из ответа Pipedrive, в тикете не записано: это решение реализации (бриф волны: «тип — по содержимому, правила `files.ts`»).
- Без него: имя `../../etc/passwd` из Pipedrive стало бы путём на диске; `Content-Length`, которого нет или который врёт, пропустил бы файл любого размера. Мутанты «ключ из имени», «без проверки `Content-Length`», «без предела прочитанных байт», «тип не по содержимому» роняют `files.test.ts`.
- Требование: [Что сделать, п. 2 и 5](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: что делать с файлами нераспознанного типа — хранить как `application/octet-stream` или отказываться — решено без владельца (выдача всегда вложением, с `nosniff` и `sandbox`).

## 3. Запись файла — в транзакции синхронизации проекта, к живой записи

Code: `apps/api/src/pipedrive-sync/files.ts:462-501` · key lines: 469, 470, 475, 479, 497
```ts
async function writeFile(
  ctx: FilesContext,
  target: FileTarget,
  pd: PdFile,
  stored: Stored,
  authorId: string,
): Promise<'downloaded' | 'exists' | 'no_target' | 'no_mirror'> {
  return withSyncProject(ctx.db, target.projectId, async (trx) => {
    if (!(await inMirror(trx, target.projectId))) return 'no_mirror'
    const alive = await trx
      .selectFrom(COLUMN_TABLE[target.column])
      .select('id')
      .where('id', '=', target.recordId)
      .where('deleted_at', 'is', null)
      .forShare()
      .executeTakeFirst()
    if (!alive) return 'no_target'
    if ((await findLinked(trx, 'file', pd.pipedriveId)) !== null) return 'exists'
    await trx
      .insertInto('file')
      .values({
        id: stored.id,
        project_id: target.projectId,
        deal_id: target.column === 'deal_id' ? target.recordId : null,
        contact_id: target.column === 'contact_id' ? target.recordId : null,
        organization_id: target.column === 'organization_id' ? target.recordId : null,
        name: pd.name,
        content_type: stored.contentType,
        size: stored.size,
        storage_key: stored.key,
        author_id: authorId,
      })
      .execute()
    await link(trx, 'file', stored.id, pd.pipedriveId)
    if (pd.createdAt !== null) {
      await applySourceTimes(trx, 'file', stored.id, { created_at: pd.createdAt })
    }
    return 'downloaded'
  })
}
```

- Что делает: строка `file` и ссылка `external_link` пишутся одной транзакцией `withSyncProject`: проект — в настройке транзакции (RLS), флаг синхронизации не даёт `deal_touch` сдвинуть «Час оновлення» сделки и не пишет событий. В транзакции заново проверяются флаг зеркала проекта, живая запись (`deleted_at is null`, `FOR SHARE`) и что файл ещё не перенесён. `created_at` — из Pipedrive.
- Почему здесь: тикет, п. 4: «запись — `withSyncProject`: `deal_touch` не сдвигает `updated_at`; событий нет». Повторная проверка зеркала в транзакции — урок ревью тикета 19 (проект может выйти из зеркала, пока идёт ночной запуск).
- Без него: файл, скачанный, пока сделку убирали в корзину или проект уходил из зеркала, лёг бы в CRM. Мутанты «без проверки зеркала», «без проверки живой записи», «без флага синхронизации» роняют `files.test.ts`; при любом исходе, кроме `downloaded`, объект хранилища удаляется (`transferFile`).
- Требование: [Что сделать, п. 4](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: автор — участник проекта по пользователю Pipedrive (`authorMember` истории); пользователь не сопоставлен — отказ `UNKNOWN_USER` до скачивания.

## 4. Ссылки и файлы больше предела не скачиваются

Code: `apps/api/src/pipedrive-sync/files.ts:522-556` · key lines: 528, 531, 532, 545, 554
```ts
export async function transferFile(
  ctx: FilesContext,
  client: FilesClient,
  pd: PdFile,
  target: FileTarget,
): Promise<FileOutcome> {
  if (await alreadyDone(ctx, target, pd.pipedriveId)) return 'exists'
  const linkAs = async (reason: LinkReason): Promise<FileOutcome> =>
    (await writeLink(ctx, target, pd, reason)) ? 'link' : 'no_mirror'
  if (pd.remote !== null) return linkAs('remote')
  if (pd.size !== null && pd.size > MAX_FILE_BYTES) return linkAs('too_large')
  const authorId =
    pd.authorPipedriveId === null
      ? null
      : await authorMember(ctx, target.projectId, pd.authorPipedriveId)
  if (authorId === null) throw new FileRefused('UNKNOWN_USER')
  let stored: Awaited<ReturnType<typeof download>>
  try {
    stored = await download(ctx, client, target.projectId, pd)
  } catch (error) {
    if (isNotFound(error)) return 'not_found'
    throw error
  }
  if (stored === 'too_large') return linkAs('too_large')
  if (stored === 'empty') return linkAs('empty')
  let outcome: Awaited<ReturnType<typeof writeFile>>
  try {
    outcome = await writeFile(ctx, target, pd, stored, authorId)
  } catch (error) {
    await ctx.storage.delete(stored.key)
    throw error
  }
  if (outcome !== 'downloaded') await ctx.storage.delete(stored.key)
  return outcome
}
```

- Что делает: файл уже перенесён — ничего, токены не тратятся. Файл Google Drive (и любой не из хранилища Pipedrive), файл больше предела по списку или по ответу и пустой файл — запись-ссылка в `pipedrive_unmapped` записи CRM (раздел `files`), без строки `file`; больше предела — ещё и проблема `FILE_TOO_LARGE`.
- Почему здесь: тикет, п. 1 и 2: «файлы Google Drive и другие ссылки — записью-ссылкой без скачивания», «`FILE_TOO_LARGE` (не блокирующая), файл остаётся ссылкой». Где хранить ссылку, в тикете не записано: строка `file` требует ключ хранилища и размер больше нуля, поэтому — `pipedrive_unmapped` (решено без владельца).
- Без него: повтор скачивал бы уже перенесённые файлы и плодил дубли; ссылка Google Drive уходила бы запросом скачивания. Мутанты «без `alreadyDone`», «без проверки размера из списка», «ссылка скачивается» роняют `files.test.ts`.
- Требование: [Что сделать, п. 1 и 2](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: проблема `FILE_TOO_LARGE` сама не снимается; переименованный в Pipedrive файл не переименовывается (долг в «Результате» тикета).

## 5. Токен уходит только на адрес API

Code: `apps/api/src/pipedrive-filters/client.ts:317-323` · key lines: 318, 323
```ts
    const headers: Record<string, string> = { accept: file ? '*/*' : 'application/json' }
    if (url.origin === base.origin) headers['x-api-token'] = token
    try {
      return await doFetch(url, {
        method: 'GET',
        headers,
        redirect: file ? 'manual' : 'error',
```

- Что делает: заголовок `x-api-token` ставится, только если адрес запроса — тот же источник, что адрес API. Скачивание файла идёт с `redirect: 'manual'`: перенаправления клиент проходит сам (следующий шаг); остальные запросы, как и раньше, перенаправлений не принимают.
- Почему здесь: бриф волны: «скачивание — только адреса Pipedrive API, токен в заголовке; редирект не уносит токен на чужой хост». `fetch` при `redirect: 'follow'` переносит заголовки на новый адрес сам — поэтому перенаправления не отданы ему.
- Без него: перенаправление скачивания на другой хост унесло бы токен Pipedrive. Мутант «токен на любой хост» роняет `client.test.ts`.
- Требование: [Что сделать, п. 2](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: не записано.

## 6. Перенаправления скачивания: только https на хост Pipedrive, не больше трёх

Code: `apps/api/src/pipedrive-filters/client.ts:342-370` · key lines: 355, 357, 358, 360, 367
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
        !PIPEDRIVE_HOST.test(next.hostname)
      ) {
        throw new PipedriveRedirect(
          `Pipedrive перенаправил скачивание не на адрес Pipedrive (${res.status}): ${what}`,
        )
      }
      url = next
      res = await send(url, what, true)
    }
    return res
  }
```

- Что делает: ответ 301/302/303/307/308 на скачивание проходится вручную: адрес из `location` должен быть https, без логина и пароля, на `pipedrive.com` или его поддомене; переходов — не больше `DOWNLOAD_MAX_REDIRECTS` (3). Иначе — `PipedriveRedirect` (отказ `PD_REDIRECT` по этому файлу), запрос туда не уходит.
- Почему здесь: бриф волны (безопасность): «редирект не уносит токен на чужой хост». Почему разрешены только хосты Pipedrive, а не любой https, в тикете не записано: это решение реализации.
- Без него: ответ Pipedrive мог бы отправить сервер CRM по любому адресу, в том числе по http или во внутреннюю сеть. Мутанты «чужой хост», «http», «без предела переходов» роняют `client.test.ts`.
- Требование: [Что сделать, п. 2](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: куда на деле перенаправляет `/v1/files/{id}/download` настоящего Pipedrive, не проверено: настоящего токена нет. Перенаправляет на S3 или другой хост — все скачивания получат `PD_REDIRECT`; вопрос владельцу.

## 7. Файлы берут остаток доли суток после истории

Code: `apps/api/src/pipedrive-sync/files.ts:810-818` · key lines: 815, 818
```ts
  // shortcut: история не вычитает расход файлов тех же суток — она идёт первой в той же задаче
  // (jobs.ts); если задачи разнесут по разным очередям, считать общий расход в одном месте.
  const history = await historyState(db)
  const historySpent = history.day === day ? history.spent : 0
  const allowance =
    Math.floor(((opts.dailyTokens ?? DAILY_TOKENS) * opts.share) / 100) - historySpent - start.spent
  if (allowance <= 0) {
    log(`Файлы Pipedrive: доля суток (${opts.share} %) уже израсходована; продолжение завтра`)
    return { ...result, status: 'budget' }
```

- Что делает: разрешённый расход запуска — доля суток (`PIPEDRIVE_SYNC_BACKGROUND_SHARE`) от дневного лимита токенов минус потраченное сегодня историей и файлами. Ничего не осталось — запуск сразу заканчивается со статусом `budget`; клиент получает предел расхода и останавливается на нём посреди прохода, место прохода остаётся в `backfill_state`.
- Почему здесь: тикет, п. 3: «стоп по доле бюджета (`PIPEDRIVE_SYNC_BACKGROUND_SHARE`, В5)»; файлы идут после истории (тикет 19) в той же задаче.
- Без него: история и файлы вместе тратили бы двойную долю и съедали лимит опроса. Мутант «расход истории не вычитается» роняет `files.test.ts`.
- Требование: [Что сделать, п. 3](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: история не вычитает расход файлов тех же суток (`shortcut:` в коде): она идёт первой; если задачи разнесут по разным очередям, общий расход надо считать в одном месте.

## 8. Отказ по одному файлу не останавливает перенос; лежащий Pipedrive — останавливает

Code: `apps/api/src/pipedrive-sync/files.ts:878-925` · key lines: 879, 890, 893, 902, 916
```ts
    } catch (error) {
      if (isFatal(error)) throw error
      failure = fileFailureCode(error)
    }
    const code = failure
    const key = String(id)
    let before: HistoryFailure | undefined
    result.failed.push({ id, code })
    await updateFilesState(db, (s) => {
      before = s.failures[key]
      return {
        ...finish(s, null),
        failures: { ...s.failures, [key]: { code, attempts: (before?.attempts ?? 0) + 1 } },
      }
    })
    if (!PIPEDRIVE_DOWN_CODE.test(code)) {
      streak.length = 0
      return
    }
    streak.push({ id, before, from })
    if (streak.length < HISTORY_FAILURE_STREAK) return
    // Серия — только подозрение: скачивание последнего удачного файла отвечает — виноваты сами
    // файлы серии, их попытки засчитаны.
    const { lastGoodFile } = await filesState(db)
    const answer = await pipedriveAnswers(async () => {
      if (lastGoodFile === null) await client.get('/users')
      else await (await client.download(`/v1/files/${lastGoodFile}/download`)).cancel()
    }).catch((error: unknown) => error)
    if (answer === true) {
      streak.length = 0
      return
    }
    const ids = new Set(streak.map((f) => f.id))
    const passFrom = streak.flatMap((f) => (f.from === undefined ? [] : [f.from]))
    await updateFilesState(db, (s) => {
      const failures = Object.fromEntries(
        Object.entries(s.failures).filter(([k]) => !ids.has(Number(k))),
      )
      for (const f of streak) if (f.before !== undefined) failures[String(f.id)] = f.before
      return {
        ...finish(s, null),
        failures,
        start: passFrom.length === 0 ? s.start : Math.min(...passFrom),
      }
    })
    result.failed = result.failed.filter((f) => !ids.has(f.id))
    if (answer !== false) throw answer
    throw new PipedriveNotResponding(
```

- Что делает: ошибка по файлу, кроме остановки расхода, 401, 429, сети и базы (`isFatal` истории), — отказ с кодом и счётчиком попыток в `failures`; запуск идёт дальше, следующий повторяет файл, пока попыток меньше `HISTORY_MAX_ATTEMPTS`. Пять отказов «Pipedrive не отвечает» подряд (таймаут, протокол, 5xx) — проверка скачиванием последнего удачного файла (или `/users`); не ответил и он — попытки серии отменяются, место прохода возвращается, запуск обрывается.
- Почему здесь: урок ревью тикета 19: одна плохая запись не должна останавливать ночную загрузку каждую ночь, а простой Pipedrive — тратить попытки всех файлов.
- Без него: один битый файл обрывал бы перенос навсегда, или три ночи простоя Pipedrive выбрасывали бы файлы в отказы. Мутанты «отказ обрывает запуск» и «попытки серии не отменяются» роняют `files.test.ts`.
- Требование: [Что сделать, п. 3](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: проект, вышедший из зеркала, даёт его файлам отказы `PENDING_LINK`; `no_mirror` не повторяется (долг).

## 9. Картинки заметок — первыми, затем заметка пересобирается

Code: `apps/api/src/pipedrive-sync/files.ts:983-993` · key lines: 985, 989, 991
```ts
    // 1. Картинки заметок — раньше остальных: без них заметка неполная.
    for (const projectId of [...projects].sort()) {
      for await (const note of pendingNotes(db, projectId)) {
        const { failures } = await filesState(db)
        for (const fileId of note.fileIds) {
          if ((failures[String(fileId)]?.attempts ?? 0) >= HISTORY_MAX_ATTEMPTS) continue
          await attempt(fileId, undefined, () => byId(fileId, note.target))
        }
        await rebuildNote(Number(note.pdNoteId))
      }
    }
```

- Что делает: до повтора и прохода списка запуск читает заметки, чей исходный HTML ждёт картинки в `pipedrive_unmapped` (тикет 14), скачивает их файлы к записи заметки в её проекте и пересобирает заметку `convertNote` только по проектам зеркала: в тексте `img` с путём файла CRM, строка `pipedrive_unmapped` снимается, когда все картинки на месте. Внешние адреса картинок не запрашиваются: скачивание идёт только через `/v1/files/{id}/download`.
- Почему здесь: тикет, п. 6: «картинки заметок скачиваются раньше остальных файлов (их мало, а без них заметка неполная)».
- Без него: заметки с картинками ждали бы конца прохода всех файлов, а при малой доле суток — недели. Мутанты «первая фаза не выполняется» и «`convertNote` без ограничения проектами зеркала» роняют `files.test.ts`.
- Требование: [Что сделать, п. 6](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: картинка-ссылка или больше предела не показывается, исходный HTML остаётся в `pipedrive_unmapped` — как требует тикет; отдельного теста на картинку больше предела нет.

## 10. Ночная задача: файлы после истории, сбой истории их не отменяет

Code: `apps/api/src/jobs/jobs.ts:630-649` · key lines: 633, 642, 646
```ts
    // Файлы (тикет crm-pipedrive-sync/20) — после истории, в той же задаче: доля суток общая, и
    // файлы берут остаток. Сбой истории файлы не отменяет; ошибка задачи — первая из двух.
    let failure: unknown = null
    await runSyncJob('pipedrive-history', () => runHistory(background), pd.token, log).catch(
      (error: unknown) => {
        failure = error
      },
    )
    if (pd.storage) {
      const storage = pd.storage
      await runSyncJob(
        'pipedrive-files',
        () => runFiles({ ...background, storage }),
        pd.token,
        log,
      ).catch((error: unknown) => {
        failure ??= error
      })
    }
    if (failure !== null) throw failure
```

- Что делает: задача pg-boss истории сначала переносит историю, потом файлы; ошибка истории запоминается и не отменяет файлы; задаче возвращается первая ошибка. Без хранилища в настройках файлы не запускаются.
- Почему здесь: тикет, п. 3: «фоновая задача pg-boss (`jobs.ts`) ночью после истории (тикет 19)».
- Без него: файлы не переносились бы вовсе или съедали бы долю раньше истории. Мутант «файлы не запускаются» роняет `jobs.test.ts`.
- Требование: [Что сделать, п. 3](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: не записано.

## 11. Что сознательно не меняли

- `apps/api/src/files/files.ts` и `apps/api/src/storage/storage.ts` не правились: перенос берёт их предел `MAX_FILE_BYTES`, правила имени (`readFileName`), определение типа и ключ объекта.
- Общие помощники истории и заметок не переписывались, только открыты для файлов: `isFatal`, `failureCode`, `pipedriveAnswers` (теперь принимает проверочный запрос), `authorMember`, общее состояние `backfill_state`, `convertNote` с необязательным списком проектов. `getAll` клиента переписан поверх общего чтения страницы с тем же поведением.
- Долг, записанный в «Результате» тикета: удаление и переименование файла в Pipedrive не переносятся; файлы сделки, перенесённой в другой проект, остаются у прежней копии.

## 12. Как проверено

- `pnpm vitest run` по `files.test.ts`, `client.test.ts`, `jobs.test.ts`, `history.test.ts`, `notes.test.ts`, `status-routes.test.ts`, `poll.test.ts`, `project-isolation.test.ts` — exit 0, 8 файлов, 233 теста.
- Мутанты в копии дерева: 23 мутанта (ключ из имени, без «уже перенесён», без `Content-Length`, без предела байт, без размера из списка, без зеркала в транзакции, список зеркала не обновляется, попытки серии не отменяются, расход истории не вычитается, тип не по содержимому, без флага синхронизации, без первой фазы, `convertNote` без проектов, ссылка скачивается, без живой записи, отказ обрывает запуск, продолжение без отката на страницу, токен на любой хост, чужой хост, http, без предела переходов, без таймаута куска тела, файлы не запускаются) — каждый роняет свой тест. Мутант «без живой записи» сначала выжил; добавлен тест «сделку убрали в корзину во время скачивания».
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему имя файла `../../etc/passwd` из Pipedrive не может записать файл вне хранилища?
   - Ответ: путь на диске строится только из id проекта и нового uuid файла CRM (`objectKey`); имя из Pipedrive идёт лишь в столбец `file.name`.
   - Строки: `apps/api/src/pipedrive-sync/files.ts:415-454`
2. Почему перенаправление скачивания на чужой хост не уносит токен Pipedrive?
   - Ответ: клиент не отдаёт перенаправления `fetch`, а проходит их сам: адрес не https или не на `pipedrive.com` — отказ без запроса, а заголовок токена ставится только на адрес самого API.
   - Строки: `apps/api/src/pipedrive-filters/client.ts:342-370`
3. Почему файл, скачанный, пока сделку убирали в корзину, не появляется в CRM?
   - Ответ: транзакция записи заново проверяет живую запись (`deleted_at is null`, `FOR SHARE`) и зеркало проекта; не прошла — строки нет, а объект хранилища удаляется.
   - Строки: `apps/api/src/pipedrive-sync/files.ts:462-501`
