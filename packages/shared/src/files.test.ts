import { describe, expect, it } from 'vitest'
import { hasRiskyExtension, needsFileWarning, OCTET_STREAM } from './files.ts'

// Предупреждение у названия файла (тикет crm-deals/26): опасное расширение или имя картинки либо
// PDF у другого содержимого.

describe('needsFileWarning', () => {
  const warned = (name: string, contentType: string = OCTET_STREAM) =>
    needsFileWarning({ name, contentType })

  it('опознанные виды и обычные файлы, которых сервер не опознаёт, — без предупреждения', () => {
    expect(warned('договір.pdf', 'application/pdf')).toBe(false)
    expect(warned('фото', 'image/png')).toBe(false)
    // Картинка с расширением другой картинки — всё равно картинка.
    expect(warned('фото.jpg', 'image/webp')).toBe(false)
    for (const name of [
      'дзвінок.mp3',
      'архів.zip',
      'IMG_1.HEIC',
      'a.doc',
      'план.dwg',
      'підпис.asice',
      'схема.vsdx',
      'лист.eml',
      // Excel с паролем, большая таблица и текст в UTF-16.
      'ціни.xlsx',
      'великі.xlsb',
      'нотатки.txt',
      'клієнти.csv',
      'безрозширення',
    ]) {
      expect(warned(name), name).toBe(false)
    }
  })

  it('страница, сценарий и программа — с предупреждением при любом виде', () => {
    for (const name of ['сторінка.html', 'лого.SVG', 'запуск.bat', 'setup.exe', 'звіт.xlsm']) {
      expect(warned(name), name).toBe(true)
      expect(warned(name, 'application/pdf'), name).toBe(true)
    }
  })

  it('имя обещает картинку или PDF, а содержимое другое — с предупреждением', () => {
    for (const name of ['фото.jpg', 'a.JPEG', 'b.png', 'c.webp', 'd.gif', 'договір.pdf']) {
      expect(warned(name), name).toBe(true)
      expect(warned(name, 'text/html'), name).toBe(true)
    }
  })

  it('расширение — последнее; точки, пробелы и невидимые знаки в конце его не прячут', () => {
    expect(hasRiskyExtension('фото.jpg.exe')).toBe(true)
    expect(hasRiskyExtension('CRM.appref-ms')).toBe(true)
    expect(hasRiskyExtension('сервер.rdp')).toBe(true)
    expect(hasRiskyExtension('фото.jpg.exe. .')).toBe(true)
    // Знаки направления текста и нулевой ширины на экране не видны.
    expect(hasRiskyExtension('x.bat\u200e')).toBe(true)
    expect(hasRiskyExtension('x.bat\u200b .\u2060')).toBe(true)
    expect(hasRiskyExtension('фото.exe.jpg')).toBe(false)
    expect(hasRiskyExtension('exe')).toBe(false)
  })
})
