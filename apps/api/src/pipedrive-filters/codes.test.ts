import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { PROJECT_PRESETS } from '@alpi/db'
import { describe, expect, it } from 'vitest'
import { PD_CUSTOM_FIELD_CODES, readPdRelative } from './codes.ts'

// Таблицы сопоставления (тикет crm-filters/09): пользовательские поля Pipedrive → коды CRM ровно
// по столбцам «Поле Pipedrive» и «Код» таблицы docs/setup/alpi-start-fields.md (раздел 1);
// относительные даты Pipedrive → правила CRM (ADR 0007).

/** Строки раздела 1 таблицы: код CRM, сущность и первое название в «…» столбца «Поле Pipedrive». */
function tableRows() {
  const md = readFileSync(
    fileURLToPath(new URL('../../../../docs/setup/alpi-start-fields.md', import.meta.url)),
    'utf8',
  )
  const start = md.indexOf('\n## 1. ')
  const end = md.indexOf('\n## ', start + 1)
  return md
    .slice(start, end)
    .split('\n')
    .filter((l) => l.startsWith('| ') && !l.startsWith('| Название uk') && !l.startsWith('|---'))
    .map((l) => l.slice(2, -2).split(' | '))
    .map((c) => ({
      object: c[3] === 'контакт' ? 'person' : 'deal',
      code: /^`(\w+)`$/.exec(c[2] ?? '')?.[1],
      name: /^«([^»]+)»/.exec(c[11] ?? '')?.[1],
    }))
}

describe('таблицы сопоставления', () => {
  it('пользовательские поля — ровно строки таблицы стартовых полей ALPI', () => {
    const rows = tableRows()
    expect(rows.length).toBeGreaterThan(0)
    expect([...PD_CUSTOM_FIELD_CODES].sort((a, b) => a.code.localeCompare(b.code))).toEqual(
      rows.sort((a, b) => (a.code ?? '').localeCompare(b.code ?? '')),
    )
    // И каждый код — поле пресета ALPI.
    const presetCodes = new Set(PROJECT_PRESETS.alpi.fields.map((f) => f.code))
    for (const { code } of PD_CUSTOM_FIELD_CODES) expect(presetCodes.has(code)).toBe(true)
  })

  it('относительные даты: периоды, «N тому», «через N», «зараз» и «час неактивності»', () => {
    expect(readPdRelative('today')).toEqual({ relative: 'today' })
    expect(readPdRelative('last_quarter')).toEqual({ relative: 'last_quarter' })
    expect(readPdRelative('3_months_ago')).toEqual({ relative: 'months_ago', n: 3 })
    expect(readPdRelative('1_week_ago')).toEqual({ relative: 'weeks_ago', n: 1 })
    expect(readPdRelative('5_days_ago')).toEqual({ relative: 'days_ago', n: 5 })
    expect(readPdRelative('in_2_weeks')).toEqual({ relative: 'weeks_ahead', n: 2 })
    expect(readPdRelative('6_months_later')).toEqual({ relative: 'months_ahead', n: 6 })
    expect(readPdRelative('now')).toEqual({ relative: 'now' })
    expect(readPdRelative('rotten_time')).toEqual({ relative: 'rotting' })
    expect(readPdRelative('someday')).toBeNull()
    expect(readPdRelative(7)).toBeNull()
  })
})
