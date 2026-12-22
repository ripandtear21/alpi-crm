# Один общий загрузчик телефонов и email контактов

Type: task
Status: claimed 2026-12-22T15:53Z
Branch: crm-integrations-api/27
Blocked by: 21, 22
Source: предложение из отчёта волны 2026-12-21; рекомендация управляющей сессии worfy master от 2026-12-22, взята по умолчанию: владелец отдельно не отвечал и может изменить

Телефоны и email пачки контактов читают пять похожих мест. Правило доступа легко исправить в одном и забыть в другом.

## Что сделать

1. Одна функция: по списку id контактов отдаёт телефоны и email в прежнем порядке. Ею пользуются `contacts/contacts.ts` (два места), `deals/board.ts`, `intake/process.ts`, `duplicates/routes.ts`. Поиск контакта по телефону (`contacts/match.ts`) — другая задача, не трогать.
2. Поведение, порядок, права и число запросов к базе не меняются. Место, которое не ложится в общую функцию без ветвлений, оставить и назвать в «Результате».

## Where in code

- `apps/api/src/contacts/keys.ts` — новое (имя выбирает исполнитель)
- `apps/api/src/contacts/contacts.ts`, `apps/api/src/deals/board.ts`, `apps/api/src/intake/process.ts`, `apps/api/src/duplicates/routes.ts`

## Done when

- [ ] Прежние тесты `contacts`, `deals`, `intake`, `duplicates` проходят без изменения ожиданий.
- [ ] Кода стало меньше; оставшиеся чтения `contact_phone` и `contact_email` перечислены в «Результате» с причиной.
- [ ] `pnpm verify` зелёный (CI).

Проверка: линза правильности (`correctness`).

## Результат
