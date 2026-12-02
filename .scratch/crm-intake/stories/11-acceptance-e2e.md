# Code story — crm-intake 11: Приёмка: регистрация, повтор, просмотр, слияние с откатом и объединение с экрана «Дублі»

Kind: pr · Epic: crm-intake · Ticket: 11 · PR: - · Language: ru

## 1. Что было не так

Тикеты 01–10 эпика по отдельности слиты, но сценария приёмки из `spec.md` целиком никто не проходил. Не было проверено, что регистрация с n8n, повтор, просмотр вебинара, «Дублі», слияние с откатом и «провести заново» работают вместе на одних данных `pnpm seed`. Тикет превращает этот сценарий в автотест на настоящем API и обработчике фоновых задач и добавляет короткий прогон экранов на Playwright. Поведение приложения не меняется.
- Требование: [Что сделать](../issues/11-acceptance-e2e.md#что-сделать)

## 2. Тестовый источник — HTTP-клиент, как n8n

Code: `apps/api/src/acceptance/intake-source.ts:47-61` · key lines: 49, 51
```ts
export function testSource(base: string, key: string): TestSource {
  async function send<T>(path: string, body: unknown): Promise<IntakeAnswer<T>> {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: JSON.parse(text) as T | IntakeProblem }
  }
  return {
    register: (body) => send('/intake/registrations', body),
    view: (body) => send('/intake/webinar-views', body),
  }
}
```
- Что делает: шлёт регистрацию и просмотр настоящим HTTP-запросом (`fetch`) только с ключом источника и `Content-Type`, без cookie, Origin и X-Project-Id. Возвращает код и тело как есть: при успехе это `T`, иначе ошибка RFC 9457.
- Почему здесь: тикет требует тестовый источник как «HTTP-клиент внутри теста, который ведёт себя как n8n»; файл — в разделе файлов тикета (`apps/api/src/acceptance/**`). Один и тот же модуль используют сценарий (`base` — API теста на 127.0.0.1) и прогон экранов (`base` — `<адрес стенда>/api`, через прокси, как Caddy).
- Без него: запросы шли бы через `app.request` внутри процесса, и сценарий не проверял бы, что приём работает по сети с одним заголовком `Authorization`, как у внешнего сервиса.
- Требование: [Что сделать](../issues/11-acceptance-e2e.md#что-сделать)
- Риски и пробелы test-ов: лимит 600 запросов в минуту источник не проверяет — сценарий шлёт меньше двадцати.

## 3. Повтор: те же id, ничего нового — ни записей, ни событий

Code: `apps/api/src/acceptance/crm-intake.acceptance.test.ts:531-554` · key lines: 534, 543, 546, 549
```ts
  it('3. тот же запрос ещё раз — 200 с теми же id; второй сделки, регистрации и событий нет; в журнале источника приём и повтор', async () => {
    const before = await totals()
    const eventsBefore = await eventsOf([registrationA, contactA, dealA])
    const again = await registered(first, 200)
    expect(again).toEqual({
      registration_id: registrationA,
      contact_id: contactA,
      deal_id: dealA,
      deal_created: false,
      contact_created: false,
      warnings: [],
    })
    expect(await totals()).toEqual(before)
    expect(await openDealsOf(contactA)).toEqual([dealA])
    expect((await dealRegistrations(dealA)).map((r) => r.id)).toEqual([registrationA])
    expect(await eventsOf([registrationA, contactA, dealA])).toEqual(eventsBefore)

    const rows = (await journal()).filter((r) => r.eventId === first.event_id)
    expect(rows.map((r) => [r.outcome, r.statusCode, r.replayOf])).toEqual([
      ['repeat', 200, null],
      ['accepted', 201, null],
    ])
    expect(rows[1]?.body).toBe(JSON.stringify(first))
  })
```
- Что делает: повторяет запрос шага 2 и ждёт `200` с теми же id. Числа контактов, сделок и регистраций в проекте не меняются, события этих записей остаются прежними. В журнале источника — две строки: приём `201` и повтор `200`, а тело приёма записано как пришло.
- Почему здесь: шаг 3 сценария приёмки; проверка «если убрать уникальность `event_id`, шаг 3 красный» — пункт Done when.
- Без него: повтор, который заводит вторую регистрацию или второе событие `registration.created`, внешняя автоматизация владельца обработала бы дважды.
- Требование: [Done when](../issues/11-acceptance-e2e.md#done-when)
- Риски и пробелы test-ов: одновременные запросы с одним `event_id` здесь не проверяются — это тест тикета 06.

## 4. «Дублі»: готовая группа seed и что переходит при слиянии

Code: `apps/api/src/acceptance/crm-intake.acceptance.test.ts:666-691` · key lines: 667, 682, 691
```ts
      const group = (await contactGroups()).find(
        (g) => g.recordIds.length === 2 && g.reasons.length === 1 && g.reasons[0] === 'phone',
      )
      expect(group, 'в seed нет группы dup-phone').toBeDefined()
      const [survivor = '', merged = ''] = group?.recordIds ?? []
      const records = group?.records as { id: string; phones: string[] }[]
      expect(records.map((r) => r.phones)).toEqual([records[0]?.phones, records[0]?.phones])

      // У второго контакта появляются регистрация (по его email — источник без телефона),
      // сделка этой регистрации и заметка.
      const { email } = await h.owner
        .selectFrom('contact_email')
        .select('email')
        .where('contact_id', '=', merged)
        .where('is_primary', '=', true)
        .executeTakeFirstOrThrow()
      const byEmail = await registered({
        event_id: eventId('dup-phone'),
        email,
        form: FORM,
        webinar: WEBINAR,
      })
      expect(byEmail).toMatchObject({ contact_id: merged, deal_created: true })
      const movedDeal = byEmail.deal_id ?? ''
      const movedRegistration = byEmail.registration_id ?? ''
      const movedNote = await addNote(merged, 'Просила передзвонити після вебінару (тест).')
```
- Что делает: берёт с экрана «Дублі» (API `/v1/duplicates`) группу seed из двух контактов с одним телефоном в разной записи (`dup-phone`, тикет 10). Второму контакту источник присылает регистрацию по его email, без телефона. Из неё появляется новая сделка, затем к контакту добавляется заметка. Дальше шаг сливает второй контакт в первый и проверяет, что сделка, регистрация и заметка теперь у оставшегося.
- Почему здесь: создать два контакта с одним телефоном через API нельзя (`CONTACT_EXISTS`, `contacts/contacts.ts`, `checkKeys`). Поэтому группа берётся из seed, как в сценарии владельца: «найти группу из двух контактов с одним телефоном». У контактов `dup-phone` в seed нет ни сделок, ни регистраций, ни заметок. Без добавленных записей проверка «перешли к оставшемуся» прошла бы на пустом месте.
- Без него: шаг 7 проверял бы только скрытие второго контакта, а не перенос его данных.
- Требование: [Что сделать](../issues/11-acceptance-e2e.md#что-сделать)
- Риски и пробелы test-ов: если seed перестанет создавать группу `dup-phone`, шаг упадёт с сообщением «в seed нет группы dup-phone».

## 5. Откат: оба контакта и обе сделки вернулись, заметка — у оставшегося

Code: `apps/api/src/acceptance/crm-intake.acceptance.test.ts:782-806` · key lines: 788, 794, 801
```ts
      noteAfterMerge = await addNote(contactC, "Додано після об'єднання (тест).")
      const undone = await json<UndoResult>(await admin.api('POST', `/v1/merges/${mergeCD}/undo`))
      expect(undone.merge).toMatchObject({ id: mergeCD, undoneAt: expect.any(String) })

      expect(await contactRow(contactD)).toMatchObject({ merged_into_id: null, deleted_at: null })
      expect(await dealRow(dealD)).toMatchObject({
        merged_into_id: null,
        status: 'open',
        primary_contact_id: contactD,
      })
      expect(await openDealsOf(contactC)).toEqual([dealC])
      expect(await openDealsOf(contactD)).toEqual([dealD])
      expect((await admin.api('GET', `/v1/contacts/${contactD}`)).status).toBe(200)
      expect((await admin.api('GET', `/v1/deals/${dealD}`)).status).toBe(200)
      const note = await h.owner
        .selectFrom('note')
        .select('contact_id')
        .where('id', '=', noteAfterMerge)
        .executeTakeFirstOrThrow()
      expect(note.contact_id).toBe(contactC)
      expect(
        await eventsWith('deal.unmerged', { deal_id: dealC, merged_deal_id: dealD }),
      ).toHaveLength(1)
      expect(
        await eventsWith('contact.unmerged', { contact_id: contactC, merged_contact_id: contactD }),
```
- Что делает: после слияния с конфликтующими сделками (шаг 8) добавляет заметку оставшемуся и откатывает слияние. Затем проверяет, что второй контакт снова не скрыт, его сделка открыта, у неё снова его контакт и она не скрыта, у каждого контакта ровно одна открытая сделка. Заметка остаётся у оставшегося, события `deal.unmerged` и `contact.unmerged` есть.
- Почему здесь: шаг 9 сценария; проверка «если откат не возвращает сделки, шаг 9 красный» — пункт Done when.
- Без него: откат слияния контактов, который забывает вложенное слияние сделок (ADR 0005, тикет 04), оставил бы сделку второго контакта скрытой.
- Требование: [Done when](../issues/11-acceptance-e2e.md#done-when)
- Риски и пробелы test-ов: отказы отката (`409`) здесь не проверяются — это тесты тикетов 01, 02 и 04.

## 6. «Провести заново»: каждая строка проведена ещё раз, ничего не прибавилось

Code: `apps/api/src/acceptance/crm-intake.acceptance.test.ts:812-839` · key lines: 816, 832, 834
```ts
  it(
    '10. администратор «провести заново вхідні з моменту» до шага 2 — регистраций, сделок и контактов не прибавилось; в журнале строки «проведено заново»',
    async () => {
      const before = await totals()
      const originals = (await journal()).filter(
        (r) => r.replayOf === null && r.receivedAt >= sinceStep2,
      )
      expect(originals.length).toBeGreaterThan(0)

      const queued = await json<InboundReplayQueued>(
        await admin.api('POST', '/v1/inbound/replay', { body: { since: sinceStep2 } }),
        202,
      )
      expect(queued.since).toBe(sinceStep2)
      await until(async () => {
        const status = await json<InboundReplayStatus>(await admin.api('GET', '/v1/inbound/replay'))
        expect(status.latest).toMatchObject({ since: sinceStep2, failed: false })
        expect(status.latest?.finishedAt).not.toBeNull()
      }, 60_000)

      expect(await totals()).toEqual(before)
      const replayed = (await journal()).filter((r) => r.replayOf !== null)
      expect(replayed.map((r) => r.replayOf).sort()).toEqual(originals.map((r) => r.id).sort())
      for (const row of replayed) expect(['repeat', 'unmatched']).toContain(row.outcome)
      expect(await openDealsOf(contactA)).toEqual([dealA])
    },
    SLOW,
  )
```
- Что делает: запускает «провести заново» с момента до шага 2 и ждёт итога фоновой задачи. Число записей не меняется. Каждая строка журнала источника с этого момента получает ровно одну строку «проведено заново», и её итог — повтор, а у просмотра незнакомого телефона — «без регистрации».
- Почему здесь: шаг 10 сценария приёмки.
- Без него: «провести заново» после восстановления базы могло бы задвоить регистрации, сделки или контакты, и сценарий этого не увидел бы.
- Требование: [Что сделать](../issues/11-acceptance-e2e.md#что-сделать)
- Риски и пробелы test-ов: восстановление после настоящего отката базы (часть записей пропала) — тест тикета 06 (`journal.test.ts`).

## 7. Экран: окно слияния предлагает объединить и сделки

Code: `e2e/crm-intake-acceptance.spec.ts:223-234` · key lines: 228, 233
```ts
      await page.goto(`/p/alpi/contacts/${c.contact_id}`)
      await page.getByRole('button', { name: "Об'єднати з…" }).click()
      const dialog = page.getByRole('dialog', { name: "Об'єднати контакти" })
      await dialog.getByRole('combobox', { name: "З яким контактом об'єднати" }).fill(dPerson.name)
      await dialog.getByRole('option', { name: new RegExp(dPerson.name) }).click()
      const pairs = dialog.getByRole('region', { name: "Угоди, які теж буде об'єднано" })
      await expect(pairs).toContainText(`Воронка «${PIPELINE}»`)
      await expect(
        pairs.getByRole('button', { name: `Поміняти угоди у воронці «${PIPELINE}»` }),
      ).toBeVisible()
      await dialog.getByRole('button', { name: "Об'єднати", exact: true }).click()
      await expect(page.getByRole('dialog')).toHaveCount(0)
```
- Что делает: в карточке контакта «Об'єднати з…» находит второй контакт поиском. Окно показывает блок «Угоди, які теж буде об'єднано» с воронкой ALPI и кнопкой «Поміняти», после «Об'єднати» окно закрывается. Дальше тест откатывает слияние кнопкой «Скасувати об'єднання» в той же карточке.
- Почему здесь: тикет перечисляет экраны прогона Playwright: «окно с конфликтующими сделками и откат (шаги 8–9)».
- Без него: окно, которое не показывает конфликтующие сделки, проходило бы автотест API: API слияния от экрана не зависит.
- Требование: [Что сделать](../issues/11-acceptance-e2e.md#что-сделать)
- Риски и пробелы test-ов: прогон на 375 px не входит.

## 8. Проект Playwright `crm-intake`: свой стенд, свой запуск в `pnpm e2e`

Code: `playwright.config.ts:54-61` · key lines: 58, 59
```ts
    {
      // Экраны сценария приёмки crm-intake (тикет crm-intake/11): источник и ключ, журнал
      // источника, регистрации в карточке, «Дублі», слияние с конфликтующими сделками и откат.
      // Свой стенд и своя база, тестовый источник — в самом файле.
      name: 'crm-intake',
      testMatch: 'crm-intake-acceptance.spec.ts',
      use: { viewport: { width: 1440, height: 900 } },
    },
```
- Что делает: включает `e2e/crm-intake-acceptance.spec.ts` в `pnpm e2e` и в задание CI отдельным проектом. Стенд spec поднимает сам, со своей базой, как у проекта `crm-api`.
- Почему здесь: тикет называет `playwright.config.ts` в разделе файлов — «новый проект Playwright `crm-intake` для прогона экранов: свой стенд и своя база, как у проекта `crm-api`». Каждый проект config задаёт свой `testMatch`, поэтому файл, не названный ни одним проектом, не запускается.
- Без него: spec лежал бы в `e2e/`, но `pnpm e2e` и CI его не запускали бы, и пункт 2 Done when нечем было бы доказать.
- Требование: [Done when](../issues/11-acceptance-e2e.md#done-when)
- Риски и пробелы test-ов: проект ни от кого не зависит (`dependencies` нет), поэтому порядок запуска проектов на него не влияет.

## 9. Что сознательно не меняли

Код приложения не менялся. Описание OpenAPI поля регистрации `phoneRaw` («как прислан, если не разобран») расходится с приёмом, который хранит присланную запись всегда. Это отмечено в «Результате» тикета, поведение не трогали.

## 10. Как проверено

`pnpm vitest run apps/api/src/acceptance/crm-intake.acceptance.test.ts` — exit 0, 11 шагов. Два мутанта — exit 1: без возврата повтора `event_id` красный шаг 3, а следом и 10; без отката вложенных слияний сделок красный шаг 9. `pnpm e2e` — exit 0, 26 тестов всех проектов, из них 5 — проекта `crm-intake`. `pnpm verify` — exit 0. `gate fast` — exit 0.

## Проверить себя

1. Почему группа шага 7 берётся из seed, а не создаётся в тесте?
   - Ответ: API не даёт создать второй контакт с тем же телефоном, а seed пишет такую пару напрямую. Сделку, регистрацию и заметку второму контакту тест добавляет сам, иначе переносить было бы нечего.
   - Строки: `apps/api/src/acceptance/crm-intake.acceptance.test.ts:666-691`
2. Чем шаг 10 доказывает, что «провести заново» прошло все запросы, а не часть?
   - Ответ: id исходных строк журнала с момента T совпадают со ссылками `replayOf` строк «проведено заново» — по одной на каждую.
   - Строки: `apps/api/src/acceptance/crm-intake.acceptance.test.ts:812-839`
3. Почему тестовый источник ходит по HTTP, а не через `app.request`?
   - Ответ: так он ведёт себя как n8n — сетевой запрос с одним заголовком ключа. И тот же модуль работает в e2e через прокси стенда.
   - Строки: `apps/api/src/acceptance/intake-source.ts:47-61`

## 11. Что нашёл review и что осталось

> VERIFIED; debt: строки evidence пунктов 1, 3 и первая строка пункта 6 Done when в .scratch/crm-intake/issues/11-acceptance-e2e.md ссылаются на c84070b, которого после rebase нет в ветке (код тот же, что в 5370027)
> Noted: [low] debt: хеш c84070b в evidence пунктов 1, 3, 6 — заменить на 5370027
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 97072
> could not verify: pnpm e2e локально не перезапускался на ac72ccf — опора на лог CI-запуска 46776479685 (26 passed, 5 [crm-intake])
