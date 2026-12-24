# Code story — crm-intake 17: Повторная заявка: уведомление ответственному; просмотры вебинара хранятся у клиента

Kind: pr · Epic: crm-intake · Ticket: 17 · PR: - · Language: ru

## 1. Что было не так

Клиент с открытой сделкой оставлял новую заявку, а ответственный об этом не узнавал. Просмотр вебинара без найденной заявки жил только строкой журнала входящих: через 30 дней факт терялся.
- Требование: [Что сделать](../issues/17-repeat-registration.md#что-сделать)

## 2. База: просмотр либо у клиента, либо ждёт

Code: `packages/db/migrations/0083_webinar_views_of_contact.ts:42-70` · key lines: 47, 54, 61, 62, 63, 67
```ts
    create table webinar_view (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      intake_source_id uuid not null,
      event_id text check (char_length(event_id) between 1 and 255),
      contact_id uuid,
      registration_id uuid,
      webinar text not null check (char_length(webinar) <= 2000),
      started_at timestamptz,
      finished_at timestamptz,
      minutes integer check (minutes between 0 and 100000),
      extra jsonb not null default '{}' check (jsonb_typeof(extra) = 'object'),
      phone text,
      dial_code text,
      email text,
      phone_key text,
      email_key text,
      created_at timestamptz not null default now(),
      constraint webinar_view_person_check check (
        case when contact_id is null
          then registration_id is null and num_nonnulls(phone_key, email_key) > 0
          else num_nonnulls(phone_key, email_key) = 0
        end
      ),
      foreign key (project_id, intake_source_id) references intake_source (project_id, id),
      foreign key (project_id, contact_id) references contact (project_id, id) on delete cascade,
      foreign key (project_id, registration_id) references registration (project_id, id)
        on delete set null (registration_id)
    )
```

- Что делает: каждый просмотр — отдельная строка. У ждущего обязан быть ключ поиска — номер или email, иначе его нечем найти. У просмотра клиента ключей нет, а телефон и email лежат, только если их нет у контакта. Контакт удалили — просмотры уходят с ним. Составные ссылки не дают связать записи разных проектов.
- Почему здесь: тикет требует отдельную таблицу с изоляцией проектов. Что просмотр либо ждёт, либо у клиента, проверяет база, а не только код.
- Без него: просмотр клиента мог бы остаться среди ждущих и уйти к другому человеку с тем же номером.
- Требование: [Что сделать](../issues/17-repeat-registration.md#что-сделать)
- Риски и пробелы test-ов: миграция проверена вперёд на базе с просмотрами, назад и ещё раз вперёд. Откат теряет все просмотры, кроме последнего у каждой заявки. Прежним слияниям миграция дописывает строки о просмотрах — в этом же файле, ниже фрагмента; тест отменяет такое слияние по шагам.

## 3. База: удалили человека — ушли и ждущие просмотры

Code: `packages/db/migrations/0083_webinar_views_of_contact.ts:133-161` · key lines: 135, 142, 143, 147
```ts
    create function contact_unlinked_views_purge() returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      delete from public.webinar_view v
        using public.contact_phone k
        where v.project_id = old.project_id and v.contact_id is null
          and k.contact_id = old.id and v.phone_key = k.phone_key
          and not exists (
            select from public.contact_phone o
            join public.contact c on c.id = o.contact_id
            where o.project_id = old.project_id and o.phone_key = k.phone_key
              and o.contact_id <> old.id
          );
      delete from public.webinar_view v
        using public.contact_email k
        where v.project_id = old.project_id and v.contact_id is null
          and k.contact_id = old.id and v.email_key = k.email
          and not exists (
            select from public.contact_email o
            join public.contact c on c.id = o.contact_id
            where o.project_id = old.project_id and o.email = k.email
              and o.contact_id <> old.id
          );
      return old;
    end
    $$
```

- Что делает: перед окончательным удалением контакта стирает ждущие просмотры с его номером или email. Если номер записан ещё у кого-то, просмотр остаётся.
- Почему здесь: тикет требует, чтобы удаление личных данных стирало просмотры, как другие записи контакта. Контакт стирают вручную, ночью и вместе с оставшимся после слияния; триггер один на все пути.
- Без него: телефон и email удалённого человека лежали бы в ждущем просмотре до года.
- Требование: [Что сделать](../issues/17-repeat-registration.md#что-сделать)
- Риски и пробелы test-ов: функция работает с правами владельца базы, поэтому проект она сравнивает сама; это проверено тестом и порчей.

## 4. Приём просмотра

Code: `apps/api/src/intake/webinar.ts:195-241` · key lines: 195, 197, 202, 203, 217, 225, 229
```ts
  if (!claimed) return repeated(trx, source, view.eventId)

  await lockContactKeys(
    author,
    view.phone === null ? [] : [view.phone],
    view.email === null ? [] : [view.email],
  )
  const registration = await findRegistration(trx, view)
  const contactId = registration?.contact_id ?? (await lockOwner(trx, view))
  const { id } = await trx
    .insertInto('webinar_view')
    .values({
      project_id: source.projectId,
      intake_source_id: source.id,
      event_id: view.eventId,
      contact_id: contactId,
      registration_id: registration?.id ?? null,
      webinar: view.webinar,
      started_at: view.startedAt,
      finished_at: view.finishedAt,
      minutes: view.minutes,
      extra: JSON.stringify(view.extra),
      ...(contactId === null
        ? {
            phone: view.sent.phone,
            dial_code: view.sent.dialCode,
            email: view.sent.email,
            phone_key: view.phone === null ? null : phoneLinkKey(view.phone),
            email_key: view.email,
          }
        : await missingKeys(trx, contactId, view.sent)),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await emitEvent(author, 'webinar.viewed', {
    webinar_view_id: id,
    contact_id: contactId,
    registration_id: registration?.id ?? null,
    deal_id: registration?.deal_id ?? null,
    source_id: source.id,
    webinar: view.webinar,
    started_at: view.startedAt,
    finished_at: view.finishedAt,
    minutes: view.minutes,
  })
  if (!registration) {
    return { outcome: 'unmatched', body: { registration_id: null, matched: false } }
```

- Что делает: повтор события заканчивается сразу. Дальше блокируются номер и email, ищется заявка, а без неё — клиент. Строка просмотра и событие пишутся в любом случае; ответ сервису прежний.
- Почему здесь: файл назван в тикете, порядок поиска заявки взят из crm-intake/15 и не менялся.
- Без него: просмотр без заявки терялся бы вместе с журналом. Без блокировки клиент, которого создают в ту же секунду, и его просмотр не увидели бы друг друга.
- Требование: [Что сделать](../issues/17-repeat-registration.md#что-сделать)
- Риски и пробелы test-ов: одновременный приход просмотра и клиента проверен тестом. Второго события при поздней привязке нет, это решение исполнителя.

## 5. Чей просмотр

Code: `apps/api/src/contacts/match.ts:210-227` · key lines: 215, 216, 218, 224, 226
```ts
export async function findViewOwner(
  db: Kysely<Database>,
  keys: { phone: string | null; email: string | null },
): Promise<string | null> {
  if (keys.phone !== null) {
    const { ids, sure } = await phoneOwners(db, keys.phone, keys.email)
    if (ids.length > 0) return sure.length === 1 ? (sure[0] ?? null) : null
  }
  if (keys.email === null) return null
  const rows = await liveContacts(db)
    .select('contact.id')
    .where('contact.id', 'in', (eb) =>
      eb.selectFrom('contact_email').select('contact_id').where('email', '=', keys.email),
    )
    .limit(2)
    .execute()
  return rows.length === 1 ? (rows[0]?.id ?? null) : null
}
```

- Что делает: возвращает клиента, только если он один: сначала по номеру, а если номер ни у кого — по email. Двое — никого.
- Почему здесь: правила поиска контакта уже лежат в этом файле. Тикет велит не привязывать просмотр при общем номере.
- Без него: просмотр жены мог бы попасть в карточку мужа с тем же телефоном.
- Требование: [Что сделать](../issues/17-repeat-registration.md#что-сделать)
- Риски и пробелы test-ов: совпали только последние 9 цифр и нет общего email — просмотр ждёт, даже если email есть у другого клиента. Это решение исполнителя.

## 6. Клиент появился — просмотр его

Code: `apps/api/src/intake/webinar-link.ts:174-207` · key lines: 176, 177, 183, 193, 195
```ts
  for (const view of views) {
    const phone = viewPhone(view.phone, view.dial_code)
    if ((await findViewOwner(trx, { phone, email: view.email_key })) !== contactId) continue
    const registration = await lockLatestRegistration(trx, contactId, view.webinar, view.created_at)
    await trx
      .updateTable('webinar_view')
      .set({
        contact_id: contactId,
        registration_id: registration?.id ?? null,
        ...(await missingKeys(trx, contactId, {
          phone: view.phone,
          dialCode: view.dial_code,
          email: view.email,
        })),
      })
      .where('id', '=', view.id)
      .execute()
    if (
      registration &&
      (registration.view_updated_at === null || registration.view_updated_at < view.created_at)
    ) {
      await writeRegistrationView(
        { db: trx, projectId, actorId: null, actorIntakeSourceId: view.intake_source_id },
        registration,
        {
          startedAt: view.started_at,
          finishedAt: view.finished_at,
          minutes: view.minutes,
          extra: view.extra,
        },
        view.created_at,
      )
    }
  }
```

- Что делает: для каждого ждущего просмотра с номером или email клиента заново решает, чей он, привязывает и стирает телефон и email, которые у клиента уже есть (`missingKeys`). Находит заявку, которая пришла раньше просмотра; последний просмотр в ней меняется, только если этот новее.
- Почему здесь: тикет требует одну привязку на все способы появления клиента, поэтому это отдельная функция.
- Без него: старый просмотр, найденный позже, затёр бы в заявке более новый.
- Требование: [Что сделать](../issues/17-repeat-registration.md#что-сделать)
- Риски и пробелы test-ов: заявка, пришедшая после просмотра, к нему не привязывается. Просмотр, пришедший ровно в момент слияния двух дублей, может подождать до следующей правки карточки.

## 7. Загрузка из Pipedrive зовёт ту же привязку

Code: `apps/api/src/pipedrive-sync/contacts.ts:958-968` · key lines: 961
```ts
      // До строки контакта, как у приёма: иначе разминулись бы с просмотром вебинара, который
      // приходит сейчас (intake/webinar-link.ts).
      const phones = pd.phones.map((key) => key.phone)
      await lockContactKeys({ db: trx, projectId }, phones, pd.emails)
      const writeSections = async () => {
        const id = String(pd.pipedriveId)
        await replaceUnmappedSection(trx, 'contact', id, STANDARD_FIELDS_KEY, pd.unmapped)
        await replaceUnmappedSection(trx, 'contact', id, CONTACT_INFO_KEY, pd.info)
        flagLabels(issues, pd, projectId)
      }
      const { row } = await linkedRow(trx, 'contact', pd.pipedriveId)
```

- Что делает: блокирует номера и email персоны до строки контакта. Сама привязка — вызов `linkWebinarViews` ниже, после записи номеров.
- Почему здесь: загрузка пишет номера своим кодом, мимо общей записи контакта. Порядок «ключи, потом контакт» тот же, что у приёма.
- Без него: загрузка и просмотр, пришедшие одновременно, могли бы разминуться, и просмотр остался бы без клиента.
- Требование: [Что сделать](../issues/17-repeat-registration.md#что-сделать)
- Риски и пробелы test-ов: поручение просило один вызов; блокировка — вторая строка, она добавлена ради порядка. Одновременность проверена отдельным тестом загрузки.

## 8. Уведомление ответственному

Code: `apps/api/src/notifications/notifications.ts:81-102` · key lines: 87, 94, 99
```ts
export async function notifyRepeatRegistration(
  db: Kysely<Database>,
  input: { projectId: string; recipientId: string; registrationId: string },
): Promise<void> {
  await db
    .insertInto('notification')
    .columns(['project_id', 'user_id', 'kind', 'registration_id'])
    .expression((eb) =>
      eb
        .selectFrom('project_member')
        .select((s) => [
          'project_id',
          'user_id',
          s.val('repeat_registration' satisfies NotificationKind).as('kind'),
          sql<string>`${input.registrationId}::uuid`.as('registration_id'),
        ])
        .where('project_id', '=', input.projectId)
        .where('user_id', '=', input.recipientId)
        .where('disabled_at', 'is', null),
    )
    .execute()
}
```

- Что делает: пишет ответственному одну строку со ссылкой на заявку. Отключённому участнику не пишет ничего.
- Почему здесь: тикет называет этот файл. Приём зовёт функцию, только если заявка легла в открытую сделку с ответственным. Повтор `event_id` до неё не доходит.
- Без него: ответственный узнавал бы о повторной заявке, только открыв сделку.
- Требование: [Что сделать](../issues/17-repeat-registration.md#что-сделать)
- Риски и пробелы test-ов: в строке нет ни сделки, ни имени: что показать, решает чтение. Ссылка на заявку переживает слияние сделок.

## 9. Что видит получатель

Code: `apps/api/src/notifications/routes.ts:199-228` · key lines: 199, 200, 209, 218, 219
```ts
  const dealVisible = can(access.permissions, 'deals', 'view')
    ? dealInScope(sql.ref('d.owner_id'), access.permissions.scopes.deals.read, scope.viewer)
    : sql`false`
  const { rows } = await sql<Row>`
    select n.id, n.kind, n.count, n.task_start_at, n.created_at, n.read_at,
      ${CURSOR_AT_SQL} as cursor_at,
      t.id as task_id, t.subject as task_subject,
      to_char(t.start_date, 'YYYY-MM-DD') as task_start_date,
      to_char(t.start_time, 'HH24:MI') as task_start_time,
      d.id as deal_id, d.title as deal_title,
      case when d.id is not null then r.form end as form,
      n.actor_user_id, u.name as actor_user_name,
      n.actor_api_key_id, k.name as actor_api_key_name
    from notification n
    left join task t on t.project_id = n.project_id and t.id = n.task_id
      and t.deleted_at is null
      and ${taskReadPredicate(scope, sql.ref('t.owner_id'))}
    left join registration r on r.project_id = n.project_id and r.id = n.registration_id
    left join deal d on d.project_id = n.project_id and d.id = r.deal_id
      and d.deleted_at is null and d.merged_into_id is null
      and ${dealVisible}
    left join "user" u on u.id = n.actor_user_id
    left join api_key k on k.project_id = n.project_id and k.id = n.actor_api_key_id
    where n.project_id = ${c.get('projectId')}
      and n.user_id = ${recipientOf(c)}
      and (${cursor === null}
        or (n.created_at, n.id) < (${cursor?.at ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
    order by n.created_at desc, n.id desc
    limit ${limit + 1}
  `.execute(db)
```

- Что делает: сделка и форма показываются, только если у получателя есть право на сделки, эта сделка в его охвате и она не в корзине. Иначе — «Угода недоступна».
- Почему здесь: тикет запрещает раскрывать сделку вне доступа. Доступ мог измениться после уведомления, поэтому он проверяется при чтении.
- Без него: бывший ответственный видел бы название сделки, которую ему больше не открыть.
- Требование: [Что сделать](../issues/17-repeat-registration.md#что-сделать)
- Риски и пробелы test-ов: проверено четыре случая: нет права, чужая сделка, корзина, слитая сделка.

## 10. Просмотры в ленте

Code: `apps/api/src/timeline/timeline.ts:237-258` · key lines: 244, 248, 252, 255
```ts
function viewsBranch(type: EntityType, id: string, access: ViewsAccess | null) {
  if (type === 'contact' && access) {
    return sql`
      select ${viewColumns(sql`true`)}
      from webinar_view v
      left join registration r on r.id = v.registration_id
      left join deal d on d.id = r.deal_id
      where v.contact_id = ${id} and (v.registration_id is null or ${access.registration})`
  }
  if (type === 'deal' && access) {
    return sql`
      select ${viewColumns(sql`v.contact_id = ${access.dealContactId}::uuid`)}
      from webinar_view v
      join registration r on r.id = v.registration_id
      where r.deal_id = ${id}
      union all
      select ${viewColumns(sql`true`)}
      from webinar_view v
      where v.contact_id = ${access.dealContactId}::uuid and v.registration_id is null`
  }
  return sql`select ${viewColumns(sql`false`)} from webinar_view v where false`
}
```

- Что делает: у контакта — все его просмотры; просмотр с заявкой виден по тому же правилу, что сама заявка. У сделки — просмотры её заявок и просмотры основного контакта без заявки, если контакт виден читателю.
- Почему здесь: тикет требует показ в ленте контакта и сделки. Правило доступа взято у регистраций.
- Без него: менеджер без доступа к контакту увидел бы в ленте сделки его просмотры и присланные поля.
- Требование: [Что сделать](../issues/17-repeat-registration.md#что-сделать)
- Риски и пробелы test-ов: отдельного фильтра «просмотры» нет. Вид проверен снимками на настоящем сервере.

## 11. Что сознательно не меняли

Приём заявки и настройку источника; порядок поиска заявки из crm-intake/15; уведомления о задачах и их настройки; ответ приёма просмотра. Последний просмотр заявки по-прежнему лежит в регистрации, карточка и API читают его оттуда. Просмотр ничего не двигает в сделке (ADR 0003). Прежние миграции не правились.

## 12. Как проверено

- `gate fast` — код выхода 0.
- Изменённые файлы тестов API, базы и экрана — код выхода 0. Соседние модули прогнаны до слияния свежего main; два ожидания, устаревших из-за нового события и новых полей ответа, исправлены. Новые файлы — `apps/api/src/intake/webinar-contact.test.ts`, `apps/api/src/intake/repeat-registration.test.ts`, `packages/db/src/webinar-views-of-contact.test.ts`, `apps/web/src/components/timeline/timeline-webinar-views.test.tsx`.
- Тесты написаны после кода; что они ловят, проверено порчей: тридцать пять правил испорчены по очереди — права на просмотры, ленту и уведомление, слияние, удаление контакта, общий номер и email, повтор события, одновременный приход, срок хранения, разделение проектов. Сразу падали тридцать один раз; для четырёх (один email у двоих, заявка позже просмотра и два правила очистки по email при удалении контакта) тесты дописаны, теперь падают и они. Тесты на замечания проверки PR сначала падали; испорчены ещё одиннадцать правил доработки, пойманы все.
- Снимки `17-*.png`: уведомление, лента контакта и сделки, просмотры без клиента; 390 и 1440 px, светлая тема на украинском, тёмная на русском. Горизонтальной прокрутки нет.
- Не проверено здесь: полный набор тестов и e2e, их запускает CI; миграция и её время на копии настоящих данных. Строки «Телефон» и «Email» под «Усі дані» проверены тестом экрана, снимок с ними не делался.

## Проверить себя

1. Просмотр пришёл с номером, который записан у мужа и у жены, без email. Где он окажется и что должно случиться, чтобы он стал чьим-то?
   - Ответ: ждёт без клиента: подходят двое, а чужому просмотр не достаётся. Привяжется, когда контакты сольют или когда номер останется у одного и в его карточке сохранят номер.
   - Строки: `apps/api/src/contacts/match.ts:210-227`
2. Сервис прислал просмотр раньше, чем появился клиент. Сколько событий `webinar.viewed` он получит и что в них будет о клиенте?
   - Ответ: одно, при приёме, с `contact_id: null`. Поздняя привязка события не пишет.
   - Строки: `apps/api/src/intake/webinar.ts:195-241`
3. Ответственный получил уведомление, а потом сделку передали другому. Что он увидит в колокольчике, если ему видны только свои сделки?
   - Ответ: уведомление останется, но вместо сделки и формы — «Угода недоступна»: доступ проверяется при чтении.
   - Строки: `apps/api/src/notifications/routes.ts:199-228`

## 13. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка исправлений после 20f3e8fa: все пункты списка сделаны, новых ошибок уровня high и med нет.
>
> Act on: none
> CI: прогон 51567915786 на d1608cbc — зелёный.
>
> Could not verify: время миграции 0083 на настоящих данных
> Consider: none
> Noted: `apps/api/src/intake/webinar-link.ts:183` — просмотр, привязанный во время слияния, после отмены остаётся у оставшегося клиента уже без email второго; сам email у второго клиента цел. `webinar.ts:320` — исчерпанные повторы дают 500, а не 503
> Dismissed: лишний `join contact` в функции 0083 — нужен, без него падает тест на двух клиентов с одним номером, стёртых одной командой
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 178493

Code: `apps/api/src/intake/webinar-link.ts:183-183` · key lines: 183

```ts
        ...(await missingKeys(trx, contactId, {
```
