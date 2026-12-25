import {
  type DateFormat,
  DEFAULT_DATE_FORMAT,
  DEFAULT_TIME_FORMAT,
  FALLBACK_LANGUAGE,
  instantOf,
  type Language,
  STARTER_CURRENCIES,
  type TimeFormat,
  wallClockIn,
} from '@alpi/shared'

// Формат дат, времени, чисел и денег по личным настройкам (тикет crm-pipedrive-look/04;
// .scratch/crm-pipedrive-look/spec.md, «Личные настройки: формат дат и денег»). Все даты, время
// и суммы интерфейса идут через этот модуль; экраны переводят на него тикеты 05, 39 и 40.
//
// - `dmy` — 04.12.2026, 10 455 €, 0,50 €; слова (день недели, месяц) — на языке интерфейса.
// - `us` — как Pipedrive «English (US)»: Dec 4, 2026, €10,455, €0.50; слова — по-английски.
// - `24h` — 15:13; `12h` — 3:13 PM (AM/PM латиницей при любом языке, как в спецификации).
// - «Через 3 дні», «вчора» (formatRelativeDays) — фраза, а не запись даты: всегда на языке
//   интерфейса.
//
// Значение даты:
// - строка `YYYY-MM-DD` — календарный день (срок сделки, дата задачи): показывается как есть,
//   без сдвига часового пояса;
// - строка `HH:MM` или `HH:MM:SS` (только formatTime) — время на часах (время задачи);
// - остальное (ISO-момент, Date, миллисекунды) — момент времени, показывается в часовом поясе
//   `timeZone` настроек. Он обязателен (тикет crm-build/35): место, которое пояс не назвало, не
//   собирается, а не показывает время часами компьютера.

export interface FormatSettings {
  language: Language
  dateFormat: DateFormat
  timeFormat: TimeFormat
  /** Часовой пояс моментов времени (IANA). */
  timeZone: string
}

export const DEFAULT_FORMAT_SETTINGS: Omit<FormatSettings, 'timeZone'> = {
  language: FALLBACK_LANGUAGE,
  dateFormat: DEFAULT_DATE_FORMAT,
  timeFormat: DEFAULT_TIME_FORMAT,
}

/** Валюты, которые пишутся значком: €, ₴, $. */
const SYMBOLS: ReadonlySet<string> = new Set(STARTER_CURRENCIES)

/** Дата: календарный день `YYYY-MM-DD`, ISO-момент, Date или миллисекунды. */
export type DateInput = Date | number | string

export type WordWidth = 'short' | 'long'

export interface TimeOptions {
  /** С секундами: 15:13:07 — журналы, где важен порядок событий одной минуты. */
  seconds?: boolean
}

export interface NumberOptions {
  minimumFractionDigits?: number
  maximumFractionDigits?: number
}

