import { defineConfig, devices } from '@playwright/test'

// Сквозной тест приёмки (тикет crm-deals/16): `pnpm e2e` — сборка клиента, затем Playwright.
// Стенд (своя база, pnpm seed, API, клиент) поднимает e2e/global-setup.ts на каждый запуск;
// сценарий crm-fields/09 поднимает себе второй такой же (e2e/support/stack-process.ts).
// Сценарий идёт по шагам на одних данных, поэтому исполнитель один и повторов нет.
export default defineConfig({
  testDir: './e2e',
  testMatch: '*.spec.ts',
  globalSetup: './e2e/global-setup.ts',
  outputDir: './test-results',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    ...devices['Desktop Chrome'],
    locale: 'uk-UA',
    // Пояс браузера — пояс проекта seed: иначе CRM предлагает сменить часовой пояс, а введённое
    // время понимает иначе, чем ждут сценарии (тикет crm-build/35).
    timezoneId: 'Europe/Kyiv',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  // Порядок проектов задаёт деление на шарды CI (`--shard=i/N`, тикет crm-filters/28). Каждый
  // файл — один serial-сценарий, его тесты не разносятся по шардам. Playwright режет общий
  // список файлов в порядке проектов на N частей поровну по числу тестов, а тесты проекта-
  // зависимости desktop в этом счёте не участвуют: они идут в шард phone-375 сверх его доли.
  // Поэтому desktop и phone-375 стоят последними: так их 10 тестов (≈30 с плюс общий стенд)
  // попадают в шард к короткому хвосту списка, а не к самым долгим файлам в начале. Новый
  // проект — перед ними; после него сверить деление: `pnpm exec playwright test --list
  // --shard=i/N` и время файлов по отчётам шардов.
  projects: [
    {
      // Сценарий приёмки конструктора полей (тикет crm-fields/09): свой стенд и своя база —
      // поднимает фикстура в самом файле, от проектов выше не зависит. Прогон на 375 px — там же,
      // своей вкладкой.
      name: 'fields',
      testMatch: 'fields-acceptance.spec.ts',
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      // Экраны сценария приёмки crm-api (тикет crm-api/08): ключ API, вебхук, журнал доставок,
      // отключённый вебхук. Свой стенд и своя база, приёмник событий — в самом файле.
      name: 'crm-api',
      testMatch: 'crm-api-acceptance.spec.ts',
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      // Экраны сценария приёмки crm-intake (тикет crm-intake/11): источник и ключ, журнал
      // источника, регистрации в карточке, «Дублі», слияние с конфликтующими сделками и откат.
      // Свой стенд и своя база, тестовый источник — в самом файле.
      name: 'crm-intake',
      testMatch: 'crm-intake-acceptance.spec.ts',
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      // Экраны сценария приёмки crm-history (тикет crm-history/10): «Скасувати» в окне массовой
      // операции с предпросмотром и отчётом, «Історія операцій», откат изменений ключа за период
      // на экране ключей API. Свой стенд и своя база, автоматизация с ключом — в самом файле.
      name: 'crm-history',
      testMatch: 'crm-history-acceptance.spec.ts',
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      // Экраны сценария приёмки crm-rates (тикет crm-rates/03): итог в гривнах в шапке колонки
      // канбана и в строке итогов списка по курсам pnpm seed. Свой стенд и своя база.
      name: 'crm-rates',
      testMatch: 'crm-rates-acceptance.spec.ts',
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      // Экраны сценария приёмки crm-tasks (тикет crm-tasks/13): вкладка «Задача» и «Фокус»,
      // метка следующей задачи и её окна, экран «Задачі» с массовым «Виконано», перетаскивание
      // в календаре, колокольчик. Свой стенд и своя база; пояс браузера — пояс проекта seed.
      name: 'crm-tasks',
      testMatch: 'crm-tasks-acceptance.spec.ts',
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      // Экраны сценария приёмки crm-filters (тикет crm-filters/11): меню «Фільтр» с вкладками и
      // поиском, новый фильтр с относительной датой и группой «АБО», возврат из карточки сделки
      // и переход в канбан, закреплённые, сортировка, «Показати закриті угоди» и отметка
      // застоявшейся сделки на канбане, меню экрана «Задачі», «Попередній перегляд» и столбцы
      // фильтра. Свой стенд и своя база; пояс браузера — пояс проекта seed. Трасса и снимки при
      // падении — общие настройки `use` выше.
      name: 'crm-filters',
      testMatch: 'crm-filters-acceptance.spec.ts',
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      // Быстрое добавление «+» в шапке (тикет crm-pipedrive-look/21): на экране «Задачі» P —
      // новый контакт, N — заметка к нему; снимки меню в светлой и тёмной теме. Общий стенд
      // e2e/global-setup.ts; свой контакт с уникальным именем — сделок и данных основного
      // сценария не трогает, поэтому от desktop не зависит.
      name: 'quick-add',
      testMatch: 'quick-add.spec.ts',
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      // Свой часовой пояс (тикет crm-build/35): компьютер менеджера — в Нью-Йорке, проект — в
      // Киеве. Общий стенд e2e/global-setup.ts; свои менеджер, контакт и задачи, сделок не создаёт —
      // с основным сценарием не пересекается. Пояса вкладок задаёт сам сценарий.
      name: 'personal-time-zone',
      testMatch: 'personal-time-zone.spec.ts',
    },
    {
      // Экраны сценария приёмки crm-pipedrive-look (тикет crm-pipedrive-look/38) менеджером без
      // прав администратора: вход и меню, личные настройки форматов, канбан и боковая панель,
      // «Програно», закреплённые и форматированные заметки, «+» и клавиши, правка суммы в
      // ячейке, задачи, «Власник», картинка в заметке. Свой стенд и своя база; пояс браузера —
      // пояс проекта seed.
      name: 'crm-pipedrive-look',
      testMatch: 'crm-pipedrive-look-acceptance.spec.ts',
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      // Основной сценарий приёмки на общем стенде e2e/global-setup.ts.
      name: 'desktop',
      testMatch: 'acceptance.spec.ts',
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      // Шаги 2–3 на телефоне: канбан вкладками, смена этапа через меню карточки. После
      // основного сценария: шаг 7 архивирует весь «Новий лід», созданный до сегодня.
      name: 'phone-375',
      testMatch: 'phone.spec.ts',
      dependencies: ['desktop'],
      use: { viewport: { width: 375, height: 812 }, hasTouch: true },
    },
  ],
})
