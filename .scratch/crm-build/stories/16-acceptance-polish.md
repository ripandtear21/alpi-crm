# Code story — crm-build 16: Полировка после ручной приёмки crm-intake, crm-api и crm-history

Kind: pr · Epic: crm-build · Ticket: 16 · PR: #80 · Language: ru

## 1. Что было не так

На ручной приёмке владелец нашёл четыре мелочи. «Журнал змін» контакта показывал имена полей API (`mergedContactId`, `phones`). Отчёт отката называл записи началом id («Угода 31f0a000»). Описание API молчало о двух вещах: `amount` принимается только числом, а заметку ключом создают у записи, потому что `POST /v1/notes` отвечает ключу `API_KEY_NOT_ALLOWED`.
- Требование: [Что сделать](../issues/16-acceptance-polish.md#что-сделать)

## 2. Журнал записи: подпись поля и понятное значение

Code: `apps/web/src/components/timeline/timeline.tsx:354-392` · key lines: 357, 366, 374, 392
```tsx
function RawChange({ field, before, after }: NonNullable<TimelineItem['change']>) {
  const { t, i18n } = useTranslation('timeline')
  const raw = (value: unknown) => (value === null || value === undefined ? '—' : String(value))
  if (!isKnown(field)) {
    return (
      <>
        {field}: <b>{raw(before)}</b> → <b>{raw(after)}</b>
      </>
    )
  }
  const shown = (value: unknown): string => {
    if (value === null || value === undefined || value === '') return '—'
    switch (field) {
      case 'possibleDuplicate':
        return value ? t('values.yes') : t('values.no')
      case 'phones':
      case 'emails':
        return Array.isArray(value) ? value.join(', ') || '—' : String(value)
      case 'language':
        return value === 'uk' || value === 'ru' ? t(`values.languages.${value}`) : String(value)
      case 'organizationId':
        return t('values.organization')
      case 'mergedContactId':
      case 'mergedIntoId':
      case 'notDuplicateOf':
        return t('values.contact')
      case 'archivedAt':
      case 'deletedAt':
        return new Intl.DateTimeFormat(i18n.language, {
          dateStyle: 'short',
          timeStyle: 'short',
        }).format(new Date(String(value)))
      default:
        return String(value)
    }
  }
  return (
    <>
      {t(`fields.${field}`)}: <b>{shown(before)}</b> → <b>{shown(after)}</b>
```
- Что делает: строка изменения, которую экран не описал сам (контакт, организация), показывает подпись поля из `timeline.json` (uk/ru). Значения тоже без техники: «так / ні» вместо `true/false`, телефоны через запятую, язык словом, id связанной записи — «інший контакт» или «інша організація». Поле, которого лента не знает, остаётся как есть.
- Почему здесь: тикет называет `timeline.tsx` и `timeline.json` среди своих файлов. Карточки контакта и организации передают только описание пользовательских полей, остальное рисует `RawChange`. Список полей — те, что пишет API: `LOGGED_FIELDS` контактов и организаций, слияние и дубли. Значения по тому же образцу, что лента сделки (`deal-changes.tsx`).
- Без него: владелец видит `mergedContactId: — → 3f6b2c1e-…` и `possibleDuplicate: true → false`.
- Требование: [Что сделать, пункт 1](../issues/16-acceptance-polish.md#что-сделать)
- Риски и пробелы test-ов: новое поле, которое API начнёт писать в журнал контакта, снова покажется именем API, пока его не добавят в `KNOWN_FIELDS` и в `timeline.json`. Мутант «ни одно поле не известно» — тест компонента красный.

## 3. Название записи — только то, что смотрящий видит сам

Code: `apps/api/src/history/titles.ts:38-52` · key lines: 40, 47, 48
```ts
  const rows: { id: string; title: string }[] = []

  if (deals.length > 0 && can(permissions, 'deals', 'view')) {
    rows.push(
      ...(
        await db
          .selectFrom('deal')
          .select(['id', 'title'])
          .where('id', 'in', deals)
          .where('merged_into_id', 'is', null)
          .where(dealInScope(sql.ref('deal.owner_id'), permissions.scopes.deals.read, viewer))
          .execute()
      ).map((row) => ({ id: titleKey('deal', row.id), title: row.title })),
    )
  }
```
- Что делает: для страницы отчёта одним запросом на вид записи берёт названия сделок, имена контактов и названия организаций. Название получает только запись, к которой у автора запроса есть право «смотреть» и которая в его охвате чтения. Слитая сделка и слитый контакт скрыты. Контакты — тем же условием `contactScopePredicate`, организации — правом «организации: смотреть».
- Почему здесь: тикет называет `apps/api/src/history/**`. Требование про доступ записано в брифе: без доступа к записи и для удалённой окончательно — короткий id. Правила те же, что у списка корзины (`trash/routes.ts`). Поэтому запись в корзине в охвате получает название, как в корзине.
- Без него: отчёт чужого отката (его открывает администратор) или отчёт после смены охвата выдал бы название записи, которую смотрящий в карточке не увидит.
- Требование: [Что сделать, пункт 2](../issues/16-acceptance-polish.md#что-сделать)
- Риски и пробелы test-ов: убраны по очереди охват сделок, охват контактов, проверка слитой сделки и три проверки права «смотреть». Каждый из шести мутантов делает тест маршрутов красным.

## 4. Ответ отчёта несёт `title`

Code: `apps/api/src/history/routes.ts:382-386` · key lines: 382
```ts
  const titles = await recordTitles(
    c,
    page.map((row) => ({ entityType: row.entity_type, entityId: row.entity_id })),
  )
  return c.json<UndoProgress>({
```
- Что делает: названия ищутся только для строк текущей страницы отчёта. Каждая строка ответа получает `title` или `null` (общий тип `UndoReportRow` в `packages/shared`).
- Почему здесь: `GET /v1/history/undos/:id` — единственный маршрут отчёта; его читают и окно отката массовой операции, и откат ключа за период. Сам `UndoReportItem` и запись строк в базу не менялись: название читается на каждом запросе, поэтому смена прав действует сразу.
- Без него: клиенту неоткуда взять название, не делая запрос на каждую строку.
- Требование: [Where in code](../issues/16-acceptance-polish.md#where-in-code)
- Риски и пробелы test-ов: страница до 200 строк — три запроса к базе на страницу, нагрузку отдельно не мерили.

## 5. Окно отката: название, а без него — начало id

Code: `apps/web/src/routes/settings/history/undo-dialog.tsx:374-382` · key lines: 380, 382
```tsx
  const entity = t(`dialog.entity.${item.entityType}` as 'dialog.entity.deal', {
    defaultValue: item.entityType,
  })
  // Название — только то, что API отдал смотрящему (тикет crm-build/16); нет названия (удалена
  // окончательно, вне доступа, заметка или файл) — начало id, как раньше.
  const label =
    item.title !== null
      ? t('dialog.titled', { entity, title: item.title })
      : `${entity} ${item.entityId.slice(0, 8)}`
```
- Что делает: строка отчёта показывает «Угода «Ремонт офісу»», а без названия — прежнее «Угода b2000000».
- Почему здесь: тикет называет `undo-dialog.tsx` и `history.json`. Решать, видно ли название, — дело сервера; клиент только показывает.
- Без него: названия пришли бы, но окно по-прежнему показывало бы id.
- Требование: [Done when](../issues/16-acceptance-polish.md#done-when)
- Риски и пробелы test-ов: мутант «название не показывается» — тест экрана истории красный. Приёмочный e2e crm-history теперь ждёт названия вместо начала id.

## 6. Описание API говорит то, что API делает

Code: `apps/api/src/notes/openapi.ts:86-95` · key lines: 92
```ts
    create: keyRoute({
      method: 'post',
      path: '/{id}/notes',
      tags,
      summary: `Добавить заметку ${record}`,
      description:
        'Автор заметки — ключ запроса. Нужно право «изменять» и запись в охвате изменения. Заметку ключом создают только этим маршрутом, у своей записи: общего `POST /v1/notes` для ключа нет — 403 `API_KEY_NOT_ALLOWED`.',
      middleware: [requirePermission(resource, 'edit')],
      request: { params: RecordParams, ...jsonBody(NoteBody, { text: NOTE_EXAMPLE.text }) },
      responses: noteResponse(201, 'Заметка создана'),
```
- Что делает: описание создания заметки у сделки, контакта и организации называет закрытый ключу `POST /v1/notes` и его код отказа. В общем описании API (раздел «Доступ», `openapi/openapi.ts`) сказано то же правило для любого маршрута вне описания. Описание `amount` (`deals/openapi.ts`) говорит: число JSON, строка `"1500.00"` — 400.
- Почему здесь: маршрута `POST /v1/notes` в API нет вовсе. Ключу его закрывает общая проверка `apiKeyAuth` (`middleware/api-key.ts`), поэтому описать «оба маршрута» можно только так: у маршрута заметок записи и в общем разделе «Доступ».
- Без него: автоматизация шлёт заметку на `POST /v1/notes` и получает 403 без подсказки, куда идти.
- Требование: [Что сделать, пункты 3–4](../issues/16-acceptance-polish.md#что-сделать)
- Риски и пробелы test-ов: тест проверяет и текст описания, и само поведение: `PATCH` со строкой `"1500.00"` — 400, `POST /v1/notes` ключом — 403 `API_KEY_NOT_ALLOWED`.

## 7. Как проверено

`pnpm verify` — exit 0, 1560 тестов в 117 файлах. `pnpm e2e e2e/crm-history-acceptance.spec.ts` — exit 0, 4 теста. `gate fast` — exit 0 (lint и typecheck). Восемь мутантов красные: шесть в `titles.ts`, «название не показывается» в окне отката и «ни одно поле не известно» в журнале.

## Проверить себя

1. Почему название ищется при каждом чтении отчёта, а не записывается в строку отчёта при откате?
   - Ответ: отчёт открывает и тот, кто откатывал, и администратор, а права и охват меняются. Название зависит от того, кто смотрит, и проверяется на каждом запросе.
   - Строки: `apps/api/src/history/routes.ts:382-386`
2. Почему сделка в корзине получает название, а удалённая окончательно — нет?
   - Ответ: правила те же, что у списка корзины: там тот же пользователь видит название сделки из корзины в своём охвате. Окончательно удалённой строки в базе нет, запрос её не находит.
   - Строки: `apps/api/src/history/titles.ts:38-52`
3. Что увидит владелец в журнале контакта, если API начнёт писать новое поле?
   - Ответ: имя поля API как есть: подписи есть только у полей из `KNOWN_FIELDS`.
   - Строки: `apps/web/src/components/timeline/timeline.tsx:354-392`

## 8. Что нашёл review и что осталось

> VERIFIED
> Consider: [low] timeline.tsx:369 — телефон в журнале как в базе; решение за владельцем
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 101472
