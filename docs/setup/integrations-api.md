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
| Охват сделок и контактов — «усі в проєкті», на чтение и на изменение | С охватом «лише свої» или «команда» ключ видит только общую очередь, то есть сделки без ответственного. Чужую сделку он не найдёт, а создать вторую не сможет |
| Охват задач — «усі в проєкті» | С охватом уже ключ не видит ни одной задачи |
| Сделки, контакты, организации, задачи: смотреть, создавать, изменять | Чтение и запись записей. Заметкам хватает права изменять саму запись |
| Товары: смотреть | Каталог `GET /v1/products` |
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
    `409 PROJECT_MIRROR_READ_ONLY` и `409 IDEMPOTENCY_IN_PROGRESS`: эти ответы не сохраняются.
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
    заметка, задача, организация и контакт без телефона. Сделка — если прежняя уже закрыта, а у запроса
    с новым контактом без телефона (С2) и при открытой: контакт будет второй, и сделка у него своя.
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
- **`filter`** — условия в JSON. Снаружи всегда группа, даже у одного условия:
  `{"and":[{"field":"…","op":"…","value":…}]}`; условие без `and` или `or` — `400`.
- **Телефоны, даты и JSON в адресе** кодируйте: `curl -G --data-urlencode`.

### Ошибки

Тело ошибки — `application/problem+json`. Разбирайте `code`, а не текст; `details.path` называет
неверный параметр.

| Код | Когда | Что делать |
|---|---|---|
| `400 INVALID_DEAL` | Неверный параметр или тело у сделок и строк товаров, в том числе `primary_contact`, `include`, `filter`; в сохранённом фильтре `filter_id` — неверное условие, путь — `filter_id.and.0.value` | Исправить запрос или фильтр |
| `400 INVALID_CONTACT`, `INVALID_ORGANIZATION`, `INVALID_TASK`, `INVALID_NOTE` | То же у контактов, организаций, задач, заметок | Исправить запрос |
| `400 INVALID_FILTER` | Неверный `type`, `q` или `pipedrive_id` у `/v1/filters` | Исправить запрос |
| `400 INVALID_INPUT` | В любом запросе — символ с кодом 0 (`\u0000` в JSON, `%00` в адресе). Неверный параметр у полей, товаров и регистраций. У регистраций с `path: "from"` — ещё и период без `from` или длиннее 31 суток, если охват сделок роли уже «усі в проєкті» | Исправить запрос; период — рецепт 7 |
| `401 API_KEY_INVALID` | Ключ неверный, отозван или истёк | Остановиться, сообщить |
| `403 API_KEY_NOT_ALLOWED` | Маршрут не для ключей | Прав добавить нельзя: ищите другой запрос в таблице |
| `403 PERMISSION_DENIED` | У роли нет права или запись вне охвата изменения; на повтор с `Idempotency-Key` — прав стало меньше, чем при первом запросе | Поправить роль ключа; повтор — «Правила запросов», `Idempotency-Key` |
| `404 NOT_FOUND` | Нет поля или воронки либо поле скрыто от роли | Проверить id и роль |
| `404 DEAL_NOT_FOUND`, `CONTACT_NOT_FOUND`, `ORGANIZATION_NOT_FOUND`, `TASK_NOT_FOUND`, `REGISTRATION_NOT_FOUND`, `PRODUCT_NOT_FOUND`, `LINE_NOT_FOUND`, `NOTE_NOT_FOUND`, `LABEL_NOT_FOUND`, `FILTER_NOT_FOUND` | Записи нет, она в корзине или вне охвата | То же |
| `404 DEAL_MERGED`, `CONTACT_MERGED` | Запись слили с другой | Взять `details.merged_into_id` и заменить id у себя |
| `409 OPEN_DEAL_EXISTS` | У человека уже есть открытая сделка в этой воронке | Рецепт 1 |
| `409 CONTACT_EXISTS` | Телефон уже есть у другого контакта | Взять `details.contactId` |
| `409 CONTACT_OUT_OF_SCOPE` | Телефон — у контакта вне охвата роли | Дать роли охват «усі в проєкті» |
| `409 IDEMPOTENCY_IN_PROGRESS` | Такой же запрос с этим `Idempotency-Key` ещё выполняется | Подождать и повторить с **прежним** значением |
| `409 PROJECT_MIRROR_READ_ONLY` | Проект ещё копирует Pipedrive | Ждать дня перехода |
| `422 IDEMPOTENCY_KEY_REUSED` | Этот `Idempotency-Key` уже занят другим запросом | Исправить сборку значения |
| `422 INVALID_PHONE`, `INVALID_EMAIL` | Телефон или email не разобрать — и в поиске, и при создании; место — в `details.path` | Рецепт 1, шаг 5: заявку не терять |
| `422 STAGE_REQUIREMENTS_MISSING` | Не заполнены обязательные поля этапа или выигрыша; список — в `errors` | Передать их в `custom` того же запроса |
| `422 CUSTOM_FIELD_UNKNOWN`, `CUSTOM_FIELD_INVALID` | Кода поля нет или он скрыт от роли; значение не того вида (`details.reason`; `precision` — сумма точнее копейки или меньше неё, `year` — год даты вне 1800–2999). Поле — в `details.field` | Сверить с `GET /v1/fields` |
| `422 PRODUCT_ARCHIVED`, `PRICE_REQUIRED` | Товар в архиве; у товара нет цены в валюте сделки | Взять другой товар; передать `unitPrice` |
| `422 DEAL_LABEL_LIMIT_REACHED`, `PIN_LIMIT_REACHED` | Больше 20 меток у сделки, больше 100 закреплённых заметок у записи | Снять лишнее |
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
- **Одна открытая сделка** у человека в воронке. «Всегда создавать новую» не выйдет: второй запрос
  получит `409`.
