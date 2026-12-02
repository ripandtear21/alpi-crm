# Приёмка: тестовые курсы в pnpm seed, итоги в гривнах в канбане и списке

Type: task
Status: done 2026-12-02T23:01Z
PR: #99
Branch: crm-rates/03
Blocked by: 01, 02
Source: .scratch/crm-build/issues/08-payments-epic-scope.md (Ответы владельца (2026-12-02)); .scratch/crm-rates/spec.md («Приёмка владельцем»); .scratch/crm-history/issues/10-acceptance-e2e.md (образец)

## Что сделать

1. `pnpm seed` записывает выдуманные курсы EUR и USD за последние 30 дней (без субботы и воскресенья — чтобы на стенде работало правило выходных), с пометкой `source = 'seed'` и только на даты, где курса ещё нет (строки `nbu` не трогает); в сеть seed не ходит. Флаг `--reset` удаляет строки `source = 'seed'` — договор «удалить только созданное этой командой» (`apps/api/src/cli/seed.ts:3`); настоящая загрузка (тикет 01) строки `seed` перезаписывает.
2. Сквозной автотест сценария приёмки из `spec.md` эпика на настоящем API и embedded PostgreSQL с данными `runSeed`, как `apps/api/src/acceptance/crm-history.acceptance.test.ts`:
   1. Итог колонки канбана в гривнах равен сумме сделок этапа по курсам seed; разбивка по валютам и дата курса на месте.
   2. Итог списка с фильтром этого этапа совпадает с колонкой.
   3. Смена суммы одной EUR-сделки меняет оба итога на `разница × курс EUR`.
   4. Дата «сегодня» — суббота: итог по курсу пятницы.
   5. Задача `rates-nbu` с подменённым ответом НБУ дописывает недостающий день, повтор ничего не дублирует.
3. Короткий прогон экранов на Playwright в `pnpm e2e`: шапка колонки канбана с «≈ N ₴» и подсказкой; строка итогов списка. Новый проект Playwright `crm-rates` со своим стендом и базой, как у `crm-history`.

Тикет не меняет поведения приложения; найденные расхождения чинятся в тикете, которому принадлежит часть, или здесь, если правка мелкая.

## Where in code

- `apps/api/src/seed/**`, `apps/api/src/cli/seed.ts` — курсы seed
- `apps/api/src/acceptance/**` — сценарий
- `e2e/**` — Playwright
- `playwright.config.ts` — проект `crm-rates`

## Done when

