# Приёмник вебхука Pipedrive v2: Basic auth, очередь, повтор по meta.id

Type: task
Status: open
Risk: high
Blocked by: 16
Source: .scratch/crm-pipedrive-sync/spec.md («Поток изменений», «API»; вопросы В6 — чей вебхук, В15 — где идёт зеркало); docs/research/pipedrive-sync.md (раздел 4 — вариант A; 4.1 — п. 5, 9, 10)

## Что сделать

Вебхук — подсказка перечитать запись, а не источник данных (`spec.md`, «Поток изменений»). Регистрирует вебхук в Pipedrive владелец руками (вопрос В6 — от чьего имени); нужен публичный HTTPS-адрес (вопрос В15).

1. `apps/api/src/pipedrive-sync/webhook.ts` — `POST /pipedrive/webhook`, подключить в `apps/api/src/app.ts` рядом с `/intake` (до проверки ключа API и сессии):
   - Basic auth: `PIPEDRIVE_WEBHOOK_USER` и `PIPEDRIVE_WEBHOOK_PASSWORD` из `readApiEnv` (тикет 16), сравнение за постоянное время; не задано — маршрут отвечает `404`; неверно — `401` без подробностей;
   - тело до 256 КБ; берутся только `meta.id`, `meta.entity`, `meta.action`, `data.id` / `previous.id`, `meta.merged_to_id` (если есть) — остальное не хранится и не логируется;
   - вставка в `pipedrive_inbox` с `on conflict (meta_id) do nothing`; новая строка — `requestRefresh` (тикет 16);
   - ответ `200` сразу после вставки, без запросов к Pipedrive.
2. Предел частоты запросов — как у приёма регистраций (`createRateLimiter`).
3. `docs/setup/pipedrive-sync.md` — раздел «Вебхук»: адрес, Basic auth, `event_object=*`, `event_action=*`, версия 2, от имени администратора, который видит все записи; что Pipedrive удаляет вебхук после 3 дней без успешной доставки — проверять на экране состояния (тикет 21).

## Where in code

- `apps/api/src/pipedrive-sync/webhook.ts` (новое) и тест
- `apps/api/src/app.ts`
- `docs/setup/pipedrive-sync.md`

## Done when

- [ ] Тест: верный Basic auth — `200`, строка в `pipedrive_inbox`, перечитывание поставлено; то же событие второй раз — `200`, вторая строка и второе перечитывание не появились.
- [ ] Тест: неверный пароль, нет заголовка, не Basic — `401`; переменные не заданы — `404`; в обоих случаях базы не касается.
- [ ] Тест: тело больше предела — `413`; неверный JSON — `400`; персональные данные из тела не попадают ни в базу, ни в журнал.
- [ ] Тест: маршрут не требует ключа API и сессии и не открывает других маршрутов без них.
- [ ] `pnpm verify` зелёный.

Проверка: max-review и линза безопасности (`security`) — публичный приёмник, секреты, сравнение паролей.

## Результат
