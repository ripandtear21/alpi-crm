# Телефон: листание недели, полоса «Весь день», начатое условие и мелкие кнопки

Type: task
Status: open
Blocked by: 74, 82, 83, 84
Source: проверка crm-pipedrive-look/74 (PR #432) и список автора, 2026-12-23; решение агента-оркестратора в рамках поручения управляющей сессии, не решение владельца: владелец может изменить

После тикета 74 рабочий день на 390 px проходит целиком. Остались неудобства, которые ни одно действие не блокируют.

## Что сделать

1. Неделя на телефоне: «‹» и «›» открывают соседнюю неделю с понедельника. Текущая неделя — с сегодняшнего дня, как сейчас.
2. Развёрнутая полоса «Весь день» не закрывает часы: у неё предел высоты и своя прокрутка.
3. Канбан: поворот телефона не стирает начатое условие без значения.
4. На сенсорном экране «Виграно», «Програно», чипы над списком задач и кнопки редактора заметки — не меньше 44 px по высоте касания.
5. Шапка этапа на телефоне — прямоугольник, а не стрелка: правило `kanban.css:274` слабее `kanban.css:61`.
6. Поиск в формах задачи и заметки не говорит «Нічого не знайдено» до ответа сервера, когда предыдущий ответ был пустым (`link-field.tsx:104`, `quick-note-dialog.tsx:211`). Поле организации в «Новому контакті» сообщает об ошибке поиска.

Широкие экраны не меняются.

## Where in code

- `apps/web/src/routes/tasks/calendar/tasks-calendar-page.{tsx,css}`, `apps/web/src/routes/tasks/tasks-page.css`
- `apps/web/src/routes/deals/kanban-page.tsx`, `apps/web/src/routes/deals/kanban.css`, `apps/web/src/routes/deals/$dealId/deal-card.css`
- `apps/web/src/components/note-editor/note-editor.css`, `apps/web/src/components/task-form/link-field.tsx`, `apps/web/src/components/note-form/quick-note-dialog.tsx`, `apps/web/src/components/contact-form/contact-form.tsx`

## Done when

- [ ] Тесты на пункты 1, 3 и 6.
- [ ] Снимки 390 и 1440 px, до и после.
- [ ] `pnpm verify` зелёный (CI).

Проверка: линза правильности (`correctness`), по снимкам — вид.

## Результат
