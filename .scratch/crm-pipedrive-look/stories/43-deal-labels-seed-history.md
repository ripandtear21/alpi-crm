# Code story — crm-pipedrive-look 43: Метки в seed и в истории сделки

Kind: pr · Epic: crm-pipedrive-look · Ticket: 43 · PR: - · Language: ru

## 1. Что было не так

Тикеты 41 и 42 завели метки сделок и их запись в историю (поле `labels`, списки id), но `pnpm seed` меток не создавал: экраны меток эпика (настройки, канбан, «Підсумок», фильтр «Мітки») не на чем было проверить. История сделки показывала изменение меток как есть — `labels: <uuid>,<uuid> → <uuid>`.
- Требование: [Что сделать](../issues/43-deal-labels-seed-history.md#что-сделать)

## 2. План: 4–5 меток проекта и метки у части сделок

Code: `apps/api/src/seed/labels-plan.ts:73-90` · key lines: 74, 75, 77, 85, 89
```ts
  for (const deal of project.deals) {
    if (!random.chance(WITH_LABELS)) continue
    const count = random.weighted(COUNT_WEIGHTS) + 1
    const keys = new Set<string>()
    while (keys.size < Math.min(count, labels.length)) keys.add(random.pick(labels).key)
    deals.push({ dealKey: deal.key, labelKeys: byPosition(keys) })
  }
  // Метка, которая случайно не попала ни на одну сделку, — сделкам плана без меток по порядку:
  // каждую метку справочника видно на канбане и в фильтре.
  const used = new Set(deals.flatMap((d) => d.labelKeys))
  const labelled = new Set(deals.map((d) => d.dealKey))
  const free = project.deals.filter((deal) => !labelled.has(deal.key))
  for (const label of labels) {
    if (used.has(label.key)) continue
    const deal = free.shift()
    if (!deal) break
    deals.push({ dealKey: deal.key, labelKeys: [label.key] })
  }
```
- Что делает: около 30 % сделок плана получают одну или две метки в порядке справочника. Метка, не попавшая ни на одну сделку, ставится первой свободной сделке плана. В ALPI пять меток, во «Франч» четыре (`ALPI_LABELS`, `FRANCH_LABELS`).
- Почему здесь: тикет называет `apps/api/src/seed/**`. План — чистая функция с отдельным генератором (`LABELS_SEED_OFFSET` в `plan.ts`), как у задач и истории: люди, сделки, приём и задачи при том же зерне не меняются.
- Без него: метки стояли бы на всех сделках или ни на одной, а при малом `--scale` какая-то метка могла бы не стоять нигде.
- Требование: [Что сделать](../issues/43-deal-labels-seed-history.md#что-сделать), п. 1
- Риски и пробелы test-ов: `labels-plan.test.ts` проверяет 4–5 меток, долю сделок, порядок и что каждая метка стоит. Отдельный тест собирает план с выключенным `addLabels` (`vi.doMock`) и сравнивает весь остальной план.

## 3. Запись: метка плана ставится только новой сделке или новой метке

Code: `apps/api/src/seed/labels-store.ts:68-76` · key lines: 69, 72, 73
```ts
  const links = plan.deals.flatMap(({ dealKey, labelKeys }) => {
    const dealId = dealIds.get(dealKey)
    if (!dealId) return []
    return labelKeys.flatMap((labelKey) => {
      const labelId = labels.ids.get(labelKey)
      if (!labelId || !(createdDeals.has(dealKey) || createdLabels.has(labelKey))) return []
      return [{ project_id: pid, deal_id: dealId, label_id: labelId, created_by: adminId }]
    })
  })
```
- Что делает: `writeLabels` идёт той же транзакцией `writeProject`, после сделок. Метки справочника досоздаются через `ensure` с пометкой `external_link` (`deal_label`). Ручная метка с тем же названием остаётся, метка плана тогда не создаётся. Метка на сделку ставится, только если сделка или метка созданы этим запуском.
- Почему здесь: у строки `deal_label_link` нет своего id, пометить её ссылкой seed нельзя. Отличить «ещё не ставили» от «человек снял» можно только по тому, что новое в этом запуске.
- Без него: повторный `pnpm seed` возвращал бы метку, которую человек снял со сделки seed. А на базе, где сделки seed были ещё до меток, метки не встали бы ни на одну сделку.
- Требование: [Done when](../issues/43-deal-labels-seed-history.md#done-when), п. 1
- Риски и пробелы test-ов: `seed.test.ts` удаляет справочник «Франч» и снимает одну метку в ALPI руками, потом повторяет seed. Метки «Франч» возвращаются с тем же числом постановок, снятая в ALPI не возвращается. Тест «повторный запуск не меняет числа записей» считает и `deal_label`, и `deal_label_link`.

## 4. --reset: удаляются только метки seed

Code: `apps/api/src/seed/labels-store.ts:87-100` · key lines: 94, 95, 97
```ts
export async function resetLabels(db: Trx, pid: string): Promise<void> {
  const marked = (table: 'deal_label' | 'deal') => sql`(
    select l.entity_id from external_link l
    where l.project_id = ${pid} and l.source = ${SEED_SOURCE} and l.entity_type = ${table}
  )`
  await sql`
    delete from deal_label d
    where d.project_id = ${pid} and d.id::text in ${marked('deal_label')}
      and not exists (
        select 1 from deal_label_link x
        where x.label_id = d.id and x.deal_id::text not in ${marked('deal')}
      )
  `.execute(db)
}
```
- Что делает: `resetProjects` зовёт это после удаления сделок seed. Удаляются помеченные метки, кроме метки, которая стоит на сделке не из seed: её держит ручная запись. Ручная метка не помечена, остаётся и держит проект (`hasHandMadeData` в `store.ts` проверяет `deal_label`).
- Почему здесь: тикет, Done when п. 1: «`--reset` удаляет только созданные seed метки». Правило «запись seed, на которую ссылается ручная, остаётся» — из заголовка `resetProjects`.
- Без него: метки seed оставались бы после сброса. А ручная метка в проекте, где больше ничего ручного нет, уходила бы вместе с проектом.
- Требование: [Done when](../issues/43-deal-labels-seed-history.md#done-when), п. 1
- Риски и пробелы test-ов: решено без владельца, подтвердить: `--reset` снимает метку seed и со сделок seed, которые пережили сброс (их держат ручные участник, строка товара или заметка). Постановку метки руками от постановки seed не отличить, и она сделку не держит. Тест сброса проверяет ручную метку, метку seed на ручной сделке и проект «Франч», который держит одна ручная метка.

## 5. История: названия меток из справочника, «видалена мітка»

Code: `apps/web/src/routes/deals/$dealId/deal-changes.tsx:132-142` · key lines: 134, 135, 139, 141
```tsx
function LabelNames({ value }: { value: unknown }) {
  const { t } = useTranslation('deal-card')
  const projectId = useCurrentProject().current?.id ?? ''
  const labels = useDealLabels(projectId)
  if (!Array.isArray(value)) return <b>{String(value ?? '—')}</b>
  if (value.length === 0) return <b>—</b>
  // Пока справочник не пришёл, ни названий, ни «видалена мітка»: id людям не показываются.
  if (!labels.data) return <b>…</b>
  const names = new Map(labels.data.map((label) => [label.id, label.name]))
  return <b>{value.map((id) => names.get(String(id)) ?? t('changes.deletedLabel')).join(', ')}</b>
}
```
- Что делает: строка поля `labels` выводится как «Мітки: VIP → VIP, Призначена зустріч». Id, которого нет в справочнике, показывается как «видалена мітка», пустой список — «—». Справочник берётся готовым клиентом тикета 01 (`useDealLabels`, кэш по проекту).
- Почему здесь: тикет называет `deal-changes.tsx`. Справочник запрашивает только этот компонент, поэтому строки других полей его не ждут. Проект берётся из `useCurrentProject`: так не нужно трогать `deal-card-page.tsx`, его нет в списке файлов тикета.
- Без него: в истории стояли бы uuid меток.
- Требование: [Done when](../issues/43-deal-labels-seed-history.md#done-when), п. 2 и 3
- Риски и пробелы test-ов: `deal-changes.test.tsx` проверяет названия, прочерк, «видалена мітка» по-украински и «удалённая метка» по-русски. Ещё он проверяет, что до ответа справочника нет ни id, ни «удалена», и что строка другого поля справочник не запрашивает. Ошибка загрузки справочника оставляет «…»: отдельного текста для неё нет.

## 6. Что сознательно не меняли

- `apps/api/src/cli/seed.ts` нет в списке файлов тикета: в выводе команды нет строк о метках, а счётчиков, которые некому читать, нет.
- Изменения меток в истории seed не создаёт: тикет просит только показ, а метки на сделки seed ставит прямой вставкой, без записи в историю (как сделки).
- Модуль формата `apps/web/src/format/` метке не нужен: в строке нет дат и чисел.

## 7. Как проверено

- `pnpm vitest run apps/api/src/cli/seed.test.ts` — 24 из 25 зелёные. Упал тест меток: готовые дубли приёма — тоже сделки плана, но с ключом не `deal-…`. Проверку исправили на «только сделки seed». После этого прогон `-t "ALPI: 3 воронки|метки сделок (тикет|метки, удалённые руками"` — exit 0. Код seed между прогонами не менялся.
- Мутанты (каждый дал красный тест): без условия «новая сделка или новая метка», без `createdLabels`, без `not exists` в `resetLabels`, без ожидания справочника в `LabelNames`, `addLabels` на генераторе задач до `addTasks`.
- `pnpm vitest run apps/api/src/seed/labels-plan.test.ts` — exit 0
- `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-changes.test.tsx apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx apps/web/src/i18n/i18n.test.ts` — exit 0
- `gate fast` (lint, typecheck) — exit 0

## Проверить себя

1. Почему повторный `pnpm seed` не возвращает метку, которую человек снял со сделки seed, но ставит метки, если их справочник удалили?
   - Ответ: Метка ставится, только если сделка или метка созданы этим запуском. Сделка старая и метка старая — постановки нет. Удалённая метка создаётся заново, и все её постановки — новые.
   - Строки: `apps/api/src/seed/labels-store.ts:72-73`
2. Почему `--reset` удаляет метку seed, стоящую на сделке seed, но оставляет её на ручной сделке?
   - Ответ: Удаление проверяет только сделки без пометки seed: ручная сделка держит метку. Постановку метки на сделке seed руками от постановки seed не отличить.
   - Строки: `apps/api/src/seed/labels-store.ts:94-97`
3. Почему история не пишет «видалена мітка», пока справочник грузится?
   - Ответ: До ответа справочника имён нет вообще, и любой id выглядел бы удалённым. Поэтому до ответа выводится «…», а id на экран не попадают.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-changes.tsx:139-141`

## 8. Что нашёл review и что осталось

> VERIFIED
> Dismissed: [low] у пункта «pnpm verify зелёный (CI)» нет строки evidence — строку ci-check pass со ссылкой на зелёный запуск 47652858992 пишет land в документах закрытия (prs[].evidence), а не исполнитель.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 92367
> could not verify: остальные 20 тестов seed.test.ts локально не запускались (полный файл прогнал CI); мутанты исполнителя в labels-store.ts не повторялись; дизайн-спецификации для строки истории не было — сравнение с соседними строками.
