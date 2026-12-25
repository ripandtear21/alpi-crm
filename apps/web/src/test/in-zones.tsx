import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { FormatProvider } from '../format/format-provider.tsx'
import { rememberZone } from '../format/remembered-zone.ts'
import { createI18n, type Language } from '../i18n/index.ts'

// Экран глазами человека с личным поясом (тикет crm-build/35): проект — в Киеве, `personal` — личный
// пояс, null — не выбран. Пояс — запомненный в браузере: без запроса настроек, сразу при отрисовке.

const PERSON = 'person-1'

export function InZones({
  personal,
  language = 'uk',
  children,
}: {
  personal: string | null
  language?: Language
  children: ReactNode
}) {
  rememberZone(PERSON, personal)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return (
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={client}>
        <FormatProvider
          api={undefined}
          userId={PERSON}
          projectId="project-1"
          timeZone="Europe/Kyiv"
        >
          {children}
        </FormatProvider>
      </QueryClientProvider>
    </I18nextProvider>
  )
}
