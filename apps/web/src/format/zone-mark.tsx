import { instantOf } from '@alpi/shared'
import { useTranslation } from 'react-i18next'
import { useZones } from './format-provider.tsx'
import { clocksDiffer, type TaskTimes, type Zones, zoneOffset } from './zones.ts'
import './zone-mark.css'

// Подпись пояса рядом со временем (тикет crm-build/35): «GMT+1», в подсказке — чей это пояс и как он
// называется. Видна только тому, у кого часы сейчас не совпадают с часами проекта.
//
// - `viewer` — время показано часами смотрящего (время задачи);
// - `project` — это день или время проекта, хотя свои часы другие (дата продажи, окно отката).

type Whose = 'viewer' | 'project'

/** Текст подписи для мест, где показать можно только строку; часы совпадают — пусто. */
export function useZoneText(): (whose: Whose, at: Date) => string {
  const zones = useZones()
  return (whose, at) => (clocksDiffer(zones, at) ? zoneOffset(zones[whose], at) : '')
}

export function ZoneMark({
  whose,
  at,
  zones,
}: {
  whose: Whose
  /** Момент, рядом с которым подпись: летом и зимой сдвиг разный. */
  at: Date
  /** Пояса, с которыми открылась форма; нет — действующие. Сменились с тех пор — подпись видна. */
  zones?: Zones
}) {
  const { t } = useTranslation()
  const current = useZones()
  const shown = zones ?? current
  if (Number.isNaN(at.getTime())) return null
  if (!clocksDiffer(shown, at) && shown.viewer === current.viewer) return null
  const zone = shown[whose]
  return (
    <abbr className="zone-mark" title={t(`zone.${whose}`, { zone })}>
      {zoneOffset(zone, at)}
    </abbr>
  )
}

/** Подпись у времени задачи, уже переведённого на часы смотрящего; у задачи на день её нет. */
export function TaskZoneMark({ task }: { task: Pick<TaskTimes, 'startDate' | 'startTime'> }) {
  const zones = useZones()
  if (task.startDate === null || task.startTime === null) return null
  const at = instantOf({ date: task.startDate, time: task.startTime }, zones.viewer)
  // Пробел перед подписью — тоже отличие: без неё нет и его.
  if (!clocksDiffer(zones, at)) return null
  return (
    <>
      {' '}
      <ZoneMark whose="viewer" at={at} />
    </>
  )
}
