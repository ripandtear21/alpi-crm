import { describe, expect, it } from 'vitest'
import { contentTypeSniffer, detectContentType } from './sniff.ts'

// Тип файла по содержимому (тикеты crm-deals/07 и 26): сигнатура решает, расширение — нет;
// неопознанное и опасное — application/octet-stream.

const OCTET_STREAM = 'application/octet-stream'

const bytes = (...parts: (string | number[])[]) =>
  Uint8Array.from(
    parts.flatMap((part) =>
      typeof part === 'string' ? [...part].map((ch) => ch.charCodeAt(0)) : part,
    ),
  )

/** Заголовок записи ZIP без сжатия: имя и содержимое. */
function zipEntry(name: string, content = ''): number[] {
  const le16 = (n: number) => [n & 0xff, (n >> 8) & 0xff]
  const le32 = (n: number) => [...le16(n & 0xffff), ...le16(n >>> 16)]
  return [
    ...bytes('PK\x03\x04'),
    ...le16(20),
    ...le16(0),
    ...le16(0),
    ...le32(0),
    ...le32(0),
    ...le32(content.length),
    ...le32(content.length),
    ...le16(name.length),
    ...le16(0),
    ...bytes(name, content),
  ]
}

describe('detectContentType', () => {
  it('изображения и PDF — по сигнатуре, имя не важно', () => {
    expect(detectContentType(bytes([0xff, 0xd8, 0xff, 0xe0], 'JFIF'), 'x.txt')).toBe('image/jpeg')
    expect(detectContentType(bytes([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), 'x.pdf')).toBe(
      'image/png',
    )
    expect(detectContentType(bytes('GIF89a', [1, 0]), 'x')).toBe('image/gif')
    expect(detectContentType(bytes('GIF87a', [1, 0]), 'x')).toBe('image/gif')
    expect(detectContentType(bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '), 'x.png')).toBe('image/webp')
    expect(detectContentType(bytes('%PDF-1.7\n'), 'scan.jpg')).toBe('application/pdf')
  })

  it('Office Open XML — по папке частей, OpenDocument — по записи mimetype', () => {
    const ooxml = (part: string) =>
      Uint8Array.from([
        ...zipEntry('[Content_Types].xml', '<Types/>'),
        ...zipEntry('_rels/.rels', '<Relationships/>'),
        ...zipEntry(part, '<x/>'),
      ])
    expect(detectContentType(ooxml('word/document.xml'), 'a.pdf')).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    )
    expect(detectContentType(ooxml('xl/workbook.xml'), 'a')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    )
    expect(detectContentType(ooxml('ppt/presentation.xml'), 'a')).toBe(
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    )
    for (const kind of ['text', 'spreadsheet', 'presentation']) {
      const type = `application/vnd.oasis.opendocument.${kind}`
      expect(
        detectContentType(
          Uint8Array.from([...zipEntry('mimetype', type), ...zipEntry('content.xml')]),
          'a',
        ),
      ).toBe(type)
    }
    // Архив ZIP, но не документ; OpenDocument не из списка.
    expect(detectContentType(Uint8Array.from(zipEntry('photo.jpg', 'x')), 'a.docx')).toBe(
      OCTET_STREAM,
    )
    expect(
      detectContentType(
        Uint8Array.from(zipEntry('mimetype', 'application/vnd.oasis.opendocument.graphics')),
        'a.odg',
      ),
    ).toBe(OCTET_STREAM)
  })

  it('текст и CSV: CSV отличает только имя', () => {
    const csv = new TextEncoder().encode('імʼя;телефон\r\nОлена;+380671234567\r\n')
    expect(detectContentType(csv, 'export.csv')).toBe('text/csv')
    expect(detectContentType(csv, 'export.txt')).toBe('text/plain')
    // Windows-1251 из Excel — тоже текст.
    expect(
      detectContentType(Uint8Array.from([0xcf, 0xf0, 0xe8, 0xe2, 0xb3, 0xf2, 0x0a]), 'a'),
    ).toBe('text/plain')
  })

  it('HTML, SVG, XML, сценарий, двоичное и старый Office — application/octet-stream', () => {
    const unrecognized = [
      bytes('<!DOCTYPE html><html><script>alert(1)</script>'),
      bytes('\xef\xbb\xbf  <html>'),
      bytes('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      bytes('<?xml version="1.0"?><svg/>'),
      new TextEncoder().encode('Привіт\n<script>alert(1)</script>'),
      bytes([0x00, 0x01, 0x02, 0x03]),
      bytes('MZ', [0x90, 0x00]),
      bytes([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      bytes('#!/bin/sh\necho x\n'),
      bytes('ID3', [3, 0, 0, 0]),
    ]
    for (const head of unrecognized) expect(detectContentType(head, 'file.pdf')).toBe(OCTET_STREAM)
  })

  it('сценарий без признаков в содержимом выдаёт расширение: простым текстом он не станет', () => {
    const script = bytes('@echo off\r\nstart calc\r\n')
    for (const name of ['запуск.bat', 'a.JS', 'сторінка.html', 'a.ps1. ']) {
      expect(detectContentType(script, name), name).toBe(OCTET_STREAM)
    }
    expect(detectContentType(script, 'нотатки.txt')).toBe('text/plain')
  })
})

describe('картинка с разметкой страницы внутри', () => {
  const jpeg = [0xff, 0xd8, 0xff, 0xe0]
  const pixels = Array.from({ length: 100_000 }, (_, i) => (i * 7) % 60)

  it('в начале, после 64 КБ и в самом конце — application/octet-stream', () => {
    const page = '<html><script>alert(1)</script></html>'
    for (const [where, content] of [
      ['комментарий GIF', bytes('GIF89a/*', page, '*/', pixels)],
      ['после пикселей', bytes(jpeg, pixels, page)],
      ['короткий тег в начале', bytes(jpeg, '<svg/onload=alert(1)>', pixels)],
      ['WebP', bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 ', '<!DOCTYPE html>')],
      ['пробелы в doctype', bytes(jpeg, '<!DOCTYPE \n html>')],
    ] as const) {
      expect(detectContentType(content, 'фото.jpg'), where).toBe(OCTET_STREAM)
    }
  })

  it('тег на границе кусков и сигнатура, пришедшая по байту, — тоже', () => {
    const content = bytes('GIF89a', pixels.slice(0, 50), '<script>alert(1)</script>')
    for (const size of [1, 5, 58, 61]) {
      const sniffer = contentTypeSniffer('фото.gif')
      for (let at = 0; at < content.length; at += size) {
        sniffer.push(content.subarray(at, at + size))
      }
      expect(sniffer.type(), `куски по ${size}`).toBe(OCTET_STREAM)
    }
  })

  it('обычное фото с XMP и настройками печати macOS остаётся картинкой', () => {
    const xmp =
      '<?xpacket begin=""?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF/></x:xmpmeta>' +
      '<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" ""><plist/>'
    expect(detectContentType(bytes(jpeg, xmp, pixels), 'фото.jpg')).toBe('image/jpeg')
  })
})
