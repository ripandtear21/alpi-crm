import {
  DATE_FORMATS,
  DEFAULT_DATE_FORMAT,
  DEFAULT_NEXT_TASK_DAYS,
  DEFAULT_TIME_FORMAT,
  MAX_NEXT_TASK_DAYS,
  TIME_FORMATS,
  type UserPreferencesUpdate,
} from '@alpi/shared'
import { useQueryClient } from '@tanstack/react-query'
import { Link, useRouter } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useCurrentProject } from '../../components/project-switcher/current-project.tsx'
import {
  useFormat,
  useLatestNextTask,
  usePreferences,
  useSavePreferences,
  useZones,
} from '../../format/format-provider.tsx'
import { allZones, computerZone, zoneName, zoneTitle } from '../../format/zones.ts'
import { DEFAULT_LANGUAGE, isLanguage, LANGUAGES } from '../../i18n/index.ts'
import { Button } from '../../ui/button.tsx'
import { Checkbox } from '../../ui/checkbox.tsx'
import { Notice } from '../../ui/feedback.tsx'
import { Field, Select } from '../../ui/field.tsx'
import type { SessionUser } from '../auth/auth-api.ts'
import { MemberProfileDialog } from '../settings/member-account.tsx'
import type { MembersApi } from '../settings/members-api.ts'
import { useApiErrorText } from '../settings/members-page.tsx'
import { RolesApiError } from '../settings/roles-api.ts'
import { useSectionRights } from '../settings/section-rights.tsx'
import { readThemeChoice, storeThemeChoice, THEME_CHOICES } from './theme-choice.ts'
import './profile.css'

// Страница «Особисті налаштування» (тикет crm-pipedrive-look/06; spec.md, «Профиль и личные
// настройки»): имя и email — своё имя меняют администратор проекта и владелец системы (тикет
// crm-build/37), остальное только для чтения, — язык, формат дат и чисел, формат времени, часовой пояс
// (тикет crm-build/35), тема, окно «Запланувати наступну задачу» и срок в нём (тикет crm-tasks/20),
// ссылки на смену пароля и настройку 2FA. Изменение сохраняется сразу (`PUT /api/me/preferences`) и
// применяется без перезагрузки; тема — в этом браузере (layout/theme.ts).

export type ProfileUser = Pick<SessionUser, 'name' | 'email' | 'role'>

/** Пример под форматами — дата, время и сумма из spec.md («Личные настройки: формат…»). */
const EXAMPLE_DATE = '2026-12-04'
const EXAMPLE_TIME = '15:13'
const EXAMPLE_AMOUNT = 1234.56

/** Срок в окне следующей задачи: «Сьогодні» … «Через 30 робочих днів». */
const NEXT_TASK_DAYS = Array.from({ length: MAX_NEXT_TASK_DAYS + 1 }, (_, days) => days)