- **Бронь, оплата и пакет — строки товаров** сделки, а не поля.
- **UTM, форма, вебинар, клик-id новых заявок — в регистрации**, а не в полях сделки.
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
| К1 | `GET /v1/persons/search?term=&fields=email\|phone[&exact_match]` | `GET /v1/contacts?phone=` или `?email=` | Совпадение только точное. Телефон — в любой записи, номер без кода страны считается украинским. Email — без учёта регистра. Оба параметра вместе — оба условия, поэтому «телефон, потом email» — два запроса. Контакт вне охвата — не в `data`, а отметкой `outOfScope` |
| К2 | `GET /api/v2/persons/search` | то же | Поиска по последним 9 цифрам нет. Украинскому номеру он не нужен, иностранный передавайте с кодом страны |
| К3 | `POST /v1/persons` | `POST /v1/contacts` | Имя раздельно: `firstName`, `lastName`. `owner_id` → `ownerId`. Первый телефон и email — основные. Телефон занят — `409 CONTACT_EXISTS` |
| К4 | `GET /api/v2/persons` | `GET /v1/contacts?filter_id=` | Списка всех контактов без условия нет: нужен `phone`, `email`, `pipedrive_id` или сохранённый фильтр контактов |
| К5 | `POST /api/v2/persons` | `POST /v1/contacts` | Как К3 |
| К6 | `GET /api/v2/persons/{id}` | `GET /v1/contacts/{id}` | `phones` и `emails` — массивы строк, основной первым |
| К7 | `GET /v1/persons/{id}/deals?status=…` | `GET /v1/deals?contact=<id>` | `contact` находит и сделки, где человек только участник; только основной контакт — `primary_contact`. `status=all_not_deleted` → `status=any`. Воронку отбирает сервер: `pipeline=` |
| К8 | `GET /api/v2/deals?person_id=[&status=open]` | `GET /v1/deals?primary_contact=<id>&status=open` | Как К7 |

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
```

### Сделки

| № | Pipedrive | CRM | Что иначе |
|---|---|---|---|
| С1 | `POST /v1/deals` | `POST /v1/deals` | Контакт обязателен: `contactId` или новый `contact` в том же запросе. Без `stageId` — первый этап. Статуса при создании нет: выигранная — второй запрос С7. Метки — `labelIds`. `ownerId` — с правом передачи сделок, без него сделка в общей очереди |
| С2 | `POST /api/v2/deals` | то же | Как С1 |
| С3 | `GET /v1/deals/{id}`, `GET /api/v2/deals/{id}` | `GET /v1/deals/{id}` | Поля — в `custom`, товары — в `products`, метки — в `labelIds`. Имени и телефона контакта нет: К6 |
| С4 | `PUT /v1/deals/{id}`: название, сумма, валюта, поля | `PATCH /v1/deals/{id}` | Меняется только переданное; `null` очищает поле. Сумма — число, не строка |
| С5 | `PUT /v1/deals/{id}` `{stage_id}` | `POST /v1/deals/{id}/stage` | Этап той же воронки. Обязательные поля этапа — в `custom` этого же запроса |
| С6 | `PUT /v1/deals/{id}` `{pipeline_id}` | `POST /v1/deals/{id}/move` | Без `stageId` — первый этап новой воронки |
| С7 | `PUT /v1/deals/{id}` `{status: "won"}` | `POST /v1/deals/{id}/win` | Обязательные поля передайте в `custom` этого же запроса или заполните заранее через С4. Не заполнены — `422 STAGE_REQUIREMENTS_MISSING`, сделка остаётся открытой |
| С8 | `PUT /v1/deals/{id}` `{status: "lost"}` | `POST /v1/deals/{id}/lose` | Причина обязательна: `lostReasonId` из `GET /v1/lost-reasons` или свой текст `lostReasonText` |
| С9 | `PUT /v1/deals/{id}` `{status: "open"}` | `POST /v1/deals/{id}/reopen` | Открытая сделка в воронке уже есть — `409 OPEN_DEAL_EXISTS` |
| С10 | `PUT /v1/deals/{id}` `{user_id}` | `POST /v1/deals/{id}/owner` | Нужно право передачи сделок. `null` — в общую очередь |
| С11 | `PUT /v1/deals/{id}` `{label}` | `PUT` и `DELETE /v1/deals/{id}/labels/{labelId}` | По одной метке, остальные не трогаются (рецепт 4) |
| С12 | `PATCH /api/v2/deals/{id}` | С4–С11 | Как `PUT`: поля отдельно, действия отдельно |
| С13 | `GET /v1/deals?stage_id=&status=open` | `GET /v1/deals?stage=&status=open` | — |
| С14 | `GET /v1/deals?status=won&sort=won_time DESC` | событие `deal.won` (рецепт 9) или `GET /v1/deals?status=won&sort=wonAt:desc` | Опрос больше не нужен |
| С15 | `GET /v1/deals?status=all_not_deleted&sort=update_time DESC` | `GET /v1/deals?status=any&sort=updatedAt:desc` | Не читайте всю базу: условие по `updatedAt` (рецепт 7). `include=contact` сразу даёт телефоны и email |
| С16 | `GET /v1/deals?filter_id=` | `GET /v1/deals?filter_id=<UUID>` | UUID по старому id — рецепт 8 |
| С17 | `GET /v1/pipelines/{id}/deals?filter_id=` | `GET /v1/deals?pipeline=&filter_id=` | Условия складываются через «и» |
| С18 | `POST /v1/deals/{id}/products` | `POST /v1/deals/{id}/products` | `item_price` → `unitPrice`, без него — цена каталога в валюте сделки. Сумму сделки строка не меняет (рецепт 2) |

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
```

