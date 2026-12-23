import { can, type RolePermissions } from '@alpi/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useRouteContext } from '@tanstack/react-router'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ContactFormDialog, contactName } from '../components/contact-form/contact-form.tsx'
import { QuickNoteDialog } from '../components/note-form/quick-note-dialog.tsx'
import { useContactsApi } from '../components/organization-form/contacts-api-context.tsx'
import { OrganizationDialog } from '../components/organization-form/organization-dialog.tsx'
import { createButtonClass } from '../components/page-toolbar/page-toolbar.tsx'
import {
  projectQueryKey,
  useCurrentProject,
} from '../components/project-switcher/current-project.tsx'
import type { SearchApi } from '../components/search-bar/search-api.ts'
import { TaskDialog } from '../components/task-form/task-dialog.tsx'
import type { TimelineApi, TimelineEntity } from '../components/timeline/timeline-api.ts'
import { useHeld } from '../held-data.ts'
import type { DealsApi } from '../routes/deals/deals-api.ts'
import { NewDealDialog } from '../routes/deals/new-deal-dialog.tsx'
import { Menu, type MenuItem } from '../ui/menu.tsx'
import { useToast } from '../ui/toast.tsx'
import { ContactsIcon, DealsIcon, OrganizationsIcon, TasksIcon } from './nav-icons.tsx'
import './quick-add.css'

// Быстрое добавление «+» в шапке (тикет crm-pipedrive-look/21; Pipedrive — меню «+»,
// docs/research/pipedrive-screens.md §1.3, без «Лід» и «Товар»): кнопка справа от поиска, меню
// «Угода — D, Задача — A, Контакт — P, Організація — O, Нотатка — N» и сами клавиши на любом
// экране проекта. Окна — те же, что у списков и карточек: «Нова угода» (тикет 22), окно задачи,
// «Новий контакт» и «Нова організація» (тикет 20); «Нова нотатка» — components/note-form.
// Пункт без права не показывается, и его клавиша ничего не делает. Права — запрос `access`
// клиента сделок под своим ключом кэша (quickAddKey); решает всё равно сервер.
// Кнопка «+» — зелёная кнопка создания (createButtonClass тикета 50; решение владельца
// 2026-12-06: кнопки создания зелёные, как в Pipedrive).

/** Пункты меню — в порядке Pipedrive. */
export const QUICK_ADD_KINDS = ['deal', 'task', 'contact', 'organization', 'note'] as const
export type QuickAddKind = (typeof QUICK_ADD_KINDS)[number]

/** Клавиша пункта, как в Pipedrive: подпись справа в меню. */
export const QUICK_ADD_KEYS: Record<QuickAddKind, string> = {
  deal: 'D',
  task: 'A',
  contact: 'P',
  organization: 'O',
  note: 'N',
}

/**
 * Пункт по физической клавише (`KeyboardEvent.code`), а не по букве: в украинской и русской
 * раскладке клавиша D печатает «в», а окно сделки открываться должно так же.
 */
const KIND_OF_CODE: Record<string, QuickAddKind> = {
  KeyD: 'deal',
  KeyA: 'task',
  KeyP: 'contact',
  KeyO: 'organization',
  KeyN: 'note',
}

/** Какие пункты роль видит; без права пункта нет, и его клавиша ничего не делает. */
export type QuickAddRights = Record<QuickAddKind, boolean>

export function quickAddRights(permissions: RolePermissions): QuickAddRights {
  return {
    deal: can(permissions, 'deals', 'create'),
    task: can(permissions, 'tasks', 'create'),
    contact: can(permissions, 'contacts', 'create'),
    organization: can(permissions, 'organizations', 'create'),
    note: noteEntities(permissions).length > 0,
  }
}

const NOTE_ENTITIES = ['deals', 'contacts', 'organizations'] as const

/** Записи, к которым роль может добавить заметку (POST …/notes требует права «изменять»). */
export function noteEntities(permissions: RolePermissions): TimelineEntity[] {
  return NOTE_ENTITIES.filter((entity) => can(permissions, entity, 'edit'))
}

/** Нажатие клавиши, которое смотрит быстрое добавление. */
export type QuickAddKeyEvent = Pick<
  KeyboardEvent,
  'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'target'
>

/**
 * Открытые слои-диалоги: модальные окна (`<dialog open>`, ui/dialog.tsx) и немодальные слои
 * `role="dialog"` — боковая панель сделки (routes/deals/deal-panel.tsx), панель колокольчика,
 * меню «Фільтр». Немодальные слои стоят в разметке только открытыми; закрытый `<dialog>` без
 * `open` в разметке остаётся и не считается.
 */
const OPEN_DIALOG_LAYERS =
  'dialog[open], [role="dialog"]:not(dialog):not([hidden]), [role="alertdialog"]:not(dialog):not([hidden])'

/** Поля ввода, списки выбора и редакторы (в том числе редактор заметки): там буква — текст. */
const TYPING_TARGETS = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest(TYPING_TARGETS)) return true
  return target instanceof HTMLElement && target.isContentEditable
}

