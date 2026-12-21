# Code story — crm-integrations-api 14: Приёмка эпика «API для интеграций»: сценарий ключом API автотестом и руками владельца

Kind: pr · Epic: crm-integrations-api · Ticket: 14 · PR: - · Language: ru

## 1. Что было не так

У каждого маршрута эпика есть свои тесты, но сценарий сервиса целиком — поля, товары, регистрации, сделка по телефону, метки, заметки, фильтр — не проверял никто. Не было и общей проверки, что ключ второго проекта ничего из этого не видит и не меняет.
- Требование: [Что сделать](../issues/14-acceptance.md#что-сделать), [Приёмка владельцем](../spec.md#приёмка-владельцем)

## 2. Время прихода регистрации тест задаёт сам

Code: `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts:255-260` · key lines: 258
```ts
    const { registration_id: id, contact_id: contact, deal_id: deal } = accepted
    if (id === null || contact === null || deal === null) throw new Error('регистрация не принята')
    // Время прихода — начало транзакции приёма, снаружи его не задать.
    await sql`update registration set created_at = ${at} where id = ${id}`.execute(h.owner)
    return { id, contact, deal }
  }
```

- Что делает: регистрацию присылает источник настоящим приёмом, а время прихода служебное подключение ставит на заданный момент 2026-12-01 или ровно на конец периода.
- Почему здесь: файл назван в тикете. Сценарий spec берёт сутки 2026-12-01, а приём пишет текущее время.
- Без него: пункт 3 зависел бы от дня запуска, а границы периода было бы нечем проверить.
- Требование: [Приёмка владельцем, п. 3](../spec.md#приёмка-владельцем)
- Риски и пробелы test-ов: сам момент прихода, который ставит приём, здесь не проверяется — это тесты приёма.

## 3. Контакт в корзине: сначала сделку передают другому

Code: `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts:494-512` · key lines: 499, 501, 508
```ts
    const heir = await json<{ id: string }>(
      await key.api('POST', '/v1/contacts', { body: { firstName: 'Платник' } }),
      201,
    )
    await json(
      await session(alpi).api('PUT', `/v1/deals/${maria.deal}`, { primaryContactId: heir.id }),
    )
    const trashed = await session(alpi).api('DELETE', `/v1/contacts/${maria.contact}`)
    expect(trashed.status, await trashed.text()).toBe(204)

    const res = await key.api('GET', `${PERIOD}&limit=50`)
    const text = await res.text()
    expect(res.status, text).toBe(200)
    expect(JSON.parse(text)).toEqual({
      data: [...all.data.slice(0, 2), closed(open)],
      next_cursor: null,
    })
    for (const secret of [MARIA.phone, MARIA.email]) expect(text).not.toContain(secret)
    expect(await json(await key.api('GET', byId))).toEqual(closed(open))
```

- Что делает: сделка получает другой основной контакт, прежний уходит в корзину. Регистрация остаётся в выдаче, но девять полей с персональными данными пусты, остальные прежние.
- Почему здесь: проверку добавляет тикет 16, он в `Blocked by` приёмки.
- Без него: удалённый человек снова попадал бы в выгрузку сервиса, и сценарий этого не заметил бы.
- Требование: [Регистрации: персональные данные контакта из корзины закрыты](../issues/16-registrations-trashed-contact.md#что-сделать)
- Риски и пробелы test-ов: имя остаётся в `dealTitle` — приём называет сделку по имени контакта. Это записано в «Результате» тикета 16, тест его не запрещает.

## 4. Ключ второго проекта: отказ и неизменные данные

Code: `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts:793-809` · key lines: 794, 808, 809
```ts
      for (const [method, path, code, body] of refusals) {
        const res = await ask(method, path, body === undefined ? {} : { body })
        expect({
          method,
          path,
          status: res.status,
          ...problemFields(res.body, res.status),
        }).toEqual({ method, path, status: 404, code })
      }
      // Проект — у ключа: заголовок с проектом ALPI доступа не даёт.
      const header = await ask('GET', '/v1/products', { project: alpi.project })
      expect({ status: header.status, body: problemFields(header.body, 403) }).toEqual(
        refused(403, 'PROJECT_FORBIDDEN'),
      )

      expect(await snapshot(alpi.project)).toEqual(before)
      expect(await ownState()).toEqual(ownBefore)
```

- Что делает: проходит чтение и запись по чужим id, каждый ответ — 404 с кодом несуществующей записи. `ask` проверяет, что в ответе нет ни одного id ALPI. В конце сравнивает строки обоих проектов во всех таблицах с `project_id`.
- Почему здесь: пункт 9 сценария и отдельный пункт «Done when».
- Без него: отказ с верным кодом мог бы скрыть запись, которая всё же прошла.
- Требование: [Done when, изоляция](../issues/14-acceptance.md#done-when), [Приёмка владельцем, п. 9](../spec.md#приёмка-владельцем)
- Риски и пробелы test-ов: список маршрутов написан вручную; новый маршрут сам в него не попадёт. Снятую RLS одной таблицы тест видит не всегда: у части запросов есть второе условие, список — в «Результате».

## 5. Что сознательно не меняли

- Код приложения и `spec.md`. Где сценарий расходится с кодом (фильтр без группы `and`, удаление контакта вместе со сделкой), тест следует коду, расхождения — в «Результате» тикета.
- Данных `pnpm seed` нет: они считаются от текущего времени, и тест зависел бы от дня запуска.
- Ручной проход владельца открыт. Чем seed отличается от сценария, перечислено в «Результате».

## 6. Как проверено

- `pnpm vitest run apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts` — exit 0, 10 тестов.
- Мутанты в копии дерева — exit 1: без действия `Idempotency-Key` падает пункт 2, без условия `deleted_at` — пункт 3, без проверки права на контакты — пункт 4, без RLS на товарах, сделках, контактах, фильтрах или группах полей — пункт 9.
- `gate fast` — exit 0.

## Проверить себя

1. Почему перед удалением контакта тест передаёт его сделку другому?
   - Ответ: вместе с контактом в корзину ушла бы и его сделка, а регистрации удалённых сделок список не отдаёт. Проверять пустые поля было бы не на чем.
   - Строки: `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts:494-502`
2. Зачем ключ «Франча» отправляет бронь ALPI с тем же `Idempotency-Key`?
   - Ответ: запрос совпадает слово в слово, и при общей для проектов памяти повторов чужой ключ получил бы сохранённый ответ со сделкой ALPI. Ожидается 404.
   - Строки: `apps/api/src/acceptance/crm-integrations-api.acceptance.test.ts:658-661`

## 7. Что нашёл review и что осталось

> VERIFIED
>
> Тикет crm-integrations-api/14, проверена голова 33c87409; голова PR 13c74a4e — слияние свежего main, добавились только документы.
> - Пункты 1–10 сценария проверены ключом API; сессия — только у администратора и менеджера, прямой SQL — для подготовки данных.
> - В пункте 9 есть все новые маршруты эпика, чтение и запись; проверка «данные прежние» падает при правке чужой строки.
> - Политики изоляции есть на всех семи таблицах, которые приёмка отдельно не ловит; их сторожит `project-isolation.test.ts`.
> - Расхождения со spec и уточнения для ручного прохода верны.
>
> Проверено: приёмка — 0 (10), в двух других часовых поясах — 0, gate fast — 0, story-check — 0; шесть мутантов кода красные.
>
> CI: прогон 50922076889 на 13c74a4e — зелёный.
>
> Could not verify: ручной проход на `pnpm seed`; другая дата запуска — вывод по коду.
> Consider: none
> Noted: `includeArchived=true` запрашивается без архивных записей, это проверяет `products/api-key.test.ts`; `registrations/openapi.ts:64` — описание `phoneRaw` неточно: поле заполняется всегда.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 173998
