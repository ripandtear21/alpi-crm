import {
  DEFAULT_DATE_FORMAT,
  DEFAULT_NEXT_TASK_DAYS,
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
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { applyServerLanguage, DEFAULT_LANGUAGE, isLanguage } from '../i18n/index.ts'
import { createFormat, type Format } from './format.ts'
import type { PreferencesApi } from './preferences-api.ts'
import { type Zones, zonesOf } from './zones.ts'

// Поставщик личных настроек в каркасе (тикет crm-pipedrive-look/04): `GET /api/me/preferences`
// при входе в каркас (AppShell в router.tsx), формат дат и денег — хук `useFormat()`, язык
// интерфейса — из ответа сервера. Пока настройки грузятся — формат по умолчанию (dmy, 24h) и язык,
// сохранённый в браузере: экран рисуется сразу, без ожидания и без мигания; ответ меняет формат
// и язык на месте, без перезагрузки.
//
// Кэш — по ключу ['preferences', id пользователя, id проекта]: язык того, кто свой не выбирал,
// зависит от проекта. Выбор в этом окне (save) главнее любого ответа GET: ответ, который
// разминулся с PUT, и старый ответ другого проекта в кэше не откатывают выбор.
//
// Окно «Запланувати наступну задачу» и срок в нём (тикет crm-tasks/20) — ещё и общие для всех
// устройств: их спрашивают у сервера заново, когда они нужны (latestNextTask), а выбор в этом окне
// главнее ответа, только пока сервер его не сохранил.
//
// Часовые пояса экрана — отсюда же (тикет crm-build/35, хук `useZones()`): пояс проекта и личный. Все
// моменты `useFormat()` — в поясе смотрящего; день проекта (дата продажи, окно отката) —
// `useProjectFormat()`.

const NEXT_TASK_FIELDS = ['nextTaskPrompt', 'nextTaskDays'] as const

export type NextTaskPreferences = Pick<UserPreferences, (typeof NEXT_TASK_FIELDS)[number]>

const NEXT_TASK_DEFAULTS: NextTaskPreferences = {
  nextTaskPrompt: true,
  nextTaskDays: DEFAULT_NEXT_TASK_DAYS,
}

/** Сколько «виконано» ждёт ответа сервера, прежде чем решить по известным значениям. */
const LATEST_TIMEOUT_MS = 3000

/** Только поля окна следующей задачи; нет ни одного — пусто. */
function nextTaskOf(source: Partial<UserPreferences> | undefined): Partial<NextTaskPreferences> {
  return {
    ...(source?.nextTaskPrompt === undefined ? {} : { nextTaskPrompt: source.nextTaskPrompt }),
    ...(source?.nextTaskDays === undefined ? {} : { nextTaskDays: source.nextTaskDays }),
  }
}

/** Настройки пользователя `userId`, прочитанные последними, — в любом его проекте. */
function lastRead(queryClient: QueryClient, userId: string): UserPreferences | undefined {
  const [latest] = queryClient
    .getQueryCache()
    .findAll({ queryKey: ['preferences', userId] })
    .filter((query) => query.state.data !== undefined)
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)
  return latest?.state.data as UserPreferences | undefined
}

/** Ответ `answer`; отказ или молчание дольше `ms` — undefined. */
async function within<T>(answer: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const silence = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms)
  })
  try {
    return await Promise.race([answer.catch(() => undefined), silence])
  } finally {
    clearTimeout(timer)
  }
}

