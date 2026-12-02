# Курсы НБУ: таблица по датам и ежедневная загрузка фоновой задачей

Type: task
Status: done 2026-12-02T21:22Z
PR: #94
Branch: crm-rates/01
Blocked by: —
Source: .scratch/crm-build/issues/08-payments-epic-scope.md (Ответы владельца (2026-12-02), пункты 2, 5); .scratch/crm-rates/spec.md («Модель», «Решено без владельца — подтвердить»)

## Что сделать

1. Новая миграция: таблица `exchange_rate` (`rate_date date`, `currency text check (currency in ('EUR','USD'))`, `rate numeric(18,6) not null check (rate > 0)`, `source text not null default 'nbu' check (source in ('nbu','seed'))`, `fetched_at timestamptz not null default now()`, первичный ключ `(rate_date, currency)`). Без `project_id` и RLS — справочник НБУ общий для проектов (см. `spec.md`). Роли приложения — `select, insert, update` на таблицу. Тип таблицы — в `packages/db/src/schema.ts`.
2. Модуль `apps/api/src/rates/`:
   - `fetchNbuRates(date, { fetch })` — запрос `https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?valcode=<EUR|USD>&date=<YYYYMMDD>&json`, разбор ответа (`rate`, `exchangedate`), таймаут 10 с; пустой ответ — «курса нет», не ошибка.
   - `saveRates` — `insert … on conflict (rate_date, currency) do update` с `source = 'nbu'` (НБУ может уточнить курс; выдуманная строка seed заменяется настоящей).
   - `rateOn(db, currency, date)` — курс с наибольшим `rate_date <= date` и его дата; UAH — 1; нет ни одной строки — `null`. Дату «сегодня» функция не вычисляет — её передаёт вызывающий.
   - `todayIn(timezone, now = new Date())` — дата «сегодня» в часовом поясе проекта; часы подставляются в тестах.
3. Фоновая задача pg-boss `rates-nbu`: в `QUEUES` (`apps/api/src/jobs/jobs.ts:85`), обработчик рядом с остальными `boss.work` (250-330), расписание `boss.schedule` (346-352) — 16:30 и 09:00 по `Europe/Kyiv`. Каждый запуск догружает даты от последней сохранённой строки с `source = 'nbu'` (или 30 дней назад, если таких нет) до завтра включительно; строки `seed` в этом окне перезаписываются. Сбой НБУ — ошибка задачи, pg-boss повторяет; в лог — без лишних данных.

## Where in code

- `packages/db/migrations/**` — новая миграция `exchange_rate`
- `packages/db/src/schema.ts` — `ExchangeRateTable`
- `apps/api/src/rates/**` — новое: загрузка, сохранение, `rateOn`, тесты
- `apps/api/src/jobs/jobs.ts` — очередь, обработчик, расписание (`QUEUES` — строка 85, `boss.schedule` — 346-352)
- `apps/api/src/jobs/jobs.test.ts` — очередь в списке зарегистрированных
- `packages/db/src/project-isolation.test.ts` — новая миграция и таблица в жёстких списках миграций, таблиц и отката (добавлено оркестратором после ранней проверки)
- `apps/api/src/bulk/bulk.test.ts` — `schedule: false` у `startJobs`: расписание `rates-nbu` не должно ходить в настоящий НБУ из теста (добавлено оркестратором после ранней проверки)
- `apps/api/src/notes/migration.test.ts`, `apps/api/src/trash/migration.test.ts`, `apps/api/src/history/undo/migration.test.ts` — `0035_exchange_rate` в жёстких списках наката и отката (найдено полным `pnpm test`; та же правка, что в `project-isolation.test.ts`, ждёт подтверждения оркестратора)

## Done when

