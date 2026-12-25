# Переезд сервисов с Pipedrive на API CRM

Шпаргалка для того, кто переписывает сервис: какой запрос CRM заменяет каждый вызов Pipedrive.
Список вызовов — раздел 2.1 [каталога интеграций](../research/integrations/catalogue.md); правила
эпика — `.scratch/crm-integrations-api/spec.md`. Слоя, совместимого с Pipedrive, в CRM нет: вызовы
переписываются.

Полное описание полей и ответов отдаёт сам API: `GET /api/v1/docs` (страница) и
`GET /api/v1/openapi.json`. Если шпаргалка расходится с ним, верьте ему.

Все значения здесь выдуманы. Телефоны, email, ключи и id подставляются из переменных.

## Подключение

### Ключ и роль

1. На каждый сервис — свой ключ API: «Налаштування → Ключі API». Секрет показывают один раз. У
   ключей раздельные лимит и автор в истории, отзыв одного не останавливает остальные.
2. ALPI и «Франч» — разные проекты и разные ключи. Ключ видит только свой проект: запись другого
   проекта для него не существует (`404` или пустой список).
3. Роль ключа — отдельная, например «Інтеграція». Ей нужны:

| Что | Зачем |
|---|---|
| Охват сделок и контактов — «усі в проєкті», на чтение и на изменение | С охватом «лише свої» или «команда» ключ видит только общую очередь, то есть сделки без ответственного. Чужую сделку он не найдёт, а создать вторую не сможет. Владелец контакта ключу ничего не открывает: владелец — всегда человек |
| Доступ к воронкам — «усі» или те, с которыми работает сервис | Воронки вне списка, её этапов и сделок для ключа нет: списки их не содержат, запрос по id отвечает `404`. Новая воронка для роли со списком закрыта, пока её не отметят в роли. Условие сохранённого фильтра о закрытой воронке не применяется |
| Охват задач — «усі в проєкті» | С охватом уже ключ не видит ни одной задачи |
| Сделки, контакты, организации, задачи: смотреть, создавать, изменять | Чтение и запись записей. Заметкам хватает права изменять саму запись |
| Удалять сделки, контакты, организации | Только если сервис убирает записи в корзину. Возвращает их право «кошик: змінювати». Стереть окончательно ключ не может ни с какой ролью |
| Товары: смотреть | Каталог `GET /v1/products` |
| Товары: создавать, изменять; поля: изменять; воронки: создавать, изменять | Только если сервис сам пополняет каталог товаров, варианты списков и метки (Д8, Д12, Д13). Право «воронки: изменять» открывает ключу только метки: сами воронки он не меняет |
| Отдельное право «Передача угод іншому» | Только если сервис назначает ответственного: при создании сделки или через `/owner` |

Сервису, который только читает, хватает прав «смотреть».

### Переменные примеров

```sh
CRM='https://crm.example.com'
read -rs KEY                       # секрет ключа: на экране не появится, в историю не попадёт
AUTH="Authorization: Bearer $KEY"
JSON='Content-Type: application/json'
```

Остальные переменные (`$CONTACT`, `$DEAL`, `$PIPELINE`…) — id из ответов CRM. В примерах строка
`# К1 → 200` — номер примера и ожидаемый код ответа. Не ставьте на сервере `curl` с ключом в
командной строке: аргументы видны другим пользователям машины.

### Правила запросов

- **Лимит** — 600 запросов в минуту на ключ. Сверх него — `429 RATE_LIMITED`: подождите столько
  секунд, сколько в заголовке `Retry-After`, и повторите. Остаток — в `RateLimit-Remaining`.
- **`Idempotency-Key`** — ставьте на каждый `POST` и `PATCH`, до 255 символов. Берите значение из
  события, а не случайное: `payment-<id оплаты>-line`. Повтор того же запроса за 24 часа вернёт
  прежний ответ с заголовком `Idempotent-Replayed: true` и ничего не создаст.
  - **Новое значение** — когда CRM разобрала запрос и отказала: неверные данные, нет прав, записи нет,
    конфликт. Такой отказ `4xx` сохранён, и с прежним значением придёт он же, даже если причину
    устранили. **Кроме `403 PERMISSION_DENIED`:** он бывает и у запроса, который уже выполнен, и тогда
    новое значение создаст запись второй раз. Сначала проверьте по правилу «`403 PERMISSION_DENIED` на
    повтор» ниже.
  - **Прежнее значение** — при обрыве связи, `5xx`, `401`, `429`, `403 API_KEY_NOT_ALLOWED`,
    `409 PROJECT_MIRROR_READ_ONLY` и `409 IDEMPOTENCY_IN_PROGRESS`: эти ответы не сохраняются. У
    загрузки файла (Ф2) не сохраняется ни один отказ `4xx`.
  - **`403 PERMISSION_DENIED` на повтор.** Прежний ответ об успехе CRM отдаёт, только пока у роли
    ключа не меньше прав, чем при первом запросе. Сравниваются признак администратора, действия,
    охваты чтения и изменения, отдельные права и доступ к группам полей. Прав стало меньше — `403` без
    данных, ничего не создаётся. Первый настоящий отказ выглядит так же, поэтому на любой `403`
    отправьте тот же запрос с прежним значением ещё раз и посмотрите на заголовок:
    - снова `403` и `Idempotent-Replayed: true` есть — это сохранённый отказ, запрос не выполнялся.
      Поправьте роль и возьмите новое значение;
    - снова `403`, а заголовка нет — запрос **уже выполнен** раньше, а прав с тех пор стало меньше.
      Верните их роли и в пределах 24 часов от первого запроса повторите с **прежним** значением:
      придёт прежний ответ. Новое значение создаст запись второй раз.
    - **Первые 24 часа после выкладки этой версии** `403` без заголовка придёт и тогда, когда прав не
      убавилось: у запросов, выполненных до выкладки, права не сохранены. Менять роль бесполезно.
      Проверьте чтением (`GET`), создана ли запись или внесено ли изменение. Есть — возьмите id оттуда
      и больше не отправляйте запрос. Нет — отправьте с новым значением.
  - `409 IDEMPOTENCY_IN_PROGRESS` — первый такой же запрос ещё идёт, CRM ждала его 10 секунд.
    Повторите позже: придёт ответ первого. С новым значением запись создастся второй раз.
  - `422 IDEMPOTENCY_KEY_REUSED` — значение уже занято **другим** запросом. Повтор не поможет:
    исправьте сборку значения, у каждого запроса оно своё.
  - **Через 24 часа защиты нет: тот же запрос выполнится заново.** Второй раз появятся строка товара,
    заметка, задача, организация и контакт без телефона. Сделка — тоже, даже
    если прежняя ещё открыта; у запроса с новым контактом без телефона (С2) вторым будет и контакт.
    `PATCH` и действия над сделкой перезапишут то, что изменили позже. Если источник может прислать
    событие повторно через сутки, храните у себя id события и id созданной записи и сверяйтесь до
    запроса.
  - `PUT` и `DELETE` заголовок не учитывают: повтор и так ничего не добавит.
- **Списки** — `{ "data": [...], "next_cursor": "…" }`, `limit` от 1 до 200 (по умолчанию 50).
  Следующая страница — `cursor=<next_cursor>` с теми же параметрами. `null` — страниц больше нет.
  `start` и `more_items_in_collection` нет. Без страниц, простым массивом, отдаются справочники:
  воронки, поля, товары, метки, пользователи, типы задач, фильтры.
- **Время** — ISO 8601 с поясом: `2026-12-01T00:00:00Z`. Ответы — в UTC. День, которого нет в
  календаре (30 февраля, год 0000), и пояс дальше `±15:59` — `400`; в своём поле записи — `422`.
  Год дат сделки, задачи, своего поля и условия `filter` — от 1800 до 2999; вне границ — тот же
  отказ. Дата, которая уже лежит в записи, не проверяется заново: её можно прислать без изменений.
  «Сегодня», «просрочено» и время задач у ключа — в часовом поясе проекта: личный пояс сотрудника,
  даже того, кто создал ключ, на ответы ключу не влияет.
- **`filter`** — условия в JSON. Снаружи всегда группа, даже у одного условия:
  `{"and":[{"field":"…","op":"…","value":…}]}`; условие без `and` или `or` — `400`.
- **Телефоны, даты и JSON в адресе** кодируйте: `curl -G --data-urlencode`.

### Ошибки

Тело ошибки — `application/problem+json`. Разбирайте `code`, а не текст; `details.path` называет
неверный параметр.

| Код | Когда | Что делать |
|---|---|---|
| `400 INVALID_DEAL` | Неверный параметр или тело у сделок и строк товаров, в том числе `primary_contact`, `include`, `filter`; в сохранённом фильтре `filter_id` — неверное условие, путь — `filter_id.and.0.value` | Исправить запрос или фильтр |
| `400 INVALID_CONTACT`, `INVALID_ORGANIZATION`, `INVALID_TASK`, `INVALID_NOTE`, `INVALID_FILE`, `INVALID_PRODUCT` | То же у контактов, организаций, задач, заметок, файлов; `INVALID_PRODUCT` — тело товара (Д12) | Исправить запрос |
| `400 INVALID_SEARCH` | Неверный параметр поиска `/v1/search`, в том числе слишком длинный `q` | Исправить запрос |
| `400 INVALID_FILTER` | Неверный `type`, `q` или `pipedrive_id` у `/v1/filters` | Исправить запрос |
| `400 INVALID_INPUT` | В любом запросе — символ с кодом 0 (`\u0000` в JSON, `%00` в адресе). Неверный параметр или тело у полей, вариантов списков, меток и регистраций, неверный параметр списка товаров. У регистраций с `path: "from"` — ещё и период без `from` или длиннее 31 суток, если охват сделок роли уже «усі в проєкті» | Исправить запрос; период — рецепт 7 |
| `401 API_KEY_INVALID` | Ключ неверный, отозван или истёк | Остановиться, сообщить |
| `403 API_KEY_NOT_ALLOWED` | Маршрут не для ключей | Прав добавить нельзя: ищите другой запрос в таблице |
| `403 PERMISSION_DENIED` | У роли нет права или запись вне охвата изменения; на повтор с `Idempotency-Key` — прав стало меньше, чем при первом запросе | Поправить роль ключа; повтор — «Правила запросов», `Idempotency-Key` |
| `404 NOT_FOUND` | Нет поля или воронки либо поле скрыто от роли | Проверить id и роль |
| `404 DEAL_NOT_FOUND`, `CONTACT_NOT_FOUND`, `ORGANIZATION_NOT_FOUND`, `TASK_NOT_FOUND`, `REGISTRATION_NOT_FOUND`, `PRODUCT_NOT_FOUND`, `LINE_NOT_FOUND`, `NOTE_NOT_FOUND`, `FILE_NOT_FOUND`, `LABEL_NOT_FOUND`, `FILTER_NOT_FOUND` | Записи нет, она в корзине или вне охвата | То же |
| `404 DEAL_MERGED`, `CONTACT_MERGED` | Запись слили с другой | Взять `details.merged_into_id` и заменить id у себя |
| `409 IDEMPOTENCY_IN_PROGRESS` | Такой же запрос с этим `Idempotency-Key` ещё выполняется | Подождать и повторить с **прежним** значением |
| `409 FIELD_PURGE_PENDING` | Поле ждёт окончательного удаления: его варианты не создаются и не меняются (Д8) | Убрать поле из сервиса |
| `409 LABEL_NAME_TAKEN` | Метка с таким названием уже есть; регистр не важен (Д13) | Найти её в `GET /v1/deal-labels` |
| `409 PROJECT_MIRROR_READ_ONLY` | Проект ещё копирует Pipedrive | Ждать дня перехода |
| `422 IDEMPOTENCY_KEY_REUSED` | Этот `Idempotency-Key` уже занят другим запросом | Исправить сборку значения |
| `422 INVALID_PHONE`, `INVALID_EMAIL` | В телефоне нет ни одной цифры или он длиннее 100 знаков; email не разобрать — и в поиске, и при создании; место — в `details.path` | Рецепт 1, шаг 5: заявку не терять |
| `422 STAGE_REQUIREMENTS_MISSING` | Не заполнены обязательные поля этапа или выигрыша; список — в `errors`: `custom.<код>` — своё поле сделки, `contactCustom.<код>` и `organizationCustom.<код>` — своё поле её контакта и организации, без точки — остальное. Поля, закрытые от ключа, не названы: их число — в `details.hiddenCount` | Передать в том же запросе: свои поля сделки — в `custom`, прочее — в `fill` (ниже, под таблицей С) |
| `422 CUSTOM_FIELD_UNKNOWN`, `CUSTOM_FIELD_INVALID` | Кода поля нет или он скрыт от роли; значение не того вида (`details.reason`; `precision` — сумма точнее копейки или меньше неё, `year` — год даты вне 1800–2999). Поле — в `details.field` | Сверить с `GET /v1/fields` |
| `422 FIELD_OPTIONS_NOT_ALLOWED` | Поле — не список: вариантов у него нет (Д8) | Сверить `type` поля с `GET /v1/fields` |
| `422 DEAL_DATE_IN_FUTURE` | Дата создания, выигрыша или проигрыша позже текущего времени больше чем на 5 минут; поле — в `details.path` | Проверить часы и часовой пояс даты |
| `422 DEAL_DATE_STATUS_MISMATCH` | `wonAt` у сделки, которая не выиграна, или `lostAt` у той, которая не проиграна | Сначала С7 или С8; дату можно передать в них же |
| `422 TASK_RESULT_ARCHIVED`, `CONTACT_LANGUAGE_ARCHIVED` | Результат задачи или язык контакта в архиве (Д14); место — в `details.path` | Взять действующее значение из справочника |
| `422 CURRENCY_ARCHIVED` | Валюта сделки или новой цены товара в архиве (Д15). Валюты нет в списке проекта — `400 INVALID_DEAL` (у товара — `INVALID_PRODUCT`), `details.path` — `currency` (у товара — `prices.<код>`) | Взять действующую валюту проекта |
| `422 PRODUCT_ARCHIVED`, `PRICE_REQUIRED` | Товар в архиве; у товара нет цены в валюте сделки | Взять другой товар; передать `unitPrice` |
| `422 DISCOUNT_TOO_LARGE` | Скидка суммой больше суммы строки. Бывает и тогда, когда меняют только количество или цену | Уменьшить `discount` тем же запросом |
| `422 DEAL_LABEL_LIMIT_REACHED`, `PIN_LIMIT_REACHED` | Больше 100 меток у сделки, больше 100 закреплённых заметок у записи | Снять лишнее |
| `422 LABEL_LIMIT_REACHED` | В проекте уже 1000 меток (Д13) | Взять имеющуюся метку; лишние удаляет администратор |
| `503 RECORDS_BUSY` | Смена ответственного сделки (С10), создание сделки с участниками (С1) и запросы с `fill` (С5, С6, С7, С24): сделку, её задачи или контакт всё время меняет кто-то ещё. Не изменилось ничего | Повторить через несколько секунд с **прежним** `Idempotency-Key` |
| `503 QUERY_TIMEOUT` | Чтение (`GET`) выполнялось в базе дольше 10 секунд и остановлено; данные не изменились. Запись ключом так не обрывается: предел (30 секунд) есть только у отката изменений ключа, его запускает администратор в CRM | Сузить фильтр и повторить позже; для отката — взять период короче |

