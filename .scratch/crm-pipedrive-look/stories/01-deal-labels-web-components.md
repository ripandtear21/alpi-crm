# Code story — crm-pipedrive-look 01: Метки в вебе: клиент справочника меток, чип, полоска и выбор меток

Kind: pr · Epic: crm-pipedrive-look · Ticket: 01 · PR: - · Language: ru

## 1. Что было не так

API меток уже на main: справочник `/v1/deal-labels` (тикет 41) и метки на сделке по одной — `PUT` и `DELETE /v1/deals/:id/labels/:labelId` (тикет 42). В вебе ничего из этого не было: ни клиента, ни цветов меток, ни компонентов. Тикеты 10 (карточка канбана), 22 («Нова угода»), 25 (настройка меток), 26 («Підсумок») и 27 (фильтр) ждут общие части: клиент с фейком, `LabelChip`, `LabelStripe`, `LabelPicker`, цвета в обеих темах и переводы `deal-labels`.
- Требование: [Что сделать](../issues/01-deal-labels-web-components.md#что-сделать)

## 2. Флажок — один запрос «поставить» или «снять», отказ возвращает флажок

Code: `apps/web/src/components/deal-labels/label-picker.tsx:101-111` · key lines: 101, 102, 104, 106, 108, 111
```tsx
    setPending((current) => new Map(current).set(labelId, checked))
    const request = checked ? api.addToDeal : api.removeFromDeal
    request(projectId, dealId, labelId)
      .then((deal) => onChange(deal.labelIds))
      .catch((failure: unknown) => {
        setError(errorText(failure))
        if (failure instanceof DealLabelsApiError && failure.code === 'LABEL_NOT_FOUND') {
          void queryClient.invalidateQueries({ queryKey: dealLabelsQueryKey(projectId) })
        }
      })
      .finally(() => settle(labelId))
```
- Что делает: запрошенное состояние флажка лежит в `pending`, пока идёт запрос. Флажок показывает его и не нажимается. Ответ сервера — сделка, её `labelIds` уходят наружу через `onChange`. Отказ показывает текст ошибки, а `settle` убирает флажок из `pending`, и он снова показывает `value` — то, что было. При `LABEL_NOT_FOUND` справочник перечитывается: метку удалили, пока экран был открыт.
- Почему здесь: тикет, пункт 3: «каждое изменение флажка — отдельный запрос … без замены набора; при ошибке флажок возвращается». Контракт «по одной» — тикет 42.
- Без него: при отказе `DEAL_LABEL_LIMIT_REACHED` флажок остался бы отмеченным, хотя метка не поставлена. Без блокировки на время запроса два быстрых нажатия послали бы «поставить» и «снять» наперегонки.
- Требование: [Done when](../issues/01-deal-labels-web-components.md#done-when), п. 1
- Риски и пробелы test-ов: тесты проверяют один запрос на нажатие, откат при отказе постановки и снятия и перечитывание справочника. Два флажка в полёте одновременно тест не проверяет.

## 3. «До создания сделки» — без запросов, тот же предел 20

Code: `apps/web/src/components/deal-labels/label-picker.tsx:88-100` · key lines: 90, 91, 98
```tsx
  const toggle = (labelId: string, checked: boolean) => {
    setError(null)
    if (dealId === null) {
      if (checked && value.length >= MAX_LABELS_PER_DEAL) {
        setError(t('errors.DEAL_LABEL_LIMIT_REACHED'))
        return
      }
      const chosen = new Set(value)
      if (checked) chosen.add(labelId)
      else chosen.delete(labelId)
      onChange(all.filter((label) => chosen.has(label.id)).map((label) => label.id))
      return
    }
```
- Что делает: без сделки (`dealId` — null) выбор сразу уходит в `onChange`, в порядке справочника. 21-я метка не ставится, показывается тот же текст, что у отказа сервера.
- Почему здесь: тикет, пункт 3: «Режим "до создания сделки" отдаёт выбранные `labelIds` наружу без запросов (для окна "Нова угода")». Предел 20 — из тикета 42 (`MAX_LABELS_PER_DEAL` в `apps/api/src/deals/labels.ts`); в `packages/shared` его нет, поэтому клиент держит свою копию в `deal-labels-api.tsx`.
- Без него: окно «Нова угода» дало бы выбрать 21 метку, и `POST /v1/deals` отказал бы уже после заполнения всей формы.
- Требование: [Что сделать](../issues/01-deal-labels-web-components.md#что-сделать), п. 3
- Риски и пробелы test-ов: копия предела 20 не связана с сервером. Если предел на сервере изменят, тест клиента этого не заметит.

## 4. Без права — только чтение

Code: `apps/web/src/components/deal-labels/label-picker.tsx:56-63` · key lines: 56, 62, 63
```tsx
  const canChange = can(permissions, 'deals', dealId === null ? 'create' : 'edit')

  if (labels.isPending) return <Skeleton lines={3} label={t('picker.loading')} />
  if (labels.isError) return <Notice kind="alert">{t('picker.failed')}</Notice>
  const all = labels.data

  if (!canChange) {
    const chosen = labelsOf(value, all)
```
- Что делает: у сделки нужно право «угоди: змінювати», до создания сделки — «угоди: створювати». Без права видны только выбранные метки чипами, без флажков и поиска.
- Почему здесь: тикет, пункт 3: «Без права "сделки: изменять" — только чтение». Право «створювати» для режима «до создания» тикет не называет: окно «Нова угода» без него не открыть, решение исполнителя. Охват роли (своя или чужая сделка) клиент не знает, его проверяет сервер (403).
- Без него: пользователь без права видел бы флажки, а каждое нажатие получало бы 403.
- Требование: [Done when](../issues/01-deal-labels-web-components.md#done-when), п. 1
- Риски и пробелы test-ов: охват изменения роли не проверяется на клиенте. Сделку вне охвата сервер отклонит, и флажок вернётся.

## 5. Полоска: метки из справочника, удалённых не видно

Code: `apps/web/src/components/deal-labels/label-stripe.tsx:11-17` · key lines: 15, 16
```tsx
export function labelsOf(
  labelIds: readonly string[],
  labels: readonly DealLabelSummary[],
): DealLabelSummary[] {
  const wanted = new Set(labelIds)
  return labels.filter((label) => wanted.has(label.id))
}
```
- Что делает: из `labelIds` сделки остаются только метки, которые есть в справочнике, и в его порядке. `LabelStripe` рисует по части полоски на метку, а названия через запятую ставит в `aria-label` и `title`. Пустой результат — полоски нет.
- Почему здесь: тикет, пункт 2: «подсказка и доступное имя — названия; метка, которой уже нет в справочнике, не показывается».
- Без него: метка, удалённая в другой вкладке, оставила бы на карточке часть полоски без цвета и названия.
- Требование: [Done when](../issues/01-deal-labels-web-components.md#done-when), п. 2
- Риски и пробелы test-ов: happy-dom не раскладывает страницу, поэтому то, что части делят ширину поровну, видно только на скриншотах.

## 6. Справочник — один запрос на экран

Code: `apps/web/src/components/deal-labels/deal-labels-api.tsx:162-170` · key lines: 166, 168
```tsx
/** Справочник меток проекта: один запрос на экран, кэш по проекту. */
export function useDealLabels(projectId: string) {
  const api = useDealLabelsApi()
  return useQuery({
    queryKey: dealLabelsQueryKey(projectId),
    queryFn: () => api.list(projectId),
    staleTime: LABELS_STALE_MS,
  })
}
```
- Что делает: ключ кэша — `projectQueryKey(projectId, 'deal-labels')`, поэтому у каждого проекта свой кэш. `staleTime` 5 минут не даёт каждому новому подписчику (карточке канбана) перезапрашивать список.
- Почему здесь: тикет, пункт 1: «один запрос на экран, кэш по проекту». Без `staleTime` TanStack Query считает данные устаревшими сразу, и каждый новый подписчик запрашивал бы список заново.
- Без него: каждая новая карточка канбана на экране слала бы свой запрос справочника.
- Требование: [Что сделать](../issues/01-deal-labels-web-components.md#что-сделать), п. 1
- Риски и пробелы test-ов: правки справочника (тикет 25) должны сами сбрасывать кэш по `dealLabelsQueryKey`. Иначе экран до 5 минут показывает старый список.

## 7. Цвета: подпись плашки не ниже AA на каждом фоне темы

Code: `apps/web/src/components/deal-labels/deal-labels-css.test.ts:84-93` · key lines: 86, 87, 91
```ts
      for (const ground of GROUNDS) {
        it(`${color}, ${theme}: подпись плашки на подложке поверх --${ground} — не ниже AA`, () => {
          const ink = parse(token(labelsCss, theme, `deal-label-${color}-ink`))
          const wash = over(
            parse(token(labelsCss, theme, `deal-label-${color}-wash`)),
            parse(token(tokensCss, theme, ground)),
          )
          expect(contrast(ink, wash)).toBeGreaterThanOrEqual(AA)
        })
      }
```
- Что делает: у каждого из 8 ключей `DEAL_LABEL_COLORS` есть в `deal-labels.css` три токена в каждой теме: цвет (точка и полоска), полупрозрачная подложка и подпись. Тест накладывает подложку на каждый фон темы из `styles/tokens.css` и требует контраст подписи не ниже 4,5 : 1. Так же устроен `styles/tokens.test.ts`.
- Почему здесь: тикет, пункт 4 и пункт 3 «Done when». Токены лежат в `components/deal-labels/deal-labels.css`, а не в `styles/tokens.css`: тикет называет среди своих файлов только `components/deal-labels/**`.
- Без него: жёлтая подпись на жёлтой подложке в светлой теме читалась бы с контрастом около 2 : 1 (мутант `#d9a400` роняет тест).
- Требование: [Done when](../issues/01-deal-labels-web-components.md#done-when), п. 3
- Риски и пробелы test-ов: контраст части полоски и точки с фоном (3 : 1 для графики) тест не проверяет. Название там всегда есть текстом или в подсказке.

## 8. Что сознательно не меняли

- Компоненты никуда не подключены: карточка канбана, «Підсумок», «Нова угода», настройки и фильтр — тикеты 10, 26, 22, 25 и 27.
- Клиент лежит в `deal-labels-api.tsx`, а не в `.ts`, как пишет тикет: в файле есть провайдер контекста с JSX, как в `custom-fields-api.tsx`.

## 9. Как проверено

- `pnpm vitest run apps/web/src/components/deal-labels apps/web/src/i18n/i18n.test.ts` — 5 файлов, 131 тест, exit 0.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (8): без отката флажка, без режима «только чтение», предел `>` вместо `>=`, поиск по началу названия, запросы в режиме «до создания», полоска с удалёнными метками, светлая жёлтая подпись низкого контраста, справочник без `staleTime`. Каждый роняет хотя бы один тест.
- Скриншоты 1440 px, светлая и тёмная темы: Playwright `page.screenshot()` страницы-стенда с компонентами ветки (vite build и vite preview, API — фейк).

## Проверить себя

1. Почему флажок после отказа сервера возвращается сам, хотя кода «снять отметку» в обработчике ошибки нет?
   - Ответ: Флажок показывает `pending`, пока идёт запрос, а потом — `value`. Отказ не вызывает `onChange`, а `settle` убирает запись из `pending`, и флажок снова берёт старое `value`.
   - Строки: `apps/web/src/components/deal-labels/label-picker.tsx:101-111`
2. Почему метка, которой нет в справочнике, не попадает в полоску, даже если она есть в `labelIds` сделки?
   - Ответ: `labelsOf` идёт по справочнику и берёт из него только метки с id из `labelIds`. id без метки в справочнике просто не с чем сопоставить.
   - Строки: `apps/web/src/components/deal-labels/label-stripe.tsx:11-17`
3. Почему тест контраста накладывает подложку на фон темы, а не сравнивает подпись с цветом подложки напрямую?
   - Ответ: Подложка полупрозрачная. Что видит глаз, зависит от фона под ней, поэтому контраст считается для каждого фона темы после наложения.
   - Строки: `apps/web/src/components/deal-labels/deal-labels-css.test.ts:84-93`

## 10. Что нашёл review и что осталось

> VERIFIED
> Noted: решение без владельца — режим «до создания сделки» требует права «угоди: створювати» (в тикете названо только «угоди: змінювати»); предел 20 меток у сделки продублирован на клиенте (сервер — apps/api/src/deals/labels.ts:35), общий источник в packages/shared — долг.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 81603
> - Не проверил (could not verify): полные `pnpm test` и `pnpm e2e` локально не запускались (rules.md), их покрывает зелёный CI; компоненты ещё не подключены к экранам приложения — снята тестовая страница.
> - Не проверил (could not verify): решение без владельца — режим «до создания сделки» требует права «угоди: створювати»; в тикете этого нет, исполнитель указал сам.

Code: `apps/api/src/deals/labels.ts:35-35` · key lines: 35

```ts
export const MAX_LABELS_PER_DEAL = 20
```
