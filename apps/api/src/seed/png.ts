import { crc32, deflateSync } from 'node:zlib'

// Картинка PNG для тестовых данных (тикет crm-pipedrive-look/38): заметка seed с картинкой из
// файла сделки и картинка, которую сценарий приёмки вставляет из буфера. Без библиотек — PNG
// из трёх блоков (IHDR, IDAT, IEND), RGB 8 бит, сжатие zlib; файл проходит проверку типа
// загрузки (apps/api/src/files/sniff.ts) как image/png.

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export type Rgb = readonly [number, number, number]

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

/**
 * PNG `width`×`height` с полосами: верхняя половина — цвет `top`, нижняя — `bottom` (по
 * картинке видно, что превью не обрезано). Стороны — от 1 до 4096 пикселей.
 */
export function stripedPng(width: number, height: number, top: Rgb, bottom: Rgb): Buffer {
  for (const side of [width, height]) {
    if (!Number.isInteger(side) || side < 1 || side > 4096) {
      throw new Error(`сторона картинки ${side}: ожидается целое от 1 до 4096`)
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.writeUInt8(8, 8) // бит на канал
  header.writeUInt8(2, 9) // RGB
  // Сжатие, фильтр и чередование — 0 (единственные значения стандарта, без чередования).
  const row = 1 + width * 3
  const pixels = Buffer.alloc(row * height)
  for (let y = 0; y < height; y++) {
    const [r, g, b] = y < height / 2 ? top : bottom
    // Первый байт строки — фильтр 0 (без фильтра).
    for (let x = 0; x < width; x++) pixels.set([r, g, b], y * row + 1 + x * 3)
  }
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
