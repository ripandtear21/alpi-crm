import type { ApiKeySummary, MemberSummary } from '@alpi/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { projectQueryKey } from '../../components/project-switcher/current-project.tsx'
import { StaleNotice } from '../../components/stale-notice/stale-notice.tsx'
import { useFormat } from '../../format/format-provider.tsx'
import { loadFailed } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import type { ApiKeysApi } from './api-keys-api.ts'
import { ConfirmKeyDialog, useApiKeyErrorText } from './api-keys-page.tsx'
import { type Notice, NoticeLine } from './directory-controls.tsx'
import type { SectionRights } from './section-rights.tsx'

// Действующие ключи API, которые создал отключённый сотрудник (тикет crm-build/29). Отключение их
// не останавливает: иначе молча перестали бы приходить заявки. Список — в окне передачи записей
// (transfer-dialog.tsx) и отдельным окном с экрана сотрудников. Секрета и его начала здесь нет.
//
// Список — «інтеграції: дивитися», отзыв — те же права, что на экране ключей. Без права на список
// запроса нет: окно говорит только, что ключи проверяет администратор.

/**
 * Запрос действующих ключей сотрудника; ключ кэша — под общим `api-keys`. Без сети — сразу отказ, а
 * не ожидание: иначе окно после отключения не открылось бы вовсе (тикет crm-build/31).
 */
export const activeKeysQuery = (api: ApiKeysApi, projectId: string, userId: string) => ({
  queryKey: projectQueryKey(projectId, 'api-keys', 'active-of', userId),
  queryFn: () => api.activeOf(projectId, userId),
  networkMode: 'always' as const,
  retry: false,
})

interface MemberKeysProps {
  api: ApiKeysApi
  projectId: string
  userId: string
  rights: SectionRights
  /** Сказать, что ключей нет; иначе без ключей раздела нет. */
  sayNone?: boolean
}

export function MemberKeys(props: MemberKeysProps) {
  const { t } = useTranslation('settings')
  return props.rights.can('integrations', 'view') ? (
    <ActiveKeys {...props} />
  ) : (
    <p className="members__hint">{t('members.keys.adminChecks')}</p>
  )
}

function ActiveKeys({ api, projectId, userId, rights, sayNone = false }: MemberKeysProps) {
  const { t } = useTranslation('settings')
  const format = useFormat()
  const errorText = useApiKeyErrorText()
  const queryClient = useQueryClient()
  const query = activeKeysQuery(api, projectId, userId)
  const keys = useQuery(query)
  const [confirm, setConfirm] = useState<ApiKeySummary | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const mayRevoke = rights.can('integrations', 'delete') && rights.can('users_roles', 'edit')

  const revoke = useMutation({
    mutationFn: (key: ApiKeySummary) => api.revoke(projectId, key.id),
    onSuccess: (_result, key) =>
      setNotice({ kind: 'status', text: t('apiKeys.revoked', { name: key.name }) }),
    onError: (error) => setNotice({ kind: 'alert', text: errorText(error) }),
    // И после отказа: ключ мог отозвать другой администратор.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'api-keys') }),
  })

  if (keys.isPending) return <p className="members__hint">{t('apiKeys.loading')}</p>
  if (loadFailed(keys)) {
    return (
      <div className="ui-notice" role="alert">
        <span>{errorText(keys.error)}</span>
        <Button size="sm" busy={keys.isFetching} onClick={() => void keys.refetch()}>
          {t('members.keys.retry')}
        </Button>
      </div>
    )
  }
  return (
    <>
      <StaleNotice queryKey={query.queryKey} />
      <NoticeLine notice={notice} />
      {keys.data.length === 0 && sayNone && <p>{t('members.keys.none')}</p>}
      {keys.data.length > 0 && (
        <section className="member-keys" aria-label={t('members.keys.list')}>
          <h3>{t('members.keys.list')}</h3>
          <ul>
            {keys.data.map((key) => (
              <li key={key.id}>
                <div>
                  {key.name}
                  <span className="members__hint">
                    {key.lastUsedAt
                      ? t('members.keys.lastUsed', { when: format.formatDateTime(key.lastUsedAt) })
                      : t('members.keys.neverUsed')}
                  </span>
                </div>
                {mayRevoke && (
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={revoke.isPending}
                    aria-label={t('members.keys.revokeOf', { name: key.name })}
                    onClick={() => setConfirm(key)}
                  >
                    {t('apiKeys.revoke')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <p className="members__hint">{t('members.keys.hint')}</p>
        </section>
      )}
      {confirm && (
        <ConfirmKeyDialog
          action="revoke"
          name={confirm.name}
          busy={revoke.isPending}
          onClose={() => setConfirm(null)}
          onConfirm={() => {
            setConfirm(null)
            setNotice(null)
            revoke.mutate(confirm)
          }}
        />
      )}
    </>
  )
}

/** Окно только с ключами: после отключения без записей и по кнопке в списке сотрудников. */
export function MemberKeysDialog({
  member,
  onClose,
  ...keys
}: {
  api: ApiKeysApi
  projectId: string
  member: MemberSummary
  rights: SectionRights
  onClose: () => void
}) {
  const { t } = useTranslation('settings')
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('members.keys.title', { name: member.name || member.email })}
      className="transfer-dialog"
    >
      <MemberKeys {...keys} userId={member.userId} sayNone />
    </Dialog>
  )
}
