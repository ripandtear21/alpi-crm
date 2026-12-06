# Code story — crm-pipedrive-look 26: Метки в «Підсумку» карточки сделки

Kind: pr · Epic: crm-pipedrive-look · Ticket: 26 · PR: - · Language: ru

## 1. Что было не так

API отдаёт `labelIds` в ответе сделки и ставит метки по одной (тикет 42), компоненты меток в вебе есть (тикет 01). Но карточка сделки меток не показывала: в типе `DealCard` клиента не было `labelIds`, а в «Підсумку» не было строки «Мітки». В Pipedrive там строка «Добавить метки» (docs/research/pipedrive-screens.md, §3.3).
- Требование: [Что сделать](../issues/26-labels-in-deal-summary.md#что-сделать)

## 2. Строка «Мітки»: чипы, без права — только они

Code: `apps/web/src/routes/deals/$dealId/deal-summary-labels.tsx:33-47` · key lines: 35, 38, 47
```tsx
  if (labels.isPending) return <span className="deal-card__stub">…</span>
  if (labels.isError) return <span className="deal-card__stub">{tl('picker.failed')}</span>
  const chosen = labelsOf(deal.labelIds, labels.data)
  const chips =
    chosen.length > 0 ? (
      <ul className="deal-summary-labels__chips" aria-label={t('fields.labels')}>
        {chosen.map((label) => (
          <li key={label.id}>
            <LabelChip label={label} />
          </li>
        ))}
      </ul>
    ) : null

  if (!card.rights.edit) return chips ?? <span>{t('summary.empty')}</span>
```
- Что делает: берёт метки сделки из справочника проекта в его порядке (`labelsOf` тикета 01) и показывает их чипами `LabelChip` списком с именем «Мітки». Без права менять сделку строка на этом и заканчивается: чипы или «Не вказано», без кнопки и флажков. Пока справочник грузится — «…», отказ справочника — текст «Не вдалося завантажити мітки.».
- Почему здесь: тикет, пункты 1 и 2. Блок вынесен из `deal-sidebar.tsx` в отдельный файл рядом по брифу: `deal-sidebar.tsx` уже больше 1000 строк, в нём только строка подключения (`deal-sidebar.tsx:613`). Право — `card.rights.edit` (deal-rights.ts): «угоди: змінювати» и охват роли. Почему не одно `can(...)`, как в `LabelPicker`, — не записано; `rights.edit` уже решает видимость остальных кнопок карточки.
- Без него: менеджер с охватом «свои» видел бы кнопку у чужой сделки, а сервер отклонял бы каждый флажок ответом 403.
- Требование: [Что сделать](../issues/26-labels-in-deal-summary.md#что-сделать), п. 1–2
- Риски и пробелы test-ов: тесты проверяют роль без «угоди: змінювати» и менеджера у чужой сделки. Отказ справочника в карточке тест не проверяет.

## 3. Флажок — запрос клиента меток, ответ — в кэш карточки

Code: `apps/web/src/routes/deals/$dealId/deal-summary-labels.tsx:60-65` · key lines: 63, 64
```tsx
  // Ответ меняет только метки: остальные поля — из кэша на момент ответа, а не из замыкания
  // на момент нажатия (два флажка в полёте не затирают друг друга).
  const setLabels = (labelIds: string[]) => {
    const latest = queryClient.getQueryData<DealCard>(projectQueryKey(projectId, 'deal', deal.id))
    card.replace({ ...(latest ?? deal), labelIds })
  }
```
- Что делает: `LabelPicker` тикета 01 сам шлёт `PUT` или `DELETE /v1/deals/:id/labels/:labelId` на каждый флажок и отдаёт в `onChange` новые `labelIds` из ответа. Здесь они кладутся в сделку из кэша карточки через `card.replace`. Остальные поля берутся из кэша в момент ответа: так ответ первого флажка не вернёт старые метки поверх ответа второго.
- Почему здесь: тикет, пункт 3: «после изменения меток карточка и канбан обновляются». `card.replace` (следующий шаг) уже делает и то и другое для правки пользовательских полей.
- Без него: чипы «Підсумку» остались бы старыми до перезагрузки, а лента не показала бы запись истории об изменении меток.
- Требование: [Что сделать](../issues/26-labels-in-deal-summary.md#что-сделать), п. 3
- Риски и пробелы test-ов: тест ставит две метки и снимает одну, проверяет три запроса, чипы и перечитанную ленту. Ответ «чужих» полей сделки на два флажка в полёте одновременно тест не проверяет.

## 4. `card.replace`: кэш, лента и панель канбана

Code: `apps/web/src/routes/deals/$dealId/deal-card-page.tsx:265-271` · key lines: 266, 267, 268
```tsx
    replace: (changed) => {
      queryClient.setQueryData(dealKey, changed)
      onChange?.()
      void queryClient.invalidateQueries({
        queryKey: timelineQueryKey(projectId, 'deals', dealId),
      })
    },
```
- Что делает: кладёт сделку в кэш, зовёт `onChange` экрана (панель канбана перечитывает колонки, тикет crm-pipedrive-look/09) и перечитывает ленту.
- Почему здесь: файл не менялся; это готовый путь «ответ — в кэш» карточки.
- Без него: канбан под панелью показывал бы старую полоску меток на карточке сделки.
- Требование: [Что сделать](../issues/26-labels-in-deal-summary.md#что-сделать), п. 3
- Риски и пробелы test-ов: вызов `onChange` панели канбана после смены меток тест не проверяет — тесты этого тикета идут по странице `/deals/<id>`, где `onChange` нет.

## 5. Открыть и закрыть выбор: кнопка, «Готово», Escape

Code: `apps/web/src/routes/deals/$dealId/deal-summary-labels.tsx:49-59` · key lines: 51, 56, 57
```tsx
  const close = () => {
    setOpen(false)
    toggleRef.current?.focus()
  }
  // Escape закрывает выбор, а не панель сделки канбана: она слушает Escape на документе и
  // пропускает уже обработанный (deal-panel.tsx, defaultPrevented).
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    close()
  }
```
- Что делает: «Готово» и Escape из любого поля выбора закрывают его и возвращают фокус на кнопку «Додати мітки» / «Змінити мітки». У кнопки `aria-expanded` и `aria-controls`. Escape помечается обработанным: панель сделки канбана слушает Escape на документе и такой пропускает.
- Почему здесь: не записано в тикете; так же Escape закрывает правку поля в блоке «Контакт» (components/record-fields/record-fields.tsx).
- Без него: Escape в поиске меток закрыл бы всю панель сделки на канбане, а фокус после «Готово» терялся бы.
- Требование: [Done when](../issues/26-labels-in-deal-summary.md#done-when), п. 2
- Риски и пробелы test-ов: тест проверяет Escape и «Готово» на странице сделки. Что панель канбана при этом остаётся открытой, тест не проверяет.

## 6. Что сознательно не меняли

- `deal-card-page.tsx` и `deal-card.css` не в списке файлов тикета. Поэтому ключ кэша сделки повторён в `deal-summary-labels.tsx` (`projectQueryKey(projectId, 'deal', deal.id)`), а стили строки лежат в своём `deal-summary-labels.css`. Там же правило, которое поднимает подпись «Мітки» к первой строке чипов (`.deal-card__row:has(...) > dt`).
- Предел 20 меток держит сервер: в «Підсумку» сделка уже есть, `LabelPicker` шлёт запрос и показывает отказ `DEAL_LABEL_LIMIT_REACHED`.
- Канбан и `kanban-page.tsx` не трогали: тикет 13 той же волны правит этот файл.

## 7. Как проверено

- `pnpm vitest run apps/web/src/routes/deals/$dealId/ apps/web/src/i18n/i18n.test.ts apps/web/src/routes/deals/kanban-page.test.tsx apps/web/src/components/deal-labels` — 8 файлов, 262 теста, exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (7) в `deal-summary-labels.tsx`: без проверки права, без `card.replace`, Escape без закрытия, без возврата фокуса, без «Не вказано», тексты «Додати» и «Змінити» местами, `aria-expanded` всегда false. Каждый роняет хотя бы один тест describe «метки в «Підсумку»».
- Скриншоты 1440 px, светлая и тёмная темы: Playwright `page.screenshot()` на стенде `e2e/support/stack-process.ts` (pnpm seed, сборка клиента ветки) — `.scratch/crm-pipedrive-look/evidence/26-*.png`.

## Проверить себя

1. Почему `setLabels` берёт сделку из кэша, а не из `card.deal`?
   - Ответ: `onChange` выбора вызывается по ответу сервера, а функция могла быть создана при нажатии, до ответа на другой флажок или правку поля. Кэш в момент ответа — последняя сделка, поэтому ответ меняет только `labelIds` и не возвращает старые значения остальных полей.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-summary-labels.tsx:60-65`
2. Почему после смены меток перечитываются колонки канбана, хотя `deal-summary-labels.tsx` о канбане не знает?
   - Ответ: строка зовёт `card.replace`, а он зовёт `onChange` экрана. Панель канбана передаёт в `onChange` перечитывание колонок.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-card-page.tsx:265-271`
3. Почему Escape в поиске меток не закрывает панель сделки на канбане?
   - Ответ: обработчик строки помечает Escape `preventDefault()`, а панель на документе пропускает событие с `defaultPrevented`.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-summary-labels.tsx:49-59`

## 8. Что нашёл review и что осталось

> VERIFIED
> Noted: apps/web/src/routes/deals/$dealId/deal-summary-labels.tsx:1 и .css [low] — новые файлы вне раздела «Where in code»; вынесены из deal-sidebar.tsx (>1000 строк) по брифу оркестратора; нет тестов, что панель канбана перечитывает колонки после смены меток и что Escape не закрывает саму панель [low]; deal-summary-labels.tsx:63 [low] — ключ кэша сделки повторяет deal-card-page.tsx:142
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 200928 + 64403 = 265331
>
> could not verify: перечитывание колонок канбана и Escape в панели канбана — тестов нет; скриншоты не пересняты, оценены приложенные
