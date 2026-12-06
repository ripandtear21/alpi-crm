# Code story — crm-pipedrive-look 25: Настройка меток в «Налаштуваннях»

Kind: pr · Epic: crm-pipedrive-look · Ticket: 25 · PR: - · Language: ru

## 1. Что было не так

Справочник меток сделок уже был в API (тикет 41) и в клиенте веба (тикет 01), но вести его было негде: ни страницы в «Налаштуваннях», ни пункта меню. Тикет просит страницу `/p/<код>/settings/labels`: список с цветной точкой, добавление, правку, порядок перетаскиванием и с клавиатуры, настоящее удаление с подтверждением и числом сделок — только с правом «воронки».
- Требование: [Что сделать](../issues/25-labels-settings-page.md#что-сделать)

## 2. Право «воронки» решает и экран, и пункт меню

Code: `apps/web/src/routes/settings/labels-page.tsx:42-45` · key lines: 44
```tsx
/** Экран открывается по праву «воронки» — любому действию, которое меняет справочник. */
export function labelsSettingsAllowed(permissions: RolePermissions): boolean {
  return ACTIONS.some((action) => action !== 'view' && can(permissions, 'pipelines', action))
}
```
- Что делает: экран открыт, если у роли есть хотя бы одно из действий «воронки»: создавать, изменять или удалять. Права берутся запросом `GET /project/access` с тем же ключом кэша, что у списка настроек (`labels-page.tsx:69-83`). Без права экран — общий «Немає доступу» (`NoAccess`), а справочник не запрашивается. Тот же вызов прячет пункт «Мітки» в списке настроек (`settings-page.tsx:85-91`).
- Почему здесь: тикет, пункт 3: «Только с правом «воронки» (`pipelines`), как у маршрутов справочника». Запросы изменения справочника в API требуют `pipelines` create/edit/delete. Почему «смотреть» не открывает экран: читать метки API разрешает всем с правом «угоди: бачити» — по ответу `GET /v1/deal-labels` отказ не узнать, поэтому проверка на клиенте.
- Без него: менеджер без права открывал бы экран, видел формы и получал отказ 403 на каждом действии.
- Требование: [Done when](../issues/25-labels-settings-page.md#done-when), п. 1
- Риски и пробелы test-ов: кнопки внутри экрана тоже по действиям (`allowed.create/edit/delete`); тест проверяет только два крайних случая — все права и ни одного действия «воронки». Роль только с «удалять» тестом не покрыта.

## 3. Одна обёртка изменений: «Збережено.», отказ строкой или у поля

Code: `apps/web/src/routes/settings/labels-page.tsx:122-146` · key lines: 125, 140, 143
```tsx
  const change = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    // Справочник читают канбан, карточки и фильтры: сброс кэша обновит и их.
    onSettled: () => queryClient.invalidateQueries({ queryKey: dealLabelsQueryKey(projectId) }),
  })

  /**
   * Выполняет изменение. Успех — сообщение `success` (по умолчанию «Збережено.»); отказ
   * «название занято» возвращается вызвавшей форме — она покажет его у поля, остальные
   * отказы — строкой сообщения.
   */
  const run = async <T,>(
    action: () => Promise<T>,
    success: (value: T) => string = () => t('directory.saved'),
  ): Promise<Result> => {
    setNotice(null)
    try {
      const value = (await change.mutateAsync(action)) as T
      setNotice({ kind: 'status', text: success(value) })
      return { ok: true }
    } catch (error) {
      if (!nameTaken(error)) setNotice({ kind: 'alert', text: errorText(error) })
      return { ok: false, error }
    }
  }
```
- Что делает: каждое действие экрана идёт через `run`. После ответа кэш справочника `dealLabelsQueryKey` сбрасывается — список перечитывается, и канбан с карточками увидят новые метки. Успех — строка `role="status"`; отказ `LABEL_NAME_TAKEN` уходит форме, которая показывает его у поля названия (`aria-invalid`, `aria-describedby`); любой другой отказ, например `LABEL_LIMIT_REACHED`, — строка `role="alert"` с текстом из `useDealLabelErrorText` тикета 01.
- Почему здесь: тикет, пункт 2 и «Done when» п. 1: «повтор имени — ошибка у поля (`LABEL_NAME_TAKEN`)», «Предел 100 меток — сообщение `LABEL_LIMIT_REACHED`». Тексты отказов — готовые из `components/deal-labels/` (бриф: «своего не заводить»).
- Без него: повтор названия показывался бы вверху страницы, далеко от поля, которое надо исправить.
- Требование: [Что сделать](../issues/25-labels-settings-page.md#что-сделать), п. 2
- Риски и пробелы test-ов: предел 100 меток тест проверяет отказом подставного API (`failNext`), а не сотней строк: сотня строк в happy-dom рисуется дольше пяти секунд, предела теста.

## 4. Порядок: перетаскивание строки и кнопки «Вище / Нижче»

Code: `apps/web/src/routes/settings/labels-page.tsx:191-207` · key lines: 194, 204
```tsx
            <li
              key={`${label.id}|${label.name}|${label.color}`}
              aria-label={label.name}
              draggable={allowed.edit}
              onDragStart={(event) => {
                event.dataTransfer?.setData('text/plain', label.id)
                setDragged(label.id)
              }}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault()
                const id = dragged ?? event.dataTransfer?.getData('text/plain') ?? null
                setDragged(null)
                if (allowed.edit && id && ids.includes(id)) reorder(placed(ids, id, index))
              }}
              onDragEnd={() => setDragged(null)}
            >
```
- Что делает: строку метки можно перетащить; брошенная метка встаёт на место той, на которую её бросили (`placed`), и уходит `PUT /v1/deal-labels/order` со всем новым порядком (`reorder`, строки 168-170: тот же порядок запроса не шлёт). С клавиатуры — общие кнопки «Вище: …» и «Нижче: …» из `directory-controls.tsx`, как у причин проигрыша; крайние кнопки выключены.
- Почему здесь: тикет, пункт 2: «порядок перетаскиванием и с клавиатуры (`PUT /v1/deal-labels/order`)»; вид — как у справочника «Причини програшу» (бриф). Перетаскивание — тот же приём на нативных событиях, что у закреплённых фильтров (`pinned-filters.tsx`), без новой зависимости.
- Без него: порядок меток, в котором их видят канбан и выбор меток, менялся бы только через API.
- Требование: [Что сделать](../issues/25-labels-settings-page.md#что-сделать), п. 2
- Риски и пробелы test-ов: в happy-dom нет раскладки — тест бросает событие `drop` на строку, но не проверяет, как перетаскивание выглядит и работает в настоящем браузере. Перетаскивания на телефоне (касанием) нет: там остаются кнопки.

## 5. Удаление: подтверждение, затем число сделок из ответа

Code: `apps/web/src/routes/settings/labels-page.tsx:171-180` · key lines: 172, 176
```tsx
  const remove = (label: DealLabelSummary) => {
    setDeleting(null)
    void run(
      () => api.remove(projectId, label.id),
      ({ dealCount }) =>
        dealCount === 0
          ? t('labels.deletedNoDeals', { name: label.name })
          : t('labels.deleted', { name: label.name, count: dealCount }),
    )
  }
```
- Что делает: кнопка «Видалити» в строке только открывает окно «Видалити мітку «…»?» с текстом «Мітку буде знято з усіх угод.» (строка 232). Запрос `DELETE /v1/deal-labels/:id` уходит по кнопке окна. После ответа — сообщение с числом сделок из `dealCount` во множественном числе uk и ru; метка без сделок — своё сообщение.
- Почему здесь: тикет, пункт 2: «удаление настоящее, не в архив (контракт тикета 41): подтверждение «Мітку буде знято з усіх угод», после удаления — сообщение с числом сделок из ответа».
- Без него: метка исчезала бы со всех сделок одним случайным нажатием, без возможности вернуть.
- Требование: [Done when](../issues/25-labels-settings-page.md#done-when), п. 1
- Риски и пробелы test-ов: тест проверяет 2 сделки и 0 сделок; формы «1 угоди» и «5 угод» тестом не проверены, только переводами.

## 6. Что сознательно не меняли

- Своего клиента, фейка и чипа не заводили: экран берёт `useDealLabels`, `useDealLabelsApi`, `LabelChip` и тексты отказов из `components/deal-labels/` тикета 01 (бриф).
- Нового CSS нет: экран собран на классах `directory.css` и `deal-labels.css`. Цвет выбирается списком из восьми названий, а не палитрой кружков.
- `directory-controls.tsx` не правили: его `RenameForm` не умеет показывать ошибку у поля и ограничивает название 80 символами, у меток предел 50 — форма строки своя.

## 7. Как проверено

- `pnpm vitest run apps/web/src/routes/settings/labels-page.test.tsx` — 15 тестов, exit 0.
- `pnpm vitest run apps/web/src/i18n/i18n.test.ts apps/web/src/router.test.tsx apps/web/src/routes/settings/fields/fields-page.test.tsx` — exit 0.
- `pnpm lint`, `pnpm typecheck` — exit 0; `gate fast` — exit 0.
- Мутанты (6): право экрана, право пункта меню, отказ «название занято», подтверждение удаления, сообщение без сделок, перетаскивание — все красные.

## Проверить себя

1. Почему экран проверяет право «воронки» на клиенте, а не по отказу API, как «Причини програшу»?
   - Ответ: читать справочник меток API разрешает всем с правом «угоди: бачити»; список придёт и без права «воронки», отказа не будет — поэтому права берутся из `GET /project/access`.
   - Строки: `apps/web/src/routes/settings/labels-page.tsx:82-83`
2. Почему повтор названия не показывается строкой вверху экрана, а другие отказы показываются?
   - Ответ: `run` не пишет сообщение при `LABEL_NAME_TAKEN` и возвращает отказ форме: та помечает поле названия и показывает текст под ним.
   - Строки: `apps/web/src/routes/settings/labels-page.tsx:143-144`
3. Что увидят канбан и карточки после правки меток на этом экране?
   - Ответ: новые метки — после каждого действия сбрасывается общий кэш справочника `dealLabelsQueryKey`, который читают и они.
   - Строки: `apps/web/src/routes/settings/labels-page.tsx:125-125`