### Заметки

| № | Pipedrive | CRM | Что иначе |
|---|---|---|---|
| Н1 | `POST /v1/notes` | `POST /v1/deals/{id}/notes` или `/v1/contacts/{id}/notes`, `/v1/organizations/{id}/notes` | Заметку создают у записи. `content` → `text`, `pinned_to_deal_flag` → `pinned: true`. HTML — как в Pipedrive, сервер его очищает (рецепт 6) |
| Н2 | `GET /v1/notes?deal_id=&pinned_to_deal_flag=1` | `GET /v1/deals/{id}/notes?pinned=true` | Новые сверху |
| Н3 | `PUT /v1/notes/{id}`: открепить | `DELETE /v1/deals/{id}/notes/{noteId}/pin` | Можно и чужую заметку. Закрепить — `PUT` по тому же пути |
| Н4 | `PUT /v1/notes/{id}`: переписать | `PATCH /v1/deals/{id}/notes/{noteId}` | Только заметку, которую создал этот же ключ; чужую — `403` |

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

### Задачи

| № | Pipedrive | CRM | Что иначе |
|---|---|---|---|
| З1 | `POST /v1/activities`, `POST /api/v2/activities` | `POST /v1/tasks` | Тип — `typeId` из `GET /v1/task-types`, а не слово. `ownerId` ключу обязателен. Дата и время — раздельно, в поясе проекта |
| З2 | то же, закрытая активность «звонок» | `POST /v1/tasks`, затем `POST /v1/tasks/{id}/complete` | Два запроса; итог — в `result`: `connected`, `no_answer`, `voicemail`… |
| З3 | `GET /v1/deals/{id}/activities?done=0` | `GET /v1/tasks?deal=<id>&done=false` | — |
| З4 | `GET /v1/activities/collection` | `GET /v1/tasks?done=false` | Курсор есть. Отбор: `owner`, `type`, `from`, `to`, `overdue` |
| З5 | `PUT /v1/activities/{id}` (сменить исполнителя) | `PATCH /v1/tasks/{id}` `{ownerId}` | Ответственный — действующий участник проекта |
| З6 | `GET /v1/activities/{id}` | `GET /v1/tasks/{id}` | Только задачи. Звонков телефонии в CRM нет |
| З7 | `GET /v1/recents?items=activity&since_timestamp=` | нет в CRM: списка изменений нет | Для задач — события `task.created`, `task.updated`, `task.completed`, `task.deleted`. Звонки сервис берёт из телефонии |
| З8 | `GET /api/v2/activities?person_id=&updated_since=` | `GET /v1/tasks?contact=<id>` | Отбора по времени изменения у задач нет: сверяйте `updatedAt` у себя или слушайте события. Звонков нет, как в З6 |
| З9 | `GET /v1/activities?type=call` | `GET /v1/tasks?type=<id типа>` | Задачи с типом «звонок», а не сами звонки |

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
| Д1 | `GET /v1/users` | `GET /v1/users` | `active: false` — участие отключено. Email — только у роли с правом «пользователи и роли: смотреть» |
| Д2 | `GET /v1/users/me` | нет в CRM: у ключа нет пользователя | Проверить ключ — любой запрос, например Д3; неверный ключ — `401` |
| Д3 | `GET /v1/pipelines` и v2 | `GET /v1/pipelines` | Сразу с этапами; архивные — с `archivedAt` |
| Д4 | `GET /v1/stages` и v2 | `GET /v1/pipelines/{id}/stages` | По одной воронке; все сразу — Д3 |
| Д5 | `GET /v1/filters?type=deals` | `GET /v1/filters?type=deals` | Ключ видит фильтры проекта и свои. Личные и командные фильтры людей — нет |
| Д6 | `GET /v1/dealFields` | `GET /v1/fields?entity=deal` | Только пользовательские поля, с вариантами. Контакты — `entity=contact`, организации — `entity=organization`. Системные поля описывает OpenAPI |
| Д7 | `GET /api/v2/dealFields/{code}` | `GET /v1/fields/{id}` | По UUID, не по коду; по коду — ищите в Д6. Нет поля или оно скрыто от роли — `404 NOT_FOUND` |
| Д8 | `POST /api/v2/dealFields/{code}/options` | нет в CRM для ключа: `403 API_KEY_NOT_ALLOWED` | Варианты добавляет администратор в «Налаштуваннях». Список сотрудников ведите полем типа «пользователь»: вариантов у него нет |
| Д9 | `GET /v1/organizations/search?exact_match` | `GET /v1/organizations?name=` | Ищет по вхождению без учёта регистра; точное совпадение проверяйте у себя |
| Д10 | `POST /v1/organizations` | `POST /v1/organizations` | Дубль по названию CRM не ловит: сначала Д9 |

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
```

### Вебхуки

Адрес для событий заводит администратор: «Налаштування → Вебхуки». Ключом этого не сделать. Адрес —
только `https://` и не во внутренней сети. Как принимать — рецепт 9.

