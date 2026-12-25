import type { DateFormat, Language, TimeFormat } from '@alpi/shared'
import { describe, expect, it, vi } from 'vitest'
import { createFormat, DEFAULT_FORMAT_SETTINGS } from './format.ts'

// Модуль формата (тикет crm-pipedrive-look/04): каждая функция для `dmy`/`us` × `24h`/`12h` ×
// `uk`/`ru`. Моменты времени — в поясе UTC, чтобы тест не зависел от пояса машины.

/** Неразрывный пробел: между тысячами, перед «€» и перед AM/PM. */
const N = '\u00a0'

const MOMENT = '2026-12-04T15:13:07Z'
const DAY = '2026-12-04'

const combos = (['dmy', 'us'] as const).flatMap((dateFormat) =>
  (['24h', '12h'] as const).flatMap((timeFormat) =>
    (['uk', 'ru'] as const).map((language) => ({ dateFormat, timeFormat, language })),
  ),
)

function formatFor(dateFormat: DateFormat, timeFormat: TimeFormat, language: Language) {
  return createFormat({ language, dateFormat, timeFormat, timeZone: 'UTC' })
}

const WORDS = {
  uk: {
    weekday: ['пт', 'пʼятниця'],
    month: ['грудень', 'груд.'],
    monthYear: 'грудень 2026',
    dayMonth: '4 груд.',
    long: 'пʼятниця, 4 грудня 2026',
    acrossMonths: '29 лист. – 5 груд. 2026',
    acrossYears: '29 груд. 2026 – 4 січ. 2027',
    oneMonth: '1 – 7 груд. 2026',
    oneDay: '4 груд. 2026',
    relative: ['сьогодні', 'завтра', 'учора', 'через 3 дні', '5 днів тому'],
  },
  ru: {
    weekday: ['пт', 'пятница'],
    month: ['декабрь', 'дек.'],
    monthYear: 'декабрь 2026',
    dayMonth: '4 дек.',
    long: 'пятница, 4 декабря 2026',
    acrossMonths: '29 нояб. – 5 дек. 2026',
    acrossYears: '29 дек. 2026 – 4 янв. 2027',
    oneMonth: '1 – 7 дек. 2026',
    oneDay: '4 дек. 2026',
    relative: ['сегодня', 'завтра', 'вчера', 'через 3 дня', '5 дней назад'],
  },
  us: {
    weekday: ['Fri', 'Friday'],
    month: ['December', 'Dec'],
    monthYear: 'December 2026',
    dayMonth: 'Dec 4',
    long: 'Friday, December 4, 2026',
    acrossMonths: 'Nov 29 – Dec 5, 2026',
    acrossYears: 'Dec 29, 2026 – Jan 4, 2027',
    oneMonth: 'Dec 1 – 7, 2026',
    oneDay: 'Dec 4, 2026',
  },
} as const

const TIME = {
  '24h': {
    time: '15:13',
    seconds: '15:13:07',
    midnight: '00:00',
    noon: '12:00',
    clock: '09:05',
  },
  '12h': {
    time: `3:13${N}PM`,
    seconds: `3:13:07${N}PM`,
    midnight: `12:00${N}AM`,
    noon: `12:00${N}PM`,
    clock: `9:05${N}AM`,
  },
} as const

const NUMBERS = {
  dmy: {
    date: '04.12.2026',
    joint: ' ',
    money: [`10${N}455${N}€`, `0,50${N}€`, `1${N}200,50${N}₴`, `3${N}$`, `-250${N}€`],
    number: `10${N}455,5`,
    fourDigits: [`1${N}200${N}€`, `9${N}999${N}₴`],
  },
  us: {
    date: 'Dec 4, 2026',
    joint: ', ',
    money: ['€10,455', '€0.50', '₴1,200.50', '$3', '-€250'],
    number: '10,455.5',
    fourDigits: ['€1,200', '₴9,999'],
  },
} as const

