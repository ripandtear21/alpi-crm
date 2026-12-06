import { formatPhone, isNoteEmpty, noteImageSrc } from '@alpi/shared'
import { type QueryKey, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { type ChangeEvent, type FormEvent, type ReactNode, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Format } from '../../format/format.ts'
import { useFormat } from '../../format/format-provider.tsx'
import { TaskTypeIcon } from '../../routes/settings/task-types-page.tsx'
import { Button } from '../../ui/button.tsx'
import { cx } from '../../ui/cx.ts'
import { Progress } from '../../ui/feedback.tsx'
import { Field, Input } from '../../ui/field.tsx'
import { Tabs } from '../../ui/tabs.tsx'
import { NoteEditor, type NoteImages } from '../note-editor/note-editor.tsx'
import { NoteHtml } from '../note-editor/note-html.tsx'
import { projectQueryKey, useProjectCode } from '../project-switcher/current-project.tsx'
import { TaskForm } from '../task-form/task-form.tsx'
import {
  MAX_FILE_BYTES,
  type TimelineApi,
  TimelineApiError,
  type TimelineCounts,
  type TimelineEntity,
  type TimelineItem,
  type TimelineKind,
  type TimelineOperation,
} from './timeline-api.ts'
import './timeline.css'

// Лента записи (тикеты crm-deals/07 и 13): панель ввода (заметка, задача — форма задачи тикета
// crm-tasks/05, файл) и «Історія» — изменения полей, заметки и файлы по времени, новые сверху, с
// фильтром по виду. Запись — вид и id в пропсах: та же лента у сделки, контакта, организации.
// Выполненные и удалённые задачи (тикет crm-tasks/06) — записи «Виконано» и «Видалено» с темой,
// значком типа и результатом; невыполненные — в блоке «Фокус» (focus.tsx, проп `focus`).
//
// Права приходят пропсами — их считает экран записи: менять запись (добавлять, менять и удалять
// свои заметки и файлы) и «удалять» эту часть системы (чужие). Сервер проверяет каждый запрос
// сам; кнопки без права просто не показываются.
//
// Изменение, сделанное откатом операции (тикет crm-history/07), помечено «скасування операції X»
// со ссылкой на «Налаштування → Історія операцій»; автор строки — тот, кто откатил.
//
// Заметки с форматированием (тикет crm-pipedrive-look/45): поле заметки и «Змінити» — редактор
// NoteEditor, текст в «Історії» — NoteHtml (вторая очистка на клиенте, превью картинок файлов
// CRM). Картинка из редактора загружается файлом этой записи; превью — содержимое файла через
// клиент ленты (запрос с заголовком проекта).

/** Корень ключей кэша ленты записи: экран сбрасывает его после своих изменений записи. */
export function timelineQueryKey(projectId: string, entity: TimelineEntity, id: string): QueryKey {
  return projectQueryKey(projectId, 'timeline', entity, id)
}

/**
 * Фильтр «Історії»: все виды или один. Порядок — как в Pipedrive (тикет crm-pipedrive-look/33):
 * «Усе», «Нотатки (N)», «Задачі (N)», «Файли (N)», «Журнал змін».
 */
const FILTERS = ['all', 'note', 'task', 'file', 'change'] as const
type Filter = (typeof FILTERS)[number]

/** Чипы со счётчиком: «Нотатки (N)»; у «Усе» и «Журнал змін» числа нет, как в Pipedrive. */
const isCounted = (filter: Filter): filter is keyof TimelineCounts =>
  filter === 'note' || filter === 'task' || filter === 'file'

export interface TimelineProps {
  api: TimelineApi
  projectId: string
  entity: TimelineEntity
  id: string
  currentUserId: string
  /** Можно менять запись: добавлять заметки и файлы, менять и удалять свои. */
  canWrite: boolean
  /** Право «удалять» эту часть системы: чужие заметки и файлы. */
  canDeleteOthers: boolean
  /**
   * Текст изменения поля записи; без него или если он вернул null — «поле: было → стало»
   * подписями ленты (RawChange), незнакомое поле — как есть.
   */
  describeChange?: (change: NonNullable<TimelineItem['change']>) => ReactNode
  /** Блок между панелью ввода и историей («Фокус» карточки). */
  focus?: ReactNode
}

export function Timeline(props: TimelineProps) {
  const { t } = useTranslation('timeline')
  const [filter, setFilter] = useState<Filter>('all')
  const queryClient = useQueryClient()
  const root = timelineQueryKey(props.projectId, props.entity, props.id)
  const refresh = () => queryClient.invalidateQueries({ queryKey: root })
  const pages = useHistoryPages(props, filter, root)
  // Числа приходят с первой страницей выбранного фильтра; пока грузится страница другого
  // фильтра, чипы держат прошлые числа, а не мигают без них.
  const fresh = pages.data?.pages[0]?.counts
  const [counts, setCounts] = useState<TimelineCounts | undefined>(fresh)
  if (fresh && fresh !== counts) setCounts(fresh)

  return (
    <div className="timeline">
      {props.canWrite && <Composer {...props} onAdded={refresh} />}
      {props.focus}
      <section className="timeline__history" aria-labelledby="timeline-history">
        <h2 id="timeline-history" className="timeline__title">
          {t('history')}
        </h2>
        <fieldset className="timeline__chips">
          <legend className="visually-hidden">{t('filter.label')}</legend>
          {FILTERS.map((value) => (
            <button
              key={value}
              type="button"
              className={cx('timeline__chip', filter === value && 'timeline__chip--on')}
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {isCounted(value) && counts
                ? t('filter.counted', { label: t(`filter.${value}`), n: counts[value] })
                : t(`filter.${value}`)}
            </button>
          ))}
        </fieldset>
        <History {...props} filter={filter} pages={pages} onChanged={refresh} />
      </section>
    </div>
  )
}

/** Картинки заметок записи: загрузка файлом этой записи и содержимое файла CRM для превью. */
function useNoteImages({ api, projectId, entity, id }: TimelineProps): NoteImages {
  return useMemo(
    () => ({
      async upload(file: File) {
        const { id: fileId } = await api.uploadFile(projectId, entity, id, file)
        return noteImageSrc({ record: entity, recordId: id, fileId })
      },
      load: (ref) => api.downloadFile(projectId, ref.record, ref.recordId, ref.fileId),
    }),
    [api, projectId, entity, id],
  )
}

function useErrorText() {
  const { t } = useTranslation('timeline')
  return (error: unknown) => {
    const code = error instanceof TimelineApiError ? error.code : ''
    return t(`errors.${code}`, { defaultValue: t('errors.unknown') })
  }
}

// ---- Панель ввода -------------------------------------------------------------------------

function Composer(props: TimelineProps & { onAdded: () => void }) {
  const { t } = useTranslation('timeline')
  return (
    <section className="timeline__composer" aria-label={t('composer.label')}>
      <Tabs
        label={t('composer.label')}
        tabs={[
          { id: 'note', label: t('composer.note'), content: <NoteForm {...props} /> },
          { id: 'task', label: t('composer.task'), content: <TaskTab {...props} /> },
          { id: 'file', label: t('composer.file'), content: <FileForm {...props} /> },
        ]}
      />
    </section>
  )
}

/** Вкладка «Задача»: форма задачи к этой записи; после сохранения — снова пустая. */
function TaskTab({
  projectId,
  entity,
  id,
  currentUserId,
  onAdded,
}: TimelineProps & { onAdded: () => void }) {
  const [round, setRound] = useState(0)
  return (
    <TaskForm
      key={round}
      projectId={projectId}
      currentUserId={currentUserId}
      anchor={{ entity, id }}
      onSaved={() => {
        setRound((value) => value + 1)
        onAdded()
      }}
    />
  )
}

function NoteForm(props: TimelineProps & { onAdded: () => void }) {
  const { api, projectId, entity, id, onAdded } = props
  const { t } = useTranslation('timeline')
  const errorText = useErrorText()
  const images = useNoteImages(props)
  const [text, setText] = useState('')
  // Новый ключ — пустой редактор после сохранения.
  const [round, setRound] = useState(0)
  const add = useMutation({
    mutationFn: (value: string) => api.addNote(projectId, entity, id, value),
    onSuccess: () => {
      setText('')
      setRound((value) => value + 1)
      onAdded()
    },
  })
  const save = () => {
    if (!isNoteEmpty(text)) add.mutate(text)
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    save()
  }
  return (
    <form className="timeline__form" onSubmit={submit} aria-label={t('composer.note')}>
      <NoteEditor
        key={round}
        label={t('note.text')}
        placeholder={t('note.placeholder')}
        images={images}
        onChange={setText}
        onSubmit={save}
        {...(add.isError ? { error: errorText(add.error) } : {})}
      />
      <div className="timeline__actions">
        <Button type="submit" variant="primary" size="sm" busy={add.isPending}>
          {t('note.save')}
        </Button>
      </div>
    </form>
  )
}

function FileForm({
  api,
  projectId,
  entity,
  id,
  onAdded,
}: TimelineProps & { onAdded: () => void }) {
  const { t } = useTranslation('timeline')
  const errorText = useErrorText()
  const [tooLarge, setTooLarge] = useState<string | null>(null)
  const upload = useMutation({
    mutationFn: (file: File) => api.uploadFile(projectId, entity, id, file),
    onSuccess: onAdded,
  })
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
    <div className="timeline__form">
      <Field label={t('file.pick')} hint={t('file.hint')} error={error ?? undefined}>
        <Input
          type="file"
          className="timeline__file-input"
          onChange={pick}
          disabled={upload.isPending}
        />
      </Field>
      {upload.isPending && <Progress label={t('file.uploading')} />}
    </div>
  )
}

