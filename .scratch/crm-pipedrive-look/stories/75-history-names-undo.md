# Code story — crm-pipedrive-look 75: История сделки: название организации; итог отмены слияния — названия полей вместо кодов

Kind: pr · Epic: crm-pipedrive-look · Ticket: 75 · PR: - · Language: ru

## 1. Что было не так

В истории сделки смена организации и основного контакта выглядела как «інший запис», хотя в истории контакта организация уже названа. Итог «Скасувати об'єднання» называл свои поля кодом, владельца контакта — `ownerId`.
- Требование: [Что сделать](../issues/75-history-names-undo.md#что-сделать)

## 2. Название — из ответа, который получила эта карточка

Code: `apps/web/src/components/timeline/record-name.tsx:78-93` · key lines: 79, 86, 87, 91
```tsx
  const answered = ({ state }: Query<Organization | Contact>) =>
    Math.max(state.dataUpdatedAt, state.errorUpdatedAt) > openedAt
  // Ключ — тот же, что у полей и карточек контакта и организации: ответ один и тот же.
  const record = useQuery<Organization | Contact>({
    queryKey: projectQueryKey(projectId, kind, id),
    queryFn: () => api[kind](projectId, id),
    enabled: canView,
    retry: false,
    refetchOnMount: (query) => (answered(query) ? false : 'always'),
    retryOnMount: (query) => !answered(query),
  })
  // isSuccess: после отказа (запись удалили) в data остаётся старый ответ.
  const known =
    canView && record.isSuccess && (record.isFetchedAfterMount || record.dataUpdatedAt > openedAt)
  return known ? nameOf(record.data) : hidden
}
```
- Что делает: спрашивает саму запись по id из истории. Название видно, только если последний запрос успешен и ответ пришёл после открытия карточки (`openedAt`); иначе — нейтральный текст строки. Если ответ или отказ после открытия уже есть, новая строка запрос не повторяет.
- Почему здесь: тикет требует правил тикета 70 одним кодом, без второй копии. Этот код был в `contact-changes.tsx`; теперь его зовут обе истории.
- Без него: либо названий нет, либо рядом живут две копии правила о правах.
- Требование: [Что сделать, п. 1](../issues/75-history-names-undo.md#что-сделать)
- Риски и пробелы test-ов: на удалённую запись браузер получает 404. Ответ в ту же миллисекунду, что и открытие карточки, свежим не считается: строка спросит ещё раз.

## 3. Телефон вместо имени в историю не попадает

Code: `apps/web/src/components/timeline/record-name.tsx:96-100` · key lines: 99
```tsx
function nameOf(record: Organization | Contact): string {
  if ('name' in record) return record.name
  const name = contactName(record)
  return hasPhoneOrEmail(name) ? NAMELESS : name
}
```
- Что делает: имя контакта, в котором есть телефон или email, заменяет на «Без імені». Проверка — общая `hasPhoneOrEmail` из `packages/shared`.
- Почему здесь: имя контакта показывает тот же компонент, что и название организации. Правило взято из тикета crm-integrations-api/21.
- Без него: номер, записанный вместо имени, стоял бы в истории сделки.
- Требование: [Что сделать, п. 2](../issues/75-history-names-undo.md#что-сделать)
- Риски и пробелы test-ов: слова «Без імені» украинские и в русском интерфейсе, как в названиях сделок.

## 4. История сделки зовёт общий код

Code: `apps/web/src/routes/deals/$dealId/deal-changes.tsx:112-115` · key lines: 113, 115
```tsx
      case 'primaryContactId':
        return recordName('contact', text, t('changes.record'))
      case 'organizationId':
        return recordName('organization', text, t('changes.record'))
```
- Что делает: вместо «інший запис» для любой записи отдаёт общему коду вид записи, id и нейтральный текст.
- Почему здесь: файл назван в тикете.
- Без него: в истории сделки остаётся «інший запис».
- Требование: [Что сделать, п. 1 и 2](../issues/75-history-names-undo.md#что-сделать)
- Риски и пробелы test-ов: участники сделки по-прежнему показаны числом; тикет о них не говорит.

## 5. Итог отмены называет своё поле как в настройках

Code: `apps/web/src/components/merge/undo-merge.tsx:54-66` · key lines: 55, 62
```tsx
  const customName = useCustomFieldName(projectId, ns === 'contact-card' ? 'contact' : 'deal', {
    enabled: skipped.some((skip) => skip.field?.startsWith(CUSTOM)),
  })
  const text = (skip: UndoSkip): string => {
    if (skip.kind === 'field') {
      const field = skip.field ?? ''
      const code = field.startsWith(CUSTOM) ? field.slice(CUSTOM.length) : null
      const name =
        code === null ? fieldName(field) : (customName(code) ?? t('merge.customField', { code }))
      return t('merge.undo.fieldChanged', { field: name })
    }
    const what = t(`merge.undo.kinds.${skip.kind}`, { defaultValue: skip.kind })
    return skip.reason === 'gone'
```
- Что делает: для пропуска `custom.<код>` берёт название поля, а код ставит, только если названия нет. Список полей запрашивается, лишь когда такой пропуск есть.
- Почему здесь: окно итога у сделок и контактов одно, файл назван в тикете. Подписи владельца, метки и регистрации добавлены рядом: в `useFieldName` контактов и в словарях.
- Без него: в итоге стоит «Поле shot_barrier» вместо «Що заважає купити».
- Требование: [Что сделать, п. 3](../issues/75-history-names-undo.md#что-сделать)
- Риски и пробелы test-ов: поле группы, закрытой для роли, в список не приходит, и для него виден код: отличить его от удалённого экран не может.

## 6. Старый список полей не показывается

Code: `apps/web/src/components/merge/custom-field-name.ts:21-33` · key lines: 24, 29, 31
```ts
  const fields = useQuery({
    queryKey: fieldsQueryKey(projectId, entity),
    queryFn: () => api.fields(projectId, entity),
    enabled,
    retry: false,
    refetchOnMount: 'always',
  })
  return (code) => {
    if (!fields.isFetchedAfterMount) return '…'
    // После отказа в data остаётся прежний список.
    const field = fields.isSuccess ? fields.data.find((item) => item.code === code) : undefined
    return field ? fieldName(field, locale) : null
  }
```
- Что делает: до ответа, полученного этим окном, вернёт «…», после отказа — `null`, и окно поставит код.
- Почему здесь: функция общая для окон «Об'єднати з…» и итога отмены, файл назван в тикете.
- Без него: после отказа в итоге стояло бы название из прежнего списка.
- Требование: [Что сделать, п. 3](../issues/75-history-names-undo.md#что-сделать)
- Риски и пробелы test-ов: правило действует и в окнах «Об'єднати з…»: пока список перечитывается, там «…», а не название из кэша.

## 7. Что сознательно не меняли

API, права и ответ ленты не тронуты. Нейтральные тексты прежние: «інший запис» в истории сделки и «інша організація» в истории контакта.

## 8. Как проверено

- `pnpm vitest run <файл> --maxWorkers 1 --testTimeout 60000`, 10 файлов затронутых модулей по одному: exit 0. Ожидания прежних тестов не менялись.
- Новые тесты до правки были красными там, где поведение менялось; после — не меньше пяти прогонов подряд, exit 0.
- 8 мутантов в копии дерева красные: старый кэш, название после отказа, запрос без права, повторный запрос после ответа и после отказа, телефон вместо имени, прежний список полей, лишний запрос списка. Контрольный прогон копии зелёный.
- `gate fast` (lint и typecheck): exit 0.
- Стенд e2e с настоящим API: история сделки и оба итога отмены, снимки в светлой и тёмной теме.

## Проверить себя

1. Зачем сравнивать время ответа с открытием карточки, если есть `isFetchedAfterMount`?
   - Ответ: `isFetchedAfterMount` считается от появления строки. Строка со следующей страницы ленты не признала бы ответ, который карточка уже получила, и спросила бы заново.
   - Строки: `apps/web/src/components/timeline/record-name.tsx:78-93`
2. Что увидит пользователь, если организацию закрыли, а её старое название осталось в кэше?
   - Ответ: нейтральный текст. После отказа в `data` лежит прежний ответ, но `isSuccess` уже ложно.
   - Строки: `apps/web/src/components/timeline/record-name.tsx:78-93`
3. Когда в итоге отмены остаётся код поля?
   - Ответ: когда описания поля нет в полученном списке или список не пришёл: функция возвращает `null`.
   - Строки: `apps/web/src/components/merge/custom-field-name.ts:21-33`

## 9. Что нашёл review и что осталось

> VERIFIED
>
> Тикет crm-pipedrive-look/75, проверена голова dc394056.
> - Название организации и имя контакта берутся только из ответа сервера с правами пользователя; до ответа и после отказа стоит нейтральный текст, в том числе после перехода к другой сделке.
> - На каждую запись один запрос; смена вкладок «Історії» новых не добавляет.
> - История контакта (тикет 70) не ухудшилась.
> - Все поля из серверных списков слияния подписаны в итоге отмены, по-украински и по-русски.
>
> Проверено: шесть файлов тестов — 0, мутанты красные, story-check — 0, CI на этой голове зелёный.
>
> CI: прогон 51130418768 на 8adcc41d — зелёный.
>
> Could not verify: стенд с настоящим API проверяющий не поднимал; смена пользователя проверена чтением кода.
> Consider: none
> Noted: «Без імені» в истории сделки стоит и у контакта, чьё имя открыто пользователю в блоке «Контакт», — решено без владельца, подтвердить.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 190419
