import { instantOf } from '@alpi/shared'
import { useTranslation } from 'react-i18next'
import { useZones } from './format-provider.tsx'
import {
  clocksDiffer,
  type TaskTimes,
  type Zones,
  zoneName,
  zoneOffset,
  zoneTitle,
} from './zones.ts'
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

/** Подсказка у поля даты и времени: чей это пояс; часы совпадают — подсказки нет. */
export function useZoneHint(): (whose: Whose, at?: Date) => string | undefined {
  const { t } = useTranslation()
  const zones = useZones()
  return (whose, at = new Date()) => {
    if (!clocksDiffer(zones, at)) return undefined
    return t(`zone.${whose}`, { zone: zoneTitle(zones[whose], at) })
  }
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
    <abbr className="zone-mark" title={t(`zone.${whose}`, { zone: zoneName(zone) })}>
      {zoneOffset(zone, at)}
    </abbr>
  )
}

/** Подпись у времени задачи, уже переведённого на часы смотрящего; у задачи на день её нет. */
export function TaskZoneMark({ task }: { task: Pick<TaskTimes, 'startDate' | 'startTime'> }) {
  const zones = useZones()
  if (task.startDate === null || task.startTime === null) return null
  const at = instantOf({ date: task.startDate, time: task.startTime }, zones.viewer)
  return <SpacedMark whose="viewer" at={at} />
}

/** Подпись у дня или времени проекта (дата продажи, окно отката): момент ISO. */
export function ProjectZoneMark({ at }: { at: string }) {
  return <SpacedMark whose="project" at={new Date(at)} />
}

/** Пробел перед подписью — тоже отличие: без неё нет и его. */
function SpacedMark({ whose, at }: { whose: Whose; at: Date }) {
  const zones = useZones()
  if (Number.isNaN(at.getTime()) || !clocksDiffer(zones, at)) return null
  return (
    <>
      {' '}
      <ZoneMark whose={whose} at={at} />
    </>
  )
}