// ---- История ------------------------------------------------------------------------------

/** Страницы «Історії» выбранного фильтра; первая несёт и числа чипов. */
function useHistoryPages(
  { api, projectId, entity, id }: TimelineProps,
  filter: Filter,
  root: QueryKey,
) {
  const kinds: TimelineKind[] | undefined = filter === 'all' ? undefined : [filter]
  return useInfiniteQuery({
    queryKey: [...root, filter],
    queryFn: ({ pageParam }) => api.page(projectId, entity, id, { kinds, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    retry: false,
  })
}

function History(
  props: TimelineProps & {
    filter: Filter
    pages: ReturnType<typeof useHistoryPages>
    onChanged: () => void
  },
) {
  const { t } = useTranslation('timeline')
  const { filter, pages } = props

  if (pages.isPending) return <p className="timeline__empty">{t('loading')}</p>
  if (pages.isError) {
    return (
      <p className="ui-notice" role="alert">
        {t('errors.unknown')}
      </p>
    )
  }
  const items = pages.data.pages.flatMap((page) => page.items)
  if (items.length === 0) return <p className="timeline__empty">{t(`empty.${filter}`)}</p>
  return (
    <>
      <ol className="timeline__list" aria-label={t('history')}>
        {items.map((item) => (
          <TimelineRow key={`${item.kind}-${item.id}`} item={item} {...props} />
        ))}
      </ol>
      {pages.hasNextPage && (
        <Button
          size="sm"
          variant="quiet"
          busy={pages.isFetchingNextPage}
          onClick={() => pages.fetchNextPage()}
        >
          {t('more')}
        </Button>
      )}
    </>
  )
}

const ICONS: Record<TimelineKind, string> = { note: '✎', file: '⎙', change: '↻', task: '✓' }

function TimelineRow(props: TimelineProps & { item: TimelineItem; onChanged: () => void }) {
  const { t } = useTranslation('timeline')
  const format = useFormat()
  const { item, currentUserId, canWrite, canDeleteOthers } = props
  const when = format.formatDateTime(item.occurredAt)
  const own = item.actorId !== null && item.actorId === currentUserId
  // Своё меняет и удаляет тот, кто может менять запись; чужое удаляет право «удалять».
  const canDelete = own ? canWrite : canDeleteOthers
  return (
    <li className={cx('timeline__item', `timeline__item--${item.kind}`)}>
      <span className="timeline__icon" aria-hidden="true">
        {ICONS[item.kind]}
      </span>
      <article className="timeline__card" aria-label={t(`kind.${item.kind}`)}>
        {item.kind === 'note' && item.note && (
          <NoteBody {...props} note={item.note} canEdit={own && canWrite} canDelete={canDelete} />
        )}
        {item.kind === 'file' && item.file && (
          <FileBody {...props} file={item.file} canDelete={canDelete} />
        )}
        {item.kind === 'change' && item.change && (
          <p className="timeline__change">
            {props.describeChange?.(item.change) ?? <RawChange {...item.change} />}
          </p>
        )}
        {item.kind === 'task' && item.task && <TaskBody task={item.task} />}
        {item.kind === 'change' && item.change?.operation?.kind === 'undo' && (
          <UndoMark operation={item.change.operation} />
        )}
        <p className="timeline__meta">
          <time dateTime={item.occurredAt}>{when}</time>
          <span>
            {item.actorApiKeyId
              ? t('apiKeyActor', { name: item.actorName ?? '' })
              : (item.actorName ?? t('system'))}
          </span>
        </p>
      </article>
    </li>
  )
}

/** Выполненная или удалённая задача: что с ней, тема со значком типа, результат. */
function TaskBody({ task }: { task: NonNullable<TimelineItem['task']> }) {
  const { t } = useTranslation('timeline')
  const { t: tTasks } = useTranslation('tasks')
  return (
    <>
      <p className="timeline__task">
        <span className={cx('timeline__task-state', `timeline__task-state--${task.state}`)}>
          {t(`task.${task.state}`)}
        </span>
        <span className="timeline__task-type" title={task.type.name}>
          <TaskTypeIcon icon={task.type.icon} size={16} />
        </span>
        <b>{task.subject}</b>
      </p>
      {task.result && (
        <p className="timeline__task-result">
          {t('task.result', { result: tTasks(`result.${task.result}`) })}
        </p>
      )}
    </>
  )
}

/** Пометка изменения отката: что откачено, ссылкой на экран истории операций. */
function UndoMark({ operation }: { operation: TimelineOperation }) {
  const { t } = useTranslation('timeline')
  const { t: tHistory } = useTranslation('history')
  const code = useProjectCode()
  const action = operation.undoOf?.action
  return (
    <p className="timeline__undo">
      <Link to="/p/$code/settings/history" params={{ code }}>
        {action
          ? t('undo.mark', {
              action: tHistory(`actions.${action}` as 'actions.deals.archive', {
                defaultValue: action,
              }),
            })
          : operation.undoOf
            ? t('undo.generic')
            : t('undo.key')}
      </Link>
    </p>
  )
}

// Поля контакта и организации, которые пишет API (LOGGED_FIELDS в apps/api/src/contacts и
// organizations, слияние и дубли), — подписью и значением по-человечески; у сделки свой текст
// (deal-changes.tsx). Поле, которого лента не знает, показывается как есть.
const KNOWN_FIELDS = [
  'firstName',
  'lastName',
  'language',
  'organizationId',
  'possibleDuplicate',
  'phones',
  'emails',
  'name',
  'address',
  'website',
  'archivedAt',
  'deletedAt',
  'mergedContactId',
  'mergedIntoId',
  'notDuplicateOf',
] as const
type KnownField = (typeof KNOWN_FIELDS)[number]

const isKnown = (field: string): field is KnownField =>
  KNOWN_FIELDS.some((known) => known === field)

function RawChange({ field, before, after }: NonNullable<TimelineItem['change']>) {
  const { t } = useTranslation('timeline')
  const format = useFormat()
  const raw = (value: unknown) => (value === null || value === undefined ? '—' : String(value))
  if (!isKnown(field)) {
    return (
      <>
        {field}: <b>{raw(before)}</b> → <b>{raw(after)}</b>
      </>
    )
  }
  const shown = (value: unknown): string => {
    if (value === null || value === undefined || value === '') return '—'
    switch (field) {
      case 'possibleDuplicate':
        return value ? t('values.yes') : t('values.no')
      case 'phones':
        // Как в карточке контакта: formatPhone; не номер он возвращает как есть.
        return Array.isArray(value)
          ? value.map((phone) => formatPhone(String(phone))).join(', ') || '—'
          : formatPhone(String(value))
      case 'emails':
        return Array.isArray(value) ? value.join(', ') || '—' : String(value)
      case 'language':
        return value === 'uk' || value === 'ru' ? t(`values.languages.${value}`) : String(value)
      case 'organizationId':
        return t('values.organization')
      case 'mergedContactId':
      case 'mergedIntoId':
      case 'notDuplicateOf':
        return t('values.contact')
      case 'archivedAt':
      case 'deletedAt':
        return format.formatDateTime(String(value))
      default:
        return String(value)
    }
  }
  return (
    <>
      {t(`fields.${field}`)}: <b>{shown(before)}</b> → <b>{shown(after)}</b>
    </>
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
  const { t } = useTranslation('timeline')
  const [asking, setAsking] = useState(false)
  if (!asking) {
    return (
      <Button size="sm" variant="quiet" onClick={() => setAsking(true)}>
        {label}
      </Button>
    )
  }
  return (
    <span className="timeline__confirm">
      <Button size="sm" variant="danger" busy={busy} onClick={onConfirm}>
        {t('confirmDelete')}
      </Button>
      <Button size="sm" variant="quiet" onClick={() => setAsking(false)}>
        {t('cancel')}
      </Button>
    </span>
  )
}

function NoteBody(
  props: TimelineProps & {
    item: TimelineItem
    note: NonNullable<TimelineItem['note']>
    canEdit: boolean
    canDelete: boolean
    onChanged: () => void
  },
) {
  const { api, projectId, entity, id, item, note, canEdit, canDelete, onChanged } = props
  const { t } = useTranslation('timeline')
  const errorText = useErrorText()
  const images = useNoteImages(props)
  const [draft, setDraft] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: (text: string) => api.updateNote(projectId, entity, id, item.id, text),
    onSuccess: () => {
      setDraft(null)
      onChanged()
    },
  })
  const remove = useMutation({
    mutationFn: () => api.deleteNote(projectId, entity, id, item.id),
    onSuccess: onChanged,
  })
  const error = save.error ?? remove.error

  if (draft !== null) {
    const submit = () => {
      if (!isNoteEmpty(draft)) save.mutate(draft)
    }
    return (
      <form
        className="timeline__form"
        aria-label={t('note.edit')}
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <NoteEditor
          label={t('note.text')}
          initialHtml={note.text}
          images={images}
          onChange={setDraft}
          onSubmit={submit}
          {...(save.isError ? { error: errorText(save.error) } : {})}
        />
        <div className="timeline__actions">
          <Button type="submit" size="sm" variant="primary" busy={save.isPending}>
            {t('note.save')}
          </Button>
          <Button size="sm" variant="quiet" onClick={() => setDraft(null)}>
            {t('cancel')}
          </Button>
        </div>
      </form>
    )
  }
  return (
    <>
      <NoteHtml className="timeline__note" html={note.text} images={images} />
      {(canEdit || canDelete) && (
        <div className="timeline__actions">
          {canEdit && (
            <Button size="sm" variant="quiet" onClick={() => setDraft(note.text)}>
              {t('note.edit')}
            </Button>
          )}
          {canDelete && (
            <DeleteButton
              label={t('note.delete')}
              busy={remove.isPending}
              onConfirm={() => remove.mutate()}
            />
          )}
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

function formatSize(bytes: number, format: Format): string {
  const size = (value: number) => format.formatNumber(value, { maximumFractionDigits: 1 })
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${size(bytes / 1024)} KB`
  return `${size(bytes / 1024 / 1024)} MB`
}

function FileBody({
  api,
  projectId,
  entity,
  id,
  item,
  file,
  canDelete,
  onChanged,
}: TimelineProps & {
  item: TimelineItem
  file: NonNullable<TimelineItem['file']>
  canDelete: boolean
  onChanged: () => void
}) {
  const { t } = useTranslation('timeline')
  const format = useFormat()
  const errorText = useErrorText()
  const download = useMutation({
    mutationFn: () => api.downloadFile(projectId, entity, id, item.id),
    onSuccess: (blob) => {
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = file.name
      link.click()
      URL.revokeObjectURL(url)
    },
  })
  const remove = useMutation({
    mutationFn: () => api.deleteFile(projectId, entity, id, item.id),
    onSuccess: onChanged,
  })
  const error = download.error ?? remove.error
  return (
    <>
      <p className="timeline__file">
        <Button
          size="sm"
          variant="quiet"
          busy={download.isPending}
          onClick={() => download.mutate()}
        >
          {file.name}
        </Button>
        <span className="timeline__file-size">{formatSize(file.size, format)}</span>
      </p>
      {canDelete && (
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
