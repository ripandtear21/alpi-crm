import { isNoteEmpty, needsFileWarning, type RolePermissions } from '@alpi/shared'
import {
  type QueryKey,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  type ChangeEvent,
  createContext,
  type FormEvent,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { Format } from '../../format/format.ts'
import { useFormat } from '../../format/format-provider.tsx'
import { valueText } from '../../format/value-text.ts'
import { useOfflineText } from '../../offline.ts'
import { TaskTypeIcon } from '../../routes/settings/task-types-page.tsx'
import { Button } from '../../ui/button.tsx'
import { cx } from '../../ui/cx.ts'
import { ExternalLink, httpsUrl } from '../../ui/external-link.tsx'
import { Progress } from '../../ui/feedback.tsx'
import { Field, Input } from '../../ui/field.tsx'
import { Menu, type MenuItem } from '../../ui/menu.tsx'
import { PhoneList } from '../../ui/phone-number.tsx'
import { Tabs } from '../../ui/tabs.tsx'
import { useCustomFieldsApi } from '../custom-fields/custom-fields-api.tsx'
import { useOwnerName, useProjectMembers } from '../custom-fields/project-members.ts'
import { NoteEditor, type NoteImages, noteFits } from '../note-editor/note-editor.tsx'
import { NoteHtml } from '../note-editor/note-html.tsx'
import { uploadNoteImage } from '../note-editor/note-image.ts'
import { projectQueryKey, useProjectCode } from '../project-switcher/current-project.tsx'
import { TaskForm } from '../task-form/task-form.tsx'
import { useValueList, ValueName } from '../value-lists/value-lists-api.tsx'
import { rawValue } from './raw-value.ts'
import {
  MAX_FILE_BYTES,
  MAX_PINNED_NOTES,
  type Note,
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
// свои заметки и файлы) и «удалять» эту часть системы (удалять чужие файлы, менять и удалять чужие
// заметки). Сервер проверяет каждый запрос сам; кнопки без права просто не показываются.
//
// Изменённая заметка (тикет crm-deals/30): автор прежний, рядом — «Змінив X» и когда (NoteEdited), под
// текстом — «Попередні версії» (NoteVersions). Удалённая заметка уходит в корзину проекта.
//
// Изменение, сделанное откатом операции (тикет crm-history/07), помечено «скасування операції X»
// со ссылкой на «Налаштування → Історія операцій»; автор строки — тот, кто откатил.
//
// Заметки с форматированием (тикет crm-pipedrive-look/45): поле заметки и «Змінити» — редактор
// NoteEditor, текст в «Історії» — NoteHtml (вторая очистка на клиенте, превью картинок файлов
// CRM). Картинка из редактора загружается файлом этой записи; превью — содержимое файла через
// клиент ленты (запрос с заголовком проекта).
//
// Закреплённые заметки (тикет crm-pipedrive-look/32): у заметки «Історії» — меню «⋯» с пунктом
// «Закріпити» / «Відкріпити» (любая заметка записи при праве менять её), у закреплённой —
// булавка; у поля заметки — «Закріплено N/100», как «2/100 notes» в Pipedrive. Что закреплено,
// лента берёт из списка закреплённых (usePinnedNotes) — тот же запрос показывает «Фокус».
//
// Правая колонка записи (тикет crm-pipedrive-look/55): панель ввода, «Фокус» и «Історія» —
// одинаковые карточки (timeline.css); чипы-фильтры «Історії» — тот же компонент Tabs, что вкладки
// панели ввода (роль tab, выбранный — aria-selected), панель выбранного чипа — список истории.
// «Видалити нотатку» — пункт меню «⋯» заметки рядом с «Закріпити»; подтверждение — на месте.
//
// Длинная заметка (тикет crm-deals/24) приходит началом: «Показати повністю» и «Змінити» читают её
// целиком одним запросом (NoteText, NoteEditForm).

/** Корень ключей кэша ленты записи: экран сбрасывает его после своих изменений записи. */
export function timelineQueryKey(projectId: string, entity: TimelineEntity, id: string): QueryKey {
  return projectQueryKey(projectId, 'timeline', entity, id)
}

/** Запись ленты: клиент, проект, вид и id — всё, что нужно запросам её заметок. */
export type TimelineRecord = Pick<TimelineProps, 'api' | 'projectId' | 'entity' | 'id'>

type TimelineRights = Pick<TimelineProps, 'canWrite' | 'canDeleteOthers'>

/**
 * Права на запись для блока из пропа `focus` («Фокус», focus.tsx): экраны считают их для ленты,
 * «Фокус» читает их отсюда — один расчёт на экран. Вне ленты прав нет.
 */
const RightsContext = createContext<TimelineRights>({ canWrite: false, canDeleteOthers: false })

export function useTimelineRights(): TimelineRights {
  return useContext(RightsContext)
}

/** Любую заметку меняет и удаляет право «удалять», свою — и право менять запись. */
export const canChange = (own: boolean, { canWrite, canDeleteOthers }: TimelineRights): boolean =>
  canDeleteOthers || (own && canWrite)

/** Закреплённые заметки записи: один запрос на «Фокус», булавки «Історії» и счётчик. */
export function usePinnedNotes({ api, projectId, entity, id }: TimelineRecord) {
  return useQuery({
    queryKey: [...timelineQueryKey(projectId, entity, id), 'pinned'],
    queryFn: () => api.pinnedNotes(projectId, entity, id),
  })
}

/**
 * Закрепить (`true`) или открепить (`false`) заметку. После ответа — и после 404 (заметку уже
 * убрали) — лента записи перечитывается вся: «Фокус», булавки, счётчик и «Історія».
 */
export function usePinNote({ api, projectId, entity, id }: TimelineRecord, noteId: string) {
  const queryClient = useQueryClient()
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: timelineQueryKey(projectId, entity, id) })
  return useMutation({
    mutationFn: (pinned: boolean) => api.pinNote(projectId, entity, id, noteId, pinned),
    onSuccess: refresh,
    onError: (error) => {
      if (error instanceof TimelineApiError && error.status === 404) refresh()
    },
  })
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
  /** Имя вошедшего: владелец в истории, когда список участников закрыт (OwnerName). */
  currentUserName?: string
  /** Права роли: от них зависит источник имён владельцев в истории (project-members.ts). */
  permissions?: RolePermissions
  /** Можно менять запись: добавлять заметки и файлы, менять и удалять свои. */
  canWrite: boolean
  /** Право «удалять» эту часть системы: менять и удалять чужие заметки, удалять чужие файлы. */
  canDeleteOthers: boolean
  /**
   * Текст изменения поля записи; без него или если он вернул null — «поле: было → стало»
   * подписями ленты (RawChange), незнакомое поле — как есть. `items` — загруженные записи ленты,
   * новые сверху: все записи новее `item` в них есть.
   */
  describeChange?: (
    change: NonNullable<TimelineItem['change']>,
    item: TimelineItem,
    items: readonly TimelineItem[],
  ) => ReactNode
  /** Блок между панелью ввода и историей («Фокус» карточки). */
  focus?: ReactNode
}

