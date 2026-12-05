# Подписи ru как в Pipedrive: «Подробности», «Стоимость», «Владелец» и сверка словаря

Type: task
Status: done 2026-12-05T18:45Z
PR: #204
Branch: crm-pipedrive-look/08
Blocked by: —
Source: решение владельца 2026-12-04 (пункт 1 — «всё выглядит как в Pipedrive»); .scratch/crm-pipedrive-look/spec.md («Общие правила»); docs/research/pipedrive-parity.md (строка 0.2); docs/research/pipedrive-screens.md (весь документ — надписи дословно)

## Что сделать

Только `apps/web/src/locales/ru/*.json`. Украинские переводы не меняются.

1. Заменить: «Детали» → «Подробности», «Сумма» сделки → «Стоимость», «Ответственный» → «Владелец» в списках, фильтрах, канбане и карточке (в шапке сделки «Владелец» уже есть). Термин глоссария «ответственный» не меняется — меняется только подпись.
2. Пройти словарь построчно против надписей описи Pipedrive (`docs/research/pipedrive-screens.md`) для сделок, контактов, задач, фильтров и шапки: «Сводка», «Заполните», «Фокус», «История», «Список дел», «Просрочено», «Добавить условие», «Выиграно», «Проиграно», «Тема», «Важность», «Отметить как выполненное» и т. д. Каждое изменение — в таблице «было → стало» в «Результате».
3. Подписи CRM, у которых нет аналога в Pipedrive, не трогать.

## Where in code

- `apps/web/src/locales/ru/deals.json`
- `apps/web/src/locales/ru/deal-card.json`
- `apps/web/src/locales/ru/lists.json`
- `apps/web/src/locales/ru/tasks.json`
- `apps/web/src/locales/ru/timeline.json`
- `apps/web/src/locales/ru/contact-card.json`
- `apps/web/src/locales/ru/organization-card.json`
- `apps/web/src/locales/ru/filters.json`
- `apps/web/src/routes/deals/kanban-page.test.tsx` (только ожидания текста)
- `apps/web/src/components/timeline/timeline-chips.test.tsx` (только ожидания текста)

## Done when

- [ ] Таблица «было → стало» в «Результате» тикета.
  - evidence: commit pass · crm-pipedrive-look/08: условие фильтра задач «Дата начала», как в форме задачи · - - · 6866a4a
  - evidence: review pass · PR #204 · - - · 3ae2a50218a88fc00e9cf04c407574894d508557
- [ ] Тест `apps/web/src/i18n/i18n.test.ts` проходит (ключи uk и ru совпадают).
  - evidence: test-run pass · `pnpm vitest run apps/web/src/i18n/i18n.test.ts --testTimeout=60000` exit 0 · mac - · 6866a4a
  - evidence: review pass · PR #204 · - - · 3ae2a50218a88fc00e9cf04c407574894d508557
- [ ] Скриншот карточки сделки и списка сделок на русском, светлая тема, приложен к отчёту.
- [ ] `pnpm verify` зелёный (CI PR на последнем коммите).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/47553291327 · ci - · 3ae2a50218a88fc00e9cf04c407574894d508557

## Результат

Сверка с описью Pipedrive (`docs/research/pipedrive-screens.md`, дальше «опись»). Украинские файлы не менялись. `filters.json` изменён отдельным коммитом после слияния `crm-filters/31`. Ключ `menu.teamName`, который добавил этот тикет, не менялся: он уже совпадает со словарём.

### Было → стало

