import { describe, expect, it } from 'vitest'
import {
  DATE_FORMATS,
  defaultLanguage,
  LANGUAGES,
  parsePreferencesUpdate,
  TIME_FORMATS,
} from './index.ts'

describe('язык по умолчанию', () => {
  it('язык проекта, если интерфейс его знает', () => {
    expect(defaultLanguage('uk')).toBe('uk')
    expect(defaultLanguage('ru')).toBe('ru')
  })

  it('без проекта и с незнакомым языком проекта — украинский', () => {
    for (const locale of [null, '', 'en', 'RU', 'ru-RU', 'uk-UA']) {
      expect(defaultLanguage(locale), String(locale)).toBe('uk')
    }
  })
})

describe('разбор изменения настроек', () => {
  it('принимает каждое известное значение каждого поля', () => {
    for (const language of [...LANGUAGES, null]) {
      expect(parsePreferencesUpdate({ language })).toEqual({ ok: true, value: { language } })
    }
    for (const dateFormat of DATE_FORMATS) {
      expect(parsePreferencesUpdate({ dateFormat })).toEqual({ ok: true, value: { dateFormat } })
    }
    for (const timeFormat of TIME_FORMATS) {
      expect(parsePreferencesUpdate({ timeFormat })).toEqual({ ok: true, value: { timeFormat } })
    }
    for (const nextTaskPrompt of [true, false]) {
      expect(parsePreferencesUpdate({ nextTaskPrompt })).toEqual({
        ok: true,
        value: { nextTaskPrompt },
      })
    }
    for (const nextTaskDays of [0, 1, 30]) {
      expect(parsePreferencesUpdate({ nextTaskDays })).toEqual({
        ok: true,
        value: { nextTaskDays },
      })
    }
    for (const timeZone of ['Europe/Kiev', 'America/Argentina/Buenos_Aires', 'UTC', null]) {
      expect(parsePreferencesUpdate({ timeZone })).toEqual({ ok: true, value: { timeZone } })
    }
    const all = {
      language: 'ru',
      dateFormat: 'us',
      timeFormat: '12h',
      nextTaskPrompt: false,
      nextTaskDays: 5,
      timeZone: 'Europe/Madrid',
      timeZoneOffered: 'Asia/Tokyo',
    }
    expect(parsePreferencesUpdate(all)).toEqual({ ok: true, value: all })
  })

  it('не объект или пустой объект — путь пустой', () => {
    for (const raw of [null, undefined, 'uk', 3, [], [{ language: 'uk' }], {}]) {
      expect(parsePreferencesUpdate(raw), JSON.stringify(raw)).toEqual({ ok: false, path: '' })
    }
  })

  it('неизвестное значение и неизвестное поле — путь этого поля', () => {
    const bad: [unknown, string][] = [
      [{ language: 'en' }, 'language'],
      [{ language: 'UK' }, 'language'],
      [{ language: '' }, 'language'],
      [{ language: 1 }, 'language'],
      [{ dateFormat: 'mdy' }, 'dateFormat'],
      [{ dateFormat: null }, 'dateFormat'],
      [{ timeFormat: '24' }, 'timeFormat'],
      [{ timeFormat: null }, 'timeFormat'],
      [{ nextTaskPrompt: null }, 'nextTaskPrompt'],
      [{ nextTaskPrompt: 'false' }, 'nextTaskPrompt'],
      [{ nextTaskDays: -1 }, 'nextTaskDays'],
      [{ nextTaskDays: 31 }, 'nextTaskDays'],
      [{ nextTaskDays: 1.5 }, 'nextTaskDays'],
      [{ nextTaskDays: '1' }, 'nextTaskDays'],
      [{ nextTaskDays: null }, 'nextTaskDays'],
      [{ timeZone: '' }, 'timeZone'],
      [{ timeZone: 'Europe/Atlantis' }, 'timeZone'],
      // JavaScript их понимает, а PostgreSQL — иначе: `+03:00` у него к западу, `EET` — без лета.
      [{ timeZone: '+03:00' }, 'timeZone'],
      [{ timeZone: 'EET' }, 'timeZone'],
      [{ timeZoneOffered: null }, 'timeZoneOffered'],
      [{ projectTimeZone: 'Europe/Madrid' }, 'projectTimeZone'],
      [{ dateFormat: 'us', theme: 'dark' }, 'theme'],
      [{ userId: 'someone-else', language: 'ru' }, 'userId'],
    ]
    for (const [raw, path] of bad) {
      expect(parsePreferencesUpdate(raw), JSON.stringify(raw)).toEqual({ ok: false, path })
    }
  })
})
