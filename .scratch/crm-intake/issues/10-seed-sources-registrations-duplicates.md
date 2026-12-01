# Тестовые данные: источники, регистрации, журнал и готовые дубли

Type: task
Status: done 2026-12-01T23:07Z
PR: #49
Blocked by: 04, 05, 06
Source: .scratch/crm-build/issues/07-intake-epic-scope.md (Ответы владельца, пункты 21, 32, 35); .scratch/crm-build/map.md («В каждом эпике — команда заполнения локальной базы правдоподобными данными»); .scratch/crm-intake/spec.md («Приёмка владельцем»)

## Что сделать

`pnpm seed` дополняется данными этого эпика, чтобы владелец и автотест приёмки (тикет 11) видели экраны «Джерела», «Дублі», регистрации в карточках и откат слияния на правдоподобном объёме. Только выдуманные данные (`apps/api/src/seed/names.ts`), без данных из Pipedrive.

Что создаётся в каждом проекте, детерминированно от зерна генератора (`apps/api/src/seed/random.ts`):

- Источники: 3–4 на проект («Вебінар», «Консультація», «Лендінг курсу», один отключённый), каждый со своей воронкой; ключи источников печатаются в файл учётных данных `pnpm seed` рядом с паролями, а не в вывод.
- Тысячи регистраций (доля как у сделок `pnpm seed`), привязанных к сделкам первого этапа и дальше: формы, вебинары, тарифы, адреса страниц, правдоподобные `utm_*`, `fbclid`/`gclid`/`fbp`/`fbc`, `user_agent`, `extra`; у части — просмотры вебинара. У части сделок — по несколько регистраций.
- Журнал входящих за последние 30 дней: принятые, повторы, ошибки (400 без телефона и email), просмотры «без регистрации».
- Готовые дубли каждого правила тикета 05: один телефон в разной записи, email в разном регистре, пара с пометкой «возможный дубль», одинаковые имя и фамилия с совпадением последних 9 цифр, контакт с архивной и открытой сделкой в одной воронке, пара контактов с открытыми сделками в одной воронке (для тикета 04), группа из трёх контактов, одна пара с отметкой «не дубль».
- Несколько слияний: свежие (откат доступен) и старше 30 дней (откат недоступен), одно с вложенным слиянием сделок.
- После заполнения — прогон надсмотрщика, чтобы «Дублі» и счётчик в шапке сразу были не пустыми.

Данные создаются через функции приложения (приём регистрации, слияние), а не прямой вставкой, где это не мешает скорости: так данные проходят те же проверки.

## Where in code

apps/api/src/seed/**, apps/api/src/cli/** (команда `pnpm seed`), при необходимости apps/api/src/intake/**, apps/api/src/merge/**, apps/api/src/duplicates/**.

## Done when

- [ ] Тест: `pnpm seed` на чистой базе создаёт источники, регистрации, журнал, дубли и слияния всех видов из списка; второй запуск с тем же зерном даёт те же данные.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli apps/api/src/acceptance` exit 0 · windows - · 7ab4004cf57c6daae1860c0caaeb6bb850699544
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli apps/api/src/acceptance apps/api/src/seed` exit 0 · mac - · d24cb0f27dbc7e4578bcfead4b12b50dc1f4b167
  - evidence: review pass · PR #49 · - - · 40af9f787a5512a6e487aa4fe2d7539759dc34f6
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46765209038 · ci - · 40af9f787a5512a6e487aa4fe2d7539759dc34f6
- [ ] Тест изоляции: данные каждого проекта — только в своём проекте; регистрация не ссылается на сделку другого проекта.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli apps/api/src/acceptance` exit 0 · windows - · 7ab4004cf57c6daae1860c0caaeb6bb850699544
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli apps/api/src/acceptance apps/api/src/seed` exit 0 · mac - · d24cb0f27dbc7e4578bcfead4b12b50dc1f4b167
  - evidence: review pass · PR #49 · - - · 40af9f787a5512a6e487aa4fe2d7539759dc34f6
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46765209038 · ci - · 40af9f787a5512a6e487aa4fe2d7539759dc34f6
- [ ] Тест: экран «Дублі» на данных `pnpm seed` показывает группы каждого правила; одно свежее слияние откатывается, старое — нет.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli apps/api/src/acceptance` exit 0 · windows - · 7ab4004cf57c6daae1860c0caaeb6bb850699544
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli apps/api/src/acceptance apps/api/src/seed` exit 0 · mac - · d24cb0f27dbc7e4578bcfead4b12b50dc1f4b167
  - evidence: review pass · PR #49 · - - · 40af9f787a5512a6e487aa4fe2d7539759dc34f6
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46765209038 · ci - · 40af9f787a5512a6e487aa4fe2d7539759dc34f6
- [ ] Ночной проход надсмотрщика на данных `pnpm seed` полного объёма — время в отчёте (порог тикета 05).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/seed-nightly.test.ts --silent=false` exit 0, full seed volume (4513 contacts, 5423 deals, 7046 registrations): nightly pass 19160 ms, limit 300000 ms · windows - · 7ab4004cf57c6daae1860c0caaeb6bb850699544
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli/seed-nightly.test.ts --silent=false` exit 0, full seed volume with seed draining its own jobs: nightly pass 17890 ms, seed 42017 ms, limit 300000 ms · mac - · d24cb0f27dbc7e4578bcfead4b12b50dc1f4b167
  - evidence: review pass · PR #49 · - - · 40af9f787a5512a6e487aa4fe2d7539759dc34f6
- [ ] Ключи источников не попадают в вывод команды и в журнал сервера.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli apps/api/src/acceptance` exit 0 · windows - · 7ab4004cf57c6daae1860c0caaeb6bb850699544
  - evidence: test-run pass · `pnpm vitest run apps/api/src/cli apps/api/src/acceptance apps/api/src/seed` exit 0 · mac - · d24cb0f27dbc7e4578bcfead4b12b50dc1f4b167
  - evidence: review pass · PR #49 · - - · 40af9f787a5512a6e487aa4fe2d7539759dc34f6
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46765209038 · ci - · 40af9f787a5512a6e487aa4fe2d7539759dc34f6
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · windows - · 7ab4004cf57c6daae1860c0caaeb6bb850699544
  - evidence: gate pass · `gate fast` exit 0 · windows - · 7ab4004cf57c6daae1860c0caaeb6bb850699544
  - evidence: gate pass · `gate fast` exit 0 · mac - · d24cb0f27dbc7e4578bcfead4b12b50dc1f4b167
  - evidence: review pass · PR #49 · - - · 40af9f787a5512a6e487aa4fe2d7539759dc34f6
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46765209038 · ci - · 40af9f787a5512a6e487aa4fe2d7539759dc34f6
