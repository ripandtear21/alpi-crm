import type { NoteImageRef } from '@alpi/shared'
import { useEffect, useState } from 'react'
import type { NoteImages } from './note-editor.tsx'

// Превью картинки заметки (тикет crm-pipedrive-look/45): содержимое файла CRM приходит через
// клиент API (запрос с заголовком проекта) и показывается адресом blob: — браузер не запрашивает
// ни путь `/v1/…` страницы клиента, ни внешние адреса. Тип содержимого проверяется ещё раз:
// превью — только картинки, которые принимает загрузка файлов (JPEG, PNG, WebP, GIF; без SVG).

/** Типы картинок, которые принимает загрузка (apps/api/src/files/sniff.ts, ALLOWED_TYPES). */
export const NOTE_IMAGE_TYPES: readonly string[] = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]

/** Наибольший файл — как в API (apps/api/src/files/files.ts, MAX_FILE_BYTES). */
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024

export const isNoteImageType = (type: string) => NOTE_IMAGE_TYPES.includes(type)

/** Адрес blob: превью файла CRM или null — файла нет, он недоступен или не картинка. */
export async function loadPreview(
  images: Pick<NoteImages, 'load'> | undefined,
  ref: NoteImageRef,
): Promise<string | null> {
  if (!images) return null
  try {
    const blob = await images.load(ref)
    return isNoteImageType(blob.type) ? URL.createObjectURL(blob) : null
  } catch {
    return null
  }
}

export type PreviewState =
  | { state: 'loading' }
  | { state: 'ready'; url: string }
  | { state: 'missing' }

/** Превью картинки `ref`; адрес blob: освобождается при смене картинки и при уходе со страницы. */
export function usePreview(
  images: Pick<NoteImages, 'load'> | undefined,
  ref: NoteImageRef,
): [PreviewState, () => void] {
  const [preview, setPreview] = useState<PreviewState>({ state: 'loading' })
  const { record, recordId, fileId } = ref
  useEffect(() => {
    let alive = true
    let url: string | null = null
    setPreview({ state: 'loading' })
    void loadPreview(images, { record, recordId, fileId }).then((loaded) => {
      url = loaded
      if (!alive) {
        if (loaded) URL.revokeObjectURL(loaded)
        return
      }
      setPreview(loaded ? { state: 'ready', url: loaded } : { state: 'missing' })
    })
    return () => {
      alive = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [images, record, recordId, fileId])
  return [preview, () => setPreview({ state: 'missing' })]
}
