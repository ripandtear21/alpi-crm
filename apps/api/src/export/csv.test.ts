import { describe, expect, it } from 'vitest'
import { csvCell, readColumns, unknownColumnText } from './csv.ts'

// Ячейка выгрузки CSV (тикет crm-filters/43): телефон — без апострофа, всё, что Excel принял бы за
// формулу, — с апострофом. Номера выдуманные.

describe('ячейка CSV', () => {
  it('телефон — как введён, без апострофа', () => {
    for (const phone of [
      '+380670001122',
      '+38 (067) 000-11-22',
      '+(380) 67 000 11 22',
      '067 000 11 22',
      '(067) 000-11-22',
    ]) {
      expect(csvCell(phone), phone).toBe(phone)
    }
  })

  it('формула — с апострофом, в том числе похожая на телефон', () => {
    for (const formula of [
      '=1+1',
      '=HYPERLINK(A1)',
      '@SUM(1)',
      '+A1',
      '+1+1',
      '+1*2',
      '+1/0',
      '+',
      '+ 380670001122',
      '+-1',
      '+38067%',
      '+380670001122\t=1',
      '-1',
      '-2-3',
      '-(1)',
      '\t+380670001122',
      '\r=1',
    ]) {
      const cell = csvCell(formula).replace(/^"/, '')
      expect(cell.startsWith("'"), JSON.stringify(formula)).toBe(true)
    }
  })

  it('перевод строки после номера телефоном его не делает', () => {
    expect(csvCell('+380670001122\n=1+1')).toBe(`"'+380670001122\n=1+1"`)
    expect(csvCell('+380670001122\n')).toBe(`"'+380670001122\n"`)
  })

  it('кавычки, запятые и пустые значения — как прежде', () => {
    expect(csvCell('a,"b"')).toBe('"a,""b"""')
    expect(csvCell(null)).toBe('')
    expect(csvCell('Курс А, Курс Б (2)')).toBe('"Курс А, Курс Б (2)"')
  })
})

describe('колонки выгрузки', () => {
  it('незнакомая колонка — отказ с её названием', () => {
    const refusal = readColumns('deals', 'title,vebinar')
    expect(refusal).toEqual({ ok: false, unknownColumn: 'vebinar' })
    expect(unknownColumnText({ unknownColumn: 'vebinar' })).toBe('незнакомая колонка «vebinar»')
    expect(unknownColumnText({})).toBeUndefined()
  })
})
