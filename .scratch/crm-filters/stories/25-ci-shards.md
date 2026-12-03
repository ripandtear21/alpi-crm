# Code story — crm-filters 25: Ускорить CI шардами: lint+typecheck, build, Vitest и Playwright параллельно

Kind: pr · Epic: crm-filters · Ticket: 25 · PR: - · Language: ru

## 1. Что было не так

Задание `verify и build` гоняло lint, typecheck, все Vitest-тесты (≈ 6 мин) и build на одной машине, а `e2e (Playwright)` — все сценарии одним исполнителем (≈ 4,5 мин). CI на PR шёл 6,7 мин по медиане, до 14 с перезапуском. Владелец хочет 3–5 мин: lint+typecheck и build — отдельно, Vitest и Playwright — шардами, кэш pnpm и браузера, `ci-ok` ждёт все задания.
- Требование: [Что сделать](../issues/25-ci-shards.md#что-сделать), [Замер до](../issues/25-ci-shards.md#замер-до)

## 2. Vitest — матрица из шести шардов

Code: `.github/workflows/ci.yml:61-80` · key lines: 62, 66, 68, 80
```yaml
  vitest:
    name: vitest ${{ matrix.shard }}/${{ strategy.job-total }}
    runs-on: ubuntu-latest
    timeout-minutes: 15
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3, 4, 5, 6]
    steps:
      - uses: actions/checkout@v5
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: pnpm
      # Сборочный скрипт embedded-postgres разрешён в pnpm-workspace.yaml (allowBuilds).
      - run: pnpm install --frozen-lockfile
      # Тесты с базой поднимают настоящий PostgreSQL через embedded-postgres;
      # раннер работает не от root, поэтому initdb запускается.
      - run: pnpm vitest run --shard=${{ matrix.shard }}/${{ strategy.job-total }}
```
- Что делает: шесть машин, каждая ставит зависимости (со сборкой embedded-postgres) и запускает свою шестую часть файлов. Число шардов — длина списка `shard`; `N` в команде и в имени задания берётся из `strategy.job-total`, поэтому меняется в одном месте. `fail-fast: false` — красный шард не отменяет остальные, в логе видны все упавшие тесты.
- Почему здесь: тикет называет `ci.yml` и требует матрицу `vitest run --shard=i/N` с N по замеру. Шесть выбраны по запуску 47143207819, где 3, 4 и 6 шардов шли одновременно: самый долгий шард 3,18 / 2,80 / 1,92 мин. При 4 шардах Vitest уже равен самому долгому e2e (2,90) — таблица в «Результат» тикета.
- Без него: Vitest идёт одним заданием ≈ 6 мин, и цель 3–5 мин недостижима.
- Требование: [Что сделать](../issues/25-ci-shards.md#что-сделать), пункт 3; [Done when](../issues/25-ci-shards.md#done-when), пункт 1
- Риски и пробелы test-ов: Vitest делит файлы по хэшу пути, а не по времени — шарды неровные (0,9–1,9 мин), и новый тяжёлый файл может удлинить один шард. Что `--shard` делит файлы всех проектов, а не одного, проверено по коду Vitest 5.1.0 и суммам в логах (159 файлов, 2003 теста — как в `main`), отдельного теста нет.

## 3. Playwright — три шарда со своим стендом и кэшем браузера

Code: `.github/workflows/ci.yml:103-118` · key lines: 107, 112, 116, 118
```yaml
      # Браузер — той версии, которую требует @playwright/test из lock-файла. Кэш браузера с ключом
      # по этой версии; при попадании ставятся только системные библиотеки.
      - name: Версия Playwright
        id: playwright
        run: echo "version=$(pnpm exec playwright --version | cut -d' ' -f2)" >> "$GITHUB_OUTPUT"
      - uses: actions/cache@v4
        id: playwright-cache
        with:
          path: ~/.cache/ms-playwright
          key: playwright-${{ runner.os }}-${{ steps.playwright.outputs.version }}
      - if: steps.playwright-cache.outputs.cache-hit != 'true'
        run: pnpm exec playwright install --with-deps chromium
      - if: steps.playwright-cache.outputs.cache-hit == 'true'
        run: pnpm exec playwright install-deps chromium
      - run: pnpm --filter @alpi/web build
      - run: pnpm exec playwright test --shard=${{ matrix.shard }}/${{ strategy.job-total }}
```
- Что делает: ключ кэша браузера — версия установленного по lock-файлу `@playwright/test`; при попадании скачивание браузера пропускается, ставятся только системные библиотеки. Затем сборка клиента и свой шард сценариев. Общий стенд каждый шард поднимает сам через `e2e/global-setup.ts`.
- Почему здесь: тикет требует 2–3 шарда Playwright и кэш `~/.cache/ms-playwright` с ключом по версии из lock-файла. Три выбраны по тому же замеру: самый долгий шард 2,90 мин против 3,17 при двух.
- Без него: весь e2e идёт одним заданием ≈ 5 мин, браузер скачивается в каждом запуске.
- Требование: [Что сделать](../issues/25-ci-shards.md#что-сделать), пункты 4 и 5; [Done when](../issues/25-ci-shards.md#done-when), пункты 1 и 3
- Риски и пробелы test-ов: Playwright делит по числу тестов, а не по времени — шард 1/3 (desktop, phone-375, fields, crm-api) самый долгий. `phone-375` зависит от `desktop` и попадает в его шард — проверено `playwright test --list --shard=i/3` и логами (21 + 9 + 10 = 40). Общий стенд поднимается и в шардах, где нет desktop и phone-375 (~12 с). Конфликтов стендов нет: шарды — разные машины, стенды берут свободные порты и временную папку.

## 4. Отчёт шарда — артефактом в каждом запуске

Code: `.github/workflows/ci.yml:119-129` · key lines: 123, 125, 129
```yaml
      # Отчёт шарда выгружается в каждом запуске, и в зелёном: HTML-отчёт со снимками экрана
      # (playwright-report/), трассировки и журналы стендов (test-results/stack*.log).
      # Трассировку смотрят через `pnpm exec playwright show-trace <trace.zip>`.
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: e2e-report-${{ matrix.shard }}
          path: |
            test-results/
            playwright-report/
          retention-days: 14
```
- Что делает: HTML-отчёт шарда со снимками, трассировки и журналы стендов выгружаются и в зелёном запуске под именем с номером шарда.
- Почему здесь: тикет просит отчёт с `if: always()`, имя с номером шарда (`upload-artifact@v4` не принимает одинаковые имена от заданий матрицы) и записать выбор reporter и срока. Выбран `html` на шард: без задания `merge-reports`, которое ждало бы все шарды и удлиняло путь до `ci-ok`; `playwright.config.ts` не менялся. Срок 14 дней — как у прежнего `e2e-traces`.
- Без него: снимков экранов UI-тикетов нет без локального e2e, а локальный полный e2e владелец запретил.
- Требование: [Что сделать](../issues/25-ci-shards.md#что-сделать), пункт 4; [Done when](../issues/25-ci-shards.md#done-when), пункт 2
- Риски и пробелы test-ов: три отдельных HTML-отчёта вместо одного; снимки есть только у сценариев, которые снимают экран сами (crm-rates — 4 снимка, список и канбан в светлой и тёмной теме, в зелёном запуске 47145548016; в артефакте каждый в трёх копиях, всего 12 файлов `*.png`).

## 5. `ci-ok` ждёт все задания

Code: `.github/workflows/ci.yml:154-171` · key lines: 156, 158, 166
```yaml
  ci-ok:
    name: ci-ok
    if: always()
    # Матричное задание даёт один итог на все шарды: success, только если зелёны все.
    needs: [lint, build, vitest, e2e, docker]
    runs-on: ubuntu-latest
    steps:
      - name: Все задания зелёные
        env:
          RESULTS: ${{ join(needs.*.result, ' ') }}
        run: |
          echo "Результаты заданий: $RESULTS"
          for result in $RESULTS; do
            if [ "$result" != "success" ]; then
              echo "::error::Есть незелёное задание: $result"
              exit 1
            fi
          done
```
- Что делает: `ci-ok` запускается всегда и краснеет, если итог любого задания — не `success` (`failure`, `cancelled`, `skipped`). Для матрицы итог один на все шарды.
- Почему здесь: защита `main` и инструмент слияния `land` требуют именно проверку `ci-ok` в `ci.yml`; имена не менялись, поменялся только список `needs`.
- Без него: PR со сломанным шардом сливался бы — проверка ждала бы удалённые `verify` и `e2e (Playwright)` или пропустила бы новые задания.
- Требование: [Что сделать](../issues/25-ci-shards.md#что-сделать), пункт 6; [Done when](../issues/25-ci-shards.md#done-when), пункт 4
- Риски и пробелы test-ов: красная `ci-ok` при упавшем шарде показана запуском 47144518091 с нарочно падающим тестом (коммит отменён). Отмена и пропуск шарда отдельным запуском не показаны — их ловит та же проверка результатов.

## 6. Что сознательно не меняли

- `vitest.config.ts`, конфиги пакетов и `playwright.config.ts` — шардам правка не понадобилась.
- `e2e/global-setup.ts` — общий стенд поднимается в каждом шарде, даже без desktop и phone-375; файла нет в списке тикета.
- Нестабильный тест `apps/api/src/acceptance/crm-tasks.acceptance.test.ts` («9. ключом API…»), упавший во время замера, — не файл этого тикета; записан в «Результат».
- Раздел «CI» в `rules.md` профиля — файл владельца; строка для него в «Результат».

## 7. Как проверено

- Запуск 47143207819 (временный коммит): 3/4/6 шардов Vitest и 2/3 шарда Playwright одновременно — таблица в «Результат».
- Запуск 47144518091 (временный коммит с нарочно падающим тестом): красный только `vitest 1/6`, `ci-ok` — failure; кэш pnpm и браузера — попадание.
- Запуск 47145548016 на итоговом варианте: все задания и `ci-ok` зелёные, 3,07 мин; Vitest 159 файлов / 2003 теста, Playwright 40 — как в `main`; артефакт `e2e-report-3` с 4 снимками экрана crm-rates (12 файлов `*.png` вместе с копиями в `test-results/`).
- `pnpm exec playwright test --list --shard=i/3` — exit 0, 21 + 9 + 10 = 40.
- `gate fast` — exit 0, `[gate] green`.

## Проверить себя

1. Почему число шардов Vitest не записано в команде числом, и что нужно поменять, чтобы перейти на 4 шарда?
   - Ответ: `N` берётся из `strategy.job-total` — числа заданий матрицы; достаточно укоротить список `shard` до `[1, 2, 3, 4]`, имя задания и команда подстроятся сами.
   - Строки: `.github/workflows/ci.yml:62`, `.github/workflows/ci.yml:68`, `.github/workflows/ci.yml:80`
2. Шард `e2e 2/3` отменён, остальные зелёные. Какой будет `ci-ok` и почему?
   - Ответ: красной: итог матрицы `e2e` — не `success`, а проверка пропускает только `success`; `if: always()` запускает `ci-ok` и при незелёных зависимостях.
   - Строки: `.github/workflows/ci.yml:156`, `.github/workflows/ci.yml:158`, `.github/workflows/ci.yml:166`
3. Почему выбран `html` на шард, а не `blob` со слиянием в один отчёт?
   - Ответ: слияние — отдельное задание, которое ждёт все шарды e2e; оно стояло бы на пути к `ci-ok` и удлиняло каждый запуск, а `html` на шард уже настроен в `playwright.config.ts`.
   - Строки: `.github/workflows/ci.yml:123-125`

## 8. Что нашёл review и что осталось

> VERIFIED
> Noted: не проверено запуском, что отменённый или пропущенный шард делает ci-ok красной — вывод по разбору if и needs (ci.yml:154-171).
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 78935 + 84313 = 163248
>
> Не проверено: gate fast в этом раунде (код не менялся); поведение ci-ok при отменённом или пропущенном шарде выведено из if/needs (ci.yml:154-171), отдельным запуском не проверялось.