export function Timeline(props: TimelineProps) {
  const { t } = useTranslation('timeline')
  const [filter, setFilter] = useState<Filter>('all')
  const queryClient = useQueryClient()
  const root = timelineQueryKey(props.projectId, props.entity, props.id)
  const { canWrite, canDeleteOthers } = props
  const rights = useMemo(() => ({ canWrite, canDeleteOthers }), [canWrite, canDeleteOthers])
  const refresh = () => queryClient.invalidateQueries({ queryKey: root })
  const pages = useHistoryPages(props, filter, root)
  // Числа приходят с первой страницей выбранного фильтра; пока грузится страница другого
  // фильтра, чипы держат прошлые числа, а не мигают без них.
  const fresh = pages.data?.pages[0]?.counts
  const [counts, setCounts] = useState<TimelineCounts | undefined>(fresh)
  if (fresh && fresh !== counts) setCounts(fresh)
  const history = <History {...props} filter={filter} pages={pages} onChanged={refresh} />

  return (
    <div className="timeline">
      {props.canWrite && <Composer {...props} onAdded={refresh} />}
      <RightsContext.Provider value={rights}>{props.focus}</RightsContext.Provider>
      <section className="timeline__history" aria-labelledby="timeline-history">
        <h2 id="timeline-history" className="timeline__title">
          {t('history')}
        </h2>
        {/* Чипы-фильтры — те же вкладки, что у панели ввода (тикет crm-pipedrive-look/55): один
            компонент и один стиль; панель выбранной вкладки — список «Історії». */}
        <Tabs
          label={t('filter.label')}
          defaultValue={filter}
          onChange={(value) => setFilter(FILTERS.find((known) => known === value) ?? 'all')}
          tabs={FILTERS.map((value) => ({
            id: value,
            label:
              isCounted(value) && counts
                ? t('filter.counted', { label: t(`filter.${value}`), n: counts[value] })
                : t(`filter.${value}`),
            content: history,
          }))}
        />
      </section>
    </div>
  )
}

