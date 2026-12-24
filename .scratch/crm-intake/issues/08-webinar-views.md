# Просмотры вебинара

Type: task
Status: done 2026-11-27T17:16Z
PR: #46
Blocked by: 06
Source: .scratch/crm-build/issues/07-intake-epic-scope.md (Ответы владельца, пункты 7, 17, 35, 38); docs/research/pipedrive-intake-flows.md, поток 1.2; GLOSSARY.md («Просмотр вебинара», «Регистрация», «Журнал входящих»); .scratch/crm-mvp/spec.md, раздел 6.1 («Данные просмотра вебинара» — частично заменён пунктом 17); .scratch/crm-intake/spec.md

## Что сделать

Просмотр вебинара — данные вебинарной платформы о том, как человек смотрел вебинар. Он не создаёт ничего нового, а дополняет уже существующую регистрацию (пункт 7).

Открытый вопрос (пункт 17): на какой платформе идут вебинары и в каком формате она отдаёт данные. До ответа тикет принимает общий формат ниже; разбор формата платформы — отдельной правкой, когда платформа известна.

Миграция (следующий свободный номер миграции): у `registration` — «начал смотреть», «вышел», «минут просмотрено», `view_extra` (JSONB), время последнего обновления просмотра; у `inbound_request` — канал `intake.webinar_view` и итог «без регистрации». Уникальность `event_id` просмотра в пределах источника — отдельной таблицей или индексом (решено без владельца — подтвердить: без неё «провести заново» вернуло бы старые значения просмотра поверх новых).

Запрос `POST /api/intake/webinar-views` — тот же ключ источника, те же 401, 429, RFC 9457, журнал входящих и «провести заново», что у регистраций (тикет 06):

- Тело (имена — решено без владельца — подтвердить): `event_id` (обязателен), `phone` и/или `email`, `webinar`, `started_at`, `finished_at`, `minutes`; остальные ключи (процент, кнопки и т. п.) — в `view_extra` (решено без владельца — подтвердить).
- Нет ни верного телефона, ни верного email или нет `webinar` — 400.
- Контакт — по телефону, затем по email (`findContactMatch`). Регистрация — последняя регистрация этого контакта с тем же `webinar`.
- Найдена: «начал смотреть», «вышел», «минут просмотрено» и `view_extra` заменяются значениями запроса (пункт 17: последние значения заменяют прежние). История регистрации — в `change_log` с автором-источником. Ответ `200` с `registration_id` и `matched: true`.
- [отменено 2026-12-24, 13.0.5, тикет crm-intake/17: просмотр хранится] Не найдены контакт или регистрация: ничего не создаётся, контакт тоже (пункт 17); строка журнала с итогом «без регистрации»; ответ `200` с `matched: false` (решено без владельца — подтвердить).
- Повтор того же `event_id` — `200` с тем же ответом, ничего не меняется.
- [отменено 2026-12-24, 13.0.5, тикет crm-intake/17: событие `webinar.viewed`] Событий нет: в решении владельца их нет (открытый вопрос в `spec.md` эпика).

В карточке просмотр показывает тикет 09.

## Where in code

packages/db/migrations/**, packages/db/src/schema.ts, packages/shared/src/intake/**, apps/api/src/intake/**, apps/api/src/openapi/**.

## Done when

- [ ] Миграция применяется на чистую базу и откатывается.
  - evidence: test-run pass · `pnpm vitest run packages/db/src/project-isolation.test.ts` exit 0 (миграции применены на чистую базу, откат до пустой схемы и обратно, 0030 в списке) · windows - · 57180945712c414e2d323c62656747ba424157c8
- [ ] Тест изоляции: просмотр с ключом проекта A не находит контакт и регистрацию проекта B с тем же телефоном.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/intake/webinar-views.test.ts` exit 0 · windows - · 57180945712c414e2d323c62656747ba424157c8
- [ ] Тест прав: неизвестный и отключённый ключ — 401; ключ API — 401.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/intake/webinar-views.test.ts` exit 0 · windows - · 57180945712c414e2d323c62656747ba424157c8
- [ ] Тест: просмотр по телефону дописался в последнюю регистрацию контакта на этот вебинар, а не в регистрацию на другой вебинар; второй просмотр заменил значения.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/intake/webinar-views.test.ts` exit 0 · windows - · 57180945712c414e2d323c62656747ba424157c8
- [ ] Тест: просмотр по email находит контакт, у которого нет телефона.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/intake/webinar-views.test.ts` exit 0 · windows - · 57180945712c414e2d323c62656747ba424157c8
- [ ] Тест: без регистрации — `matched: false`, строка журнала «без регистрации», контакт не создан.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/intake/webinar-views.test.ts` exit 0 · windows - · 57180945712c414e2d323c62656747ba424157c8
- [ ] Тест повтора: тот же `event_id` ничего не меняет; «провести заново» с момента до двух просмотров оставляет значения второго.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/intake/webinar-views.test.ts` exit 0 · windows - · 57180945712c414e2d323c62656747ba424157c8
- [ ] Тест проверки тела: без `event_id`, без телефона и email, без `webinar` — 400; лишние ключи — в `view_extra`.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/intake/webinar-views.test.ts` exit 0 · windows - · 57180945712c414e2d323c62656747ba424157c8
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 · windows - · 57180945712c414e2d323c62656747ba424157c8