interface PreferencesContextValue {
  /** Настройки с сервера и поверх них выбор в этом окне; до ответа и выбора — пусто. */
  preferences: Partial<UserPreferences>
  /**
   * Выбор действует в окне сразу; `PUT` — в фоне. Обещание: `true` — сохранено или сохранять
   * некуда (нет клиента настроек), `false` — сервер отказал (выбор действует в окне до
   * перезагрузки). Не отклоняется.
   */
  save(change: UserPreferencesUpdate): Promise<boolean>
  /**
   * Окно следующей задачи и его срок с сервера — и то, что изменили на другом устройстве. Сервер
   * отказал или молчит дольше LATEST_TIMEOUT_MS — прочитанные последними в любом проекте этого
   * пользователя. Не отклоняется.
   */
  latestNextTask(): Promise<NextTaskPreferences>
  /** Пояс проекта и пояс смотрящего. */
  zones: Zones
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
  if (change.nextTaskPrompt !== undefined) changed.nextTaskPrompt = saved.nextTaskPrompt
  if (change.nextTaskDays !== undefined) changed.nextTaskDays = saved.nextTaskDays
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

/** Выбор в этом окне и кто его сделал. */
interface Choice {
  userId: string
  chosen: Partial<UserPreferences>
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
   * Часовой пояс текущего проекта (IANA, тикет crm-pipedrive-look/48). Нет (адрес без проекта,
   * тесты экранов) — пояс компьютера.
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
    // Формат и язык меняет этот клиент (save), повторно спрашивать сервер незачем; окно следующей
    // задачи перечитывает latestNextTask.
    staleTime: Number.POSITIVE_INFINITY,
  })

  // Выбор в этом окне — за пользователем: другой пользователь в той же вкладке его не получит.
  const [choice, setChoice] = useState<Choice>({ userId, chosen: {} })
  // Тот же выбор без ожидания отрисовки: его читают ответы сервера (save, latestNextTask).
  const choiceNow = useRef(choice)
  const choose = useCallback((next: Choice) => {
    choiceNow.current = next
    setChoice(next)
  }, [])
  // Номер последнего сохранения каждого поля окна следующей задачи и сколько их уже сохранено.
  const saves = useRef(0)
  const lastSave = useRef(new Map<string, number>())
  const stored = useRef(0)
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
      const previous = choiceNow.current
      choose({
        userId,
        chosen: withChange(previous.userId === userId ? previous.chosen : {}, change),
      })
      const fields = NEXT_TASK_FIELDS.filter((field) => change[field] !== undefined)
      saves.current += 1
      const id = saves.current
      for (const field of fields) lastSave.current.set(field, id)
      // Отказ PUT: выбор действует в этом окне до перезагрузки, потом снова настройки сервера.
      // Показывает его тот, кто сохранял (страница «Особисті налаштування», тикет 06).
      return api.update(change, projectId).then(
        async (answer) => {
          // Окно следующей задачи берём из ответа, только если позже его поля не меняли: ответы
          // двух PUT могут прийти в обратном порядке. Иначе — то, что уже в кэше.
          const cached = queryClient.getQueryData<UserPreferences>(queryKey)
          const own = fields.filter((field) => lastSave.current.get(field) === id)
          const saved: UserPreferences = {
            ...answer,
            ...nextTaskOf(cached),
            ...Object.fromEntries(own.map((field) => [field, answer[field]])),
          }
          if (own.length > 0) stored.current += 1
          await storeSaved(queryClient, userId, queryKey, change, saved)
          // Сохранено — дальше главнее сервер: поле могут изменить на другом устройстве.
          const now = choiceNow.current
          const confirmed = own.filter((field) => lastSave.current.get(field) === id)
          if (confirmed.length > 0 && now.userId === userId) {
            const chosen = { ...now.chosen }
            for (const field of confirmed) delete chosen[field]
            choose({ userId, chosen })
          }
          return true
        },
        () => false,
      )
    },
    [api, userId, projectId, queryClient, queryKey, choose],
  )

  const latestNextTask = useCallback(async (): Promise<NextTaskPreferences> => {
    const before = stored.current
    const answer = api && (await within(api.get(projectId), LATEST_TIMEOUT_MS))
    // Пока ждали, здесь сохранили своё: ответ мог прочитать настройки до записи.
    const fresh = answer && stored.current === before ? nextTaskOf(answer) : undefined
    if (answer && fresh) {
      // Первое чтение этого проекта не удалось — есть это: его и берём, если сервер замолчит.
      queryClient.setQueryData<UserPreferences>(queryKey, (old) => old ?? answer)
      queryClient.setQueriesData<UserPreferences>(
        { queryKey: ['preferences', userId] },
        (old) => old && { ...old, ...fresh },
      )
    }
    const { userId: chooser, chosen } = choiceNow.current
    return {
      ...NEXT_TASK_DEFAULTS,
      ...(fresh ?? nextTaskOf(lastRead(queryClient, userId))),
      ...(chooser === userId ? nextTaskOf(chosen) : {}),
    }
  }, [api, userId, projectId, queryClient, queryKey])

  const personal = preferences.timeZone
  const zones = useMemo(() => zonesOf(timeZone, personal), [timeZone, personal])
  const value = useMemo(
    () => ({ preferences, save, latestNextTask, zones }),
    [preferences, save, latestNextTask, zones],
  )
  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>
}

/**
 * Пояса экрана: проекта и смотрящего. Личный не выбран — это один пояс. Вне FormatProvider (экраны
 * входа, тесты) — пояс компьютера.
 */
export function useZones(): Zones {
  const zones = useContext(PreferencesContext)?.zones
  return useMemo(() => zones ?? zonesOf(undefined, null), [zones])
}

/**
 * Формат дат, времени, чисел и денег по личным настройкам и языку интерфейса. Вне FormatProvider
 * и до ответа сервера — dmy и 24h. Моменты времени — в поясе смотрящего: личном, а без него —
 * проекта (тикеты crm-pipedrive-look/48, crm-build/35).
 */
export function useFormat(): Format {
  return useFormatIn(useZones().viewer)
}

/**
 * Тот же формат в поясе проекта: дата продажи, выигрыша, проигрыша и товара — день проекта для всех,
 * окно отката — тоже (решения 2 и 5 тикета crm-build/34). Рядом — подпись пояса (zone-mark.tsx).
 */
export function useProjectFormat(): Format {
  return useFormatIn(useZones().project)
}

function useFormatIn(timeZone: string): Format {
  const { i18n } = useTranslation()
  const preferences = useContext(PreferencesContext)?.preferences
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

/** Спросить у сервера окно следующей задачи и его срок; вне каркаса — значения по умолчанию. */
export function useLatestNextTask(): PreferencesContextValue['latestNextTask'] {
  return useContext(PreferencesContext)?.latestNextTask ?? defaultNextTask
}

async function defaultNextTask(): Promise<NextTaskPreferences> {
  return NEXT_TASK_DEFAULTS
}

async function ignore(): Promise<boolean> {
  return true
}
