# Code story — crm-intake 14: Слияние контактов: выбор сделок, когда их много

Kind: pr · Epic: crm-intake · Ticket: 14 · PR: - · Language: ru

## 1. Что было не так

У клиента может быть сколько угодно открытых сделок. Окно слияния показывало каждое сочетание сделок двух контактов в воронке отдельным блоком: по пять сделок у контакта — 25 блоков. Сервер отдавал все сочетания, и одна сделка приходила в ответе много раз.
- Требование: [Что сделать](../issues/14-merge-window-many-deals.md#что-сделать)

## 2. Сервер: сделки, а не сочетания

Code: `apps/api/src/merge/contacts.ts:254-276` · key lines: 265, 266, 275
```ts
async function mergeableDeals(ctx: MergeContext, pair: MergePair): Promise<MergeableDeal[]> {
  const rows = await ctx.db
    .selectFrom('deal as d')
    .innerJoin('pipeline as p', 'p.id', 'd.pipeline_id')
    .select([
      'd.id',
      'd.primary_contact_id as contactId',
      'd.owner_id as ownerId',
      'd.pipeline_id as pipelineId',
      'p.name as pipelineName',
    ])
    .where('d.primary_contact_id', 'in', [pair.survivorId, pair.mergedId])
    .where('d.status', '=', 'open')
    .where('d.archived_at', 'is', null)
    .where('d.deleted_at', 'is', null)
    .where('d.merged_into_id', 'is', null)
    .orderBy('p.position')
    .orderBy('d.pipeline_id')
    .orderBy('d.created_at')
    .orderBy('d.id')
    .execute()
  return rows.filter((row) => dealsAllowed(ctx, [row.ownerId]))
}
```
- Что делает: одним запросом читает открытые неархивные сделки обоих контактов и оставляет те, на которые у пользователя есть право. По этому же списку проверяются выбранные пары, до блокировки сделок и после неё.
- Почему здесь: `mergeableDeals` названа в тикете.
- Без него: ответ рос бы как произведение: по двадцать сделок у контакта дали бы 400 сочетаний.
- Требование: [Что сделать](../issues/14-merge-window-many-deals.md#что-сделать)
- Риски и пробелы test-ов: предела на число сделок нет, список полный. Тест — по десять сделок у контакта и вторая воронка.

## 3. Предпросмотр: по воронкам, без намёка на чужие сделки

Code: `apps/api/src/merge/contacts.ts:459-489` · key lines: 477, 478, 486
```ts
async function mergeableDealsPreview(
  ctx: MergeContext,
  pair: MergePair,
  deals: readonly MergeableDeal[],
): Promise<MergeableDealsPreview[]> {
  const pipelines = [...new Map(deals.map((deal) => [deal.pipelineId, deal.pipelineName]))]
  const groups = pipelines
    .map(([id, name]) => {
      const idsOf = (contactId: string) =>
        deals
          .filter((deal) => deal.pipelineId === id && deal.contactId === contactId)
          .map((deal) => deal.id)
      return {
        pipeline: { id, name },
        survivorIds: idsOf(pair.survivorId),
        mergedIds: idsOf(pair.mergedId),
      }
    })
    .filter((group) => group.survivorIds.length > 0 && group.mergedIds.length > 0)
  const rows = await reloadDeals(
    ctx,
    groups.flatMap((group) => [...group.survivorIds, ...group.mergedIds]),
  )
  const views = new Map((await dealViews(ctx, rows)).map((view) => [view.id, view]))
  const viewsOf = (ids: readonly string[]) => ids.flatMap((id) => views.get(id) ?? [])
  return groups.map(({ pipeline, survivorIds, mergedIds }) => ({
    pipeline,
    survivorDeals: viewsOf(survivorIds),
    mergedDeals: viewsOf(mergedIds),
  }))
}
```
- Что делает: раскладывает сделки по воронкам: отдельно оставшегося контакта, отдельно скрываемого. Воронка, где право есть на сделки только одного из двух, в ответ не попадает.
- Почему здесь: пункт 1 тикета — список по воронкам, пункт 4 — чужие сделки не раскрываются. Прежнее окно такую воронку тоже не показывало.
- Без него: своя сделка скрываемого контакта в воронке, где у оставшегося только чужая, выдала бы, что чужая там есть.
- Требование: [Что сделать](../issues/14-merge-window-many-deals.md#что-сделать)
- Риски и пробелы test-ов: поле ответа сменилось: `dealPairs` на `mergeableDeals`. Его читают только карточка контакта и экран «Дублі», ключу API маршрут закрыт. Вкладка, открытая до обновления, покажет ошибку в окне слияния, пока её не перезагрузят.

## 4. Проверка пар: правила прежние

Code: `apps/api/src/merge/contacts.ts:296-316` · key lines: 308, 309, 310
```ts
function pairsRefusal(
  allowed: readonly MergeableDeal[],
  chosen: readonly MergePair[],
): Refusal<MergeErrorCode> | null {
  const byId = new Map(allowed.map((deal) => [deal.id, deal]))
  const used = new Set<string>()
  for (const { survivorId, mergedId } of chosen) {
    const kept = byId.get(survivorId)
    const hidden = byId.get(mergedId)
    const fits =
      kept !== undefined &&
      hidden !== undefined &&
      kept.contactId !== hidden.contactId &&
      kept.pipelineId === hidden.pipelineId
    if (!fits || used.has(survivorId) || used.has(mergedId)) {
      return refuse(422, 'MERGE_DEAL_PAIR_INVALID', { dealId: survivorId })
    }
    used.add(survivorId).add(mergedId)
  }
  return null
}
```
- Что делает: пара годится, если обе сделки в списке разрешённых, принадлежат разным контактам и лежат в одной воронке, и ни одна не занята другой парой.
- Почему здесь: проверку пар называет тикет. Раньше пара искалась среди готовых сочетаний, теперь те же условия записаны явно.
- Без него: можно было бы объединить чужую сделку, сделки разных воронок или одну сделку дважды.
- Требование: [Что сделать](../issues/14-merge-window-many-deals.md#что-сделать)
- Риски и пробелы test-ов: на чужую и на несуществующую сделку ответ один, `422 MERGE_DEAL_PAIR_INVALID`. Каждое условие убиралось по очереди, тесты краснели.

## 5. Окно: выбор у каждой сделки

Code: `apps/web/src/routes/contacts/merge/merge-dialog.tsx:343-387` · key lines: 347, 352, 377, 379
```tsx
                const own = chosen.find(
                  (choice) => choice.keepDealId === deal.id || choice.mergeDealId === deal.id,
                )
                const others = chosen.filter((choice) => choice !== own)
                const busy = new Set([...taken, ...others.flatMap(Object.values)])
                const partner = survivorDeals.find(
                  (item) => own?.keepDealId === item.id || own?.mergeDealId === item.id,
                )
                const keepsOwn = own?.keepDealId === deal.id
                const pairWith = (id: string) =>
                  keepsOwn
                    ? { keepDealId: deal.id, mergeDealId: id }
                    : { keepDealId: id, mergeDealId: deal.id }
                return (
                  <li key={deal.id} className="merge-pair">
                    <div className="merge-pair__choice">
                      <div>
                        {deal.title}
                        <span className="merge-pair__meta">{meta(deal)}</span>
                      </div>
                      <Select
                        aria-label={t('merge.dealPairs.choice', {
                          title: deal.title,
                          meta: meta(deal),
                        })}
                        value={partner?.id ?? ''}
                        onChange={(event) =>
                          onChange(
                            event.target.value === ''
                              ? others
                              : [...others, pairWith(event.target.value)],
                          )
                        }
                      >
                        <option value="">{t('merge.dealPairs.separate')}</option>
                        {survivorDeals.map((item) => (
                          <option key={item.id} value={item.id} disabled={busy.has(item.id)}>
                            {t(`merge.dealPairs.${busy.has(item.id) ? 'withBusy' : 'with'}`, {
                              title: item.title,
                              meta: meta(item),
                            })}
                          </option>
                        ))}
                      </Select>
                    </div>
```
- Что делает: у сделки скрываемого контакта — список: «Лишити окремою» или сделка оставшегося контакта. Сделка, занятая другой парой, недоступна, и в её строке сказано почему. У названия стоят сумма и день создания. Когда пара выбрана, под строкой видно, какая сделка останется, и кнопка «Поміняти».
- Почему здесь: пункты 2–4 тикета. Окно карточки контакта и окно экрана «Дублі» берут один компонент. Блок стоит после «Що перейде»: он бывает длинным, а прокручивается тело окна.
- Без него: человек искал бы нужную пару среди всех сочетаний.
- Требование: [Что сделать](../issues/14-merge-window-many-deals.md#что-сделать)
- Риски и пробелы test-ов: тесты и снимки — на подставном API. Каждый выбор держит все сделки оставшегося в воронке; при сотнях сделок у обоих контактов список станет тяжёлым, в коде об этом пометка.

## 6. Окно: о снятой паре сначала говорят, потом сливают

Code: `apps/web/src/routes/contacts/merge/merge-dialog.tsx:105-129` · key lines: 107, 114, 122
```tsx
  async function confirm() {
    if (!merged || !preview.isSuccess) return
    if (pairs.takeDropped()) {
      message.show(t('merge.errors.MERGE_DEAL_PAIR_INVALID'))
      return
    }
    message.clear()
    setSending(true)
    try {
      await merges.merge(projectId, survivor.id, merged.id, pairs.of(merged.id))
      dropMovedTasks(queryClient, projectId)
      onMerged(survivor.id)
    } catch (failure) {
      message.show(errorText(failure))
      // Сделки изменились: список в окне — заново. При обрыве сети не перечитываем: отказ
      // предпросмотра закрыл бы кнопку, и повторить слияние было бы нечем.
      if (failure instanceof MergesApiError && failure.code === 'MERGE_DEAL_PAIR_INVALID') {
        void preview.refetch().then(({ data, isSuccess }) => {
          if (isSuccess) pairs.settle({ [merged.id]: data.mergeableDeals })
        })
      }
    } finally {
      setSending(false)
    }
  }
```
- Что делает: если из выбранных пар снялась хоть одна, нажатие ничего не отправляет: у кнопок появляется сообщение, следующее нажатие отправляет выбор без этой пары. Если об этом сообщил отказ сервера, повтор уходит сразу. Второй щелчок двойного нажатия не считается.
- Почему здесь: находка проверки PR #460. Список в открытом окне перечитывается сам, например при возврате на вкладку. Сделку из пары закрыли — пара снималась, и первое же нажатие сливало контакты без неё.
- Без него: человек уверен, что сделки объединены, а они остались отдельными.
- Требование: [Что сделать](../issues/14-merge-window-many-deals.md#что-сделать)
- Риски и пробелы test-ов: сообщение стоит в подвале окна, он виден при любой прокрутке. Тесты есть для обоих окон; объявление программой чтения с экрана проверено по роли `alert` и новому элементу, а не самой программой.

## 7. Окно: выбор без снятой пары

Code: `apps/web/src/routes/contacts/merge/use-deal-pairs.tsx:68-73` · key lines: 69, 71
```tsx
    takeDropped(): boolean {
      if (!dropped) return false
      setLost(false)
      setChosen(current)
      return true
    },
```
- Что делает: `dropped` — среди выбранных пар есть такая, сделки которой в последнем списке нет. Функция запоминает выбор без неё и отвечает «сказать человеку». Остальные пары остаются.
- Почему здесь: правило одно для карточки контакта и экрана «Дублі», поэтому оно в общем файле, а не в каждом окне.
- Без него: второе нажатие снова остановилось бы на той же паре, и слить контакты было бы нельзя.
- Требование: [Что сделать](../issues/14-merge-window-many-deals.md#что-сделать)
- Риски и пробелы test-ов: если до нажатия изменить другую сделку, снятая пара не забывается, на это есть тест. После неудачного перечитывания и «Спробувати ще раз» сообщение появится второй раз.

## 8. Настройки «Джерела»: окно не закрывается от сбоя списка

Code: `apps/web/src/routes/settings/intake-sources/intake-sources-page.tsx:155-162` · key lines: 155
```tsx
  const page = loadFailed(list) ? (
    <section>
      <h1>{t('title')}</h1>
      <p className="ui-notice" role="alert">
        {t('loadFailed')}
      </p>
    </section>
  ) : (
```
- Что делает: сообщение «не удалось загрузить» теперь занимает место страницы, а окна рисуются рядом с ней. Раньше оно заменяло и страницу, и открытое окно.
- Почему здесь: замечание проверки PR #459, передано в задании этого тикета.
- Без него: сервер ответил ошибкой и на правку, и на перечитывание списка — выбор пропадал. Так же пропадал новый ключ источника, который показывается один раз.
- Требование: [Источник заявок, тикет 13](../issues/13-source-new-deal-mode.md#что-сделать)
- Риски и пробелы test-ов: два новых теста, оба краснели до правки. Окна отключения и создания отдельно не проверялись, они стоят рядом.

## 9. Что сознательно не меняли

Запрос слияния и поле `deal_pairs`, права, коды отказов, порядок блокировок и отмена слияния прежние. Миграции нет. `docs/setup/integrations-api.md` не менялся: слияние ключу API закрыто, а настройка источника там уже описана. В описании `GET /v1/deals` и в ADR 0003 уточнено, что заявка дополняет открытую сделку, только если так настроен источник; само решение ADR не изменилось.

## 10. Как проверено

- `gate fast` (lint и typecheck) — код выхода 0.
- Тесты затронутых модулей API и клиента — код выхода 0. До правки шесть тестов слияния и два теста настроек краснели.
- Восемь правил испорчены по очереди, каждый раз тесты краснели: воронка пары, контакты пары, сделка в двух парах, права, воронка с одной стороной, занятая сделка в списке, сделка, скрытая другим слиянием, «Поміняти». После первой проверки PR — ещё шесть, после второй — двенадцать, все о снятой паре и сообщении о ней. До правок по второй проверке краснели девять тестов.
- Снимки: две сделки и двадцать, 390 и 1440 px, обе темы, uk и ru; окно «Дублі» — с двадцатью; сообщение о снятой паре — в обоих окнах. Горизонтальной прокрутки нет, кнопки окна видны, на телефоне поля и кнопки не ниже 44 px.
- Не проверено здесь: полный набор тестов и e2e, их запускает CI. Первый прогон CI упал на шагах 8–9 `crm-intake-acceptance`: поиск «Буде приховано» без точного совпадения попадал в пояснение над списком. Поиск исправлен и проверен в браузере на настоящем окне с подставным API; сам сценарий локально не запускался.

## Проверить себя

1. У скрываемого контакта есть моя открытая сделка, а у оставшегося в той же воронке — только чужая. Что покажет окно?
   - Ответ: об этой воронке ничего. Объединять не с чем, а строка о ней сказала бы, что чужая сделка там есть.
   - Строки: `apps/api/src/merge/contacts.ts:459-489`
2. Человек выбрал пару, а сделку за это время закрыли. Что будет?
   - Ответ: ничего не объединится. Список разрешённых сделок читается ещё раз после блокировки, закрытой в нём нет, и ответ — отказ.
   - Строки: `apps/api/src/merge/contacts.ts:254-276`, `apps/api/src/merge/contacts.ts:296-316`
3. Почему сделку, выбранную в одной строке, нельзя выбрать в другой, хотя её видно?
   - Ответ: сделка входит не больше чем в одну пару. Её оставили в списке с пометкой, чтобы было ясно, куда она делась.
   - Строки: `apps/web/src/routes/contacts/merge/merge-dialog.tsx:343-387`

## 11. Что нашёл review и что осталось

> NARROW: VERIFIED
>
> Тикет crm-intake/14, проверена голова 399b623a. Слияние без выбранной пары с первого нажатия исправлено на карточке контакта и на странице «Дублі».
>
> Act on: none
> CI: прогон 51418585173 на 399b623a — зелёный.
>
> Could not verify: удержание Enter и программа чтения с экрана в настоящем браузере.
> Consider: none
> Noted: `apps/web/src/routes/contacts/merge/merge-dialog.tsx:148`, `apps/web/src/routes/duplicates/duplicates-page.tsx:496` [low] — удержание Enter может показать сообщение и сразу отправить слияние; `duplicates-page.tsx:442` [low] — в группе из трёх записей после отказа на втором слиянии сообщение просит повторить, а кнопки уже нет, окно надо открыть заново.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 315423

Code: `apps/web/src/routes/contacts/merge/merge-dialog.tsx:148-148` · key lines: 148

```tsx
              if (!isRepeatClick(event)) void confirm()
```

Code: `apps/web/src/routes/duplicates/duplicates-page.tsx:496-496` · key lines: 496

```tsx
                if (!isRepeatClick(event)) void confirm()
```
