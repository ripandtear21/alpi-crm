# Code story — crm-pipedrive-sync 23: Приёмка: весь путь на поддельном Pipedrive и пробный перенос владельцем

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 23 · PR: - · Language: ru

## 1. Что было не так

Автоматические пункты «Приёмки владельцем» (1–6, 13–18) проверялись только по частям, тестами отдельных тикетов, каждый на своём поддельном Pipedrive. Сквозного прогона «загрузка → опрос → сверка → история → файлы → API» на одних данных не было. Он и нашёл ошибку пункта 18: организация, попавшая в проект только через персон, оставалась без «Владельца».
- Требование: [Что сделать](../issues/23-acceptance.md#что-сделать)

## 2. Поддельный Pipedrive — поверх поддельного Pipedrive опроса, а не пятая копия

Code: `apps/api/src/pipedrive-sync/testing/fake-pipedrive.ts:161-175` · key lines: 161, 167, 170, 171
```ts
  const fake = Object.assign(sync, {
    extra,
    urls,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      urls.push(url)
      if (url.hostname !== FAKE_API_HOST) {
        throw new TypeError(`поддельный Pipedrive: запрос не к API Pipedrive (${url.hostname})`)
      }
      const own = answer(url.pathname, url.searchParams)
      if (own === null) return inner(input, init)
      const request: FakeRequest = { path: url.pathname, query: url.searchParams }
      sync.requests.push(request)
      return own
    }) as typeof globalThis.fetch,
```

- Что делает: берёт объект `fakeSyncPipedrive()` (`sync-fake.ts`) и меняет только `fetch`. Пути, которых нет в `sync-fake.ts` (поля в состоянии, `users/me`, `userSettings`, changelog, файлы), отвечает `answer`; остальные уходят во внутренний `fetch`. Каждый адрес пишется в `urls`; запрос не к хосту API — ошибка сети.
- Почему здесь: тикет называет `apps/api/src/pipedrive-sync/testing/**`; бриф волны требует объединить существующие поддельные Pipedrive, а не завести ещё один. `Object.assign` сохраняет живые свойства `blockPath` и `failPath`: внутренний `fetch` читает их с того же объекта.
- Без него: данные загрузки и логика `updated_since`, удалений и объединений были бы скопированы в пятый раз; внешний адрес картинки (пункт 15) нечем было бы поймать.
- Требование: [Что сделать, п. 1](../issues/23-acceptance.md#что-сделать)
- Риски и пробелы test-ов: `load.test.ts`, `history.test.ts`, `files.test.ts` остались на своих обёртках — они проверяют отказы (битые ответы, редиректы, потоки), которых здесь нет.

## 3. «Объединить» — как Pipedrive: связанные записи у победителя без новой версии

Code: `apps/api/src/pipedrive-sync/testing/fake-pipedrive.ts:190-209` · key lines: 196, 197, 200, 201
```ts
    merge(kind: MergeKind, loserId: number, winnerId: number): void {
      const all = maps()
      const loser = all[kind].get(loserId)
      if (!loser || !all[kind].has(winnerId)) {
        throw new Error(`поддельный Pipedrive: нет записи ${kind}/${loserId} или ${winnerId}`)
      }
      all[kind].delete(loserId)
      sync.state.byId.set(`${kind}/${loserId}`, { ...loser, merged_to_id: winnerId })
      const { key, in: kinds } = REFERENCES[kind]
      for (const other of kinds) {
        for (const [id, record] of all[other]) {
          if (record[key] === loserId) all[other].set(id, { ...record, [key]: winnerId })
        }
      }
      if (kind === 'deals') {
        for (const [id, file] of extra.files) {
          if (file.deal_id === loserId) extra.files.set(id, { ...file, deal_id: winnerId })
        }
      }
    },
```

- Что делает: проигравшей записи нет в списках, по id она отдаётся с `merged_to_id`; задачи, заметки, сделки и персоны, ссылавшиеся на неё, переходят к победителю без смены `update_time`.
- Почему здесь: так объединение моделируют тесты сверки (`reconcile.test.ts`, «Pipedrive переносит их на победителя без смены update_time»); функция собирает этот шаблон в одно место.
- Без него: пункт 5 пришлось бы снова писать руками через `state.byId`, как в каждом тесте сверки.
- Требование: [Что сделать, п. 1](../issues/23-acceptance.md#что-сделать)
- Риски и пробелы test-ов: товары сделки при объединении сделок не переносятся — сценарий их не проверяет.

## 4. Пункт 3: старое событие не перезаписывает новое

Code: `apps/api/src/pipedrive-sync/acceptance.test.ts:559-573` · key lines: 560, 571, 573
```ts
    // Опоздавшее событие: Pipedrive отдаёт по id прежнюю версию.
    fake.change('deals', 1005, { title: 'Стара версія', update_time: T_OLD })
    await owner
      .insertInto('pipedrive_inbox')
      .values({
        meta_id: 'acceptance-old-1005',
        entity: 'deal',
        action: 'change',
        pipedrive_id: '1005',
        received_at: NOW,
      })
      .execute()
    const result = await runPoll(syncOptions())
    expect(result.inbox).toBe(1)
    expect(await title()).toBe('Угода змінена')
```

- Что делает: после записи новой версии сделки в очередь опроса кладётся событие, а Pipedrive по id отдаёт более старую версию. Опрос читает её, и карточка API должна остаться с новым названием.
- Почему здесь: «Done when» тикета требует мутант: без сравнения `update_time` пункт 3 падает.
- Без него: опоздавший ответ откатывал бы сделку на старую версию, и ни один тест сценария этого не заметил бы — в списке опроса со `updated_since` старой версии нет.
- Требование: [Done when, п. 2](../issues/23-acceptance.md#done-when)
- Риски и пробелы test-ов: мутант проверен один раз (`deals.ts:751` → `false`): пункт 3 красный, остальные 14 тестов зелёные.

## 5. Ошибка эпика: владелец ставится и тогда, когда ответственный стал участником позже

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
- Требование: [Результат, «Ошибка кода эпика»](../issues/23-acceptance.md#результат)
- Риски и пробелы test-ов: ночная сверка такие копии не перечитывает (`ownerProjects` в `reconcile.ts` их не выбирает) — владелец, ставший участником после загрузки, появится только при изменении организации или следующем `load`.

## 6. Загрузка повторяет организации без владельца после записи всех сущностей

Code: `apps/api/src/pipedrive-sync/load.ts:691-702` · key lines: 697, 699, 700
```ts
  // Шаг 2а — владельцы организаций (тикет 23, пункт 18 приёмки): организация пишется раньше
  // персон и сделок, а участие её ответственному в проекте, куда она попала только через
  // персон, заводят они. Повтор той же версии ставит владельца копии без него, если
  // ответственный теперь участник проекта (fillMissingOwner, contacts.ts).
  const organizations = entities.find((e) => e.name === 'organization')
  if (organizations) {
    const ownerless = await organizationsWithoutOwner(db, ids)
    if (ownerless.size > 0) {
      const repeat = await entityDef('organization').write(ctx, ownerless)
      organizations.result.failed.push(...repeat.failed)
    }
  }
```

- Что делает: после шага 2 (запись по порядку зависимостей) выбирает организации, у живых копий которых нет владельца, и пишет их ещё раз из архива той же версией. Отказы повтора попадают в итог организаций.
- Почему здесь: порядок `LOAD_ENTITIES` (организации раньше персон и сделок) нужен для ссылок и не меняется; участие ответственному заводят сделки и персоны, значит проверить «уже участник» можно только после них.
- Без него: исправление шага 5 сработало бы лишь на втором `load`; после первого владелец пуст (мутант роняет пункт 1).
- Требование: [Done when, п. 1](../issues/23-acceptance.md#done-when)
- Риски и пробелы test-ов: повтор — по транзакции на организацию без владельца; на настоящих данных время зависит от числа таких организаций, замера нет.

## 7. Что сознательно не меняли

- `reconcile.ts`: ночная сверка по-прежнему не перечитывает организацию без владельца в проекте без права на участие — его комментарий называет это нормой; вопрос — в отчёте.
- `history.test.ts`, `files.test.ts`, `load.test.ts` не переведены на новый поддельный Pipedrive: их обёртки проверяют отказы, которых в общем поддельном Pipedrive нет.
- Пункты 8–12 владельца не отмечены: их проходит владелец своим токеном; инструкция — в «Результате» тикета.

## 8. Как проверено

- `pnpm vitest run apps/api/src/pipedrive-sync/acceptance.test.ts` — exit 0, 15 тестов.
- `pnpm vitest run` по `contacts`, `load`, `reconcile`, `poll` — exit 0, 108 тестов; по `files`, `history`, `leads`, `cli/pipedrive-sync`, `labels`, `purchases`, `entities`, `users` — exit 0, 151 тест; `jobs.test.ts` вместе со сценарием — exit 0, 33 теста.
- Три мутанта в копии дерева красные: `deals.ts:751`, `contacts.ts:536`, шаг 2а `load.ts`.
- После проверки: пункт 1 сверяет и исходные даты контакта и организации (мутант без `created_at` в `applySourceTimes` контакта и организации — пункт 1 красный); `contacts.test.ts` — отдельный тест на ту же версию без права на участие, когда ответственный стал участником позже (мутант `contacts.ts:536` — красный). `acceptance.test.ts` и `contacts.test.ts` — exit 0, 61 тест.
- `gate fast` — exit 0 (lint и typecheck).

## Проверить себя

1. Почему исправление в `fillMissingOwner` одно не делает пункт 18 зелёным после первого `load`?
   - Ответ: та же версия переписывается только при повторной записи, а первый `load` пишет организацию раньше сделок, заводящих участие; без шага 2а повтора в первом запуске нет.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:691-702`
2. Почему в проекте без права на участие владельцем не ставится ответственный, который участником ещё не стал?
   - Ответ: там ветка `existingOwner`: она возвращает пользователя только при существующем участии и нового не заводит.
   - Строки: `apps/api/src/pipedrive-sync/contacts.ts:533-537`
3. Почему старая версия сделки 1005 приходит в опрос только через очередь, а не списком?
   - Ответ: список опроса просит `updated_since` от курсора, а у старой версии `update_time` раньше курсора; по id её читает только строка `pipedrive_inbox`.
   - Строки: `apps/api/src/pipedrive-sync/acceptance.test.ts:559-573`

## 9. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Узкий круг 2 тикета crm-pipedrive-sync/23 «Приёмка: весь путь на поддельном Pipedrive», голова 7f7331cc.
>
> - Даты контакта 901 и организации 801 в пункте 1 приёмки: acceptance.test.ts:300-307 сверяет created_at и updated_at с временами Pipedrive. Мутант «без created_at у контакта» (contacts.ts:756) — пункт 1 красный.
> - Инструкция владельцу (шаги 4–5 «Результата»): числа сверяются по итогу load; таблица по воронкам появляется после ночной сверки, PIPEDRIVE_SYNC_RECONCILE_CRON временно ставится на ближайшие минуты и затем возвращается. Совпадает с config.ts:184 и cli/pipedrive-sync.ts:323, :360.
> - Новый тест contacts.test.ts:994: ответственный организации, ставший участником проекта позже, ставится владельцем без новой версии записи. Мутант «без existingOwner» (contacts.ts:536) — тест красный.
>
> Ошибка эпика, найденная приёмкой и исправленная в этом PR: fillMissingOwner (contacts.ts:533-537) и шаг 2a load.ts:691-702 (организации из архива перезаписываются).
>
> Ran: vitest acceptance.test.ts + contacts.test.ts — 0 (61 тест); оба мутанта — 1; merge-base 035468c6 → 7f7331cc — 0; story-check — 0.
> Ручные пункты 8–12 проходит владелец своим токеном по инструкции в «Результате».
> CI: прогон 49238031308 на 7f7331cc — зелёный.