describe.each(combos)(
  '$dateFormat, $timeFormat, $language',
  ({ dateFormat, timeFormat, language }) => {
    const format = formatFor(dateFormat, timeFormat, language)
    const words = WORDS[dateFormat === 'us' ? 'us' : language]
    const time = TIME[timeFormat]
    const numbers = NUMBERS[dateFormat]

    it('formatDate: момент и календарный день', () => {
      expect(format.formatDate(MOMENT)).toBe(numbers.date)
      expect(format.formatDate(DAY)).toBe(numbers.date)
      expect(format.formatDate(new Date(MOMENT))).toBe(numbers.date)
      expect(format.formatDate(Date.parse(MOMENT))).toBe(numbers.date)
    })

    it('formatTime: время, секунды, полночь, полдень, время на часах', () => {
      expect(format.formatTime(MOMENT)).toBe(time.time)
      expect(format.formatTime(MOMENT, { seconds: true })).toBe(time.seconds)
      expect(format.formatTime('2026-12-04T00:00:00Z')).toBe(time.midnight)
      expect(format.formatTime('2026-12-04T12:00:00Z')).toBe(time.noon)
      expect(format.formatTime('09:05')).toBe(time.clock)
      expect(format.formatTime('00:00')).toBe(time.midnight)
      expect(format.formatTime('12:00')).toBe(time.noon)
    })

    it('formatDateTime: дата и время', () => {
      expect(format.formatDateTime(MOMENT)).toBe(`${numbers.date}${numbers.joint}${time.time}`)
      expect(format.formatDateTime(MOMENT, { seconds: true })).toBe(
        `${numbers.date}${numbers.joint}${time.seconds}`,
      )
    })

    it('formatMoney: целые и дробные суммы, три валюты', () => {
      expect([
        format.formatMoney(10455, 'EUR'),
        format.formatMoney(0.5, 'EUR'),
        format.formatMoney(1200.5, 'UAH'),
        format.formatMoney(3, 'USD'),
        format.formatMoney(-250, 'EUR'),
      ]).toEqual(numbers.money)
    })

    it('formatMoney: четырёхзначные суммы — с разделителем тысяч и в ru (ru-UA писал «1200 €»)', () => {
      expect([format.formatMoney(1200, 'EUR'), format.formatMoney(9999, 'UAH')]).toEqual(
        numbers.fourDigits,
      )
    })

    it('formatMoney: дробная часть видна у любой валюты, у целой суммы её нет (тикет crm-build/40)', () => {
      const digits = (amount: number, currency: string) =>
        /[.,](\d+)\D*$/.exec(format.formatMoney(amount, currency))?.[1] ?? ''
      for (const currency of ['JPY', 'KWD', 'PLN']) {
        expect(digits(150.5, currency), currency).toBe('50')
        expect(digits(150, currency), currency).toBe('')
      }
      expect(digits(150.55, 'JPY')).toBe('55')
    })

    it('formatMoney: значком — только EUR, UAH и USD, остальные — кодом (тикет crm-build/40)', () => {
      expect(format.formatMoney(5, 'USD')).toContain('$')
      for (const currency of ['CAD', 'PLN', 'JPY']) {
        const text = format.formatMoney(5, currency)
        expect(text).toContain(currency)
        expect(text).not.toMatch(/[$¥]/)
      }
    })

    it('formatNumber: тысячи и дробная часть', () => {
      expect(format.formatNumber(10455.5)).toBe(numbers.number)
      expect(format.formatNumber(1.25, { maximumFractionDigits: 1 })).toMatch(/^1[.,]3$/)
    })

    it('formatRelativeDays: на языке интерфейса при любом формате', () => {
      expect([0, 1, -1, 3, -5].map((days) => format.formatRelativeDays(days))).toEqual(
        WORDS[language].relative,
      )
    })

    it('formatWeekday и formatMonth: слова', () => {
      expect([format.formatWeekday(DAY, 'short'), format.formatWeekday(DAY, 'long')]).toEqual(
        words.weekday,
      )
      expect([format.formatMonth(DAY, 'long'), format.formatMonth(DAY, 'short')]).toEqual(
        words.month,
      )
    })

    it('formatMonthYear, formatDayMonth, formatDateLong, formatDateTimeLong', () => {
      expect(format.formatMonthYear(DAY)).toBe(words.monthYear)
      expect(format.formatDayMonth(DAY)).toBe(words.dayMonth)
      expect(format.formatDateLong(DAY)).toBe(words.long)
      expect(format.formatDateTimeLong(MOMENT)).toBe(`${words.long}, ${time.time}`)
    })

    it('formatDateRange: через границу месяца и года, внутри месяца, один день', () => {
      expect(format.formatDateRange('2026-11-29', '2026-12-05')).toBe(words.acrossMonths)
      expect(format.formatDateRange('2026-12-29', '2027-01-04')).toBe(words.acrossYears)
      expect(format.formatDateRange('2026-12-01', '2026-12-07')).toBe(words.oneMonth)
      expect(format.formatDateRange(DAY, DAY)).toBe(words.oneDay)
    })
  },
)

