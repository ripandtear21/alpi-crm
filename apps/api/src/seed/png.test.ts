import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { detectContentType } from '../files/sniff.ts'
import { stripedPng } from './png.ts'

// Картинка PNG тестовых данных (тикет crm-pipedrive-look/38): загрузка файлов принимает её как
// image/png, размер и полосы — как заказано.

describe('stripedPng', () => {
  it('загрузка файлов определяет её как image/png', () => {
    expect(detectContentType(stripedPng(8, 4, [255, 0, 0], [0, 0, 255]), 'схема.png')).toBe(
      'image/png',
    )
  })

  it('размер в заголовке IHDR, верхняя половина — первый цвет, нижняя — второй', () => {
    const png = stripedPng(3, 4, [10, 20, 30], [40, 50, 60])
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR')
    expect(png.readUInt32BE(16)).toBe(3)
    expect(png.readUInt32BE(20)).toBe(4)
    const idat = png.indexOf('IDAT')
    const pixels = inflateSync(png.subarray(idat + 4, idat + png.readUInt32BE(idat - 4) + 4))
    const row = 1 + 3 * 3
    expect([...pixels.subarray(1, 4)]).toEqual([10, 20, 30])
    expect([...pixels.subarray(3 * row + 1, 3 * row + 4)]).toEqual([40, 50, 60])
  })

  it('сторона вне 1–4096 — ошибка', () => {
    expect(() => stripedPng(0, 1, [0, 0, 0], [0, 0, 0])).toThrow(/сторона/)
    expect(() => stripedPng(1, 5000, [0, 0, 0], [0, 0, 0])).toThrow(/сторона/)
  })
})
