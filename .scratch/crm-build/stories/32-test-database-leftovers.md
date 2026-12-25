# Code story — crm-build 32: Тестовая база убирает за собой папки прерванных прогонов

Kind: pr · Epic: crm-build · Ticket: 32 · PR: - · Language: ru

## 1. Что было не так

Прерванный прогон тестов оставлял временную папку с базой, иногда и работающий сервер. На компьютере разработки 61 такая папка заняла около 12 ГБ.
- Требование: [Что сделать](../issues/32-test-database-leftovers.md#что-сделать)

## 2. Какая папка брошенная

Code: `packages/db/src/testing/leftovers.ts:113-134` · key lines: 116, 127, 132
```ts
  // lstat: символическая ссылка — не папка, даже если ведёт в папку.
  const info = await lstat(dir)
  if (!info.isDirectory()) throw new Error('это не папка')
  if (info.uid !== uid) return
  let changed = info.mtimeMs
  if (!isOlder(changed, MIN_AGE_MS)) return

  for (const entry of await readdir(dir)) {
    if (entry !== OWNER_FILE && !kind.contents.test(entry)) {
      throw new Error(`внутри постороннее: ${entry}`)
    }
    const inner = await lstat(path.join(dir, entry))
    if (inner.isSymbolicLink()) throw new Error(`${entry} — символическая ссылка`)
    // Время папки данных меняют запуск и остановка сервера: прогон мог только что закончиться.
    changed = Math.max(changed, inner.mtimeMs)
  }
  if (!isOlder(changed, MIN_AGE_MS)) return

  const owner = await readOwner(dir)
  if (owner ? await isRunning(owner) : !isOlder(changed, MIN_AGE_UNKNOWN_MS)) return
  await stopOrphan(dir, real, owner, uid)
  await claimAndRemove(dir)
```
- Что делает: проверяет папку от дешёвых признаков к дорогим: вид, владелец, возраст, содержимое, жив ли прогон, есть ли сервер. Удаляет, только если прошли все.
- Почему здесь: признаки названы в пунктах 1 и 2 тикета. Сутки для папки без записи согласованы с управляющей сессией.
- Без него: уборка удалила бы данные идущего прогона или чужую папку с похожим именем.
- Требование: [Что сделать](../issues/32-test-database-leftovers.md#что-сделать)
- Риски и пробелы test-ов: каждый признак проверен отдельно. Прогон без записи, который простоял больше суток и ещё не запустил сервер, от брошенного не отличить.

## 3. Когда можно остановить сервер

Code: `packages/db/src/testing/leftovers.ts:177-194` · key lines: 178, 183, 186, 188
```ts
  // Номер достался другой программе: сервер завершился, а программу не трогаем.
  if (!info || (info.args !== '' && !/postgres|postmaster/i.test(info.args))) return

  const isServerOfDir = [dir, real].some((root) =>
    info.args.includes(`/postgres -D ${path.join(root, 'data')} -p `),
  )
  if (!isServerOfDir || info.uid !== uid) {
    throw new Error(`процесс ${pid} похож на PostgreSQL, но не видно, что он работает с ней`)
  }
  if (!owner) throw new Error(`её сервер ${pid} работает, а кто его запустил, не записано`)
  // Второй признак, не зависящий от часов: у сервера без родителя родитель уже другой.
  if (info.ppid === owner.pid) {
    throw new Error(`её сервер ${pid} работает, и родитель у него прежний`)
  }

  console.warn(`Останавливаем PostgreSQL ${pid} прерванного прогона, папка ${dir}`)
  try {
    process.kill(pid, 'SIGINT') // fast shutdown, как у embedded-postgres
```
- Что делает: отличает сервер этой папки от другой программы и другого PostgreSQL. Останавливает только сервер, у которого завершился прогон и сменился родитель.
- Почему здесь: номер процесса система выдаёт повторно, поэтому одного `postmaster.pid` мало: тикет требует не трогать другую программу и сервер без записи.
- Без него: остановилась бы программа, которой достался номер, или база соседнего прогона.
- Требование: [Что сделать](../issues/32-test-database-leftovers.md#что-сделать)
- Риски и пробелы test-ов: проверены другая программа, другой PostgreSQL, живой прогон, сбитое время и сервер без записи. Если путь к папке записан иначе, чем при запуске, сервер останется с предупреждением.

## 4. Одну папку убирает один запуск

Code: `packages/db/src/testing/leftovers.ts:209-214` · key lines: 212, 213
```ts
async function claimAndRemove(dir: string): Promise<void> {
  const claimed = `${dir.replace(REMOVING, '')}-removing-${process.pid}`
  const now = new Date()
  await utimes(dir, now, now)
  await rename(dir, claimed)
  await rm(claimed, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
```
- Что делает: сначала обновляет время папки, потом переименовывает и удаляет. Второй запуск получает «папки нет» и идёт дальше.
- Почему здесь: пункт 3 тикета: соседние запуски не мешают друг другу.
- Без него: два запуска удаляли бы одно и то же и сообщали об ошибках.
- Требование: [Что сделать](../issues/32-test-database-leftovers.md#что-сделать)
- Риски и пробелы test-ов: проверены три уборки сразу и две базы сразу. Если уборку прервут, папка останется под новым именем до одного из следующих запусков.

## 5. Нет ответа — не значит «нет процесса»

Code: `packages/db/src/testing/leftovers.ts:226-249` · key lines: 227, 244, 249
```ts
async function processInfo(pid: number): Promise<ProcessInfo | null> {
  if (!exists(pid)) return null
  let output = ''
  let failure: unknown
  try {
    const fields = 'state=,ppid=,uid=,lstart=,args='
    const { stdout } = await promisify(execFile)('ps', ['-ww', '-o', fields, '-p', String(pid)], {
      env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' },
      timeout: 5_000,
    })
    output = stdout
  } catch (error) {
    failure = error
  }
  const found = PS_LINE.exec(output)
  if (found) {
    const [, state = '', ppid, uid, started = '', args = ''] = found
    // Завершился, но родитель ещё не забрал его код выхода.
    if (state.startsWith('Z')) return null
    return { ppid: Number(ppid), uid: Number(uid), started, args: args.trim() }
  }
  // Процесс мог завершиться, пока работал ps; если он есть, а ответа нет, — это не «нет».
  if (!exists(pid)) return null
  throw new Error(`ps не ответил о процессе ${pid}`, { cause: failure })
```
- Что делает: возвращает родителя, пользователя, время запуска и команду процесса. Если процесс есть, а `ps` о нём не сказал, — ошибка, и папка остаётся.
- Почему здесь: та же команда `ps` работает на macOS и Linux.
- Без него: сбой `ps` выглядел бы как завершившийся сервер, и папка живой базы удалилась бы.
- Требование: [Что сделать](../issues/32-test-database-leftovers.md#что-сделать)
- Риски и пробелы test-ов: сбой `ps` проверен подменой программы. На Windows уборки нет.

## 6. Выгрузки тестов загрузки

Code: `apps/api/src/pipedrive-sync/testing/load-bench.ts:103-107` · key lines: 103, 106
```ts
  const folder = await createTempDir(tmpdir(), ARCHIVE_DIRS)
  folders.push(folder)
  // Отдельно от записи о прогоне: загрузка и тесты читают папку выгрузки целиком.
  const archive = join(folder, 'archive')
  mkdirSync(archive, { mode: 0o700 })
```
- Что делает: создаёт папку `pipedrive-bench-*` с той же записью о прогоне. Сама выгрузка лежит во вложенной папке.
- Почему здесь: пункт 4 тикета называет этот файл. Вложенная папка нужна, чтобы загрузка не читала запись как свой список.
- Без него: прерванный прогон по-прежнему оставлял бы выгрузку.
- Требование: [Что сделать](../issues/32-test-database-leftovers.md#что-сделать)
- Риски и пробелы test-ов: проверено, что папка получает запись, а брошенные убираются до запуска базы.

## 7. Что сознательно не меняли

Постоянная база стенда и её папка: уборка смотрит только имена `alpi-pg-*` и `pipedrive-bench-*`. Другие временные папки тестов, которые остаются после прерванного прогона, тикет не называет.

## 8. Как проверено

Локально ничего не запускалось, всё — на GitHub, на выдуманных папках и своих процессах.

- Прогон 51674871342: lint и typecheck зелёные; 1666 тестов `packages/db`, `pipedrive-sync` и `cli` зелёные; тесты уборки и запуска базы (32) зелёные на Linux и на macOS, в том числе остановка настоящего PostgreSQL, чей прогон убит.
- 27 намеренных поломок пойманы, каждая — тестом, который без неё зелёный.
- После этого прогона добавлены две проверки: папка, которую прямо сейчас убирает сосед, остаётся, а неудалённую добирает следующая уборка. Они и 28-я поломка — в следующем прогоне и в CI головы PR.
- Когда убирать нечего (200 свежих папок и 2000 чужих имён), уборка занимает около 12 мс на Linux и 9–20 мс на macOS. Запись о прогоне — ещё до 41 мс, один раз на процесс.

## Проверить себя

1. Почему мало сравнить номер и время запуска прогона, чтобы остановить сервер?
   - Ответ: время зависит от часов. Если их перевели, живой прогон покажется завершённым. Родитель сервера от часов не зависит: пока прогон жив, он прежний.
   - Строки: `packages/db/src/testing/leftovers.ts:187-190`
2. Что будет, если `ps` не запустился?
   - Ответ: папка останется, в выводе будет предупреждение, база запустится. Ошибка не считается ответом «процесса нет».
   - Строки: `packages/db/src/testing/leftovers.ts:247-249`
3. Зачем время папки обновляется до переименования?
   - Ответ: переименование не меняет время папки. Без нового времени сосед сразу взял бы её под новым именем и удалял бы вместе с первым.
   - Строки: `packages/db/src/testing/leftovers.ts:209-214`

## 9. Что нашёл review и что осталось

> VERIFIED
>
> Уборка удаляет только папки, созданные обвязкой тестов, того же пользователя, старые и без живого сервера и прогона; постоянный стенд, чужие процессы и ссылки не затрагиваются; Linux и macOS проверены прогоном.
> Act on: none
> CI: прогон 51681545651 на 4d911b2a — зелёный.
>
> Could not verify: настоящие брошенные папки на Mac владельца
> Consider: `packages/db/src/testing/leftovers.ts:198` — сервер, который не завершается по SIGINT, задерживает каждый запуск базы на 10 с; `leftovers.ts:152` — перевод системных часов на Linux может показать живую выгрузку замера брошенной
> Noted: старые папки с живым сервером без записи о прогоне убирают руками один раз; предел 10 с тестом не покрыт
> Dismissed: none
> Review depth: medium — один проверяющий, correctness, scale 2026-12
> Review tokens: 143505

Code: `packages/db/src/testing/leftovers.ts:198-198` · key lines: 198

```ts
  const deadline = Date.now() + STOP_SERVER_MS
```