export function ProfilePage({ user, members }: { user: ProfileUser; members: MembersApi }) {
  const { t, i18n } = useTranslation('profile')
  const format = useFormat()
  const preferences = usePreferences()
  const savePreferences = useSavePreferences()
  // Поля, последнее сохранение которых сервер отклонил: пока такое есть — сообщение об отказе.
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set())
  // Номер последнего сохранения каждого поля: ответ старого PUT, пришедший позже нового, не
  // решает, отклонено ли поле.
  const lastSave = useRef(new Map<string, number>())
  const saves = useRef(0)
  const [theme, setTheme] = useState(readThemeChoice)

  const language = isLanguage(i18n.resolvedLanguage) ? i18n.resolvedLanguage : DEFAULT_LANGUAGE
  const dateFormat = preferences.dateFormat ?? DEFAULT_DATE_FORMAT
  const timeFormat = preferences.timeFormat ?? DEFAULT_TIME_FORMAT
  const nextTaskPrompt = preferences.nextTaskPrompt ?? true
  // Окно следующей задачи могли выключить на другом устройстве: показываем то, что на сервере.
  const latestNextTask = useLatestNextTask()
  useEffect(() => {
    void latestNextTask()
  }, [latestNextTask])

  /** `reduced` — что сохранить, если сервер не принял `change` целиком. */
  async function save(change: UserPreferencesUpdate, reduced?: UserPreferencesUpdate) {
    saves.current += 1
    const id = saves.current
    const fields = Object.keys(change)
    for (const field of fields) lastSave.current.set(field, id)
    const saved =
      (await savePreferences(change)) || (reduced !== undefined && (await savePreferences(reduced)))
    const latest = fields.filter((field) => lastSave.current.get(field) === id)
    if (latest.length === 0) return
    setFailed((previous) => {
      const next = new Set(previous)
      for (const field of latest) {
        if (saved) next.delete(field)
        else next.add(field)
      }
      return next
    })
  }

  return (
    <section className="profile-page">
      <h1>{t('title')}</h1>

      <section className="profile-page__panel" aria-labelledby="profile-account">
        <h2 id="profile-account">{t('account.title')}</h2>
        <dl className="profile-page__account">
          <dt>{t('account.name')}</dt>
          <dd className="profile-page__name">
            {user.name}
            <OwnName user={user} members={members} />
          </dd>
          <dt>{t('account.email')}</dt>
          <dd>{user.email}</dd>
        </dl>
      </section>

      <section className="profile-page__panel" aria-labelledby="profile-preferences">
        <h2 id="profile-preferences">{t('preferences.title')}</h2>
        <p className="profile-page__hint">{t('preferences.hint')}</p>
        <Field label={t('language.label')}>
          <Select
            value={language}
            onChange={(event) => {
              const next = event.target.value
              if (!isLanguage(next)) return
              void i18n.changeLanguage(next)
              void save({ language: next })
            }}
          >
            {LANGUAGES.map((option) => (
              <option key={option} value={option} lang={option}>
                {t(`language.${option}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label={t('dateFormat.label')}
          hint={t('example', {
            value: `${format.formatDate(EXAMPLE_DATE)}, ${format.formatMoney(EXAMPLE_AMOUNT, 'EUR')}`,
          })}
        >
          <Select
            value={dateFormat}
            onChange={(event) => {
              const next = DATE_FORMATS.find((option) => option === event.target.value)
              if (next) void save({ dateFormat: next })
            }}
          >
            {DATE_FORMATS.map((option) => (
              <option key={option} value={option}>
                {t(`dateFormat.${option}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label={t('timeFormat.label')}
          hint={t('example', { value: format.formatTime(EXAMPLE_TIME) })}
        >
          <Select
            value={timeFormat}
            onChange={(event) => {
              const next = TIME_FORMATS.find((option) => option === event.target.value)
              if (next) void save({ timeFormat: next })
            }}
          >
            {TIME_FORMATS.map((option) => (
              <option key={option} value={option}>
                {t(`timeFormat.${option}`)}
              </option>
            ))}
          </Select>
        </Field>
        <TimeZoneField
          failed={failed.has('timeZone')}
          onSave={(timeZone) => {
            const timeZoneOffered = computerZone()
            if (timeZoneOffered === null) return save({ timeZone })
            // Пояс компьютера может быть незнаком серверу: выбранному это не помеха.
            return save({ timeZone, timeZoneOffered }, { timeZone })
          }}
        />
        <Field label={t('theme.label')} hint={t('theme.hint')}>
          <Select
            value={theme}
            onChange={(event) => {
              const next = THEME_CHOICES.find((option) => option === event.target.value)
              if (!next) return
              storeThemeChoice(next)
              setTheme(next)
            }}
          >
            {THEME_CHOICES.map((option) => (
              <option key={option} value={option}>
                {t(`theme.${option}`)}
              </option>
            ))}
          </Select>
        </Field>
        {['language', 'dateFormat', 'timeFormat'].some((field) => failed.has(field)) && (
          <Notice kind="alert">{t('saveFailed')}</Notice>
        )}
      </section>

      <section className="profile-page__panel" aria-labelledby="profile-tasks">
        <h2 id="profile-tasks">{t('nextTask.title')}</h2>
        <p className="profile-page__hint">{t('nextTask.hint')}</p>
        <Checkbox
          label={t('nextTask.show')}
          checked={nextTaskPrompt}
          onChange={(event) => void save({ nextTaskPrompt: event.target.checked })}
        />
        <Field label={t('nextTask.days')} hint={t('nextTask.daysHint')}>
          <Select
            disabled={!nextTaskPrompt}
            value={preferences.nextTaskDays ?? DEFAULT_NEXT_TASK_DAYS}
            onChange={(event) => void save({ nextTaskDays: Number(event.target.value) })}
          >
            {NEXT_TASK_DAYS.map((days) => (
              <option key={days} value={days}>
                {days === 0
                  ? t('nextTask.today')
                  : days === 1
                    ? t('nextTask.nextDay')
                    : t('nextTask.inDays', { count: days })}
              </option>
            ))}
          </Select>
        </Field>
        {['nextTaskPrompt', 'nextTaskDays'].some((field) => failed.has(field)) && (
          <Notice kind="alert">{t('saveFailed')}</Notice>
        )}
      </section>

      <section className="profile-page__panel" aria-labelledby="profile-security">
        <h2 id="profile-security">{t('security.title')}</h2>
        <ul className="profile-page__links">
          <li>
            <Link to="/change-password">{t('security.changePassword')}</Link>
          </li>
          <li>
            <Link to="/two-factor-setup">{t('security.twoFactor')}</Link>
          </li>
        </ul>
      </section>
    </section>
  )
}

/**
 * Кнопка «Змінити» у своего имени; email — это вход, его здесь не меняют. Кому можно, решает сервер:
 * администратору другого проекта этого человека имя не поменять — отказ виден в окне.
 */
function OwnName({ user, members }: { user: ProfileUser; members: MembersApi }) {
  const { t } = useTranslation('profile')
  const projectId = useCurrentProject().current?.id ?? ''
  const rights = useSectionRights(projectId, members.access)
  const errorText = useApiErrorText()
  const queryClient = useQueryClient()
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const systemOwner = (user.role ?? '').split(',').includes('admin')
  if (!rights.isAdmin && !systemOwner) return null
  return (
    <>
      <Button
        size="sm"
        type="button"
        aria-label={t('account.renameLabel')}
        onClick={() => setOpen(true)}
      >
        {t('account.rename')}
      </Button>
      {open && (
        <MemberProfileDialog
          member={user}
          emailEditable={false}
          errorText={(error) => {
            // Общие тексты этих отказов — о чужой учётной записи и о роли администратора.
            const code = error instanceof RolesApiError ? error.code : ''
            if (code === 'MEMBER_IN_OTHER_PROJECTS') return t('account.otherProjects')
            return code === 'ADMIN_ONLY' ? t('account.adminOnly') : errorText(error)
          }}
          onSave={async ({ name = '' }) => {
            await members.renameSelf(projectId, name)
            // Имя — в сессии (меню и эта страница) и в списках сотрудников всех экранов.
            void router.invalidate()
            void queryClient.invalidateQueries()
            setOpen(false)
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

/** Пояса по областям — первой части имени: Europe, America. */
function zonesByArea(zones: readonly string[]): [string, string[]][] {
  const areas = new Map<string, string[]>()
  for (const zone of zones) {
    const area = zone.split('/')[0] ?? zone
    areas.set(area, [...(areas.get(area) ?? []), zone])
  }
  return [...areas]
}

/**
 * Часовой пояс: проекта или свой. Новый действует, когда сервер его сохранил: до ответа выбор виден
 * в списке, а время на экранах — прежнее. Выбрали сами — предложение пояса компьютера не нужно.
 */
function TimeZoneField({
  failed,
  onSave,
}: {
  failed: boolean
  onSave: (timeZone: string | null) => Promise<void>
}) {
  const { t } = useTranslation('profile')
  const { timeZone } = usePreferences()
  const { project, viewer } = useZones()
  const [saving, setSaving] = useState<string | null>(null)
  const [now] = useState(() => new Date())
  const computer = computerZone()
  const zones = useMemo(
    () => allZones(computer ? [computer, viewer] : [viewer]),
    [computer, viewer],
  )
  const chosen = saving ?? timeZone ?? ''
  const option = (zone: string) => (
    <option key={zone} value={zone}>
      {zoneTitle(zone, now)}
    </option>
  )
  const choose = async (value: string) => {
    setSaving(value)
    await onSave(value === '' ? null : value)
    setSaving(null)
  }
  return (
    <>
      <Field label={t('timeZone.label')} hint={t('timeZone.hint')}>
        <Select
          value={chosen}
          disabled={timeZone === undefined || saving !== null}
          onChange={(event) => void choose(event.target.value)}
        >
          <option value="">{t('timeZone.project', { zone: zoneTitle(project, now) })}</option>
          {/* Сохранён пояс, которого этот браузер не знает: сдвиг не посчитать, имя — показать. */}
          {chosen !== '' && !zones.includes(chosen) && (
            <option value={chosen}>{zoneName(chosen)}</option>
          )}
          {computer && <optgroup label={t('timeZone.computer')}>{option(computer)}</optgroup>}
          {zonesByArea(zones.filter((zone) => zone !== computer)).map(([area, names]) => (
            <optgroup key={area} label={area}>
              {names.map(option)}
            </optgroup>
          ))}
        </Select>
      </Field>
      {failed && <Notice kind="alert">{t('timeZone.saveFailed')}</Notice>}
    </>
  )
}
