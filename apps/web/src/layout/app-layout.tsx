import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { SearchApi } from '../components/search-bar/search-api.ts'
import type { DuplicatesApi } from '../routes/duplicates/duplicates-api.ts'
import { AppHeader } from './app-header.tsx'
import { AppNav } from './app-nav.tsx'
import { MIRROR_API, type MirrorApi, MirrorBanner } from './mirror-banner.tsx'
import { TimeZoneOffer } from './time-zone-offer.tsx'
import { MOBILE_MEDIA_QUERY, useMediaQuery } from './use-media-query.ts'
import { WebhookAlertBanner } from './webhook-alert-banner.tsx'
import type { WebhookAlertsApi } from './webhook-alerts-api.ts'
import './app-layout.css'

// Каркас всех экранов: шапка сверху, левое меню, справа — содержимое раздела.
// На телефоне меню свёрнуто и открывается кнопкой в шапке поверх содержимого. Под шапкой —
// предупреждение об отключённых адресах событий (тикет crm-api/06), если передан его клиент.
// Счётчик дублей в шапке и пункт меню «Дублі» (тикет crm-intake/05) — если передан клиент дублей.
// Над страницей — полоса режима зеркала Pipedrive (тикет crm-pipedrive-sync/04), когда проект в
// зеркале; клиент по умолчанию — настоящий API. Там же — предложение часового пояса компьютера
// (тикет crm-build/35).
export function AppLayout({
  children,
  search,
  webhookAlerts,
  duplicates,
  mirror = MIRROR_API,
}: {
  children: ReactNode
  search: SearchApi
  webhookAlerts?: WebhookAlertsApi | undefined
  duplicates?: DuplicatesApi | undefined
  mirror?: MirrorApi | undefined
}) {
  const { t } = useTranslation('layout')
  const isMobile = useMediaQuery(MOBILE_MEDIA_QUERY)
  const [menuOpen, setMenuOpen] = useState(false)
  // При смене «телефон ↔ широкий экран» меню снова свёрнуто, а не открыто с прошлого раза
  // (сброс состояния во время рендера — приём из документации React вместо useEffect).
  const [prevIsMobile, setPrevIsMobile] = useState(isMobile)
  if (prevIsMobile !== isMobile) {
    setPrevIsMobile(isMobile)
    setMenuOpen(false)
  }

  const navOpen = !isMobile || menuOpen

  return (
    <div className="app-layout" data-mobile={isMobile}>
      <a className="skip" href="#main">
        {t('skip')}
      </a>
      <AppHeader
        search={search}
        duplicates={duplicates}
        menuToggle={
          isMobile ? { open: menuOpen, onToggle: () => setMenuOpen((open) => !open) } : null
        }
      />
      <MirrorBanner api={mirror} />
      <TimeZoneOffer />
      {webhookAlerts && <WebhookAlertBanner api={webhookAlerts} />}
      <div className="app-layout__body">
        <AppNav hidden={!navOpen} onNavigate={() => setMenuOpen(false)} duplicates={duplicates} />
        <main id="main" className="app-layout__main" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  )
}
