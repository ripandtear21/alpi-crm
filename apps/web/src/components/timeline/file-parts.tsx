import { needsFileWarning } from '@alpi/shared'
import { useMutation } from '@tanstack/react-query'
import { type ChangeEvent, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Format } from '../../format/format.ts'
import { useFormat } from '../../format/format-provider.tsx'
import { useOfflineText } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { ExternalLink, httpsUrl } from '../../ui/external-link.tsx'
import { Progress } from '../../ui/feedback.tsx'
import { Field, Input } from '../../ui/field.tsx'
import { MAX_FILE_BYTES, TimelineApiError } from './timeline-api.ts'
import './timeline.css'

// Файл записи на экране: выбрать и отправить, название со скачиванием, удалить. Общие части ленты
// карточки (timeline.tsx) и формы задачи (task-form/task-files.tsx, тикет crm-pipedrive-sync/46):
// запросы приходят функциями, запись им не важна.

/** Текст отказа API по его коду; незнакомый — «Не вдалося виконати дію». */
export function useErrorText() {
  const { t } = useTranslation('timeline')
  const offlineText = useOfflineText()
  return (error: unknown) => {
    const offline = offlineText(error)
    if (offline) return offline
    const code = error instanceof TimelineApiError ? error.code : ''
    return t(`errors.${code}`, { defaultValue: t('errors.unknown') })
  }
}

/**
 * Подтверждение удаления на месте: «Так, видалити» и «Скасувати». Фокус встаёт на подтверждение —
 * кнопка или пункт меню, которые его открыли, к этому времени уже скрыты.
 */
export function ConfirmDelete({
  busy,
  onConfirm,
  onCancel,
}: {
  busy: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation('timeline')
  const confirm = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    confirm.current?.focus()
  }, [])
  return (
    <span className="timeline__confirm">
      <Button ref={confirm} size="sm" variant="danger" busy={busy} onClick={onConfirm}>
        {t('confirmDelete')}
      </Button>
      <Button size="sm" variant="quiet" onClick={onCancel}>
        {t('cancel')}
      </Button>
    </span>
  )
}

/** Кнопка удаления с подтверждением на месте: первое нажатие спрашивает, второе удаляет. */
function DeleteButton({
  label,
  onConfirm,
  busy,
}: {
  label: string
  onConfirm: () => void
  busy: boolean
}) {
  const [asking, setAsking] = useState(false)
  if (!asking) {
    return (
      <Button size="sm" variant="quiet" onClick={() => setAsking(true)}>
        {label}
      </Button>
    )
  }
  return <ConfirmDelete busy={busy} onConfirm={onConfirm} onCancel={() => setAsking(false)} />
}

/** Поле выбора файла: выбранный сразу уходит (`upload`); больше предела — отказ до отправки. */
export function FilePicker({
  upload: send,
  onAdded,
}: {
  upload: (file: File) => Promise<unknown>
  onAdded: () => void
}) {
  const { t } = useTranslation('timeline')
  const errorText = useErrorText()
  const [tooLarge, setTooLarge] = useState<string | null>(null)
  const upload = useMutation({ mutationFn: send, onSuccess: onAdded })
  const pick = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    // Тот же файл можно выбрать снова после отказа.
    event.target.value = ''
    if (!file) return
    upload.reset()
    // Больше предела — отказ до отправки: 25 МБ не уходят в сеть ради ответа 413.
    if (file.size > MAX_FILE_BYTES) {
      setTooLarge(t('file.tooLarge', { name: file.name }))
      return
    }
    setTooLarge(null)
    upload.mutate(file)
  }
  const error = tooLarge ?? (upload.isError ? errorText(upload.error) : null)
  return (
    <>
      <Field label={t('file.pick')} hint={t('file.hint')} error={error ?? undefined}>
        <Input
          type="file"
          className="timeline__file-input"
          onChange={pick}
          disabled={upload.isPending}
        />
      </Field>
      {upload.isPending && <Progress label={t('file.uploading')} />}
    </>
  )
}

export function formatSize(bytes: number, format: Format): string {
  const size = (value: number) => format.formatNumber(value, { maximumFractionDigits: 1 })
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${size(bytes / 1024)} KB`
  return `${size(bytes / 1024 / 1024)} MB`
}

/** Файл на экране; `url` — файл-ссылка: у неё ни типа, ни размера. */
export interface ShownFile {
  name: string
  url: string | null
  contentType: string | null
  size: number | null
}

/** Название файла: скачать или открыть ссылку, предупреждение о виде; удаление — без `onDelete` нет. */
export function FileLine({
  file,
  download: read,
  onDelete,
  onDeleted,
}: {
  file: ShownFile
  download: () => Promise<Blob>
  onDelete: (() => Promise<void>) | null
  onDeleted: () => void
}) {
  const { t } = useTranslation('timeline')
  const format = useFormat()
  const errorText = useErrorText()
  const download = useMutation({
    mutationFn: read,
    onSuccess: (blob) => {
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = file.name
      link.click()
      URL.revokeObjectURL(url)
    },
  })
  const remove = useMutation({ mutationFn: async () => onDelete?.(), onSuccess: onDeleted })
  const error = download.error ?? remove.error
  const warningId = useId()
  // Файл-ссылка: открывается сам внешний адрес, в CRM скачивать нечего.
  const external = file.url ? httpsUrl(file.url) : null
  const risky =
    !file.url && needsFileWarning({ name: file.name, contentType: file.contentType ?? '' })
  return (
    <>
      {file.url ? (
        <p className="timeline__file timeline__file--link">
          <span>
            <span aria-hidden="true">🔗 </span>
            {external ? <ExternalLink href={external.href}>{file.name}</ExternalLink> : file.name}
          </span>
          {external && <span className="timeline__file-site">{external.hostname}</span>}
        </p>
      ) : (
        <p className="timeline__file">
          <Button
            size="sm"
            variant="quiet"
            aria-describedby={risky ? warningId : undefined}
            busy={download.isPending}
            onClick={() => download.mutate()}
          >
            {file.name}
          </Button>
          <span className="timeline__file-size">{formatSize(file.size ?? 0, format)}</span>
        </p>
      )}
      {risky && (
        <p id={warningId} className="timeline__file-warning">
          {t('file.warning')}
        </p>
      )}
      {onDelete && (
        <div className="timeline__actions">
          <DeleteButton
            label={t('file.delete')}
            busy={remove.isPending}
            onConfirm={() => remove.mutate()}
          />
        </div>
      )}
      {error && (
        <p className="ui-notice" role="alert">
          {errorText(error)}
        </p>
      )}
    </>
  )
}
