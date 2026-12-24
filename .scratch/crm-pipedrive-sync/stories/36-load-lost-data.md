# Code story — crm-pipedrive-sync 36: Загрузка: товары, участники, поля, ссылки Drive и длинные заметки

Kind: pr · Epic: crm-pipedrive-sync · Ticket: 36 · PR: - · Language: ru

## 1. Что было не так

В CRM появилось место для скидок, участников сделки, должности и дня рождения контакта, места встречи, файлов-ссылок и длинных заметок. Загрузка об этом не знала: одно прятала в служебную таблицу, другое не читала вовсе, а количество товара округляла вверх.
- Требование: [Что сделать](../issues/36-load-lost-data.md#что-сделать)

## 2. Скидка строки товара

Code: `apps/api/src/pipedrive-sync/deal-products.ts:177-195` · key lines: 189, 192
```ts
  const discountType = DISCOUNT_TYPES.find((type) => type === (pd.discount_type ?? 'percentage'))
  const discount =
    discountType === 'amount'
      ? within(pd.discount ?? 0, MAX_AMOUNT, 2)
      : within(pd.discount ?? 0, 100, LINE_PERCENT_DECIMALS)
  let terms: { discount: number; discountType: DiscountType } = {
    discount: 0,
    discountType: 'percentage',
  }
  if (pd.discount) {
    const own = discountType && discount !== null ? { discount, discountType } : null
    // Скидка больше самой строки (в том числе у цены, которую CRM не хранит) суммы не имеет.
    const fits = own && discountFits({ quantity, unitPrice, ...own })
    if (fits) terms = own
    if (!fits || own.discount !== pd.discount) {
      unmapped.discount = pd.discount
      unmapped.discount_type = pd.discount_type ?? null
    }
  }
```

- Что делает: читает скидку Pipedrive: процент или сумму. Скидка, которую CRM не примет или с которой строка ушла бы в минус, в строку не пишется, а остаётся в служебной таблице. Туда же идёт исходное число, если его пришлось округлить.
- Почему здесь: файл назван в тикете; помещается ли скидка, решает общая `discountFits`, та же, что у ручного ввода.
- Без него: строка показывала бы цену до скидки, и сумма товаров не сходилась бы с суммой сделки.
- Требование: [Что сделать, п. 1](../issues/36-load-lost-data.md#что-сделать)
- Риски и пробелы test-ов: тесты: процент, сумма, налог двух видов, 2,5 штуки, примечание, смена одной скидки, смена товара. Настоящих строк Pipedrive не видели.

## 3. Сумма строки сверяется с Pipedrive

Code: `apps/api/src/pipedrive-sync/deal-products.ts:272-287` · key lines: 274, 279, 283
```ts
export function checkLineSum(
  raw: unknown,
  rule: AmountDiscountRule = AMOUNT_DISCOUNT_RULE,
): LineSumCheck | null {
  const sum = (raw as { sum?: unknown } | null)?.sum
  if (typeof sum !== 'number') return null
  const line = toDealProduct(raw)
  const cents = sumDiff(line, sum, rule)
  if (cents === null) return { cents, hint: null }
  const other = rule === 'line' ? 'unit' : 'line'
  if (line.discountType === 'amount' && sumDiff(line, sum, other) === null) {
    return { cents, hint: 'discount' }
  }
  const untaxed = sumDiff({ ...line, taxMethod: 'none' }, sum, rule) === null
  return { cents, hint: untaxed ? 'tax' : null }
}
```

- Что делает: считает сумму строки так, как её покажет CRM, и сравнивает с полем `sum`. Не сошлась — проверяет, сошлась бы она по другому правилу скидки или без налога, и подсказывает это отчёту. Само сравнение — в `sumDiff`: им же пользуется пробный прогон.
- Почему здесь: формулы `sum` в документации Pipedrive нет. Правило одно, `AMOUNT_DISCOUNT_RULE` из общего пакета; сверка берёт его оттуда, а не заводит своё.
- Без него: если Pipedrive снимает скидку с каждой единицы, а не со всей строки, ошибку в деньгах никто бы не заметил.
- Требование: [Что сделать, п. 1](../issues/36-load-lost-data.md#что-сделать)
- Риски и пробелы test-ов: тесты проходят оба правила: отчёт показывает расхождение, если верно другое. Какое верно, скажет только настоящий Pipedrive.

## 4. У каких сделок спрашивать участников

Code: `apps/api/src/pipedrive-sync/deal-participants.ts:83-94` · key lines: 90, 92
```ts
export function participantsAsk(
  raw: unknown,
  routes: ReadonlyMap<number, string>,
): DealParticipants | null {
  const deal = dealSchema.safeParse(raw).data
  if (!deal || deal.is_deleted === true || deal.status === 'deleted') return null
  const { id, person_id, pipeline_id } = deal
  if (!routes.has(pipeline_id ?? 0)) return null
  const count = deal.participants_count ?? null
  const asked = count === null || count > (person_id === null ? 0 : 1)
  return { id, person_id, pipeline_id, asked, participants: [] }
}
```

- Что делает: решает по числу участников в самой сделке. Один участник — это основной контакт, запрос не нужен. Числа нет — запрос нужен. Воронка без маршрута — сделки в CRM не будет, спрашивать незачем.
- Почему здесь: участников Pipedrive отдаёт отдельным запросом на сделку, 10 единиц лимита. Одно правило на загрузку, опрос и сверку.
- Без него: загрузка спрашивала бы все 220 тыс. сделок: 2,2 млн единиц и больше шести часов.
- Требование: [Что сделать, п. 3](../issues/36-load-lost-data.md#что-сделать)
- Риски и пробелы test-ов: тесты: один участник (запроса нет), трое, числа нет, сделка без основного контакта, воронка без маршрута. Сколько таких сделок на самом деле, скажет пробный прогон.

## 5. Ответы сразу ложатся в архив

Code: `apps/api/src/pipedrive-sync/load.ts:1015-1026` · key lines: 1016, 1021, 1024
```ts
    for await (const record of absent()) {
      gathered.push(await askParticipants(options.client, record))
      if (record.asked) {
        now += 1
        asked += 1
      }
      if (asked === step || gathered.length === step * 2) await flush()
    }
  } catch (error) {
    if (gathered.length > 0) await flush()
    throw error
  }
```

- Что делает: дописывает ответы в список архива частями, а при ошибке сохраняет и то, что успела спросить.
- Почему здесь: это единственный список, который выгружается часами; остальные читаются страницами.
- Без него: обрыв на пятом часу заставил бы начать сначала и ещё раз потратить дневной лимит.
- Требование: [Что сделать, п. 3 и 9](../issues/36-load-lost-data.md#что-сделать)
- Риски и пробелы test-ов: тест обрывает выгрузку отказом по лимиту: продолжение спрашивает только остаток. Память держит тест `load-memory.test.ts`. Ошибка Pipedrive посреди выгрузки загрузку останавливает.

## 6. Убирается только своё

Code: `apps/api/src/pipedrive-sync/deal-participants.ts:366-376` · key lines: 366, 369, 375
```ts
  const extra = rows.filter((row) => !wanted.has(row.contact_id)).map((row) => row.id)
  if (extra.length > 0) {
    const links = await trx
      .selectFrom('external_link')
      .select('entity_id')
      .where('entity_type', '=', PARTICIPANT_ENTITY)
      .where('source', '=', PIPEDRIVE_SOURCE)
      .where('entity_id', 'in', extra)
      .execute()
    plan.remove = [...new Set(links.map((link) => link.entity_id))]
  }
```

- Что делает: находит участников, которых в Pipedrive нет, и оставляет на удаление лишь тех, кого завела сама синхронизация.
- Почему здесь: своё от чужого отличает ссылка на запись Pipedrive: у добавленного вручную её нет.
- Без него: ночная сверка удаляла бы участников, которых добавил менеджер.
- Требование: [Что сделать, п. 3](../issues/36-load-lost-data.md#что-сделать)
- Риски и пробелы test-ов: тест: убранный в Pipedrive уходит, добавленный вручную остаётся.

## 7. Убранного человеком не возвращаем

Code: `apps/api/src/pipedrive-sync/deal-participants.ts:399-413` · key lines: 401, 412
```ts
async function removedByHand(trx: Transaction<Database>, dealId: string): Promise<Set<string>> {
  const { rows } = await sql<{ contact: string; stays: boolean }>`
    select distinct on (contact) contact, stays from (
      select c.occurred_at, c.id, b.value ->> 'contactId' as contact,
        exists (
          select 1 from jsonb_array_elements(c.after) a where a.value -> 'contactId' = b.value -> 'contactId'
        ) as stays
      from change_log c, jsonb_array_elements(c.before) b
      where c.entity_type = 'deal' and c.entity_id = ${dealId}::uuid and c.field = 'participants'
        and jsonb_typeof(c.before) = 'array' and jsonb_typeof(c.after) = 'array'
    ) change
    order by contact, occurred_at desc, id desc
  `.execute(trx)
  return new Set(rows.filter((row) => !row.stays).map((row) => row.contact))
}
```

- Что делает: по журналу сделки находит контакты, которых менеджер убрал из участников и не вернул.
- Почему здесь: синхронизация в журнал не пишет, поэтому запись там — правка человека.
- Без него: убранный участник возвращался бы при каждой сверке.
- Требование: [Что сделать, п. 8](../issues/36-load-lost-data.md#что-сделать)
- Риски и пробелы test-ов: есть тест. Тикет называет это правило для полей; к участникам его применил исполнитель.

## 8. День рождения, метки и мессенджеры контакта

Code: `apps/api/src/pipedrive-sync/contacts.ts:307-317` · key lines: 308, 309, 313, 316
```ts
  const day = typeof pd.birthday === 'string' ? pd.birthday.trim() : pd.birthday
  const birthday = typeof day === 'string' ? calendarDate(day) : null
  if (day && birthday === null) unmapped.birthday = pd.birthday
  const labelIds: unknown[] = Array.isArray(pd.label_ids) ? [...new Set(pd.label_ids)] : []
  const names = labelIds.map((id) => labels.get(Number(id))?.trim() ?? '')
  // Метка без названия в справочнике: номер ждёт его (PENDING_LABEL) и показан не будет.
  const unnamed = labelIds.filter((_, i) => names[i] === '')
  if (unnamed.length > 0) unmapped.label_ids = unnamed
  const named = names.filter((name) => name !== '')
  const messengers = toMessengers(pd.im)
  return {
```

- Что делает: проверяет дату, заменяет номера меток названиями, собирает мессенджеры. Неверная дата и метка без названия остаются в служебной таблице; у такой метки открывается проблема, и ночная сверка допишет название.
- Почему здесь: раздел пишется в том виде, который читает блок «З Pipedrive» карточки контакта.
- Без него: метки в карточке были бы номерами, а одна неверная дата оставила бы контакт незаписанным.
- Требование: [Что сделать, п. 4](../issues/36-load-lost-data.md#что-сделать)
- Риски и пробелы test-ов: тест читает записанное тем же кодом, что и карточка. Приходят ли эти поля, зависит от настройки синхронизации контактов в аккаунте Pipedrive.

## 9. Порядок копий контакта

Code: `apps/api/src/pipedrive-sync/contacts.ts:579-587` · key lines: 581, 582
```ts
  const main = targets.size > 1 ? await defaultProject() : null
  const rank = (projectId: string) => {
    if (own.size > 0 && !own.has(projectId)) return 2
    return projectId === main ? 0 : 1
  }
  return [...targets]
    .map(([projectId, addOwnerMember]) => ({ projectId, addOwnerMember }))
    .sort((a, b) => rank(a.projectId) - rank(b.projectId) || (a.projectId < b.projectId ? -1 : 1))
}
```

- Что делает: первой пишет копию в том проекте, куда попадут задачи и заметки контакта, потом остальные.
- Почему здесь: копии пишутся по одной, каждая своей транзакцией; между ними загрузку может прервать обрыв.
- Без него: после обрыва команда, пишущая одни задачи, положила бы задачу в единственный проект, где контакт уже есть, а следующая загрузка перенесла бы её, оставив копию в корзине.
- Требование: [Что сделать, п. 9](../issues/36-load-lost-data.md#что-сделать)
- Риски и пробелы test-ов: случай был и раньше, его нашёл перебор обрывов; порядок закрепляет отдельный тест.

## 10. Ссылка на внешний файл

Code: `apps/api/src/pipedrive-sync/files.ts:208-218` · key lines: 213, 216
```ts
function externalLink(
  remote: string,
  url: string | null | undefined,
  remoteId: string | null | undefined,
): string | null {
  const href = readExternalUrl(url)
  if (href !== undefined && !/(^|\.)pipedrive\.com$/.test(new URL(href).hostname)) return href
  return remote.startsWith('google') && /^[\w-]{1,200}$/.test(remoteId ?? '')
    ? `https://drive.google.com/open?id=${remoteId}`
    : null
}
```

- Что делает: проверяет адрес общим правилом CRM. Адрес самого Pipedrive без токена не откроется, поэтому для Google Drive ссылка строится по номеру файла.
- Почему здесь: файл назван в тикете; прежняя проверка адреса здесь заменена общей.
- Без него: менеджер видел бы ссылку, которая не открывается.
- Требование: [Что сделать, п. 6](../issues/36-load-lost-data.md#что-сделать)
- Риски и пробелы test-ов: тесты: Google Drive, чужое хранилище, `http`, адрес Pipedrive без номера. Вид номера взят из описания API.

## 11. Кого ночная сверка спрашивает заново

Code: `apps/api/src/pipedrive-sync/reconcile.ts:272-280` · key lines: 275, 276
```ts
    // Ссылка могла пережить запись (очистка корзины): копии нет — нет и времени.
    const times = found.flatMap((c) => (c.updatedAt ? [c.updatedAt.getTime()] : []))
    const time = updateTime(raw)
    const changed = time !== null && isNewer(time, new Date(Math.max(...times)))
    if (issues.has(id) || times.length === 0 || changed) {
      stale.push(raw)
      continue
    }
    const live = found.filter((c) => c.live)
```

- Что делает: выбирает сделки, чьих участников спросить обязательно: открыта проблема, копии в CRM нет или версия Pipedrive новее самой новой копии.
- Почему здесь: запрос стоит 10 единиц лимита. Копия новее Pipedrive значит, что её правил человек; копия в корзине — тоже копия.
- Без него: сделки, которые человек правил или убрал в корзину, спрашивались бы каждую ночь, и их становилось бы только больше.
- Требование: [Что сделать, п. 3](../issues/36-load-lost-data.md#что-сделать)
- Риски и пробелы test-ов: тест правит одну сделку, другую убирает в корзину: вторая сверка не спрашивает ни одной. Участников, сменённых без правки сделки, находит случайная выборка, до 500 за ночь.

## 12. Проблемы сделки, которой больше нет

Code: `apps/api/src/pipedrive-sync/reconcile.ts:376-382` · key lines: 378, 381
```ts
  // Сделка с открытой проблемой, которой нет ни в списке, ни среди живых копий (в CRM её так и не
  // записали или убрали в корзину): удалённую и слитую перечитывание узнаёт и закрывает её проблемы.
  const waiting = new Set(entity === 'deal' ? await dealIssueIds(opts.db, issues) : [])
  for (const id of [...pd.keys(), ...gone]) waiting.delete(id)
  for (const id of waiting) {
    await oneRecord(failed, entity, id, () => refreshRecord(opts, ctx, entity, id))
  }
```

- Что делает: перечитывает по номеру сделки с открытой проблемой, которых нет в списке Pipedrive. Удалена или слита — проблемы закрывает обычное удаление или объединение.
- Почему здесь: день перехода требует, чтобы блокирующих проблем не осталось, а сделку, не записанную в CRM, по копиям не найти.
- Без него: проблема удалённой сделки висела бы всегда.
- Требование: [Что сделать, п. 9](../issues/36-load-lost-data.md#что-сделать)
- Риски и пробелы test-ов: тест: сделка удалена, слита, исчезла, исчезла не записанной. По одному запросу на сделку с проблемой.

## 13. Таблица, которую вырезала прежняя загрузка

Code: `apps/api/src/pipedrive-sync/notes.ts:546-554` · key lines: 552
```ts
async function lostTable(
  trx: Transaction<Database>,
  projectId: string,
  pd: PdNote,
  row: NoteRow,
): Promise<boolean> {
  if (!/<table/i.test(pd.content) || row.text.includes('<table')) return false
  return (await noteText(trx, projectId, pd.content)).text?.includes('<table') ?? false
}
```

- Что делает: замечает заметку, у которой в Pipedrive таблица есть, а в CRM её вырезали. Такую заметку загрузка переписывает, хотя версия та же.
- Почему здесь: обычная запись ту же версию пропускает, а новой Pipedrive может не прислать никогда.
- Без него: в пробной базе заметки остались бы без таблиц.
- Требование: [Что сделать, п. 7 и 8](../issues/36-load-lost-data.md#что-сделать)
- Риски и пробелы test-ов: тест: таблица вернулась, повтор ничего не меняет.

## 14. Что сознательно не меняли

- Миграций нет, API и экраны прежние. Событий и строк журнала загрузка не создаёт.
- Сумма сделки — из Pipedrive: товары её не меняют.
- Пакеты и бронь из полей сделки пишутся по прежним правилам. «Тип закриття» остаётся обычным полем.
- Важность задачи сделана в crm-pipedrive-sync/38, второй раз не делалась.
- Предел перебора обрывов — 360 точек, как был; точек 358.

## 15. Как проверено

- `pnpm vitest run` по изменённым файлам модуля `pipedrive-sync` — код 0; остальные — в CI.
- Перебор обрывов, все двадцать файлов: до доработки по ревью — код 0, после неё — в CI.
- `pnpm lint` и `pnpm typecheck` — код 0.

## Проверить себя

1. Почему список участников в архиве хранит строку и для сделки, у которой их не спрашивали?
   - Ответ: По нему видно, что сделка пройдена. Продолжение после обрыва спрашивает только те, которых в списке нет.
   - Строки: `apps/api/src/pipedrive-sync/load.ts:1015-1026`
2. Менеджер добавил в CRM участника, а потом того же человека добавили и убрали в Pipedrive. Что будет в CRM?
   - Ответ: Участник останется. Ссылки на Pipedrive у его строки нет, поэтому синхронизация её не удаляет.
   - Строки: `apps/api/src/pipedrive-sync/deal-participants.ts:366-376`
3. Отчёт говорит, что у многих строк сумма сошлась бы по другому правилу скидки. Что это значит?
   - Ответ: Pipedrive, видимо, снимает скидку суммой с каждой единицы. Менять надо одну общую константу, а не сверку: сверка берёт правило оттуда же.
   - Строки: `apps/api/src/pipedrive-sync/deal-products.ts:272-287`

## 16. Что нашёл review и что осталось

> VERIFIED
>
> Узкая перепроверка исправлений после 1c539ab7: все пункты списка сделаны, новых ошибок нет.
>
> Act on: none
> CI: прогон 51561406062 на 9b14cb27 — зелёный.
>
> Could not verify: входит ли основной контакт в `participants_count` и сдвигает ли правка участников `update_time` — покажет настоящий Pipedrive
> Consider: тест «сделка, убранная синхронизацией и вернувшаяся в Pipedrive, получает участников и товары» — crm-pipedrive-sync/37
> Noted: none
> Dismissed: none
> Review depth: low — узкая перепроверка, scale 2026-12
> Review tokens: 260478
