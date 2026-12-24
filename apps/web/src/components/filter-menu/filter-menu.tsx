import type { FavoriteTarget, SavedFilterResponse, SavedFilterType } from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button, buttonClass } from '../../ui/button.tsx'
import { cx } from '../../ui/cx.ts'
import { Notice } from '../../ui/feedback.tsx'
import { usePopupInViewport } from '../../ui/menu.tsx'
import { Tabs } from '../../ui/tabs.tsx'
import type { FavoriteRef, FilterMenuApi, OwnerDirectory } from './filter-menu-api.ts'
import { EditIcon, PinIcon, StarIcon, ViewIcon } from './filter-menu-icons.tsx'
import { filterMenuKeys, useSavedFilters } from './filter-menu-queries.ts'
import { useOwnerLabel } from './filter-owners.ts'
import type { FilterSelection } from './selection.ts'
import './filter-menu.css'

// Меню «Фільтр» (тикет crm-filters/07; .scratch/crm-filters/spec.md, «Меню «Фільтр»»): кнопка
// с текущим выбором и всплывающая панель — поиск, вкладки «Обране», «Власники», «Фільтри» и
// «+ Новий фільтр». К экранам меню подключают тикеты 08 (списки), 19 (канбан) и 18 (задачи).
//
// Панель — немодальный диалог: поле поиска, вкладки (шаблон WAI-ARIA «tabs») и список-меню
// (role="menu"). Строка списка — группа: пункт выбора (menuitemradio), звёздочка и булавка
// (menuitemcheckbox), карандаш (menuitem). Клавиатура: стрелка вниз из поиска — в список,
// вверх/вниз — по строкам, влево/вправо — по действиям строки, Home/End — первая и последняя
// строка, Enter — выбрать, Esc — закрыть (фокус возвращается на кнопку).
// Стартовые фильтры проекта — обычные общие фильтры (решение владельца 2026-12-04): ни своего
// значка, ни перевода; менять можно по `canEdit` ответа API, порядок — как отдаёт API.

export interface FilterMenuProps {
  api: FilterMenuApi
  projectId: string
  type: SavedFilterType
  /** Текущий выбор: один пункт меню. */
  selection: FilterSelection
  onSelect: (selection: FilterSelection) => void
  /**
   * Люди и команды вкладки «Власники»; нет — вкладки нет (контакты, организации). Источник —
   * у экрана: у сделок `GET /v1/deals/owners`, у задач — владельцы задач (тикет 18).
   */
  owners?: OwnerDirectory
  /** Id вошедшего пользователя: звёздочка у «Я» — его «Обране» человека, во «Обране» он — «Я». */
  userId: string
  /** «+ Новий фільтр»: экран открывает редактор условий. */
  onCreate: () => void
  /** Карандаш (или просмотр у фильтра, который менять нельзя): экран открывает редактор. */
  onEdit: (filter: SavedFilterResponse) => void
}

type TabId = 'favorites' | 'owners' | 'filters'

/** Строка списка: пункт выбора и действия справа. */
interface Row {
  key: string
  name: string
  selection: FilterSelection
  checked: boolean
  meta?: ReactNode
  actions: ReactNode[]
}

const matches = (name: string, query: string) =>
  name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())

// Люди и команды — по украинскому алфавиту (тикет crm-filters/38): сервер сортирует по кодам
// символов, и «Ірина» оказывалась перед «Адміністратор».
const collator = new Intl.Collator('uk')
const byName = (list: readonly FavoriteTarget[]) =>
  [...list].sort((a, b) => collator.compare(a.name, b.name))

/** Фокус внутри списка: пункты строки, строки списка. */
function menuItems(row: Element): HTMLElement[] {
  return Array.from(row.querySelectorAll<HTMLElement>('[role^="menuitem"]'))
}

