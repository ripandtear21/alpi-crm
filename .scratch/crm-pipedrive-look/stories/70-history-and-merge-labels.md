# Code story — crm-pipedrive-look 70: История и слияние: подписи вместо технических имён, лишний запрос в «Дублях»

Kind: pr · Epic: crm-pipedrive-look · Ticket: 70 · PR: - · Language: ru

## 1. Что было не так

В истории проигранной сделки стояли `lostComment` и `lostReasonText`, в истории контакта и организации — `ownerId` с id людей. Окна слияния называли свои поля кодами («Поле barier»). Смена организации контакта выглядела как «інша організація», даже когда организация открыта пользователю. После слияния в «Дублях» страница заново запрашивала предпросмотр уже слитой пары и получала 404.
- Требование: [Что сделать](../issues/70-history-and-merge-labels.md#что-сделать)

## 2. Подписи трёх полей сделки

Code: `apps/web/src/routes/deals/$dealId/deal-changes.tsx:28-51` · key lines: 34, 35, 49
```tsx
const KNOWN_FIELDS = [
  'title',
  'pipelineId',
  'stageId',
  'status',
  'lostReasonId',
  'lostReasonText',
  'lostComment',
  'amount',
  'currency',
  'ownerId',
  'primaryContactId',
  'organizationId',
  'wonAt',
  'lostAt',
  'expectedCloseDate',
  'archivedAt',
  'deletedAt',
  'participants',
  'mergedDealId',
  'mergedIntoId',
  'notDuplicateOf',
  'labels',
] as const
```
- Что делает: список полей, у которых в ленте сделки есть подпись. Добавлены своя причина проигрыша, комментарий и «Не дубль»; значение последнего — «інша угода», а не id.
- Почему здесь: файл назван в тикете. `notDuplicateOf` в тикете нет: он нашёлся при сверке со всеми полями, которые пишет API (пункт 1 требует проверить их все).
- Без него: поле не из списка выводится техническим именем.
- Требование: [Что сделать, п. 1](../issues/70-history-and-merge-labels.md#что-сделать)
- Риски и пробелы test-ов: смена причины из справочника на свою даёт две строки истории: «Причина програшу» и «Інша причина програшу». Так пишет API, лента их не объединяет.

## 3. Список полей истории берётся из исходников API

Code: `apps/web/src/test/api-history-fields.ts:142-153` · key lines: 143, 145, 150
```ts
  for (const [file, text] of texts) {
    const calls = file === 'change-log/record.ts' ? [] : callsOf(text, 'recordChanges')
    if (calls.length === 0 && WRITERS.includes(file)) {
      throw new Error(`${file}: нет вызовов recordChanges`)
    }
    const entities = new Set<HistoryEntity>(file === PIPEDRIVE_HISTORY ? ['deal'] : [])
    for (const call of calls) {
      const type = call.match(/\btype: '(\w+)'/)?.[1]
      // Вид записи — переменная (`{ type, id }`): история может быть любой записи.
      for (const entity of ENTITIES) if (!type || type === entity) entities.add(entity)
    }
    if (entities.size === 0) continue
```
- Что делает: вспомогательный код тестов читает файлы `apps/api/src`, находит вызовы `recordChanges`, определяет вид записи и собирает имена полей. Тесты лент требуют подпись для каждого имени на обоих языках. Если разбор не может прочитать список целиком (он пуст или в нём `...`), не находит вызовов в файле из `WRITERS` или обязательного поля из `REQUIRED`, он бросает ошибку.
- Почему здесь: тикет требует проверить все поля; список, переписанный в тест вручную, не заметил бы нового поля. Почему не общий тип в `packages/shared` — это правка API вне файлов тикета.
- Без него: новое поле в API снова появится в ленте техническим именем, и ни один тест этого не покажет.
- Требование: [Что сделать, п. 1](../issues/70-history-and-merge-labels.md#что-сделать)
- Риски и пробелы test-ов: это разбор текста, а не типов: поле, имя которого собрано на ходу, он не увидит. Новый файл, который пишет историю другой функцией, тоже: его нужно добавить в `WRITERS`. Два имени исключены явно, с причиной у каждого (`NOT_WRITTEN`).

## 4. Владелец контакта и организации — именем

Code: `apps/web/src/components/timeline/timeline.tsx:626-637` · key lines: 630, 636, 637
```tsx
function OwnerName({ projectId, currentUser, id }: ChangeContext & { id: string }) {
  const { t } = useTranslation('timeline')
  const api = useCustomFieldsApi()
  const members = useQuery({
    queryKey: projectQueryKey(projectId, 'members'),
    queryFn: () => api.members(projectId),
    retry: false,
  })
  const name = members.data?.find((member) => member.userId === id)?.name
  if (name !== undefined) return name
  if (id === currentUser.id && currentUser.name !== undefined) return currentUser.name
  return members.isPending ? '…' : t('values.owner')
```
- Что делает: ищет участника в списке проекта; своё имя известно и без списка; иначе «інший менеджер». Пока список грузится — «…».
- Почему здесь: `timeline.tsx` назван в тикете; ключ запроса тот же, что у «Власника» в шапке карточки, поэтому второго запроса нет.
- Без него: в истории видны два id пользователей.
- Требование: [Что сделать, п. 1](../issues/70-history-and-merge-labels.md#что-сделать)
- Риски и пробелы test-ов: участник, которого убрали из проекта, показан как «інший менеджер»: его имени API не отдаёт.

## 5. Название организации — только с правами того, кто смотрит

Code: `apps/web/src/routes/contacts/$contactId/contact-changes.tsx:40-53` · key lines: 46, 48, 52
```tsx
function OrganizationName({ api, projectId, canView, id }: OrganizationSource & { id: string }) {
  const { t } = useTranslation('timeline')
  // Тот же ключ, что у поля «Організація» и карточки организации: ответ один и тот же.
  const organization = useQuery({
    queryKey: projectQueryKey(projectId, 'organization', id),
    queryFn: () => api.organization(projectId, id),
    enabled: canView,
    retry: false,
    refetchOnMount: 'always',
  })
  // isFetchedAfterMount: ответ получен после появления строки, а не взят из кэша. isSuccess: после
  // отказа (организацию удалили) в data остаётся старый ответ.
  const known = canView && organization.isFetchedAfterMount && organization.isSuccess
  return known ? organization.data.name : t('values.organization')
```
- Что делает: запрашивает саму организацию по id из истории. Название показывает только после успешного ответа, полученного этим экраном; до ответа, после отказа, у удалённой и без права стоит прежнее «інша організація».
- Почему здесь: в истории лежат только id. Маршрут организации уже проверяет право и не отдаёт корзину, поэтому API менять не пришлось.
- Без него: либо названия нет ни у кого, либо его пришлось бы класть в ответ ленты и заново проверять там права.
- Требование: [Что сделать, п. 3](../issues/70-history-and-merge-labels.md#что-сделать)
- Риски и пробелы test-ов: на удалённую организацию браузер получает 404: по истории не узнать, что она удалена. Выход из учётной записи кэш запросов не чистит, поэтому прежнее название из кэша не показывается ни до ответа, ни после отказа — это держат отдельные тесты. Цена: при каждом открытии карточки название появляется после ответа, а не сразу.

## 6. Название своего поля в окнах слияния

Code: `apps/web/src/components/merge/custom-field-name.ts:13-27` · key lines: 20, 25, 27
```ts
export function useCustomFieldName(
  projectId: string,
  entity: FieldEntity,
): (code: string) => string | null {
  const api = useCustomFieldsApi()
  const locale = useFieldLocale()
  const fields = useQuery({
    queryKey: fieldsQueryKey(projectId, entity),
    queryFn: () => api.fields(projectId, entity),
    retry: false,
  })
  return (code) => {
    if (fields.isPending) return '…'
    const field = fields.data?.find((item) => item.code === code)
    return field ? fieldName(field, locale) : null
```
- Что делает: находит описание поля по коду, вместе с архивными. `null` — описания нет, тогда окно показывает код.
- Почему здесь: окон два (сделки и контакты), правило одно. Запрос тот же, что у карточки, из которой окно открыто.
- Без него: в предпросмотре стоит код поля.
- Требование: [Что сделать, п. 2](../issues/70-history-and-merge-labels.md#что-сделать)
- Риски и пробелы test-ов: если список полей не загрузился, окно тоже покажет код. Итог отката слияния не менялся: его файлов нет в тикете, и он по-прежнему называет поле кодом.

## 7. После слияния предпросмотр не перечитывается

Code: `apps/web/src/routes/duplicates/duplicates-page.tsx:453-459` · key lines: 458
```tsx
  const root = duplicatesQueryKey(projectId)
  /** Группы и счётчик заново; `previews: false` — без предпросмотров этого окна. */
  const refresh = ({ previews }: { previews: boolean }) =>
    queryClient.invalidateQueries({
      queryKey: root,
      predicate: ({ queryKey }) => previews || queryKey[root.length] !== 'preview',
    })
```
- Что делает: сбрасывает кэш экрана «Дублі», но по требованию оставляет в покое предпросмотры. После слияния и отката они исключены, после отказа сервера — нет.
- Почему здесь: предпросмотр лежит под общим ключом экрана, и сброс ключа запускал его заново. Рядом у запросов стоит `enabled: !started`: он держит закрытие окна и возврат на вкладку.
- Без него: сразу после слияния уходит запрос о слитой паре, API отвечает 404 `CONTACT_MERGED`.
- Требование: [Что сделать, п. 4](../issues/70-history-and-merge-labels.md#что-сделать)
- Риски и пробелы test-ов: одного `enabled` мало: сброс идёт раньше, чем окно перерисуется. Тест считает вызовы предпросмотра после слияния, отката и закрытия.

## 8. Что сознательно не меняли

API и права на сервере не тронуты. Незнакомое поле лента по-прежнему выводит как есть — этого требует прежний тест `timeline.test.tsx`. Смена организации в истории сделки осталась «інший запис»: тикет говорит о контакте.

## 9. Как проверено

- `pnpm vitest run <файл> --testTimeout 60000`, 16 файлов тестов затронутых модулей по одному: exit 0. Время теста увеличено только ключом запуска: машина была загружена, и с обычными 5 с часть тестов не успевала.
- Новые тесты — ещё пять прогонов подряд, exit 0. До исправления они были красными.
- Мутанты в копии дерева: 10 до проверки и 9 после неё, все красные; контрольный прогон копии без мутации зелёный. Среди вторых — пустой список полей, поле через `...BASE`, переименованная `recordChanges` и название из старого кэша.
- После проверки изменены два файла и тест карточки контакта; повторно прогнаны тесты карточки контакта, ленты и истории сделки: exit 0.
- `gate fast` (lint и typecheck): exit 0.
- Снимки историй и окон слияния: настоящие экраны на подставных клиентах, 1440 px (украинский светлая, русский тёмная) и история на 390 px.

## Проверить себя

1. Почему для названия организации нужны и `isSuccess`, и `isFetchedAfterMount`?
   - Ответ: `isSuccess` истинно и для ответа из кэша, полученного раньше или другим пользователем вкладки, — его отсекает `isFetchedAfterMount`. После отказа повторного запроса в `data` остаётся прежний ответ — его отсекает `isSuccess`.
   - Строки: `apps/web/src/routes/contacts/$contactId/contact-changes.tsx:40-53`
2. Почему в «Дублях» недостаточно `enabled: !started`?
   - Ответ: кэш сбрасывается сразу после ответа о слиянии, до перерисовки окна. В этот момент запрос предпросмотра ещё включён, поэтому его исключает условие сброса.
   - Строки: `apps/web/src/routes/duplicates/duplicates-page.tsx:453-459`
3. Что произойдёт, если в API добавить поле истории сделки и забыть подпись?
   - Ответ: тест ленты сделки возьмёт имя поля из исходников API и упадёт, потому что в строке стоит техническое имя.
   - Строки: `apps/web/src/test/api-history-fields.ts:142-153`

## 10. Что нашёл review и что осталось

> VERIFIED
>
> Тикет crm-pipedrive-look/70, проверена голова 36165d68. Обе находки первого круга исправлены:
> - разбор исходников API падает на пустом списке, на `...` внутри него и на переименованной `recordChanges`; 16 файлов, которые пишут историю, перечислены верно;
> - название организации в истории контакта видно только после ответа, полученного этим экраном; до ответа и после отказа — нейтральный текст;
> - пять строк истории с двумя организациями дают два запроса.
>
> Проверено: три файла тестов — 0, story-check — 0, мутанты красные, CI на этой голове зелёный.
>
> CI: прогон 51104056943 на 63c4c69e — зелёный.
>
> Could not verify: смену пользователя в браузере проверяли только через подложенный кэш.
> Consider: none
> Noted: `apps/web/src/test/api-history-fields.ts:87` — комментарий в конце строки внутри `LOGGED_FIELDS` уронит тест ленты без понятной причины; поля при этом не теряются.
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 183323

Code: `apps/web/src/test/api-history-fields.ts:87-87` · key lines: 87

```ts
  const rest = list.replace(/'\w+'/g, '').replace(/[\s,]/g, '')
```
