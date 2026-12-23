import { notifyManager, type QueryKey, useQueryClient } from '@tanstack/react-query'
import { useCallback, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { notRefreshed } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'

/**
 * «Дані не оновлено»: перечитывание оборвалось, на экране прежние данные (тикет
 * crm-pipedrive-look/83). Одно сообщение на все запросы экрана, чьи ключи начинаются с `queryKey`;
 * уходит само, когда они прочитаны.
 */
export function StaleNotice({ queryKey }: { queryKey: QueryKey }) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const cache = queryClient.getQueryCache()
  const stale = () =>
    cache.findAll({ queryKey, type: 'active', predicate: (query) => notRefreshed(query) })
  const state = useSyncExternalStore(
    useCallback((onChange) => cache.subscribe(notifyManager.batchCalls(onChange)), [cache]),
    () => {
      const queries = stale()
      if (queries.length === 0) return 'fresh'
      // Чтение уже идёт или ждёт сеть и продолжится само: повторять нечего.
      return queries.some((query) => query.state.fetchStatus === 'idle') ? 'stale' : 'reading'
    },
  )
  if (state === 'fresh') return null
  return (
    <div className="ui-notice" role="alert">
      <span>{t('stale.text')}</span>
      <Button
        size="sm"
        busy={state === 'reading'}
        onClick={() => {
          for (const query of stale()) void queryClient.refetchQueries({ queryKey: query.queryKey })
        }}
      >
        {t('stale.retry')}
      </Button>
    </div>
  )
}
