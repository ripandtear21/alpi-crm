# Code story — crm-filters 29: Стартовые фильтры вместо встроенных: обычные общие фильтры проекта, одно название, без дублей при переносе из Pipedrive

Kind: pr · Epic: crm-filters · Ticket: 29 · PR: - · Language: ru

## 1. Что было не так

Тикет 06 сделал четыре фильтра («Усі відкриті без задач», «Усі програні», «Застояні», «Старші трьох місяців») встроенными. API отказывал в их изменении и удалении (`403 BUILTIN_FILTER_READONLY`), ставил их в начало списка, а название на языке интерфейса выбирал клиент. Владелец решил 2026-12-04: в нашем Pipedrive это обычные фильтры, их назвали люди. Значит, это стартовый набор общих фильтров проекта: они меняются и удаляются как любой общий фильтр, у каждого одно название, а перенос из Pipedrive не создаёт для них дублей.
- Требование: [Что сделать](../issues/29-starter-filters-editable.md#что-сделать)

## 2. База: у стартового может появиться автор

Code: `packages/db/migrations/0044_starter_filters.ts:25-36` · key lines: 31, 32, 35
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table saved_filter
      drop constraint saved_filter_one_owner,
      drop constraint saved_filter_builtin_project,
      add constraint saved_filter_one_owner check (
        num_nonnulls(owner_id, api_key_id) <= 1
        and (builtin_key is not null or num_nonnulls(owner_id, api_key_id) = 1)
      ),
      add constraint saved_filter_authorless_project
        check (num_nonnulls(owner_id, api_key_id) > 0 or visibility = 'project')
  `.execute(db)
```
- Что делает: автор фильтра — не больше одного из пользователя и ключа API. Без автора может быть только фильтр с `builtin_key`, и такой фильтр виден всему проекту. Раньше проверка требовала ровно одного владельца из трёх (пользователь, ключ, встроенный ключ), а встроенный мог быть только с видимостью `project`.
- Почему здесь: тикет, п. 5, просит ослабить эти две проверки «в той мере, в какой они мешают п. 1–2». Видимость «Тільки я» или «Моя команда» требует автора, иначе фильтр не видит никто.
- Без него: смена видимости стартового падала бы на проверке базы, и API отвечал бы 500.
- Требование: [Что сделать](../issues/29-starter-filters-editable.md#что-сделать), п. 1, 5
- Риски и пробелы test-ов: откат 0044 снимает `builtin_key` у стартового, у которого появился автор: он становится обычным фильтром автора. Это проверяет `packages/db/src/builtin-filters.test.ts`. Триггер 0042 не менялся: удалённый стартовый не возвращается.

## 3. Кто меняет стартовый фильтр без автора

Code: `apps/api/src/saved-filters/store.ts:188-197` · key lines: 189, 192, 193, 194
```ts
  if (access.isAdmin) return true
  if (isAuthorless(row)) {
    // Стартовый фильтр без автора (он всегда project): пользователь — с «общими фильтрами»,
    // ключ — ещё и с охватом сделок «все», как для создания фильтра project (spec.md, «API»).
    return viewer.type === 'user'
      ? hasStandalone(access.permissions, 'shared_filters')
      : sharesWithProject(access)
  }
  if (!isFilterAuthor(viewer, row)) return false
  return row.visibility === 'personal' || hasStandalone(access.permissions, 'shared_filters')
```
- Что делает: администратор меняет любой видимый фильтр. Стартовый без автора меняет пользователь с правом «общие фильтры», а ключ API — только с «общими фильтрами» и охватом сделок «все». Запрет «встроенный — никогда» и отказ `BUILTIN_FILTER_READONLY` убраны. Стартовый, у которого появился автор, дальше подчиняется правилу автора.
- Почему здесь: `canEditFilter` — единое правило для PATCH, DELETE и поля `canEdit` ответа. Правило для стартового записано в spec.md, «API», `PATCH /v1/filters/:id`.
- Без него: стартовый без автора не менял бы никто, кроме администратора: правило автора требует `owner_id` или `api_key_id`.
- Требование: [Done when](../issues/29-starter-filters-editable.md#done-when), п. 2; [spec.md «API»](../spec.md#api-тикеты-04-05-17)
- Риски и пробелы test-ов: тимлид с охватом «команда» меняет стартовый фильтр всего проекта, а ключ с таким же охватом — нет. Эту асимметрию записал тикет, оркестратор подтвердил её на раннем обзоре. Мутанты обеих ветвей красные в `apps/api/src/saved-filters/starter.test.ts`.

## 4. Новой видимости нужен автор — им становится тот, кто меняет

Code: `apps/api/src/saved-filters/service.ts:266-271` · key lines: 268, 269, 270
```ts
    // Стартовому фильтру без автора (тикет crm-filters/29) видимость personal или team нужна с
    // автором: им становится тот, кто меняет. Видимость и команду уже проверил placement().
    if (set.visibility !== undefined && set.visibility !== 'project' && isAuthorless(row)) {
      if (req.viewer.type === 'user') set.owner_id = req.viewer.userId
      else set.api_key_id = req.viewer.apiKeyId
    }
```
- Что делает: когда стартовый фильтр без автора делают личным или командным, автором становится пользователь или ключ, который меняет. Автор попадает в журнал (`before.ownerId` / `after.ownerId`).
- Почему здесь: код стоит после `placement()`. Поэтому сначала проходят прежние проверки видимости: ключу «Моя команда» — `422 NO_TEAM`, видимость `project` — только с «общими фильтрами» и охватом «все».
- Без него: проверка базы `saved_filter_authorless_project` отказала бы в записи, и API ответил бы 500.
- Требование: [Done when](../issues/29-starter-filters-editable.md#done-when), п. 3
- Риски и пробелы test-ов: у прочих общих фильтров автор при смене видимости не меняется (тикет этого не просит). Случай «ключ ставит стартовому команду — 422, автор не появляется» покрыт тестом.

## 5. Перенос из Pipedrive: со стартовым совпадает один фильтр

Code: `apps/api/src/pipedrive-filters/starter.ts:123-147` · key lines: 133, 134, 135, 137, 140, 141
```ts
export function planStarters(
  candidates: readonly StarterCandidate[],
  starters: readonly StarterRow[],
): StarterPlan {
  const matched = new Map<number, StarterRow>()
  const sameName = new Set<number>()
  for (const starter of starters) {
    const named = candidates
      .filter(
        (c) =>
          c.entity === 'deals' &&
          c.visibility === 'project' &&
          starterKeyOfName(c.name) === starter.key,
      )
      .sort((a, b) => a.pipedriveId - b.pipedriveId)
    const [first] = named
    for (const candidate of named) {
      if (candidate.existingId !== null) continue
      if (candidate === first && starter.linkedTo === null)
        matched.set(candidate.pipedriveId, starter)
      else sameName.add(candidate.pipedriveId)
    }
  }
  return { matched, sameName }
}
```
- Что делает: для каждого стартового фильтра проекта выбирает общие фильтры сделок Pipedrive с названием из списка его ключа. Название сравнивается без учёта регистра, пробелов по краям и «е»/«ё». Совпадает фильтр с наименьшим id, если стартовый ещё не связан с Pipedrive. Остальные новые фильтры с таким названием создаются отдельно. `loadStarters` даёт только стартовые без автора, с видимостью `project` и с текущим названием из списка. Удалённый, переименованный стартовый и стартовый, которому в CRM дали автора (сделали личным или командным, даже если потом вернули «проект»), не ищется. Строки стартовых блокируются (`FOR UPDATE`) до конца переноса.
- Почему здесь: тикет просит новый `starter.ts`, а таблицу сопоставления `map.ts` не трогать.
- Без него: «Застояні» из Pipedrive создавали бы второй фильтр рядом со стартовым.
- Требование: [Что сделать](../issues/29-starter-filters-editable.md#что-сделать), п. 4; [Done when](../issues/29-starter-filters-editable.md#done-when), п. 5
- Риски и пробелы test-ов: при `--only` с одним большим id стартовый займёт он. Следующий полный прогон создаст фильтр с меньшим id отдельно. Список названий надо сверить с отчётом пробного прогона владельца (тикет 09).

## 6. Запись: стартовый обновляется, название остаётся

Code: `apps/api/src/pipedrive-filters/import.ts:162-180` · key lines: 163, 170, 171, 178
```ts
      const starter = plan.matched.get(filter.id)
      if (starter) {
        // Совпал со стартовым (тикет 29): условия и id Pipedrive — из выгрузки; название,
        // видимость и автор стартового остаются.
        if (options.apply) {
          await trx
            .updateTable('saved_filter')
            .set({
              source_pipedrive_id: filter.id,
              filter: JSON.stringify(mapped.filter),
              updated_at: sql`now()`,
            })
            .where('project_id', '=', project.id)
            .where('id', '=', starter.id)
            .execute()
        }
        done('updated', starter.id, 'matched')
        continue
      }
```
- Что делает: совпавший фильтр Pipedrive записывает в стартовый свои условия и `source_pipedrive_id`. Название, видимость и автор стартового не меняются. Строка отчёта — «совпал со стартовым фильтром — обновлён». При повторном `--apply` стартовый находится по `source_pipedrive_id` (шаг 7).
- Почему здесь: тикет называет `import.ts` и `report.ts` (подпись итога). Запрос, как и прочие запросы переноса, ограничен `project_id`.
- Без него: «Застояні» из Pipedrive создавали бы второй фильтр рядом со стартовым.
- Требование: [Done when](../issues/29-starter-filters-editable.md#done-when), п. 5
- Риски и пробелы test-ов: стартовый выбран и заблокирован в той же транзакции переноса, поэтому смена видимости через API ждёт конца переноса. Теста на эту гонку нет.

## 7. Повторный перенос: связанный стартовый меняется, только пока у него нет автора

Code: `apps/api/src/pipedrive-filters/import.ts:187-208` · key lines: 189, 190, 201, 202, 203
```ts
      const linkedStarter = existing !== undefined && existing.builtin_key !== null
      if (linkedStarter && existing) {
        const authored = existing.owner_id !== null || existing.api_key_id !== null
        if (authored || mapped.visibility !== 'project') {
          result.push({
            ...base,
            status: 'skipped',
            crmId: existing.id,
            ownerId: mapped.ownerId,
            visibility: null,
            starter: 'matched',
            problems: [
              {
                reason: 'unknown_visibility',
                detail: authored
                  ? 'стартовый фильтр в CRM стал личным или командным: не обновлён'
                  : 'стартовый фильтр проекта стал личным в Pipedrive: не обновлён',
              },
            ],
          })
          continue
        }
```
- Что делает: при повторном `--apply` стартовый, связанный с фильтром Pipedrive, обновляется (условия, видимость `project`; название своё), только пока у него нет автора и фильтр в Pipedrive общий. Если в CRM стартовый сделали личным или командным, автором стал тот, кто менял (`service.ts`). Такой фильтр перенос не трогает: строка отчёта — «не переносится», причина «видимость не переносится». Если фильтр в Pipedrive стал личным — тоже. Проверку владельца этот путь заменяет: у стартового без автора владельца нет.
- Почему здесь: ревью PR #175 (раунд 1). Раньше повторный перенос пропускал проверку владельца у любого связанного стартового. Он вернул бы видимость `project` личному фильтру пользователя, которому стартовый достался при смене видимости.
- Без него: личный или командный фильтр пользователя открылся бы всему проекту, а его условия заменились бы условиями из Pipedrive.
- Требование: [Done when](../issues/29-starter-filters-editable.md#done-when), п. 3, 5
- Риски и пробелы test-ов: тесты в `apps/api/src/pipedrive-filters/starter.test.ts` — стартовый с автором в видимости «Тільки я», «Моя команда» и снова «проект», а также фильтр, ставший личным в Pipedrive. На мутанте прежнего условия три теста красные. Строка `existing` выбирается `FOR UPDATE`, поэтому смена видимости через API ждёт конца переноса. Теста на эту гонку нет.

## 8. Что сознательно не меняли

- `spec.md` и `GLOSSARY.md`: их правит отдельный документный PR оркестратора, они в открытом PR #172.
- `apps/api/src/saved-filters/legacy.ts` удаляет тикет 08. Здесь поправлены только комментарий и тест старого пути.
- Порядок по названию идёт по правилам сравнения строк базы, как и раньше.

## 9. Как проверено

- `pnpm vitest run apps/api/src/saved-filters/starter.test.ts apps/api/src/saved-filters/filters.test.ts apps/api/src/saved-filters/legacy.test.ts` — exit 0.
- `pnpm vitest run apps/api/src/pipedrive-filters/starter.test.ts apps/api/src/pipedrive-filters/import.test.ts apps/api/src/filters/builtin.test.ts` — после правки `import.test.ts` exit 0.
- `pnpm vitest run packages/db/src/saved-filters.test.ts packages/db/src/builtin-filters.test.ts` — exit 0. Тесты со списками миграций (`project-isolation`, `deal-stage-entry`, `updated-at-touch`, `trash`, `notes`, `history/undo`, `task-types`) — exit 0.
- `gate fast` — exit 0, `[gate] green`. Восемь мутантов правил тикета красные.
- Раунд 1 ревью: `pnpm vitest run apps/api/src/pipedrive-filters/starter.test.ts apps/api/src/pipedrive-filters/import.test.ts` — exit 0. Два мутанта красные: прежнее условие пропуска проверки владельца — 3 теста, поиск стартового с автором в `loadStarters` — 1 тест.

## Проверить себя

1. Почему автор появляется только при видимости personal или team, а не при любой правке стартового?
   - Ответ: фильтр без автора проверка базы пускает только с видимостью «проект». Личному или командному нужен автор, иначе его никто не увидит; правка названия или условий автора не требует.
   - Строки: `apps/api/src/saved-filters/service.ts:268-270`
2. Что мешает второму фильтру Pipedrive с тем же названием занять стартовый при повторном переносе?
   - Ответ: стартовый, уже связанный с Pipedrive (`linkedTo`), не сопоставляется заново, а новые фильтры с тем же названием попадают в `sameName` и создаются отдельно.
   - Строки: `apps/api/src/pipedrive-filters/starter.ts:140-143`
3. Почему ключу API с «общими фильтрами» и охватом «команда» отказано, а тимлиду с тем же охватом — нет?
   - Ответ: для стартового без автора пользователю достаточно права «общие фильтры», а ключу нужен ещё и охват сделок «все» (`sharesWithProject`), как для создания фильтра проекта. Так записано в тикете и spec.md.
   - Строки: `apps/api/src/saved-filters/store.ts:192-194`

## 10. Что нашёл review и что осталось

> VERIFIED; debt: условие «у стартового есть автор-ключ API» (api_key_id) не покрыто тестом — мутант без `|| existing.api_key_id !== null` (import.ts:189) или `.where('api_key_id', 'is', null)` (starter.ts:80) тесты не поймают (apps/api/src/pipedrive-filters/starter.test.ts:363-454)
> Noted: блокировка FOR UPDATE (import.ts:110, starter.ts:83) проверена чтением кода: взаимной блокировки с PATCH/DELETE API нет, транзакция без сетевых вызовов
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 53255
