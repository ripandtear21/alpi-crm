import {
  DEFAULT_DATE_FORMAT,
  DEFAULT_TIME_FORMAT,
  type UserPreferences,
  type UserPreferencesUpdate,
} from '@alpi/shared'
import {
  keepPreviousData,
  type QueryClient,
  type QueryKey,
  skipToken,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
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
//
// Кэш — по ключу ['preferences', id пользователя, id проекта]: язык того, кто свой не выбирал,
// зависит от проекта. Выбор в этом окне (save) главнее любого ответа GET: ответ, который
// разминулся с PUT, и старый ответ другого проекта в кэше не откатывают выбор.

interface PreferencesContextValue {
  /** Настройки с сервера и поверх них выбор в этом окне; до ответа и выбора — пусто. */
  preferences: Partial<UserPreferences>
  /**
   * Выбор действует в окне сразу; `PUT` — в фоне. Обещание: `true` — сохранено или сохранять
   * некуда (нет клиента настроек), `false` — сервер отказал (выбор действует в окне до
   * перезагрузки). Не отклоняется.
   */
  save(change: UserPreferencesUpdate): Promise<boolean>
  /** Часовой пояс текущего проекта; нет — пояс браузера. */
  timeZone: string | undefined
}

/** Выбор пользователя в этом окне: поля, которые он менял сам. `language: null` — снять выбор. */
function withChange(
  chosen: Partial<UserPreferences>,
  change: UserPreferencesUpdate,
): Partial<UserPreferences> {
  const { language, ...formats } = change
  const next: Partial<UserPreferences> = { ...chosen, ...formats }
  if (language === null) delete next.language
  else if (language !== undefined) next.language = language
  return next
}

/**
 * Ответ PUT — в кэш всех проектов пользователя. Текущему проекту — весь ответ. Другим — только
 * переданные поля: язык по умолчанию у каждого проекта свой. Снятый выбор языка (`null`) —
 * кэш других проектов удаляется: их язык снова спросится у сервера.
 */
async function storeSaved(
  queryClient: QueryClient,
  userId: string,
  current: QueryKey,
  change: UserPreferencesUpdate,
  saved: UserPreferences,
): Promise<void> {
  // GET, который разминулся с PUT (любого проекта), мог прочитать настройки до записи: его ответ
  // отбрасываем. Отменённый запрос без данных сам не повторяется: закрытый проект спросят снова,
  // когда его откроют, а открытый сейчас (переход X→Y, пока шёл PUT, тикет 06) спрашиваем сразу
  // ниже — иначе он показывал бы настройки X до возврата фокуса в окно.
  await queryClient.cancelQueries({ queryKey: ['preferences', userId] })
  queryClient.setQueryData(current, saved)
  const others = (key: QueryKey) => JSON.stringify(key) !== JSON.stringify(current)
  const changed: Partial<UserPreferences> = {}
  if (change.language) changed.language = saved.language
  if (change.dateFormat) changed.dateFormat = saved.dateFormat
  if (change.timeFormat) changed.timeFormat = saved.timeFormat
  queryClient.setQueriesData<UserPreferences>(
    { queryKey: ['preferences', userId], predicate: (query) => others(query.queryKey) },
    (old) => old && { ...old, ...changed },
  )
  if (change.language === null) {
    queryClient.removeQueries({
      queryKey: ['preferences', userId],
      predicate: (query) => others(query.queryKey),
    })
  }
  // Открытый проект, чей GET отменён без данных, — спросить заново: ответ уже после записи.
  void queryClient.refetchQueries({
    queryKey: ['preferences', userId],
    type: 'active',
    predicate: (query) => others(query.queryKey) && query.state.data === undefined,
  })
}

const PreferencesContext = createContext<PreferencesContextValue | null>(null)

export interface FormatProviderProps {
  /** Клиент настроек; нет — формат по умолчанию и язык браузера (тесты экранов). */
  api: PreferencesApi | undefined
  /** В ключе кэша: после выхода и входа другим пользователем чужие настройки не покажутся. */
  userId: string
  /** Текущий проект: его язык — язык того, кто свой не выбирал. */
  projectId: string | undefined
  /**
   * Часовой пояс текущего проекта (IANA, тикет crm-pipedrive-look/48): моменты времени экранов —
   * в нём. Нет (адрес без проекта, тесты экранов) — пояс браузера.
   */
  timeZone?: string | undefined
  children: ReactNode
}

export function FormatProvider({
  api,
  userId,
  projectId,
  timeZone,
  children,
}: FormatProviderProps) {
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

  // Выбор в этом окне — за пользователем: другой пользователь в той же вкладке его не получит.
  const [choice, setChoice] = useState<{ userId: string; chosen: Partial<UserPreferences> }>({
    userId,
    chosen: {},
  })
  const chosen = choice.userId === userId ? choice.chosen : undefined
  const preferences = useMemo(() => ({ ...data, ...chosen }), [data, chosen])

  // Язык сервера главнее сохранённого в браузере; выбор в этом окне главнее ответа сервера.
  const language = preferences.language
  useEffect(() => {
    if (language) applyServerLanguage(i18n, language)
  }, [i18n, language])

  const save = useCallback(
    async (change: UserPreferencesUpdate): Promise<boolean> => {
      if (!api) return true
      setChoice((previous) => ({
        userId,
        chosen: withChange(previous.userId === userId ? previous.chosen : {}, change),
      }))
      // Отказ PUT: выбор действует в этом окне до перезагрузки, потом снова настройки сервера.
      // Показывает его тот, кто сохранял (страница «Особисті налаштування», тикет 06).
      return api.update(change, projectId).then(
        async (saved) => {
          await storeSaved(queryClient, userId, queryKey, change, saved)
          return true
        },
        () => false,
      )
    },
    [api, userId, projectId, queryClient, queryKey],
  )

  const value = useMemo(() => ({ preferences, save, timeZone }), [preferences, save, timeZone])
  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>
}

/**
 * Формат дат, времени, чисел и денег по личным настройкам и языку интерфейса. Вне FormatProvider
 * и до ответа сервера — dmy и 24h. Моменты времени — в часовом поясе проекта (тикет
 * crm-pipedrive-look/48); вне FormatProvider и без проекта — в поясе браузера.
 */
export function useFormat(): Format {
  const { i18n } = useTranslation()
  const context = useContext(PreferencesContext)
  const preferences = context?.preferences
  const timeZone = context?.timeZone
  const language = isLanguage(i18n.language) ? i18n.language : DEFAULT_LANGUAGE
  const dateFormat = preferences?.dateFormat ?? DEFAULT_DATE_FORMAT
  const timeFormat = preferences?.timeFormat ?? DEFAULT_TIME_FORMAT
  return useMemo(
    () => createFormat({ language, dateFormat, timeFormat, timeZone }),
    [language, dateFormat, timeFormat, timeZone],
  )
}

/**
 * Действующие личные настройки: ответ сервера и поверх него выбор в этом окне. Вне
 * FormatProvider и до ответа — пусто: значения по умолчанию подставляет тот, кто показывает.
 */
export function usePreferences(): Partial<UserPreferences> {
  return useContext(PreferencesContext)?.preferences ?? NO_PREFERENCES
}

const NO_PREFERENCES: Partial<UserPreferences> = {}

/** Сохранить личные настройки на сервере; вне каркаса (экраны входа) — ничего не делает. */
export function useSavePreferences(): PreferencesContextValue['save'] {
  return useContext(PreferencesContext)?.save ?? ignore
}

async function ignore(): Promise<boolean> {
  return true
}