/** Картинки заметок записи: загрузка файлом этой записи и содержимое файла CRM для превью. */
function useNoteImages({ api, projectId, entity, id }: TimelineRecord): NoteImages {
  return useMemo(
    () => ({
      upload: (file) => uploadNoteImage(api, projectId, entity, id, file),
      load: (ref) => api.downloadFile(projectId, ref.record, ref.recordId, ref.fileId),
    }),
    [api, projectId, entity, id],
  )
}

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
  const pinned = usePinnedNotes(props)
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
    if (noteFits(text) && !isNoteEmpty(text)) add.mutate(text)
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
        {pinned.data && (
          <span className="timeline__pin-count">
            {t('note.pinnedCount', { n: pinned.data.length, max: MAX_PINNED_NOTES })}
          </span>
        )}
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
  const pinned = usePinnedNotes(props)
  const pinnedIds = new Set(pinned.data?.map((note) => note.id))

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
          <TimelineRow
            key={`${item.kind}-${item.id}`}
            item={item}
            items={items}
            pinned={item.kind === 'note' && pinnedIds.has(item.id)}
            {...props}
          />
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

const ICONS: Record<TimelineKind, string> = {
  note: '✎',
  file: '⎙',
  change: '↻',
  task: '✓',
  webinar_view: '▷',
}

function TimelineRow(
  props: TimelineProps & {
    item: TimelineItem
    items: readonly TimelineItem[]
    pinned: boolean
    onChanged: () => void
  },
) {
  const { t } = useTranslation('timeline')
  const format = useFormat()
  const { item, items, pinned, currentUserId } = props
  const when = format.formatDateTime(item.occurredAt)
  const own = item.actorId !== null && item.actorId === currentUserId
  return (
    <li className={cx('timeline__item', `timeline__item--${item.kind}`)}>
      <span className="timeline__icon" aria-hidden="true">
        {ICONS[item.kind]}
      </span>
      <article className="timeline__card" aria-label={t(`kind.${item.kind}`)}>
        {item.kind === 'note' && item.note && (
          <NoteBody {...props} note={item.note} canChange={canChange(own, props)} />
        )}
        {item.kind === 'file' && item.file && (
          <FileBody
            {...props}
            file={item.file}
            canDelete={own ? props.canWrite : props.canDeleteOthers}
          />
        )}
        {item.kind === 'change' && item.change && (
          // div, а не p: описание изменения может быть списком (товары сделки).
          <div className="timeline__change">
            {props.describeChange?.(item.change, item, items) ?? (
              <RawChange
                change={item.change}
                projectId={props.projectId}
                entity={props.entity}
                permissions={props.permissions}
                currentUser={{ id: currentUserId, name: props.currentUserName }}
              />
            )}
          </div>
        )}
        {item.kind === 'task' && item.task && (
          <TaskBody projectId={props.projectId} task={item.task} />
        )}
        {item.kind === 'webinar_view' && item.webinarView && (
          <WebinarViewBody view={item.webinarView} />
        )}
        {item.kind === 'change' && item.change?.operation?.kind === 'undo' && (
          <UndoMark operation={item.change.operation} />
        )}
        <p className="timeline__meta">
          {pinned && (
            <span
              className="timeline__pin"
              role="img"
              aria-label={t('note.pinned')}
              title={t('note.pinned')}
            >
              <PinIcon />
            </span>
          )}
          <time dateTime={item.occurredAt}>{when}</time>
          <span>
            {item.actorApiKeyId
              ? t('apiKeyActor', { name: item.actorName ?? '' })
              : (item.actorName ?? t(item.actorId === null ? 'system' : 'outsider'))}
          </span>
          {item.note && <NoteEdited note={item.note} />}
        </p>
      </article>
    </li>
  )
}

