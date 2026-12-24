import { describe, expect, it } from 'vitest'
import { parseHttpsUrl } from './https-url.ts'

describe('внешний адрес', () => {
  it('https — принимается, в едином виде', () => {
    expect(parseHttpsUrl('HTTPS://Files.Example.com/a b')?.href).toBe(
      'https://files.example.com/a%20b',
    )
  })

  it.each([
    'http://example.com',
    'javascript:alert(1)',
    'https://user@example.com',
    'https://user:secret@example.com',
    'https://:secret@example.com',
    'https://',
    'example.com',
    '',
  ])('%s — нет', (text) => {
    expect(parseHttpsUrl(text)).toBeNull()
  })
})