export interface Format {
  readonly settings: FormatSettings
  /** 04.12.2026 / Dec 4, 2026. */
  formatDate(value: DateInput): string
  /** 04.12.2026 15:13 / Dec 4, 2026, 3:13 PM. */
  formatDateTime(value: DateInput, options?: TimeOptions): string
  /** 15:13 / 3:13 PM; принимает и время на часах `HH:MM`. */
  formatTime(value: DateInput, options?: TimeOptions): string
  /** 10 455 € / €10,455; целые — без дробной части; значком — €, ₴ и $, остальные кодом: 5 PLN. */
  formatMoney(amount: number, currency: string): string
  /** 10 455,5 / 10,455.5. */
  formatNumber(value: number, options?: NumberOptions): string
  /** Дни от сегодня: 0 — «сьогодні», 1 — «завтра», -3 — «3 дні тому»; на языке интерфейса. */
  formatRelativeDays(days: number): string
  /** «пт» / «пʼятниця»; `us` — «Fri» / «Friday». */
  formatWeekday(value: DateInput, width: WordWidth): string
  /** Месяц словом в именительном падеже (заголовок): «грудень» / «груд.»; `us` — «December». */
  formatMonth(value: DateInput, width: WordWidth): string
  /** «грудень 2026» / «December 2026». */
  formatMonthYear(value: DateInput): string
  /** «4 груд.» / «Dec 4». */
  formatDayMonth(value: DateInput): string
  /** «пʼятниця, 4 грудня 2026» / «Friday, December 4, 2026». */
  formatDateLong(value: DateInput): string
  /** «пʼятниця, 4 грудня 2026, 15:13» / «Friday, December 4, 2026, 3:13 PM». */
  formatDateTimeLong(value: DateInput, options?: TimeOptions): string
  /** «29 лист. – 5 груд. 2026» / «Nov 29 – Dec 5, 2026»; концы включительно. */
  formatDateRange(from: DateInput, to: DateInput): string
  /** Момент — значением поля `datetime-local` в поясе `timeZone`: 2026-12-04T15:13. */
  toLocalInput(value: DateInput): string
  /**
   * Обратно: значение поля `datetime-local` в поясе `timeZone` → момент ISO. Час, которого нет
   * (часы перевели вперёд), сдвигается на час; повторный час осени — второй, как у сервера.
   */
  fromLocalInput(value: string): string
  /** Сравнение строк для сортировки по алфавиту языка интерфейса. */
  createCollator(options?: Intl.CollatorOptions): Intl.Collator
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/
const CLOCK = /^(\d{2}):(\d{2})(?::(\d{2}))?$/
const US_LOCALE = 'en-US'

interface Instant {
  ms: number
  timeZone: string
}

// Разные версии ICU ставят перед AM/PM обычный или узкий неразрывный пробел (U+202F), а вокруг
// тире диапазона — тонкие (U+2009). Приводим к одному виду, чтобы запись не зависела от браузера:
// перед AM/PM — неразрывный пробел (время не рвётся на две строки), вокруг тире — обычные.
function tidy(text: string): string {
  return text
    .replace(/[ \u202f](AM|PM)/g, '\u00a0$1')
    .replace(/\u202f/g, '\u00a0')
    .replace(/\u2009/g, ' ')
}

// Год — четырьмя цифрами: 0026 видно как описку, «26» читается как 2026 (тикет
// crm-pipedrive-look/87).
function joinParts(parts: readonly { type: string; value: string }[]): string {
  return parts.map(({ type, value }) => (type === 'year' ? value.padStart(4, '0') : value)).join('')
}

// «грудень 2026 р.», «4 декабря 2026 г.» — ICU дописывает к году «р.»/«г.»; в интерфейсе их нет.
function withoutYearSuffix(parts: Intl.DateTimeFormatPart[]): string {
  let end = parts.length
  while (end > 0 && parts[end - 1]?.type === 'literal') end -= 1
  return joinParts(parts.slice(0, end))
}

export function createFormat(settings: FormatSettings): Format {
  const { language, dateFormat, timeFormat, timeZone } = settings
  const us = dateFormat === 'us'
  // Запись чисел и дат: `dmy` — по языку интерфейса (uk и ru пишут одинаково), `us` — en-US.
  const locale = us ? US_LOCALE : language

  const dateTimeFormats = new Map<string, Intl.DateTimeFormat>()
  function dateTimeFormat(
    formatLocale: string,
    options: Intl.DateTimeFormatOptions,
  ): Intl.DateTimeFormat {
    const key = `${formatLocale}|${JSON.stringify(options)}`
    let format = dateTimeFormats.get(key)
    if (!format) {
      format = new Intl.DateTimeFormat(formatLocale, options)
      dateTimeFormats.set(key, format)
    }
    return format
  }

  function instant(value: DateInput): Instant {
    if (typeof value === 'string') {
      const day = DAY.exec(value)
      if (day) {
        // Не Date.UTC: он читает год 26 как 1926.
        const ms = new Date(0).setUTCFullYear(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
        return { ms, timeZone: 'UTC' }
      }
    }
    return { ms: new Date(value).getTime(), timeZone }
  }

  function parts(value: DateInput, formatLocale: string, options: Intl.DateTimeFormatOptions) {
    const { ms, timeZone: zone } = instant(value)
    return dateTimeFormat(formatLocale, { ...options, timeZone: zone }).formatToParts(ms)
  }

  function text(value: DateInput, formatLocale: string, options: Intl.DateTimeFormatOptions) {
    return tidy(joinParts(parts(value, formatLocale, options)))
  }

  /** Год, месяц и день значения в его часовом поясе — для диапазона. */
  function calendar(value: DateInput): { year: string; month: string } {
    const found = parts(value, US_LOCALE, { year: 'numeric', month: 'numeric' })
    const field = (type: string) => found.find((part) => part.type === type)?.value ?? ''
    return { year: field('year').padStart(4, '0'), month: field('month') }
  }

  function timeOptions(seconds: boolean | undefined): Intl.DateTimeFormatOptions {
    const second = seconds ? ({ second: '2-digit' } as const) : {}
    return timeFormat === '12h'
      ? { hour: 'numeric', minute: '2-digit', ...second, hour12: true }
      : { hour: '2-digit', minute: '2-digit', ...second, hourCycle: 'h23' }
  }

  const format: Format = {
    settings,

    formatDate(value) {
      return us
        ? text(value, US_LOCALE, { month: 'short', day: 'numeric', year: 'numeric' })
        : text(value, language, { day: '2-digit', month: '2-digit', year: 'numeric' })
    },

    formatDateTime(value, options) {
      return `${format.formatDate(value)}${us ? ', ' : ' '}${format.formatTime(value, options)}`
    },

    formatTime(value, options) {
      // AM/PM — латиницей и при украинском языке (иначе ICU пишет «дп»/«пп»).
      const timeLocale = timeFormat === '12h' ? US_LOCALE : locale
      const clock = typeof value === 'string' ? CLOCK.exec(value) : null
      if (clock) {
        const ms = Date.UTC(1970, 0, 1, Number(clock[1]), Number(clock[2]), Number(clock[3] ?? 0))
        const formatOptions = { ...timeOptions(options?.seconds), timeZone: 'UTC' }
        return tidy(dateTimeFormat(timeLocale, formatOptions).format(ms))
      }
      return text(value, timeLocale, timeOptions(options?.seconds))
    },

    formatMoney(amount, currency) {
      return tidy(
        new Intl.NumberFormat(locale, {
          style: 'currency',
          currency,
          // «€», «₴», «$», а не «EUR»: так короче и привычнее. Остальные — кодом: короткий значок у
          // канадского и австралийского доллара тоже «$», у юаня и иены — «¥».
          currencyDisplay: SYMBOLS.has(currency) ? 'narrowSymbol' : 'code',
          // Целые суммы — без «,00». Дробные — всегда с двумя знаками, как их хранит база: иначе у
          // валюты без дробной части (JPY) 150,50 стояло бы как 151 (тикет crm-build/40).
          minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
        }).format(amount),
      )
    },

    formatNumber(value, options) {
      return tidy(new Intl.NumberFormat(locale, options).format(value))
    },

    formatRelativeDays(days) {
      return new Intl.RelativeTimeFormat(language, { numeric: 'auto' }).format(days, 'day')
    },

    formatWeekday(value, width) {
      return text(value, locale, { weekday: width })
    },

    formatMonth(value, width) {
      // Один месяц без дня — форма для заголовка: «грудень», а не «грудня».
      return text(value, locale, { month: width })
    },

    formatMonthYear(value) {
      return tidy(withoutYearSuffix(parts(value, locale, { month: 'long', year: 'numeric' })))
    },

    formatDayMonth(value) {
      return text(value, locale, { day: 'numeric', month: 'short' })
    },

    formatDateLong(value) {
      const options = { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' } as const
      return tidy(withoutYearSuffix(parts(value, locale, options)))
    },

    formatDateTimeLong(value, options) {
      return `${format.formatDateLong(value)}, ${format.formatTime(value, options)}`
    },

    formatDateRange(from, to) {
      if (us) {
        const { ms: start, timeZone: zone } = instant(from)
        const options = { month: 'short', day: 'numeric', year: 'numeric', timeZone: zone } as const
        const range = dateTimeFormat(US_LOCALE, options).formatRangeToParts(start, instant(to).ms)
        return tidy(joinParts(range))
      }
      const start = calendar(from)
      const end = calendar(to)
      const dayOf = (value: DateInput) => text(value, language, { day: 'numeric' })
      if (start.year !== end.year) {
        return `${format.formatDayMonth(from)} ${start.year} – ${format.formatDayMonth(to)} ${end.year}`
      }
      // Один месяц — «1 – 7 груд. 2026», один день — «4 груд. 2026».
      let head = `${format.formatDayMonth(from)} – `
      if (start.month === end.month) head = dayOf(from) === dayOf(to) ? '' : `${dayOf(from)} – `
      return `${head}${format.formatDayMonth(to)} ${end.year}`
    },

    toLocalInput(value) {
      const { ms, timeZone: zone } = instant(value)
      const { date, time } = wallClockIn(zone, new Date(ms))
      return `${date}T${time.slice(0, 5)}`
    },

    fromLocalInput(value) {
      const [date = '', time = ''] = value.split('T')
      return instantOf({ date, time }, timeZone).toISOString()
    },

    createCollator(options) {
      return new Intl.Collator(language, options)
    },
  }
  return format
}