- [ ] Тест seed: курсы seed помечены `seed`, `--reset` удаляет только их, строки `nbu` остаются.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/seed/rates.test.ts apps/api/src/acceptance/crm-rates.acceptance.test.ts apps/api/src/cli/seed.test.ts` exit 0 · mac - · 572e7a72cf2a288119271563cd4ddfd5c730cafc
  - evidence: review pass · PR #99 · - - · aad5f962145b539b49b9d00a13b489d47f9b469a
- [ ] Автотест проходит все 5 шагов локально; вывод с кодом выхода приложен к отчёту.
  - evidence: test-run pass · `pnpm vitest run apps/api/src/acceptance/crm-rates.acceptance.test.ts` exit 0 (5 шагов) · mac - · 572e7a72cf2a288119271563cd4ddfd5c730cafc
  - evidence: review pass · PR #99 · - - · aad5f962145b539b49b9d00a13b489d47f9b469a
- [ ] `pnpm e2e` проходит прогон экранов локально; вывод с кодом выхода приложен к отчёту.
  - evidence: test-run pass · `pnpm e2e e2e/crm-rates-acceptance.spec.ts` exit 0 (2 passed) · mac - · 572e7a72cf2a288119271563cd4ddfd5c730cafc
  - evidence: review pass · PR #99 · - - · aad5f962145b539b49b9d00a13b489d47f9b469a
- [ ] Тест падает, если сломать защиту: если правило выходных заменить на «курс ровно на дату», шаг 4 красный (проверено один раз, результат в «Результат»).
  - evidence: test-run pass · мутант rate_date = date в apps/api/src/rates/store.ts:59: `pnpm vitest run apps/api/src/acceptance/crm-rates.acceptance.test.ts` exit 1, красный только шаг 4 · mac - · 572e7a72cf2a288119271563cd4ddfd5c730cafc
  - evidence: review pass · PR #99 · - - · aad5f962145b539b49b9d00a13b489d47f9b469a
- [ ] Задание CI зелёное на ветке (ссылка на запуск).
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46988069854 · ci - · aad5f962145b539b49b9d00a13b489d47f9b469a
- [x] (manual) Владелец прошёл сценарий «Приёмка владельцем» из `spec.md` руками на `pnpm seed` и подтвердил приёмку (отметка с датой в этом тикете).
  - evidence: owner-check pass · 2026-12-03: Pass, mac, стенд main ed6caa5, pnpm seed, 2026-12-03. Менеджер Максим Бондаренко: 1) канбан — «Сплатив бронювання» ≈ 4 910,10 ₴, подсказка «100 € - курс НБУ на 03.12.2026»; 2) список с фильтром «Етап = Сплатив бронювання» и «Статус = Відкрита» — «1 угода ≈ 4 910,10 ₴», как колонка; 3) сумма сделки 100 → 150 € — оба итога 7 365,15 ₴; 4) в «Налаштування» ничего нового; 5) субботу руками не проверял (четверг), покрыто шагом 4 автотеста и мутантом. Замечания, не блокируют: без «Статус = Відкрита» итог списка не совпадает с канбаном (список по умолчанию берёт все статусы); фильтр списка сбрасывается после перехода в карточку и обратно. · mac dev · ed6caa5
- [ ] `pnpm verify` зелёный.
  - evidence: test-run pass · `pnpm verify` exit 0 (1632 теста) · mac - · 572e7a72cf2a288119271563cd4ddfd5c730cafc
  - evidence: review pass · PR #99 · - - · aad5f962145b539b49b9d00a13b489d47f9b469a
  - evidence: ci-check pass · https://github.com/ripandtear21/alpi-crm/actions/runs/46988069854 · ci - · aad5f962145b539b49b9d00a13b489d47f9b469a

## Результат

- Курсы seed: `apps/api/src/seed/rates.ts` — `planSeedRates` (будни последних 30 календарных дней до «сегодня» по Киеву включительно, EUR и USD; курс выдуманный, четыре знака, зависит только от даты), `writeSeedRates` (`source = 'seed'`, `on conflict do nothing` — строки `nbu` и уже записанные строки seed не меняются), `resetSeedRates` (удаляет только `source = 'seed'`). `runSeed` (`apps/api/src/cli/seed.ts`) пишет курсы до пользователей и проектов, `--reset` удаляет их; в сеть seed не ходит. Настоящая загрузка (`apps/api/src/rates/store.ts`, `saveRates`) строки seed перезаписывает — это проверяет шаг 5 приёмки.
- Сквозной автотест: `apps/api/src/acceptance/crm-rates.acceptance.test.ts`, 5 шагов. Ожидаемые итоги тест считает сам: сделки этапа — выдачей `GET /v1/deals`, курс — строкой `exchange_rate` на последний будний день, гривны — целыми копейками. Шаг 4 подменяет только `Date` на полдень последней субботы по Киеву. Шаг 5 предзагружает курсы `nbu` по сегодня и проверяет, что задача `rates-nbu` запрашивает только завтра, а повтор не запрашивает ничего.
- Прогон экранов: `e2e/crm-rates-acceptance.spec.ts`, проект Playwright `crm-rates` со своим стендом и базой (`playwright.config.ts`).
- **Ручная приёмка, шаг 2 spec:** в списке сделок нужен фильтр «Етап = …» **и «Статус = Відкрита»**. Колонка канбана считает только открытые сделки (`apps/api/src/deals/board.ts:201`, статус по умолчанию `open`), а список по умолчанию запрашивает `status=any` (`apps/web/src/routes/deals/list/lists-api.ts:235`). В seed у этапов есть выигранные и проигранные сделки, поэтому с одним фильтром «Етап» итог списка с колонкой не совпадёт. Автотест и e2e используют оба условия.
- Менеджер сценария: у части менеджеров seed (объём 1/20) нет своей открытой EUR-сделки с суммой — суммы в seed есть только у этапов счёта и брони. Автотест берёт первого менеджера, у которого такая сделка есть.
- Мутант правила выходных (проверено 2026-12-03, один прогон): в `apps/api/src/rates/store.ts:59` условие `rate_date <= date` заменено на `rate_date = date` («курс ровно на дату»). `pnpm vitest run apps/api/src/acceptance/crm-rates.acceptance.test.ts` завершился с кодом 1: упал ровно шаг 4 (`AssertionError: expected null to be '2026-11-27'`), шаги 1–3 и 5 зелёные (сегодня четверг — курс на дату есть). Мутант откачен.