| № | Pipedrive | CRM | Что иначе |
|---|---|---|---|
| В1 | изменение сделки (`updated.deal`, `change.deal`) с прошлым этапом | событие `deal.stage_changed` с `from` и `to` | Приходит только смена этапа. Значений полей в событии нет: дочитайте С3. События «изменились поля сделки» нет |
| В2 | `updated.activity` | `task.updated`, `task.completed` | Только задачи. Сигнала о звонках нет: открытый вопрос, решается до дня перехода |
| В3 | `POST {pipeline, stage}` от автоматизации | `deal.stage_changed` | Счётчики — по `to.pipeline_id` и `to.stage_id` |

### Лиды

Вызовы лидов (`/v1/leads` и соседние) — нет в CRM, лидами не пользуются. В разделе 2.1 каталога
таких вызовов нет.

### Приём заявки одним запросом

Связку «найти персону → найти сделку → создать или обновить → записать метки» заменяет
`POST /api/intake/registrations`. Ключ здесь другой — ключ **источника** регистраций: его и воронку
источника задаёт администратор в «Налаштуваннях».

```sh
# П1 → 201
curl -X POST -H "Authorization: Bearer $SOURCE_KEY" -H "$JSON" "$CRM/api/intake/registrations" \
  -d '{"event_id":"form-0010","name":"Олена Тестова","phone":"'"$PHONE"'","form":"Тестова форма","utm_source":"test","registered_at":"2026-12-01T09:15:00Z","ga_client_id":"000.000"}'
```

