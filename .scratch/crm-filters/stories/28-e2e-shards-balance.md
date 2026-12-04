# Code story — crm-filters 28: Довести шарды e2e в CI: равномерное деление, одна сборка клиента, кэш библиотек Chromium

Kind: pr · Epic: crm-filters · Ticket: 28 · PR: - · Language: ru

## 1. Что было не так

Шарды e2e (задание `e2e` в `.github/workflows/ci.yml`, три параллельные машины с Playwright) на PR тикетов иногда шли 10–14 мин. Замер «до» показал, где уходило время: в шаге `playwright install-deps chromium`. Этот шаг ставит системные библиотеки Chromium через `apt-get` и на зеркале Ubuntu висел 8–14 мин (запуски 47176795996, 47168181496, 47232350819). Сами тесты шли 1–2 мин. В обычных запусках весь CI занимал 2:28–2:53. Кроме того, шард 1/3 всегда был самым долгим: в него попадал 21 тест из 40 и три самых долгих файла. Ещё каждый шард сам собирал клиент.
- Требование: [Что сделать](../issues/28-e2e-shards-balance.md#что-сделать)

## 2. Задание build отдаёт клиент и версию Playwright

Code: `.github/workflows/ci.yml:46-70` · key lines: 50, 51, 62, 63, 64, 65, 67, 68
```yaml
  build:
    name: build
    runs-on: ubuntu-latest
    timeout-minutes: 10
    outputs:
      playwright: ${{ steps.playwright.outputs.version }}
    steps:
      - uses: actions/checkout@v5
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm build
      # Версия @playwright/test из lock-файла, например 1.65.1.
      - name: Версия Playwright
        id: playwright
        run: echo "version=$(pnpm exec playwright --version | cut -d' ' -f2)" >> "$GITHUB_OUTPUT"
      - uses: actions/upload-artifact@v4
        with:
          name: web-dist
          path: apps/web/dist/
          if-no-files-found: error
          retention-days: 1
```
- Что делает: после `pnpm build` выгружает собранный клиент `apps/web/dist` артефактом `web-dist`. Если папки нет, шаг падает (`if-no-files-found: error`). Версию `@playwright/test` из lock-файла задание отдаёт выходом `playwright`.
- Почему здесь: пункт 3 тикета требует брать `apps/web/dist` артефактом существующего задания `build` и не заводить новое задание сборки. Версию Playwright отдаёт тоже `build`, потому что `container.image` задания не может прочитать шаги своего же задания, а `needs` — может.
- Без него: шарды e2e должны были бы собирать клиент сами. Образ контейнера пришлось бы писать с версией вручную, и после обновления `@playwright/test` браузер в образе разошёлся бы с тестовым раннером.
- Требование: [Done when](../issues/28-e2e-shards-balance.md#done-when), пункт 2
- Риски и пробелы test-ов: локально ci.yml проверен только разбором YAML. Работу проверил ручной запуск 47247455481: артефакт 657 КБ скачан во всех трёх шардах.

## 3. Шард e2e — в образе Playwright, после build

Code: `.github/workflows/ci.yml:103-131` · key lines: 105, 107, 112, 113, 114, 127, 130
```yaml
    name: e2e ${{ matrix.shard }}/${{ strategy.job-total }}
    # Клиент шард не собирает: берёт apps/web/dist артефактом задания build.
    needs: build
    runs-on: ubuntu-latest
    timeout-minutes: 10
    # Chromium и его системные библиотеки уже в образе Playwright той же версии, что
    # @playwright/test в lock-файле: шаг apt (`playwright install-deps`) зависал на зеркале apt
    # до 15 мин (тикет crm-filters/28). --user 1001 — пользователь раннера: initdb embedded
    # PostgreSQL не запускается от root, а рабочая папка принадлежит этому пользователю.
    container:
      image: mcr.microsoft.com/playwright:v${{ needs.build.outputs.playwright }}-noble
      options: --user 1001 --ipc=host
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3]
    steps:
      - uses: actions/checkout@v5
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - uses: actions/download-artifact@v4
        with:
          name: web-dist
          path: apps/web/dist/
      - run: pnpm exec playwright test --shard=${{ matrix.shard }}/${{ strategy.job-total }}
```
- Что делает: шард ждёт `build` и запускается в контейнере `mcr.microsoft.com/playwright` той версии, которую отдал `build`. Chromium и системные библиотеки уже есть в образе. Удалены кэш браузера, `install-deps chromium` / `install --with-deps` и сборка клиента. Клиент шард скачивает из `web-dist`. Лимит задания снижен с 15 до 10 мин.
- Почему здесь: пункт 4 тикета требует не ставить заново системные библиотеки дольше необходимого. Оркестратор приложил к брифу факт: `install-deps` висел ~15 мин на зеркале apt. Почему не кэш `.deb`: `install-deps` всё равно вызывает `apt-get update`, то есть обращается к тому же зеркалу. `--user 1001` нужен, потому что embedded PostgreSQL не запускает `initdb` от root (это записано и в комментарии задания `vitest`).
- Без него: шард по-прежнему зависел бы от зеркала apt, и запуск растягивался бы до 10–18 мин или отменялся по лимиту.
- Требование: [Done when](../issues/28-e2e-shards-balance.md#done-when), пункты 2, 3, 4
- Риски и пробелы test-ов: время установки не исчезло, а перешло в скачивание образа (`docker pull` 15–17 с, вся фаза Initialize containers 19–27 с). Это сравнимо с прежним `install-deps` (9–32 с), но не зависит от apt. `--user 1001` опирается на uid пользователя раннера GitHub; если GitHub его сменит, шарды упадут на checkout или initdb. Шарды стартуют после `build`, на 20–22 с позже.

## 4. desktop и phone-375 — в конце списка проектов

Code: `playwright.config.ts:25-33` · key lines: 27, 28, 29
```ts
  // Порядок проектов задаёт деление на шарды CI (`--shard=i/N`, тикет crm-filters/28). Каждый
  // файл — один serial-сценарий, его тесты не разносятся по шардам. Playwright режет общий
  // список файлов в порядке проектов на N частей поровну по числу тестов, а тесты проекта-
  // зависимости desktop в этом счёте не участвуют: они идут в шард phone-375 сверх его доли.
  // Поэтому desktop и phone-375 стоят последними: так их 10 тестов (≈30 с плюс общий стенд)
  // попадают в шард к короткому хвосту списка, а не к самым долгим файлам в начале. Новый
  // проект — перед ними; после него сверить деление: `pnpm exec playwright test --list
  // --shard=i/N` и время файлов по отчётам шардов.
  projects: [
```
- Что делает: только меняет порядок. Блоки проектов desktop и phone-375 перенесены из начала `projects` в конец (`playwright.config.ts:80-93`), их настройки не менялись. Деление `--list --shard=i/3` было 21/9/10 тестов, стало 11/14/15. Шаг тестов самого долгого шарда занимал 2:06–2:15, в ручном запуске — 1:41.
- Почему здесь: пункт 2 тикета разрешает менять деление в `playwright.config.ts`. `fullyParallel: true` не помогает: каждый файл — `test.describe.serial`, и Playwright не разносит такой файл по шардам. Разбивать файлы или добавлять шарды цель тикета не требует: самый долгий файл со своим стендом занимает около 51 с.
- Без него: шард 1/3 по-прежнему набирал бы 21 тест и три самых долгих файла.
- Требование: [Done when](../issues/28-e2e-shards-balance.md#done-when), пункты 4, 5
- Риски и пробелы test-ов: деление зависит от порядка проектов и от числа тестов в файлах. Новый проект или тест может снова перекосить шарды. Комментарий говорит, где ставить новый проект и как сверить деление. Тест на это не написан.

## 5. Что сознательно не меняли

- `ci-ok`: `needs` и условие остались прежними. Если упадёт `build`, шарды e2e получат `skipped`, и `ci-ok` станет красным.
- `e2e/global-setup.ts`: общий стенд (~11 с) по-прежнему поднимается в каждом шарде, хотя нужен только шарду с desktop/phone-375. Тикет разрешает менять этот файл, только если этого требует деление, а деление этого не требует.
- Файлы `e2e/*.spec.ts` не тронуты, число тестов осталось 40.

## 6. Как проверено

- `pnpm exec playwright test --list --shard=i/3` до и после перестановки — exit 0: 21/9/10 и 11/14/15, всего 40 тестов в 8 файлах.
- `pnpm lint`, `pnpm exec tsc -p e2e/tsconfig.json` — exit 0. `gate fast` (lint и typecheck) — exit 0.
- Ручной запуск CI на ветке 47247455481 (`workflow_dispatch`, коммит 115639a) — зелёный: шарды 2:17 / 2:24 / 2:15, весь CI 2:52, 40 тестов. Замер на запуске PR допишет оркестратор.

## Проверить себя

1. Почему версия образа Playwright приходит из задания `build`, а не из шага в самом задании `e2e`?
   - Ответ: образ контейнера выбирается до первого шага задания, и `container.image` читает только `needs`, `matrix` и подобные контексты. Поэтому версию из lock-файла вычисляет `build` и отдаёт выходом.
   - Строки: `.github/workflows/ci.yml:50-51`
2. Почему перестановка проектов desktop и phone-375 в конец разгрузила шард 1/3?
   - Ответ: Playwright делит файлы поровну по числу тестов, но 9 тестов проекта-зависимости desktop в этот счёт не входят и идут в шард phone-375 сверх доли. Пока phone-375 стоял первым, этот лишний груз доставался шарду 1/3 вместе с долгими файлами.
   - Строки: `playwright.config.ts:27-30`
3. Что изменилось для шарда, если зеркало apt снова зависнет?
   - Ответ: ничего: шард больше не вызывает apt. Chromium и библиотеки он берёт из образа, а образ скачивается с MCR.
   - Строки: `.github/workflows/ci.yml:108-114`

## 7. Что нашёл review и что осталось

> VERIFIED
> Noted: [low] .scratch/crm-filters/issues/28-e2e-shards-balance.md:47 — пункт 5 подтверждён локальным playwright test --list, а не отчётами шардов CI; в логах PR-запуска 47248819382 — 11+14+15 = 40 passed, evidence ci-check добавляется к тикету. [low] .github/workflows/ci.yml:114 — --user 1001 опирается на uid пользователя раннера GitHub; риск записан в «Результат».
> Review depth: low — default: the profile has no review.depth.wave
> Review tokens: 67665
> Не смог проверить: actionlint не установлен; реальное падение build → красный ci-ok проверено только разбором needs и условия ci-ok; полный e2e локально запрещён правилами.

Code: `.scratch/crm-filters/issues/28-e2e-shards-balance.md:48-48` · key lines: 48

```md
  - evidence: test-run pass · `pnpm exec playwright test --list` exit 0 (Total: 40 tests in 8 files; шарды 11+14+15, на main 21+9+10) · mac - · 0451ad807d09cc8d83a4b68db353a2e714c49396
```

Code: `.github/workflows/ci.yml:114-114` · key lines: 114

```yml
      options: --user 1001 --ipc=host
```
