import { isNoteEmpty, noteImageSrc } from '@alpi/shared'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useOfflineText } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { Combobox, type ComboboxOption } from '../../ui/combobox.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { NoteEditor, type NoteImages, noteFits } from '../note-editor/note-editor.tsx'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import { SEARCH_MIN_LENGTH, type SearchApi, type SearchResults } from '../search-bar/search-api.ts'
import {
  type TimelineApi,
  TimelineApiError,
  type TimelineEntity,
} from '../timeline/timeline-api.ts'
import './quick-note-dialog.css'

// Окно «Нова нотатка» быстрого добавления (тикет crm-pipedrive-look/21, пункт N меню «+»):
// запись — поиском шапки (`/v1/search`: сделки, контакты, организации; охват роли держит
// сервер), текст — редактором заметки с форматированием (components/note-editor, тикет 45).
// Сохранение — заметка в ленте выбранной записи.

/** Запись, к которой добавляется заметка. */
export interface QuickNoteRecord {
  entity: TimelineEntity
  id: string
  name: string
}

export interface QuickNoteDialogProps {
  projectId: string
  search: SearchApi
  timeline: TimelineApi
  /** Виды записей, к которым роль может добавить заметку; других поиск не предлагает. */
  entities: readonly TimelineEntity[]
  onClose: () => void
  /** Заметка сохранена; окно закрывает родитель. */
  onSaved: (record: QuickNoteRecord) => void
}

/** Пауза перед поиском: не запрос на каждую букву (как у привязок задачи). */
const SEARCH_DELAY_MS = 250

/** Найденные записи разрешённых видов — по порядку групп поиска шапки. */
function recordsOf(results: SearchResults, entities: readonly TimelineEntity[]): QuickNoteRecord[] {
  const found: QuickNoteRecord[] = []
  if (entities.includes('deals')) {
    for (const deal of results.deals.items) {
      found.push({ entity: 'deals', id: deal.id, name: deal.title })
    }
  }
  if (entities.includes('contacts')) {
    for (const contact of results.contacts.items) {
      const name = [contact.firstName, contact.lastName].filter(Boolean).join(' ')
      found.push({ entity: 'contacts', id: contact.id, name })
    }
  }
  if (entities.includes('organizations')) {
    for (const organization of results.organizations.items) {
      found.push({ entity: 'organizations', id: organization.id, name: organization.name })
    }
  }
  return found
}

export function QuickNoteDialog({
  projectId,
  search,
  timeline,
  entities,
  onClose,
  onSaved,
}: QuickNoteDialogProps) {
  const { t } = useTranslation(['layout', 'timeline'])
  const offlineText = useOfflineText()
  const queryClient = useQueryClient()
  const formId = useId()
  const [query, setQuery] = useState('')
  /** Последний ответ и текст, на который он пришёл; null — ответа ещё нет. */
  const [found, setFound] = useState<{ text: string; items: QuickNoteRecord[] } | null>(null)
  /** Сервер ответил на то, что введено сейчас: до этого «ничего не найдено» говорить рано. */
  const answered = found?.text === query.trim()
  const [record, setRecord] = useState<QuickNoteRecord | null>(null)
  const [text, setText] = useState('')

  useEffect(() => {
    const value = query.trim()
    if (value.length < SEARCH_MIN_LENGTH) {
      setFound(null)
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      search.search(projectId, value, controller.signal).then(
        (results) => {
          if (controller.signal.aborted) return
          setFound({ text: value, items: recordsOf(results, entities) })
        },
        () => {
          if (!controller.signal.aborted) setFound(null)
        },
      )
    }, SEARCH_DELAY_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [search, projectId, query, entities])

  // Картинка из редактора — файлом выбранной записи, как в её ленте (timeline.tsx).
  const images = useMemo<NoteImages | undefined>(() => {
    if (!record) return undefined
    const { entity, id } = record
    return {
      async upload(file: File) {
        const { id: fileId } = await timeline.uploadFile(projectId, entity, id, file)
        return noteImageSrc({ record: entity, recordId: id, fileId })
      },
      load: (ref) => timeline.downloadFile(projectId, ref.record, ref.recordId, ref.fileId),
    }
  }, [timeline, projectId, record])

  const save = useMutation({
    mutationFn: (target: QuickNoteRecord) =>
      timeline.addNote(projectId, target.entity, target.id, text),
    onSuccess: (_result, target) => {
      // Лента записи перечитывается, если она открыта.
      void queryClient.invalidateQueries({
        queryKey: projectQueryKey(projectId, 'timeline', target.entity, target.id),
      })
      onSaved(target)
    },
  })

  const canSave = record !== null && noteFits(text) && !isNoteEmpty(text)
  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    if (record && canSave && !save.isPending) save.mutate(record)
  }

  const kindName = (entity: TimelineEntity) => t(`layout:quickAdd.note.kinds.${entity}`)
  const options: ComboboxOption[] = (found?.items ?? []).map((item) => ({
    id: `${item.entity}:${item.id}`,
    label: item.name,
    hint: kindName(item.entity),
  }))
  const pick = (option: ComboboxOption) => {
    const chosen = found?.items.find((item) => `${item.entity}:${item.id}` === option.id)
    if (!chosen) return
    setRecord(chosen)
    setQuery('')
    setFound(null)
  }

  const error =
    save.error instanceof TimelineApiError
      ? t(`timeline:errors.${save.error.code}`, { defaultValue: t('timeline:errors.unknown') })
      : save.isError
        ? (offlineText(save.error) ?? t('timeline:errors.unknown'))
        : null

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('layout:quickAdd.note.title')}
      className="quick-note"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('layout:quickAdd.note.cancel')}
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            busy={save.isPending}
            disabled={!canSave}
          >
            {t('layout:quickAdd.note.save')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="quick-note__form"
        aria-label={t('layout:quickAdd.note.title')}
        noValidate
        onSubmit={submit}
      >
        <fieldset className="quick-note__record">
          <legend className="ui-field__label">{t('layout:quickAdd.note.record')}</legend>
          {record ? (
            <p className="quick-note__chip">
              <span className="quick-note__kind">{kindName(record.entity)}</span>
              <span>{record.name}</span>
              <button
                type="button"
                className="quick-note__remove"
                aria-label={t('layout:quickAdd.note.remove', { name: record.name })}
                onClick={() => setRecord(null)}
              >
                ×
              </button>
            </p>
          ) : (
            <Combobox
              label={t('layout:quickAdd.note.search')}
              hideLabel
              value={query}
              onValueChange={setQuery}
              options={options}
              onSelect={pick}
              {...(answered ? { emptyText: t('layout:quickAdd.note.searchEmpty') } : {})}
            />
          )}
        </fieldset>
        <NoteEditor
          label={t('layout:quickAdd.note.text')}
          placeholder={t('layout:quickAdd.note.placeholder')}
          onChange={setText}
          onSubmit={() => submit()}
          {...(images ? { images } : {})}
          {...(error ? { error } : {})}
        />
      </form>
    </Dialog>
  )
}