- **Контакт ищется по телефону. По email — только если телефона нет или его не разобрать.** Подошло
  несколько — берётся созданный раньше всех. Не нашёлся — создаётся новый.
- **Новый телефон и знакомый email — это второй контакт**, а не прежний: CRM создаёт его с отметкой
  «возможный дубль» (`possibleDuplicate: true`, прежний контакт — в `possibleDuplicateOf`) и заводит
  ему новую сделку. Открытая сделка прежнего контакта остаётся как была. Объединяет контакты человек в
  CRM: ключу слияние закрыто.
- Регистрация ложится в открытую сделку контакта в воронке источника, нет такой — в новую на первом
  этапе. В ответе — id всех трёх, `contact_created` и `deal_created`.
- Телефон не разобрать, но email верный — заявка принята, в `warnings` будет `PHONE_INVALID`, номер
  сохранён в `phoneRaw`. Нет ни верного телефона, ни верного email — `400 CONTACT_KEYS_REQUIRED`.
- Повтор того же `event_id` — `200` с теми же id, ничего не создаётся. `Idempotency-Key` не нужен,
  срока в 24 часа здесь нет.
- Незнакомые ключи тела (здесь `ga_client_id`) сохраняются в `extra`.
- Задач, полей сделки и этапа приём не трогает: это делает сервис по событию
  `registration.created`.
- Просмотр вебинара — `POST /api/intake/webinar-views` с тем же ключом источника.

### Если сервис записал лишнее: отмена изменений ключа

Администратор на экране «Налаштування → Ключі API» отменяет всё, что ключ изменил за период (начало —
не раньше 30 дней назад). Самому ключу этот запрос закрыт. Перед запуском экран показывает, какие поля
вернутся («було — стане») и какие останутся как есть.

- **Возвращаются**:
  - у сделки — этап, ответственный, архив, название, сумма и валюта, дата закрытия, организация, свои
    поля;
  - у контакта — имя и фамилия, телефоны, email, свои поля;
  - у организации — название, адрес, сайт, владелец, свои поля;
  - текст заметок и удалённые ключом заметки.

  Созданное ключом уходит в корзину. Ключ менял поле несколько раз — вернётся значение до первого
  изменения из периода.
- **Не возвращаются** («Не скасовується»):
  - у сделки — итог (выиграна, проиграна), дата выигрыша или проигрыша и причина, воронка, основной
    контакт и участники, метки, изменённые и удалённые строки товаров;
  - у контакта — язык, организация, владелец, отметка «возможный дубль»;
  - любое поле, у которого в истории нет прежнего значения.
- **Не трогается то, что после ключа менял кто-то ещё**: человек, другой ключ, источник регистраций
  или этот же ключ вне периода. Правка между двумя изменениями ключа мешает, только если она поставила
  другое значение. Человек вернул то, что было до ключа (этап, название, заметку из корзины), а ключ
  снова изменил, — отмена вернёт это значение.
- **Запись осталась в корзине** (её удалили после ключа) — отчёт говорит об этом и у заметки называет её
  сделку, контакт или организацию, если они вам видны. Восстановить такую запись можно вручную.
- **Телефоны — одно поле, email — другое**: список возвращается целиком, с прежним главным номером.
  Человек после ключа добавил номер — останется весь список вместе с этим номером. Прежний телефон уже
  записан другому контакту — номера не вернутся, причина — в отчёте. Ключ поменял телефоны двух контактов
  местами — их возвращают вручную.
