# Курсы НБУ: таблица по датам и ежедневная загрузка фоновой задачей

Type: task
Status: open
Blocked by: —
Source: .scratch/crm-build/issues/08-payments-epic-scope.md (Ответы владельца (2026-12-02), пункты 2, 5); .scratch/crm-rates/spec.md («Модель», «Решено без владельца — подтвердить»)

## Что сделать

1. Новая миграция: таблица `exchange_rate` (`rate_date date`, `currency text check (currency in ('EUR','USD'))`, `rate numeric(18,6) not null check (rate > 0)`, `fetched_at timestamptz not null default now()`, первичный ключ `(rate_date, currency)`). Без `project_id` и RLS — справочник НБУ общий для проектов (см. `spec.md`). Роли приложения — `select, insert, update` на таблицу. Тип таблицы — в `packages/db/src/schema.ts`.
2. Модуль `apps/api/src/rates/`:
   - `fetchNbuRates(date, { fetch })` — запрос `https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?valcode=<EUR|USD>&date=<YYYYMMDD>&json`, разбор ответа (`rate`, `exchangedate`), таймаут 10 с; пустой ответ — «курса нет», не ошибка.
   - `saveRates` — `insert … on conflict (rate_date, currency) do update` (НБУ может уточнить курс).
   - `rateOn(db, currency, date)` — курс с наибольшим `rate_date <= date`; UAH — 1; нет ни одной строки — `null`. И SQL-выражение для итогов (тикет 02): подзапрос «курс валюты сделки на дату».
3. Фоновая задача pg-boss `rates-nbu`: в `QUEUES` (`apps/api/src/jobs/jobs.ts:85`), обработчик рядом с остальными `boss.work` (250-330), расписание `boss.schedule` (346-352) — 16:30 и 09:00 по `Europe/Kyiv`. Каждый запуск догружает даты от последней сохранённой (или 30 дней назад, если таблица пустая) до завтра включительно. Сбой НБУ — ошибка задачи, pg-boss повторяет; в лог — без лишних данных.

## Where in code

- `packages/db/migrations/**` — новая миграция `exchange_rate`
- `packages/db/src/schema.ts` — `ExchangeRateTable`
- `apps/api/src/rates/**` — новое: загрузка, сохранение, `rateOn`, тесты
- `apps/api/src/jobs/jobs.ts` — очередь, обработчик, расписание (`QUEUES` — строка 85, `boss.schedule` — 346-352)
- `apps/api/src/jobs/jobs.test.ts` — очередь в списке зарегистрированных

## Done when

- [ ] Миграция применяется на чистую базу и откатывается; роль приложения читает и пишет `exchange_rate`, но не другие служебные таблицы сверх прежнего.
- [ ] Тест разбора: ответ НБУ (записанный образец JSON с выдуманными числами) даёт курс и дату; пустой массив — «курса нет»; ошибка HTTP и таймаут — ошибка задачи.
- [ ] Тест догрузки: пустая таблица — 30 дней назад … завтра; после сохранённого вчера — только недостающие даты; повторный запуск ничего не дублирует.
- [ ] Тест правила выходных: курсы есть на пятницу, нет на субботу и воскресенье — `rateOn(…, суббота)` и `rateOn(…, воскресенье)` равны пятничному; UAH — 1; пустая таблица — `null`.
- [ ] Тест красный на мутанте: если `rateOn` ищет строку ровно на дату (`=` вместо `<=`), тест выходных падает (проверено один раз, результат в «Результат»).
- [ ] `pnpm verify` зелёный.

## Результат
