# Code story — crm-pipedrive-look 68: Карточки сделки, контакта и организации: имя ответственного и передача сделки команде

Kind: pr · Epic: crm-pipedrive-look · Ticket: 68 · PR: - · Language: ru

## 1. Что было не так

Карточки брали имена людей из `GET /members`. Этот маршрут требует права «Користувачі та ролі», которого у тимлида и менеджера нет, и отвечал 403 при каждом открытии. Вместо имени карточка показывала «Інший менеджер», а тимлид мог передать сделку только себе или в общую очередь. Список сделок при этом работал: его ячейка «Відповідальний» берёт людей из `GET /v1/deals/owners`.
- Требование: [Что сделать](../issues/68-owner-in-cards.md#что-сделать)

## 2. Источник людей выбирает право, а не ответ 403

Code: `apps/web/src/components/custom-fields/project-members.ts:87-98` · key lines: 93, 94, 95, 96, 97
```ts
export function useProjectMembers(
  api: MembersSource,
  projectId: string,
  permissions: Permissions,
  enabled = true,
): ProjectMembers {
  const scoped =
    permissions != null && !seesMembers(permissions) && can(permissions, 'deals', 'view')
  const all = useAllMembers(api, projectId, permissions, enabled)
  const owners = useDealOwners(api, projectId, enabled && scoped)
  return scoped ? owners : all
}
```
- Что делает: с правом `users_roles:view` отдаёт всех участников из `/members`, вместе с отключёнными. Без него отдаёт людей из `/v1/deals/owners`: это действующие участники в охвате чтения сделок. Нет права и на сделки — никого. Пока права не загружены, запросов нет.
- Почему здесь: `/members` запрашивали карточки, лента, поле «користувач» и формы контакта и организации, все с одним ключом кэша. Правило в одном хуке закрывает их все. `useAllMembers` включает запрос только при праве (строка 76 того же файла).
- Без него: 403 остаётся в консоли при каждом открытии карточки, а имён нет.
- Требование: [Что сделать, п. 2 и 3](../issues/68-owner-in-cards.md#что-сделать)
- Риски и пробелы test-ов: права на клиенте решают только, какой запрос отправить. Доступ по-прежнему проверяет сервер, и его код не менялся.

## 3. Имя того, кого в списке людей нет

Code: `apps/web/src/components/custom-fields/project-members.ts:121-132` · key lines: 122, 123, 124, 125, 129, 132
```ts
  const unknown =
    ownerId !== null &&
    ownerId !== userId &&
    known.settled &&
    !known.members?.some((member) => member.userId === ownerId)
  const found = useQuery({
    queryKey: projectQueryKey(projectId, 'owner-name', entity, ownerId),
    queryFn: () => load(ownerId ?? ''),
    enabled: unknown,
    retry: false,
  })
  return found.isSuccess ? found.data : null
```
- Что делает: если ответственный есть, это не сам пользователь и среди известных людей его нет, спрашивает имя отдельным запросом. Для общей очереди, себя и известных людей запроса нет. Сервер отказал после ответа (право отняли) — прежнее имя больше не показано; фоновый запрос без отказа подпись не меняет. Списки людей в том же файле ведут себя так же.
- Почему здесь: отключённый участник и чужой владелец контакта в `/v1/deals/owners` не попадают, но их имя сервер уже отдаёт в строке списка записей. Тикет по умолчанию велит имя показать.
- Без него: у контакта с чужим владельцем менеджер по-прежнему видел бы «Інший менеджер».
- Требование: [Что сделать, п. 4](../issues/68-owner-in-cards.md#что-сделать)
- Риски и пробелы test-ов: вопрос об имени вне охвата ждёт владельца (`crm-deals/13`). Решение по умолчанию записано в «Результате» тикета.

## 4. Откуда берётся это имя

Code: `apps/web/src/components/custom-fields/custom-fields-api.tsx:116-124` · key lines: 117, 121, 123
```tsx
    ownerName: async (projectId, entity, ownerId) => {
      const filter: FilterGroup = { and: [{ field: 'owner', op: 'eq', value: ownerId }] }
      const page = await send<Page<{ ownerName: string | null }>>(
        projectId,
        'GET',
        `/v1/${ENTITY_PATH[entity]}/list?${new URLSearchParams({ filter: JSON.stringify(filter), limit: '1' })}`,
      )
      return page.data[0]?.ownerName ?? null
    },
```
- Что делает: запрашивает одну строку списка контактов или организаций этого владельца и берёт из неё `ownerName`. Карточка сделки делает то же через `/v1/deals` со всеми статусами и архивом (`apps/web/src/routes/deals/$dealId/deal-card-api.ts`).
- Почему здесь: новый маршрут или поле не понадобились. Имя приходит с тем же охватом, что и список: нет видимой записи — нет строки, нет и имени.
- Без него: пришлось бы менять ответ сервера, а тикет просит права не ослаблять.
- Требование: [Что сделать, п. 1 и 2](../issues/68-owner-in-cards.md#что-сделать)
- Риски и пробелы test-ов: это дополнительный запрос, но только для ответственного вне списка людей. Ответ хранится в кэше запросов.

## 5. Сервер: что он отдаёт, закреплено тестом

Code: `apps/api/src/deals/owner-names.test.ts:144-155` · key lines: 145, 146, 147, 151, 153
```ts
  it('сделка: имя отключённого своей команды приходит, ответственного вне охвата — нет', async () => {
    expect(await dealOwnerName(lead, gone.id)).toEqual(['Колишня Учасниця'])
    expect(await dealOwnerName(lead, outsider.id)).toEqual([])
    expect(await dealOwnerName(mate, gone.id)).toEqual([])
  })

  it('контакт: менеджер видит имя чужого владельца своего контакта, но не всех подряд', async () => {
    expect(await recordOwnerName(mate, 'contacts', outsider.id)).toEqual(['Чужа Вигадана'])
    // Владелец без контактов в охвате менеджера — строки и имени нет.
    expect(await recordOwnerName(mate, 'contacts', lead.id)).toEqual([])
    expect(await recordOwnerName(outsider, 'contacts', outsider.id)).toEqual([])
  })
```
- Что делает: на настоящей базе проверяет, кому какие имена приходят. В том же файле: `/members` отвечает тимлиду 403, кандидаты — только его команда, в другом проекте имён нет.
- Почему здесь: клиент теперь опирается на охват этих ответов. Если его расширят, карточка покажет лишнее имя, и тест это поймает.
- Без него: утверждение «права не ослаблены» держалось бы только на чтении кода.
- Требование: [Что сделать, п. 1](../issues/68-owner-in-cards.md#что-сделать)
- Риски и пробелы test-ов: нет.

## 6. Кандидаты на передачу в карточке сделки

Code: `apps/web/src/routes/deals/$dealId/deal-header.tsx:339-344` · key lines: 339, 342, 343
```tsx
  const candidates = card.owners?.map((member) => ({ id: member.userId, name: member.name })) ?? [
    { id: card.user.id, name: card.user.name },
  ]
  if (deal.ownerId !== null && !candidates.some((candidate) => candidate.id === deal.ownerId)) {
    candidates.push({ id: deal.ownerId, name })
  }
```
- Что делает: меню передачи — это `/v1/deals/owners` и ниже «Загальна черга». Нынешний ответственный вне списка виден пунктом, но не выбирается. Список не пришёл — остаётся сам пользователь.
- Почему здесь: `card.owners` хранится отдельно от `card.members`. Имена у администратора берутся из `/members` вместе с отключёнными, а кандидаты — всегда из списка владельцев.
- Без него: тимлид передаёт сделку только себе или в очередь.
- Требование: [Что сделать, п. 1](../issues/68-owner-in-cards.md#что-сделать)
- Риски и пробелы test-ов: роль с правом «Користувачі та ролі», но узким охватом сделок теперь видит меньше кандидатов, чем раньше. Мутант «кандидаты из members» сначала выжил, для него добавлен тест «участник вне охвата виден в `/members`, но передать ему нельзя».

## 7. Поле «користувач» не теряет выбранного человека

Code: `apps/web/src/components/custom-fields/custom-field-groups.tsx:403-410` · key lines: 407, 409
```tsx
  const kept =
    field.type === 'user' &&
    typeof value === 'string' &&
    !isEmptyFieldValue(value) &&
    !choosable.some((member) => member.userId === value)
  const options = kept
    ? [...choosable, { userId: value, name: t('value.hiddenUser'), disabled: false }]
    : choosable
```
- Что делает: если в поле уже выбран человек, которого нет в доступном списке, он остаётся вариантом с подписью «Користувач».
- Почему здесь: раньше без права список не приходил совсем. Теперь он приходит, но узкий, и проверка поля сверяет значение с ним.
- Без него: сохранение такого поля без изменений отклонялось бы с ошибкой `unknown_user`.
- Требование: [Что сделать, п. 3](../issues/68-owner-in-cards.md#что-сделать)
- Риски и пробелы test-ов: имени такого человека в поле нет: сервер его там не отдаёт.

## 8. Лента контакта и организации: те же источники

Code: `apps/web/src/components/timeline/timeline.tsx:642-659` · key lines: 642, 643, 653, 658, 659
```tsx
  const people = useProjectMembers(api, projectId, permissions)
  const listedName = useOwnerName({
    projectId,
    entity,
    ownerId: id,
    userId: currentUser.id,
    known: people,
    // У сделки свой текст смены ответственного (deal-changes.tsx).
    load: async (ownerId) =>
      entity === 'deals'
        ? null
        : api.ownerName(projectId, entity === 'contacts' ? 'contact' : 'organization', ownerId),
  })
  const name = people.members?.find((member) => member.userId === id)?.name
  if (name !== undefined) return name
  if (id === currentUser.id && currentUser.name !== undefined) return currentUser.name
  if (permissions && !people.settled) return '…'
  return listedName ?? t('values.owner')
```
- Что делает: строка «Власник: … → …» берёт имя из людей проекта по праву роли, а кого там нет — из строки списка записей. Имени нет — «інший менеджер».
- Почему здесь: тикет crm-pipedrive-look/70 слился раньше и запрашивал в ленте `/members` напрямую, без проверки права. Ключи запросов общие с шапкой, поэтому имя текущего владельца второй раз не запрашивается.
- Без него: контакт со сменой владельца в истории снова давал бы менеджеру 403.
- Требование: [Что сделать, п. 3](../issues/68-owner-in-cards.md#что-сделать)
- Риски и пробелы test-ов: на каждого прежнего владельца вне списка людей уходит один запрос строки списка. Экран, который не передал ленте права, увидит нейтральную подпись.

## 9. Кэш запросов — за вошедшим пользователем

Code: `apps/web/src/session-cache.ts:42-54` · key lines: 42, 45, 47, 48, 49, 52
```ts
      if (session && request === asked) {
        const userId = session.user.id
        const known = cacheUsers.get(queryClient)
        if (known !== undefined && known !== userId) {
          const previous = queryClient
          queryClient = new QueryClient({ defaultOptions: previous.getDefaultOptions() })
          cacheKey += 1
          previous.clear()
        }
        cacheUsers.set(queryClient, userId)
        storeUser(userId)
      }
      return { session, queryClient, cacheKey }
```
- Что делает: каркас читает сессию на каждом переходе, и здесь id пользователя сравнивается с прежним. Вошёл другой человек — он получает новый `QueryClient`, а прежний очищается, и его запросы отменяются. `cacheKey` — ключ каркаса: экраны прежнего пользователя снимаются вместе со своим состоянием. Тот же человек вошёл снова — кэш остаётся.
- Почему здесь: это нашла проверка PR. Ключи запросов не содержат пользователя, и менеджер, вошедший после тимлида в той же вкладке, видел имя и людей из ответа тимлиду. Одно место закрывает выход из меню и с экрана настройки 2FA, истёкшую сессию и вход без выхода. О входе в другой вкладке сообщает запись `alpi.session.user` в `localStorage` (`watchOtherUser`, `apps/web/src/session-cache.ts:64-75`).
- Без него: имена, списки и права прежнего пользователя видны следующему, пока сервер не ответит, а при отказе — и дальше.
- Требование: [Что сделать, п. 1 и 4](../issues/68-owner-in-cards.md#что-сделать)
- Риски и пробелы test-ов: одной очистки мало. Правка прежнего пользователя, которая ещё идёт, дописала бы ответ в общий кэш, поэтому клиент новый. При входе в другой вкладке несохранённый ввод прежнего пользователя в этой вкладке пропадает. Если `localStorage` недоступен, вкладка заметит смену на ближайшем переходе. Две вкладки проверены событием в тесте, а не настоящими вкладками.

## 10. Что сознательно не меняли

- Код сервера: ни маршрутов, ни полей, ни прав.
- Ленту сделки: прежний ответственный вне охвата или отключённый остаётся «Інший менеджер», в истории сервер имени не отдаёт.
- Словари uk и ru: новых подписей нет.
- Настройки, которые живут в браузере (тема, язык, колонки, чипы): при смене пользователя они остаются.
- Ожидания прежних тестов.

## 11. Как проверено

- Новый тест карточки до правки был красным: 6 из 11, причина — «Інший менеджер» вместо имени. Тесты истории контакта и организации до правки ленты, тесты смены пользователя и отказа после ответа до своих правок тоже были красными.
- `pnpm vitest run` по изменённым файлам, каждый отдельно — exit 0: `deal-owner` 12 тестов, `deal-card-page` 102, `session-cache` 14, `contact-card-page` 55, `organization-card-page` 19, `custom-fields` 37, `quick-add` 30, `timeline` 9, `deal-changes` 51, `owner-names` (сервер) 5.
- `gate fast` (lint и typecheck) — exit 0. Полные `pnpm verify` и e2e оставлены CI.
- Пять мутантов в копии дерева: четыре сразу ломают тесты, пятый — после добавленного теста (шаг 6). Ещё десять мутантов кэша и отказов — все красные.
- До правки кэша: собранный клиент на данных сида, тимлид и менеджер, светлая тема: карточки не запрашивают `/members`, ответов 4xx и ошибок консоли нет и при смене владельца в истории, меню тимлида совпадает с `/v1/deals/owners`.

## Проверить себя

1. Почему кандидаты берутся из `/v1/deals/owners` и у администратора?
   - Ответ: тикет требует тех же людей, что в ячейке списка. `/members` шире: там есть отключённые и участники вне охвата сделок. Из него администратор получает только имена.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-header.tsx:339-344`
2. Может ли карточка показать имя, которого сервер этому пользователю не отдавал?
   - Ответ: нет. Имя приходит из `/members`, `/v1/deals/owners` или строки списка в охвате пользователя. Нет строки — нейтральная подпись.
   - Строки: `apps/web/src/components/custom-fields/custom-fields-api.tsx:116-124`
3. Когда уходит отдельный запрос имени?
   - Ответ: только когда ответственный есть, это не сам пользователь, список людей уже загружен или отказал и в нём этого человека нет.
   - Строки: `apps/web/src/components/custom-fields/project-members.ts:121-132`

## 12. Что нашёл review и что осталось

> VERIFIED
>
> Тикет crm-pipedrive-look/68, проверена голова f9b4efba. Обе находки первого круга закрыты вместе с общей причиной:
> - другому вошедшему — новый кэш запросов; имён и людей прежнего пользователя нет при пустом ответе, отказе, зависшем и позднем ответе;
> - пути смены проверены тестами: выход из меню и с экрана 2FA, истёкшая сессия, вход без выхода, другая вкладка; две вкладки проверены и в Chromium на подставном API;
> - у того же пользователя черновик и кэш остаются, цикла между вкладками и утечки слушателей нет;
> - в localStorage пишется только id;
> - сервер не менялся, кандидаты на передачу — ровно `GET /v1/deals/owners`, без права `GET /members` не запрашивается.
>
> Проверено: `session-cache` — 0 (14 тестов), 10 проб — 0, story-check — 0, пять мутантов красные, CI на этой голове зелёный.
>
> CI: прогон 51114309695 на f9b4efba — зелёный.
>
> Could not verify: кнопка «назад» с кэшем браузера и вход через настоящий сервер в двух вкладках.
> Consider: `apps/web/src/router.tsx:207` — при входе другого человека в соседней вкладке прежний экран снимается после ответа о проектах, то есть на медленной сети остаётся на несколько секунд.
> Noted: none
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 205627

Code: `apps/web/src/router.tsx:207-207` · key lines: 207

```tsx
    const projects = await queryClient.ensureQueryData({
```
