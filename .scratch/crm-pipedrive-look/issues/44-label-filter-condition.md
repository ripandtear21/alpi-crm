# Условие «Мітки» в фильтрах сделок и перенос его из Pipedrive

Type: task
Status: done 2026-12-06T07:13Z
PR: #234
Branch: crm-pipedrive-look/44
Blocked by: 41
Source: перенесён из `crm-integrations-api/09` (решение оркестратора 2026-12-04 по новому порядку эпиков; номер 09 в том эпике свободен); решение владельца 2026-12-04 (пункт 2 — метки); .scratch/crm-pipedrive-look/spec.md («Модель данных» — метки); .scratch/crm-filters/spec.md («Операторы по типам полей» — несколько вариантов; «Чего нет в модели CRM» — метка); docs/research/integrations/analytics-kwiga.md на ветке `docs/crm-integrations-api` (lead-distributor пропускает сделки с меткой 66); после эпика `crm-filters` целиком — его цепочка правит те же файлы; тикеты 19, 27, 46 этого эпика правят `packages/shared/src/filters/**` — они в других волнах (spec.md, «Волны»)

## Что сделать

1. Язык условий (`packages/shared/src/filters/**`): системное поле сделки `labels` — все восемь операторов поля с несколькими вариантами: `eq` («є» — ровно этот набор), `neq`, `contains` («є всі»), `not_contains`, `in` («є будь-яка з»), `not_in` («немає жодної з»), `empty`, `not_empty`; значение — список uuid меток (до 200, как прочие списки). Через префикс `deal.` поле доступно в фильтрах контактов, организаций и задач.
2. Компилятор (`apps/api/src/filters/compile.ts`): подзапрос `exists` по `deal_label_link` (таблица тикета 41) с параметрами, без подстановки значений в SQL. Метка, удалённая после сохранения фильтра, — условие не падает, а не совпадает.
3. Перенос фильтров Pipedrive (`apps/api/src/pipedrive-filters/**`, таблица сопоставления — тикет `crm-filters/09`): условие по метке сопоставляется с меткой CRM по названию; нет метки с таким названием — строка отчёта, как прочие несопоставленные условия.
4. Интерфейса нет: поле «Мітки» в редакторе фильтра и колонку «Мітки» в списке делает тикет 27 этого эпика поверх этого условия.

## Where in code

- `packages/shared/src/filters/**`
- `apps/api/src/filters/**`
- `apps/api/src/pipedrive-filters/**` — только таблица сопоставления условий
- тесты рядом

## Done when

- [ ] Тест компилятора на embedded PostgreSQL: «Мітки — є A, B» (ровно набор), «не є A, B», «є будь-яка з A», «є всі A, B», «немає жодної з A», «порожньо», «не порожньо» дают верные сделки; фильтр контактов «Угода: мітки — є будь-яка з A» — верных людей.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/labels.test.ts` exit 0 · mac - · bcceabb45bf774fb7547d8a9fd45bb11d75559f1
  - evidence: review pass · PR #234 · - - · 819fc9e8ebfec10cff2ad248667cff2777c50de4
- [ ] Тест изоляции: условие с меткой проекта A в контексте B ничего не находит.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/filters/labels.test.ts` exit 0 (describe «изоляция проектов») · mac - · bcceabb45bf774fb7547d8a9fd45bb11d75559f1
  - evidence: review pass · PR #234 · - - · 819fc9e8ebfec10cff2ad248667cff2777c50de4
- [ ] Тест `parseFilter`: неизвестный оператор и не-uuid значение — `INVALID_FILTER` с `path`.
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/filters/index.test.ts apps/api/src/filters/labels.test.ts` exit 0 · mac - · bcceabb45bf774fb7547d8a9fd45bb11d75559f1
  - evidence: review pass · PR #234 · - - · 819fc9e8ebfec10cff2ad248667cff2777c50de4
- [ ] Тест переноса: фильтр Pipedrive с условием по метке «Назначена встреча» при метке CRM с тем же названием переносится, без неё — строка отчёта.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/pipedrive-filters/map.test.ts apps/api/src/pipedrive-filters/import.test.ts` exit 0 · mac - · bcceabb45bf774fb7547d8a9fd45bb11d75559f1
  - evidence: review pass · PR #234 · - - · 819fc9e8ebfec10cff2ad248667cff2777c50de4
- [ ] `pnpm verify` зелёный (CI).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47618878494 · ci - · 819fc9e8ebfec10cff2ad248667cff2777c50de4

Проверка: линза безопасности (`security`) — новое условие компилятора, параметры запроса.

## Результат

- Язык условий: тип поля `id_set` и поле сделки `labels` (`packages/shared/src/filters/index.ts:287`) — восемь операторов, значение — непустой список uuid меток без повторов (до 200); через `deal.labels` — в фильтрах контактов, организаций и задач.
- Компилятор: `labelsCondition` (`apps/api/src/filters/compile.ts:372`) — подзапросы `exists` по `deal_label_link` с равенством `project_id` сделки, id меток — один параметр `uuid[]`. Удалённая метка ни у одной сделки не стоит: «є», «є всі», «є будь-яка з» с ней не совпадают, ошибки нет.
- Перенос из Pipedrive: поля сделки `label` и `label_ids` (`apps/api/src/pipedrive-filters/codes.ts:210-211`) — метка CRM по названию без учёта регистра (`map.ts`, `labelCondition`; справочник — `target.ts`, `loadTarget`); нет метки — причина `no_option`. Метки людей и организаций по-прежнему «нет в CRM».
- Для тикета 27: до него поле `labels` уже видно в редакторе фильтра (`apps/web/src/components/filter-menu/condition-row.tsx:746` перебирает все поля `FILTER_FIELDS`) — без перевода подписи и с текстовым вводом значения, который `parseFilter` отклонит; тикет 27 даёт подписи uk/ru, выбор меток и «видалена мітка».
