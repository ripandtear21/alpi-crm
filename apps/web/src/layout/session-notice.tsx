import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionCache } from '../session-cache.ts'
import { Button } from '../ui/button.tsx'
import { Notice } from '../ui/feedback.tsx'
import { showInTopLayer } from '../ui/toast.tsx'
import './session-notice.css'

/**
 * Сессию не удалось прочитать (429, сервер недоступен, нет сети): чтение повторяется само
 * (session-cache.ts), а открытый экран с введённым остаётся. Полоса — вне экранов: при первой
 * загрузке их ещё нет. Поверх открытого окна — в верхнем слое браузера, как уведомления (toast.tsx).
 */
export function SessionNotice({ sessionCache }: { sessionCache: SessionCache }) {
  const { t } = useTranslation()
  const trouble = useSyncExternalStore(sessionCache.subscribe, sessionCache.trouble)
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (trouble && box.current) showInTopLayer(box.current)
  }, [trouble])
  if (!trouble) return null
  return (
    <div className="session-notice" popover="manual" ref={box}>
      <Notice kind="status">
        {t(`session.${trouble}`)}
        <Button size="sm" onClick={sessionCache.retry}>
          {t('session.retry')}
        </Button>
      </Notice>
    </div>
  )
}
