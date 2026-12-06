# Code story — crm-pipedrive-look 40: Формат дат через модуль: настройки и остальное, тест-запрет прямых Intl вне модуля

Kind: pr · Epic: crm-pipedrive-look · Ticket: 40 · PR: - · Language: ru

## 1. Что было не так

Тикет 04 сделал модуль формата `apps/web/src/format/` и личные настройки `dmy`/`us` и `24h`/`12h`. Тикеты 05 и 39 перевели на него сделки, списки, задачи и календарь. Остальные экраны — колокольчик, список слияний, корзина, ключи API, журнал, «Джерела», окно отката, поля, вебхуки, окно слияния дублей — писали даты сами: `new Intl.DateTimeFormat(i18n.language, …)` или `toLocaleDateString`. С настройкой `us`/`12h` они оставались «20.11.26, 15:13». Ничто не мешало новому экрану снова написать дату мимо модуля.
- Требование: [Что сделать](../issues/40-format-settings-rest-rule.md#что-сделать)

## 2. Тест-запрет: поиск по исходникам

Code: `apps/web/src/format/no-direct-intl.test.ts:13-33` · key lines: 13, 21, 32
```ts
const DIRECT = /\bIntl\s*\.\s*(?:DateTimeFormat|NumberFormat)\b|\btoLocale(?:Date|Time)?String\b/

const SOURCE = /\.(?:[cm]?[jt]sx?)$/

/** Строки файла с прямым вызовом: «путь:строка: текст». */
function directCalls(file: string, text: string): string[] {
  return text
    .split('\n')
    .flatMap((line, index) => (DIRECT.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : []))
}

// Путь — строкой: глобальный URL в тестах от happy-dom, readdirSync его не принимает.
const formatDir = dirname(fileURLToPath(import.meta.url))
const srcDir = dirname(formatDir)
const repoDir = dirname(dirname(dirname(srcDir)))

function sourceFiles(): string[] {
  return readdirSync(srcDir, { recursive: true, encoding: 'utf8' })
    .map((name) => join(srcDir, name))
    .filter((path) => SOURCE.test(path) && !path.startsWith(formatDir + sep))
}
```
- Что делает: обходит все `.ts`/`.tsx` (и `.js`-варианты) в `apps/web/src`, кроме папки `format/`, и собирает строки с `Intl.DateTimeFormat`, `Intl.NumberFormat`, `toLocaleDateString`, `toLocaleTimeString`, `toLocaleString`. Тест сравнивает список с пустым: при нарушении в выводе Vitest видно «apps/web/src/…:строка: текст». Тесты (`*.test.*`) не исключены.
- Почему здесь: тикет просит тест-правило «рядом с `apps/web/src/format/`» и «поиск по исходникам»; исключать тесты он запрещает. Чтение файла с диска через `fileURLToPath(import.meta.url)` повторяет `apps/web/src/styles/tokens.test.ts`. Пути собираются через `node:path` (`join`, `sep`), поэтому исключение `format/` работает и с `\` в путях.
- Без него: следующий экран снова мог бы написать дату по языку интерфейса мимо личных настроек, и это заметили бы только глазами.
- Требование: [Что сделать](../issues/40-format-settings-rest-rule.md#что-сделать), п. 2; [Done when](../issues/40-format-settings-rest-rule.md#done-when), п. 1
- Риски и пробелы test-ов: поиск текстовый. Упоминание `Intl.DateTimeFormat` в комментарии тоже уронит тест, а вызов через `Intl['DateTimeFormat']` или псевдоним он не увидит. `Intl.RelativeTimeFormat` и `Intl.Collator` не запрещены: тикет называет только пять видов. Первый тест файла проверяет само регулярное выражение на всех пяти видах и на `toLocaleLowerCase`, второй — что обход дошёл до экранов (`notifications-bell.tsx` в списке).

## 3. Журналы — с секундами

Code: `apps/web/src/routes/settings/audit-page.tsx:414-417` · key lines: 416
```tsx
                  <td>
                    <time dateTime={entry.occurredAt}>
                      {format.formatDateTime(entry.occurredAt, { seconds: true })}
                    </time>
```
- Что делает: время записи журнала действий — `formatDateTime` модуля с секундами: «26.11.2026 15:13:07», с `us`/`12h` — «Nov 26, 2026, 3:13:07 PM». Дата «з …» в колонке «Що змінилося» — `formatDateTime` без секунд.
- Почему здесь: тикет называет `audit-page.tsx`. Прежний формат был `timeStyle: 'medium'`, то есть с секундами; у модуля для этого есть `{ seconds: true }`, и его описание называет журналы, где важен порядок событий одной минуты.
- Без него: две записи одной минуты в журнале выглядели бы одинаково по времени.
- Требование: [Что сделать](../issues/40-format-settings-rest-rule.md#что-сделать), п. 1
- Риски и пробелы test-ов: новые тесты `audit-page.test.tsx` проверяют обе настройки на записи, заданной по часам браузера (15:13:07), и мутант без секунд их роняет.

## 4. Тот же переход для «Джерел» и вебхуков

Code: `apps/web/src/routes/settings/intake-sources/intake-sources-format.ts:8-12` · key lines: 10, 11
```ts
/** `medium` — с секундами: журнал входящих, где важен порядок событий одной минуты. */
export function useDateFormat(timeStyle: 'short' | 'medium' = 'short') {
  const format = useFormat()
  return (value: string) => format.formatDateTime(value, { seconds: timeStyle === 'medium' })
}
```
- Что делает: хук даты «Джерел» оставил прежнюю сигнатуру, поэтому вызовы в `inbound-journal.tsx`, `inbound-replay.tsx` и `intake-sources-page.tsx` не меняются. `'medium'` значит с секундами. Такой же хук есть внутри `webhooks-page.tsx`.
- Почему здесь: тикет называет `intake-sources-format.ts` и `webhooks-page.tsx`. Сигнатуру не меняли, чтобы не трогать файлы, которых в списке тикета нет.
- Без него: даты источников и вебхуков оставались бы «20.11.26, 15:13» при любой настройке.
- Требование: [Что сделать](../issues/40-format-settings-rest-rule.md#что-сделать), п. 1
- Риски и пробелы test-ов: секунды проверяют шаблоном `\d{2}:\d{2}:\d{2}` в `intake-sources-page.test.tsx` (строка журнала входящих) и `webhooks-page.test.tsx` (строка журнала доставок). Время в подставных API считается от текущего момента, поэтому точная строка там не проверяется. Вид `us`/`12h` на этих экранах проверен только через модуль.

## 5. Календарный день из поля — без сдвига поясом

Code: `apps/web/src/routes/settings/webhooks/webhooks-page.tsx:751-752` · key lines: 752
```tsx
  // День `YYYY-MM-DD` из поля — календарный: модуль формата пишет его без сдвига поясом.
  const catchUpDate = catchUpDay === '' ? '' : format.formatDate(catchUpDay)
```
- Что делает: дата в подтверждении «наздогнати події з дати» — `formatDate` дня из поля: «21.11.2026», с `us` — «Nov 21, 2026». Раньше было `dateStyle: 'long'` («21 листопада 2026 р.»).
- Почему здесь: модуль читает строку `YYYY-MM-DD` как календарный день, без пояса. Прежний код достигал того же через `new Date(\`${catchUpDay}T00:00:00\`)`. У модуля нет вида «число месяц словом год» без дня недели, поэтому выбрана короткая запись; почему прежде был длинный вид, не записано.
- Без него: с `us` в подтверждении оставалась бы украинская запись дня.
- Требование: [Что сделать](../issues/40-format-settings-rest-rule.md#что-сделать), п. 1
- Риски и пробелы test-ов: тест «наздогнати» в `webhooks-page.test.tsx` проверяет, что подтверждение содержит выбранный день в виде «ДД.ММ.РРРР». Вид `us` здесь проверен только через модуль. Смена вида записана в «Результате» тикета.

## 6. Корзина: момент удаления и день окончательного удаления

Code: `apps/web/src/routes/settings/trash-page.tsx:207-211` · key lines: 209, 211
```tsx
                  <td>{item.title}</td>
                  {attached && <td>{item.record && <RecordLink record={item.record} />}</td>}
                  <td>{format.formatDateTime(item.deletedAt)}</td>
                  <td>{item.deletedByName ?? ''}</td>
                  <td>{format.formatDate(item.purgeAt)}</td>
```
- Что делает: «Видалено» — дата и время, «Остаточне видалення» — только дата, как и раньше (`dateStyle: 'short'` с временем и без). Колокольчик, ключи API, окно отката (`useFormatWhen`), список слияний, поля и окно слияния дублей переведены так же: `formatDateTime` там, где было время, `formatDate` там, где его не было.
- Почему здесь: тикет называет все эти файлы; разделение «с временем / без» повторяет прежний код.
- Без него: корзина с `us`/`12h` показывала бы «20.11.26, 15:13».
- Требование: [Done when](../issues/40-format-settings-rest-rule.md#done-when), п. 2 и 3
- Риски и пробелы test-ов: `lists.test.tsx` проверяет обе колонки с `dmy`/`24h` и `us`/`12h`, `notifications-bell.test.tsx` — время уведомления. Список слияний, ключи API, поля и окно дублей новых тестов вида не получили: их существующие тесты проходят, дата там проверяется только правилом и глазами.

## 7. Ожидание теста истории — через модуль

Code: `apps/web/src/routes/settings/history/history-page.test.tsx:216-221` · key lines: 218
```tsx
    // Кто и когда менял после операции: дата и время — модулем формата, dmy и 24h по умолчанию
    // (тикет crm-pipedrive-look/40), в поясе машины, как на экране.
    const laterAt = createFormat({ ...DEFAULT_FORMAT_SETTINGS, language: 'uk' }).formatDateTime(
      '2026-11-20T15:30:00.000Z',
    )
    expect(entry?.textContent).toContain(`(Олена, ${laterAt})`)
```
- Что делает: ожидание «(Олена, …)» в окне отката считается модулем: «20.11.2026 17:30» вместо прежнего «20.11.26, 17:30» (час зависит от пояса машины).
- Почему здесь: тест-правило не исключает тесты, и тикет велит им идти «через модуль или фиксированные строки».
- Без него: тест-правило падало бы на самом тесте, а ожидание расходилось бы с экраном.
- Требование: [Что сделать](../issues/40-format-settings-rest-rule.md#что-сделать), п. 2
- Риски и пробелы test-ов: это единственное изменённое ожидание прежних тестов; остальные экраны даты не проверяли.

## 8. Что сознательно не меняли

- `apps/web/src/format/**`: новых функций не понадобилось. Вид дат в трёх местах стал другим: год из двух цифр стал четырьмя, «20 лист. 2026 р.» в архиве полей и «20 листопада 2026 р.» в подтверждении вебхука стали «20.11.2026». Все изменения перечислены в «Результате» тикета.
- Сигнатуры `useDateFormat` («Джерела», вебхуки), `useFormatWhen` и `useDateText` не менялись: их вызовы в файлах вне списка тикета остались как были.
- Переводы не тронуты.

## 9. Как проверено

- `pnpm vitest run` по файлам `no-direct-intl.test.ts`, `notifications-bell.test.tsx`, `audit-page.test.tsx`, `lists.test.tsx`, `history-page.test.tsx`, `duplicates-page.test.tsx`, `api-keys-page.test.tsx`, `fields-page.test.tsx`, `intake-sources-page.test.tsx`, `webhooks-page.test.tsx`, `contact-card-page.test.tsx`, `deal-card-page.test.tsx` — exit 0.
- Тест-правило на базе до перевода — exit 1 со списком из 14 строк в 11 файлах; с вставленным `new Intl.DateTimeFormat` в `trash-page.tsx` — exit 1 «apps/web/src/routes/settings/trash-page.tsx:142: …», вставка откачена.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты: секунды журнала, «з …» журнала, обе колонки корзины, время колокольчика, исключение `format/` в правиле, секунды «Джерел» и вебхуков, день подтверждения «наздогнати» — каждый роняет хотя бы один тест.
- Скриншоты Playwright на собранном клиенте ветки (API подменён): журнал и корзина × `us`/`12h` × светлая и тёмная тема, `.scratch/crm-pipedrive-look/evidence/40-*.png`.

## Проверить себя

1. Почему тест-правило собирает пути через `join` и `sep`, а не склейкой строк с `/`?
   - Ответ: исключение папки `format/` сравнивает начало пути с `formatDir + sep`; на Windows разделитель `\`, и склейка с `/` не исключила бы модуль, а правило упало бы на самом `format.ts`.
   - Строки: `apps/web/src/format/no-direct-intl.test.ts:13-33`
2. Почему журнал действий вызывает `formatDateTime` с `{ seconds: true }`, а корзина — без?
   - Ответ: прежний журнал писал `timeStyle: 'medium'` (с секундами), корзина — `short`; переход сохраняет это различие, а секунды в журнале различают события одной минуты.
   - Строки: `apps/web/src/routes/settings/audit-page.tsx:414-417`
3. Почему дата подтверждения «наздогнати» не сдвигается поясом браузера?
   - Ответ: в поле лежит календарный день `YYYY-MM-DD`, а модуль такую строку показывает как есть, в UTC, а не как момент в поясе браузера.
   - Строки: `apps/web/src/routes/settings/webhooks/webhooks-page.tsx:751-752`

## 10. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] правило no-direct-intl.test.ts ищет по тексту — Intl['DateTimeFormat'] через скобки не поймает (подход задан тикетом); [low] пункт «pnpm verify зелёный» без строки ci-check — её пишет land; [low] три старых теста экранов (audit-page, api-keys-page, fields-page) упираются в 5-секундный таймаут под нагрузкой — возможные ложные падения CI.
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 88891
> Не проверено (could not verify):
> - not verified: вид us/12h на экранах ключей API, «Джерела», вебхуков, полей, дублей и слияний — только через модуль и правило.
> - not verified: из 9 мутантов исполнителя повторён только тест-запрет.
