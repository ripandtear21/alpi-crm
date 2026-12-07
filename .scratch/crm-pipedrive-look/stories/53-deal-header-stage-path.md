# Code story — crm-pipedrive-look 53: Карточка сделки: шапка в одну строку и полоса этапов на всю ширину

Kind: pr · Epic: crm-pipedrive-look · Ticket: 53 · PR: - · Language: ru

## 1. Что было не так

Проверка вёрстки 2026-12-06 (п. 6 и 8 отчёта) нашла в шапке карточки сделки пять проблем. Заголовок набран около 40 px и занимает две строки. Имя владельца переносится и тут же повторяется в отдельном выборе владельца. Аватар сжат в овал 22×32. Хлебные крошки «Воронка → Етап» мелкие и серые. Шевроны этапов низкие, 22 px. Владелец решил 2026-12-06: будущие этапы остаются серым текстом без фона, серых шевронов не делать.
- Требование: [Что сделать](../issues/53-deal-header-stage-path.md#что-сделать)

## 2. Смена владельца — меню у имени вместо отдельного выбора

Code: `apps/web/src/routes/deals/$dealId/deal-header.tsx:354-404` · key lines: 361, 367, 384, 388, 403
```tsx
  const transfer = (ownerId: string | null) =>
    run(() => api.update(projectId, deal.id, { ownerId }))
  // Нынешний ответственный в меню есть, но не выбирается: смена на него же ничего не меняет.
  const items: MenuItem[] = [
    ...candidates.map((candidate) => ({
      id: candidate.id,
      label: candidate.name,
      disabled: candidate.id === deal.ownerId,
      onSelect: () => void transfer(candidate.id),
    })),
    {
      id: QUEUE,
      label: t('owner.queue'),
      disabled: deal.ownerId === null,
      onSelect: () => void transfer(null),
    },
  ]
  const face = (
    <>
      <span className="deal-card__avatar" aria-hidden="true">
        {deal.ownerId === null ? '—' : initials(name)}
      </span>
      <span className="deal-card__owner-text">
        <span className="deal-card__owner-name">{name}</span>
        <span className="deal-card__owner-label">{t('owner.label')}</span>
      </span>
    </>
  )
  return (
    <div className="deal-card__owner">
      {rights.transfer ? (
        // Смена ответственного — меню у имени, как «Передать право собственности» Pipedrive
        // (тикет crm-pipedrive-look/53); отдельного выбора рядом нет.
        <Menu
          label={t('owner.change', { name })}
          icon={
            <>
              {face}
              <span className="deal-card__owner-caret" aria-hidden="true">
                ▾
              </span>
            </>
          }
          items={items}
          variant="quiet"
          size="sm"
          align="end"
        />
      ) : (
        face
      )}
```
- Что делает: при праве передачи аватар, имя и подпись «Власник» становятся кнопкой общего компонента `Menu` со стрелкой «▾». Пункты меню — те же кандидаты, что были в `<select>`: вошедший пользователь, участники проекта, в конце «Загальна черга». Нынешний ответственный в списке есть, но не выбирается. Выбор шлёт тот же `api.update` с `ownerId`. Без права передачи показываются только аватар, имя и подпись. Имя кнопки — «<имя> — змінити відповідального» (ru: «— передать право собственности»): видимое имя стоит в начале подписи.
- Почему здесь: тикет, пункт 1: «Отдельный выбор владельца убрать: смена владельца — из меню у имени». Файл назван в разделе «Where in code». Почему нынешний ответственный не выбирается — не записано; это решение этого PR, повторный выбор ничего бы не менял.
- Без него: рядом с именем остаётся второй элемент с тем же именем (выбор владельца), и строка не помещается в одну.
- Требование: [Done when](../issues/53-deal-header-stage-path.md#done-when), п. 1
- Риски и пробелы test-ов: тест «смена владельца из меню у имени» передаёт сделку участнику и в общую очередь. Тест «без права передачи» проверяет, что меню нет. Мутанты «нынешний выбирается» и «меню без права» роняют тесты. Клавиатуру меню проверяют тесты самого `ui/menu.tsx`, не этот PR.

## 3. Название — одна строка 26 px с многоточием, сильнее правила каркаса

Code: `apps/web/src/routes/deals/$dealId/deal-card.css:25-56` · key lines: 27, 39, 43, 48, 52, 54, 55
```css
.deal-card__row1 {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
}

.deal-card__title-wrap,
.deal-card__title-form {
  display: flex;
  align-items: center;
  gap: var(--s-1);
  min-width: 0;
  flex: 1;
}

/* Класс с родителем: правило `.app-layout__main h1` каркаса (52 px, перенос) сильнее одного класса. */
.deal-card__head .deal-card__title {
  flex: 0 1 auto;
  min-width: 0;
  margin: 0;
  font-family: inherit;
  font-size: 26px;
  line-height: 32px;
  font-weight: 600;
  letter-spacing: normal;
  overflow: hidden;
  overflow-wrap: normal;
  text-overflow: ellipsis;
  white-space: nowrap;
}
```
- Что делает: первая строка шапки больше не переносится. Название занимает свободное место (`flex: 1; min-width: 0`) и обрезается многоточием, полное название — в `title` у `h1`. Кнопки справа не сжимаются (`flex: none` у `.deal-card__head-actions`). Аватар получил `flex: none` и больше не сжимается в овал. Карандаш — 16 px, вплотную к названию (`gap: var(--s-1)`).
- Почему здесь: тикет, пункт 1: «заголовок 26–28 px, `flex: 1; min-width: 0`, длинное название обрезается многоточием». Селектор с родителем нужен потому, что `.app-layout__main h1` (`layout/app-layout.css`) — элемент и класс — перебивал один класс `.deal-card__title`. Отсюда 40 px и перенос на скриншоте.
- Без него: заголовок остаётся крупным шрифтом каркаса и переносится, кнопки уходят на вторую строку.
- Требование: [Done when](../issues/53-deal-header-stage-path.md#done-when), п. 1 и 3
- Риски и пробелы test-ов: happy-dom считает каскад, но не раскладку. Тест «стили» проверяет правила: `nowrap` строки, 26 px, `ellipsis`, `hidden`, `min-width: 0`, аватар 32×32 без сжатия. Что строка действительно помещается в 1440 px и в панели канбана, проверяют только скриншоты, а их этот PR не делал. Ниже 900 px строка переносится: название — своей строкой, кнопки под ним (`@media (max-width: 900px)`).

## 4. Полоса этапов 30 px, будущие этапы — без фона

Code: `apps/web/src/routes/deals/$dealId/deal-card.css:156-170` · key lines: 157, 164, 167
```css
.deal-card__path-item {
  flex: 1 1 0;
  min-width: 0;
}

.deal-card__stage {
  display: block;
  width: 100%;
  height: 30px;
  border: 0;
  padding: 0 var(--s-3);
  background: transparent;
  color: var(--ink-3);
  font: inherit;
  font-size: 12px;
```
- Что делает: сегменты делят ширину поровну (`flex: 1 1 0`, так было и раньше), высота выросла с 24 до 30 px. Будущие этапы остаются серым текстом без фона. Полное название этапа уже было в `title` кнопки.
- Почему здесь: тикет, пункты 3 и 4, решение владельца 2026-12-06: «серые шевроны не делать».
- Без него: шевроны остаются низкими, 24 px.
- Требование: [Решение владельца](../issues/53-deal-header-stage-path.md#решение-владельца), [Done when](../issues/53-deal-header-stage-path.md#done-when), п. 2
- Риски и пробелы test-ов: тест «каждому этапу полосы — полное название в title» прошёл бы и до PR: `title` был добавлен тикетом 34. Тест стилей проверяет `flex-grow`/`flex-shrink` 1 и высоту 30 px. Обрезаны ли названия при свободном месте, видно только на скриншоте.

## 5. Что сознательно не меняли

- Кнопка «Копіювати посилання» осталась текстовой и стоит в той же строке: `components/copy-link/**` нет в трассе тикета.
- Хлебные крошки остались одной кнопкой «Воронка → Етап», которая открывает окно переноса. Теперь это 13 px цветом ссылки проекта (`--accent-text`, лиловый, как ссылки во всём приложении), а не синим цветом Pipedrive.
- Шаг иконок навигации боковой панели — тикет 61.

## 6. Как проверено

- `pnpm vitest run apps/web/src/routes/deals/$dealId/deal-card-page.test.tsx` — 81 тест, exit 0 (под нагрузкой машины — с `--testTimeout=30000`).
- `pnpm vitest run apps/web/src/i18n/i18n.test.ts apps/web/src/routes/deals/deal-panel.test.tsx` — exit 0.
- Новые тесты на коде `origin/main`: 6 из 8 красные; зелёные — «без права передачи» и «title у этапов», это поведение было и раньше.
- `gate fast` (lint и typecheck) — exit 0.
- Мутанты (7): все красные.

## Проверить себя

1. Почему у заголовка был размер около 40 px, хотя в `deal-card.css` стояло 25 px?
   - Ответ: правило каркаса `.app-layout__main h1` (элемент и класс) сильнее одного класса `.deal-card__title`; поэтому селектор теперь с родителем `.deal-card__head`.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-card.css:42-43`
2. Что увидит пользователь без права передачи сделок на месте владельца?
   - Ответ: аватар, имя и подпись «Власник» без кнопки и без меню: `Menu` рисуется только при `rights.transfer`.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-header.tsx:384-404`
3. Почему у аватара появился `flex: none`, если ширина и высота уже были 32 px?
   - Ответ: в тесной flex-строке элемент сжимается по ширине ниже заданной; так получился овал 22×32.
   - Строки: `apps/web/src/routes/deals/$dealId/deal-card.css:102-105`

## 7. Что нашёл review и что осталось

> VERIFIED
> Noted: отдельного теста клавиатуры для меню владельца нет — оно на общем apps/web/src/ui/menu.tsx, клавиатуру покрывает menu.test.tsx; скриншоты светлой и тёмной темы (пункт 3) не сняты — нет браузерного профиля
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 60132