/** Выполненная или удалённая задача: что с ней, тема со значком типа, результат. */
function TaskBody({
  projectId,
  task,
}: {
  projectId: string
  task: NonNullable<TimelineItem['task']>
}) {
  const { t } = useTranslation('timeline')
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
      {task.result && <TaskResult projectId={projectId} code={task.result} />}
    </>
  )
}

function TaskResult({ projectId, code }: { projectId: string; code: string }) {
  const { t } = useTranslation('timeline')
  const results = useValueList(projectId, 'taskResults')
  return <p className="timeline__task-result">{t('task.result', { result: results.name(code) })}</p>
}

/** Просмотр вебинара: название, когда и сколько смотрел, остальные поля — под «Усі дані». */
function WebinarViewBody({ view }: { view: NonNullable<TimelineItem['webinarView']> }) {
  const { t } = useTranslation('timeline')
  const format = useFormat()
  const facts = [
    view.startedAt && t('webinarView.started', { at: format.formatDateTime(view.startedAt) }),
    view.finishedAt && t('webinarView.finished', { at: format.formatDateTime(view.finishedAt) }),
    view.minutes !== null && t('webinarView.minutes', { n: format.formatNumber(view.minutes) }),
    !view.registered && t('webinarView.noRegistration'),
  ].filter((fact) => typeof fact === 'string')
  const data: [string, string][] = Object.entries(view.extra ?? {}).map(([key, value]) => [
    key,
    valueText(value),
  ])
  const field = (key: string, value: string, label = key) => (
    <div key={key}>
      <dt>{label}:</dt>
      <dd>{value}</dd>
    </div>
  )
  return (
    <>
      <p className="timeline__view">
        {t('kind.webinar_view')}: <b>{view.webinar}</b>
      </p>
      {facts.length > 0 && <p className="timeline__task-result">{facts.join(' · ')}</p>}
      {(data.length > 0 || view.phone || view.email) && (
        <details className="timeline__view-data">
          <summary>{t('webinarView.data')}</summary>
          <dl>
            {view.phone &&
              field(
                'phone',
                [view.dialCode, view.phone].filter(Boolean).join(' '),
                t('webinarView.phone'),
              )}
            {view.email && field('email', view.email, t('webinarView.email'))}
            {data.map(([key, value]) => field(key, value))}
          </dl>
        </details>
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
// (deal-changes.tsx). Поле, которого лента не знает, показывается как есть; что все поля истории из
// API здесь есть, держит timeline.test.tsx.
const KNOWN_FIELDS = [
  'firstName',
  'lastName',
  'language',
  'jobTitle',
  'birthday',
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
  'ownerId',
] as const
type KnownField = (typeof KNOWN_FIELDS)[number]

const isKnown = (field: string): field is KnownField =>
  KNOWN_FIELDS.some((known) => known === field)

interface ChangeContext {
  projectId: string
  entity: TimelineEntity
  permissions: RolePermissions | undefined
  currentUser: { id: string; name: string | undefined }
}

function RawChange({
  change: { field, before, after },
  ...context
}: ChangeContext & { change: NonNullable<TimelineItem['change']> }) {
  const { t } = useTranslation('timeline')
  const format = useFormat()
  if (!isKnown(field)) {
    return (
      <>
        {field}: <b>{rawValue(before)}</b> → <b>{rawValue(after)}</b>
      </>
    )
  }
  const shown = (value: unknown): ReactNode => {
    if (value === null || value === undefined || value === '') return '—'
    switch (field) {
      case 'possibleDuplicate':
        return value ? t('values.yes') : t('values.no')
      case 'phones':
        // Как в карточке контакта; не номер — как есть. Номер внутри не переносится.
        if (Array.isArray(value) && value.length === 0) return '—'
        return <PhoneList values={(Array.isArray(value) ? value : [value]).map(rawValue)} />
      case 'emails':
        // Список целиком: rawValue обрезает длинные списки.
        return Array.isArray(value) ? value.map(rawValue).join(', ') || '—' : rawValue(value)
      case 'language':
        return (
          <ValueName projectId={context.projectId} list="contactLanguages" code={rawValue(value)} />
        )
      case 'birthday':
        return format.formatDate(String(value))
      case 'organizationId':
        return t('values.organization')
      case 'ownerId':
        return <OwnerName {...context} id={rawValue(value)} />
      case 'mergedContactId':
      case 'mergedIntoId':
      case 'notDuplicateOf':
        return t('values.contact')
      case 'archivedAt':
      case 'deletedAt':
        return format.formatDateTime(String(value))
      default:
        return rawValue(value)
    }
  }
  return (
    <>
      {t(`fields.${field}`)}: <b>{shown(before)}</b> → <b>{shown(after)}</b>
    </>
  )
}

/**
 * Владелец контакта или организации в истории (тикеты crm-pipedrive-look/70 и 68): имя — оттуда же,
 * откуда у «Власника» в шапке (те же ключи запросов). Сервер имени не отдаёт — «інший менеджер»,
 * своё имя известно и без списка.
 */
function OwnerName({
  projectId,
  entity,
  permissions,
  currentUser,
  id,
}: ChangeContext & { id: string }) {
  const { t } = useTranslation('timeline')
  const api = useCustomFieldsApi()
  const people = useProjectMembers(api, projectId, permissions)
  const listedName = useOwnerName({
    projectId,
    entity,
    ownerId: id,
    userId: currentUser.id,
    known: people,
    // У сделки свой текст смены ответственного (deal-changes.tsx).
    load: async (ownerId) =>
      entity === 'deals'
        ? null
        : api.ownerName(projectId, entity === 'contacts' ? 'contact' : 'organization', ownerId),
  })
  const name = people.members?.find((member) => member.userId === id)?.name
  if (name !== undefined) return name
  if (id === currentUser.id && currentUser.name !== undefined) return currentUser.name
  if (permissions && !people.settled) return '…'
  return listedName ?? t('values.owner')
}

/**
 * Подтверждение удаления на месте: «Так, видалити» и «Скасувати». Фокус встаёт на подтверждение —
 * кнопка или пункт меню, которые его открыли, к этому времени уже скрыты.
 */
function ConfirmDelete({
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

/** Булавка закреплённой заметки: одноцветный inline SVG цвета текста, как значки редактора. */
export function PinIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M5.5 2h5" />
      <path d="M6.5 2v4l-2 3h7l-2-3V2" />
      <path d="M8 9v5" />
    </svg>
  )
}

/** Текст заметки из ленты или списка закреплённых: у длинной — только начало. */
type NoteStart = Pick<Note, 'text' | 'updatedAt' | 'truncated'>

/**
 * Заметка целиком (тикет crm-deals/24): запрос одной заметки, когда он нужен (`wanted`). Ключ — с
 * временем правки: после неё текст читается заново.
 */
function useFullNote(record: TimelineRecord, noteId: string, note: NoteStart, wanted: boolean) {
  const { api, projectId, entity, id } = record
  return useQuery({
    queryKey: [...timelineQueryKey(projectId, entity, id), 'note', noteId, note.updatedAt],
    queryFn: () => api.note(projectId, entity, id, noteId),
    enabled: wanted,
    retry: false,
  })
}

/** Текст заметки: длинная — начало и «Показати повністю», весь текст — по нажатию. */
export function NoteText({
  noteId,
  note,
  ...record
}: TimelineRecord & { noteId: string; note: NoteStart }) {
  const { t } = useTranslation('timeline')
  const images = useNoteImages(record)
  const [wanted, setWanted] = useState(false)
  const full = useFullNote(record, noteId, note, wanted && note.truncated)
  const text = wanted && note.truncated ? full.data?.text : undefined
  const shown = text !== undefined
  return (
    <>
      <NoteHtml className="timeline__note" html={text ?? note.text} images={images} />
      {note.truncated && (
        <div className="timeline__actions">
          <Button
            size="sm"
            variant="quiet"
            aria-expanded={shown}
            busy={wanted && full.isFetching && !shown}
            onClick={() => {
              if (wanted && full.isError) void full.refetch()
              else setWanted(!shown)
            }}
          >
            {shown ? t('note.showLess') : t('note.showFull')}
          </Button>
        </div>
      )}
      {wanted && full.isError && !shown && (
        <p className="ui-notice" role="alert">
          {t('note.loadFailed')}
        </p>
      )}
    </>
  )
}

type NoteEditMark = Pick<Note, 'editedAt' | 'editedByName'>

/**
 * Кто и когда последним изменил текст: рядом с автором; не меняли — ничего. Изменивший есть всегда, без
 * имени — он из другого проекта, откуда приехала сделка (тикет crm-pipedrive-sync/41).
 */
export function NoteEdited({ note }: { note: NoteEditMark }) {
  const { t } = useTranslation('timeline')
  const format = useFormat()
  if (!note.editedAt) return null
  const at = format.formatDateTime(note.editedAt)
  return (
    <span>
      {note.editedByName
        ? t('note.editedBy', { name: note.editedByName, at })
        : t('note.editedByOutsider', { at })}
    </span>
  )
}

/** «Попередні версії» изменённой заметки: прежние тексты по запросу, новые правки сверху. */
export function NoteVersions({
  noteId,
  note,
  ...record
}: TimelineRecord & { noteId: string; note: NoteEditMark }) {
  const { t } = useTranslation('timeline')
  const [open, setOpen] = useState(false)
  if (!note.editedAt) return null
  return (
    <>
      <div className="timeline__actions">
        <Button size="sm" variant="quiet" aria-expanded={open} onClick={() => setOpen(!open)}>
          {t('note.versions')}
        </Button>
      </div>
      {open && <NoteVersionList {...record} noteId={noteId} editedAt={note.editedAt} />}
    </>
  )
}

function NoteVersionList({
  noteId,
  editedAt,
  ...record
}: TimelineRecord & { noteId: string; editedAt: string }) {
  const { api, projectId, entity, id } = record
  const { t } = useTranslation('timeline')
  const format = useFormat()
  const images = useNoteImages(record)
  // Ключ — с временем правки: после новой правки список читается заново.
  const pages = useInfiniteQuery({
    queryKey: [...timelineQueryKey(projectId, entity, id), 'versions', noteId, editedAt],
    queryFn: ({ pageParam }) => api.noteVersions(projectId, entity, id, noteId, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    retry: false,
  })
  if (pages.isPending) return <Progress label={t('note.versionsLoading')} />
  if (pages.isError) {
    return (
      <p className="ui-notice" role="alert">
        {t('note.versionsFailed')}
      </p>
    )
  }
  return (
    <>
      <ol className="timeline__versions" aria-label={t('note.versions')}>
        {pages.data.pages
          .flatMap((page) => page.items)
          .map((version) => (
            <li key={version.id}>
              <p className="timeline__meta">
                {t('note.replacedBy', {
                  name: version.changedByName ?? t('system'),
                  at: format.formatDateTime(version.changedAt),
                })}
              </p>
              <NoteHtml className="timeline__note" html={version.text} images={images} />
            </li>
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

interface NoteEditProps extends TimelineRecord {
  noteId: string
  note: NoteStart
  onSaved: () => void
  onCancel: () => void
}

/**
 * «Змінити» заметки. Редактор открывается только со свежим ответом сервера, и у короткой: в ленте
 * у длинной только начало, а перенос картинок Pipedrive меняет текст без времени правки
 * (convertNote, pipedrive-sync/notes.ts) — сохранение прежнего текста стёрло бы конец или картинки.
 */
export function NoteEditForm(props: NoteEditProps) {
  const { t } = useTranslation('timeline')
  const { data, isError, isSuccess, isFetchedAfterMount } = useFullNote(
    props,
    props.noteId,
    props.note,
    true,
  )
  const text = isSuccess && isFetchedAfterMount ? data.text : undefined
  // Текст, с которым открыт редактор, держится до конца правки: лента перечиталась с новым
  // временем заметки — набранное не пропадает.
  const [opened, setOpened] = useState<string>()
  if (opened === undefined && text !== undefined) setOpened(text)
  if (opened !== undefined) return <NoteEditFields {...props} html={opened} />
  return (
    <>
      {isError ? (
        <p className="ui-notice" role="alert">
          {t('note.loadFailed')}
        </p>
      ) : (
        <Progress label={t('note.loading')} />
      )}
      <div className="timeline__actions">
        <Button size="sm" variant="quiet" onClick={props.onCancel}>
          {t('cancel')}
        </Button>
      </div>
    </>
  )
}

/** Редактор с HTML заметки; «Зберегти нотатку» отправляет новый текст. */
function NoteEditFields(props: NoteEditProps & { html: string }) {
  const { api, projectId, entity, id, noteId, html, onSaved, onCancel } = props
  const { t } = useTranslation('timeline')
  const errorText = useErrorText()
  const images = useNoteImages(props)
  const [draft, setDraft] = useState(html)
  const save = useMutation({
    mutationFn: (text: string) => api.updateNote(projectId, entity, id, noteId, text),
    onSuccess: onSaved,
  })
  const submit = () => {
    if (noteFits(draft) && !isNoteEmpty(draft)) save.mutate(draft)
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
        initialHtml={html}
        images={images}
        onChange={setDraft}
        onSubmit={submit}
        {...(save.isError ? { error: errorText(save.error) } : {})}
      />
      <div className="timeline__actions">
        <Button type="submit" size="sm" variant="primary" busy={save.isPending}>
          {t('note.save')}
        </Button>
        <Button size="sm" variant="quiet" onClick={onCancel}>
          {t('cancel')}
        </Button>
      </div>
    </form>
  )
}

function NoteBody(
  props: TimelineProps & {
    item: TimelineItem
    note: NonNullable<TimelineItem['note']>
    pinned: boolean
    /** Менять и удалять эту заметку (canChange). */
    canChange: boolean
    onChanged: () => void
  },
) {
  const { api, projectId, entity, id, item, note, pinned, canWrite, canChange } = props
  const { onChanged } = props
  const { t } = useTranslation('timeline')
  const errorText = useErrorText()
  const [editing, setEditing] = useState(false)
  // «Видалити нотатку» выбрана в меню — ждём подтверждения на месте.
  const [asking, setAsking] = useState(false)
  const remove = useMutation({
    mutationFn: () => api.deleteNote(projectId, entity, id, item.id),
    onSuccess: onChanged,
  })
  // Закрепить можно любую заметку записи: нужно право менять запись, авторство не важно.
  const pin = usePinNote(props, item.id)
  const error = remove.error ?? pin.error
  // Меню «⋯» заметки (тикет crm-pipedrive-look/55, как «…» заметки Pipedrive): «Закріпити» /
  // «Відкріпити» по праву менять запись, «Видалити нотатку» по праву удалить эту заметку.
  const menu: MenuItem[] = [
    ...(canWrite
      ? [
          {
            id: 'pin',
            label: pinned ? t('note.unpin') : t('note.pin'),
            disabled: pin.isPending,
            onSelect: () => pin.mutate(!pinned),
          },
        ]
      : []),
    ...(canChange
      ? [
          {
            id: 'delete',
            label: t('note.delete'),
            danger: true,
            disabled: remove.isPending,
            onSelect: () => setAsking(true),
          },
        ]
      : []),
  ]

  if (editing) {
    return (
      <NoteEditForm
        api={api}
        projectId={projectId}
        entity={entity}
        id={id}
        noteId={item.id}
        note={note}
        onSaved={() => {
          setEditing(false)
          onChanged()
        }}
        onCancel={() => setEditing(false)}
      />
    )
  }
  return (
    <>
      <NoteText
        api={api}
        projectId={projectId}
        entity={entity}
        id={id}
        noteId={item.id}
        note={note}
      />
      <NoteVersions
        api={api}
        projectId={projectId}
        entity={entity}
        id={id}
        noteId={item.id}
        note={note}
      />
      {(canChange || menu.length > 0) && (
        <div className="timeline__actions">
          {canChange && (
            <Button size="sm" variant="quiet" onClick={() => setEditing(true)}>
              {t('note.edit')}
            </Button>
          )}
          {menu.length > 0 && (
            <Menu label={t('note.actions')} icon="⋯" variant="quiet" size="sm" items={menu} />
          )}
          {asking && (
            <ConfirmDelete
              busy={remove.isPending}
              onConfirm={() => remove.mutate()}
              onCancel={() => setAsking(false)}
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