describe('часовой пояс', () => {
  it('момент — в поясе настроек, календарный день — без сдвига', () => {
    const kyiv = createFormat({ ...DEFAULT_FORMAT_SETTINGS, timeZone: 'Europe/Kyiv' })
    expect(kyiv.formatDateTime('2026-12-04T22:30:00Z')).toBe('05.12.2026 00:30')
    const newYork = createFormat({ ...DEFAULT_FORMAT_SETTINGS, timeZone: 'America/New_York' })
    expect(newYork.formatDate('2026-12-04')).toBe('04.12.2026')
    expect(newYork.formatWeekday('2026-12-04', 'long')).toBe('пʼятниця')
  })

  it('часы компьютера в другом поясе показа не меняют', () => {
    vi.stubEnv('TZ', 'Asia/Tokyo')
    const kyiv = createFormat({ ...DEFAULT_FORMAT_SETTINGS, timeZone: 'Europe/Kyiv' })
    expect(kyiv.formatDateTime('2026-12-04T22:30:00Z')).toBe('05.12.2026 00:30')
    expect(kyiv.toLocalInput('2026-12-04T22:30:00Z')).toBe('2026-12-05T00:30')
    expect(kyiv.fromLocalInput('2026-12-05T00:30')).toBe('2026-12-04T22:30:00.000Z')
    vi.unstubAllEnvs()
  })
})

describe('поле «дата и время» (datetime-local)', () => {
  const kyiv = createFormat({ ...DEFAULT_FORMAT_SETTINGS, timeZone: 'Europe/Kyiv' })

  it('в поясе проекта, туда и обратно; зима +2, лето +3', () => {
    expect(kyiv.toLocalInput('2026-12-04T22:30:59Z')).toBe('2026-12-05T00:30')
    expect(kyiv.fromLocalInput('2026-12-05T00:30')).toBe('2026-12-04T22:30:00.000Z')
    expect(kyiv.toLocalInput('2026-07-04T22:30:00Z')).toBe('2026-07-05T01:30')
    expect(kyiv.fromLocalInput('2026-07-05T01:30')).toBe('2026-07-04T22:30:00.000Z')
  })

  it('перевод часов: до и после — свой пояс, пропавший час сдвинут, повторный — второй', () => {
    // 29.03.2026 в 03:00 часы переводят на 04:00, 25.10.2026 в 04:00 — на 03:00.
    expect(kyiv.fromLocalInput('2026-03-29T02:59')).toBe('2026-03-29T00:59:00.000Z')
    expect(kyiv.fromLocalInput('2026-03-29T04:00')).toBe('2026-03-29T01:00:00.000Z')
    expect(kyiv.toLocalInput(kyiv.fromLocalInput('2026-03-29T03:30')).slice(11)).toBe('04:30')
    expect(kyiv.fromLocalInput('2026-10-25T03:30')).toBe('2026-10-25T01:30:00.000Z')
    for (const local of ['2026-10-25T02:59', '2026-10-25T03:30', '2026-10-25T04:00']) {
      expect(kyiv.toLocalInput(kyiv.fromLocalInput(local))).toBe(local)
    }
  })
})

describe('по умолчанию', () => {
  it('украинский, dmy, 24h', () => {
    expect(DEFAULT_FORMAT_SETTINGS).toEqual({
      language: 'uk',
      dateFormat: 'dmy',
      timeFormat: '24h',
    })
  })

  it('сравнение строк — по алфавиту языка интерфейса', () => {
    const collator = createFormat({
      ...DEFAULT_FORMAT_SETTINGS,
      timeZone: 'UTC',
    }).createCollator()
    expect(['Яна', 'Іван', 'Ганна', 'Євген'].sort(collator.compare)).toEqual([
      'Ганна',
      'Євген',
      'Іван',
      'Яна',
    ])
  })
})

// Тикет crm-pipedrive-look/87: Date.UTC читает год 26 как 1926, а «26» читается как 2026.
describe('год меньше 1000', () => {
  const dmy = createFormat({ ...DEFAULT_FORMAT_SETTINGS, timeZone: 'UTC' })
  const us = createFormat({ ...DEFAULT_FORMAT_SETTINGS, dateFormat: 'us', timeZone: 'UTC' })

  it('век не подменяется, год — четырьмя цифрами', () => {
    expect(dmy.formatDate('0026-12-23')).toBe('23.12.0026')
    expect(us.formatDate('0026-12-23')).toBe('Dec 23, 0026')
    expect(dmy.formatDate('0202-01-05')).toBe('05.01.0202')
    expect(dmy.formatDate('0026-12-23T10:00:00Z')).toBe('23.12.0026')
    expect(us.formatMonthYear('0026-12-23')).toBe('December 0026')
    expect(dmy.formatDateLong('0026-12-23')).toContain('0026')
  })

  it('диапазон: dmy и us', () => {
    expect(dmy.formatDateRange('0026-12-23', '2026-12-23')).toBe('23 груд. 0026 – 23 груд. 2026')
    expect(us.formatDateRange('0026-12-23', '2026-12-23')).toBe('Dec 23, 0026 – Dec 23, 2026')
  })
})
