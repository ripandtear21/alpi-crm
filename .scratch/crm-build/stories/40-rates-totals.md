# Code story — crm-build 40: Валюты проекта, часть 3 — курс, итоги и добавление валюты

Kind: pr · Epic: crm-build · Ticket: 40 · PR: - · Language: ru

## 1. Что было не так

Курс НБУ загружался только для EUR и USD, итог в гривнах считался по трём валютам, а сделка в любой другой валюте убирала его целиком. Поэтому добавить валюту в список проекта было нельзя: сервер отвечал отказом `CURRENCY_ADD_CLOSED`.
- Требование: [Что сделать](../issues/40-rates-totals.md#что-сделать)

## 2. Таблица курсов принимает любую валюту

Code: `packages/db/migrations/0098_exchange_rate_currencies.ts:17-24` · key lines: 18, 22
```ts
export async function up(db: Kysely<unknown>): Promise<void> {
  await replaceCheck(db, sql`currency ~ '^[A-Z]{3}$' and currency <> 'UAH'`)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`delete from exchange_rate where currency not in ('EUR', 'USD')`.execute(db)
  await replaceCheck(db, sql`currency in ('EUR', 'USD')`)
}
```
- Что делает: меняет одну проверку: код из трёх больших букв, кроме UAH. Откат стирает курсы остальных валют и возвращает прежнюю проверку.
- Почему здесь: таблица `exchange_rate` названа в тикете. Гривна не хранится: её курс всегда 1.
- Без него: курс PLN база не приняла бы. Если не стирать курсы при откате, прежняя проверка на них упала бы.
- Требование: [Done when](../issues/40-rates-totals.md#done-when)
- Риски и пробелы test-ов: полный объём, выдуманная база: вперёд 42 мс, назад 26 мс, ожидания 1–2 мс (прогон 51804807406, код `6c7d2209`). Настоящая база не обновлялась.

## 3. Курсы остальных валют: отказ по одной не мешает другим

Code: `apps/api/src/rates/load.ts:79-94` · key lines: 80, 82, 85, 93
```ts
  const others = await otherCurrencies(db)
  const rated = others.filter((code) => lastByCurrency.has(code))
  const never = others.filter((code) => !lastByCurrency.has(code))
  for (const currency of [...rated, ...never]) {
    const after = lastByCurrency.get(currency)
    if (after !== undefined && after >= tomorrow) continue
    await attempt(async () => {
      const day = after === undefined ? today : tomorrow
      const latest = await fetchLatestRate(currency, day, request, after)
      if (latest !== null) await saveLatestRate(db, latest, request, after)
    })
  }

  // Первая ошибка: отказ по EUR или USD виден раньше остальных.
  if (failures.length > 0) throw failures[0]
}
```
- Что делает: после EUR и USD проходит по валютам из списков всех проектов: первыми те, чей курс уже был. Отказ НБУ по одной валюте запоминается, и задача падает в конце. НБУ не ответил вовсе — падает сразу.
- Почему здесь: EUR и USD загружаются прежним способом и раньше остальных: тикет запрещает менять их загрузку.
- Без него: одна валюта с отказом останавливала бы загрузку всех следующих.
- Требование: [Что не менять](../issues/40-rates-totals.md#что-не-менять)
- Риски и пробелы test-ов: НБУ в тестах поддельный (`apps/api/src/rates/rates.test.ts`). К настоящему НБУ из прогонов не обращались.

## 4. Первый курс сохраняется вместе с предыдущим

Code: `apps/api/src/rates/load.ts:102-111` · key lines: 108, 109, 110
```ts
export async function saveLatestRate(
  db: Kysely<Database>,
  latest: NbuRate,
  request: FetchNbuRatesOptions,
  after: IsoDate = '',
): Promise<void> {
  const day = addDays(latest.rateDate, -1)
  const earlier = day > after ? await fetchLatestRate(latest.currency, day, request, after) : null
  await saveRates(db, earlier ? [latest, earlier] : [latest])
}
```
- Что делает: если между новым и последним сохранённым курсом есть пропуск, спрашивает у НБУ и предыдущий курс. Оба пишутся одной командой.
- Почему здесь: итог ищет курс на «сегодня» проекта. НБУ публикует курс на завтра, а западнее Киева «сегодня» бывает ещё вчерашним.
- Без него: сразу после добавления валюты или после простоя сервера итог стоял бы «без курсу» или шёл бы по курсу до простоя.
- Требование: [Результат](../issues/40-rates-totals.md#результат)
- Риски и пробелы test-ов: если при добавлении валюты сорвался только второй запрос, ответ всё равно «опубликован», а сумма до следующей загрузки стоит «без курсу».

## 5. НБУ спрашивают после фиксации, не дольше 5 секунд

Code: `apps/api/src/currencies/rate-check.ts:42-63` · key lines: 43, 47, 50, 58
```ts
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), timeoutMs)
  try {
    const request = { fetch, signal: stop.signal }
    const rate = await fetchLatestRate(currency, todayIn(NBU_TIMEZONE), request)
    if (rate === null) return 'not_published'
    if (!RATE_CURRENCIES.some((known) => known === currency)) {
      // Не сохранился — курс загрузит ближайшая задача rates-nbu.
      await saveLatestRate(db, rate, request).catch((error: unknown) => {
        console.warn(`Курс ${currency} не сохранён при добавлении валюты`, error)
      })
    }
    return 'published'
  } catch (error) {
    // NbuError: валюта, дата и код ответа — данных проекта в ней нет.
    console.warn(error instanceof Error ? error.message : 'НБУ недоступен')
    return 'unavailable'
  } finally {
    clearTimeout(timer)
    // Одна дата не ответила — остальные запросы больше не нужны.
    stop.abort()
  }
```
- Что делает: возвращает одно из трёх: курс опубликован, НБУ его не публикует, НБУ не ответил. Найденный курс сохраняет. Ошибок не бросает.
- Почему здесь: слой стоит до `projectContext` (`apps/api/src/app.ts`), поэтому транзакция проекта и её подключение к базе уже закрыты.
- Без него: медленный НБУ держал бы подключение и блокировку списка валют, а его отказ отменял бы добавление.
- Требование: [Что сделать](../issues/40-rates-totals.md#что-сделать)
- Риски и пробелы test-ов: на незнакомый код НБУ отвечает так же, как на валюту без курса, поэтому опечатку CRM не отличает. Предупреждение просит проверить код.

## 6. Добавление валюты без дублей

Code: `apps/api/src/currencies/currencies.ts:124-149` · key lines: 124, 135, 140, 148
```ts
  await lockCurrencies(db, projectId)
  // Сначала вставка, а не чтение: список, прочитанный блокировкой, строки соседа ещё не видел.
  const added = await db
    .insertInto('project_currency')
    .values({
      project_id: projectId,
      code,
      position: sql<number>`(
        select coalesce(max(position), 0) + 1 from project_currency where project_id = ${projectId}
      )`,
    })
    .onConflict((oc) => oc.columns(['project_id', 'code']).doNothing())
    .returning(COLUMNS)
    .executeTakeFirst()
  if (added) {
    await note(c, 'currency.created', { name: code }, code)
    return answer(added, 'added')
  }
  const own = await db
    .selectFrom('project_currency')
    .select(COLUMNS)
    .where('project_id', '=', projectId)
    .where('code', '=', code)
    .executeTakeFirstOrThrow()
  if (own.archived_at === null) return answer(own, 'exists')
  const restored = await db
```
- Что делает: запирает список, пробует вставить валюту. Она уже есть — отвечает `exists`, в архиве — возвращает её на прежнее место (`restored`).
- Почему здесь: сначала вставка, а не чтение: список, прочитанный при блокировке, ещё не видит строку, которую только что добавил сосед.
- Без него: второе из двух одновременных добавлений получило бы ошибку базы вместо понятного ответа.
- Требование: [Что сделать](../issues/40-rates-totals.md#что-сделать)
- Риски и пробелы test-ов: код проверяется только по виду — три большие буквы; есть ли он в ISO 4217, не проверяется.

## 7. Итог в гривнах и отметка о том, что в него не вошло

Code: `apps/api/src/deals/board.ts:1277-1288` · key lines: 1281, 1282, 1285, 1288
```ts
  const unrated: CurrencySums = {}
  for (const [currency, sum] of sums) {
    const amount = scaled(sum, 2)
    const rate = known.get(currency)?.rate
    if (rate !== undefined) total += amount * BigInt(Math.round(rate * 1e6))
    else if (amount !== 0n) unrated[currency] = Number(sum)
  }
  const partial = Object.keys(unrated).length > 0
  if (partial && total === 0n) return { unrated }
  const half = total < 0n ? -MICRO / 2n : MICRO / 2n
  const totalUah = Number((total + half) / MICRO) / 100
  return { totalUah, ...(partial ? { unrated } : {}) }
```
- Что делает: складывает суммы валют, у которых курс есть. Остальные ненулевые кладёт в `unrated`. Денег с курсом нет, а без курса есть — `totalUah` не отдаёт.
- Почему здесь: функция названа в тикете. Её используют и колонки канбана, и строка итогов списка, поэтому сумма у них одна.
- Без него: сделка в новой валюте спрятала бы весь итог, как раньше, или молча выпала бы из него.
- Требование: [Что сделать](../issues/40-rates-totals.md#что-сделать)
- Риски и пробелы test-ов: нет курса EUR или USD — нет и `unrated`: прежнее поведение, «курс НБУ недоступний». Поломки формулы и отметки роняют `apps/api/src/deals/board.test.ts`.

## 8. Одна и та же отметка в списке и на канбане

Code: `apps/web/src/routes/deals/list/uah-total.tsx:80-88` · key lines: 83, 85
```tsx
export function UnratedSums({ unrated }: { unrated: Sums }) {
  const { t } = useTranslation('deals')
  const format = useFormat()
  return Object.entries(unrated).map(([currency, amount]) => (
    <span key={currency} className="uah-total__unrated">
      {t('totals.unrated', { amount: format.formatMoney(amount ?? 0, currency) })}
    </span>
  ))
}
```
- Что делает: строка «без курсу: 1 200 PLN» на каждую валюту без курса.
- Почему здесь: этот же компонент ставит в шапку колонки `kanban-page.tsx`.
- Без него: неполный итог выглядел бы как полный.
- Требование: [Что сделать](../issues/40-rates-totals.md#что-сделать)
- Риски и пробелы test-ов: шапка колонки с отметками выше остальных. Снимки: `.scratch/crm-build/evidence/40-kanban-*` и `40-list-end-*`.

## 9. Дробная часть видна у любой валюты

Code: `apps/web/src/format/format.ts:214-227` · key lines: 221, 224
```ts
    formatMoney(amount, currency) {
      return tidy(
        new Intl.NumberFormat(locale, {
          style: 'currency',
          currency,
          // «€», «₴», «$», а не «EUR»: так короче и привычнее. Остальные — кодом: короткий значок у
          // канадского и австралийского доллара тоже «$», у юаня и иены — «¥».
          currencyDisplay: SYMBOLS.has(currency) ? 'narrowSymbol' : 'code',
          // Целые суммы — без «,00». Дробные — всегда с двумя знаками, как их хранит база: иначе у
          // валюты без дробной части (JPY) 150,50 стояло бы как 151 (тикет crm-build/40).
          minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
        }).format(amount),
      )
    },
```
- Что делает: целая сумма — без «,00», дробная — всегда с двумя знаками. Значком пишутся только EUR, UAH и USD, остальные — кодом.
- Почему здесь: база хранит копейки у любой валюты, а стандартная запись JPY их отбрасывает.
- Без него: 150,50 JPY стояло бы на экране как 151.
- Требование: [Что сделать](../issues/40-rates-totals.md#что-сделать)
- Риски и пробелы test-ов: показ EUR, UAH и USD не изменился (`apps/web/src/format/format.test.ts`).

## 10. Деньги Pipedrive, которые ждали валюту

Code: `apps/api/src/pipedrive-sync/deals.ts:633-652` · key lines: 633, 636, 643, 644, 651
```ts
  if (!waiting) return
  const listed = await projectCurrencies(trx, { lock: true, archivedUsable: true })
  if (!listed.has(pd.currency)) {
    issues.raise.push({ ...key, blocking: true })
    return
  }
  // Проблемы лидов до этого тикета — без версии: старая ли это версия, не узнать. Проблема почти всегда
  // не о начальной валюте (иначе — только если её, ни разу не использованную, удалили из списка), и
  // версия в начальной валюте её не закрывает: проблема ждёт правки лида в Pipedrive.
  if (waiting.source_time === null && isStarter(pd.currency)) return
  if (!(await moneyEdited(trx, row.id, pd.updatedAt))) {
    if (row.currency !== pd.currency && (await hasDealRow(trx, 'deal_product', row.id))) return
    await trx
      .updateTable('deal')
      .set({ amount: pd.amount, currency: pd.currency })
      .where('id', '=', row.id)
      .execute()
  }
  issues.resolve.push(key)
}
```
- Что делает: срабатывает, только если открыта проблема `UNKNOWN_CURRENCY`, а запись в CRM новее версии Pipedrive. Сумму не меняли — пишет сумму и валюту Pipedrive. Меняли — оставляет как есть. В обоих случаях закрывает проблему.
- Почему здесь: время записи двигает и то, что денег не касалось, например заметка. Поэтому решает история полей.
- Без него: валюту добавили, а сделка, где человек сменил название, осталась бы со старой суммой и открытой проблемой. Или сверка стёрла бы сумму, которую поставил человек.
- Требование: [Что сделать](../issues/40-rates-totals.md#что-сделать)
- Риски и пробелы test-ов: у сделки есть строки товаров, а валюта другая — деньги прежние, проблема открыта. Проверено на поддельном Pipedrive (`waiting-money.test.ts`, `reconcile.test.ts`). Лиды с проблемой, записанной до обновления, — в границах тикета.

## 11. То же правило для лида

Code: `apps/api/src/pipedrive-sync/leads.ts:428-432` · key lines: 429, 431
```ts
  if (row && !isNewer(pd.updatedAt, row.updated_at) && !returns) {
    if (!sameTime(pd.updatedAt, row.updated_at)) {
      const money = { ...pd, currency: pd.currency ?? row.currency }
      await writeWaitingMoney(trx, row, money, key(UNKNOWN_CURRENCY), issues)
    }
```
- Что делает: лид с версией старше записи в CRM отдаёт свои деньги той же функции, что и сделка. Валюты у лида нет — берётся нынешняя.
- Почему здесь: правило должно быть одним; в `upsertLead` проблема лида теперь помнит версию Pipedrive, как у сделки.
- Без него: лид, который правили в CRM, остался бы с открытой проблемой и после добавления валюты.
- Требование: [Что сделать](../issues/40-rates-totals.md#что-сделать)
- Риски и пробелы test-ов: версию теперь помнят и другие проблемы лида, `NO_CONTACT` и `PENDING_LINK`: более старая версия их не закрывает.

## 12. Что сознательно не меняли

- Источник курса, время загрузки и окно в 30 дней для EUR и USD.
- Ответы API для EUR, UAH и USD: новое поле `unrated` появляется, только когда есть деньги в валюте без курса.
- Суммы в отчёте сверки, выгрузку, вебхуки и внешний API: они отдают сумму и валюту, а в гривны не пересчитывают.

## 13. Как проверено

- Локально ничего не запускали: так сказано в поручении. Всё шло на GitHub, на ветках `bench/crm-build-40*`; в main их не вливают.
- Прогон [51806103637](https://github.com/ripandtear21/alpi-crm/actions/runs/51806103637), код `bb825254`: формат, типы, снимки и 82 намеренные поломки из 82 зелёные, полный набор тестов тоже зелёный.
- Полный объём в том же прогоне, 221 000 сделок: 874 и дважды по 70 ответов API без отличий, миграция вперёд 66 мс и назад 56 мс, скорость 2098 → 2079 мс. Задание красное из-за одной строки: после массового перевода 30 тысяч сделок в PLN и JPY список медленнее, 243 → 357 мс.
- Причина — массовая правка строк, а не код тикета. Отдельный замер, прогон [51806953283](https://github.com/ripandtear21/alpi-crm/actions/runs/51806953283), зелёный: main после такой же правки в USD замедляется сам, 193 → 247 мс, потому что PostgreSQL переходит с индекса на чтение всей таблицы. При равных условиях main и тикет — 1532 → 1552 мс.
- После прогона 51806103637 изменены комментарий в `deals.ts` и экран валют: после добавления он прокручивает к сообщению. Прогон [51807623577](https://github.com/ripandtear21/alpi-crm/actions/runs/51807623577): типы, тесты web, поломки экрана и снимки зелёные; формат красный, перенос строк исправлен после него.

## Проверить себя

1. В колонке канбана только сделки в PLN, курса PLN нет. Почему ответ не содержит `totalUah: 0`?
   - Ответ: ноль гривен был бы неправдой, деньги в колонке есть. Приходит только `unrated`, и экран показывает «без курсу».
   - Строки: `apps/api/src/deals/board.ts:1284-1285`
2. Сделку в PLN загрузка пропустила, потом в CRM у неё сменили название. PLN добавили в список. Что сделает ночная сверка?
   - Ответ: запишет сумму и валюту Pipedrive и закроет проблему, новое название останется. Историю денег никто не менял, а название к ним не относится.
   - Строки: `apps/api/src/pipedrive-sync/deals.ts:643-651`
3. НБУ отвечает 20 секунд. Добавится ли валюта и что увидит человек?
   - Ответ: добавится, она записана до запроса к НБУ. Через 5 секунд проверка прервётся, и экран скажет, что НБУ не ответил.
   - Строки: `apps/api/src/currencies/rate-check.ts:42-58`

## 14. Что нашёл review и что осталось

> VERIFIED
>
> Act on: none
> Consider: none
> Noted: подтверждённая человеком прежняя сумма не считается правкой; у слитой в CRM сделки сумма пишется в скрытую копию; деньги своего поля сделки, пропущенные из-за незнакомой валюты, ждут правки в Pipedrive или повторной загрузки (docs/setup/pipedrive-sync.md); задание полного объёма красное из-за следа массовой правки, причина подтверждена контрольным замером 51806953283.
> Dismissed: двойной счёт, чужие проекты, одновременное добавление, миграция 0098, показ EUR, UAH и USD — проверены, ошибок нет.
>
> Review depth: max — риск тикета, scale 2026-12
> Review tokens: 1095402
