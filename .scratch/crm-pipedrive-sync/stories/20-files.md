# Code story — crm-pipedrive-sync 20: Файлы Pipedrive: перенос фоном в пределах бюджета

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 20 · PR: - · Language: ru

## 1. Что было не так

Зеркало Pipedrive переносило сделки, контакты, заметки и историю, но не файлы: вложения клиентов оставались только в Pipedrive, а картинки, вставленные в заметки, — исходным HTML в `pipedrive_unmapped` (тикет 14). Решение владельца 2026-12-04 (ADR 0008, вопрос В3 спецификации): файлы переносятся сами, фоном до перехода, в пределах доли суточного лимита Pipedrive (В5 — 50 %).
- Требование: [Что сделать](../issues/20-files.md#что-сделать)

## 2. Скачивание: путь только из id CRM, предел размера, тип по содержимому

Code: `apps/api/src/pipedrive-sync/files.ts:461-502` · key lines: 468, 473, 480, 492, 501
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
    // Хранилище отказало до чтения тела (или посреди него) — ответ скачивания закрывается.
    await answer.cancel()
    throw error
  }
  if (size === 0) {
    await ctx.storage.delete(key)
    return 'empty'
  }
  const contentType =
    detectContentType(Buffer.concat(head).subarray(0, SNIFF_BYTES), pd.name) ?? OCTET_STREAM
  return { id, key, contentType, size }
