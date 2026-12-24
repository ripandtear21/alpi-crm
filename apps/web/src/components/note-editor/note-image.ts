import { NOTE_IMAGE_TYPES, type NoteImageRef, noteImageSrc } from '@alpi/shared'
import { useEffect, useState } from 'react'
import type { TimelineApi, TimelineEntity } from '../timeline/timeline-api.ts'
import type { NoteImages } from './note-editor.tsx'

// Превью картинки заметки (тикет crm-pipedrive-look/45): содержимое файла CRM приходит через
// клиент API (запрос с заголовком проекта) и показывается адресом blob: — браузер не запрашивает
// ни путь `/v1/…` страницы клиента, ни внешние адреса. Тип содержимого проверяется ещё раз:
// превью — только картинки из NOTE_IMAGE_TYPES (JPEG, PNG, WebP, GIF; без SVG).

/** Наибольший файл — как в API (apps/api/src/files/files.ts, MAX_FILE_BYTES). */
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024

export const isNoteImageType = (type: string) =>
  (NOTE_IMAGE_TYPES as readonly string[]).includes(type)

/**
 * Картинка заметки — файлом записи; ответ — путь для `img`. Сервер не признал содержимое картинкой
 * (страница с именем «фото.jpg») — в заметку она не встанет: файл удаляется, вставка — с ошибкой.
 */
export async function uploadNoteImage(
  api: Pick<TimelineApi, 'uploadFile' | 'deleteFile'>,
  projectId: string,
  record: TimelineEntity,
  recordId: string,
  file: File,
): Promise<string> {
  const { id: fileId, contentType } = await api.uploadFile(projectId, record, recordId, file)
  if (!isNoteImageType(contentType)) {
    await api.deleteFile(projectId, record, recordId, fileId)
    throw new Error(`файл — не картинка: ${contentType}`)
  }
  return noteImageSrc({ record, recordId, fileId })
}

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