/**
 * Что делает нажатие: «+» — открыть меню, D, A, P, O, N — окно пункта, остальное — ничего.
 * Ничего — и с Ctrl, ⌘ или Alt, и когда фокус в поле ввода или редакторе, и когда открыт диалог
 * (в том числе боковая панель сделки): клавиши окна — его собственные.
 */
export function quickAddShortcut(
  event: QuickAddKeyEvent,
  document: Document,
): QuickAddKind | 'menu' | null {
  if (event.ctrlKey || event.metaKey || event.altKey) return null
  if (isTypingTarget(event.target)) return null
  if (document.querySelector(OPEN_DIALOG_LAYERS)) return null
  // «+» на основной клавиатуре — с Shift, на цифровой — без.
  if (event.key === '+') return 'menu'
  if (event.shiftKey) return null
  return KIND_OF_CODE[event.code] ?? null
}

/**
 * Ключи кэша «+» — свои, не ключи экранов (`access`, `pipelines`, `deals/owners`): шапка читает
 * их клиентом сделок, а экран под тем же ключом — своим клиентом. Общий ключ отдаёт экрану
 * ответ чужого клиента, а зависший запрос шапки держит и экран (регрессия CI PR #271).
 */
function quickAddKey(projectId: string, what: 'access' | 'pipelines' | 'owners') {
  return projectQueryKey(projectId, 'quick-add', what)
}

type RouteApis = {
  deals?: DealsApi
  timeline?: TimelineApi
  search?: SearchApi
  session?: { user: { id: string } }
}

/** Кнопка «+» с меню, окна пунктов и клавиши; клиенты API — из контекста маршрута каркаса. */
export function QuickAdd() {
  const { current } = useCurrentProject()
  const { deals, timeline, search, session } = useRouteContext({ strict: false }) as RouteApis
  // Вне проекта создавать негде — нет ни кнопки, ни клавиш.
  if (!current || !deals || !timeline || !search || !session) return null
  return (
    <QuickAddMenu
      key={current.id}
      projectId={current.id}
      userId={session.user.id}
      apis={{ deals, timeline, search }}
    />
  )
}

