import { useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useProjectFormat } from '../../format/format-provider.tsx'
import { ProjectZoneMark } from '../../format/zone-mark.tsx'
import { useOfflineText } from '../../offline.ts'
import { dropMovedTasks } from '../../routes/deals/$dealId/handed-over.tsx'
import { Button } from '../../ui/button.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { useCustomFieldName } from './custom-field-name.ts'
import { type MergeRecord, mergeErrorCode, type UndoSkip } from './merge-api.tsx'
import './merge.css'

// Откат слияния контактов (тикет crm-intake/01) и сделок (тикет crm-intake/02; ADR 0005) — одно
// окно, список и страница слитой записи с параметром вида записи (тикет crm-intake/12):
// «Скасувати об'єднання» в карточке оставшейся (список слияний за 30 дней), на странице слитой и в
// журнале проекта. Подтверждение, затем итог: что не вернулось — удалено окончательно или
// изменено после слияния (такое поле откат не трогает).
//
// Тексты — в пространстве карточки записи (`contact-card` или `deal-card`), ключи `merge.*` у
// обеих одни; имя слитой записи в тексте — `{{name}}` у контакта, `{{title}}` у сделки.

/** Пространство текстов карточки записи. */
export type MergeTexts = 'contact-card' | 'deal-card'

/**
 * Текст отказа слияния или отката по коду ответа: `merge.errors.<код>` пространства `ns`, иначе
 * «неизвестная ошибка».
 */
export function useMergeErrorText(ns: MergeTexts) {
  const { t } = useTranslation(ns)
  const offlineText = useOfflineText()
  return (failure: unknown): string => {
    const code = mergeErrorCode(failure)
    return code === ''
      ? (offlineText(failure) ?? t('errors.unknown'))
      : t(`merge.errors.${code}`, { defaultValue: t('errors.unknown') })
  }
}

const CUSTOM = 'custom.'

/**
 * Что откат не вернул. Своё поле — названием из настроек проекта, код — только если поля больше
 * нет (тикет crm-pipedrive-look/75); описания полей запрашиваются, только если такой пропуск есть.
 * Одинаковые строки («Задача — змінено…») — одной, с числом (тикет crm-pipedrive-look/88).
 */
function SkippedList({
  ns,
  projectId,
  skipped,
  fieldName,
}: {
  ns: MergeTexts
  projectId: string
  skipped: readonly UndoSkip[]
  fieldName: (field: string) => string
}) {
  const { t } = useTranslation(ns)
  const customName = useCustomFieldName(projectId, ns === 'contact-card' ? 'contact' : 'deal', {
    enabled: skipped.some((skip) => skip.field?.startsWith(CUSTOM)),
  })
  const text = (skip: UndoSkip): string => {
    if (skip.kind === 'field') {
      const field = skip.field ?? ''
      const code = field.startsWith(CUSTOM) ? field.slice(CUSTOM.length) : null
      const name =
        code === null ? fieldName(field) : (customName(code) ?? t('merge.customField', { code }))
      return t('merge.undo.fieldChanged', { field: name })
    }
    const what = t(`merge.undo.kinds.${skip.kind}`, { defaultValue: skip.kind })
    return skip.reason === 'gone'
      ? t('merge.undo.gone', { what })
      : t('merge.undo.changed', { what })
  }
  const lines = new Map<string, number>()
  for (const line of skipped.map(text)) lines.set(line, (lines.get(line) ?? 0) + 1)
  return (
    <ul className="merge-preview__list" aria-label={t('merge.undo.skippedTitle')}>
      {[...lines].map(([line, count]) => (
        <li key={line}>{count > 1 ? `${line} (${count})` : line}</li>
      ))}
    </ul>
  )
}

/** Имя слитой записи в текстах: контакт — `{{name}}`, сделка — `{{title}}`. */
const named = (name: string) => ({ name, title: name })

/** Итог отката: что не вернулось. */
interface UndoOutcome {
  skipped: UndoSkip[]
}

/** Подтверждение отката и его итог. */
export function UndoDialog<Result extends UndoOutcome>({
  ns,
  projectId,
  undo,
  confirmText,
  doneText,
  fieldName,
  onClose,
  onUndone,
}: {
  ns: MergeTexts
  projectId: string
  /** Откат на сервере. */
  undo: () => Promise<Result>
  /** Текст подтверждения: что станет с записями. */
  confirmText: string
  /** Что стало со слитой записью — текст итога. */
  doneText: (result: Result) => string
  /** Название заполнявшегося поля записи (не пользовательского). */
  fieldName: (field: string) => string
  onClose: () => void
  /** Откат прошёл: вызывается сразу, итог остаётся на экране до «Закрити». */
  onUndone: (result: Result) => void
}) {
  const { t } = useTranslation(ns)
  const errorText = useMergeErrorText(ns)
  const queryClient = useQueryClient()
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<Result | null>(null)

  async function confirm() {
    setError(null)
    setSending(true)
    try {
      const done = await undo()
      dropMovedTasks(queryClient, projectId)
      setResult(done)
      onUndone(done)
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setSending(false)
    }
  }

  if (result) {
    return (
      <Dialog
        open
        onClose={onClose}
        title={t('merge.undo.doneTitle')}
        footer={
          <Button variant="primary" onClick={onClose}>
            {t('merge.undo.close')}
          </Button>
        }
      >
        <p role="status">{doneText(result)}</p>
        {result.skipped.length > 0 && (
          <>
            <p>{t('merge.undo.skippedTitle')}</p>
            <SkippedList
              ns={ns}
              projectId={projectId}
              skipped={result.skipped}
              fieldName={fieldName}
            />
          </>
        )}
      </Dialog>
    )
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('merge.undo.title')}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button variant="danger" busy={sending} onClick={() => void confirm()}>
            {t('merge.undo.submit')}
          </Button>
        </>
      }
    >
      <p>{confirmText}</p>
      {error && (
        <p className="ui-notice" role="alert">
          {error}
        </p>
      )}
    </Dialog>
  )
}