```

- Что делает: ключ объекта хранилища — `objectKey(<id проекта>, <новый uuid>)`; имя файла из Pipedrive сюда не попадает. Файл больше `MAX_FILE_BYTES` (предел загрузки CRM) отсекается по `Content-Length` до чтения и по прочитанным байтам во время записи; недописанный объект хранилище удаляет само (`storage.ts`, запись во временный файл и переименование). Хранилище отказало — ответ скачивания закрывается. Тип — по первым байтам (`detectContentType` загрузки CRM), заголовку Pipedrive не верим; тип не распознан — `application/octet-stream`.
- Почему здесь: тикет, п. 2 и п. 5: «размер больше предела загрузки CRM — `FILE_TOO_LARGE`», «имя файла из Pipedrive не попадает в путь на диске (путь — по id CRM)». Закрытие ответа при отказе хранилища — круг 1 ревью (линза безопасности). Почему тип не берётся из ответа Pipedrive, в тикете не записано: это решение реализации (бриф волны: «тип — по содержимому, правила `files.ts`»).
- Без него: имя `../../etc/passwd` из Pipedrive стало бы путём на диске; `Content-Length`, которого нет или который врёт, пропустил бы файл любого размера; при отказе диска соединение с Pipedrive оставалось бы открытым. Мутанты «ключ из имени», «без проверки `Content-Length`», «без предела прочитанных байт», «тип не по содержимому», «ответ не закрыт при отказе хранилища» роняют `files.test.ts`.
- Требование: [Что сделать, п. 2 и 5](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: что делать с файлами нераспознанного типа — хранить как `application/octet-stream` или отказываться — решено без владельца (выдача всегда вложением, с `nosniff` и `sandbox`).

## 3. Запись файла — в транзакции синхронизации проекта, к живой записи

Code: `apps/api/src/pipedrive-sync/files.ts:510-549` · key lines: 517, 518, 523, 527, 545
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
- Риски и пробелы test-ов: объект-сирота в хранилище, если процесс упадёт между записью объекта и фиксацией транзакции, — в новый тикет (круг 1 ревью).

## 4. Ссылки и файлы больше предела не скачиваются

Code: `apps/api/src/pipedrive-sync/files.ts:579-615` · key lines: 587, 588, 601, 610, 613
```ts
export async function transferFile(
  ctx: FilesContext,
  client: FilesClient,
  pd: PdFile,
  target: FileTarget,
): Promise<FileOutcome> {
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
  // Запись ушла в корзину за время скачивания: файл ждёт её, как файл без копии записи, — отказ
  // PENDING_LINK и повтор; восстановленная из корзины запись файл получит.
  if (outcome === 'no_target') throw new FileRefused('PENDING_LINK')
  return outcome
}
```

- Что делает: файл Google Drive (и любой не из хранилища Pipedrive), файл больше предела по списку или по ответу и пустой файл — запись-ссылка в `pipedrive_unmapped` записи CRM (раздел `files`), без строки `file`; больше предела — ещё и проблема `FILE_TOO_LARGE`. Перенесён ли файл уже, проверяет вызывающий (`alreadyDone`) до запроса Pipedrive — по ссылке `file` и по записям-ссылкам любой записи проекта. Запись ушла в корзину за время скачивания — объект удаляется, отказ `PENDING_LINK` с попыткой: повтор перенесёт файл, если запись вернут из корзины.
- Почему здесь: тикет, п. 1 и 2: «файлы Google Drive и другие ссылки — записью-ссылкой без скачивания», «`FILE_TOO_LARGE` (не блокирующая), файл остаётся ссылкой». Где хранить ссылку, в тикете не записано: строка `file` требует ключ хранилища и размер больше нуля, поэтому — `pipedrive_unmapped` (решено без владельца). Поиск записи-ссылки по всему проекту — круг 1 ревью (вторая запись-ссылка того же файла).
- Без него: повтор скачивал бы уже перенесённые файлы и плодил дубли; ссылка Google Drive уходила бы запросом скачивания. Мутанты «без `alreadyDone`», «без проверки размера из списка», «ссылка скачивается», «картинка заметки без проверки „уже перенесён“», «запись в корзине — пройден без повтора» роняют `files.test.ts`.
- Требование: [Что сделать, п. 1 и 2](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: проблема `FILE_TOO_LARGE` сама не снимается; переименованный в Pipedrive файл не переименовывается (долг в «Результате» тикета).

## 5. Токен уходит только на адрес API

Code: `apps/api/src/pipedrive-filters/client.ts:336-342` · key lines: 337, 342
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

## 6. Перенаправления скачивания: только https на хосты DOWNLOAD_HOSTS, не больше трёх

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
- Требование: [Что сделать, п. 2](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: куда на деле перенаправляет `/v1/files/{id}/download` настоящего Pipedrive, не проверено: настоящего токена нет. Тест расширения `DOWNLOAD_HOSTS` новым хостом нет — список константный.

## 7. Перенаправление на чужой хост — остановка переноса и блокирующая проблема

Code: `apps/api/src/pipedrive-sync/files.ts:1186-1207` · key lines: 1189, 1191, 1206, 1207
```ts
      const redirect = error instanceof PipedriveRedirect ? error : null
      const host = redirect === null ? null : redirectHostKey(redirect)
      const stop = isPipedriveStop(error)
      const blamed = !isFatal(error) && redirect === null
      await updateFilesState(db, (s) => {
        const marked = host === null ? s : { ...s, redirectHost: host }
        const id = s.inFlight
        if (id === null) return finish(marked, null)
        const key = String(id)
        const attempts = (s.failures[key]?.attempts ?? 0) + 1
        const failures = blamed
          ? { ...s.failures, [key]: { code: fileFailureCode(error), attempts } }
          : s.failures
        const again = (!blamed || attempts < HISTORY_MAX_ATTEMPTS) && !s.retry.includes(id)
        return { ...finish(marked, null, again ? [id, ...s.retry] : s.retry), failures }
      })
      if (host !== null) {
        // Общий отказ, не одного файла: каждый следующий файл перенаправился бы туда же. Запуск
        // остановлен без попыток; хост — в блокирующей проблеме: его проверяют и дописывают в
        // DOWNLOAD_HOSTS (client.ts), если это хранилище Pipedrive.
        await raiseIssue(db, { ...redirectIssue(host), blocking: true })
        result.status = 'redirect'
```

- Что делает: перенаправление не на разрешённый хост — общий отказ: запуск останавливается со статусом `redirect`, попытка файлу не засчитывается, файл возвращается в начало очереди повтора, хост запоминается в состоянии и открывается блокирующая проблема аккаунта `FILES_REDIRECT` (`pipedrive_id` — имя хоста). Первое удачное скачивание её закрывает. Проверка Pipedrive после серии (`pipedriveAnswers`) перенаправление не глотает — оно доходит сюда же.
- Почему здесь: круг 1 ревью: отказом по каждому файлу перенаправление на хранилище вне `pipedrive.com` за три ночи бросило бы все файлы в отказы и потратило бюджет (решение оркестратора по рекомендации линзы безопасности).
- Без него: каждый файл получал бы попытку и отказ `PD_REDIRECT`, а администратор не узнал бы хост. Мутанты «перенаправление — отказ по файлу», «проверка глотает перенаправление», «проблема не открывается», «проблема не закрывается» роняют `files.test.ts`.
- Требование: [Что сделать, п. 2 и 3](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: блокирующая проблема мешает переходу (тикет 22), пока хост не дописан в `DOWNLOAD_HOSTS` и файлы не скачаны.

## 8. Файлы берут остаток доли суток после истории

Code: `apps/api/src/pipedrive-sync/files.ts:892-900` · key lines: 897, 900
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
- Почему здесь: тикет, п. 3: «стоп по доле бюджета (`PIPEDRIVE_SYNC_BACKGROUND_SHARE`, В5)»; файлы идут после истории (тикет 19) в той же задаче (`jobs.ts`; сбой истории файлы не отменяет).
- Без него: история и файлы вместе тратили бы двойную долю и съедали лимит опроса. Мутанты «расход истории не вычитается» и «сбой истории отменяет файлы» роняют `files.test.ts` и `jobs.test.ts`.
- Требование: [Что сделать, п. 3](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: история не вычитает расход файлов тех же суток (`shortcut:` в коде): она идёт первой; если задачи разнесут по разным очередям, общий расход надо считать в одном месте.

## 9. Отказ по одному файлу не останавливает перенос; лежащий Pipedrive — останавливает без потерь

Code: `apps/api/src/pipedrive-sync/files.ts:979-1021` · key lines: 980, 987, 991, 1000, 1011, 1015
```ts
    } catch (error) {
      if (isFatal(error) || error instanceof PipedriveRedirect) throw error
      code = fileFailureCode(error)
    }
    let before: HistoryFailure | undefined
    result.failed.push({ id, code })
    await updateFilesState(db, (s) => {
      before = s.failures[key]
      const attempts = (before?.attempts ?? 0) + 1
      const { [key]: _was, ...settled } = s.settled
      return { ...finish(s, null), settled, failures: { ...s.failures, [key]: { code, attempts } } }
    })
    if (!PIPEDRIVE_DOWN_CODE.test(code)) {
      streak.length = 0
      return null
    }
    streak.push({ id, before, place: from })
    if (streak.length < HISTORY_FAILURE_STREAK) return null
    // Серия — только подозрение: скачивание последнего удачного файла отвечает — виноваты сами
    // файлы серии, их попытки засчитаны.
    const { lastGoodFile } = await filesState(db)
    const answer = await pipedriveAnswers(async () => {
      if (lastGoodFile === null) await client.get('/users')
      else await (await client.download(`/v1/files/${lastGoodFile}/download`)).cancel()
    }).catch((error: unknown) => error)
    if (answer === true) {
      streak.length = 0
      return null
    }
    // Pipedrive не отвечает: попытки серии не засчитаны, файлы серии из повтора — снова в его
    // начало, место прохода — к странице первого файла серии из прохода (undoStreak).
    await updateFilesState(db, (s) => {
      const undone = undoStreak(s, streak)
      return {
        ...finish(s, null, undone.retry),
        failures: undone.failures,
        start: undone.first?.place ?? s.start,
      }
    })
    const ids = new Set(streak.map((f) => f.id))
    result.failed = result.failed.filter((f) => !ids.has(f.id))
    if (answer !== false) throw answer
    throw new PipedriveNotResponding(
```

- Что делает: ошибка по файлу, кроме остановки расхода, 401, 429, сети, базы и перенаправления, — отказ с кодом и счётчиком попыток в `failures`. Запуск идёт дальше, следующий повторяет файл, пока попыток меньше `HISTORY_MAX_ATTEMPTS`. Пять отказов «Pipedrive не отвечает» подряд (таймаут, протокол, 5xx) — проверка скачиванием последнего удачного файла (или `/users`); не ответил и он — общий с историей `undoStreak`: попытки серии отменяются, файлы серии из повтора — снова в начале очереди, место прохода — к странице первого файла серии; запуск обрывается.
- Почему здесь: урок ревью тикета 19: одна плохая запись не должна останавливать ночную загрузку, а простой Pipedrive — тратить попытки. Общий `undoStreak` — круг 1 ревью: копия в `files.ts` не возвращала в очередь файлы серии из повтора, и они пропадали из обоих списков.
- Без него: один битый файл обрывал бы перенос навсегда; при простое Pipedrive файлы из очереди повтора терялись бы. Мутанты «отказ обрывает запуск», «попытки серии не отменяются», «отмена без возврата в очередь» (и в истории), «серия при любом коде», «серия не возвращает место прохода» роняют `files.test.ts` и `history.test.ts`.
- Требование: [Что сделать, п. 3](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: проект, вышедший из зеркала, даёт его файлам отказы `PENDING_LINK` и тратит на них попытки; `no_mirror` не повторяется (долг). Общий механизм попыток для истории и файлов — в новый тикет.

## 10. Картинка заметки — только файл этой заметки или её записи

Code: `apps/api/src/pipedrive-sync/files.ts:349-362` · key lines: 355, 359, 361
```ts
async function belongsToNote(
  ctx: FilesContext,
  pd: PdFile,
  target: FileTarget,
  pdNoteId: number,
): Promise<boolean> {
  if (pd.notePipedriveId === pdNoteId) return true
  const own = ownRecord(pd)
  if (own === null) return false
  const copy = await withProject(ctx.db, target.projectId, (trx) =>
    liveRecord(trx, own.type, own.pdId),
  )
  return copy === target.recordId
}
```

- Что делает: картинка из `<img>` заметки принимается к записи заметки, только если файл прикреплён к самой заметке (`note_id`) или его своя запись Pipedrive (сделка, лид, контакт, организация) — та же, что у заметки: копия записи файла в проекте заметки и есть запись заметки (заметка в двух проектах проверяется в каждом по своей копии). Иначе — исход `not_note_file` до скачивания: картинка остаётся в исходном HTML, пара «проект, файл» запоминается, и в этом проекте картинка больше не запрашивается.
- Почему здесь: круг 1 ревью (линза безопасности, воспроизведено): id файлов идут подряд, и `<img>` с id файла сделки «Франча» в заметке ALPI переносил этот файл в ALPI. Круг 2: правило «своя запись есть в проекте заметки» пропускало файл любой сделки того же проекта к заметке другой сделки, а сделки проекта видны по охвату владельца.
- Без него: любой пользователь Pipedrive, вставив в заметку адрес чужого файла, переносил бы файл клиента другого проекта в свой, а внутри проекта — файл сделки, которую не видит, к своей. Мутанты «любой файл», «файл любой записи проекта заметки», «только по `note_id`» роняют `files.test.ts`.
- Требование: [Что сделать, п. 6](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: есть ли у вставленных в заметку картинок `note_id` в настоящем Pipedrive, не проверено; поэтому второе условие — та же запись. Картинка заметки контакта, которая на деле файл сделки этого контакта без `note_id`, не покажется.

## 11. Картинки заметок — первыми, в каждом проекте заметки; заметка пересобирается один раз

Code: `apps/api/src/pipedrive-sync/files.ts:1109-1128` · key lines: 1112, 1120, 1122, 1126
```ts
    // 1. Картинки заметок — раньше остальных: без них заметка неполная. Заметка пересобирается
    // один раз, после всех своих картинок.
    for (const projectId of [...projects].sort()) {
      for await (const note of pendingNotes(db, projectId)) {
        const { failures, settled, foreignImages } = await filesState(db)
        let ready = false
        for (const fileId of note.fileIds) {
          const key = String(fileId)
          const here = `${projectId}:${fileId}`
          if ((failures[key]?.attempts ?? 0) >= HISTORY_MAX_ATTEMPTS) continue
          // Pipedrive картинку больше не отдаёт — не запрашивается; исходный HTML остаётся.
          if (settled[key] === 'deleted' || settled[key] === 'not_found') continue
          // Чужая для заметки этого проекта — не запрашивается; в другом проекте — решается там.
          if (foreignImages.includes(here)) continue
          const outcome = await attempt(fileId, undefined, () => noteImage(fileId, note), here)
          if (outcome === 'downloaded' || outcome === 'exists') ready = true
        }
        if (ready) await rebuildNote(note.pdNoteId)
      }
    }
```

- Что делает: до повтора и прохода списка запуск читает заметки, чей исходный HTML ждёт картинки в `pipedrive_unmapped` (тикет 14), и переносит их файлы к записи заметки в её проекте; заметка в двух проектах зеркала — в оба (запуск помнит пару «проект, файл»; чужая для копии заметки в одном проекте картинка запоминается той же парой и не закрывает её для другого проекта). Картинка, которой в Pipedrive больше нет, не запрашивается снова. Потом `convertNote` один раз пересобирает заметку только по проектам зеркала: в тексте `img` с путём файла CRM. Внешние адреса картинок не запрашиваются.
- Почему здесь: тикет, п. 6: «картинки заметок скачиваются раньше остальных файлов (их мало, а без них заметка неполная)». Пара «проект, файл», пропуск картинок 404 и одна пересборка — круг 1 ревью; чужая картинка по паре, а не по id файла, — круг 2.
- Без него: заметки с картинками ждали бы конца прохода всех файлов; заметка во втором проекте осталась бы без картинки навсегда; картинка 404 запрашивалась бы каждую ночь. Мутанты «первая фаза не выполняется», «`convertNote` без проектов зеркала», «пара по id», «картинка 404 каждый запуск», «чужая картинка пропускается по id в любом проекте», «чужая картинка запоминается по id» роняют `files.test.ts`.
- Требование: [Что сделать, п. 6](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: картинка-ссылка или больше предела не показывается, исходный HTML остаётся в `pipedrive_unmapped` — как требует тикет; отдельного теста на картинку больше предела нет. Список чужих картинок `foreignImages` никогда не очищается и растёт без предела; его читает и пишет каждое обновление состояния (несколько раз на файл). Картинка не встанет, если заметку в Pipedrive перенесли к записи файла, а файл ещё не перенесён: пара остаётся, а пересборку заметки после скачивания проход вызывает только для файлов с `note_id`. Снимать пару при изменении записи заметки и ограничить длину, как `HISTORY_RETRY_LIMIT`, — новый тикет.

## 12. Пересборка заметки снимает только исходный HTML, записи-ссылки остаются

Code: `apps/api/src/pipedrive-sync/notes.ts:530-550` · key lines: 542, 547
```ts
async function writeSourceHtml(
  trx: Transaction<Database>,
  pipedriveId: number,
  content: string,
  pending: boolean,
): Promise<boolean> {
  const pdId = String(pipedriveId)
  const kept = content.length <= MAX_NOTE_INPUT_LENGTH
  if (pending && kept) {
    await writeUnmappedSection(trx, ENTITY, pdId, STANDARD_FIELDS_KEY, { content })
    return true
  }
  await writeUnmappedSection(trx, ENTITY, pdId, STANDARD_FIELDS_KEY, {})
  await trx
    .deleteFrom('pipedrive_unmapped')
    .where('entity_type', '=', ENTITY)
    .where('entity_id', '=', pdId)
    .where(sql<boolean>`data = '{}'::jsonb`)
    .execute()
  return !pending
}
```

- Что делает: когда картинки заметки на месте (или новая версия заметки без них), из строки заметки в `pipedrive_unmapped` снимается только раздел исходного HTML; строка удаляется, только если в ней ничего не осталось. Записи-ссылки файлов заметки (раздел `files`) остаются.
- Почему здесь: круг 1 ревью (воспроизведено): перенос файлов кладёт запись-ссылку файла заметки в ту же строку, а пересборка заметки и запись заметки опросом удаляли строку целиком.
- Без него: ссылка Google Drive файла заметки пропадала бы при первой пересборке или правке заметки. Мутант «удаляет строку целиком» роняет `files.test.ts`.
- Требование: [Что сделать, п. 1 и 6](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: не записано.

## 13. Проход списка: страницы с перекрытием, продолжение — на страницу раньше

Code: `apps/api/src/pipedrive-sync/files.ts:1155-1175` · key lines: 1160, 1162, 1175
```ts
    // 4. Проход списка от новых к старым. Продолжение — со страницы в работе и одной раньше, и
    // каждая следующая страница — с перекрытием (`overlap`): удалённые в Pipedrive файлы сдвигают
    // список вверх, и не пройденные не теряются.
    const passed = await filesState(db)
    if (!passed.complete) {
      let from = Math.max(0, (passed.start ?? 0) - pageSize)
      for (;;) {
        await updateFilesState(db, (s) => ({ ...finish(s, null), start: from }))
        const page = await client.getPage('/v1/files', {
          start: from,
          limit: pageSize,
          sort: 'update_time DESC',
        })
        const end = from + page.items.length
        await updateFilesState(db, (s) => ({ ...s, listed: Math.max(s.listed, end) }))
        await listedPage(page.items, from)
        if (page.nextStart === null) {
          await updateFilesState(db, (s) => ({ ...finish(s, null), complete: true }))
          break
        }
        from = Math.max(from + 1, page.nextStart - overlap)
```

- Что делает: проход идёт от новых файлов к старым страницами `pageSize` (100). Начало страницы в работе хранится в состоянии; следующий запуск начинает на страницу раньше, а каждая следующая страница в запуске — с перекрытием в полстраницы. Повторно прочитанные файлы второй раз не берутся (`tried`, `alreadyDone`).
- Почему здесь: тикет, п. 3: «от новых файлов к старым, место остановки — `pipedrive_cursor.backfill_state`». Перекрытие внутри запуска — круг 1 ревью (воспроизведено: удаление файла выше позиции во время запуска пропускало файл на стыке страниц навсегда).
- Без него: файл, оказавшийся на стыке страниц после удаления в Pipedrive, не переносился бы никогда. Мутанты «без перекрытия» и «продолжение без отката на страницу» роняют `files.test.ts`.
- Требование: [Что сделать, п. 3](../issues/20-files.md#что-сделать)
- Риски и пробелы test-ов: удалений больше полстраницы за время одной страницы перекрытие не покрывает; их файлы дочитает следующий запуск только при откате на страницу, то есть не всегда.

## 14. Что сознательно не меняли

- `apps/api/src/files/files.ts` и `apps/api/src/storage/storage.ts` не правились: перенос берёт их предел `MAX_FILE_BYTES`, правила имени (`readFileName`), определение типа и ключ объекта.
- Общие помощники истории и заметок открыты для файлов без смены поведения: `isFatal`, `failureCode` (новый код `PD_REDIRECT`), `pipedriveAnswers` (принимает проверочный запрос), `authorMember`, общее состояние `backfill_state`, `undoStreak`, `convertNote` с необязательным списком проектов. `getAll` клиента переписан поверх общего чтения страницы с тем же поведением. Задача истории (`jobs.ts`) после истории запускает файлы; сбой истории их не отменяет.
- Долг, записанный в «Результате» тикета: удаление и переименование файла в Pipedrive не переносятся; файлы сделки, перенесённой в другой проект, остаются у прежней копии; общий механизм попыток истории и файлов — новый тикет.

## 15. Как проверено

- Круг 1: `pnpm vitest run` по `files.test.ts`, `client.test.ts`, `jobs.test.ts`, `history.test.ts`, `notes.test.ts`, `poll.test.ts`, `reconcile.test.ts`, `status-routes.test.ts`, `storage.test.ts`, `project-isolation.test.ts` — exit 0.
- Мутанты круга 1 в копии дерева: 22 мутанта (картинка — любой файл, без перекрытия страниц, продолжение без отката на страницу, пересборка удаляет строку, отмена серии без возврата в очередь — в файлах и в истории, перенаправление — отказ по файлу, проверка глотает перенаправление, пара картинки по id, картинка 404 каждый запуск, запись не той формы без отказа, картинка без «уже перенесён», `done` без пройденных, `done` с отказами, серия при любом коде, серия не возвращает место, сбой истории отменяет файлы, ответ не закрыт при отказе хранилища, чужая картинка — не окончательный отказ, исход не запоминается, проблема перенаправления не открывается и не закрывается) — каждый роняет свой тест.
- Круг 2: `files.test.ts` — exit 0; 8 мутантов в копии дерева (картинка — файл любой записи проекта, только по `note_id`, пропуск чужой картинки по id в любом проекте, чужая картинка каждый запуск, запоминается по id, запись в корзине — пройден без повтора, перенесённый и удалённый файл в `done` дважды, перенесённые среди пройденных не находятся) — каждый роняет свой тест.
- Первый круг: 23 мутанта в копии дерева (ключ из имени, без «уже перенесён», без `Content-Length`, без предела байт, без размера из списка, без зеркала в транзакции, без живой записи, без флага синхронизации, токен на любой хост, чужой хост, http, без предела переходов, без таймаута куска тела и другие) — каждый роняет свой тест.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему имя файла `../../etc/passwd` из Pipedrive не может записать файл вне хранилища?
   - Ответ: путь на диске строится только из id проекта и нового uuid файла CRM (`objectKey`); имя из Pipedrive идёт лишь в столбец `file.name`.
   - Строки: `apps/api/src/pipedrive-sync/files.ts:461-502`
2. Почему `<img>` с id файла другого проекта в заметке не переносит этот файл в проект заметки?
   - Ответ: картинка принимается, только если файл прикреплён к этой заметке или его своя запись Pipedrive — та же, что у заметки; иначе — исход `not_note_file` до скачивания.
   - Строки: `apps/api/src/pipedrive-sync/files.ts:349-362`
3. Что происходит, если Pipedrive перенаправит скачивание на хранилище вне `pipedrive.com`?
   - Ответ: запрос туда не уходит; перенос останавливается без попыток файлам и открывает блокирующую проблему `FILES_REDIRECT` с именем хоста — хост дописывают в `DOWNLOAD_HOSTS`, если это хранилище Pipedrive.
   - Строки: `apps/api/src/pipedrive-sync/files.ts:1186-1207`

## 16. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг 3, голова f32d2265, затем 78c5ada6: в 78c5ada6 только тикет и Code story, долг foreignImages.
>
> - Безопасность: обход охвата внутри проекта закрыт. Картинка без note_id принимается только при той же записи, что у заметки (files.ts:349-361).
>   - Проба «файл сделки 1001 в заметке сделки 1007»: файл не скачан и не прикреплён, 1001 получает свой файл. Тест files.test.ts:938.
>   - Проба «Франч»: файл 5011 остаётся только во «Франче».
> - Корректность: отказ «чужая картинка» ведётся по паре проект:id (foreignImages, files.ts:961, :1122). Проба D в принудительном порядке проектов: файл перенесён в свой проект, заметка пересобрана. Тест :960.
> - Круг 2: проверяющий, упрощение Sonnet, корректность Sonnet — VERIFIED. Проверяющий подтвердил 13 мутантов (все красные), 326 тестов, lint, typecheck и story-check.
> - Мутанты исполнителя круга 2 (S1–S8) красные. Evidence стоят на edcce951. story-check на 78c5ada6 — exit 0.
>
> Ran:
> - files.test.ts с пробами — 0 (36 тестов);
> - files.test.ts и client.test.ts — 0 (68 тестов);
> - исполнитель: 10 файлов, 277 тестов — 0; gate fast — 0.
>
> Долг foreignImages (без очистки и предела) записан в «Результат» и в Code story. Остальное — в новый тикет.
> CI 49231191993 на 78c5ada6 — зелёный.