| Файл | Ключ | Было | Стало | Где в описи |
|------|------|------|-------|-------------|
| deals.json | `kanban.sort.columns.title` | Название | Название сделки | §2.1, меню «СОРТИРОВАТЬ ПО» |
| deals.json | `kanban.sort.columns.amount` | Сумма | Стоимость сделки | §2.1 |
| deals.json | `kanban.sort.columns.contact` | Контактное лицо | Связанный контакт | §2.1 |
| deals.json | `kanban.sort.columns.organization` | Организация | Связанная организация | §2.1 |
| deals.json | `kanban.sort.columns.createdAt` | Создано | Сделка создана | §2.1 |
| deals.json | `kanban.sort.columns.updatedAt` | Время обновления | Время обновления сделки | §2.1 |
| deals.json | `kanban.sort.columns.owner` | Ответственный | Имя владельца | §2.1 |
| deals.json | `card.win` | Выиграть | Выиграно | §3.2, кнопка «Выиграно» |
| deals.json | `card.lose` | Проиграть | Проиграно | §3.2, кнопка «Проиграно» |
| deals.json | `card.noOwner` | без ответственного | без владельца | §2.3 (поле «Владелец») |
| deals.json | `lost.title` | Проиграть сделку «{{title}}» | Пометить как проиграно | §3.5; сознательно без названия сделки, как в Pipedrive. В uk («Програти угоду «{{title}}»») сделка в заголовке названа |
| deals.json | `lost.reason` | Причина | Причина проигрыша | §3.5 |
| deals.json | `lost.submit` | Проиграть | Пометить как проиграно | §3.5 |
| deals.json | `lost.cancel` | Отмена | Отменить | §3.5 |
| deals.json | `newDeal.dealTitle` | Название | Заголовок | §2.3, §2.4 (поле «Заголовок») |
| deals.json | `newDeal.amount` | Сумма | Стоимость | §2.3 |
| deals.json | `newDeal.owner` | Ответственный | Владелец | §2.3 |
| deals.json | `newDeal.amountInvalid` | Сумма — неотрицательное число… | Стоимость — неотрицательное число… | §2.3 |
| deals.json | `fields.title` | название | заголовок | §2.4 |
| deals.json | `fields.amount` | сумма | стоимость | §2.3 |
| deals.json | `fields.ownerId` | ответственный | владелец | §2.3 |
| deals.json | `errors.OWNER_NOT_MEMBER` | Ответственный больше не работает в проекте. | Владелец больше не работает в проекте. | §2.3 |
| deal-card.json | `owner.change` | Сменить ответственного | Передать право собственности | §3.2, стрелка у владельца |
| deal-card.json | `actions.win` | Выиграна | Выиграно | §3.2 |
| deal-card.json | `actions.lose` | Проиграна | Проиграно | §3.2 |
| deal-card.json | `lose.title` | Сделка проиграна | Пометить как проиграно | §3.5 |
| deal-card.json | `lose.reason` | Причина | Причина проигрыша | §3.5 |
| deal-card.json | `lose.submit` | Отметить проигранной | Пометить как проиграно | §3.5 |
| deal-card.json | `side.filter` | Фильтровать поля | Отфильтровать поля | §3.3 |
| deal-card.json | `details.title` | Детали | Подробности | §3.3 |
| deal-card.json | `fields.title` | Название | Заголовок | §2.4 |
| deal-card.json | `fields.status` | Статус | Состояние | §2.4, колонка «Состояние» |
| deal-card.json | `fields.amount` | Сумма | Стоимость | §2.3, §2.4 |
| deal-card.json | `fields.ownerId` | Ответственный | Владелец | §2.3, §2.4 |
| deal-card.json | `fields.wonAt` | Дата выигрыша | Время выигрыша | §2.4 |
| deal-card.json | `fields.lostAt` | Дата проигрыша | Время проигрыша | по аналогии с «Время выигрыша» (§2.4); в описи нет |
| deal-card.json | `fields.expectedCloseDate` | Дата закрытия | Ожидаемая дата закрытия | §2.1 |
| deal-card.json | `fields.createdAt` | Создана | Сделка создана | §2.3, §2.4 |
| deal-card.json | `contact.email` | Email | Адрес электронной почты | §3.3 |
| deal-card.json | `organization.website` | Сайт | Веб-сайт | §4.5 |
| deal-card.json | `products.differs` | Сумма сделки — {{amount}}. | Стоимость сделки — {{amount}}. | §2.1 («Стоимость сделки») |
| lists.json | `deals.kanban` | Канбан | Воронка продаж | §2.1, переключатель вида |
| lists.json | `columns.button` | Колонки | Настройка столбцов | §2.4 |
| lists.json | `columns.title` | Колонки списка | Настройка столбцов | §2.4 |
| lists.json | `columns.apply` | Готово | Сохранить | §2.4 |
| lists.json | `columns.reset` | Как было | Столбцы по умолчанию | §2.4 |
| lists.json | `fields.deals.status`, `column.deals.status` | Статус | Состояние | §2.4 |
| lists.json | `fields.deals.owner`, `column.deals.owner` | Ответственный | Владелец | §2.4 |
| lists.json | `fields.deals.amount`, `column.deals.amount` | Сумма | Стоимость | §2.4 |
| lists.json | `fields.deals.title`, `column.deals.title` | Название | Заголовок | §2.4 |
| lists.json | `fields.deals.createdAt`, `column.deals.createdAt` | Создано | Сделка создана | §2.4 |
| lists.json | `fields.deals.stageChangedAt`, `column.deals.stageChangedAt` | Смена этапа | Последнее изменение этапа | §2.4, невидимые колонки |
| lists.json | `fields.deals.wonAt`, `column.deals.wonAt` | Выиграно | Время выигрыша | §2.4 |
| lists.json | `fields.deals.lostAt`, `column.deals.lostAt` | Проиграно | Время проигрыша | по аналогии с «Время выигрыша»; в описи нет |
| lists.json | `fields.organizations.website`, `column.organizations.website` | Сайт | Веб-сайт | §4.5 |
| lists.json | `column.contacts.email` | Email | Адрес электронной почты | §4.2 |
| lists.json | `queue` | Без ответственного | Без владельца | §2.3 |
| lists.json | `bulk.owner` | Новый ответственный | Новый владелец | §2.4, «Массовое редактирование» |
| lists.json | `bulk.errors.OWNER_NOT_MEMBER` | ответственный не участник проекта | владелец не участник проекта | §2.4 |
| tasks.json | `form.duration`, `screen.column.duration` | Длительность | Продолжительность | §5.1 |
| tasks.json | `form.priorityNone` | Не задана | Отсутствует | §5.3 |
| tasks.json | `priority.low` | Низкая | Низкая важность | §5.3 |
| tasks.json | `priority.medium` | Средняя | Средняя важность | §5.3 (в Pipedrive «СРЕДНИЙ»; взято в одном ряду с двумя другими) |
| tasks.json | `priority.high` | Высокая | Высокая важность | §5.3 |
| tasks.json | `screen.quick.this_week` | Эта неделя | На этой неделе | §5.1 |
| tasks.json | `screen.quick.next_week` | Следующая неделя | На следующей неделе | §5.1 |
| tasks.json | `screen.quick.period` | Период | Выберите период | §5.1 |
| tasks.json | `screen.columns.button`, `screen.columns.title` | Колонки | Настройка столбцов | §5.1 |
| tasks.json | `screen.columns.reset` | По умолчанию | Столбцы по умолчанию | §2.4 |
| tasks.json | `screen.columns.apply` | Применить | Сохранить | §2.4 |
| tasks.json | `screen.column.contact` | Контакт | Контактное лицо | §5.1 |
| tasks.json | `screen.column.start` | Дата и время | Дата выполнения | §5.1 |
| filters.json | `fields.deals.status` | Статус | Состояние | §2.4 |
| filters.json | `fields.deals.owner` | Ответственный | Владелец | §2.3, §2.4 |
| filters.json | `fields.deals.amount` | Сумма | Стоимость | §2.3, §2.4 |
| filters.json | `fields.deals.title` | Название | Заголовок | §2.4 |
| filters.json | `fields.deals.createdAt` | Создано | Сделка создана | §2.4 |
| filters.json | `fields.deals.stageChangedAt` | Смена этапа | Последнее изменение этапа | §2.4 |
| filters.json | `fields.deals.wonAt` | Выиграно | Время выигрыша | §2.4 |
| filters.json | `fields.deals.lostAt` | Проиграно | Время проигрыша | по аналогии с «Время выигрыша»; в описи нет |
| filters.json | `fields.organizations.website` | Сайт | Веб-сайт | §4.5 |
| filters.json | `fields.task.startDate` | Начало | Дата начала | как поле формы задачи (`tasks.json` `form.startDate`): одно поле — одна подпись в форме и в фильтре |
| filters.json | `fields.task.doneAt` | Дата выполнения | Время выполнения | выбор по аналогии: в описи (§5.1) подпись обрезана («Время, когда задача была …»); «Время выполнения» — короткая формулировка, рядом с «Дата начала» не путается |
| filters.json | `values.priority.low`, `.medium`, `.high` | Низкая / Средняя / Высокая | Низкая важность / Средняя важность / Высокая важность | §5.3, как в `tasks.json` |
| timeline.json | `filter.all` | Всё | Все | §3.4, чипы «Истории» |
| timeline.json | `composer.note` | Заметка | Заметки | §3.4, вкладки composer |
| timeline.json | `composer.file` | Файл | Файлы | §3.4 |
| timeline.json | `fields.emails` | Email | Адрес электронной почты | §3.3 |
| timeline.json | `fields.website` | Сайт | Веб-сайт | §4.5 |
| contact-card.json | `side.email` | Email | Адрес электронной почты | §3.3, §4.2 |
| organization-card.json | `side.website` | Сайт | Веб-сайт | §4.5 |

