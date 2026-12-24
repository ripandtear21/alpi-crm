import {
  fieldName,
  type ListValue,
  type ProjectAccess,
  VALUE_LIST_KEYS,
  type ValueListKey,
} from '@alpi/shared'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useFieldLocale } from '../../components/custom-fields/field-editor.tsx'
import { useCurrentProject } from '../../components/project-switcher/current-project.tsx'
import { StaleNotice } from '../../components/stale-notice/stale-notice.tsx'
import {
  type ListValueChange,
  useValueListQuery,
  useValueListsApi,
  ValueListsApiError,
  valueListQueryKey,
} from '../../components/value-lists/value-lists-api.tsx'
import { NoAccess } from '../../layout/no-access.tsx'
import { loadFailed, useOfflineText } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { Skeleton } from '../../ui/feedback.tsx'
import {
  AddForm,
  ArchiveButton,
  moved,
  type Notice,
  NoticeLine,
  OrderButtons,
  RenameForm,
} from './directory-controls.tsx'
import { RightsFailed, type SectionRights, useSectionRights } from './section-rights.tsx'

// Налаштування → Списки значень (тикет crm-tasks/19): результаты задач и языки контакта. Добавить,
// переименовать, переставить, убрать в архив и вернуть; удалить — только значение, которое ни разу не
// использовали. Видит список тот, кто видит записи с этими значениями (задачи, контакты), меняет —
// право «доступ до налаштувань проєкту». Каждый запрос проверяет и сервер.
//
// Начальные значения названы на двух языках. Переименование даёт одно название на оба языка: иначе
// на втором осталось бы прежнее.

const RESOURCE = { taskResults: 'tasks', contactLanguages: 'contacts' } as const

/** Справочники, которые показывает экран: по праву видеть их записи. */
export const visibleValueLists = (rights: SectionRights): ValueListKey[] =>
  VALUE_LIST_KEYS.filter((list) => rights.can(RESOURCE[list], 'view'))

const ERROR_CODES = [
  'PERMISSION_DENIED',
  'INVALID_INPUT',
  'INVALID_ORDER',
  'NOT_FOUND',
  'VALUE_IN_USE',
] as const

type Access = (projectId: string) => Promise<ProjectAccess>

export function ValueListsPage({ access }: { access: Access }) {
  const { t } = useTranslation('settings')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('valueLists.title')}</h1>
        <p>{t('valueLists.noProject')}</p>
      </section>
    )
  }
  return <ValueListsScreen key={current.id} access={access} projectId={current.id} />
}

function ValueListsScreen({ access, projectId }: { access: Access; projectId: string }) {
  const { t } = useTranslation('settings')
  const rights = useSectionRights(projectId, access)
  const lists = visibleValueLists(rights)
  if (rights.pending) return <Skeleton />
  if (rights.permissions && lists.length === 0) return <NoAccess />
  return (
    <section className="directory">
      <h1>{t('valueLists.title')}</h1>
      <p className="directory__hint">{t('valueLists.hint')}</p>
      <RightsFailed rights={rights} />
      {lists.map((list) => (
        <ValueListCard
          key={list}
          list={list}
          projectId={projectId}
          editable={rights.has('project_settings')}
        />
      ))}
    </section>
  )
}

function ValueListCard({
  list,
  projectId,
  editable,
}: {
  list: ValueListKey
  projectId: string
  editable: boolean
}) {
  const { t } = useTranslation('settings')
  const api = useValueListsApi()
  const queryClient = useQueryClient()
  const offlineText = useOfflineText()
  const locale = useFieldLocale()
  const titleId = useId()
  const queryKey = valueListQueryKey(projectId, list)
  const values = useValueListQuery(projectId, list)
  const [notice, setNotice] = useState<Notice>(null)
  const errorText = (error: unknown) => {
    const code =
      error instanceof ValueListsApiError
        ? ERROR_CODES.find((known) => known === error.code)
        : undefined
    return code
      ? t(`valueLists.errors.${code}`)
      : (offlineText(error) ?? t('valueLists.errors.unknown'))
  }
  const change = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onSuccess: () => setNotice({ kind: 'status', text: t('directory.saved') }),
    onError: (error) => setNotice({ kind: 'alert', text: errorText(error) }),
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  })
  /** Выполняет изменение; true — API принял его. */
  const run = (action: () => Promise<unknown>): Promise<boolean> => {
    setNotice(null)
    return change.mutateAsync(action).then(
      () => true,
      // Отказ уже показан сообщением (onError).
      () => false,
    )
  }

  const failed = loadFailed(values)
  const rows = failed ? undefined : values.data
  const ids = rows?.map((value) => value.id) ?? []
  return (
    <section className="directory__card" aria-labelledby={titleId}>
      <h2 id={titleId}>{t(`valueLists.lists.${list}`)}</h2>
      <NoticeLine notice={notice} />
      <StaleNotice queryKey={queryKey} />
      {values.isPending && <Skeleton />}
      {failed && (
        <p className="ui-notice" role="alert">
          {t('valueLists.failed')}
        </p>
      )}
      {rows?.length === 0 && <p>{t('valueLists.empty')}</p>}
      {rows && rows.length > 0 && (
        <ol className="directory__list" aria-labelledby={titleId}>
          {rows.map((value, index) => (
            <ValueRow
              key={`${value.id}|${value.nameUk}|${value.nameRu}`}
              value={value}
              name={fieldName(value, locale)}
              index={index}
              count={rows.length}
              editable={editable}
              pending={change.isPending}
              onChange={(next) => run(() => api.update(projectId, list, value.id, next))}
              onMove={(delta) => run(() => api.reorder(projectId, list, moved(ids, index, delta)))}
              onRemove={() => run(() => api.remove(projectId, list, value.id))}
            />
          ))}
        </ol>
      )}
      {editable && rows && (
        <AddForm
          label={t(`valueLists.new.${list}`)}
          pending={change.isPending}
          onAdd={(name) => run(() => api.create(projectId, list, name))}
        />
      )}
    </section>
  )
}

function ValueRow({
  value,
  name,
  index,
  count,
  editable,
  pending,
  onChange,
  onMove,
  onRemove,
}: {
  value: ListValue
  name: string
  index: number
  count: number
  editable: boolean
  pending: boolean
  onChange: (change: ListValueChange) => void
  onMove: (delta: -1 | 1) => void
  onRemove: () => void
}) {
  const { t } = useTranslation('settings')
  const archived = value.archivedAt !== null
  const mark = archived && <span className="directory__mark">{t('directory.archivedMark')}</span>
  if (!editable) {
    return (
      <li className={archived ? 'directory__card--archived' : undefined}>
        <span>{name}</span>
        {mark}
      </li>
    )
  }
  return (
    <li className={archived ? 'directory__card--archived' : undefined}>
      <RenameForm
        label={t('valueLists.nameOf', { name })}
        value={name}
        submitLabel={t('valueLists.rename')}
        pending={pending}
        onSubmit={(nameUk) => onChange({ nameUk, nameRu: null })}
      />
      {mark}
      <OrderButtons name={name} index={index} count={count} pending={pending} onMove={onMove} />
      <ArchiveButton
        archived={archived}
        pending={pending}
        onChange={(next) => onChange({ archived: next })}
      />
      {!value.used && (
        <Button
          size="sm"
          type="button"
          variant="danger"
          aria-label={t('valueLists.deleteOf', { name })}
          disabled={pending}
          onClick={onRemove}
        >
          {t('valueLists.delete')}
        </Button>
      )}
    </li>
  )
}