function QuickAddMenu({
  projectId,
  userId,
  apis,
}: {
  projectId: string
  userId: string
  apis: { deals: DealsApi; timeline: TimelineApi; search: SearchApi }
}) {
  const { t } = useTranslation('layout')
  const access = useQuery({
    queryKey: quickAddKey(projectId, 'access'),
    queryFn: () => apis.deals.access(projectId),
    retry: false,
  })
  const permissions = access.data?.permissions
  const rights = useMemo(() => (permissions ? quickAddRights(permissions) : null), [permissions])
  const [menuOpen, setMenuOpen] = useState(false)
  // Открытое окно и права, какими они были при открытии: отказ в доступе (401, 403) убирает
  // кнопку «+», а окно с введённым остаётся до закрытия (тикет crm-pipedrive-look/83).
  const [dialog, setDialog] = useState<{
    kind: QuickAddKind
    permissions: RolePermissions
  } | null>(null)

  useEffect(() => {
    if (!rights || !permissions) return
    const onKeyDown = (event: KeyboardEvent) => {
      const action = quickAddShortcut(event, document)
      if (action === null) return
      if (action === 'menu') {
        event.preventDefault()
        setMenuOpen(true)
        return
      }
      if (!rights[action]) return
      event.preventDefault()
      setMenuOpen(false)
      setDialog({ kind: action, permissions })
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [rights, permissions])

  const kinds = rights && permissions ? QUICK_ADD_KINDS.filter((kind) => rights[kind]) : []
  if (kinds.length === 0 && !dialog) return null

  const items: MenuItem[] = kinds.map((kind) => ({
    id: kind,
    label: (
      <>
        <KindIcon kind={kind} />
        <span>{t(`quickAdd.items.${kind}`)}</span>
        <span className="quick-add__key" aria-hidden="true">
          {QUICK_ADD_KEYS[kind]}
        </span>
      </>
    ),
    keyshortcuts: QUICK_ADD_KEYS[kind],
    onSelect: () => permissions && setDialog({ kind, permissions }),
  }))

  return (
    <div className="quick-add">
      {items.length > 0 && (
        <Menu
          label={t('quickAdd.label')}
          title={t('quickAdd.hint')}
          keyshortcuts="+"
          icon={<PlusIcon />}
          buttonClassName={createButtonClass('ui-button--icon')}
          items={items}
          open={menuOpen}
          onOpenChange={setMenuOpen}
        />
      )}
      {dialog && (
        <QuickAddDialog
          kind={dialog.kind}
          projectId={projectId}
          userId={userId}
          apis={apis}
          permissions={dialog.permissions}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  )
}

/** Окно пункта; после сохранения — сообщение и свежие списки, лента и канбан. */
function QuickAddDialog({
  kind,
  projectId,
  userId,
  apis,
  permissions,
  onClose,
}: {
  kind: QuickAddKind
  projectId: string
  userId: string
  apis: { deals: DealsApi; timeline: TimelineApi; search: SearchApi }
  /** Права, с которыми окно открыли. */
  permissions: RolePermissions
  onClose: () => void
}) {
  const { t } = useTranslation('layout')
  // Один массив на права: поиск окна заметки не перезапускается от каждого рендера.
  const noteTargets = useMemo(() => noteEntities(permissions), [permissions])
  const toast = useToast()
  const queryClient = useQueryClient()
  const contactsApi = useContactsApi()
  const refresh = (...roots: string[]) => {
    for (const root of roots) {
      void queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, root) })
    }
  }
  const done = (text: string) => {
    onClose()
    toast(text)
  }

  switch (kind) {
    case 'deal':
      return (
        <QuickDealDialog
          deals={apis.deals}
          projectId={projectId}
          userId={userId}
          onClose={onClose}
          onCreated={(deal) => {
            refresh('deals', 'lists')
            done(t('quickAdd.created.deal', { name: deal.title }))
          }}
        />
      )
    case 'task':
      return (
        <TaskDialog
          open
          projectId={projectId}
          currentUserId={userId}
          onClose={onClose}
          // Окно закрывается само (onClose); списки задач оно сбрасывает тоже само.
          onSaved={(task) => toast(t('quickAdd.created.task', { name: task.subject }))}
        />
      )
    case 'contact':
      return (
        <ContactFormDialog
          api={contactsApi}
          projectId={projectId}
          contact={null}
          permissions={permissions}
          canCreateOrganization={can(permissions, 'organizations', 'create')}
          onClose={onClose}
          onSaved={(contact) => {
            refresh('lists', 'contacts')
            done(t('quickAdd.created.contact', { name: contactName(contact) }))
          }}
        />
      )
    case 'organization':
      return (
        <OrganizationDialog
          api={contactsApi}
          projectId={projectId}
          permissions={permissions}
          onClose={onClose}
          onSaved={(organization) => {
            refresh('lists', 'organizations')
            done(t('quickAdd.created.organization', { name: organization.name }))
          }}
        />
      )
    case 'note':
      return (
        <QuickNoteDialog
          projectId={projectId}
          search={apis.search}
          timeline={apis.timeline}
          entities={noteTargets}
          onClose={onClose}
          onSaved={(record) => done(t('quickAdd.created.note', { name: record.name }))}
        />
      )
  }
}

/**
 * «Нова угода» тикета 22: воронки и ответственные — клиентом сделок, под своими ключами кэша.
 * Воронка — первая действующая, этап и воронку можно сменить в окне.
 */
function QuickDealDialog({
  deals,
  projectId,
  userId,
  onClose,
  onCreated,
}: {
  deals: DealsApi
  projectId: string
  userId: string
  onClose: () => void
  onCreated: (deal: { id: string; title: string }) => void
}) {
  const { t } = useTranslation('layout')
  const toast = useToast()
  const pipelines = useQuery({
    queryKey: quickAddKey(projectId, 'pipelines'),
    queryFn: () => deals.pipelines(projectId),
    retry: false,
  })
  const owners = useQuery({
    queryKey: quickAddKey(projectId, 'owners'),
    queryFn: () => deals.owners(projectId),
    retry: false,
  })
  // Окно открыто — воронки и ответственные остаются с ним и после отказа в доступе (held-data.ts).
  const pipelineList = useHeld(pipelines.data)
  const ownersSettled = useHeld(owners.isPending ? undefined : true)
  const active = (pipelineList ?? []).filter((pipeline) => pipeline.archivedAt === null)
  const noPipeline = pipelines.isSuccess && active.length === 0

  useEffect(() => {
    if (!noPipeline) return
    toast(t('quickAdd.noPipelines'), { tone: 'error' })
    onClose()
  }, [noPipeline, toast, t, onClose])

  const first = active[0]
  if (!first || !ownersSettled) return null
  return (
    <NewDealDialog
      api={deals}
      projectId={projectId}
      pipelines={active}
      pipelineId={first.id}
      owners={owners.data}
      userId={userId}
      onClose={onClose}
      onCreated={onCreated}
    />
  )
}

function KindIcon({ kind }: { kind: QuickAddKind }): ReactNode {
  switch (kind) {
    case 'deal':
      return <DealsIcon />
    case 'task':
      return <TasksIcon />
    case 'contact':
      return <ContactsIcon />
    case 'organization':
      return <OrganizationsIcon />
    case 'note':
      return <NoteIcon />
  }
}

/** «Нотатка»: лист с загнутым углом и строками — по сетке иконок левой панели. */
function NoteIcon() {
  return (
    <svg
      className="app-nav__icon"
      width="18"
      height="18"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3.25 2.25h6.5l3 3v8.5h-9.5z" />
      <path d="M9.75 2.25v3h3M5.75 8.25h4.5M5.75 10.75h3" />
    </svg>
  )
}

function PlusIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none">
      <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
    </svg>
  )
}
