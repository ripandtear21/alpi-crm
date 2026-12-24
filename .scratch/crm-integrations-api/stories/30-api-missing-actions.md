# Code story — crm-integrations-api 30: API: действия, которых не хватает внешним сервисам

Kind: pr · Epic: crm-integrations-api · Ticket: 30 · PR: - · Language: ru

## 1. Что было не так

Автоматика живёт во внешних сервисах, но ключ API не мог приложить файл, добавить участника сделки, убрать ошибочную запись в корзину и вернуть её, создать допродажу. Эти маршруты отвечали ключу `403`.

Открыть маршрут мало: у файла и у отметки корзины автором мог быть только человек, повтор загрузки создавал второй файл, а «Скасувати зміни ключа» таких изменений не знала.

Общий поиск, справочники и `acceptsNewDeals` вынесены в тикет crm-integrations-api/31.
- Требование: [Что сделать](../issues/30-api-missing-actions.md#что-сделать)

## 2. Автор файла — человек или ключ, ровно один

Code: `packages/db/migrations/0086_file_api_key_author.ts:22-29` · key lines: 25, 26, 27, 28
```ts
  await sql`
    alter table file
      alter column author_id drop not null,
      add column author_api_key_id uuid,
      add constraint file_author_api_key_fkey foreign key (project_id, author_api_key_id)
        references api_key (project_id, id),
      add constraint file_one_author check (num_nonnulls(author_id, author_api_key_id) = 1)
  `.execute(db)
```

- Что делает: у файла появляется второй возможный автор — ключ того же проекта. База не примет файл с двумя авторами или без автора. Прежние файлы не меняются.
- Почему здесь: тикет называет `packages/db/migrations/` и причину: `file.author_id` обязателен и указывает на человека.
- Без него: файл ключа пришлось бы записать на какого-то человека, или вставка упала бы.
- Требование: [Что сделать, п. 1](../issues/30-api-missing-actions.md#что-сделать)
- Риски и пробелы test-ов: откат миграции отказывает, пока есть файлы ключей, — другого автора у них нет. Тест идёт вперёд и назад на выдуманных файлах, на копии рабочей базы не проверялось.

## 3. Ключ убирает файл в корзину, а не стирает

Code: `apps/api/src/files/files.ts:424-439` · key lines: 425, 431, 432, 434
```ts
  const { entity, file } = found.value
  if (!entityCan(c, type, ownedBy(c, file) ? 'edit' : 'delete')) {
    return refuse(403, 'PERMISSION_DENIED')
  }
  const writable = await entityFor(c, type, entity.id, 'write')
  if (!writable.ok) return writable
  const actor = c.get('actor')
  if (actor.type === 'api_key') {
    const deletedAt = await trashAttached(c.get('db'), 'file', file.id, requestAuthor(actor))
    if (!deletedAt) return refuse(404, 'FILE_NOT_FOUND')
    await recordTrash(c, file.id, null, deletedAt)
    return ok(null)
  }
  await c.get('db').deleteFrom('file').where('id', '=', file.id).execute()
  deleteContentAfterCommit(c.get('db'), storage, file)
  return ok(null)
```

- Что делает: право то же, что у человека: свой файл — «изменять» запись, чужой — «удалять». Дальше пути расходятся: файл, убранный ключом, остаётся в корзине вместе с содержимым, человек по-прежнему стирает сразу.
- Почему здесь: тикет называет `apps/api/src/files/` и требует от ключа «убрать в корзину, вернуть» и отмену этого действия.
- Без него: содержимое стиралось бы вместе со строкой, и отмена не могла бы вернуть файл.
- Требование: [Что сделать, п. 1 и 9](../issues/30-api-missing-actions.md#что-сделать)
- Риски и пробелы test-ов: одна и та же кнопка у человека и у ключа ведёт себя по-разному. Это решение исполнителя, владелец его не подтверждал.

## 4. Повтор загрузки не создаёт второй файл

Code: `apps/api/src/http/idempotency.ts:264-281` · key lines: 265, 266, 278
```ts
    const uploaded = uploadHash(c)
    if (res.status < 200 || res.status >= 500 || (upload && uploaded === undefined)) {
      await db.deleteFrom('idempotency_record').where('id', '=', claimed).execute()
      return
    }
    const body = await res.clone().text()
    const omitted = notReplayed.get(c)
    await db
      .updateTable('idempotency_record')
      .set({
        response_status: res.status,
        response_content_type: res.headers.get('content-type'),
        response_body: omitted ? withoutFields(body, omitted) : body,
        author_access: access && res.status < 400 ? describeAccess(access) : null,
        ...(uploaded === undefined ? {} : { fingerprint: fingerprintOf(uploaded) }),
      })
      .where('id', '=', claimed)
      .execute()
```

- Что делает: файл идёт в хранилище потоком, поэтому его хэш известен только в конце. Тогда отпечаток запроса и дописывается. Повтор с тем же файлом получает прежний ответ, с другим — `422`.
- Почему здесь: правило `Idempotency-Key` для остальных запросов уже живёт в этом файле; тикет требует того же правила.
- Без него: внешний сервис, не дождавшийся ответа, повторил бы загрузку и получил два файла.
- Требование: [Что сделать, п. 8](../issues/30-api-missing-actions.md#что-сделать)
- Риски и пробелы test-ов: отказ, случившийся до чтения файла, не запоминается (строка 266): сравнить повтор не с чем. Правило действует и для загрузки по сессии с этим заголовком.

## 5. Контакт со сделками ключ удаляет только с явным выбором

Code: `apps/api/src/contacts/contacts.ts:1307-1317` · key lines: 1309, 1310, 1313
```ts
function readDealsDecision(c: Ctx): Result<DealsDecision | null> {
  const confirm = c.req.query('confirm')
  if (c.get('apiKey') && confirm !== undefined && c.req.query('deals') === undefined) {
    return refuse(400, 'INVALID_CONTACT', { path: 'deals' })
  }
  const deals = c.req.query('deals') ?? (confirm === undefined ? undefined : 'trash')
  if (deals === undefined) return ok(null)
  if (deals === 'keep') return ok({ deals })
  if (deals !== 'trash') return refuse(400, 'INVALID_CONTACT', { path: 'deals' })
  return ok({ deals, ids: (confirm ?? '').split(',').filter((dealId) => dealId !== '') })
}
```

- Что делает: ключ обязан сказать `deals=keep` или `deals=trash`. Один `confirm` для него — `400`. Запрос без выбора у контакта с открытыми сделками получает отказ со списком сделок.
- Почему здесь: тикет требует явного параметра. Краткая форма `confirm` осталась для окна удаления на экране.
- Без него: ключ по старой форме запроса убрал бы сделки вместе с контактом, не сказав об этом прямо.
- Требование: [Что сделать, п. 3](../issues/30-api-missing-actions.md#что-сделать)
- Риски и пробелы test-ов: не записано

## 6. Отмена возвращает контакт раньше его сделки

Code: `apps/api/src/history/undo/engine.ts:373-386` · key lines: 377, 379, 382, 386
```ts
  for (const type of new Set(refs.map((ref) => ref.entityType))) {
    const ids = refs.filter((ref) => ref.entityType === type).map((ref) => ref.entityId)
    const units =
      (await registry.get(type)?.units?.(trx, ids, operationIds)) ?? ids.map((id) => [id])
    const returning =
      type === 'contact' || type === 'organization'
        ? await returningFromTrash(trx, type, ids, operationIds)
        : new Set<string>()
    for (const unit of units) {
      const place = unit.some((id) => returning.has(id)) ? first : ordered
      place.push(...unit.map((entityId) => ({ entityType: type, entityId })))
    }
  }
  return [...first, ...ordered]
```

- Что делает: контакты и организации, которые отмена вернёт из корзины, ставит в начало очереди. Остальной порядок прежний.
- Почему здесь: порядок записей для любой отмены считается в этой функции. Тикет требует, чтобы отмена умела корзину и возврат.
- Без него: ключ убрал сделку, потом её контакт. Отмена дошла бы до сделки первой и отказала: её контакт ещё в корзине.
- Требование: [Что сделать, п. 9](../issues/30-api-missing-actions.md#что-сделать)
- Риски и пробелы test-ов: порядок общий для всех видов отмены, не только для ключа. Прежние тесты отмены прошли без правки ожиданий, кроме списка полей, которые отмена умеет: в нём появились участники.

## 7. Участники и основной контакт проверяются вместе

Code: `apps/api/src/history/key-undo/deal-people.ts:140-150` · key lines: 147, 148, 149
```ts
function refusalOf(
  field: PeopleField,
  now: People,
  after: People,
  allowed: ReadonlySet<string>,
): string | null {
  const only = field === 'primaryContactId' ? { participants: [] } : { primaryContactId: null }
  if (comers(now, { ...after, ...only }).some((id) => !allowed.has(id))) return 'CONTACT_NOT_FOUND'
  if (!after.participants.some((p) => p.contactId === after.primaryContactId)) return null
  return field === 'primaryContactId' ? 'CONTACT_IS_PARTICIPANT' : 'CONTACT_IS_PRIMARY'
}
```

- Что делает: решает, можно ли вернуть прежних участников или прежний основной контакт. Нельзя, если контакт сейчас в корзине или недоступен отменяющему, а также если один человек стал бы и основным, и участником.
- Почему здесь: `history/key-undo/` назван в тикете. Ключ мог сделать участника основным одним запросом, и это два поля одной записи.
- Без него: отмена вернула бы в сделку удалённый контакт или контакт, которого отменяющий не видит.
- Требование: [Что сделать, п. 2 и 9](../issues/30-api-missing-actions.md#что-сделать)
- Риски и пробелы test-ов: предпросмотр показывает участников числом и ролями, без имён.

## 8. Перенесённый номер не пропадает у обоих контактов

Code: `apps/api/src/history/key-undo/contact-keys.ts:348-353` · key lines: 351, 352
```ts
    const keeps = (id: string, slot: string): boolean => {
      const draft = drafts.get(id)
      const back = draft?.back.get(slot.slice(0, slot.indexOf(':')) as KeyField)
      if (back) return back.has(slot)
      return draft?.leaves === undefined && (holders.get(slot)?.has(id) ?? false)
    }
```

- Что делает: решает, останется ли телефон или email у контакта после отмены. Контакт, которого отмена сама вернёт из корзины, считается хозяином номера, а тот, кого она в корзину кладёт, — нет.
- Почему здесь: `history/key-undo/` назван в тикете. Перенос номера между контактами решает эта же часть.
- Без него: ключ перенёс телефон с одного контакта на другой и убрал второй, а первый потом правил человек. Отмена вернула бы второй контакт уже без номера, и его не было бы ни у кого.
- Требование: [Что сделать, п. 9](../issues/30-api-missing-actions.md#что-сделать)
- Риски и пробелы test-ов: случай проверен отдельно для телефона и для email. Номер, который был и у третьего контакта, проверяют прежние тесты.

## 9. Товар ключа уходит из сделки раньше её возврата

Code: `apps/api/src/history/key-undo/parts.ts:342-365` · key lines: 349, 355, 360
```ts
  async settle(trx, plans, operationIds) {
    const ids = plans.flatMap((p) => (p.action.kind === 'trash' ? [p.ref.entityId] : []))
    if (ids.length === 0) return [...plans]
    const lines = await lineRows(trx, ids)
      .innerJoin('deal', 'deal.id', 'deal_product.deal_id')
      .where('deal.deleted_at', 'is not', null)
      .execute()
    const own = await trashedByOperations(
      trx,
      'deal',
      lines.map((line) => line.deal_id),
      operationIds,
    )
    const closed = new Set(lines.flatMap((line) => (own.has(line.deal_id) ? [] : [line.id])))
    return plans.map((plan) =>
      closed.has(plan.ref.entityId)
        ? {
            ref: plan.ref,
            items: [skipWhole(plan.ref, 'TRASHED_AFTER')],
            action: { kind: 'none' },
          }
        : plan,
    )
  },
```

- Что делает: сделку убрали сами отменяемые запросы ключа — его товар уходит из неё ещё в корзине. Убрал кто-то другой — строка остаётся, и предпросмотр говорит то же.
- Почему здесь: у каждого вида записи своя часть отмены, строки товаров — эта.
- Без него: ключ добавил товар в сделку и убрал её. Отмена получала отказ на строке, потом возвращала сделку с товаром ключа и изменённой суммой, а повторить отмену нельзя.
- Требование: [Что сделать, п. 9](../issues/30-api-missing-actions.md#что-сделать)
- Риски и пробелы test-ов: сделка с сотнями строк не проверялась на скорость.

## 10. В корзину запись уходит после своих полей

Code: `apps/api/src/history/undo/registry.ts:372-384` · key lines: 373, 374, 378
```ts
  if (parts.some((part) => part.revert)) {
    const returning = [...parts].sort((a, b) => Number(!a.beforeBase) - Number(!b.beforeBase))
    const leaving = [...returning].sort((a, b) => Number(!!a.states) - Number(!!b.states))
    handler.revert = async (trx, id, values, ctx, pending) => {
      const unknown = values.find((v) => !ownerOf(v.field))
      if (unknown) throw new Error(`откат «${type}»: поле ${unknown.field} без обработчика`)
      const leaves = values.some((v) => v.field === 'deletedAt' && v.value !== null)
      for (const part of leaves ? leaving : returning) {
        const own = values.filter((v) => ownerOf(v.field) === part)
        if (own.length > 0) await part.revert?.(trx, id, own, ctx, pending)
      }
    }
  }
```

- Что делает: порядок частей отмены зависит от того, куда идёт запись. Возвращается из корзины — сначала корзина, потом поля. Уходит в корзину — сначала поля.
- Почему здесь: порядок частей записи задаёт реестр отмены. До этой правки корзина всегда шла первой.
- Без него: ключ вернул контакт из корзины и отдал ему чужой номер. Отмена убирала контакт, не могла забрать у него номер, и он оставался у обоих. Касается только телефонов и email: название и имя отмена возвращала и раньше.
- Требование: [Что сделать, п. 9](../issues/30-api-missing-actions.md#что-сделать)
- Риски и пробелы test-ов: ключ вернул контакт, сменил номер и сам снова убрал — номер остаётся от ключа, отчёт об этом говорит.

## 11. Что сознательно не меняли

- Человек стирает файл сразу, как раньше.
- Ключу по-прежнему закрыты окончательное удаление, очистка и список корзины, люди, роли, ключи, адреса событий, объединение и массовые действия.
- Права ролей, изоляция проектов, скрытые группы полей, режим зеркала и предел частоты запросов.
- Синхронизация с Pipedrive: запись, убранная ключом, ведёт себя как убранная человеком.

## 12. Как проверено

- Тесты затронутых модулей — по одному файлу, у каждого exit 0. Полный `pnpm test` локально не запускался, его выполняет CI.
- Новые файлы тестов: `files/api-key.test.ts`, `trash/api-key.test.ts`, `history/key-undo/actions.test.ts`, `packages/db/src/file-api-key-author.test.ts`.
- Мутанты своих правил: 8 мест сломано по одному, на каждое тест стал красным. Разделы 8, 9 и 10 проверены иначе: их тесты написаны до исправления и на прежнем коде падали.
- `gate fast` — exit 0, до правки раздела 10. Она локально не запускалась: её проверяет CI этого PR.
- Снимки на тестовом стенде с выдуманными данными: `evidence/30-file-*.png` (390 и 1440 px, обе темы), `evidence/30-trash-1440-*.png`.

## Проверить себя

1. Почему ключ убирает файл в корзину, хотя человек с теми же правами стирает его сразу?
   - Ответ: изменение ключа должно отменяться, а стёртое содержимое вернуть неоткуда.
   - Строки: `apps/api/src/files/files.ts:431-438`
2. Сервис прислал файл с `Idempotency-Key` и получил отказ до чтения файла. Что будет, если повторить запрос с тем же значением и исправить его?
   - Ответ: он выполнится как новый: отпечатка файла нет, и запись о первом запросе удалена.
   - Строки: `apps/api/src/http/idempotency.ts:264-268`
3. Ключ убрал сделку, а потом её контакт. Почему нельзя отменять в обычном порядке записей?
   - Ответ: сделка не возвращается, пока её контакт в корзине, поэтому возвращаемые контакты идут первыми.
   - Строки: `apps/api/src/history/undo/engine.ts:377-386`

## 13. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка e525c6a9: отмена сначала возвращает прежние поля, потом убирает запись в корзину, поэтому номер остаётся только у прежнего хозяина. Новые тесты без исправления падают (6 красных), с ним проходят.
> Act on: none
> CI: прогон 51632917156 на 78049c8d — зелёный.
>
> Could not verify: правка телефона человеком между планом и записью отмены; обрыв обработчика посередине порции — ожидается полный откат порции
> Consider: `apps/web/src/locales/ru/history.json:126`, `uk/history.json:126` — отказ по телефону контакта, который сам лежит в корзине, назван «прежний контакт удалён или недоступен»: нужен отдельный текст
> Noted: `apps/api/src/history/key-undo/contact-keys.ts:271` — ключ вернул контакт, перенёс ему номер и снова убрал: после отмены номер останется и у контакта в корзине, отчёт об этом говорит
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 267941

Code: `apps/web/src/locales/ru/history.json:126-126` · key lines: 126

```json
      "CONTACT_NOT_FOUND": "прежний контакт удалён или недоступен",
```

Code: `apps/api/src/history/key-undo/contact-keys.ts:271-271` · key lines: 271

```ts
      return unwritable.has(id) ? { refusal: 'CONTACT_NOT_FOUND' } : {}
```
