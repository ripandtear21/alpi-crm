# Code story — crm-deals 21: Сделка без контакта: экраны

Kind: pr · Epic: crm-deals · Ticket: 21 · PR: - · Language: ru

## 1. Что было не так

Сервер после crm-deals/20 хранит сделку без контакта, а экраны контакт требовали. Создать сделку с одним названием было нельзя, добавить человека позже — тоже. Контакт удалялся только вместе со своими сделками.
- Требование: [Что сделать](../issues/21-deal-without-contact-screens.md#что-сделать)

## 2. Новая сделка: контакт необязателен, но введённое не теряется

Code: `apps/web/src/routes/deals/new-deal-dialog.tsx:355-364` · key lines: 356, 360, 361
```tsx
    if (createsContact && firstName.trim() === '') {
      setError({ text: t('newDeal.firstNameRequired') })
      return
    }
    // Имя набрали, а контакт из списка не выбрали: молча создать сделку без него нельзя.
    if (!isNewContact && chosen === null && text !== '') {
      setError({ text: t('newDeal.contactNotChosen') })
      return
    }
    if (isNewContact && phone.trim() !== '' && phoneText(phone) === null) {
```
- Что делает: останавливает сохранение в двух случаях: у нового контакта что-то введено, но нет имени; имя в поиске набрано, а контакт не выбран. В остальных случаях контакт может быть пустым.
- Почему здесь: пункт 1 тикета оставляет обязательным только название. Два отказа — решение исполнителя, они в «Результате».
- Без него: менеджер набрал бы имя клиента, а сделка молча создалась бы без него.
- Требование: [Что сделать](../issues/21-deal-without-contact-screens.md#что-сделать)
- Риски и пробелы test-ов: клиента выбрали, потом открыли «Новий контакт» и оставили пустым — сделка создастся без контакта. Отдельного test-а на это нет.

## 3. Карточка: добавить или заменить контакт

Code: `apps/web/src/routes/deals/$dealId/deal-contact.tsx:61-74` · key lines: 62, 66, 69, 72
```tsx
  const attach = async (contactId: string) => {
    if (saving) return
    setSaving(true)
    setError(null)
    const failure = await card.act(() =>
      api.update(projectId, deal.id, { primaryContactId: contactId }),
    )
    setSaving(false)
    if (failure === null) onDone()
    else {
      setError(failure)
      setRefused(true)
    }
  }
```
- Что делает: ставит контакт в сделку. Второе нажатие, пока идёт запрос, ничего не отправляет. При отказе поиск остаётся открытым, рядом причина; `refused` держит кнопку повтора на экране и во время нового запроса.
- Почему здесь: пункт 2 тикета: выбрать существующего или создать, заменить. Один код служит всем трём случаям.
- Без него: после отказа созданный контакт остался бы без сделки, и пользователь об этом не узнал бы.
- Требование: [Что сделать](../issues/21-deal-without-contact-screens.md#что-сделать)
- Риски и пробелы test-ов: поиск закрыли после отказа — созданный контакт останется в списке контактов без сделки.

## 4. Карточка: нет контакта и скрытый контакт — разные случаи

Code: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:968-971` · key lines: 968, 969, 971
```tsx
  const shown = contact !== null && !card.contactHidden
  const none = card.deal.primaryContactId === null
  const canChange =
    card.rights.edit && (shown || (none && can(card.permissions, 'contacts', 'view')))
```
- Что делает: разделяет «контакт виден», «контакта нет» и «контакт скрыт». Добавлять можно только при пустом контакте и праве видеть контакты. Скрытый не меняется.
- Почему здесь: тикет запрещает говорить «Контакту немає» о скрытом контакте.
- Без него: роль без доступа к клиенту решила бы, что контакта нет, и поставила бы другого вместо настоящего.
- Требование: [Что не менять](../issues/21-deal-without-contact-screens.md#что-не-менять)
- Риски и пробелы test-ов: это только показ. Права проверяет сервер, его код в этом PR не менялся.

## 5. Список: контакт правится в ячейке

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:613-617` · key lines: 614, 615, 616
```tsx
    if (key === 'contact') {
      const hidden = row.primaryContactId !== null && row.contactName === null
      if (!rights.edit || hidden || !can(permissions, 'contacts', 'view')) return null
      return recordEditor('contact', row.primaryContactId, label, (primaryContactId) =>
        updateDeal(row, { primaryContactId }),
```
- Что делает: открывает в ячейке «Контакт» поиск записи — тот же, что у организации. Пустой выбор снимает контакт. Скрытый контакт не правится.
- Почему здесь: пункт 3 тикета: правка на месте работает и для пустого контакта; `list/inline-cell.tsx` назван среди файлов тикета.
- Без него: контакт из списка поставить нельзя, нужно открывать карточку каждой сделки.
- Требование: [Что сделать](../issues/21-deal-without-contact-screens.md#что-сделать)
- Риски и пробелы test-ов: контакт-участник отклоняется сервером. Test берёт этот отказ у подставного API.

## 6. Список: Enter выбирает, следующий Enter сохраняет

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:215-226` · key lines: 219, 225
```tsx
    const target = event.target as HTMLElement
    if (
      event.key === 'Enter' &&
      // Этим Enter поле уже выбрало вариант из списка: сохранит следующий.
      !event.defaultPrevented &&
      !event.nativeEvent.isComposing &&
      target.tagName !== 'TEXTAREA' &&
      target.tagName !== 'BUTTON'
    ) {
      event.preventDefault()
      void commit(true)
    }
```
- Что делает: сохраняет ячейку по Enter, но не тем нажатием, которым поле уже выбрало вариант из списка.
- Почему здесь: одно нажатие получают и поле поиска, и форма ячейки. Дефект нашла проверка PR #486, он описан в «Результате».
- Без него: форма видела прежнее значение и закрывала редактор без запроса: выбранный контакт пропадал.
- Требование: [Что сделать](../issues/21-deal-without-contact-screens.md#что-сделать)
- Риски и пробелы test-ов: правило общее для всех ячеек списка; test-ы с клавиатуры есть у контакта и организации.

## 7. Удаление контакта: что станет со сделками

Code: `apps/web/src/routes/contacts/$contactId/contact-card-page.tsx:470-495` · key lines: 470, 483, 494
```tsx
  const choice = choices.includes(picked) ? picked : choices[0]
  const withDeals = deals.length > 0 && choice === 'trash'

  async function confirm() {
    setError(null)
    setSending(true)
    try {
      await api.removeContact(
        projectId,
        contact.id,
        deals.length === 0
          ? null
          : withDeals
            ? { deals: 'trash', confirm: deals.map((deal) => deal.id) }
            : { deals: 'keep' },
      )
      onRemoved()
    } catch (failure) {
      if (failure instanceof ContactsApiError && failure.code === 'CONTACT_HAS_DEALS') {
        const asked = readAsked(failure.details)
        queryClient.setQueryData<ContactRemoval>(
          removalKey,
          (current) => current && { ...current, ...asked },
        )
        setChanged(true)
      } else setError(errorText(failure))
```
- Что делает: берёт выбранный вариант, а если он роли недоступен — единственный доступный. Удаление со сделками отправляет ровно показанный список. Список устарел — показывает новый и ждёт повторного подтверждения.
- Почему здесь: пункт 4 тикета: выбор с вариантом «оставить» по умолчанию. Подтверждение списком — правило сервера.
- Без него: в корзину могла бы уйти сделка, которой пользователь в окне не видел.
- Требование: [Что сделать](../issues/21-deal-without-contact-screens.md#что-сделать)
- Риски и пробелы test-ов: если после отказа сервера остался только вариант «вместе», окно переключится на него. Об этом говорят текст «список змінився» и надпись на кнопке; отдельного test-а нет.

## 8. Что сознательно не меняли

- API и база: они готовы в crm-deals/20.
- Подписи и сами поля контакта: ими занят crm-deals/23, товарами — crm-deals/22.
- Поле «Угода без контакту» в заявках не добавлено: так сказано в тикете.

## 9. Как проверено

- `pnpm vitest run apps/web/src --maxWorkers 1 --testTimeout 60000` — exit 0, 2633 test-а.
- После доработки — `pnpm vitest run` по файлам списка, карточки сделки, новой сделки и текстов, exit 0. Десять новых test-ов падали до правок.
- `gate fast` (lint и typecheck) — exit 0.
- Восемь намеренных поломок правил по одной — каждую поймал test.
- 20 снимков 390 и 1440 px в светлой и тёмной теме: `.scratch/crm-deals/evidence/21-*`.
- Не проверено: живой сервер с базой, e2e и живая программа чтения с экрана.

## Проверить себя

1. Почему список сделок в открытом окне удаления нельзя просто обновить самому?
   - Ответ: пользователь подтверждает то, что прочитал. Устаревший список отклоняет сервер, и окно просит подтвердить новый.
   - Строки: `apps/web/src/routes/contacts/$contactId/contact-card-page.tsx:470-495`
2. У сделки есть контакт, но роль его не видит. Почему ей не предлагают «Додати контакт»?
   - Ответ: контакт у сделки уже есть, и новый заменил бы его. Добавлять можно, только когда контакта действительно нет.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-sidebar.tsx:968-971`
3. В новой сделке набрали «Мар» в поиске контакта и нажали «Створити угоду». Что произойдёт и почему?
   - Ответ: сделка не создастся, появится просьба выбрать контакт или очистить поле. Иначе набранное имя пропало бы без предупреждения.
   - Строки: `apps/web/src/routes/deals/new-deal-dialog.tsx:355-364`

## 10. Что нашёл review и что осталось

> VERIFIED
>
> PR #486, узкая перепроверка головы 06453321: все четыре замечания исправлены. Контакт и организация, выбранные в списке с клавиатуры, сохраняются.
>
> Act on: none
> CI: прогон 51522856527 на b1c1e5bf — зелёный.
>
> Could not verify: живой браузер, программа чтения с экрана, вид подсказки в узкой колонке
> Consider: `apps/web/src/routes/deals/list/inline-cell.tsx:894` — в списке контактов у ячейки «Организация» нет подсказки о сохранении и возврата фокуса после «×» (low)
> Noted: none
> Dismissed: none
> Review depth: low — default: the profile has no review.depth.wave, scale 2026-12
> Review tokens: 214030

Code: `apps/web/src/routes/deals/list/inline-cell.tsx:894-894` · key lines: 894

```tsx
            <RecordPicker
```
