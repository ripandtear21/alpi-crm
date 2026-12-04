# Модуль формата дат и денег и язык из личных настроек

Type: task
Status: open
Blocked by: 03
Source: решение владельца 2026-12-04 (пункт 3); .scratch/crm-pipedrive-look/spec.md («Личные настройки: формат дат и денег»); docs/research/pipedrive-parity.md (строки 0.1, 0.3); docs/research/pipedrive-screens.md (§0)

## Что сделать

1. `apps/web/src/format/` (новое): `formatDate`, `formatDateTime`, `formatTime`, `formatMoney(amount, currency)`, `formatNumber`, `formatRelativeDays` по настройкам `dateFormat` и `timeFormat`. `dmy` — `04.12.2026`, `10 455 €`, `0,50 €`; `us` — `Dec 4, 2026`, `€10,455`, `€0.50`; `24h` — `15:13`, `12h` — `3:13 PM`. Целые суммы — без дробной части, знак валюты узкий (`€`, `₴`, `$`), как сейчас в `formatMoney` карточки. Часовой пояс — проекта, как сейчас.
2. Поставщик настроек: `GET /api/me/preferences` при входе в каркас (`AppShell` в `router.tsx`), хук `useFormat()`. Пока настройки грузятся — значения по умолчанию, без мигания.
3. Язык: `apps/web/src/i18n/index.ts` берёт язык из настроек; `localStorage` — только до ответа сервера. Переключатель языка (`layout/language-switcher.tsx`) пишет `PUT /api/me/preferences`. Перенос переключателей в профиль — тикет 06.
4. Вызовы в экранах не переводятся: это тикет 05. `formatMoney` из `deal-card.tsx` пока остаётся и вызывает новый модуль.

## Where in code

- `apps/web/src/format/**` (новое)
- `apps/web/src/i18n/index.ts`
- `apps/web/src/layout/language-switcher.tsx`
- `apps/web/src/main.tsx`, `apps/web/src/router.tsx` (только поставщик в `AppShell`)
- тесты рядом

## Done when

- [ ] Тесты модуля: каждая функция для `dmy`/`us` × `24h`/`12h` × `uk`/`ru`, суммы целые и дробные, три валюты, полночь и полдень в 12-часовом формате.
- [ ] Тест: язык из настроек сервера главнее `localStorage`; смена языка уходит `PUT` и переживает перезагрузку в новом браузерном контексте.
- [ ] Тест: до ответа сервера — значения по умолчанию, после ответа — настройки пользователя без перезагрузки.
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).

## Результат