Совпадали и не менялись: «Сводка», «Заполните», «Фокус», «История», «Список дел», «Просрочено», «Сегодня», «Завтра», «Добавить условие», «Показать закрытые сделки», «Выиграно» / «Проиграно» в зонах перетаскивания канбана, «Тема», «Важность», «Отметить как выполненное», «Результат», «Люди», «+ Сделка», «+ Человек», «+ Организация», «+ Запланируйте задачу», «Журнал изменений», «Следующая задача», «Ожидаемая дата закрытия», «Причина проигрыша» (колонка), «Владелец» в шапке сделки.

Оставлено сознательно:
- Заголовок окна проигрыша на канбане (`deals.json` `lost.title`): ru не называет сделку («Пометить как проиграно», как в Pipedrive), uk называет («Програти угоду «{{title}}»»). Украинские файлы тикет не меняет.
- Исполнитель задачи — «Ответственный» (`tasks.json`: форма, колонка, фильтр «Ответственный: все», передача задач; `filters.json` `fields.task.owner`). Пункт 1 тикета говорит о сделке; в Pipedrive у задачи не «Владелец», а «Назначено пользователю», а спецификация (раздел «Задачи») держит для колонки «Відповідальний».
- Колонка типа задачи — «Тип», а не «Действия» из Pipedrive: у нас «Действия» — меню строки.
- «Имя» и «Название» колонок контактов и организаций — не «Имя/название»: у нас колонки раздельные.
- Экраны без аналога в описи не тронуты (пункт 3): настройки, «История операций» (`history.json`, «Смена ответственного»), дубли (`duplicates.json`, «без ответственного»), аудит, вебхуки, источники заявок, поля.
- Каркас (`layout.json`) — подписи меню и поиска решены в тикетах 06, 07 и 21.
