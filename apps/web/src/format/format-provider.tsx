import {
  DEFAULT_DATE_FORMAT,
  DEFAULT_TIME_FORMAT,
  type UserPreferences,
  type UserPreferencesUpdate,
} from '@alpi/shared'
import { keepPreviousData, skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from 'react'
import { useTranslation } from 'react-i18next'
import { applyServerLanguage, DEFAULT_LANGUAGE, isLanguage } from '../i18n/index.ts'
import { createFormat, type Format } from './format.ts'
import type { PreferencesApi } from './preferences-api.ts'

// Поставщик личных настроек в каркасе (тикет crm-pipedrive-look/04): `GET /api/me/preferences`
// при входе в каркас (AppShell в router.tsx), формат дат и денег — хук `useFormat()`, язык
// интерфейса — из ответа сервера. Пока настройки грузятся — формат по умолчанию (dmy, 24h) и язык,
// сохранённый в браузере: экран рисуется сразу, без ожидания и без мигания; ответ меняет формат
// и язык на месте, без перезагрузки.

interface PreferencesContextValue {
  /** Настройки с сервера; до ответа — `undefined`. */
  preferences: UserPreferences | undefined
  save(change: UserPreferencesUpdate): void
}

const PreferencesContext = createContext<PreferencesContextValue | null>(null)

export interface FormatProviderProps {
  /** Клиент настроек; нет — формат по умолчанию и язык браузера (тесты экранов). */
  api: PreferencesApi | undefined
  /** В ключе кэша: после выхода и входа другим пользователем чужие настройки не покажутся. */
  userId: string
  /** Текущий проект: его язык — язык того, кто свой не выбирал. */
  projectId: string | undefined
  children: ReactNode
}

export function FormatProvider({ api, userId, projectId, children }: FormatProviderProps) {
  const { i18n } = useTranslation()
  const queryClient = useQueryClient()
  const queryKey = useMemo(() => ['preferences', userId, projectId ?? null], [userId, projectId])
  const { data } = useQuery({
    queryKey,
    queryFn: api ? () => api.get(projectId) : skipToken,
    // Смена проекта не сбрасывает формат на значения по умолчанию, пока идёт новый запрос.
    placeholderData: keepPreviousData,
    // Настройки меняет только этот клиент (save), повторно спрашивать сервер незачем.
    staleTime: Number.POSITIVE_INFINITY,
  })

  // Язык сервера главнее сохранённого в браузере. Только когда сервер ответил другим языком, чем
  // в прошлый раз: выбор в переключателе до ответа на PUT не откатывается к прежнему языку
  // сервера (эффект перезапускается и после смены языка — сравниваем с прошлым ответом).
  const serverLanguage = data?.language
  const appliedLanguage = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!serverLanguage || appliedLanguage.current === serverLanguage) return
    appliedLanguage.current = serverLanguage
    applyServerLanguage(i18n, serverLanguage)
  }, [i18n, serverLanguage])

  const save = useCallback(
    (change: UserPreferencesUpdate) => {
      if (!api) return
      // Ответ GET, который ещё в пути, не вернёт прежний язык поверх выбора: его отменяем,
      // настройки придут ответом на PUT.
      void queryClient.cancelQueries({ queryKey })
      api.update(change, projectId).then(
        (saved) => queryClient.setQueryData(queryKey, saved),
        // shortcut: отказ PUT не показывается — выбор действует до перезагрузки, потом снова
        // настройки сервера; показать ошибку, когда настройки переедут в профиль (тикет 06).
        () => undefined,
      )
    },
    [api, projectId, queryClient, queryKey],
  )

  const value = useMemo(() => ({ preferences: data, save }), [data, save])
  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>
}

/**
 * Формат дат, времени, чисел и денег по личным настройкам и языку интерфейса. Вне FormatProvider
 * и до ответа сервера — dmy и 24h.
 */
export function useFormat(): Format {
  const { i18n } = useTranslation()
  const preferences = useContext(PreferencesContext)?.preferences
  const language = isLanguage(i18n.language) ? i18n.language : DEFAULT_LANGUAGE
  const dateFormat = preferences?.dateFormat ?? DEFAULT_DATE_FORMAT
  const timeFormat = preferences?.timeFormat ?? DEFAULT_TIME_FORMAT
  return useMemo(
    () => createFormat({ language, dateFormat, timeFormat }),
    [language, dateFormat, timeFormat],
  )
}

/** Сохранить личные настройки на сервере; вне каркаса (экраны входа) — ничего не делает. */
export function useSavePreferences(): (change: UserPreferencesUpdate) => void {
  return useContext(PreferencesContext)?.save ?? ignore
}

function ignore(): void {}