/** Слияние, которое откатывают из списка: id и имя слитой записи. */
export interface UndoTarget {
  id: string
  name: string
}

/**
 * Слияния в запись за 30 дней с «Скасувати об'єднання». Пусто — блока нет. Оформление блока —
 * карточки записи (`block`: классы секции, заголовка и списка).
 */
export function MergeList<Item extends MergeRecord>({
  ns,
  headingId,
  block,
  items,
  mergedName,
  canUndo,
  renderUndo,
}: {
  ns: MergeTexts
  headingId: string
  block: { section: string; head: string; list?: string }
  items: readonly Item[]
  /** Имя слитой записи. */
  mergedName: (item: Item) => string
  canUndo: boolean
  /** Окно отката слияния `target`; `close` — закрыть его. */
  renderUndo: (target: UndoTarget, close: () => void) => ReactNode
}) {
  const { t } = useTranslation(ns)
  // Окно отката — часами проекта, у всех один последний день (тикет crm-build/35).
  const format = useProjectFormat()
  const [undoing, setUndoing] = useState<UndoTarget | null>(null)
  if (items.length === 0 && undoing === null) return null
  return (
    <section className={block.section} aria-labelledby={headingId}>
      <h2 id={headingId} className={block.head}>
        {t('merge.listTitle')}
      </h2>
      <ul className={block.list ? `${block.list} merge-list` : 'merge-list'}>
        {items.map((item) => {
          const name = mergedName(item)
          return (
            <li key={item.id} className="merge-list__item">
              <span>
                {t('merge.listItem', {
                  ...named(name),
                  date: format.formatDate(item.mergedAt),
                  until: format.formatDate(item.undoUntil),
                })}
                <ProjectZoneMark at={item.undoUntil} />
              </span>
              {canUndo && (
                <Button size="sm" onClick={() => setUndoing({ id: item.id, name })}>
                  {t('merge.undo.action')}
                </Button>
              )}
            </li>
          )
        })}
      </ul>
      {undoing && renderUndo(undoing, () => setUndoing(null))}
    </section>
  )
}

/**
 * Прямая ссылка на слитую запись: «… об'єднано з X» со ссылкой на оставшуюся (`survivorLink` —
 * по её id) и кнопкой отката, пока он доступен (30 дней, право «змінювати»).
 */
export function MergedNotice({
  ns,
  headingId,
  details,
  canUndo,
  survivorLink,
  renderUndo,
}: {
  ns: MergeTexts
  headingId: string
  /** Подробности ответа 404 CONTACT_MERGED или DEAL_MERGED (apps/api/src/merge/merged.ts). */
  details: Record<string, unknown>
  canUndo: boolean
  survivorLink: (survivorId: string) => ReactNode
  /** Окно отката слияния `mergeId`; `close` — закрыть его. */
  renderUndo: (mergeId: string, close: () => void) => ReactNode
}) {
  const { t } = useTranslation(ns)
  const [undoing, setUndoing] = useState(false)
  const survivorId = mergedIntoId(details)
  const mergeId = typeof details.merge_id === 'string' ? details.merge_id : null
  const undoUntil = typeof details.undo_until === 'string' ? Date.parse(details.undo_until) : NaN
  const undoAvailable = canUndo && mergeId !== null && undoUntil > Date.now()
  return (
    <section className="merge-notice" aria-labelledby={headingId}>
      <h1 id={headingId}>{t('merge.mergedTitle')}</h1>
      <p>
        {t('merge.mergedInto')} {survivorId && survivorLink(survivorId)}
      </p>
      {undoAvailable && <Button onClick={() => setUndoing(true)}>{t('merge.undo.action')}</Button>}
      {undoing && mergeId && renderUndo(mergeId, () => setUndoing(false))}
    </section>
  )
}

/** Оставшаяся запись из подробностей ответа 404 CONTACT_MERGED или DEAL_MERGED. */
export const mergedIntoId = (details: Record<string, unknown>): string | null =>
  typeof details.merged_into_id === 'string' ? details.merged_into_id : null
