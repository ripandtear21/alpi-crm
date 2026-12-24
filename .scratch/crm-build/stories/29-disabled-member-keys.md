# Code story — crm-build 29: Ключи API при отключении сотрудника

Kind: pr · Epic: crm-build · Ticket: 29 · PR: - · Language: ru

## 1. Что было не так

Ключи API, которые создал отключённый сотрудник, продолжают работать, и это правильно: иначе молча перестанут приходить заявки. Но администратор о них не узнавал, а человек мог сохранить ключ у себя.
- Требование: [Что сделать](../issues/29-disabled-member-keys.md#что-сделать)

## 2. Сервер отдаёт действующие ключи одного человека

Code: `apps/api/src/api-keys/routes.ts:275-290` · key lines: 275, 280, 282, 283

```ts
    .get('/', requirePermission('integrations', 'view'), async (c) => {
      const activeOf = c.req.query('activeOf')
      const rows = await selectKeys(c.get('db'))
        .$if(activeOf !== undefined, (query) =>
          query
            .where('k.created_by', '=', activeOf ?? '')
            // Те же условия, что у api_key_by_secret_hash: ключ, по которому запрос пройдёт.
            .where('k.revoked_at', 'is', null)
            .where(sql<boolean>`(k.expires_at is null or k.expires_at > now())`),
        )
        .orderBy(sql`k.revoked_at is not null`)
        .orderBy('k.created_at', 'desc')
        .orderBy('k.id')
        .execute()
      return c.json<ApiKeySummary[]>(rows.map(keySummary))
    })
```

- Что делает: с параметром `activeOf` список сужается до ключей, которые создал этот человек, не отозванных и с не истёкшим сроком. Без параметра список прежний.
- Почему здесь: тикет называет этот файл и просит список только активных ключей этого сотрудника. Право то же, что у всего списка, поэтому отказ без права на ключи действует и здесь.
- Без него: экрану пришлось бы загружать все ключи проекта, в том числе отозванные.
- Требование: [Done when](../issues/29-disabled-member-keys.md#done-when)
- Риски и пробелы test-ов: чужой проект отсекает прежняя row-level security, тест проверяет это двумя проектами. Человек, который ключ только перевыпустил, в отбор не попадает.

## 3. Отключение не зависит от ключей

Code: `apps/web/src/routes/settings/members-page.tsx:198-209` · key lines: 203, 206

```tsx
  const disable = (member: MemberListEntry) =>
    run(async () => {
      const led = rights.isAdmin
        ? teams.data.filter((team) => team.leadUserId === member.userId)
        : []
      await api.disable(projectId, member.userId)
      if (led.length > 0 || transferable(member)) {
        setTransfer({ userId: member.userId, teamIds: led.map((team) => team.id) })
      } else if (await keysToShow(member.userId)) {
        setKeysOf(member.userId)
      }
    })
```

- Что делает: сначала отключает, потом решает, какое окно открыть. Есть записи или команда без тимлида — прежнее окно передачи, ключи показаны в нём. Иначе — отдельное окно с ключами, если его есть зачем открывать.
- Почему здесь: по тикету отключение от списка не зависит, и по умолчанию ничего не отзывается.
- Без него: у сотрудника без записей окно не открылось бы, и о ключах никто не узнал бы.
- Требование: [Что сделать](../issues/29-disabled-member-keys.md#что-сделать)
- Риски и пробелы test-ов: пока ответ со списком не пришёл, строка сотрудника ещё не обновлена, хотя он уже отключён.

## 4. Окно не выдаёт, есть ли ключи

Code: `apps/web/src/routes/settings/members-page.tsx:190-195` · key lines: 191, 193, 194

```tsx
  const keysToShow = async (userId: string) =>
    !seesKeys ||
    (await queryClient.fetchQuery(activeKeysQuery(keys, projectId, userId)).then(
      (list) => list.length > 0,
      () => true,
    ))
```

- Что делает: с правом на ключи окно открывается, только когда ключи есть. Без права — всегда. Запрос отказал — тоже открывается и показывает ошибку.
- Почему здесь: тикет требует не сообщать без права ни число, ни названия. Окно, которое открывается только при ключах, сообщало бы, что они есть.
- Без него: отказ запроса выглядел бы как «ключей нет».
- Требование: [Что сделать](../issues/29-disabled-member-keys.md#что-сделать)
- Риски и пробелы test-ов: нет известных.

## 5. Без права нет и запроса

Code: `apps/web/src/routes/settings/member-keys.tsx:39-46` · key lines: 41, 44

```tsx
export function MemberKeys(props: MemberKeysProps) {
  const { t } = useTranslation('settings')
  return props.rights.can('integrations', 'view') ? (
    <ActiveKeys {...props} />
  ) : (
    <p className="members__hint">{t('members.keys.adminChecks')}</p>
  )
}
```

- Что делает: без права на просмотр показывает одну фразу об администраторе. Список и его запрос живут в другом компоненте и не создаются.
- Почему здесь: одна проверка на оба окна, в которых бывает список.
- Без него: сервер всё равно отказал бы, но окно показало бы ошибку вместо понятного текста.
- Требование: [Что сделать](../issues/29-disabled-member-keys.md#что-сделать)
- Риски и пробелы test-ов: тест сравнивает окно с ключами и без них и проверяет, что запроса не было.

## 6. Отзыв — готовым действием

Code: `apps/web/src/routes/settings/member-keys.tsx:57-67` · key lines: 57, 60, 66

```tsx
  const mayRevoke = rights.can('integrations', 'delete') && rights.can('users_roles', 'edit')

  const revoke = useMutation({
    mutationFn: (key: ApiKeySummary) => api.revoke(projectId, key.id),
    onSuccess: (_result, key) =>
      setNotice({ kind: 'status', text: t('apiKeys.revoked', { name: key.name }) }),
    onError: (error) => setNotice({ kind: 'alert', text: errorText(error) }),
    // И после отказа: ключ мог отозвать другой администратор.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'api-keys') }),
  })
```

- Что делает: вызывает прежний отзыв ключа. После ответа, и после отказа тоже, перечитывает все списки ключей. Кнопка видна при тех же правах, что на экране ключей.
- Почему здесь: тикет требует существующее действие с записью в журнал. Окно подтверждения вынесено из экрана ключей и общее для двух мест.
- Без него: ключ, который уже отозвал другой администратор, оставался бы в окне.
- Требование: [Что не менять](../issues/29-disabled-member-keys.md#что-не-менять)
- Риски и пробелы test-ов: запись в журнал проверяют прежние тесты ключей; на стенде она появилась и после отзыва из окна.

## 7. Что сознательно не меняли

- Работу ключей: отключение создателя их не останавливает.
- Маршрут отзыва, его права и запись в журнал.
- Передачу записей и назначение тимлида.
- Экран «Ключі API»: только вынесено окно подтверждения, тексты и поведение прежние.

## 8. Как проверено

- `pnpm vitest run <файлы> --maxWorkers 1 --testTimeout 60000`: экраны настроек, общие запреты экрана (`format`), `i18n`, маршруты — 356 тестов, код 0; ключи API, участники и режим зеркала на сервере — 70 тестов, код 0.
- `gate fast` — код 0.
- Девять порч кода, каждую поймал хотя бы один тест.
- Снимки 390 и 1440 px в обеих темах: `.scratch/crm-build/evidence/29-*.png`.
- `pnpm verify` и e2e выполняет CI, здесь они не запускались.

## Проверить себя

1. Почему без права на ключи окно открывается и тогда, когда ключей нет?
   - Ответ: иначе его появление само говорило бы, что ключи есть. Экран даже не спрашивает сервер, текст один и тот же.
   - Строки: `apps/web/src/routes/settings/members-page.tsx:190-195`
2. Сервер не ответил на запрос о ключах сразу после отключения. Что с сотрудником и что видит администратор?
   - Ответ: сотрудник отключён, запрос о ключах идёт после этого. Открывается окно с ошибкой и повтором.
   - Строки: `apps/web/src/routes/settings/members-page.tsx:198-209`
3. Почему ключ с истёкшим сроком не попадает в список, хотя его никто не отзывал?
   - Ответ: по нему запросы уже не проходят, отзывать нечего. Условия отбора те же, что при проверке ключа.
   - Строки: `apps/api/src/api-keys/routes.ts:275-290`

## 9. Что нашёл review и что осталось

> VERIFIED
>
> Проверена голова da8a3569, линза correctness: блокирующих находок нет.
>
> Act on: none
> CI: прогон 51553743817 на 3be343c3 — зелёный.
>
> Could not verify: живой стенд и клавиатура в настоящем браузере
> Consider (сделает crm-build/31, он меняет тот же экран): отключение не должно ждать список ключей при пропавшей сети (`members-page.tsx:206`, `networkMode: 'always'`); тест на условие `users_roles: edit` у кнопки отзыва (`member-keys.tsx:57`)
> Noted: `apps/web/src/ui/dialog.tsx:182` — закрытие вложенного окна доходит до внешнего; было до ветки
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 125287

Code: `apps/web/src/ui/dialog.tsx:182-182` · key lines: 182

```tsx
        onClose()
```
