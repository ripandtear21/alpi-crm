import { useRouter } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { Button } from '../ui/button.tsx'
import { EmptyState } from '../ui/feedback.tsx'

/**
 * Экран, который не открылся: данные маршрута не загрузились или отрисовка упала (тикет
 * crm-build/22). «Спробувати ще раз» загружает маршрут заново, без перезагрузки страницы.
 */
export function RouteError() {
  const { t } = useTranslation()
  const router = useRouter()
  return (
    <div role="alert">
      <EmptyState
        title={t('routeError.title')}
        actions={
          <Button variant="primary" onClick={() => void router.invalidate()}>
            {t('routeError.retry')}
          </Button>
        }
      >
        {t('routeError.text')}
      </EmptyState>
    </div>
  )
}