export function FilterMenu({
  api,
  projectId,
  type,
  selection,
  onSelect,
  owners,
  userId,
  onCreate,
  onEdit,
}: FilterMenuProps) {
  const { t } = useTranslation('filters')
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<TabId>(() =>
    selection.kind === 'filter' || !owners ? 'filters' : 'owners',
  )
  const [failed, setFailed] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const popupId = useId()

  const filters = useSavedFilters(api, projectId, type)
  const favorites = useQuery({
    queryKey: filterMenuKeys.favorites(projectId, type),
    queryFn: () => api.favorites(projectId, type),
    enabled: open,
  })
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: filterMenuKeys.all(projectId, type) })
  const star = useMutation({
    mutationFn: ({ ref, on }: { ref: FavoriteRef; on: boolean }) =>
      api.setFavorite(projectId, ref, on, type),
    onMutate: () => setFailed(false),
    onError: () => setFailed(true),
    onSettled: refresh,
  })
  const pin = useMutation({
    mutationFn: ({ id, on }: { id: string; on: boolean }) => api.setPinned(projectId, id, on),
    onMutate: () => setFailed(false),
    onError: () => setFailed(true),
    onSettled: refresh,
  })

  useEffect(() => {
    if (open) searchRef.current?.focus()
  }, [open])

  usePopupInViewport(open, popupRef)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  function close() {
    setOpen(false)
    setQuery('')
    buttonRef.current?.focus()
  }

  function choose(next: FilterSelection) {
    onSelect(next)
    close()
  }

  const favoriteUsers = new Set((favorites.data?.users ?? []).map((u) => u.id))
  const favoriteTeams = new Set((favorites.data?.teams ?? []).map((u) => u.id))
  const favoriteAll = favorites.data?.all === true
  const filterList = filters.data ?? []
  const people = byName(owners?.users ?? [])
  const teams = byName(owners?.teams ?? [])
  const ownerLabel = useOwnerLabel()

  function ownerName(id: string): string {
    const owner = owners?.users.find((user) => user.id === id)
    return owner ? ownerLabel(owner) : t('menu.label')
  }

  function selectionName(): string {
    switch (selection.kind) {
      case 'all':
        return t(`menu.all.${type}`)
      case 'filter':
        return filterList.find((f) => f.id === selection.id)?.name ?? t('menu.label')
      case 'owner':
        return selection.userId === 'me' ? t('menu.me') : ownerName(selection.userId)
      case 'team':
        return owners?.teams.find((team) => team.id === selection.teamId)?.name ?? t('menu.label')
    }
  }

  const starAction = (ref: FavoriteRef, name: string, on: boolean) => (
    <button
      key="star"
      type="button"
      role="menuitemcheckbox"
      tabIndex={-1}
      aria-checked={on}
      aria-label={t(on ? 'menu.unfavorite' : 'menu.favorite', { name })}
      title={t(on ? 'menu.unfavorite' : 'menu.favorite', { name })}
      className="filter-menu__action"
      onClick={() => star.mutate({ ref, on: !on })}
    >
      <StarIcon on={on} />
    </button>
  )

  function filterRow(filter: SavedFilterResponse): Row {
    const pinned = filter.pinned === true
    const edit = t(filter.canEdit ? 'menu.edit' : 'menu.view', { name: filter.name })
    // Командный фильтр — с названием команды: администратор видит фильтры всех команд
    // (решение владельца 2026-12-05 «в», тикет crm-filters/31).
    const team =
      filter.visibility === 'team'
        ? owners?.teams.find((item) => item.id === filter.teamId)?.name
        : undefined
    return {
      key: `filter:${filter.id}`,
      name: filter.name,
      selection: { kind: 'filter', id: filter.id },
      checked: selection.kind === 'filter' && selection.id === filter.id,
      meta: (
        <>
          {filter.unavailableConditions > 0 && (
            <span className="filter-menu__meta filter-menu__meta--alert">
              {t('menu.unavailable')}
            </span>
          )}
          <span className="filter-menu__meta">{t(`visibility.${filter.visibility}`)}</span>
          {team !== undefined && (
            <span className="filter-menu__meta" title={t('menu.teamName', { name: team })}>
              {team}
            </span>
          )}
        </>
      ),
      actions: [
        starAction({ kind: 'filter', id: filter.id }, filter.name, filter.favorite === true),
        <button
          key="pin"
          type="button"
          role="menuitemcheckbox"
          tabIndex={-1}
          aria-checked={pinned}
          aria-label={t(pinned ? 'menu.unpin' : 'menu.pin', { name: filter.name })}
          title={t(pinned ? 'menu.unpin' : 'menu.pin', { name: filter.name })}
          className="filter-menu__action"
          onClick={() => pin.mutate({ id: filter.id, on: !pinned })}
        >
          <PinIcon on={pinned} />
        </button>,
        <button
          key="edit"
          type="button"
          role="menuitem"
          tabIndex={-1}
          aria-label={edit}
          title={edit}
          className="filter-menu__action"
          onClick={() => {
            close()
            onEdit(filter)
          }}
        >
          {filter.canEdit ? <EditIcon /> : <ViewIcon />}
        </button>,
      ],
    }
  }

  const teamRow = (team: FavoriteTarget): Row => ({
    key: `team:${team.id}`,
    name: team.name,
    selection: { kind: 'team', teamId: team.id },
    checked: selection.kind === 'team' && selection.teamId === team.id,
    actions: [starAction({ kind: 'team', id: team.id }, team.name, favoriteTeams.has(team.id))],
  })

  const userRow = (user: FavoriteTarget): Row => ({
    key: `user:${user.id}`,
    name: ownerLabel(user),
    selection: { kind: 'owner', userId: user.id },
    checked: selection.kind === 'owner' && selection.userId === user.id,
    actions: [starAction({ kind: 'user', id: user.id }, user.name, favoriteUsers.has(user.id))],
  })

  // «Я» — «Обране» человека с id самого пользователя (тикет crm-filters/38); выбор — «Я».
  const meRow: Row = {
    key: 'me',
    name: t('menu.me'),
    selection: { kind: 'owner', userId: 'me' },
    checked: selection.kind === 'owner' && selection.userId === 'me',
    actions: [starAction({ kind: 'user', id: userId }, t('menu.me'), favoriteUsers.has(userId))],
  }

  // «Усі» — своя запись «Обране» без цели (тикет crm-filters/40, «как в Pipedrive»); выбор — «Усі».
  const allRow: Row = {
    key: 'all',
    name: t('menu.allOwners'),
    selection: { kind: 'all' },
    checked: selection.kind === 'all',
    actions: [starAction({ kind: 'all' }, t('menu.allOwners'), favoriteAll)],
  }
  const fixedRows: Row[] = [allRow, meRow]
  // Во «Обране» сам пользователь — строка «Я» первой среди людей, остальные — по алфавиту.
  const favoriteUserRows = [
    ...(favoriteUsers.has(userId) ? [meRow] : []),
    ...byName(favorites.data?.users ?? [])
      .filter((user) => user.id !== userId)
      .map(userRow),
  ]

  const sections: Record<TabId, { title?: string; rows: Row[] }[]> = {
    favorites: [
      {
        rows: [
          ...(favorites.data?.filters ?? []).map(filterRow),
          // «Усі» — строка вкладки «Власники»: в меню без неё (контакты, организации) её нет.
          ...(owners && favoriteAll ? [allRow] : []),
          ...byName(favorites.data?.teams ?? []).map(teamRow),
          ...favoriteUserRows,
        ],
      },
    ],
    owners: owners
      ? [
          { rows: fixedRows },
          { title: t('menu.teams'), rows: teams.map(teamRow) },
          { title: t('menu.people'), rows: people.map(userRow) },
        ]
      : [],
    filters: [{ rows: filterList.map(filterRow) }],
  }

  function searchSections(): { title: string; rows: Row[] }[] {
    const found = (name: string) => matches(name, query)
    return [
      { title: t('menu.filters'), rows: filterList.filter((f) => found(f.name)).map(filterRow) },
      ...(owners
        ? [
            { title: t('menu.owners'), rows: fixedRows.filter((row) => found(row.name)) },
            {
              title: t('menu.teams'),
              rows: teams.filter((team) => found(team.name)).map(teamRow),
            },
            {
              title: t('menu.people'),
              rows: people.filter((user) => found(user.name)).map(userRow),
            },
          ]
        : []),
    ]
  }

  function focusRow(index: number) {
    const rows = Array.from(listRef.current?.querySelectorAll('[data-menu-row]') ?? [])
    if (rows.length === 0) return
    const row = rows[(index + rows.length) % rows.length]
    if (row) menuItems(row)[0]?.focus()
  }

  function onListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const rows = Array.from(listRef.current?.querySelectorAll('[data-menu-row]') ?? [])
    const current = document.activeElement
    const rowIndex = rows.findIndex((row) => row.contains(current))
    const row = rows[rowIndex]
    if (!row) return
    const items = menuItems(row)
    const itemIndex = items.indexOf(current as HTMLElement)
    switch (event.key) {
      case 'ArrowDown':
        focusRow(rowIndex + 1)
        break
      case 'ArrowUp':
        focusRow(rowIndex - 1)
        break
      case 'ArrowRight':
        items[Math.min(itemIndex + 1, items.length - 1)]?.focus()
        break
      case 'ArrowLeft':
        items[Math.max(itemIndex - 1, 0)]?.focus()
        break
      case 'Home':
        focusRow(0)
        break
      case 'End':
        focusRow(rows.length - 1)
        break
      default:
        return
    }
    event.preventDefault()
  }

  function list(label: string, groups: { title?: string; rows: Row[] }[], empty: string) {
    const visible = groups.filter((group) => group.rows.length > 0)
    if (filters.isPending) return <p className="filter-menu__empty">{t('menu.loading')}</p>
    if (filters.isError) return <Notice kind="alert">{t('menu.failed')}</Notice>
    if (visible.length === 0) return <p className="filter-menu__empty">{empty}</p>
    let first = true
    const rowOf = (row: Row) => {
      const tabbable = first
      first = false
      return (
        // biome-ignore lint/a11y/useSemanticElements: группа пунктов меню (WAI-ARIA menu), не группа полей формы
        <div
          key={row.key}
          role="group"
          aria-label={row.name}
          className="filter-menu__row"
          data-menu-row
        >
          <button
            type="button"
            role="menuitemradio"
            aria-checked={row.checked}
            tabIndex={tabbable ? 0 : -1}
            className="ui-popup__item filter-menu__main"
            onClick={() => choose(row.selection)}
          >
            {row.name}
          </button>
          {row.meta}
          {row.actions}
        </div>
      )
    }
    return (
      <div
        ref={listRef}
        role="menu"
        aria-label={label}
        className="filter-menu__list ui-scroll-shadow"
        onKeyDown={onListKeyDown}
      >
        {visible.map((group) =>
          group.title ? (
            // biome-ignore lint/a11y/useSemanticElements: раздел меню (WAI-ARIA menu), не группа полей формы
            <div
              key={group.title}
              role="group"
              aria-label={group.title}
              className="filter-menu__section"
            >
              <span className="filter-menu__section-title" aria-hidden="true">
                {group.title}
              </span>
              {group.rows.map(rowOf)}
            </div>
          ) : (
            group.rows.map(rowOf)
          ),
        )}
      </div>
    )
  }

  const tabLabels: Record<TabId, string> = {
    favorites: t('menu.favorites'),
    owners: t('menu.owners'),
    filters: t('menu.filters'),
  }
  const tabIds: TabId[] = owners ? ['favorites', 'owners', 'filters'] : ['favorites', 'filters']
  const emptyText: Record<TabId, string> = {
    favorites: t('menu.favoritesEmpty'),
    owners: t('menu.empty'),
    filters: t('menu.empty'),
  }
  const name = selectionName()

  return (
    <div className="filter-menu" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className={cx(buttonClass({ variant: 'secondary' }), 'filter-menu__trigger')}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popupId : undefined}
        aria-label={t('menu.button', { name })}
        onClick={() => (open ? close() : setOpen(true))}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' && !open) {
            event.preventDefault()
            setOpen(true)
          }
        }}
      >
        <span className="filter-menu__trigger-label">{name}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div
          ref={popupRef}
          id={popupId}
          role="dialog"
          aria-label={t('menu.label')}
          className="ui-popup filter-menu__popup"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              close()
            }
          }}
        >
          <input
            ref={searchRef}
            type="search"
            className="ui-input ui-input--sm"
            aria-label={t('menu.search')}
            placeholder={t('menu.search')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                focusRow(0)
              }
            }}
          />
          {query.trim() === '' ? (
            <Tabs
              label={t('menu.tabs')}
              defaultValue={tab}
              onChange={(id) => setTab(id as TabId)}
              tabs={tabIds.map((id) => ({
                id,
                label: tabLabels[id],
                content: id === tab ? list(tabLabels[id], sections[id], emptyText[id]) : null,
              }))}
            />
          ) : (
            list(t('menu.search'), searchSections(), t('menu.empty'))
          )}
          {failed && <Notice kind="alert">{t('menu.actionFailed')}</Notice>}
          <Button
            size="sm"
            variant="quiet"
            className="filter-menu__new"
            onClick={() => {
              close()
              onCreate()
            }}
          >
            {t('menu.newFilter')}
          </Button>
        </div>
      )}
    </div>
  )
}
