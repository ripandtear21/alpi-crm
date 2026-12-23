# Code story — crm-deals 17: У клиента может быть несколько открытых сделок в одной воронке

Kind: pr · Epic: crm-deals · Ticket: 17 · PR: - · Language: ru

## 1. Что было не так

Уникальный индекс базы не пускал вторую открытую сделку контакта в воронке. API отвечал `409`, приём заявок и слияние контактов опирались на это правило, а синхронизация Pipedrive убирала лишнюю открытую сделку в архив CRM. Владелец решил иначе: у клиента может быть несколько открытых сделок, например о разных продуктах.
- Требование: [Что сделать](../issues/17-several-open-deals.md#что-сделать)

## 2. База: индекс обычный, последствия правила сняты

Code: `packages/db/migrations/0067_several_open_deals.ts:25-68` · key lines: 26, 29, 36, 40, 57
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`drop index deal_one_open_per_contact`.execute(db)
  await sql
    .raw(`
      create index deal_open_contact_idx
        on deal (project_id, pipeline_id, primary_contact_id) where ${OPEN_DEAL}
    `)
    .execute(db)

  await sql`
    with ended as (
      update pipedrive_issue set resolved_at = now()
        where code = 'OPEN_DEAL_CONFLICT' and resolved_at is null
        returning project_id, entity, pipedrive_id
    )
    update deal d set archived_at = null
      from ended i
        join external_link l on l.project_id = i.project_id and l.source = 'pipedrive'
          and l.entity_type = 'deal' and l.external_id = i.pipedrive_id
        join project p on p.id = i.project_id and p.pipedrive_mirror
      where i.entity = 'deal' and d.project_id = l.project_id and d.id::text = l.entity_id
        and d.status = 'open' and d.archived_at is not null and d.deleted_at is null
        and d.merged_into_id is null
        and not exists (
          select 1 from pipedrive_issue other
            where other.entity = 'deal' and other.pipedrive_id = i.pipedrive_id
              and (other.project_id = i.project_id or other.project_id is null)
              and other.code <> 'OPEN_DEAL_CONFLICT' and other.blocking
              and other.resolved_at is null
        )
  `.execute(db)

  await sql`delete from duplicate_pair where entity_type = 'deal'`.execute(db)
  // Имена ограничений 0029_duplicates дала база: на столбец и на таблицу.
  await sql`
    alter table duplicate_pair
      drop constraint duplicate_pair_check1,
      drop constraint duplicate_pair_reason_check,
      drop constraint duplicate_pair_entity_type_check,
      add constraint duplicate_pair_entity_type_check check (entity_type = 'contact'),
      add constraint duplicate_pair_reason_check
        check (reason in ('phone', 'email', 'mark', 'name_phone'))
  `.execute(db)
}
```
- Что делает: снимает уникальный индекс и ставит обычный с теми же столбцами и условием. Закрывает проблемы OPEN_DEAL_CONFLICT и возвращает из архива сделки, которые туда положила синхронизация, кроме сделок проекта вне зеркала и сделок с другой открытой блокирующей проблемой. Удаляет пары дублей-сделок.
- Почему здесь: пункты 1, 6 и 7 тикета. Возврат из архива тикет не называет: версия такой сделки в Pipedrive не меняется, и опрос её не перечитал бы.
- Без него: вторую открытую сделку отклоняла бы база, а убранные в архив сделки остались бы там, хотя в Pipedrive они открыты.
- Требование: [Что сделать](../issues/17-several-open-deals.md#что-сделать)
- Риски и пробелы test-ов: проверено на базе, собранной миграциями до 0067. На копии настоящих данных не проверялось.

## 3. Откат миграции: отказ вместо потери

Code: `packages/db/migrations/0067_several_open_deals.ts:71-84` · key lines: 72, 76, 80
```ts
  // Без записи в сделки до конца миграции: иначе пара могла бы появиться после проверки.
  await sql`lock table deal in share row exclusive mode`.execute(db)
  const { rows } = await sql<{ groups: number }>`
    select count(*)::int as groups from (
      select 1 from deal where ${sql.raw(OPEN_DEAL)}
        group by project_id, pipeline_id, primary_contact_id having count(*) > 1
    ) several
  `.execute(db)
  const groups = rows[0]?.groups ?? 0
  if (groups > 0) {
    throw new Error(
      `откат 0067_several_open_deals невозможен: у контактов по несколько открытых сделок в одной воронке (таких пар «контакт и воронка» — ${groups}). Сначала закройте, перенесите, архивируйте или объедините лишние сделки; данные не изменены.`,
    )
  }
