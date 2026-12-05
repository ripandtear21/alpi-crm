# Личные настройки пользователя: язык, формат дат и чисел, формат времени — модель и API

Type: task
Status: done 2026-12-05T15:23Z
PR: #193
Branch: crm-pipedrive-look/03
Risk: high
Blocked by: —
Source: решение владельца 2026-12-04 (пункт 3 — «формат даты и денег — личная настройка, по умолчанию 04.12.2026 и 24 часа»); .scratch/crm-pipedrive-look/spec.md («Личные настройки: формат дат и денег», «Модель данных»; решение владельца 2026-12-04 по вопросу 4 — вариант А: язык проекта, ALPI и «Франч» — русский к переходу); docs/research/pipedrive-parity.md (строки 0.1, 0.3); docs/research/pipedrive-screens.md (§0)

## Что сделать

1. Миграция: таблица `user_preference` — `user_id` (первичный ключ, ссылка на `user`, удаляется вместе с ним), `language text null` (`uk` | `ru`), `date_format text not null default 'dmy'` (`dmy` | `us`), `time_format text not null default '24h'` (`24h` | `12h`), `updated_at`. Проверки значений — в базе. Это данные пользователя, не проекта: `project_id` и RLS по проекту нет, как у `user` и `session`. Роль приложения читает и пишет таблицу; запрос всегда ограничен `user_id` из сессии.
2. `packages/shared/src/preferences/` — типы, значения, значения по умолчанию.
3. `GET /api/me/preferences` и `PUT /api/me/preferences` (`apps/api/src/preferences/**`, маршрут в `app.ts` рядом с `/me`): только сессия, ключу API — `403`. Строки нет — ответ со значениями по умолчанию; `language` по умолчанию — `project.default_locale` текущего проекта, без проекта — `uk` (решение владельца 2026-12-04 по вопросу 4, вариант А; при другом ответе меняется одна функция). Неизвестное значение — `400` с `path`.

## Where in code

- новая миграция
- `packages/db/src/schema.ts`
- `apps/api/src/preferences/**` (новое), `apps/api/src/app.ts`
- `packages/shared/src/preferences/**` (новое), `packages/shared/src/index.ts`
- тесты рядом

## Done when

- [ ] Тест: без строки — значения по умолчанию; `PUT` сохраняет, повторный `GET` и новая сессия того же пользователя видят то же.
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/preferences/index.test.ts apps/api/src/preferences/preferences.test.ts --testTimeout 180000` exit 0 · mac - · aff056b85852349b51eeae5ce51452bb29b0a00c
  - evidence: review pass · PR #193 · - - · c32a6155bcfbf699af0f4aa3d92781a411fd1974
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47535097718 · ci - · c32a6155bcfbf699af0f4aa3d92781a411fd1974
- [ ] Тест: пользователь B не читает и не меняет настройки пользователя A никаким запросом (в запросе нет `user_id`, он берётся из сессии).
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/preferences/index.test.ts apps/api/src/preferences/preferences.test.ts --testTimeout 180000` exit 0 · mac - · aff056b85852349b51eeae5ce51452bb29b0a00c
  - evidence: review pass · PR #193 · - - · c32a6155bcfbf699af0f4aa3d92781a411fd1974
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47535097718 · ci - · c32a6155bcfbf699af0f4aa3d92781a411fd1974
- [ ] Тест: ключ API — 403; неизвестный формат — 400 с `path`.
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/preferences/index.test.ts apps/api/src/preferences/preferences.test.ts --testTimeout 180000` exit 0 · mac - · aff056b85852349b51eeae5ce51452bb29b0a00c
  - evidence: review pass · PR #193 · - - · c32a6155bcfbf699af0f4aa3d92781a411fd1974
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47535097718 · ci - · c32a6155bcfbf699af0f4aa3d92781a411fd1974
- [ ] Тест: `language` по умолчанию берётся из `project.default_locale`.
  - evidence: test-run pass · `pnpm vitest run packages/shared/src/preferences/index.test.ts apps/api/src/preferences/preferences.test.ts --testTimeout 180000` exit 0 · mac - · aff056b85852349b51eeae5ce51452bb29b0a00c
  - evidence: review pass · PR #193 · - - · c32a6155bcfbf699af0f4aa3d92781a411fd1974
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47535097718 · ci - · c32a6155bcfbf699af0f4aa3d92781a411fd1974
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47535097718 · ci - · c32a6155bcfbf699af0f4aa3d92781a411fd1974

## Результат
