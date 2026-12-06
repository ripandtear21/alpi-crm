# Code story — crm-pipedrive-look 10: Карточка канбана как в Pipedrive: метка, организация, дата, аватар ответственного

Kind: pr · Epic: crm-pipedrive-look · Ticket: 10 · PR: - · Language: ru

## 1. Что было не так

Карточка сделки на канбане показывала только название, контакт, сумму, имя ответственного текстом и метку следующей задачи. Меток, организации и даты на ней не было, а плашка «Виграна угода» висела над карточкой, вне её. В Pipedrive карточка сверху вниз: цветная полоска метки, заголовок, организация, контакт, дата, плашка закрытой сделки, сумма, внизу — круг ответственного и индикатор задачи. API уже отдавал `organizationName` и `labelIds`, но тип клиента `BoardDeal` их не знал.
- Требование: [Что сделать](../issues/10-kanban-card-pipedrive.md#что-сделать), [Канбан и боковая панель](../spec.md#канбан-и-боковая-панель-тикеты-09-10-11-13-опись-2123-31)

## 2. Средняя часть карточки: организация, контакт, дата, плашка, сумма

Code: `apps/web/src/components/deal-card/deal-card.tsx:134-157` · key lines: 134, 149, 152
```tsx
      {deal.organizationName !== null && (
        <span className="deal-card__meta deal-card__org" title={deal.organizationName}>
          {deal.organizationName}
        </span>
      )}
      {deal.contactName === null ? (
        <span className="deal-card__meta">{t('card.contactHidden')}</span>
      ) : (
        deal.contactName !== deal.title && (
          <span className="deal-card__meta">{deal.contactName}</span>
        )
      )}
      <span className="deal-card__meta deal-card__date">
        <span className="visually-hidden">{t(`card.date.${date}`)}: </span>
        <time dateTime={dateValue}>
          {date === 'updatedAt' ? format.formatDateTime(dateValue) : format.formatDate(dateValue)}
        </time>
      </span>
      {deal.status !== 'open' && (
        <Badge tone={deal.status === 'won' ? 'win' : 'danger'} className="deal-card__status">
          {deal.status === 'won' ? t('card.status.won') : t('card.status.lost')}
        </Badge>
      )}
      <span className="deal-card__amount">{format.formatMoney(deal.amount, deal.currency)}</span>
```
- Что делает: строки идут в порядке Pipedrive. Организации нет или она вне охвата (`organizationName: null`) — строки нет. Дата — через модуль формата: «Створено» — дата, «Час оновлення» — дата со временем, как в описи Pipedrive. Подпись даты видна только экранному диктору. Плашка закрытой сделки теперь внутри карточки, с текстом «Виграно» / «Програно».
- Почему здесь: тикет называет `components/deal-card/deal-card.tsx` и задаёт этот порядок (пункт 2). Дата со временем у «Час оновлення» — из описи `docs/research/pipedrive-screens.md`, §2.3.
- Без него: на карточке нет организации и даты, плашка стоит не на своём месте.
- Требование: [Что сделать](../issues/10-kanban-card-pipedrive.md#что-сделать), пункт 2; [Done when](../issues/10-kanban-card-pipedrive.md#done-when), пункты 1 и 2
- Риски и пробелы test-ов: мутанты «организация при null», «дата без времени у обновления» и «плашка у открытой» красные в `deal-card.test.tsx`. Обрезка организации одной строкой и заголовка до 4 строк — только CSS, тестом не проверены (happy-dom не считает раскладку). Видна на скриншотах.

## 3. Ответственный — круг с инициалами

Code: `apps/web/src/components/deal-card/deal-card.tsx:166-177` · key lines: 171, 173, 176
```tsx
            )}
          </span>
        ) : (
          // Имя — для экранного диктора и e2e (acceptance.spec.ts читает `.deal-card__row
          // .deal-card__meta`), на экране — круг с инициалами и подсказка.
          <span className="deal-card__owner-ring" title={ownerName}>
            <span className="deal-card__initials" aria-hidden="true">
              {initials(ownerName) || '?'}
            </span>
            <span className="visually-hidden">{t('card.owner')}: </span>
            <span className="deal-card__meta visually-hidden">{ownerName}</span>
          </span>
```
- Что делает: вместо имени текстом — круг с инициалами (первые буквы двух первых слов имени), подсказка при наведении — полное имя. Имя остаётся в разметке скрытым текстом с подписью «Відповідальний». Без ответственного — по-прежнему «без відповідального» и «Взяти в роботу».
- Почему здесь: тикет, пункт 2, — «круг с инициалами ответственного (подсказка — имя)». Скрытый `.deal-card__meta` в `.deal-card__row` оставлен потому, что e2e `acceptance.spec.ts` (сценарий 8, охват «свои») читает по нему ответственного каждой карточки; e2e не в списке файлов тикета.
- Без него: e2e сценария 8 видел бы `null` вместо имени и пропускал бы проверку чужих сделок.
- Требование: [Что сделать](../issues/10-kanban-card-pipedrive.md#что-сделать), пункт 2; [Done when](../issues/10-kanban-card-pipedrive.md#done-when), пункт 1
- Риски и пробелы test-ов: мутант «без инициалов» красный в `deal-card.test.tsx`. E2e локально не запускался — его прогоняет CI PR.

## 4. Канбан: справочник меток один на все колонки, дата по сортировке

Code: `apps/web/src/routes/deals/kanban-page.tsx:1347-1351` · key lines: 1349, 1351
```tsx
  // Справочник меток для полосок карточек: кэш по проекту — один запрос на весь канбан, сколько
  // бы ни было колонок. Пока он не пришёл (или не пришёл совсем), карточки без полосок.
  const labels = useDealLabels(projectId).data ?? NO_LABELS
  // Дата на карточке — «Час оновлення», когда канбан им и отсортирован, иначе «Створено».
  const date = sort?.column === 'updatedAt' ? 'updatedAt' : 'createdAt'
```
- Что делает: каждая колонка берёт справочник меток через `useDealLabels` тикета 01. Ключ кэша — проект, поэтому запрос один на весь канбан. Карточки получают справочник и рисуют полоску готовым `LabelStripe`. Дата на карточках — время обновления, когда канбан отсортирован по «Час оновлення».
- Почему здесь: тикет называет `kanban-page.tsx` («передача меток и сортировки») и требует один запрос справочника на канбан (пункт 3). Правило даты — решение владельца 2026-12-04 в spec.md эпика.
- Без него: полосок меток нет, а дата не меняется при сортировке по обновлению.
- Требование: [Что сделать](../issues/10-kanban-card-pipedrive.md#что-сделать), пункты 2 и 3; [Done when](../issues/10-kanban-card-pipedrive.md#done-when), пункт 1
- Риски и пробелы test-ов: тест канбана проверяет, что при двух колонках с метками `list` справочника вызван один раз. Мутанты «дата по `createdAt`» и «без передачи меток» красные в `kanban-page.test.tsx`.

## 5. Что сознательно не меняли

- API: поля уже есть в выдаче канбана (`apps/api/src/deals/board.ts`).
- `LabelStripe` и клиент меток тикета 01 — переиспользованы без правок.
- Правило `.kanban-card__status` в `apps/web/src/routes/deals/kanban.css` больше не используется: файла нет в списке тикета.

## 6. Как проверено

- `pnpm vitest run --maxWorkers=1 apps/web/src/components/deal-card/deal-card.test.tsx apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/routes/deals/deal-panel.test.tsx apps/web/src/i18n/i18n.test.ts` — exit 0, 91 тест.
- `gate fast` (lint и typecheck) — exit 0.
- Скриншоты 1440 и 390 px в светлой и тёмной теме — Playwright по разметке канбана из теста и CSS клиента.

## Проверить себя

1. Почему имя ответственного осталось в разметке, хотя на экране только инициалы?
   - Ответ: e2e сценария охвата «свои» читает ответственного по `.deal-card__row .deal-card__meta`; скрытый текст держит эту проверку и даёт имя экранному диктору.
   - Строки: `apps/web/src/components/deal-card/deal-card.tsx:169-176`
2. Почему справочник меток запрашивается в каждой колонке, а запрос всё равно один?
   - Ответ: `useDealLabels` кэширует по ключу проекта, все колонки читают один и тот же ключ.
   - Строки: `apps/web/src/routes/deals/kanban-page.tsx:1347-1349`
3. Когда карточка показывает время, а не только дату?
   - Ответ: когда канбан отсортирован по «Час оновлення» — тогда показывается `updatedAt` через `formatDateTime`.
   - Строки: `apps/web/src/routes/deals/kanban-page.tsx:1351`, `apps/web/src/components/deal-card/deal-card.tsx:149`

## 7. Что нашёл review и что осталось

> VERIFIED
> Noted: apps/web/src/routes/deals/kanban.css:309 — правило .kanban-card__status больше не используется (мёртвый CSS, файл вне трассы тикета); функция инициалов в трёх местах (app-header.tsx:129, deal-header.tsx:317, deal-card.tsx:30) — кандидат в общий модуль.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 75191
> Could not verify: строка организации на живом стенде (у сделок seed в первых колонках нет организации; обрезка — CSS deal-card.css:63-68 и тест); плашка «Виграно»/«Програно» на скриншотах (закрытые сделки не включались); время теста «колонка грузит 50» на базе.

Code: `apps/web/src/routes/deals/kanban.css:309-309` · key lines: 309

```css
.kanban-card__status {
```
