# Code story — crm-pipedrive-sync 37: Пробная загрузка полного объёма с новыми видами данных

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 37 · PR: - · Language: ru

## 1. Что было не так

Полную загрузку мерили на простых данных: у каждой сделки контакт, у задачи дата, номера украинские. На данных, похожих на жизнь, нашлись ошибки: терялись лиды клиентов «Франча», их задачи и заметки уходили в ALPI, а сделка, один раз пропавшая из ответа Pipedrive, оставалась в корзине. Ревью нашло ещё одну: ночная сверка принимала пустой список сделок за полный.
- Требование: [Что сделать](../issues/37-trial-load-new-data.md#что-сделать)

## 2. Копия контакта там, где его лид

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
- Требование: [Что сделать, п. 1 и 3](../issues/37-trial-load-new-data.md#что-сделать)
- Риски и пробелы test-ов: `lead-parties.test.ts`: загрузка, опрос, сверка, повтор, уже застрявший лид, лид исчез, в архиве, стал сделкой. Сколько таких лидов на самом деле, скажет `probe`.

## 3. Ответственный лида доступа не получает

Code: `apps/api/src/pipedrive-sync/leads.ts:366-379` · key lines: 377, 378
```ts
async function isVisiting(
  { db, homes = (entity, id) => homeProjects(db, entity, id, null) }: LeadSyncContext,
  projectId: string,
  pd: PdLead,
): Promise<boolean> {
  const [entity, id] =
    pd.personPipedriveId !== null
      ? (['contact', pd.personPipedriveId] as const)
      : (['organization', pd.organizationPipedriveId] as const)
  if (id === null) return false
  const copies = await projectsWithLink(db, entity, id)
  if (!copies.some((copy) => copy !== projectId)) return false
  return !(await homes(entity, id)).has(projectId)
}
```

- Что делает: узнаёт клиента другого проекта: копия у него есть и там, а дом — не в проекте лида. Ответственный такого лида ставится, только если он уже участник проекта.
- Почему здесь: условие управляющей сессии: копия контакта не должна никому открыть чужой проект. Записано в «Результате».
- Без него: менеджер «Франча» становился бы участником ALPI и видел бы общую очередь его сделок.
- Требование: [Что не менять](../issues/37-trial-load-new-data.md#что-не-менять)
- Риски и пробелы test-ов: тесты: участие не появляется; у человека без своих сделок ответственный остаётся; человек «Франча» и человек ALPI видят через API только своё (`load-volume.test.ts`). Заметка на самом лиде участие автору даёт — не менялось.

## 4. Чья сделка в корзине

Code: `apps/api/src/pipedrive-sync/trash-links.ts:98-109` · key lines: 101, 103
```ts
export const dealTrashedBySync = (table: string) => {
  const column = (name: string) => sql.ref(`${table}.${name}`)
  return sql<boolean>`(${column('deleted_at')} is not null and ${column('deleted_by')} is null
    and ${column('deleted_by_api_key_id')} is null
    and ${column('merged_into_id')} is null
    and not exists (
      select 1 from change_log c
      where c.project_id = ${column('project_id')} and c.entity_type = 'deal'
        and c.entity_id = ${column('id')} and c.field = 'deletedAt' and c.source is null
        and abs(extract(epoch from (c.after #>> '{}')::timestamptz - ${column('deleted_at')})) < 0.002
    ))`
}
```

- Что делает: отличает сделку, которую убрала в корзину синхронизация, от удалённой в CRM: у той записан человек или ключ API, а в журнале есть `deletedAt`; синхронизация не пишет ни того, ни другого.
- Почему здесь: ключ API у самой записи хранится только с миграции 0086 (main); у удалённых раньше признак один — журнал. Решение управляющей сессии, вариант А.
- Без него: синхронизация вернула бы сделку, которую удалил человек или другая программа.
- Требование: [Что сделать, пункт о найденных ошибках](../issues/37-trial-load-new-data.md#что-сделать)
- Риски и пробелы test-ов: тесты: удаление человеком, ключом API (и без записи в журнале), вместе с контактом и слияние — не возвращаются. Время сравнивается с запасом 2 мс: в журнале миллисекунды.

## 5. Та же версия возвращает сделку

Code: `apps/api/src/pipedrive-sync/deals.ts:680-684` · key lines: 681, 683
```ts
  const comeBack =
    ctx.fresh === true &&
    row !== null &&
    row.trashed_by_sync &&
    sameTime(pd.updatedAt, row.updated_at)
```

- Что делает: разрешает записать сделку той же версии, если её копию убрала синхронизация, а запись только что прочитана из Pipedrive.
- Почему здесь: обычное правило ту же версию пропускает. `fresh` ставят опрос и сверка, загрузка из архива — нет.
- Без него: сделка, которую Pipedrive не отдал одну ночь, оставалась бы в корзине, а проблемы её строк — открытыми.
- Требование: [Что сделать, пункт о найденных ошибках](../issues/37-trial-load-new-data.md#что-сделать)
- Риски и пробелы test-ов: `trashed-return.test.ts`: вернулась с товарами и участниками, проблемы закрыты, следующая ночь без запросов. Более старая версия не возвращает — тикет 39.

## 6. Сверка не спрашивает лишнего

Code: `apps/api/src/pipedrive-sync/reconcile.ts:354-363` · key lines: 354, 356, 360
```ts
    const home = found.find((c) => c.projectId === routes.get(idField(raw, 'pipeline_id') ?? 0))
    const comesBack =
      home?.trashedBySync === true &&
      time !== null &&
      home.updatedAt !== null &&
      sameTime(time, home.updatedAt)
    if (issues.has(id) || times.length === 0 || changed || comesBack) {
      stale.push(raw)
      continue
    }
```

- Что делает: добавляет к сделкам, чьих участников перечитать ночью, те, что вернутся из корзины.
- Почему здесь: участники — отдельный запрос по 10 единиц лимита; место выбора одно на всю сверку.
- Без него: сделка вернулась бы со старыми участниками. Смотри она на любую копию, а не на копию в проекте маршрута, каждая перенесённая сделка стоила бы запроса каждую ночь.
- Требование: [Что сделать, п. 2](../issues/37-trial-load-new-data.md#что-сделать)
- Риски и пробелы test-ов: тесты: сменившийся участник; перенесённая сделка, в том числе удалённая в новом проекте, — ночью ни одного запроса.

## 7. Один «дом» у загрузки, опроса и сверки

Code: `apps/api/src/pipedrive-sync/contacts.ts:613-624` · key lines: 620, 622
```ts
export async function homeProjects(
  db: Kysely<Database>,
  entity: PartyEntity,
  pipedriveId: number,
  index: DealIndex | null,
): Promise<ReadonlySet<string>> {
  const places = index
    ? await indexPlaces(db, entity, pipedriveId, index)
    : await crmPlaces(db, entity, pipedriveId)
  const homes = await placesOf(db, places)
  return homes.size > 0 ? homes : new Set([await defaultProjectId(db)])
}
```

- Что делает: выбирает проекты, куда идут задачи и заметки без сделки: те, где у записи свои сделки, а без них — проект по умолчанию. Полная выгрузка есть — сделки из неё, нет — из CRM.
- Почему здесь: условие управляющей сессии: одно правило, а не два. Опрос видит только изменённое и по выгрузке судить не может.
- Без него: после правки в Pipedrive опрос переносил бы задачу клиента «Франча» в ALPI и делал её ответственного участником ALPI.
- Требование: [Что не менять](../issues/37-trial-load-new-data.md#что-не-менять)
- Риски и пробелы test-ов: `record-home.test.ts`: девять видов записей проходят загрузку, опрос и сверку; сделки, которых CRM не приняла; последняя сделка удалена или перенесена; сделку удалил человек.

## 8. Список Pipedrive, которому можно верить

Code: `apps/api/src/pipedrive-sync/reconcile.ts:289-317` · key lines: 300, 308, 316
```ts
async function completeList(
  opts: SyncOptions,
  ctx: LoadContext,
  def: EntityDef,
  entity: 'contact' | 'deal',
  read: ReadById,
): Promise<boolean> {
  const list = def.cursorList as ArchiveList
  const records = await ctx.list(list)
  const listed = new Set(records.map(recordId))
  const { gone, suspicious } = goneIds(await crmCopies(opts.db, entity), listed)
  if (suspicious) return false
  const issues =
    entity === 'deal' ? await dealIssueIds(opts.db, await openIssueIds(opts.db, def)) : []
  const unread: RecordFailure[] = []
  const found: unknown[] = []
  for (const id of new Set([...gone, ...issues])) {
    if (listed.has(id)) continue
    const raw = await oneRecord(unread, entity, id, async () => {
      const answer = (await fetchRecord(opts.client, entity, id)) ?? null
      read[entity].set(id, answer)
      return answer
    })
    const alive = recordId(raw) === id && (raw as { is_deleted?: unknown }).is_deleted !== true
    if (alive && idField(raw, 'merged_to_id') === null) found.push(raw)
  }
  if (found.length > 0) ctx.setList(list, [...records, ...found])
  return unread.length === 0
}
```

- Что делает: перечитывает по номеру сделки и персоны, у которых копия в CRM жива, а в списке их нет, и живые дописывает. Говорит, полон ли теперь список.
- Почему здесь: по списку сделок решается, где быть всем остальным записям, поэтому проверка стоит до первой записи. Указатель строится сразу после неё, один раз на всю сверку.
- Без него: удаление одной посторонней сделки уводило задачи клиентов «Франча» в ALPI: указатель перестраивался из уже отпущенного, пустого списка. Это нашло ревью.
- Требование: [Что не менять](../issues/37-trial-load-new-data.md#что-не-менять)
- Риски и пробелы test-ов: `record-home.test.ts`: сделка исчезла; отдана только по номеру; не прочиталась; список пришёл пустым. Прочитанное здесь удаление той же ночью второй раз не спрашивает.

## 9. Поиск по индексу под защитой строк

Code: `apps/api/src/pipedrive-sync/contacts.ts:520-522` · key lines: 522
```ts
const linksOf = (type: 'deal' | 'contact', ids: RawBuilder<unknown>) =>
  sql`select l.external_id, l.entity_id from external_link l where l.entity_type = ${type}
    and l.source = ${PIPEDRIVE_SOURCE} and l.entity_id = any(array(${ids}))`
```

- Что делает: ищет ссылки Pipedrive по списку id, а не соединением таблиц.
- Почему здесь: опрос делает это на каждую запись. Под row-level security PostgreSQL не ставит приведённый к тексту id в условие индекса.
- Без него: каждый такой поиск читал бы все ссылки проекта: первый вариант кода так и делал, это показал план запроса.
- Требование: [Что сделать, п. 7](../issues/37-trial-load-new-data.md#что-сделать)
- Риски и пробелы test-ов: тест проверяет план на 30 000 контактов и сделок под ролью приложения.

## 10. Доли видов данных

Code: `apps/api/src/pipedrive-sync/testing/volume-fake.ts:55-91` · key lines: 68, 76, 87
```ts
export const EVERY = {
  // Контакты: у одного — один вид номера, первый подходящий (phonesOf).
  phoneOfThree: [300, 6],
  foreignPhone: [10, 1],
  shortPhone: [40, 2],
  localPhone: [5, 3],
  extensionPhone: [25, 4],
  noPhone: [15, 5],
  jobTitle: [6, 0],
  birthday: [9, 0],
  labels: [5, 0],
  messenger: [7, 0],
  // Сделки и лиды.
  dealWithoutPerson: [8, 5],
  titleOnly: [40, 7],
  lostWithoutReason: [9, 4],
  /** Участников двое вместе с основным контактом; у части из них — пятеро. */
  participants: [19, 9],
  fiveParticipants: [97, 9],
  leadWithoutPerson: [10, 4],
  /** Человек лида — из воронки «Франч»: своих сделок в проекте лидов у него нет. */
  leadOtherProject: [10, 6],
  // У прочих сделок с товаром строка одна.
  threeLines: [151, 9],
  // Задачи.
  taskWithoutDate: [7, 3],
  taskTime: [4, 0],
  taskPlace: [9, 4],
  taskPriority: [5, 1],
  // Заметки: с таблицей; ровно предельной длины; длиннее предела — таких CRM не хранит.
  noteTable: [50, 10],
  noteLongest: [1000, 7],
  noteTooLong: [5000, 8],
  // Задачи и заметки не на сделке: на человеке, у которого часто есть копия в другом проекте, и на компании.
  ofPerson: [11, 5],
  ofOrganization: [23, 6],
} as const satisfies Record<string, readonly [number, number]>
```

- Что делает: задаёт, у какой записи какая особенность: у каждой десятой номер иностранный, у каждой восьмой сделки нет человека.
- Почему здесь: тикет просит именованные константы, чтобы подогнать их под настоящие доли после `probe`.
- Без него: замер шёл бы на данных, где у каждой сделки есть контакт, а у задачи — дата, и ошибок с лидами не показал бы.
- Требование: [Что сделать, п. 1](../issues/37-trial-load-new-data.md#что-сделать)
- Риски и пробелы test-ов: настоящих долей мы не знаем. Тест проверяет, что каждый вид есть и в малой выгрузке.

## 11. Сравнивается содержимое, а не число строк

Code: `apps/api/src/pipedrive-sync/testing/volume-content.ts:623-651` · key lines: 636, 639
```ts
export async function* compareContent(
  db: Kysely<Database>,
  volume: Volume,
  { files = false }: { files?: boolean } = {},
): AsyncGenerator<ContentDiff> {
  const places = placesOf(volume)
  for (const kind of files ? [...KINDS, DRIVE_LINKS] : KINDS) {
    const found = await kind.actual(db)
    /** Строка → сколько раз она в CRM сверх Pipedrive. */
    const left = new Map<string, number>()
    for (const text of found) left.set(text, (left.get(text) ?? 0) + 1)
    const missing: string[] = []
    let expected = 0
    for (const text of kind.expected(volume, places)) {
      expected += 1
      const n = left.get(text)
      if (n === undefined) missing.push(text)
      else if (n === 1) left.delete(text)
      else left.set(text, n - 1)
    }
    yield {
      kind: kind.name,
      expected,
      actual: found.length,
      missing,
      extra: [...left].flatMap(([text, n]) => Array.from({ length: n }, () => text)),
    }
  }
}
```

- Что делает: сравнивает каждую запись, которую задал подставной Pipedrive, с тем, что лежит в базе: значения, проект, ответственного. Называет недостающие и лишние.
- Почему здесь: тикет требует сверять содержимое; строки считаются заново из генератора, а не из архива загрузки.
- Без него: неверная скидка или задача в чужом проекте прошли бы незаметно: число строк совпало бы.
- Требование: [Что сделать, п. 3](../issues/37-trial-load-new-data.md#что-сделать)
- Риски и пробелы test-ов: ожидаемое считает тест, а не загрузка: ошибка в обоих сразу осталась бы незамеченной. Выборка записей целиком сверяется ещё и через API.

## 12. Что сознательно не меняли

- Миграций нет, API и экраны прежние.
- Предел перебора обрывов — 360 точек, предел памяти загрузки и сроки скорости — прежние. Предел памяти `probe` понижен до того же 1 ГБ: замер показал, что больше ему не нужно (`apps/api/src/cli/load-heap.ts`).
- Сделка, восстановленная с более старым временем, и такие же контакты и организации — тикет crm-pipedrive-sync/39.
- Заметка на самом лиде по-прежнему делает своего автора участником ALPI.

## 13. Как проверено

- `pnpm vitest run` по файлам модуля `pipedrive-sync`, которых коснулась правка, — код 0 до вливания main 5317feeb; после него и перебор обрывов — в CI.
- Полный объём, обрывы, миграции и скорость — на GitHub, во временной ветке; числа и ссылка — в «Результате» тикета и в `docs/setup/pipedrive-sync.md`.

## Проверить себя

1. Почему сделку той же версии возвращают опрос и сверка, но не повтор загрузки?
   - Ответ: Загрузка может читать старый архив, а в Pipedrive сделку уже удалили. Опрос и сверка только что прочитали её живой.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:680-684`
2. У человека сделки во «Франче» и лид в ALPI. Куда попадёт его задача без сделки и почему?
   - Ответ: Во «Франч». Копия в ALPI заведена ради лида, своих сделок там нет, а «дом» считается только по своим сделкам.
   - Строки: `apps/api/src/pipedrive-sync/contacts.ts:613-624`
3. Почему нельзя узнать удаление в CRM по пустому полю «кто удалил»?
   - Ответ: У удаления ключом API оно тоже пустое. Различает журнал: удаление в CRM туда пишет, синхронизация нет.
   - Строки: `apps/api/src/pipedrive-sync/trash-links.ts:98-109`

## 14. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка 51476429, f62ccad0 и e4c33fea: сделка и лид, убранные ключом API, с той же версией не возвращаются, вливание main ничего не потеряло; проверка объёма читает список файлов постранично; числа в документах совпадают с журналами, пробный прогон идёт с пределом кучи 1024 МБ, остальные команды — с прежним.
> Act on: none
> CI: прогон 51648220119 на e4c33fea — зелёный.
>
> Could not verify: повтор, опрос и сверка после него на 100 %, наименьший предел кучи сверки (запуск 51646637171) — измеряются, пункт тикета «Повтор и опрос» без доказательства. Слияние без них согласовано с сессией worfy master, это не решение владельца; настоящая загрузка их ждёт
> Consider: поиск частого слова на полном объёме — 668 мс при пределе 500, crm-build/26
> Noted: сверка держит списки в памяти, до 3,9 ГБ — crm-pipedrive-sync/40
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: not measured