```
- Что делает: запрещает запись в сделки до конца миграции, считает пары «контакт и воронка» с несколькими открытыми сделками. Есть хоть одна — отказывает с их числом.
- Почему здесь: пункт 1 тикета: откат данные не меняет и объясняет отказ.
- Без него: откат упал бы на создании уникального индекса с текстом базы, из которого не ясно, что делать.
- Требование: [Что сделать](../issues/17-several-open-deals.md#что-сделать)
- Риски и пробелы test-ов: убранные пары дублей-сделок откат не возвращает, их найдёт ночной проход прежнего кода.

## 4. Приём: контакт ищется ещё раз после ожидания

Code: `apps/api/src/intake/process.ts:130-149` · key lines: 135, 140, 142, 143, 146
```ts
async function lockMatched(
  trx: Kysely<Database>,
  found: ContactMatch,
  keys: ContactKeys,
): Promise<ContactRow | null> {
  await sql`savepoint intake_contact`.execute(trx)
  const row = await trx
    .selectFrom('contact')
    .selectAll()
    .where('id', '=', found.contactId)
    .forUpdate()
    .executeTakeFirst()
  const again = await findContactMatch(trx, keys)
  const same = again?.contactId === found.contactId && again.by === found.by
  await (same
    ? sql`release savepoint intake_contact`
    : sql`rollback to savepoint intake_contact`
  ).execute(trx)
  return same && row ? row : null
}
```
- Что делает: блокирует строку найденного контакта и повторяет поиск по тем же телефону и email. Нашёлся другой или никто — блокировка отпускается, и поиск идёт заново.
- Почему здесь: пункт 4 тикета: индекса больше нет, опора — блокировки. Слияние, отмена слияния, корзина и смена телефона держат строку контакта, а не ключ, который у него был.
- Без него: заявка, ждавшая смены телефона, легла бы прежнему контакту, а следующая — новому: сделок стало бы две.
- Требование: [Что сделать](../issues/17-several-open-deals.md#что-сделать)
- Риски и пробелы test-ов: контакты из Pipedrive пишутся без блокировки ключей: заявка в тот же миг может завести второй контакт. Так было и раньше, вне границ тикета.

## 5. Приём: одна функция выбирает сделку

Code: `apps/api/src/intake/process.ts:242-257` · key lines: 252, 253, 255
```ts
function lockOpenDeal(trx: Kysely<Database>, contactId: string, pipelineId: string) {
  return trx
    .selectFrom('deal')
    .select('id')
    .where('primary_contact_id', '=', contactId)
    .where('pipeline_id', '=', pipelineId)
    .where('status', '=', 'open')
    .where('archived_at', 'is', null)
    .where('deleted_at', 'is', null)
    .where('merged_into_id', 'is', null)
    .orderBy('updated_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .forUpdate()
    .executeTakeFirst()
}
```
- Что делает: берёт последнюю изменённую из открытых неархивных сделок контакта в воронке источника; время равное — с большим id. Сделка заблокирована до конца транзакции.
- Почему здесь: пункт 4 тикета: раньше бралась произвольная, а правило может измениться, поэтому место одно.
- Без него: при нескольких открытых заявка попадала бы в случайную сделку.
- Требование: [Что сделать](../issues/17-several-open-deals.md#что-сделать)
- Риски и пробелы test-ов: тесты: три порядка создания, равное время, сделку закрыли, пока заявка её ждала.

## 6. Слияние контактов: какие пары предложить

Code: `apps/api/src/merge/contacts.ts:258-289` · key lines: 261, 288
```ts
async function mergeableDeals(ctx: MergeContext, pair: MergePair): Promise<DealPair[]> {
  const rows = await ctx.db
    .selectFrom('deal as s')
    .innerJoin('deal as m', 'm.pipeline_id', 's.pipeline_id')
    .innerJoin('pipeline as p', 'p.id', 's.pipeline_id')
    .select([
      's.pipeline_id as pipelineId',
      'p.name as pipelineName',
      's.id as survivorDealId',
      'm.id as mergedDealId',
      's.owner_id as survivorOwnerId',
      'm.owner_id as mergedOwnerId',
    ])
    .where('s.primary_contact_id', '=', pair.survivorId)
    .where('m.primary_contact_id', '=', pair.mergedId)
    .where('s.status', '=', 'open')
    .where('m.status', '=', 'open')
    .where('s.archived_at', 'is', null)
    .where('m.archived_at', 'is', null)
    .where('s.deleted_at', 'is', null)
    .where('m.deleted_at', 'is', null)
    .where('s.merged_into_id', 'is', null)
    .where('m.merged_into_id', 'is', null)
    .orderBy('p.position')
    .orderBy('s.pipeline_id')
    .orderBy('s.created_at')
    .orderBy('s.id')
    .orderBy('m.created_at')
    .orderBy('m.id')
    .execute()
  return rows.filter((row) => dealsAllowed(ctx, [row.survivorOwnerId, row.mergedOwnerId]))
}
```
- Что делает: находит все сочетания открытых сделок двух контактов в одной воронке и оставляет те, где у пользователя есть право на обе.
- Почему здесь: пункт 5 тикета и условие «слияние не раскрывает чужих сделок».
- Без него: окно показало бы название и сумму чужой сделки.
- Требование: [Что сделать](../issues/17-several-open-deals.md#что-сделать)
- Риски и пробелы test-ов: много открытых сделок у обоих дадут длинный список сочетаний; предел не поставлен, в коде об этом есть пометка.

## 7. Слияние контактов: только выбранные пары

Code: `apps/api/src/merge/contacts.ts:309-326` · key lines: 315, 320, 321
```ts
function pairsRefusal(
  allowed: readonly DealPair[],
  chosen: readonly MergePair[],
): Refusal<MergeErrorCode> | null {
  const used = new Set<string>()
  for (const { survivorId, mergedId } of chosen) {
    const found = allowed.some(
      (pair) =>
        (pair.survivorDealId === survivorId && pair.mergedDealId === mergedId) ||
        (pair.survivorDealId === mergedId && pair.mergedDealId === survivorId),
    )
    if (!found || used.has(survivorId) || used.has(mergedId)) {
      return refuse(422, 'MERGE_DEAL_PAIR_INVALID', { dealId: survivorId })
    }
    used.add(survivorId).add(mergedId)
  }
  return null
}
```
- Что делает: пропускает пару из запроса, если она среди разрешённых и ни одна её сделка не занята другой парой. Направление выбирает пользователь. Проверка идёт дважды: до блокировки сделок и после неё.
- Почему здесь: пункт 5 тикета: по умолчанию обе сделки остаются открытыми, объединить можно по желанию.
- Без него: можно было бы объединить чужую сделку или одну сделку дважды.
- Требование: [Что сделать](../issues/17-several-open-deals.md#что-сделать)
- Риски и пробелы test-ов: на чужую и на несуществующую сделку ответ один. Тест на вторую проверку: сделку закрыли, архивировали, перенесли или отдали другому контакту, пока слияние ждало.

## 8. Pipedrive: при слиянии персон сделка переносится всегда

Code: `apps/api/src/pipedrive-sync/contacts.ts:831-840` · key lines: 838
```ts
async function moveContactRefs(
  trx: Transaction<Database>,
  loser: { id: string },
  winner: { id: string },
): Promise<void> {
  await trx
    .updateTable('deal')
    .set({ primary_contact_id: winner.id })
    .where('primary_contact_id', '=', loser.id)
    .execute()
```
- Что делает: переводит на контакт-победителя все сделки проигравшего. Прежнее условие «кроме открытой, если у победителя уже есть открытая» убрано.
- Почему здесь: пункт 7 тикета называет перенос.
- Без него: открытая сделка осталась бы на контакте в корзине до ночной сверки.
- Требование: [Что сделать](../issues/17-several-open-deals.md#что-сделать)
- Риски и пробелы test-ов: слияния, сделанные до тикета, по-прежнему лечит сверка. Проверено с поддельным Pipedrive.

## 9. Окно создания: подсказка из обычного списка

Code: `apps/web/src/routes/deals/open-deals-hint.tsx:26-35` · key lines: 30, 31
```tsx
export function openDealsPath(contactId: string, pipelineId: string): string {
  const query = new URLSearchParams({
    primary_contact: contactId,
    pipeline: pipelineId,
    status: 'open',
    sort: 'updatedAt:desc',
    limit: String(SHOWN),
  })
  return `/deals?${query}`
}
```
- Что делает: собирает запрос открытых сделок контакта в выбранной воронке, последние изменённые сверху. Окна «Нова угода» и допродажи показывают их ссылками и не мешают создать ещё одну.
- Почему здесь: пункт 3 тикета. Обычный список отдаёт только видимые пользователю сделки, отдельного запроса с другими правами нет.
- Без него: менеджер не узнал бы, что клиент уже в работе: отказа больше нет.
- Требование: [Что сделать](../issues/17-several-open-deals.md#что-сделать)
- Риски и пробелы test-ов: о скрытых сделках окно не говорит ничего, раньше отказ называл менеджера.

## 10. Повтор создания после потерянного ответа

Code: `apps/web/src/routes/deals/create-attempt.tsx:69-85` · key lines: 75, 79, 82
```tsx
  /** Ключ занят прошлой попыткой с другими полями: узнать её исход повтором как был. */
  private async afterReused(input: I, post: Post<I, R>, reused: unknown): Promise<R> {
    for (const earlier of this.sent.filter((item) => item !== input)) {
      const key = this.key
      let created: R
      try {
        created = await this.send(earlier, post)
      } catch (error) {
        if (isReused(error)) continue
        // Ключ сменился — прошлая попытка точно отклонена: уходят новые поля.
        if (this.key !== key) return this.send(input, post)
        throw error
      }
      throw new DealAlreadyCreatedError({ id: created.id, title: earlier.title })
    }
    throw reused
  }
```
- Что делает: окно шлёт Idempotency-Key, один на попытку. Поля после потерянного ответа изменили, и сервер ответил, что ключ занят, — окно повторяет прошлый запрос как был и узнаёт исход. Отклонён — уходят новые поля, создана — ссылка на неё.
- Почему здесь: находка полного ревью PR #457, записана в «Результате» тикета.
- Без него: второе нажатие после обрыва молча создало бы вторую сделку: раньше его останавливало снятое правило.
- Требование: [Что сделать](../issues/17-several-open-deals.md#что-сделать)
- Риски и пробелы test-ов: новое открытие окна — новый ключ, вторая сделка создаётся без вопросов, как решил владелец. Сервер в тестах окна подставной; сам ключ на сервере проверяют прежние тесты API.

## 11. Что сознательно не меняли

Порядок загрузки Pipedrive, досвязывание, состояние и сверка архива не тронуты: их правит PR #437. Прежние миграции, закрытые тикеты и истории не переписаны. Слияния, сделанные раньше, отменяет тот же код: запись слияния осталась прежней. Лид, превращённый в сделку, до второй ночной сверки открыт вместе с этой сделкой.

## 12. Как проверено

- `pnpm lint`, `pnpm typecheck` и быстрая проверка Harness (gate fast) — код выхода 0.
- Тесты затронутых модулей запускались по одному файлу, все с кодом 0. Одновременность в приёме настоящая: заявки идут по разным соединениям к настоящей базе, для нового и существующего контакта и для повтора.
- Восемнадцать правок по очереди убраны из кода, и каждый раз тесты краснели: блокировка ключей, повторный поиск контакта, порядок выбора сделки, права на пару, одна сделка в двух парах, отмена слияния контактов, отмена слияния сделок, отказ отката миграции, возврат сделок из архива и оба исключения из него, повторная проверка пар после блокировки, прежний ключ при повторе создания, показ уже созданной сделки, новый ключ после отказа, сохранённый отказ сервера.
- Снимки окон создания и слияния, 390 и 1440 px, украинский и русский: интерфейс настоящий, ответы API поддельные, тема только тёмная. Горизонтальной прокрутки нет.
- Не проверено здесь: полный набор тестов и e2e — их запускает CI; копия настоящих данных — не бралась.

## Проверить себя

1. Телефон забрали у контакта А и отдали контакту Б, пока заявка с этим телефоном ждала строку А. Куда она ляжет?
   - Ответ: контакту Б. После ожидания поиск идёт ещё раз, находит Б, блокировка А отпускается, и круг начинается с Б.
   - Строки: `apps/api/src/intake/process.ts:130-149`
2. Менеджер указал в запросе слияния чужую сделку. Что он узнает из ответа?
   - Ответ: ничего. Пары без права на обе сделки в список разрешённых не попадают, поэтому отказ тот же, что у сделки, которой нет.
   - Строки: `apps/api/src/merge/contacts.ts:309-326`
3. Почему миграция сама открывает сделки из архива, а не оставляет это сверке?
   - Ответ: в Pipedrive такая сделка не менялась. Опрос и сверка сравнивают версии, увидели бы ту же и пропустили её.
   - Строки: `packages/db/migrations/0067_several_open_deals.ts:25-68`

## 13. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Тикет crm-deals/17, проверена голова 7993410c. Находка прошлого круга закрыта: воспроизведение на настоящем API проходит, сохранённый отказ не запирает окно, вторая сделка из-за повтора не появляется.
>
> Act on: none
> CI: прогон 51404720675 на 7993410c — зелёный.
>
> Could not verify: миграция на копии настоящих данных; обрыв второй отправки проверен только по коду.
> Consider: none
> Noted: `apps/web/src/routes/deals/create-attempt.tsx:63` — от двух одновременных отправок окно защищает только блокировка кнопки; `fake-idempotency.ts:53` — подставной сервер не изображает ожидание первого запроса; `0067_several_open_deals.ts:36` и повтор через 24 часа — ограничения записаны в тикете.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 200269

Code: `apps/web/src/routes/deals/create-attempt.tsx:63-63` · key lines: 63

```tsx
      if (isReplayed(error)) return this.send(input, post)
```