- [ ] Миграция применяется на чистую базу и откатывается; роль приложения читает и пишет `exchange_rate`, но не другие служебные таблицы сверх прежнего.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/rates/migration.test.ts packages/db/src/project-isolation.test.ts` exit 0 · mac - · a999280e95dc371c8ad3b42e4814cb512f1cc165
  - evidence: review pass · PR #94 · - - · 9cda2dabdb75c5907bb785e751cc58c6a4cbd68f
- [ ] Тест разбора: ответ НБУ (записанный образец JSON с выдуманными числами) даёт курс и дату; пустой массив — «курса нет»; ошибка HTTP и таймаут — ошибка задачи.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/rates/nbu.test.ts apps/api/src/jobs/jobs.test.ts` exit 0 · mac - · a999280e95dc371c8ad3b42e4814cb512f1cc165
  - evidence: review pass · PR #94 · - - · 9cda2dabdb75c5907bb785e751cc58c6a4cbd68f
- [ ] Тест догрузки: пустая таблица — 30 дней назад … завтра; после сохранённого вчера — только недостающие даты; повторный запуск ничего не дублирует; при выдуманных строках `seed` за весь период задача загружает 30 дней и заменяет их строками `nbu`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/rates/rates.test.ts apps/api/src/jobs/jobs.test.ts` exit 0 · mac - · a999280e95dc371c8ad3b42e4814cb512f1cc165
  - evidence: review pass · PR #94 · - - · 9cda2dabdb75c5907bb785e751cc58c6a4cbd68f
- [ ] Тест правила выходных: курсы есть на пятницу, нет на субботу и воскресенье — `rateOn(…, суббота)` и `rateOn(…, воскресенье)` равны пятничному; UAH — 1; пустая таблица — `null`; `todayIn('Europe/Kyiv', …)` на 23:30 UTC даёт следующий день по Киеву.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/rates/rates.test.ts apps/api/src/rates/dates.test.ts` exit 0 · mac - · a999280e95dc371c8ad3b42e4814cb512f1cc165
  - evidence: review pass · PR #94 · - - · 9cda2dabdb75c5907bb785e751cc58c6a4cbd68f
- [ ] Тест красный на мутанте: если `rateOn` ищет строку ровно на дату (`=` вместо `<=`), тест выходных падает (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · `pnpm vitest run apps/api/src/rates/rates.test.ts` exit 1 на мутанте = вместо <= в store.ts:59, exit 0 без него · mac - · a999280e95dc371c8ad3b42e4814cb512f1cc165
  - evidence: review pass · PR #94 · - - · 9cda2dabdb75c5907bb785e751cc58c6a4cbd68f
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · mac - · a999280e95dc371c8ad3b42e4814cb512f1cc165
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46971980074 · ci - · 9cda2dabdb75c5907bb785e751cc58c6a4cbd68f

## Результат

- Таблица `exchange_rate` — миграция `packages/db/migrations/0035_exchange_rate.ts`, тип `ExchangeRateTable` в `packages/db/src/schema.ts`.
- Модуль `apps/api/src/rates/`: `nbu.ts` (`fetchNbuRates`, таймаут `NBU_TIMEOUT_MS` = 10 000 мс), `store.ts` (`saveRates`, `rateOn`), `dates.ts` (`todayIn`, `addDays`), `load.ts` (`loadNbuRates`, окно догрузки, `NBU_BACKFILL_DAYS` = 30). Начало окна — день после последней строки `nbu` той валюты, что отстаёт: если на завтра пришёл только EUR, следующий запуск запросит завтра снова.
- Задача `rates-nbu` в `apps/api/src/jobs/jobs.ts`: два расписания одной очереди с ключами `afternoon` (`30 16 * * *`) и `morning` (`0 9 * * *`) по `Europe/Kyiv`; повторов 3 через 15 минут. Ошибка несёт валюту, дату и код ответа НБУ, без тела ответа.
- Мутант (проверено 2026-12-02, один прогон): в `apps/api/src/rates/store.ts:59` `.where('rate_date', '<=', date)` заменено на `'='` — `pnpm vitest run apps/api/src/rates/rates.test.ts` завершился с кодом 1: упал ровно тест «курсы на пятницу, нет на субботу и воскресенье…» (`AssertionError: expected null to deeply equal { rate: 47.1234, … }` — суббота без строки). Остальные 10 тестов файла зелёные; мутант откачен.
