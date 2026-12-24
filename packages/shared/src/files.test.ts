import { describe, expect, it } from 'vitest'
import { hasRiskyExtension, needsFileWarning, OCTET_STREAM } from './files.ts'

// Предупреждение у названия файла (тикет crm-deals/26): опасное расширение или содержимое, которое
// сервер не опознал, а имя не похоже на обычный файл.

describe('needsFileWarning', () => {
  const warned = (name: string, contentType: string = OCTET_STREAM) =>
    needsFileWarning({ name, contentType })

  it('опознанные виды и обычные звук, видео, архив, старый документ — без предупреждения', () => {
    expect(warned('договір.pdf', 'application/pdf')).toBe(false)
    expect(warned('фото', 'image/png')).toBe(false)
    for (const name of ['дзвінок.mp3', 'урок.MP4', 'архів.zip', 'IMG_1.HEIC', 'a.doc', 'b.xls']) {
      expect(warned(name), name).toBe(false)
    }
  })

  it('страница, сценарий и программа — с предупреждением при любом виде', () => {
    for (const name of ['сторінка.html', 'лого.SVG', 'запуск.bat', 'setup.exe', 'звіт.xlsm']) {
      expect(warned(name), name).toBe(true)
      expect(warned(name, 'application/pdf'), name).toBe(true)
    }
  })

  it('не опознан, и имя этого не объясняет — с предупреждением; прежний неверный вид — тоже', () => {
    for (const name of ['фото.jpg', 'дані.xyz', 'безрозширення', 'договір.pdf']) {
      expect(warned(name), name).toBe(true)
    }
    expect(warned('фото.jpg', 'text/html')).toBe(true)
  })

  it('расширение — последнее; точки и пробелы в конце его не прячут', () => {
    expect(hasRiskyExtension('фото.jpg.exe')).toBe(true)
    expect(hasRiskyExtension('фото.jpg.exe. .')).toBe(true)
    expect(hasRiskyExtension('фото.exe.jpg')).toBe(false)
    expect(hasRiskyExtension('exe')).toBe(false)
  })
})