### До дня перехода

Пока проект — зеркало Pipedrive ([pipedrive-sync.md](pipedrive-sync.md)), ключ только читает:
любая запись и приём регистраций отвечают `409 PROJECT_MIRROR_READ_ONLY`, событий об изменениях из
Pipedrive нет. Читающие сервисы можно переводить и проверять уже в это время, пишущие — со дня
перехода.

## Что устроено иначе

- **id — UUID**, а не числа. id пользователя — строка без дефисов. Старые числовые id находит
  параметр `pipedrive_id` (рецепт 8).
- **Поля — по коду**: `custom: {"<код>": <значение>}` вместо 40-символьных ключей. Вариант списка —
  UUID варианта. Коды и варианты — в `GET /v1/fields`.
- **Вместо одного `PUT /deals/{id}` — отдельные действия**: этап, выигрыш, проигрыш, открытие
  заново, ответственный, воронка, метка. `PATCH` меняет только название, сумму, валюту, дату
  закрытия, организацию и поля. Общей транзакции у действий нет: у каждого свой `Idempotency-Key`,
  после сбоя продолжайте с того, что не прошло.
- **Открытых сделок у человека в воронке может быть несколько**, как в Pipedrive. `POST /v1/deals`
  всегда создаёт новую и об открытых не предупреждает: нужна прежняя — сначала найдите её (рецепт 1).
  Создать сделку или дополнить открытую, через API решает сам сервис. У приёма заявок это выбор
  источника ([ниже](#приём-заявки-одним-запросом)).
- **Бронь, оплата и пакет — строки товаров** сделки, а не поля.
- **UTM, форма, вебинар, клик-id новых заявок — в регистрации**, а не в полях сделки. Нужны и в полях —
  администратор настраивает это у источника («Поля угоди»).
- **CRM сама ничего не делает**: ни задач, ни смены этапа, ни назначения. Это работа сервиса по
  событию.
- **Умолчания списка сделок для ключа**: сделки любого статуса, кроме архивных. Только открытые —
  `status=open`; архивные — `archived=any`.

## Таблица «вызов Pipedrive → запрос CRM»

Пути CRM — без адреса и `/api`: `GET /v1/deals` — это `GET $CRM/api/v1/deals`. Пример к строке — под
таблицей, с тем же номером.

### Контакты

| № | Pipedrive | CRM | Что иначе |
|---|---|---|---|
| К1 | `GET /v1/persons/search?term=&fields=email\|phone[&exact_match]` | `GET /v1/contacts?phone=` или `?email=` | Телефон — в любой записи: `067 123 45 67` и `+380671234567` — один номер. **Один номер бывает у нескольких клиентов: в `data` их тогда несколько**, старые первыми. Email — без учёта регистра. Оба параметра вместе — оба условия, поэтому «телефон, потом email» — два запроса. Контакт вне охвата — не в `data`, а отметкой `outOfScope` |
| К2 | `GET /api/v2/persons/search` | то же | Контакты, у которых совпали только последние 9 цифр, — отдельно, в `possibleMatches`: это может быть другой человек. Иностранный номер передавайте с «+» и кодом страны |
| К3 | `POST /v1/persons` | `POST /v1/contacts` | Имя раздельно: `firstName`, `lastName`. `owner_id` → `ownerId`. Первый телефон и email — основные. Телефон есть у другого клиента — контакт всё равно создаётся, у кого номер ещё есть — в `phoneMatches`. `ownerId` отключённого — как в С1 |
| К4 | `GET /api/v2/persons` | `GET /v1/contacts?filter_id=` | Списка всех контактов без условия нет: нужен `phone`, `email`, `pipedrive_id` или сохранённый фильтр контактов |
| К5 | `POST /api/v2/persons` | `POST /v1/contacts` | Как К3 |
| К6 | `GET /api/v2/persons/{id}` | `GET /v1/contacts/{id}` | `phones` и `emails` — массивы строк, основной первым. Телефон — как его ввели, может быть без «+»; международный вид — `phoneDetails[].international` или `null`. `job_title` → `jobTitle`, `birthday` → `birthday`; метки и мессенджеры — см. «Должность, день рождения и данные из Pipedrive» ниже |
| К7 | `GET /v1/persons/{id}/deals?status=…` | `GET /v1/deals?contact=<id>` | `contact` находит и сделки, где человек только участник; только основной контакт — `primary_contact`. `status=all_not_deleted` → `status=any`. Воронку отбирает сервер: `pipeline=` |
| К8 | `GET /api/v2/deals?person_id=[&status=open]` | `GET /v1/deals?primary_contact=<id>&status=open` | Как К7 |
| К9 | `DELETE /v1/persons/{id}` | `DELETE /v1/contacts/{id}` | В корзину на 30 дней. Контакт основной в сделках — нужен выбор: `?deals=keep` оставляет их без контакта, `?deals=trash&confirm=<id сделок через запятую>` убирает вместе с ним. Без выбора или когда список сделок уже другой — `409 CONTACT_HAS_DEALS`, ничего не меняется. Организация — `DELETE /v1/organizations/{id}`, без вопросов |
| К10 | — | `GET /v1/contacts/{id}/removal` | Сделки контакта и что роль вправе с ними сделать — до удаления |
| К11 | — | `POST /v1/contacts/{id}/restore` | Возвращает и сделки: убранные вместе с ним и оставленные без него, если им не поставили другой контакт. Организация — `POST /v1/organizations/{id}/restore` |

```sh
# К1 → 200
curl -G -H "$AUTH" "$CRM/api/v1/contacts" --data-urlencode "phone=$PHONE"

# К2 → 200
curl -G -H "$AUTH" "$CRM/api/v1/contacts" --data-urlencode "email=$EMAIL"

# К3 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0001-contact' "$CRM/api/v1/contacts" \
  -d '{"firstName":"Олена","lastName":"Тестова","phones":["'"$PHONE"'"],"emails":["'"$EMAIL"'"]}'

# К4 → 200
curl -H "$AUTH" "$CRM/api/v1/contacts?filter_id=$CONTACT_FILTER&limit=200"

# К5 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0002-contact' "$CRM/api/v1/contacts" \
  -d '{"firstName":"Тест без телефону"}'

# К6 → 200
curl -H "$AUTH" "$CRM/api/v1/contacts/$CONTACT"

# К7 → 200
curl -H "$AUTH" "$CRM/api/v1/deals?contact=$CONTACT&status=any"

# К8 → 200
curl -H "$AUTH" "$CRM/api/v1/deals?primary_contact=$CONTACT&status=open"

# К9, сделки остаются → 204
curl -X DELETE -H "$AUTH" "$CRM/api/v1/contacts/$CONTACT?deals=keep"

# К10 → 200
curl -H "$AUTH" "$CRM/api/v1/contacts/$CONTACT/removal"

# К11 → 200
curl -X POST -H "$AUTH" -H 'Idempotency-Key: undo-0001-contact' "$CRM/api/v1/contacts/$CONTACT/restore"
```

**Должность, день рождения и данные из Pipedrive.**

- `jobTitle` — текст до 255 символов, `birthday` — день `ГГГГ-ММ-ДД` без времени и пояса, год от
  1800 до 2999. Оба поля есть в ответах `/v1/contacts` (список, поиск, карточка, создание, правка) и
  пишутся `POST` и `PATCH`, `null` очищает. В контакте внутри сделки, `GET /v1/deals` с
  `include=contact`, их нет: берите `GET /v1/contacts/{id}`. Дата с временем или несуществующий
  день — `400 INVALID_CONTACT`.
- `fromPipedrive` — метки и мессенджеры, перенесённые из Pipedrive: `{"labels": [], "messengers":
  [{"label": "telegram", "value": "@example"}]}` или `null`. Только чтение и только в карточке:
  `GET /v1/contacts/{id}` и ответы на создание, правку и возврат из корзины. В списках и поиске
  этого поля нет.
- `GET /v1/{deals|contacts|organizations|tasks}/{id}/from-pipedrive` — значения Pipedrive, которые CRM не
  приняла: массив из `kind` (`field`, `custom`, `product`, `file`), `field` или `name`, исходного `value` и
  причины `reason`; у файла ещё `size`. Нечего показать — `[]`. Только чтение, право — как на саму
  запись. Поле из закрытой для роли группы не отдаётся; значение поля, которого в CRM нет (`key`), — только
  роли с правом «Інтеграції: змінювати».

### Сделки

| № | Pipedrive | CRM | Что иначе |
|---|---|---|---|
| С1 | `POST /v1/deals` | `POST /v1/deals` | Обязательны название и воронка. Контакт — `contactId` или новый `contact` в том же запросе (и его `jobTitle`, `birthday`, `language`, `organizationId`: организация сделки сама новому контакту не ставится); без `contactId` и `contact` сделка создаётся без контакта (на организацию — `organizationId` — или только с названием). Без `stageId` — первый этап. Сразу закрытая — `status` `won` или `lost` с датой `wonAt` или `lostAt` (без неё — сейчас) и причиной, как в С7 и С8; задним числом — `createdAt`. Для закрытой и для `createdAt` роли ключа нужно и право менять сделки. События — `deal.created`, затем `deal.won` или `deal.lost`. Метки — `labelIds`. Товары — `products`: до 100 строк с полями С18, тоже с правом менять сделки; `amount` они не меняют. Не подошла одна строка — не создаётся ничего, `errors[].field` называет её (с нуля): `products.1.discount`. Участники — `participants`: до 100 с полями и отказами С22, право и правило «всё или ничего» те же, что у товаров (`participants.1.contactId`); отдельного `deal.updated` о них нет, сделку читайте по `deal.created`. `ownerId` — с правом передачи сделок, без него сделка в общей очереди. Участие этого человека отключено — сделка всё равно создаётся, без ответственного, и в ответе `warnings: ["OWNER_DISABLED"]`. Id не участника проекта — `422 OWNER_NOT_MEMBER` |
| С2 | `POST /api/v2/deals` | то же | Как С1 |
| С3 | `GET /v1/deals/{id}`, `GET /api/v2/deals/{id}` | `GET /v1/deals/{id}` | Поля — в `custom`, товары — в `products`, метки — в `labelIds`. Имени и телефона контакта нет: К6. `primaryContactId: null` — у сделки нет контакта |
| С4 | `PUT /v1/deals/{id}`: название, сумма, валюта, поля | `PATCH /v1/deals/{id}` | Меняется только переданное; `null` очищает поле. Сумма — число, не строка; `amount: null` — «не указана»: в ответе 0, но обязательную на этапе сумму она не заполняет. Основной контакт — `primaryContactId`, `null` убирает его из сделки (сам контакт остаётся); человек, который уже участник сделки, — `409 CONTACT_IS_PARTICIPANT`. Даты: `createdAt` — у любой, `wonAt` — у выигранной, `lostAt` — у проигранной; `null` для них — `400`. Правка даты даёт `deal.updated`, а не второй выигрыш |
| С5 | `PUT /v1/deals/{id}` `{stage_id}` | `POST /v1/deals/{id}/stage` | Этап той же воронки. Обязательные поля этапа — в `custom` и `fill` этого же запроса |
| С6 | `PUT /v1/deals/{id}` `{pipeline_id}` | `POST /v1/deals/{id}/move` | Без `stageId` — первый этап новой воронки |
| С7 | `PUT /v1/deals/{id}` `{status: "won"}` | `POST /v1/deals/{id}/win` | Обязательные поля передайте в `custom` и `fill` этого же запроса или заполните заранее через С4. Не заполнены — `422 STAGE_REQUIREMENTS_MISSING`, сделка остаётся открытой. Дата выигрыша — `wonAt`, момент с часовым поясом (`2026-11-20T12:30:00+02:00`); без неё — сейчас |
| С8 | `PUT /v1/deals/{id}` `{status: "lost"}` | `POST /v1/deals/{id}/lose` | Причина — `lostReasonId` из `GET /v1/lost-reasons` или свой текст `lostReasonText`. Её можно не передавать. Проект включил «Вимагати причину програшу» — без причины `422 LOST_REASON_REQUIRED`, сделка остаётся открытой. Ключом настройку не прочитать: спросите администратора («Налаштування → Причини програшу») или обработайте этот отказ. В событии `deal.lost` поле `lost_reason_id: null` значит, что причина введена текстом или её нет: различает `lostReasonText` сделки. Дата проигрыша — `lostAt`, как `wonAt` в С7 |
| С9 | `PUT /v1/deals/{id}` `{status: "open"}` | `POST /v1/deals/{id}/reopen` | Другие открытые сделки контакта не мешают |
| С10 | `PUT /v1/deals/{id}` `{user_id}` | `POST /v1/deals/{id}/owner` | Нужно право передачи сделок. `null` — в общую очередь |
| С11 | `PUT /v1/deals/{id}` `{label}` | `PUT` и `DELETE /v1/deals/{id}/labels/{labelId}` | По одной метке, остальные не трогаются (рецепт 4) |
| С12 | `PATCH /api/v2/deals/{id}` | С4–С11 | Как `PUT`: поля отдельно, действия отдельно |
| С13 | `GET /v1/deals?stage_id=&status=open` | `GET /v1/deals?stage=&status=open` | — |
| С14 | `GET /v1/deals?status=won&sort=won_time DESC` | событие `deal.won` (рецепт 9) или `GET /v1/deals?status=won&sort=wonAt:desc` | Опрос больше не нужен |
| С15 | `GET /v1/deals?status=all_not_deleted&sort=update_time DESC` | `GET /v1/deals?status=any&sort=updatedAt:desc` | Не читайте всю базу: условие по `updatedAt` (рецепт 7). `include=contact` сразу даёт телефоны и email |
| С16 | `GET /v1/deals?filter_id=` | `GET /v1/deals?filter_id=<UUID>` | UUID по старому id — рецепт 8 |
| С17 | `GET /v1/pipelines/{id}/deals?filter_id=` | `GET /v1/deals?pipeline=&filter_id=` | Условия складываются через «и» |
| С18 | `POST /v1/deals/{id}/products` | `POST /v1/deals/{id}/products` | `item_price` → `unitPrice`, без него — цена каталога в валюте сделки. `discount_type` → `discountType`, `tax_method` → `taxMethod`, `comments` → `comment`; `discount` и `tax` — под теми же именами. Сумму сделки строка не меняет (рецепт 2) |
| С19 | `DELETE /v1/deals/{id}` | `DELETE /v1/deals/{id}` | Сделка уходит в корзину, через 30 дней корзина стирает её. Право «сделки: удалять» |
| С20 | вернуть удалённую сделку | `POST /v1/deals/{id}/restore` | Право «кошик: змінювати». Контакт сделки в корзине — `409 CONTACT_IN_TRASH`: сначала верните его (К11) |
| С21 | `GET /v1/deals/{id}/participants` | `GET /v1/deals/{id}` | Участники — в поле `participants`: `contactId` и `role`. Основного контакта среди них нет |
| С22 | `POST /v1/deals/{id}/participants` | `POST /v1/deals/{id}/participants` | `person_id` → `contactId`. Уже участник — `409 PARTICIPANT_EXISTS`, основной контакт — `409 CONTACT_IS_PRIMARY`. Сменить роль — `PUT /v1/deals/{id}/participants/{contactId}` |
| С23 | `DELETE /v1/deals/{id}/participants/{participant_id}` | `DELETE /v1/deals/{id}/participants/{contactId}` | В адресе — id контакта, а не участия. Сам контакт остаётся |
| С24 | — | `POST /v1/deals/{id}/upsell` | Допродажа: новая открытая сделка из любой — открытой, выигранной или проигранной, — с теми же контактом и организацией, в воронке допродаж или в названной `pipelineId`. С `"withProducts": true` — с товарами исходной и в её валюте (право «сделки: изменять»); сумма новой сделки — 0. Исходная не меняется. Воронка допродаж не назначена — `422 UPSELL_PIPELINE_MISSING` |
| С25 | `POST /v1/deals/{id}/duplicate` | `POST /v1/deals/{id}/duplicate` | Копия: новая открытая сделка с теми же названием, контактом, организацией, участниками, ответственным, суммой, датой закрытия, полями, метками, товарами, воронкой и этапом. Заметки, файлы, задачи, заявки и история остаются у исходной. Тело не нужно. Обязательные поля копию не останавливают |

**Обязательные системные поля.** Администратор воронки может потребовать на этапе и системные поля сделки,
её метки и участников, поля основного контакта и организации. Они приходят в `errors[].field` своим именем:

| Чьё | Имена |
|---|---|
| Сделки | `amount`, `expectedCloseDate`, `organizationId`, `primaryContactId`, `participants`, `ownerId`, `labels`, `products` |
| Основного контакта | `contactPhone`, `contactEmail`, `contactLastName`, `contactJobTitle`, `contactBirthday`, `contactLanguage`, `contactOrganizationId`, `contactOwnerId`; своё поле — `contactCustom.<код>` |
| Организации сделки | `organizationAddress`, `organizationWebsite`, `organizationOwnerId`; своё поле — `organizationCustom.<код>` |

Под теми же именами они передаются в `fill` запросов С5, С6, С7 и С24. Свои поля контакта и организации — объектом
«код → значение» в `contactCustom` и `organizationCustom`:

```json
{ "stageId": "<UUID этапа>", "fill": { "amount": 1500, "contactPhone": "+380 50 000 00 00" } }
```

- Всё или ничего: отказ любого поля не меняет ни сделку, ни контакт, ни этап.
- `amount: 0` — заполненная сумма. Не передать сумму при создании или передать `null` — нет: сделка без указанной
  суммы, хотя в ответе тоже 0. `null` в `fill` ничего не заполняет и прежнюю сумму не стирает.
- `products` — новые строки, как в С18; прежние остаются. `contactPhone` и `contactEmail` добавляются основному
  контакту сделки к имеющимся; нужно право «контакты: изменять». Нет контакта — передайте и `primaryContactId`.
- `labels` (список id) и `participants` (`[{ "contactId", "role" }]`) добавляются к имеющимся. Основной контакт
  участником не считается.
- Остальные `contact…` и `organization…` пишутся самой записи, поэтому нужно право менять контакты или организации,
  и меняют прежнее значение. Пустое значение — `400`. Нет организации — передайте и `organizationId`.
- `ownerId` требует права передачи сделок, как С10.
- `503 RECORDS_BUSY` — сделку или её контакт всё время меняет кто-то ещё: не изменилось ничего, повторите запрос с
  прежним `Idempotency-Key`.
- При создании сделки сразу на таком этапе (С1) поля сделки — обычные поля тела; поля контакта и организации
  должны быть заполнены у них самих.
- `details.system[].fillable: false`, у своих полей контакта и организации — `details.records[].fillable: false` — ключ заполнить это поле не может: нет права или охвата. Нужен
  администратор.

У ответов С24 и С25 есть список `notCopied` — чего в новой сделке нет: поле закрыто от роли ключа или
в архиве (`fields`), вариант в архиве или участник отключён (`fieldValues`), товар в архиве (`products`), контакт
или организация в корзине либо контакт вне охвата ключа (`contact`, `organization`, `participants`),
ответственного назначить нельзя — сделка в общей очереди (`owner`), воронка в архиве или этап удалён
(`pipeline`, `stage`). Пустой список — перенесено всё. Имён и значений в нём нет. Обоим нужны право «сделки:
создавать» и чтение исходной; без «сделки: изменять» в копии нет участников и товаров.

```sh
# С1 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0001-deal' "$CRM/api/v1/deals" \
  -d '{"title":"Тестова угода","pipelineId":"'$PIPELINE'","contactId":"'$CONTACT'","amount":100,"currency":"EUR"}'

# С2 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0003-deal' "$CRM/api/v1/deals" \
  -d '{"title":"Угода з новим контактом","pipelineId":"'$PIPELINE'","contact":{"firstName":"Тест"}}'

# С3 → 200
curl -H "$AUTH" "$CRM/api/v1/deals/$DEAL"

# С4 → 200
curl -X PATCH -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0001-amount' "$CRM/api/v1/deals/$DEAL" \
  -d '{"amount":150.5,"custom":{"'$OPTION_FIELD'":"'$OPTION'"}}'

# С5 → 200
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0001-stage' "$CRM/api/v1/deals/$DEAL/stage" \
  -d '{"stageId":"'$STAGE'"}'

# С6 → 200
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0001-move' "$CRM/api/v1/deals/$DEAL/move" \
  -d '{"pipelineId":"'$OTHER_PIPELINE'"}'

# С7 → 200
curl -X POST -H "$AUTH" -H 'Idempotency-Key: payment-0001-win' "$CRM/api/v1/deals/$DEAL/win"

# С8 → 200
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0001-lose' "$CRM/api/v1/deals/$DEAL/lose" \
  -d '{"lostReasonText":"Тестова причина"}'

# С9 → 200
curl -X POST -H "$AUTH" -H 'Idempotency-Key: form-0004-reopen' "$CRM/api/v1/deals/$DEAL/reopen"

# С10 → 200
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0001-owner' "$CRM/api/v1/deals/$DEAL/owner" \
  -d '{"ownerId":"'$OWNER'"}'

# С11 → 200
curl -X PUT -H "$AUTH" "$CRM/api/v1/deals/$DEAL/labels/$LABEL"

# С12 → 200
curl -X PATCH -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0001-title' "$CRM/api/v1/deals/$DEAL" \
  -d '{"title":"Нова назва"}'

# С13 → 200
curl -H "$AUTH" "$CRM/api/v1/deals?stage=$STAGE&status=open"

# С14 → 200
curl -H "$AUTH" "$CRM/api/v1/deals?status=won&sort=wonAt:desc&limit=50"

# С15 → 200
curl -H "$AUTH" "$CRM/api/v1/deals?status=any&sort=updatedAt:desc&include=contact&limit=200"

# С16 → 200
curl -H "$AUTH" "$CRM/api/v1/deals?filter_id=$FILTER&limit=200"

# С17 → 200
curl -H "$AUTH" "$CRM/api/v1/deals?pipeline=$PIPELINE&filter_id=$FILTER&limit=200"

# С18 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: order-0001-line' "$CRM/api/v1/deals/$DEAL/products" \
  -d '{"productId":"'$PRODUCT'","quantity":1,"unitPrice":90}'

# С19 → 204
curl -X DELETE -H "$AUTH" "$CRM/api/v1/deals/$DEAL"

# С20 → 200
curl -X POST -H "$AUTH" -H 'Idempotency-Key: undo-0001-deal' "$CRM/api/v1/deals/$DEAL/restore"

# С22 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0001-participant' "$CRM/api/v1/deals/$DEAL/participants" \
  -d '{"contactId":"'$PARTICIPANT'","role":"Бухгалтер"}'

# С22, сменить роль → 200
curl -X PUT -H "$AUTH" -H "$JSON" "$CRM/api/v1/deals/$DEAL/participants/$PARTICIPANT" \
  -d '{"role":"Керівник"}'

# С23 → 204
curl -X DELETE -H "$AUTH" "$CRM/api/v1/deals/$DEAL/participants/$PARTICIPANT"

# С24 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: upsell-0001' "$CRM/api/v1/deals/$DEAL/upsell" \
  -d '{"title":"Літній табір — Тестова Олена"}'

# С25 → 201
curl -X POST -H "$AUTH" -H 'Idempotency-Key: duplicate-0001' "$CRM/api/v1/deals/$DEAL/duplicate"
```

### Заметки

| № | Pipedrive | CRM | Что иначе |
|---|---|---|---|
| Н1 | `POST /v1/notes` | `POST /v1/deals/{id}/notes` или `/v1/contacts/{id}/notes`, `/v1/organizations/{id}/notes` | Заметку создают у записи. `content` → `text`, `pinned_to_deal_flag` → `pinned: true`. HTML — как в Pipedrive, сервер его очищает (рецепт 6) |
| Н2 | `GET /v1/notes?deal_id=&pinned_to_deal_flag=1` | `GET /v1/deals/{id}/notes?pinned=true` | Новые сверху. Заметка длиннее 4 000 символов приходит началом, с `truncated: true`; весь текст — `GET /v1/deals/{id}/notes/{noteId}` (рецепт 6) |
| Н3 | `PUT /v1/notes/{id}`: открепить | `DELETE /v1/deals/{id}/notes/{noteId}/pin` | Можно и чужую заметку. Закрепить — `PUT` по тому же пути |
| Н4 | `PUT /v1/notes/{id}`: переписать | `PATCH /v1/deals/{id}/notes/{noteId}` | Только заметку, которую создал этот же ключ; чужую — `403`. Кто и когда последним изменил текст — `editedByName` и `editedAt` |

```sh
# Н1 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: call-0001-note' "$CRM/api/v1/deals/$DEAL/notes" \
  -d '{"text":"<p><b>Дзвінок</b>: домовились про зустріч</p>","pinned":true}'

# Н2 → 200
curl -H "$AUTH" "$CRM/api/v1/deals/$DEAL/notes?pinned=true"

# Н3 → 200
curl -X DELETE -H "$AUTH" "$CRM/api/v1/deals/$DEAL/notes/$NOTE/pin"

# Н4 → 200
curl -X PATCH -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: call-0001-note-v2' "$CRM/api/v1/deals/$DEAL/notes/$NOTE" \
  -d '{"text":"<p>Уточнено після дзвінка</p>"}'
```

### Файлы

У сделок, контактов, организаций и задач маршруты одинаковые: `/v1/deals/{id}/files`,
`/v1/contacts/{id}/files`, `/v1/organizations/{id}/files`, `/v1/tasks/{id}/files`. Права на файл задачи —
права на саму задачу.

| № | Pipedrive | CRM | Что иначе |
|---|---|---|---|
| Ф1 | `GET /v1/deals/{id}/files` | `GET /v1/deals/{id}/files` | Новые сверху, страницами. `warning: true` — на экране у файла предупреждение: он может запускаться на компьютере или внутри не то, что обещает имя |
| Ф2 | `POST /v1/files` | `POST /v1/deals/{id}/files?name=<имя>` | Тело запроса — сам файл, без `multipart/form-data`; имя — в адресе. До 25 МБ, больше — `413 FILE_TOO_LARGE`, пустой — `422 FILE_EMPTY`. Вид определяется по содержимому. Автор на экране — название ключа |
| Ф3 | `POST /v1/files/remoteLink` | `POST /v1/deals/{id}/files/link` | Название и адрес `https`. CRM хранит только ссылку: скачать её через CRM нельзя — `409 FILE_IS_LINK`, адрес — в `url` списка |
| Ф4 | `GET /v1/files/{id}/download` | `GET /v1/deals/{id}/files/{fileId}` | Содержимое вложением |
| Ф5 | `DELETE /v1/files/{id}` | `DELETE /v1/deals/{id}/files/{fileId}` | В корзину на 30 дней. Свой файл — с правом изменять запись, чужой — с правом удалять |
| Ф6 | — | `POST /v1/deals/{id}/files/{fileId}/restore` | Вернуть из корзины; право «кошик: змінювати» |

```sh
# Ф1 → 200
curl -H "$AUTH" "$CRM/api/v1/deals/$DEAL/files?limit=50"

# Ф2 → 201
curl -X POST -H "$AUTH" -H 'Content-Type: application/octet-stream' -H 'Idempotency-Key: invoice-0001-file' \
  --data-binary @invoice.pdf "$CRM/api/v1/deals/$DEAL/files?name=invoice.pdf"

# Ф3 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: program-0001-link' "$CRM/api/v1/deals/$DEAL/files/link" \
  -d '{"name":"Програма","url":"https://files.example.com/program"}'

# Ф4 → 200
curl -H "$AUTH" -o invoice.pdf "$CRM/api/v1/deals/$DEAL/files/$FILE"

# Ф5 → 204
curl -X DELETE -H "$AUTH" "$CRM/api/v1/deals/$DEAL/files/$FILE"

# Ф6 → 200
curl -X POST -H "$AUTH" -H 'Idempotency-Key: undo-0001-file' "$CRM/api/v1/deals/$DEAL/files/$FILE/restore"
```

Повтор загрузки с тем же `Idempotency-Key` и тем же файлом второй файл не создаёт; с другим файлом —
`422 IDEMPOTENCY_KEY_REUSED`. Отказы `4xx` у загрузки не сохраняются: исправленный файл отправляйте с
прежним значением.

### Задачи

| № | Pipedrive | CRM | Что иначе |
|---|---|---|---|
| З1 | `POST /v1/activities`, `POST /api/v2/activities` | `POST /v1/tasks` | Тип — `typeId` из `GET /v1/task-types`, а не слово. `ownerId` ключу обязателен. Дата и время — раздельно, в поясе проекта. Даты может не быть, см. «Задача без даты» ниже. `location` — место: текст или адрес встречи до 1 000 символов, `null` — нет |
| З2 | то же, закрытая активность «звонок» | `POST /v1/tasks`, затем `POST /v1/tasks/{id}/complete` | Два запроса; итог — в `result`: `connected`, `no_answer`, `voicemail`… |
| З3 | `GET /v1/deals/{id}/activities?done=0` | `GET /v1/tasks?deal=<id>&done=false` | — |
| З4 | `GET /v1/activities/collection` | `GET /v1/tasks?done=false` | Курсор есть. Отбор: `owner`, `type`, `from`, `to`, `overdue`; `period=undated` — только без даты. Заметка задачи (`note`, простой текст до 100 000 символов) длиннее 4 000 приходит началом, с `noteTruncated: true`; вся — в `GET /v1/tasks/{id}` |
| З5 | `PUT /v1/activities/{id}` (сменить исполнителя) | `PATCH /v1/tasks/{id}` `{ownerId}` | Ответственный — действующий участник проекта |
| З6 | `GET /v1/activities/{id}` | `GET /v1/tasks/{id}` | Только задачи. Звонков телефонии в CRM нет |
| З7 | `GET /v1/recents?items=activity&since_timestamp=` | нет в CRM: списка изменений нет | Для задач — события `task.created`, `task.updated`, `task.completed`, `task.deleted`. Звонки сервис берёт из телефонии |
| З8 | `GET /api/v2/activities?person_id=&updated_since=` | `GET /v1/tasks?contact=<id>` | Отбора по времени изменения у задач нет: сверяйте `updatedAt` у себя или слушайте события. Звонков нет, как в З6 |
| З9 | `GET /v1/activities?type=call` | `GET /v1/tasks?type=<id типа>` | Задачи с типом «звонок», а не сами звонки |

**Задача без даты.** `startDate`, `startTime`, `endDate` и `endTime` в ответах бывают `null`: у задачи
без даты пустые все четыре поля. Проверьте это в коде, который читает даты.

- Создать без даты — не передавать `startDate` или передать `null`.
- Поставить дату — `PATCH /v1/tasks/{id}` с `startDate`; без `endDate` задача кончается в тот же день.
- Снять дату — `PATCH` с `"startDate": null`: вместе с ней снимаются дата конца и время.
- Одна дата из двух — `400 INVALID_TASK`, `details.path` называет пустую: `endDate` без `startDate` —
  `startDate`, `"endDate": null` у задачи с датой — `endDate`. Время без даты — `startTime` или
  `endTime`, то есть само лишнее время.
- Задачи без даты идут в списке после всех задач с датой. С `from`, `to` или `overdue=true` их нет в
  ответе.
- Сделка, у которой открыты только задачи без даты, отдаёт `nextTask` с `state: "undated"` и
  `startDate: null`; `state: "none"` — открытых задач нет совсем.
- Событие `task.*` дат не несёт: в нём id задачи. Даты читайте запросом З6 — там они могут быть
  `null`.

```sh
# З1 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0001-task' "$CRM/api/v1/tasks" \
  -d '{"typeId":"'$TASK_TYPE'","subject":"Передзвонити","startDate":"2026-12-28","startTime":"10:00","ownerId":"'$OWNER'","dealId":"'$DEAL'"}'

# З2 → 200
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: call-0001-done' "$CRM/api/v1/tasks/$TASK/complete" \
  -d '{"result":"connected"}'

# З3 → 200
curl -H "$AUTH" "$CRM/api/v1/tasks?deal=$DEAL&done=false"

# З4 → 200
curl -H "$AUTH" "$CRM/api/v1/tasks?done=false&owner=$OWNER&limit=200"

# Без даты: создать → 201, поставить дату → 200, снять → 200, список без даты → 200
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0002-task' "$CRM/api/v1/tasks" \
  -d '{"typeId":"'$TASK_TYPE'","subject":"Надіслати програму","ownerId":"'$OWNER'"}'
curl -X PATCH -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: task-0002-date' "$CRM/api/v1/tasks/$TASK" \
  -d '{"startDate":"2026-12-28","startTime":"10:00"}'
curl -X PATCH -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: task-0002-no-date' "$CRM/api/v1/tasks/$TASK" \
  -d '{"startDate":null}'
curl -H "$AUTH" "$CRM/api/v1/tasks?period=undated&done=false"

# З5 → 200
curl -X PATCH -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: queue-0001-task-owner' "$CRM/api/v1/tasks/$TASK" \
  -d '{"ownerId":"'$OTHER_OWNER'"}'

# З6 → 200
curl -H "$AUTH" "$CRM/api/v1/tasks/$TASK"

# З8 → 200
curl -H "$AUTH" "$CRM/api/v1/tasks?contact=$CONTACT"

# З9 → 200
curl -H "$AUTH" "$CRM/api/v1/tasks?type=$TASK_TYPE&limit=200"
```

### Справочники

| № | Pipedrive | CRM | Что иначе |
|---|---|---|---|
| Д1 | `GET /v1/users` | `GET /v1/users` | `active: false` — участие отключено: назначить на него новое нельзя, но за ним могут оставаться прежние записи. `acceptsNewDeals` — галочка «Приймає нові угоди» в настройках: CRM по ней ничего не решает, её читает сервис, который распределяет сделки. Команд у человека может быть несколько: все — `teamIds`, `teamId` — первая из них, для прежних сервисов; порядок постоянный. Email — только у роли с правом «пользователи и роли: смотреть» |
| Д2 | `GET /v1/users/me` | нет в CRM: у ключа нет пользователя | Проверить ключ — любой запрос, например Д3; неверный ключ — `401` |
| Д3 | `GET /v1/pipelines` и v2 | `GET /v1/pipelines` | Сразу с этапами; архивные — с `archivedAt` |
| Д4 | `GET /v1/stages` и v2 | `GET /v1/pipelines/{id}/stages` | По одной воронке; все сразу — Д3 |
| Д5 | `GET /v1/filters?type=deals` | `GET /v1/filters?type=deals` | Ключ видит фильтры проекта и свои. Личные и командные фильтры людей — нет |
| Д6 | `GET /v1/dealFields` | `GET /v1/fields?entity=deal` | Только пользовательские поля, с вариантами. Контакты — `entity=contact`, организации — `entity=organization`. Системные поля описывает OpenAPI |
| Д7 | `GET /api/v2/dealFields/{code}` | `GET /v1/fields/{id}` | По UUID, не по коду; по коду — ищите в Д6. Нет поля или оно скрыто от роли — `404 NOT_FOUND` |
| Д8 | `POST /api/v2/dealFields/{code}/options` | `POST /v1/fields/{id}/options`; переименовать, в архив и обратно — `PUT /v1/fields/{id}/options/{optionId}` | По одному варианту, `nameUk` обязателен. Проверки «такой уже есть» нет: сначала ищите в `options` поля (Д6). Удаления нет, есть архив: `archived: true`; у записей значение остаётся. Список сотрудников ведите полем типа «пользователь»: вариантов у него нет |
| Д9 | `GET /v1/organizations/search?exact_match` | `GET /v1/organizations?name=` | Ищет по вхождению без учёта регистра; точное совпадение проверяйте у себя |
| Д10 | `POST /v1/organizations` | `POST /v1/organizations` | Дубль по названию CRM не ловит: сначала Д9. `ownerId` отключённого — как в С1 |
| Д11 | `GET /v1/itemSearch` | `GET /v1/search?q=` | Тот же поиск, что в шапке CRM: сделки, контакты и организации, до 10 каждого вида, и с опечаткой; `hasMore` — есть ещё. Видно то, что видит роль ключа: нет права «смотреть» — раздел пустой. Клиента по точному номеру или email ищите через К1 |
| Д12 | `POST`, `PUT /v1/products` | `POST /v1/products`, `PUT /v1/products/{id}` | Цены — `prices` по валютам проекта (Д15), меняются только названные. В ответе `EUR`, `UAH` и `USD` есть всегда (`null` — цены нет), другая валюта — ещё один ключ, если цена в ней есть. Новая цена в архивной валюте — `422 CURRENCY_ARCHIVED`, валюты нет в списке — `400 INVALID_PRODUCT`. Удаления нет, есть архив: `archived: true` |
| Д13 | `POST`, `PATCH /v1/dealLabels` | `POST /v1/deal-labels`, `PATCH /v1/deal-labels/{id}` | Название уникально без учёта регистра: занято — `409 LABEL_NAME_TAKEN`. Удалить метку ключ не может: это снимает её со всех сделок без возврата |
| Д14 | Списки «результат задачи» и «язык» | `GET`, `POST /v1/task-results` и `/v1/contact-languages`; переименовать, в архив и обратно — `PUT …/{id}` | Задачи и контакты хранят `code` (`result`, `language`): он не меняется при переименовании, а список может пополняться — незнакомый код не ошибка. Архивные — с `?archived=true`. Менять — право «доступ к настройкам проекта»; порядок и удаление ключу закрыты. Проверки «такое уже есть» нет |
| Д15 | Валюты | `GET /v1/currencies` | Валюты проекта по порядку: `code` (ISO 4217), `isDefault`, `archivedAt`; архивные — с `?archived=true`. Читает любой ключ, менять список ключу нельзя: `403 API_KEY_NOT_ALLOWED`. Список может пополняться — незнакомый код не ошибка |

```sh
# Д1 → 200
curl -H "$AUTH" "$CRM/api/v1/users"

# Д3 → 200
curl -H "$AUTH" "$CRM/api/v1/pipelines"

# Д4 → 200
curl -H "$AUTH" "$CRM/api/v1/pipelines/$PIPELINE/stages"

# Д5 → 200
curl -H "$AUTH" "$CRM/api/v1/filters?type=deals"

# Д6 → 200
curl -H "$AUTH" "$CRM/api/v1/fields?entity=deal"

# Д7 → 200
curl -H "$AUTH" "$CRM/api/v1/fields/$FIELD"

# Д9 → 200
curl -G -H "$AUTH" "$CRM/api/v1/organizations" --data-urlencode 'name=Тестова школа'

# Д10 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0001-org' "$CRM/api/v1/organizations" \
  -d '{"name":"Тестова школа","website":"https://school.example.com"}'

# Д8 → 201, затем 200
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: camp-0001-option' \
  "$CRM/api/v1/fields/$FIELD/options" -d '{"nameUk":"Літній табір"}'
curl -X PUT -H "$AUTH" -H "$JSON" "$CRM/api/v1/fields/$FIELD/options/$OPTION" -d '{"archived":true}'

# Д11 → 200
curl -G -H "$AUTH" "$CRM/api/v1/search" --data-urlencode 'q=Тестова'

# Д12 → 201, затем 200
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: camp-0001-product' "$CRM/api/v1/products" \
  -d '{"name":"Літній табір","prices":{"EUR":350}}'
curl -X PUT -H "$AUTH" -H "$JSON" "$CRM/api/v1/products/$PRODUCT" -d '{"prices":{"EUR":370}}'

# Д13 → 201, затем 200
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: camp-0001-label' "$CRM/api/v1/deal-labels" \
  -d '{"name":"Літній табір","color":"green"}'
curl -X PATCH -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: camp-0002-label' \
  "$CRM/api/v1/deal-labels/$LABEL" -d '{"color":"blue"}'
```

Нужные права роли — в разделе «Ключ и роль». Каждая правка — в истории с автором-ключом, и «отмена
изменений ключа» её возвращает.

### Команды сотрудников

Ключ команды читает (Д1), но не меняет: состав команд правит администратор на экранах «Користувачі» и
«Команди». Запросы этих экранов — для тех, кто вызывает их от имени вошедшего администратора:

| Запрос | Что делает |
|---|---|
| `POST /api/members/{id}/teams` `{add: [...], remove: [...]}` | Добавляет в команды и выводит из них; о неназванных командах ничего не меняет. Чужая или неизвестная команда — `404 TEAM_NOT_FOUND`, вывести тимлида из его команды — `409 MEMBER_IS_TEAM_LEAD`; при отказе не меняется ничего |
| `PUT /api/members/{id}/team` `{teamId}` — прежний | Работает как раньше, пока у человека не больше одной команды: `teamId` заменяет её, `null` — выводит. Команд несколько — `409 MEMBER_IN_SEVERAL_TEAMS` с их списком в `details.teamIds`, и состав не меняется: запрос с одной командой не говорит, что делать с остальными. Исключение — `teamId` уже первой команды: `200`, менять нечего |

### Вход, имя и email сотрудника

Ключом API этого не сделать (`403`): только от имени вошедшего. Сбросить вход и сменить email может
только администратор, причём во всех проектах этого человека: иначе `403 SIGN_IN_ADMIN_ONLY` или
`403 MEMBER_IN_OTHER_PROJECTS`. Так же — временный пароль уже существующему участнику
(`POST /api/members/{id}/temporary-password`). Имя меняет и тот, у кого есть право «користувачі та ролі:
змінювати», но не тому, у кого прав больше. Этими запросами нельзя изменить себя (`403 OWN_ACCOUNT`) и
владельца системы (`403 SYSTEM_OWNER`). Своё имя — отдельный запрос. `code` — шесть цифр из приложения
для кодов того, кто меняет; один код подтверждает одно действие.

| Запрос | Что делает |
|---|---|
| `POST /api/members/{id}/reset-sign-in` `{code}` | Прежние пароль, второй фактор и сессии перестают действовать. В ответе — `temporaryPassword`, один раз; повтор запроса с новым кодом — новый сброс и новый пароль. Отключённому — `409 MEMBER_DISABLED` |
| `PATCH /api/members/{id}` `{name?, email?, code?}` | Имя — без кода. Новый email — это новый логин: нужен `code`, все сессии человека завершаются. Email занят, в любом регистре — `409 EMAIL_TAKEN` |
| `PATCH /api/members/me` `{name}` | Своё имя: администратор во всех своих проектах или владелец системы, остальным — `403`. С полем `email` запрос отклоняется целиком: `403 OWN_ACCOUNT` |

Неверный код — `403 SECOND_FACTOR_INVALID`, уже принятый, в том числе при входе, —
`403 SECOND_FACTOR_USED`: дождитесь следующего. Слишком много неверных — `429 TOO_MANY_ATTEMPTS` с `Retry-After`.

### Вебхуки

Адрес для событий заводит администратор: «Налаштування → Вебхуки». Ключом этого не сделать. Адрес —
только `https://` и не во внутренней сети. Как принимать — рецепт 9.

Адрес принадлежит проекту, а не роли: на него приходят события о сделках всех воронок, даже закрытых
роли ключа. Имён, сумм и значений полей в событии нет. Дочитать сделку закрытой воронки ключом нельзя,
ответ — `404`: откройте воронку роли ключа или считайте такое событие обработанным.

| № | Pipedrive | CRM | Что иначе |
|---|---|---|---|
| В1 | изменение сделки (`updated.deal`, `change.deal`) с прошлым этапом | событие `deal.stage_changed` с `from` и `to` | Приходит только смена этапа. Значений полей в событии нет: дочитайте С3 |
| В4 | `updated.deal`, `updated.person`, `updated.organization` — любые поля | `deal.updated`, `contact.updated`, `organization.updated` | Одна правка — одно событие. `changed_fields` — какие поля изменились, без значений: прежних и новых в событии нет, дочитайте запись. Воронка, этап, итог, ответственный и архив сделки — свои события, в `deal.updated` их нет |
| В5 | `added.organization`, `added.note` | `organization.created`, `note.created`, `note.updated`, `file.created` | У заметки и файла — id записи, к которой они прикреплены |
| В6 | `deleted.deal`, `deleted.person` и другие удаления | `deal.trashed`, `contact.trashed`, `organization.trashed`, `note.trashed`, `file.trashed`; возврат — `deal.restored`, `contact.restored`, `organization.restored`, `note.restored`, `file.restored` | «Удалить» в CRM — убрать в корзину. Файл сделки, контакта или организации, удалённый человеком, стирается сразу и не возвращается; файл задачи уходит в корзину. О стирании из корзины через 30 дней события нет |
| В2 | `updated.activity` | `task.updated`, `task.completed` | Только задачи. Сигнала о звонках нет: открытый вопрос, решается до дня перехода |
| В3 | `POST {pipeline, stage}` от автоматизации | `deal.stage_changed` | Счётчики — по `to.pipeline_id` и `to.stage_id` |

Новые виды событий у адреса, заведённого раньше, выключены: отметьте их в настройках адреса.

**Изменились поля.** Поля в `changed_fields` называются как в ответе API; пользовательское — своим `id` из
`GET /v1/fields`, и когда его группа скрыта от роли ключа: прочитать значение такой ключ не сможет.

```json
{
  "type": "deal.updated",
  "timestamp": "2026-12-24T09:30:00.000Z",
  "data": {
    "event_id": "evt_00000000-0000-4000-8000-000000000011",
    "project_id": "00000000-0000-4000-8000-000000000002",
    "deal_id": "00000000-0000-4000-8000-000000000003",
    "changed_fields": ["amount", "labelIds", "00000000-0000-4000-8000-000000000090"],
    "actor": { "type": "user", "id": "TestUser0001" }
  }
}
```

- Полей бывает очень много (больше 400) — `changed_fields: null`: прочитайте запись целиком.
- Массовое действие, передача записей и отмена шлют по событию на каждую запись: принимайте их очередью.
- Объединение контактов — `contact.merged`; сделки, которые перешли к другому контакту, дают свои
  `deal.updated`. Объединение сделок — только `deal.merged`.
- Удалили контакт, а сделки оставили — `contact.trashed` и `deal.updated` с `primaryContactId` у каждой сделки.
- Стёрли из корзины организацию или контакт — `contact.updated` и `deal.updated` у записей, которые были
  с ними связаны. Очистка корзины через 30 дней этого не шлёт.
- **Правка справочника о каждой записи не сообщает.** Удалили метку — она снята со всех сделок без
  `deal.updated`: время от времени перечитывайте `GET /v1/deal-labels` и забывайте метки, которых там
  больше нет. Так же молчат смена типа и окончательное удаление пользовательского поля:
  перечитывайте `GET /v1/fields`.
- Перенос и сверка с Pipedrive событий не дают.

**Осторожно, петля.** Сервис, который по `deal.updated` сам правит эту сделку, получит событие о своей
правке и поправит её снова. Свои правки узнавайте по `actor`:
`{"type": "api_key", "id": "<id ключа>"}` — и пропускайте. Два сервиса, которые правят одну сделку в ответ
друг другу, `actor` не спасёт: меняйте запись, только когда значение действительно другое. Правка без
изменений события не даёт.

### Лиды

Вызовы лидов (`/v1/leads` и соседние) — нет в CRM, лидами не пользуются. В разделе 2.1 каталога
таких вызовов нет.

### Приём заявки одним запросом

Связку «найти персону → найти сделку → создать или обновить → записать метки» заменяет
`POST /api/intake/registrations`. Ключ здесь другой — ключ **источника** регистраций: его, воронку и
этап источника, поля сделки и то, куда идёт заявка, задаёт администратор: «Налаштування → Джерела».

```sh
# П1 → 201
curl -X POST -H "Authorization: Bearer $SOURCE_KEY" -H "$JSON" "$CRM/api/intake/registrations" \
  -d '{"event_id":"form-0010","name":"Олена Тестова","phone":"'"$PHONE"'","form":"Тестова форма","utm_source":"test","registered_at":"2026-12-01T09:15:00Z","ga_client_id":"000.000"}'
```

- **Заявка принимается всегда**, обязателен только `event_id`. Неполный и иностранный номер
  записывается контакту так, как прислан, страна не угадывается. Знаете код страны — пришлите его в
  `dial_code`: номер без «+» станет международным. Украинский код можно прислать и как `+38`. Номер без
  цифр или длиннее 100 знаков остаётся только в заявке (`phoneRaw`).
- **Что проверить менеджеру** — в `warnings` ответа, в журнале входящих и в карточке заявки:
  `PHONE_INVALID` — номер неполный, без кода страны или с добавочным; `PHONE_SHARED` — номер есть у
  нескольких клиентов; `CONTACT_KEYS_MISSING` — ни номера, ни верного email; `EMAIL_INVALID` — email не
  разобран. У самой заявки (`GET /v1/registrations/{id}`) — первые три; `PHONE_SHARED` там говорит, как
  сейчас: клиентов объединили — пометка ушла. Контакт не виден роли — у заявки этот список пустой. В
  журнале входящих предупреждения видны всем, у кого есть право «інтеграції: дивитися».
- **Без телефона и email** — каждый раз новый контакт (без имени — «Без імені») и новая сделка: по имени
  CRM никого не ищет. **Пустые заявки ботов отсеивайте до отправки**: CRM ограничивает их только ключом
  источника, пределом 600 запросов в минуту и `event_id`.
- **Контакт ищется по телефону. По email — только если телефона нет или в нём меньше 9 цифр.** Номер
  есть у нескольких клиентов — берётся тот, у кого совпал и email, иначе изменённый последним. Клиентов
  с одним email несколько — берётся созданный раньше всех. Не нашёлся — создаётся новый.
- **Новый телефон и знакомый email — это второй контакт**, а не прежний: CRM создаёт его с отметкой
  «возможный дубль» (`possibleDuplicate: true`, прежний контакт — в `possibleDuplicateOf`) и заводит
  ему новую сделку. Открытая сделка прежнего контакта остаётся как была. Объединяет контакты человек в
  CRM: ключу слияние закрыто.
- **Куда идёт заявка — выбор источника**, поле «Угода для реєстрації»:
  - «У відкриту угоду клієнта» (по умолчанию) — в открытую сделку контакта в воронке источника;
    открытых несколько — в последнюю изменённую, нет ни одной — в новую;
  - «Завжди нова угода» — каждая заявка создаёт новую сделку, даже если у контакта есть открытая.

  Продукт, форму и название CRM не сравнивает. Одному сервису нужно и то и другое — заведите два
  источника, у каждого свой ключ. Решать по каждой заявке — создавайте сделку через API (рецепт 1).
- **Воронка и этап новой сделки — тоже настройка источника** («Налаштувати»). Этап не выбран — первый
  этап воронки. Этап удалили — тоже первый, в `warnings` — `STAGE_DELETED`. Меняются в любой момент,
  ключ источника остаётся прежним, а уже созданные сделки — где были. Воронка в архиве или без
  этапов — `422`, как и раньше.
- **Значения заявки в поля сделки** — окно «Поля угоди» источника: «ключ заявки → поле сделки». Правила:
  - ключ — любое поле заявки (`form`, `utm_source`, `phone`…) или свой ключ тела, как он лежит в `extra`;
    регистр букв важен. Окно подсказывает ключи из последних 50 заявок источника;
  - у новой сделки значение записывается сразу. У открытой заполняются только пустые поля; этап не
    двигается;
  - значение приводится к типу поля. Число — `1500` или `1 500,50`; точка в числе — всегда
    дробная часть, а `1,500` не записывается. Деньги — с валютой: `1500 UAH`, `1500.50 EUR`,
    `1 500,00 EUR`. Число без валюты записывается, только если администратор выбрал у этого поля валюту
    для такого случая; валюта в самом значении всегда важнее. Выбранную валюту убрали в архив — число
    без валюты в своё поле не записывается, причина видна в журнале источника. Вместо кода годится знак
    валюты из списка проекта: `€ 20`, `300 грн`, `100 zł`, `100 руб.`. Знак подходит двум
    валютам списка (`$` рядом с CAD) или в обиходе принадлежит нескольким (`kr`, `lei`, `Rs`, `FCFA`,
    любая одна буква, кроме `р`) — сумма не записывается, шлите код.
    Сумма из одной–трёх цифр, разделителя и ещё трёх цифр — и `1.500 EUR`, и
    `1,500 EUR` — не записывается: непонятно, полторы тысячи это или полтора. Не записываются и `.50`, `$.50`, `50,-`:
    шлите `0.50` или `50`. Дата — `2026-12-24` или `24.12.2026`; да/нет — `так`, `ні`, `true`, `1`…; пользователь — email
    участника проекта; список — название варианта на украинском или русском, регистр букв не важен;
    несколько вариантов — списком или через запятую;
  - новых вариантов списка CRM не создаёт. Не подошёл один из нескольких вариантов — не
    записывается ни один;
  - значение можно направить и в поля самой сделки:
    - **сумма** — как деньги выше. Валюта в значении не названа — берётся выбранная у источника.
      Валюта в архиве или не из списка проекта — сумма не записывается, причина — в журнале источника. В
      открытой сделке, где сумма уже есть или есть товары, сумма не меняется;
    - **дата закрытия** — как дата выше;
    - **метки** — по названию, регистр букв не важен, несколько — списком или через запятую. Добавляются
      к меткам открытой сделки. Новых меток CRM не создаёт; из нескольких ставятся те, что нашлись;
    - **организация** — по точному названию, с учётом регистра букв; пробелы по краям не важны. Такой нет —
      CRM её создаёт. С этим названием их несколько — не выбирается ни одна;
  - не подошло — поле пустое, заявка принята, в `warnings` — `DEAL_FIELDS_SKIPPED`. Какое поле и почему,
    в ответе не сказано: это видно администратору в журнале входящих источника;
  - ключа в заявке нет, он пуст или поле открытой сделки уже заполнено — предупреждения нет;
  - два ключа на одно поле — берётся первый по порядку, чьё значение подошло;
  - поле в архиве, удалено или сменило тип — соответствие не работает. Поле вернули из архива — работает
    снова, после смены типа его выбирают заново;
  - прежние заявки по новой настройке не разносятся, повтор `event_id` ничего не дописывает.
- В ответе — id контакта, сделки и регистрации. `deal_created: true` — сделка новая, `false` —
  дополнена открытая или пришёл повтор; `contact_created` — создан ли контакт.
- У клиента совпали только последние 9 цифр номера — это тоже новый контакт с отметкой «возможный дубль».
- `400` — только тело не JSON (`INVALID_REGISTRATION`) и нет `event_id` (`INVALID_EVENT_ID`). Заявки,
  отклонённые раньше с `CONTACT_KEYS_REQUIRED`, сами не принимаются. Администратор проводит их заново на
  экране «Налаштування → Джерела», если им не больше 30 дней.
- Повтор того же `event_id`, в том числе одновременный, — `200` с теми же id, ничего не создаётся при
  любом выборе источника. `Idempotency-Key` не нужен, срока в 24 часа здесь нет.
- Незнакомые ключи тела (здесь `ga_client_id`) сохраняются в `extra`.
- Задач приём не ставит, сделки по этапам не двигает и полей, не названных в настройке источника, не
  трогает: это делает сервис по событию `registration.created`.
- Просмотр вебинара — `POST /api/intake/webinar-views` с тем же ключом источника. Ему телефон (от
  9 цифр) или верный email нужен по-прежнему: без них — `400 CONTACT_KEYS_REQUIRED`, привязать не к кому.
  Шлёте с заявкой `dial_code` — присылайте его и с просмотром, правила те же.
- **Чей просмотр, решает номер, а email — только между теми, у кого этот номер есть.** CRM берёт клиента
  с таким же номером, а если таких нет — с таким же email. Никого нет или у него нет заявки на этот
  вебинар — единственного с такой заявкой, у кого совпали последние 9 цифр номера. Двое таких или в
  обоих номерах названы разные страны — `matched: false`. Телефон один на двоих, а
  email просмотра у жены — в заявку мужа просмотр не попадёт, как бы ни был записан номер.
- Название вебинара сравнивается без учёта регистра букв и лишних пробелов.
- **Просмотр хранится всегда**, и при `matched: false` тоже. Заявки нет — он у единственного клиента с
  этим номером, а если номер ни у кого — с этим email. Клиента нет или их несколько — просмотр ждёт и
  привязывается сам, когда клиент появится: из заявки, вручную, по API, из Pipedrive. Номер похож на
  чей-то последними 9 цифрами, а email — у другого клиента: тоже ждёт. Через год без клиента он
  удаляется. Телефон или email просмотра, которых у клиента нет, видны в ленте клиента под «Усі дані». Контакт из просмотра не создаётся. Повторно слать просмотр не нужно.
- О каждом просмотре — одно событие `webinar.viewed`, сразу при приёме: `webinar_view_id`, `webinar`,
  `started_at`, `finished_at`, `minutes`, `source_id`, а также `contact_id`, `registration_id` и `deal_id`.
  Последние три равны `null`, если клиента или заявки в этот момент не нашлось; когда просмотр
  привяжется позже, второго события не будет. Телефона, email и своих полей просмотра в событии нет.
- У клиента есть открытые сделки, в любых воронках, — их ответственные видят уведомление «Повторна
  реєстрація клієнта», каждый одно на заявку, легла она в открытую сделку или создала новую. Ссылка в нём —
  на сделку, куда легла заявка, если отвечает за неё он сам, иначе на его собственную; о новой сделке — на
  новую, если он может её видеть. Ответ сервису от этого не меняется.

### Если сервис записал лишнее: отмена изменений ключа

Администратор на экране «Налаштування → Ключі API» отменяет всё, что ключ изменил за период (начало —
не раньше 30 дней назад). Самому ключу этот запрос закрыт. Перед запуском экран показывает, какие поля
вернутся («було — стане») и какие останутся как есть.

- **Возвращаются**:
  - у сделки — этап, ответственный, архив, название, сумма и валюта, дата закрытия, организация, основной
    контакт, участники, свои поля;
  - у контакта — имя и фамилия, телефоны, email, язык, свои поля;
  - у организации — название, адрес, сайт, владелец, свои поля;
  - текст заметок и удалённые ключом заметки;
  - у товара каталога — название, цены, архив; у варианта списка — названия и архив; у метки — название
    и цвет; у результата задачи и у языка контакта в справочнике — названия и архив;
  - сделки, контакты, организации и файлы, которые ключ убрал в корзину. Те, что он вернул из корзины,
    уходят обратно, с прежними полями. Контакт возвращается вместе со своими сделками.

  Созданное ключом — и допродажа, и копия сделки, и приложенный файл — уходит в корзину. Контакт, который создал ключ, уходит туда один: сделки, где он
  основной, остаются без контакта, и восстановление контакта возвращает его им. Ключ менял поле несколько раз — вернётся значение до первого
  изменения из периода.

  Созданные ключом товар, вариант списка, результат задачи и язык контакта уходят в архив: в записях, где
  их уже поставили, они остаются. Созданная ключом метка удаляется, если её нет ни у одной сделки; стоит хотя бы у одной —
  остаётся, и отчёт говорит об этом. Прежнее название метки уже заняла другая — название не вернётся.
- **Не возвращаются** («Не скасовується»):
  - у сделки — итог (выиграна, проиграна), дата выигрыша или проигрыша и причина, воронка,
    метки, изменённые и удалённые строки товаров;
  - у контакта — организация, владелец, отметка «возможный дубль»;
  - любое поле, у которого в истории нет прежнего значения.
- **Не трогается то, что после ключа менял кто-то ещё**: человек, другой ключ, источник регистраций
  или этот же ключ вне периода. Правка между двумя изменениями ключа мешает, только если она поставила
  другое значение. Человек вернул то, что было до ключа (этап, название, заметку из корзины), а ключ
  снова изменил, — отмена вернёт это значение.
- **Запись осталась в корзине** (её удалили после ключа) — отчёт говорит об этом и у заметки называет её
  сделку, контакт или организацию, если они вам видны. Восстановить такую запись можно вручную.
- **Телефоны — одно поле, email — другое**: список возвращается целиком, с прежним главным номером.
  Человек после ключа добавил номер — останется весь список вместе с этим номером. Прежний телефон
  теперь есть и у другого контакта — номер всё равно вернётся и будет у обоих. Ключ поменял телефоны двух
  контактов местами — вернутся обоим. Номер возвращается как был введён, вместе с подписью.
- **Ключ перенёс телефон или email с одного контакта на другой** — номер вернётся прежнему контакту. Если
  прежнему его не вернуть (контакт правил человек, он в корзине), номер останется у нового,
  причина — в предпросмотре и отчёте у обоих. Такой же номер у третьего контакта (муж и жена) этого не
  меняет: телефон убирают у нового, только если он снова у прежнего. Email у нового убирают и тогда, когда
  он теперь у третьего контакта. Из CRM исчезают только номера, которые добавил сам ключ.
  Контакт, который создал или вернул из корзины ключ, с таким номером в корзину не уходит. Нового хозяина
  ключ потом сам убрал в корзину — он вернётся, и номер — вместе с ним.
- **Своё поле не вернётся**, если его удалили, убрали в архив или скрыли, оно меняет тип, прежний
  вариант списка в архиве или поле стало обязательным, а раньше было пустым. **Организация сделки** — если
  прежняя удалена или в корзине. **Основной контакт** — если прежний удалён, в корзине, слит с другим,
  недоступен тому, кто отменяет, или уже участник этой сделки. **Участники** — по тем же причинам, и
  список возвращается целиком. Остальные поля той же записи возвращаются.
- **Сумма и валюта — пара**: возвращаются вместе или не возвращаются. Одну из них после ключа менял
  кто-то ещё — обе останутся как есть.
- **У сделки есть строки товаров — сумма и валюта не возвращаются**, причина — в отчёте. Строки,
  которые добавил сам ключ и никто потом не менял, отмена убирает и тогда сумму возвращает — в том числе у
  сделки, которую ключ потом сам убрал в корзину. Убрал её кто-то другой — остаётся всё как есть.
- **Второй раз тот же период не отменяется**: поля, которые остались в отчёте с отказом, правят вручную.

## Рецепты

### 1. Найти или создать контакт и его открытые сделки

```sh
# Р1.1 → 200
curl -G -H "$AUTH" "$CRM/api/v1/contacts" --data-urlencode "phone=$PHONE"

# Р1.2 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0020-contact' "$CRM/api/v1/contacts" \
  -d '{"firstName":"Марко","phones":["'"$PHONE"'"]}'

# Р1.3 → 200
curl -H "$AUTH" "$CRM/api/v1/deals?primary_contact=$CONTACT&pipeline=$PIPELINE&status=open&sort=updatedAt:desc"

# Р1.4 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0020-deal' "$CRM/api/v1/deals" \
  -d '{"title":"Марко · тестова форма","pipelineId":"'$PIPELINE'","contactId":"'$CONTACT'"}'

# Р1.5 → 201, вторая открытая сделка
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0021-deal' "$CRM/api/v1/deals" \
  -d '{"title":"Друга угода","pipelineId":"'$PIPELINE'","contactId":"'$CONTACT'"}'

# Р1.6 → 200
curl -H "$AUTH" "$CRM/api/v1/deals?primary_contact=$CONTACT&pipeline=$PIPELINE&status=any&sort=updatedAt:desc&limit=1"

# Р1.7 → 422 INVALID_PHONE
curl -G -H "$AUTH" "$CRM/api/v1/contacts" --data-urlencode "phone=$BAD_PHONE"

# Р1.8 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0022-contact' "$CRM/api/v1/contacts" \
  -d '{"firstName":"Ірина"}'

# Р1.9 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0022-note' "$CRM/api/v1/contacts/$CONTACT/notes" \
  -d '{"text":"Телефон із форми: '"$BAD_PHONE"'"}'
```

1. Ищите контакт по телефону, при пустом `data` — вторым запросом по email. **По телефону в `data`
   бывает несколько клиентов** (муж и жена, общий телефон офиса): взяв первого, сервис может записать
   заявку не тому. Сначала сверьте email, затем имя. Различить нечем — берите изменённый последним
   (`updatedAt`): так же выбирает приём заявок. По email нашлось несколько — первый, он создан раньше
   остальных.
   Есть только `possibleMatches` — совпали последние 9 цифр без кода страны: берите такой контакт,
   только если совпал ещё email или имя.
   Новый телефон допишите ему через `PATCH /v1/contacts/{id}`: `phones` заменяется целиком, поэтому
   шлите и прежние номера. Приём заявок поступает иначе: при новом телефоне контакт с тем же email он
   не берёт, а создаёт второй, с отметкой «возможный дубль».
2. Не нашли — создайте. Отказа из-за занятого телефона нет: если между поиском и созданием контакт с
   этим номером завёл кто-то другой, появится второй. Это видно в ответе: `phoneMatches` называет
   клиентов с тем же номером, а о клиенте вне охвата роли — только имя менеджера (`outOfScope`).
   Повтор того же запроса второго контакта не создаёт, если у него прежний `Idempotency-Key`.
3. Ищите открытые сделки (Р1.3). В `data` — все открытые неархивные сделки контакта в воронке,
   видимые ключу, последняя изменённая первой; их может быть несколько, дальше — `next_cursor`. Какую
   обновить, решает сервис:
   - он уже знает свою сделку (сохранил её id) — её, а не первую в списке;
   - событие о конкретном продукте — ту, где он есть: `GET /v1/deals/{id}`, строки товаров, название
     или своё поле;
   - различать нечем — первую: так же поступает приём заявок, когда источник дополняет открытую
     сделку.
4. Пусто или событие о новой продаже — создавайте (Р1.4). Прежние открытые сделки не мешают (Р1.5) и
   остаются как были. **От второй сделки по одному событию база не защищает:** отказа `409` на неё больше
   нет. Вторая появится, если повторить создание без `Idempotency-Key`, с новым значением или позже
   24 часов. Как избежать:
   - стройте значение из id события и повторяйте с ним же: придёт уже созданная сделка;
   - храните id события и id созданной сделки и сверяйтесь до запроса — на повтор позже 24 часов;
   - одно событие обрабатывает один процесс: два разных запроса, между которыми поиск ещё ничего не
     нашёл, создадут две сделки.
5. **`422 INVALID_PHONE` — не повод терять заявку.** Короткий, иностранный и неполный номер CRM
   сохраняет; отказ — только на текст без единой цифры или длиннее 100 знаков. Он приходит и на поиск
   (Р1.7), и на создание контакта, в том числе вместе со сделкой (С2). Ищите по email; не нашли — создайте контакт без
   телефона (Р1.8). Номер, как его прислали, запишите в заметку контакта (Р1.9), экранировав для HTML
   и JSON. `Idempotency-Key` у исправленного создания — новый. С `422 INVALID_EMAIL` — так же: без email,
   а присланное — в заметку.

**Какие записи — один номер.** «+» или «00» в начале — номер с кодом страны. 380 и ещё 9 цифр — украинский.
11–15 цифр без «+», которые с «+» дают верный номер, — тоже с кодом страны, кроме 8 и ещё 10 цифр: так пишут
номер с междугородней восьмёркой (`8 495 123 45 67`), и страну CRM не угадывает. 0, код украинского мобильного
оператора и ещё 7 цифр (`0671234567`) — украинский. Остальное CRM сравнивает как есть, по цифрам: страна не
угадывается. Известное исключение: французский мобильный тоже пишут как 06 или 07 и ещё 8 цифр
(`06 71 23 45 67`). Без «+33» он совпадёт с украинским, поэтому передавайте код страны. Номер короче 9 цифр
хранится и ищется, но в подсказках и среди дублей не участвует. Добавочный — часть номера: по
`067 123 45 67` контакт с номером «067 123 45 67 доб. 12» не найдётся.

**Пустая страница на шаге 3 у ключа с узким охватом не значит, что сделки нет**: сделку менеджера он
просто не видит и создаст рядом вторую — отказа, как раньше, не будет. Поэтому сервису нужен охват «усі в проєкті».

Последняя сделка контакта в воронке (Р1.6) нужна для правила «выиграна — создать новую, проиграна —
открыть заново».

### 2. Записать бронь, оплату, пакет

Это строки товаров. Полей «Бронь», «Дата брони», «Пакет» и флагов оплаты в CRM нет.

```sh
# Р2.1 → 200
curl -H "$AUTH" "$CRM/api/v1/products"

# Р2.2 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: payment-0002-line' "$CRM/api/v1/deals/$DEAL/products" \
  -d '{"productId":"'$BOOKING'","quantity":1,"unitPrice":50}'

# Р2.3 → 200
curl -X PUT -H "$AUTH" -H "$JSON" "$CRM/api/v1/deals/$DEAL/products/$LINE" -d '{"unitPrice":60}'

# Р2.4 → 200
curl -X PATCH -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: payment-0002-amount' "$CRM/api/v1/deals/$DEAL" \
  -d '{"amount":60}'

# Р2.5 → 204
curl -X DELETE -H "$AUTH" "$CRM/api/v1/deals/$DEAL/products/$LINE"

# Р2.6 → 200
curl -H "$AUTH" "$CRM/api/v1/products?includeArchived=true"

# Р2.7 → 200
curl -G -H "$AUTH" "$CRM/api/v1/deals" -d status=any \
  --data-urlencode 'filter={"and":[{"field":"product","op":"eq","value":"'$BOOKING'"}]}'
```

- **`Idempotency-Key` здесь обязателен.** Каждый `POST` добавляет новую строку, даже с тем же
  товаром: без заголовка повтор колбэка запишет оплату дважды.
- **Заголовок защищает 24 часа.** Платёжная система может повторить колбэк и позже — тогда оплата
  запишется второй раз. Храните у себя id оплаты вместе с id строки и проверяйте его до запроса. Нет
  своего хранилища — сначала прочитайте `products` сделки (С3) и сравните товар, цену и `createdAt`. Это
  слабее: номера оплаты в строке нет, и две одинаковые оплаты не различить.
- Ответ — вся сделка. Новая строка — в `products`, с `id` и `createdAt`; строки идут по `createdAt`.
- Добавление, изменение и удаление строки сдвигают `updatedAt` сделки: выгрузка по нему (рецепт 7)
  отдаст сделку с новой оплатой.
- **Дата брони — `createdAt` строки.** Правка строки её не сдвигает. У перенесённых сделок это дата
  брони из Pipedrive; даты нет или её год вне 1800–2999 — время изменения сделки.
- **Количество бывает дробным**: `2.5` — два с половиной часа. До шести знаков после запятой, в ответе —
  число.
- **Скидка, налог и примечание — необязательные поля** и у `POST`, и у `PUT`; без них строка остаётся
  простой, а правка их не трогает. `discount` — процент (`discountType: "percentage"`, так по умолчанию)
  или сумма в валюте сделки на всю строку (`"amount"`). `tax` — ставка в процентах; считается она только
  с `taxMethod`: `"exclusive"` — налог сверху, `"inclusive"` — уже в цене, `"none"` (по умолчанию) — без
  налога. `comment` — текст до 5 000 символов, `null` его убирает.
- **Сумма строки — `total`**: цена × количество, минус скидка, плюс налог сверху; округляется до копейки
  один раз, в конце. Например, 2.5 × 790 со скидкой 150 и налогом 20 % сверху — 2190.
- Строка не меняет сумму сделки. Сумма по товарам — в `productsTotal` (сложены `total` строк), саму
  сумму ставит сервис (Р2.4).
- `GET /v1/products` без параметра архивные товары **не отдаёт**. Чтобы расшифровать старые строки,
  берите `includeArchived=true`. В новую строку архивный товар не поставить —
  `422 PRODUCT_ARCHIVED`.
- **Откат ключа за период не возвращает изменение и удаление строк.** Строка, добавленная ключом, в
  откате учтена, а прежние количество, цену, скидку, налог, примечание и удалённую строку придётся
  восстановить вручную по
  истории сделки. Не удаляйте строки там, где хватает правки.

### 3. Записать страницу оплаты и «Сделку WFP»

Это обычные поля сделки: они перенесены из Pipedrive один к одному. Код поля найдите по названию
(`nameUk`) в ответе Р3.1; коды ниже — пример.

```sh
# Р3.1 → 200
curl -H "$AUTH" "$CRM/api/v1/fields?entity=deal"

# Р3.2 → 200
curl -X PATCH -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: payment-0003-page' "$CRM/api/v1/deals/$DEAL" \
  -d '{"custom":{"stranytsa_oplaty":"https://pay.example.com/order/0003","data_stranytsa_oplaty":"2026-12-01","sdelka_wfp":"order-0003"}}'
```

Значение — по типу поля:

| `type` | Значение |
|---|---|
| `text`, `long_text`, `address`, `phone`, `email`, `url` | строка; `url` — только `http://` или `https://` |
| `number` | число |
| `money` | `{"amount": 100.5, "currency": "UAH"}`; валюта — действующая из списка проекта (`GET /v1/currencies`) |
| `date`, `time` | `"2026-12-01"`, `"09:30"` |
| `date_range` | `{"from": "2026-12-01", "to": "2026-12-05"}` |
| `single_option` | UUID варианта |
| `multi_option` | массив UUID; заменяет весь набор |
| `boolean` | `true` или `false` |
| `user` | id участника из `GET /v1/users` |

### 4. Поставить и снять метку встречи

```sh
# Р4.1 → 200
curl -H "$AUTH" "$CRM/api/v1/deal-labels"

# Р4.2 → 200
curl -X PUT -H "$AUTH" "$CRM/api/v1/deals/$DEAL/labels/$LABEL"

# Р4.3 → 200
curl -X DELETE -H "$AUTH" "$CRM/api/v1/deals/$DEAL/labels/$LABEL"

# Р4.4 → 200
curl -G -H "$AUTH" "$CRM/api/v1/deals" -d "stage=$STAGE" -d status=open \
  --data-urlencode 'filter={"and":[{"field":"labels","op":"not_in","value":["'$LABEL'"]}]}'
```

- Метку находят по названию в справочнике. Нет такой — создаёт администратор или сервис (Д13), если у
  роли ключа есть право «воронки: создавать».
- У сделки до 100 меток; 101-я — `422 DEAL_LABEL_LIMIT_REACHED`, стоящие метки не меняются.
- Обе операции можно повторять: поставить метку, которая уже стоит, и снять ту, которой нет, — тоже `200`.
- Заменить весь набор одним запросом нельзя, и не нужно: чужие метки остаются на месте.
- Р4.4 — сделки этапа **без** этой метки. С меткой — оператор `in`. Метки каждой сделки — в
  `labelIds` строки списка.

### 5. Закрепить заметку встречи и открепить при отмене

```sh
# Р5.1 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: meeting-0001-note' "$CRM/api/v1/deals/$DEAL/notes" \
  -d '{"text":"<p><b>Зустріч</b> 28 грудня о 10:00</p>","pinned":true}'

# Р5.2 → 200
curl -H "$AUTH" "$CRM/api/v1/deals/$DEAL/notes?pinned=true"

# Р5.3 → 200
curl -X DELETE -H "$AUTH" "$CRM/api/v1/deals/$DEAL/notes/$NOTE/pin"

# Р5.4 → 200
curl -X PUT -H "$AUTH" "$CRM/api/v1/deals/$DEAL/notes/$NOTE/pin"
```

Сохраните у себя `id` заметки из ответа Р5.1 рядом с id встречи и проверяйте его до запроса: при
отмене не придётся искать заметку по тексту, а повтор события позже 24 часов не создаст вторую.
Открепить можно и заметку, которую закрепил менеджер, — проверяйте, что это ваша
(`authorApiKeyId`). Закрепление не меняет `updatedAt` сделки.

### 6. Записать заметку с форматированием

```sh
# Р6.1 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: call-0002-note' "$CRM/api/v1/deals/$DEAL/notes" \
  -d '{"text":"<h2>Розбір дзвінка</h2><ul><li><b>Мотив</b>: навчання</li></ul><a href=\"https://example.com/record\">Запис</a><table><tr><td>клітинка</td></tr></table><script>alert(1)</script>"}'
```

Текст — HTML. Сервер очищает его и возвращает то, что сохранил. Сохраните `id` заметки рядом с id
звонка: повтор позже 24 часов создаст вторую такую же.

- **Остаётся:** `p`, `br`, `b`, `strong`, `i`, `em`, `u`, `s`, `strike`, `ul`, `ol`, `li`,
  `blockquote`, `a` (только `href` с `http`, `https`, `mailto` или `tel`), `img`, `table`, `tr`,
  `th`, `td`.
- **`img`** — только файл этой CRM: `/v1/deals/<id>/files/<id>`, так же у контактов и организаций.
  Картинка с чужого адреса удаляется. Остаются только JPEG, PNG, WebP и GIF. Вид сервер определяет
  по содержимому: SVG, другой файл с именем картинки и картинка с разметкой страницы внутри удаляются.
- **Чтобы вставить картинку**, сначала приложите её к той же записи (Ф2) и поставьте в `src` адрес
  `/v1/deals/<id>/files/<id файла>`.
- **Таблица** сохраняется простой: строки, ячейки, заголовки и объединение ячеек (`colspan`,
  `rowspan` до 100, большее число уменьшается). `thead`, `tbody`, `tfoot` снимаются, ячейки `thead`
  становятся `th`. Размеры, цвета и рамки удаляются.
- **Меняется:** `h1`–`h6` становятся `p`, `div` — переносом строки.
- **Удаляется:** остальные теги, `style`, `class` и прочие атрибуты. Текст внутри тега остаётся.
  `script` и `style` удаляются вместе с содержимым.
- Простой текст без тегов тоже годится: переводы строк станут `<br>`.
- Предел — 300 000 символов на входе и 100 000 после очистки (вместе с тегами), вложенность до 100
  тегов. Больше или пусто после очистки — `400 INVALID_NOTE`, причина — в `details.reason`:
  `too_long` (и предел в `details.max`), `too_deep`, `empty`. Предела в 100 заметок на сделку нет.
- Тело запроса, который пишет заметку или одну задачу, — до 1 МБ, создаёт сделку — до 3 МБ (100 строк
  товаров с примечаниями по 5000 знаков и 100 участников с ролями), остальных — до 100 КБ; больше — `413 PAYLOAD_TOO_LARGE`.
  Предел выше 100 КБ действует, только если запрос назвал размер в `Content-Length`. Тело, отправленное
  потоком (`Transfer-Encoding: chunked`), — до 100 КБ в любом запросе, кроме загрузки файла.
- Список заметок отдаёт начало длинной заметки (до 4 000 символов HTML, теги закрыты) и
  `truncated: true`. Не записывайте такой текст обратно через `PATCH`: конец заметки потеряется.
  Весь текст:

```sh
# Р6.2 → 200
curl -H "$AUTH" "$CRM/api/v1/deals/$DEAL/notes/$NOTE"
```

### 7. Выгрузить регистрации и сделки за период

```sh
# Р7.1 → 200
curl -G -H "$AUTH" "$CRM/api/v1/registrations" -d limit=200 \
  --data-urlencode "from=$SINCE" --data-urlencode "to=$UNTIL"

# Р7.2 → 200
curl -G -H "$AUTH" "$CRM/api/v1/registrations" -d limit=200 \
  --data-urlencode "from=$SINCE" --data-urlencode "to=$UNTIL" --data-urlencode "cursor=$CURSOR"

# Р7.3 → 200
curl -G -H "$AUTH" "$CRM/api/v1/deals" -d status=any -d archived=any -d sort=updatedAt:asc -d include=contact -d limit=200 \
  --data-urlencode 'filter={"and":[{"field":"updatedAt","op":"gte","value":"'"$SINCE"'"}]}'

# Р7.4 → 200
curl -H "$AUTH" "$CRM/api/v1/deals/$DEAL/registrations"
```

**Регистрации** — здесь UTM, клик-id, форма, вебинар и `extra`; связь со сделкой — `dealId`.

1. `from` входит в период, `to` — нет. Это время прихода в CRM (`createdAt`), а не время у
   источника (`registeredAt`). Дата без времени — `400 INVALID_INPUT`.
2. Листайте по `next_cursor`, пока он не станет `null`. Это последняя страница: курсора для
   следующего запуска на ней нет.
3. Запомните самый поздний полученный `createdAt`. **Следующий запуск начинайте с `from` на 10 минут
   раньше него и убирайте повторы по `id`.** Регистрация видна после конца приёма и может встать
   раньше уже полученных. Запас снижает риск пропуска, но не исключает его.
4. У контакта в корзине или вне охвата роли персональные поля пусты: `name`, `phone`, `phoneRaw`,
   `dialCode`, `email`, `pageUrl`, `referrer`, `view.extra` — `null`, `extra` — `{}`. UTM и форма
   остаются. Не затирайте этими пустыми значениями то, что выгрузили раньше.
   `GET /v1/contacts/{id}/registrations` контакта в корзине — `404`.
5. Если в корзине **сделка** регистрации, строки в выдаче нет совсем. Удалили только контакт, а сделку
   оставили — строка приходит с пустыми персональными полями. Контакт удалили из корзины окончательно —
   его регистраций больше нет.
6. Номер для сравнения — `phone` (E.164): так его разобрал приём заявок. У контакта тот же номер может
   быть записан иначе — ищите контакт через `GET /v1/contacts?phone=`, а не сравнением строк. `phoneRaw` — номер, как его прислал источник; он заполнен и
   тогда, когда номер разобран.

**Предел периода** зависит от охвата чтения сделок у роли. С охватом «усі в проєкті» период любой. С
охватом «лише свої» или «команда» `from` обязателен, а от `from` до `to` — не больше 31 суток, то
есть 31 × 24 часов. Иначе — `400 INVALID_INPUT` с `details.path: "from"`, в том числе на следующей
странице. Более долгий срок такой сервис выгружает кусками:

```sh
# Р7.5 → 200
curl -G -H "$AUTH" "$CRM/api/v1/registrations" -d limit=200 \
  --data-urlencode 'from=2026-10-01T00:00:00Z' --data-urlencode 'to=2026-11-01T00:00:00Z'

# Р7.6 → 200
curl -G -H "$AUTH" "$CRM/api/v1/registrations" -d limit=200 \
  --data-urlencode 'from=2026-11-01T00:00:00Z' --data-urlencode 'to=2026-12-01T00:00:00Z'

# Р7.7 → 400 INVALID_INPUT
curl -G -H "$AUTH" "$CRM/api/v1/registrations" -d limit=200 \
  --data-urlencode 'from=2026-10-01T00:00:00Z' --data-urlencode 'to=2026-12-01T00:00:00Z'
```

Р7.7 — оба куска одним запросом: с охватом «усі в проєкті» он ответит `200`.

1. Пролистайте кусок до `next_cursor: null` и берите следующий: его `from` — это `to` предыдущего.
   `to` в период не входит, поэтому регистрация на стыке придёт один раз.
2. Края задавайте в UTC (`Z`). Октябрь по киевскому времени из-за перевода часов на час длиннее
   31 × 24 часов — это уже `400`.
3. Указывайте `to` и у последнего куска — время начала выгрузки. Без `to` период считается до
   текущего момента и растёт, пока вы листаете: у предела следующая страница ответит `400`.
4. Следующий запуск начинайте, как в пункте 3 выше, на 10 минут раньше последнего `createdAt`. Если
   с этого момента прошло больше 31 суток, дойдите до текущего времени кусками.

**Сделки** (Р7.3) — те, у которых с `$SINCE` сдвинулся `updatedAt`.

1. Основное, что его **сдвигает**: правка полей, этап, воронка, статус, ответственный, архив, метка,
   строки товаров (добавление, изменение, удаление), новая заметка, новый файл и выполнение задачи
   сделки; переход к другому контакту при слиянии контактов и при отмене слияния; возврат сделки из
   корзины, в том числе вместе с контактом; замена и снятие основного контакта, в том числе когда контакт
   удалили, а сделку оставили.
   Основное, что **не сдвигает**: участники сделки; новые регистрации; создание и правка
   невыполненной задачи, снятие отметки о выполнении; правка, закрепление и удаление заметки,
   удаление файла, файлы задач; правка полей контакта и организации, их заметки и файлы.
   Перечень не полный, и по `updatedAt` нельзя судить, что именно изменилось: сравнивайте сами данные.
2. Листайте по возрастанию `updatedAt`: сделка, которую изменили посреди выгрузки, уйдёт в конец и
   придёт ещё раз. Повторы убирайте по `id`, оставляя последнюю версию.
3. `updatedAt` — время начала правки, а видна она после конца. Долгая правка появится позже уже
   прочитанных сделок с более ранним временем. Поэтому запомните самый поздний полученный `updatedAt`,
   **следующий запуск начинайте на 10 минут раньше него**. Как и у регистраций, запас снижает риск
   пропуска, но не исключает его.
4. Сделки в корзине не отдаются. Об удалении и возврате говорят события `deal.trashed` и
   `deal.restored`; без них для точной сверки время от времени перечитывайте список целиком, без условия
   по `updatedAt`.
5. Выгрузка по фильтру — тот же запрос с `filter_id`.

**`include=contact`** добавляет к сделке `contact` со всеми телефонами и email, основной первым.
`contact: null` — контакт не виден роли (нет права или он вне охвата), в корзине или слит с другим.
Это не ошибка: `primaryContactId` остаётся. У сделки без контакта `null` и `contact`, и
`primaryContactId`.

### 8. Найти фильтр и запись по id Pipedrive

```sh
# Р8.1 → 200
curl -H "$AUTH" "$CRM/api/v1/filters?type=deals&pipedrive_id=$OLD_FILTER"

# Р8.2 → 200
curl -H "$AUTH" "$CRM/api/v1/deals?filter_id=$FILTER&limit=200"

# Р8.3 → 200
curl -H "$AUTH" "$CRM/api/v1/deals?pipedrive_id=$OLD_DEAL"

# Р8.4 → 200
curl -H "$AUTH" "$CRM/api/v1/contacts?pipedrive_id=$OLD_PERSON"

# Р8.5 → 200
curl -H "$AUTH" "$CRM/api/v1/organizations?pipedrive_id=$OLD_ORG"
```

- **Фильтр** — массив из 0 или 1 строки; `id` — UUID для `filter_id`. `type` обязателен. Пусто —
  фильтр не перенесён ([какие переносятся](pipedrive-filters-import.md)) или он личный: личный
  фильтр человека ключу не виден, сделайте его общим для проекта. `unavailableConditions` больше 0
  значит, что часть условий не действует и сделок придёт больше.
- **Сделка, контакт, организация** — страница из 0 или 1 строки. Так переводят id, которые сервис
  хранит у себя: один раз перечитать хранилище и записать рядом UUID. Обратно — `pipedriveId` в
  ответе записи. Правила поиска — `.scratch/crm-pipedrive-sync/issues/03-pipedrive-deal-number.md`.
- Записи, созданные в CRM, номера Pipedrive не имеют: `pipedriveId: null`.

### 9. Заменить опрос выигрышей событием `deal.won`

Администратор заводит адрес сервиса в «Налаштування → Вебхуки», выбирает `deal.won` и отдаёт секрет
подписи (`whsec_…`, показывают один раз). CRM присылает `POST`:

```json
{
  "type": "deal.won",
  "timestamp": "2026-12-01T10:15:00.000Z",
  "data": {
    "event_id": "evt_00000000-0000-4000-8000-000000000001",
    "project_id": "00000000-0000-4000-8000-000000000002",
    "deal_id": "00000000-0000-4000-8000-000000000003",
    "stage_id": "00000000-0000-4000-8000-000000000004",
    "actor": { "type": "user", "id": "TestUser0001" }
  }
}
```

1. Проверьте подпись: заголовки `webhook-id`, `webhook-timestamp`, `webhook-signature` по стандарту
   [Standard Webhooks](https://www.standardwebhooks.com/). Есть готовая библиотека
   `standardwebhooks`. Проверяйте тело байт в байт, до разбора JSON.
2. Ответьте `2xx` быстрее 15 секунд, работу делайте после ответа. Другой ответ — CRM повторит;
   после 5 суток одних неудач она отключит адрес. Ответ `410` отключает адрес сразу.
3. Отбросьте повтор по `webhook-id`: одно событие может прийти дважды, порядок не обещан.
4. Дочитайте сделку: в событии только id.
   **У сделки может не быть контакта.** Тогда в событии `deal.created` поле `contact_id` равно `null`, а
   в ответе `GET /v1/deals/{id}` — `primaryContactId: null`. Сервис, который ждёт контакт всегда (ищет по нему
   телефон, создаёт запись в другой системе), поправьте до того, как включать ему адрес вебхука: такую
   сделку он должен пропустить или обработать по организации. Постановка, снятие и замена контакта —
   событие `deal.updated` с полем `primaryContactId`.
5. Свои же изменения пропускайте по `actor`: `{"type": "api_key", "id": "<id ключа>"}`.

```sh
# Р9.1 → 200
curl -H "$AUTH" "$CRM/api/v1/deals/$DEAL"

# Р9.2 → 200
curl -G -H "$AUTH" "$CRM/api/v1/deals" -d status=won -d archived=any -d sort=wonAt:asc -d limit=200 \
  --data-urlencode 'filter={"and":[{"field":"wonAt","op":"gte","value":"'"$SINCE"'"}]}'
```

Р9.2 — сверка раз в сутки на случай, если сервис долго не отвечал. `$SINCE` берите на 10 минут раньше
последнего полученного `wonAt`, как в рецепте 7, повторы убирайте по `id` и `wonAt`. Новая пара — ещё не
новый выигрыш: дату выигрыша правят, и та же сделка придёт с другим `wonAt`. Надёжный признак выигрыша —
событие `deal.won`: правка даты даёт `deal.updated`. Сделку, о выигрыше которой вы уже знаете, по одной новой дате
второй раз не считайте — обновите у себя дату. Сделку могли выиграть, открыть заново и выиграть снова:
событий будет два, отличайте их по `event_id`.
Выигрыш могли записать задним числом или поправить его дату — отбор по `wonAt` такую сделку пропустит.
Нужны и они — отбирайте и сортируйте по `updatedAt`: его сдвигает любое изменение сделки.

## Файл соответствия «id Pipedrive → id CRM»

Сервисам нужен один файл, например `pipedrive-map.json`: числовые воронки, этапы, пользователи и
фильтры, ключи полей и варианты — в id CRM. Соберите его скриптом один раз на проект после переноса
и проверьте глазами. id сделок и людей в файл не кладите: их переводит рецепт 8.

| Что | Откуда в CRM | По чему сопоставить |
|---|---|---|
| Воронки и этапы | `GET /v1/pipelines` | Название воронки, затем название этапа внутри неё |
| Фильтры | `GET /v1/filters?type=deals&pipedrive_id=<id>` | id Pipedrive, названия не нужны |
| Пользователи | `GET /v1/users` | Имя. Для email дайте роли на время сборки право «пользователи и роли: смотреть» |
| Поля | `GET /v1/fields?entity=deal`, то же для `contact` и `organization` | `nameUk` = название в Pipedrive. 40-символьного ключа API не отдаёт. Одинаковые названия разведите вручную |
| Варианты | `options` поля | Название варианта внутри своего поля |
| Типы задач, метки, товары | `GET /v1/task-types`, `/v1/deal-labels`, `/v1/products?includeArchived=true` | Название |
| Валюты | `GET /v1/currencies` | `code` |
| Результаты задач, языки контакта | `GET /v1/task-results`, `/v1/contact-languages` | `code` начальных значений, остальные — название |

```json
{
  "pipelines": { "101": "00000000-0000-4000-8000-000000000101" },
  "stages": { "201": "00000000-0000-4000-8000-000000000201" },
  "users": { "301": "TestUser0001" },
  "filters": { "401": "00000000-0000-4000-8000-000000000401" },
  "fields": {
    "<40-символьный ключ>": {
      "code": "priorytet",
      "type": "single_option",
      "options": { "501": "00000000-0000-4000-8000-000000000501" }
    }
  }
}
```

Скрипт должен падать, если что-то не нашлось или нашлось дважды: молча пропущенный этап потом
обернётся сделкой не на том месте.

### Когда у поля меняется тип

Перенос заводит поля **с тем же типом**, что в Pipedrive. После перехода поля будут чистить по плану
[alpi-start-fields.md](alpi-start-fields.md), и у некоторых тип сменится. Не зашивайте тип в код:
читайте `type` из `GET /v1/fields` и собирайте значение по таблице рецепта 3.

| Было | Станет | Что изменить в сервисе |
|---|---|---|
| Несколько вариантов (`multi_option`) | Один вариант (`single_option`) | Слать не массив, а один UUID; решить, какой из нескольких главный |
| Вариант «Так / Ні» (`single_option`) | Да/нет (`boolean`) | Слать `true` или `false` |
| Вариант с именем сотрудника (`single_option`) | Пользователь (`user`) | Слать id из `GET /v1/users`; варианты больше не добавлять |

Неверное значение — `422 CUSTOM_FIELD_INVALID`, и не записывается весь запрос, а не одно поле. После
смены типа или вариантов соберите файл заново.

## Чего в API для ключа нет

| Чего нет | Что вместо |
|---|---|
| Звонки телефонии | Сервис берёт их из телефонии и пишет заметку (Н1). Звонки в CRM — отдельный эпик |
| Событие «изменились поля сделки» или «изменились строки товаров» | Выгрузка по `updatedAt` (Р7.3): его сдвигают и поля, и строки |
| Новое поле, порядок вариантов и меток, удаление метки, новый адрес вебхука | Делает администратор. Вариант списка, товар и метку сервис заводит сам: Д8, Д12, Д13 |
| «Подставить сумму по товарам» | `PATCH` с `amount` (Р2.4) |
| Окончательное удаление, очистка корзины, объединение дублей, массовые действия | Делает сотрудник на экране CRM |
| Пакетные запросы | По одному; лимит — 600 в минуту |
| Лиды | Лидами не пользуются |