- **Ключ перенёс телефон или email с одного контакта на другой** — номер вернётся прежнему контакту. Если
  прежнему его не вернуть (контакт правил человек, он в корзине, номер занят), номер останется у нового,
  причина — в предпросмотре и отчёте у обоих. Из CRM исчезают только номера, которые добавил сам ключ.
  Контакт, который создал ключ, с таким номером в корзину не уходит.
- **Своё поле не вернётся**, если его удалили, убрали в архив или скрыли, оно меняет тип, прежний
  вариант списка в архиве или поле стало обязательным, а раньше было пустым. **Организация сделки** — если
  прежняя удалена или в корзине. Остальные поля той же записи возвращаются.
- **Сумма и валюта — пара**: возвращаются вместе или не возвращаются. Одну из них после ключа менял
  кто-то ещё — обе останутся как есть.
- **У сделки есть строки товаров — сумма и валюта не возвращаются**, причина — в отчёте. Строки,
  которые добавил сам ключ и никто потом не менял, отмена убирает и тогда сумму возвращает.
- **Второй раз тот же период не отменяется**: поля, которые остались в отчёте с отказом, правят вручную.

## Рецепты

### 1. Найти или создать контакт и его открытую сделку

```sh
# Р1.1 → 200
curl -G -H "$AUTH" "$CRM/api/v1/contacts" --data-urlencode "phone=$PHONE"

# Р1.2 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0020-contact' "$CRM/api/v1/contacts" \
  -d '{"firstName":"Марко","phones":["'"$PHONE"'"]}'

# Р1.3 → 200
curl -H "$AUTH" "$CRM/api/v1/deals?primary_contact=$CONTACT&pipeline=$PIPELINE&status=open"

# Р1.4 → 201
curl -X POST -H "$AUTH" -H "$JSON" -H 'Idempotency-Key: form-0020-deal' "$CRM/api/v1/deals" \
  -d '{"title":"Марко · тестова форма","pipelineId":"'$PIPELINE'","contactId":"'$CONTACT'"}'

# Р1.5 → 409 OPEN_DEAL_EXISTS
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

1. Ищите контакт по телефону, при пустом `data` — вторым запросом по email. По email нашлось
   несколько — берите первый в `data`: он создан раньше остальных, так же выбирает приём заявок.
   Новый телефон допишите ему через `PATCH /v1/contacts/{id}`: `phones` заменяется целиком, поэтому
   шлите и прежние номера. Приём заявок поступает иначе: при новом телефоне контакт с тем же email он
   не берёт, а создаёт второй, с отметкой «возможный дубль».
2. Не нашли — создайте. `409 CONTACT_EXISTS` значит, что его только что создал кто-то другой:
   берите `details.contactId`.
3. Ищите открытую сделку. В `data` не больше одной строки. Есть — обновляйте её.
4. Пусто — создавайте. Ответ `409 OPEN_DEAL_EXISTS` разбирайте по `details`:
   - `dealId` — сделка есть и ключу видна, её создали между шагами 3 и 4. Обновляйте её;
   - `managerName` — сделка есть, но она вне охвата роли, id не отдаётся. Ключ работать с ней не
     может: дайте роли охват «усі в проєкті»;
   - `details` нет — мешавшую сделку закрыли во время запроса. Повторите с новым `Idempotency-Key`.
5. **`422 INVALID_PHONE` — не повод терять заявку.** Он приходит и на поиск (Р1.7), и на создание
   контакта, в том числе вместе со сделкой (С2). Ищите по email; не нашли — создайте контакт без
   телефона (Р1.8). Номер, как его прислали, запишите в заметку контакта (Р1.9), экранировав для HTML
   и JSON. `Idempotency-Key` у исправленного создания — новый. С `422 INVALID_EMAIL` — так же: без email,
   а присланное — в заметку.

**Пустая страница на шаге 3 у ключа с узким охватом не значит, что сделки нет**: сделку менеджера он
просто не видит. Поэтому сервису нужен охват «усі в проєкті».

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
- Строка не меняет сумму сделки. Сумма по товарам — в `productsTotal`, саму сумму ставит сервис
  (Р2.4).
- `GET /v1/products` без параметра архивные товары **не отдаёт**. Чтобы расшифровать старые строки,
  берите `includeArchived=true`. В новую строку архивный товар не поставить —
  `422 PRODUCT_ARCHIVED`.
- **Откат ключа за период не возвращает изменение и удаление строк.** Строка, добавленная ключом, в
  откате учтена, а прежние количество, цену и удалённую строку придётся восстановить вручную по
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
| `money` | `{"amount": 100.5, "currency": "UAH"}` |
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

- Метку находят по названию в справочнике. Создаёт и переименовывает метки администратор.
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
  `blockquote`, `a` (только `href` с `http`, `https`, `mailto` или `tel`), `img`.
- **`img`** — только файл этой CRM: `/v1/deals/<id>/files/<id>`, так же у контактов и организаций.
  Картинка с чужого адреса удаляется.
- **Меняется:** `h1`–`h6` становятся `p`, `div` — переносом строки.
- **Удаляется:** остальные теги, `style`, `class` и прочие атрибуты. Текст внутри тега остаётся, но
  таблица слипается: выводите её списком. `script` и `style` удаляются вместе с содержимым.
- Простой текст без тегов тоже годится: переводы строк станут `<br>`.
- Предел — 100 000 символов на входе и 20 000 после очистки, вложенность до 100 тегов. Больше или
  пусто после очистки — `400 INVALID_NOTE`. Предела в 100 заметок на сделку нет.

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
5. Если в корзине **сделка** регистрации, строки в выдаче нет совсем. Обычно контакт удаляют вместе со
   сделками, поэтому такая регистрация чаще пропадает, чем приходит пустой.
6. Номер для сравнения — `phone` (E.164). `phoneRaw` — номер, как его прислал источник; он заполнен и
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
   корзины, в том числе вместе с контактом.
   Основное, что **не сдвигает**: участники сделки; новые регистрации; создание и правка
   невыполненной задачи, снятие отметки о выполнении; правка, закрепление и удаление заметки,
   удаление файла; правка полей контакта и организации, их заметки и файлы.
   Перечень не полный, и по `updatedAt` нельзя судить, что именно изменилось: сравнивайте сами данные.
2. Листайте по возрастанию `updatedAt`: сделка, которую изменили посреди выгрузки, уйдёт в конец и
   придёт ещё раз. Повторы убирайте по `id`, оставляя последнюю версию.
3. `updatedAt` — время начала правки, а видна она после конца. Долгая правка появится позже уже
   прочитанных сделок с более ранним временем. Поэтому запомните самый поздний полученный `updatedAt`,
   **следующий запуск начинайте на 10 минут раньше него**. Как и у регистраций, запас снижает риск
   пропуска, но не исключает его.
4. Удалённые сделки не отдаются, и события об удалении нет. Для точной сверки время от времени
   перечитывайте список целиком, без условия по `updatedAt`.
5. Выгрузка по фильтру — тот же запрос с `filter_id`.

**`include=contact`** добавляет к сделке `contact` со всеми телефонами и email, основной первым.
`contact: null` — контакт не виден роли (нет права или он вне охвата), в корзине или слит с другим.
Это не ошибка и не «сделка без контакта»: `primaryContactId` остаётся.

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
5. Свои же изменения пропускайте по `actor`: `{"type": "api_key", "id": "<id ключа>"}`.

```sh
# Р9.1 → 200
curl -H "$AUTH" "$CRM/api/v1/deals/$DEAL"

# Р9.2 → 200
curl -G -H "$AUTH" "$CRM/api/v1/deals" -d status=won -d archived=any -d sort=wonAt:asc -d limit=200 \
  --data-urlencode 'filter={"and":[{"field":"wonAt","op":"gte","value":"'"$SINCE"'"}]}'
```

Р9.2 — сверка раз в сутки на случай, если сервис долго не отвечал. `$SINCE` берите на 10 минут раньше
последнего полученного `wonAt`, как в рецепте 7, повторы убирайте по `id` и `wonAt`. Сделку могли
выиграть, открыть заново и выиграть снова: событий будет два, отличайте их по `event_id`.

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
| Новый вариант поля, новая метка, новый товар, новый адрес вебхука | Заводит администратор |
| «Подставить сумму по товарам» | `PATCH` с `amount` (Р2.4) |
| Пакетные запросы | По одному; лимит — 600 в минуту |
| Лиды | Лидами не пользуются |
