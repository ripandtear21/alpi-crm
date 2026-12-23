# Code story — crm-pipedrive-sync 30: Локальный стенд с постоянной базой для пробной загрузки из Pipedrive

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 30 · PR: - · Language: ru

## 1. Что было не так

Стенд e2e (`e2e/support/stack.ts`) держит базу во временной папке и заполняет её тестовыми данными: загруженное из Pipedrive исчезло бы после остановки, а рядом лежали бы выдуманные сделки. Чтобы попробовать `pipedrive-sync load` на своём компьютере, владельцу пришлось бы самому поднимать PostgreSQL, создавать роль и проекты и собирать строки подключения.
- Требование: [Что сделать](../issues/30-local-stand.md#что-сделать)

## 2. База, которая переживает остановку

Code: `packages/db/src/testing/persistent.ts:58-73` · key lines: 61, 62, 64, 66
```ts
  if (!(await exists(dataDir))) {
    const fresh = `${path.resolve(dataDir)}.new`
    await rm(fresh, { recursive: true, force: true })
    await server(fresh).initialise()
    await rename(fresh, dataDir)
  }
  const pg = server(dataDir)
  try {
    await pg.start()
  } catch (error) {
    // Сервер завершился сам, не приняв соединений: причина — в его выводе.
    throw new Error('PostgreSQL не запустился', { cause: error })
  }
  // Процесс сервера библиотека наружу не отдаёт, а её stop() после его выхода ждал бы вечно.
  const { process: child } = pg as unknown as { process: ChildProcess }
  const gone = () => child.exitCode !== null || child.signalCode !== null
```

- Что делает: новая база создаётся в соседней папке `data.new` и получает своё имя одним переименованием; дальше сервер всегда запускается на готовой папке. Повторный запуск идёт сразу к `server(dataDir)` — на тех же данных.
- Почему здесь: `packages/db/src/testing/` назван в тикете; флаги кодировки и адреса — общие с тестовой базой (`server.ts`).
- Без него: оборванный initdb оставил бы папку, похожую на базу, и следующий `up` падал бы на ней.
- Требование: [Что сделать, п. 1](../issues/30-local-stand.md#что-сделать)
- Риски и пробелы test-ов: повторный запуск и чистое закрытие проверяет `local-stand.test.ts`; обрыв посреди initdb тестом не проверен.

## 3. Где стенд можно держать

Code: `apps/api/src/cli/local-stand-dir.ts:154-160` · key lines: 155, 156, 157
```ts
  for (const above of selfAndParents(real)) {
    if (await lstatOrNull(path.join(above, '.git'))) {
      throw new StandError(
        `Папка стенда ${real} лежит внутри репозитория ${above}: данные клиентов туда нельзя. Выберите другое место`,
      )
    }
  }
```

- Что делает: ищет `.git` (папку или файл worktree) в самой папке и во всех папках над ней по настоящему пути — со всеми раскрытыми ссылками — и отказывает. Рядом те же отказы для ссылки вместо папки, домашней папки и облачных папок.
- Почему здесь: все команды стенда открывают папку через `checkLocation`, поэтому у `up`, `load` и `delete` правило одно.
- Без него: выгрузка с персональными данными могла бы оказаться в рабочем дереве публичного репозитория.
- Требование: [Что сделать, п. 5](../issues/30-local-stand.md#что-сделать)
- Риски и пробелы test-ов: облачные папки узнаются по списку имён; приложение с другой папкой список не знает.

## 4. Стенд гасит себя сам, что бы ни случилось с окном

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
- Требование: [Что сделать, п. 1](../issues/30-local-stand.md#что-сделать)
- Риски и пробелы test-ов: Ctrl+C, убитое окно и убитый стенд проверяет `local-stand.test.ts`; перезагрузка компьютера не проверена.

## 5. В стенд не попадает ничего из терминала

Code: `apps/api/src/cli/local-stand.ts:100-108` · key lines: 104, 105
```ts
export function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {
    LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
  }
  for (const name of ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TZ', STAND_DIR_ENV]) {
    if (env[name] !== undefined) clean[name] = env[name]
  }
  return clean
}
```

- Что делает: процессы стенда получают только перечисленные переменные. Токен Pipedrive, ключ вебхуков и `DATABASE_URL` другой базы, которые остались в терминале, до API не доходят, поэтому опрос Pipedrive и отправка событий не включаются.
- Почему здесь: список разрешённого, а не запрещённого: новая переменная в `config.ts` не включит на стенде отправку наружу сама.
- Без него: `PIPEDRIVE_API_TOKEN` из прошлого пробного прогона запустил бы опрос и фоновую загрузку истории.
- Требование: [Что сделать, пп. 3 и 4](../issues/30-local-stand.md#что-сделать)
- Риски и пробелы test-ов: тест поднимает стенд с токеном и ключом в окружении и смотрит очереди pg-boss; курс НБУ API запрашивает по-прежнему.

## 6. API слушает только 127.0.0.1

Code: `apps/api/src/cli/local-stand-server.ts:161-177` · key lines: 169, 170, 171, 172, 173
```ts
  api = spawn(process.execPath, [API_ENTRY], {
    cwd: path.dirname(API_ENTRY),
    // Окружение local-stand.ts уже очищено: ни токена Pipedrive, ни ключа вебхуков в нём нет, и
    // API не ставит опрос Pipedrive и не отправляет события.
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(apiPort),
      API_HOST: '127.0.0.1',
      DATABASE_URL: urls.app,
      BETTER_AUTH_SECRET: secrets.authSecret,
      BETTER_AUTH_URL: webUrl,
      STORAGE_DIR: stand.files,
      TRUSTED_PROXIES: '',
    },
    stdio: ['ignore', logFd, logFd],
  })
```

- Что делает: порт, адрес, строка подключения роли входа и ключ подписи cookie передаются через окружение, не через аргументы. `API_HOST` — новая переменная `apps/api/src/index.ts`; без неё API слушает все адреса, как на сервере.
- Почему здесь: строка подключения — роль `alpi_stand` без обхода row-level security; служебной ролью идут только миграции.
- Без него: API с данными клиентов был бы виден соседям по сети Wi-Fi.
- Требование: [Что сделать, п. 3](../issues/30-local-stand.md#что-сделать)
- Риски и пробелы test-ов: тест стучится во все три порта по каждому адресу компьютера; пароли ищет в списке процессов, выводе и журнале.

## 7. Открытая вкладка не виснет, пока стенд поднимается

Code: `apps/api/src/cli/local-stand-server.ts:150-152` · key lines: 152
```ts
  const apiPort = await freePort()
  // Отвечает сразу: открытая вкладка CRM не должна повиснуть, пока поднимается API (он — 502).
  web = createServer((req, res) => serveWeb(req, res, { apiPort, webDist: WEB_DIST }))
```

- Что делает: сервер страниц отвечает с первой секунды; пока API не поднялся, запросы к нему получают 502.
- Почему здесь: найдено прогоном: порт уже слушал, а обработчик появлялся после готовности API, и запрос, пришедший раньше, не получал ответа никогда.
- Без него: вкладка CRM, оставленная открытой между запусками, висела бы до ручной перезагрузки.
- Требование: [Done when: повторный подъём с теми же данными](../issues/30-local-stand.md#done-when)
- Риски и пробелы test-ов: тест повторного запуска шлёт запрос раньше API и ждёт ответа; без правки он красный.

## 8. Эхо выключено до всего остального

Code: `apps/api/src/cli/stand.ts:9-19` · key lines: 10, 12, 17, 18
```ts
const args = process.argv.slice(2)
const hidden = args[0] === 'load' || args[0] === 'owner' ? hideInput() : undefined
try {
  const { runLocalStand } = await import('./local-stand.ts')
  process.exitCode = await runLocalStand(args, {
    env: { HOME: homedir(), ...process.env },
    ...(hidden ? { hidden } : {}),
  })
} finally {
  hidden?.close()
}
```

- Что делает: первым делом выключает эхо терминала, а остальные модули загружает уже потом. Введённое до вопроса принимается (`hideInput` в `hidden-input.ts`), но не показывается; эхо возвращают ответ, ошибка, Ctrl+C и SIGTERM, а закрытое окно завершает команду. Владельцу пароль передаётся в `create-owner` через stdin, не через аргументы.
- Почему здесь: проверка утечек нашла, что секрет, вставленный сразу после запуска, виден: эхо выключалось только перед вопросом, после подключения к базе.
- Без него: токен администратора Pipedrive остался бы в прокрутке окна терминала.
- Требование: [Что сделать, п. 4](../issues/30-local-stand.md#что-сделать)
- Риски и пробелы test-ов: `stand.test.ts` вставляет секрет в псевдотерминале до вопроса. Первые 0,4–0,5 с работают ещё pnpm и запуск Node: вставленное тогда видно, об этом предупреждает инструкция.

## 9. База, архив и проекты подставлены

Code: `apps/api/src/cli/local-stand.ts:240-251` · key lines: 240, 242, 243, 244, 245
```ts
  return runPipedriveSyncCli([command, ...args], {
    env: {
      DATABASE_URL: urls.app,
      MIGRATION_DATABASE_URL: urls.service,
      PIPEDRIVE_SYNC_ARCHIVE_DIR: paths.archive,
      PIPEDRIVE_API_TOKEN: token,
    },
    cwd: paths.root,
    out,
    ...deps.pipedrive,
  })
}
```

- Что делает: `route` и `load` — та же команда `pipedrive-sync` в этом же процессе: строки подключения и папка архива подставлены, id проектов добавляет `load`; токен передан значением, а не через окружение процесса.
- Почему здесь: загрузчик не менялся; стенд только собирает для него окружение.
- Без него: токен пришлось бы класть в переменную терминала, а id проектов искать в базе.
- Требование: [Что сделать, п. 4](../issues/30-local-stand.md#что-сделать)
- Риски и пробелы test-ов: в тесте самой загрузки токен подставлен функцией; скрытый ввод проверяется отдельно.

## 10. Удаляется только то, что создал стенд

Code: `apps/api/src/cli/local-stand-dir.ts:480-498` · key lines: 488, 490, 491, 495, 496
```ts
export async function deleteStand(dir: string, confirmed?: DeletableStand): Promise<void> {
  const { id } = confirmed ?? (await checkDeletable(dir))
  const sameFolder = (now: string | null) => {
    if (now !== id) {
      throw new StandError(`Папку ${dir} за это время подменили: удаление остановлено`)
    }
  }
  const before = await checkDeletable(dir)
  sameFolder(before.id)
  await stopLeftovers(before.paths)
  const { paths, id: now } = await checkDeletable(dir)
  sameFolder(now)
  // Признак стенда — последним: прерванное удаление можно повторить.
  for (const name of OWN_ENTRIES) {
    sameFolder(await folderId(paths.root))
    await rm(path.join(paths.root, name), { recursive: true, force: true })
  }
  await rmdir(paths.root)
}
```

- Что делает: проверяет место, права, признак стенда, остановку и чужие файлы, гасит оставшуюся базу, проверяет всё ещё раз и сверяет номер папки с той, которую показали человеку; потом удаляет по списку своих имён, перед каждым снова сверяя номер. Признак `stand.json` — последним, поэтому прерванное удаление можно повторить. Папку целиком команда не удаляет: `rmdir` откажет, если в ней что-то осталось.
- Почему здесь: список `OWN_ENTRIES` лежит рядом с кодом, который эти файлы создаёт.
- Без него: ошибка в `ALPI_STAND_DIR` или папка, подменённая, пока закрывалась база, стоила бы человеку чужих данных.
- Требование: [Что сделать, п. 7](../issues/30-local-stand.md#что-сделать)
- Риски и пробелы test-ов: чужая папка, ссылка, домашняя папка, работающий стенд, чужой файл внутри и подмена папки — отказ, есть в `local-stand-dir.test.ts`. Между сверкой номера и удалением файла остаётся мгновение.

## 11. Что сознательно не меняли

Загрузчик `pipedrive-sync` не тронут. Замер на поддельном Pipedrive нашёл в нём два ограничения, они описаны в [«Результате»](../issues/30-local-stand.md#результат): `--dry-run` замедляется с объёмом, а списки сделок и контактов держатся в памяти целиком. Стенд e2e ведёт себя как раньше: его сервер страниц переехал в `stand-web.ts` и отвечает только по своему адресу, а API слушает 127.0.0.1.
- Требование: [Что сделать, п. 6](../issues/30-local-stand.md#что-сделать)

## 12. Как проверено

- `gate fast` (lint и typecheck) — exit 0.
- `pnpm vitest run apps/api/src/cli/local-stand.test.ts` — exit 0, 19 тестов; `local-stand-dir.test.ts` — exit 0, 19 тестов; `stand.test.ts` — exit 0, 12 тестов, в том числе с переменными CI: из-за них Node красил число, которого ждал тест, и задание CI висело. Каждый — пять прогонов.
- `start-failure.test.ts` и `test-database.test.ts` (packages/db), `pipedrive-sync.test.ts` — exit 0: общий код вынесен без смены поведения.
- 32 мутанта в копии дерева (права, git, ссылка, домашняя папка, облако, признак стенда, замок, чужие файлы, окружение, адрес API, эхо, подмена папки, сбой `ps`, чужой Host, закрытое окно и другие) — все красные.
- Прогон от пустой папки в `/tmp` на поддельном Pipedrive (у стенда внешняя сеть закрыта): `up`, `owner`, `route`, короткая проверка, `load`, вход с 2FA, 110 сделок в двух проектах, Ctrl+C, снова `up` с теми же данными, `delete` — код выхода 0. Полная `--dry-run` — отдельно, на 0,25 % и 1 % объёма. Пароль и токен введены на псевдотерминале, на экране их не было.
- Стенд e2e один раз поднят и отвечает; сценарии Playwright — в CI.
- Настоящий Pipedrive не запрашивался.
- Требование: [Done when](../issues/30-local-stand.md#done-when)

## Проверить себя

1. Почему процессы стенда получают список разрешённых переменных, а не окружение терминала без токена?
   - Ответ: Новая переменная, которая включает отправку наружу, в стенд сама не попадёт; список запрещённого пришлось бы дополнять при каждой новой.
   - Строки: `apps/api/src/cli/local-stand.ts:100-108`
2. Что остановит PostgreSQL, если внешний процесс `pnpm stand up` убить через `kill -9`?
   - Ответ: ОС закроет канал stdin внутреннего процесса, он увидит конец ввода и погасит API и базу по порядку.
   - Строки: `apps/api/src/cli/local-stand-server.ts:83-85`
3. Удаление прервали на половине. Почему его можно повторить?
   - Ответ: Признак стенда удаляется последним из списка, поэтому оставшаяся папка всё ещё узнаётся как папка стенда.
   - Строки: `apps/api/src/cli/local-stand-dir.ts:52-65`

## 13. Что нашёл review и что осталось

> VERIFIED
>
> Тикет crm-pipedrive-sync/30, проверена голова a61d934e (третий круг: только правки после красного CI, линзы правильности и утечек; остальное проверено на d94b13da).
> - Причина красного CI — тест: в CI Node красит число в console.log, шаг теста не находил текст, терминал ждал вечно. Проверки теста прежние, пропуска на Linux нет.
> - Помощник теста завершает только своё дерево процессов.
> - Скрытый ввод: секрет не виден, эхо возвращается, ложного завершения при вставке и вводе через pipe нет.
> - create-owner с уже занятым email ничего не меняет и отвечает одной фразой, код 1.
>
> Проверено: stand (12 тестов) и local-stand (19 тестов) с GITHUB_ACTIONS=true CI=true — 0; story-check — 0; мутанты красные.
>
> CI: прогон 51218037892 на a61d934e — зелёный.
>
> Could not verify: настоящий Pipedrive, полный объём, Linux вручную, DNS rebinding в браузере. Время загрузки — расчёт.
> Consider: none
> Noted: `apps/api/src/cli/testing/terminal.ts:58-68` [low] — в конце теста запомненный номер процесса теоретически может достаться чужому процессу. Решено без владельца, подтвердить: папка `~/alpi-crm-stand`, короткая проверка вместо полной `--dry-run`, созданный владелец — администратор обоих проектов.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 313487 (третий круг)

Code: `apps/api/src/cli/testing/terminal.ts:58-68` · key lines: 58

```ts
  const kill = () => {
    for (const pid of new Set([...processTree(child.pid), ...orphans])) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // Уже завершился.
      }
    }
    orphans = []
  }
  onTestFinished(kill)
```
