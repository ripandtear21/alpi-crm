import { sameTimeZone } from '@alpi/shared'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { usePreferences, useSavePreferences, useZones } from '../format/format-provider.tsx'
import { refusedZone } from '../format/remembered-zone.ts'
import { computerZone, differWithinYear, zoneTitle } from '../format/zones.ts'
import { Button } from '../ui/button.tsx'

// Предложение часового пояса (тикет crm-build/35). Пояс компьютера показывает не то время, что CRM, —
// один раз спрашиваем, показывать ли время в нём; сама CRM пояс не меняет. Ответ — на сервере
// (`timeZoneOffered`): ни эта вкладка, ни другое устройство об этом поясе больше не спросят. Другое
// имя тех же часов — не повод: сравнивается время сейчас и в ближайший год. Пояс компьютера не
// распознан (`EET`) или сервер его уже отверг — предлагать нечего.

export function TimeZoneOffer() {
  const { t } = useTranslation('layout')
  const { timeZone, timeZoneOffered } = usePreferences()
  const { viewer } = useZones()
  const save = useSavePreferences()
  // Отказ в этот раз остаётся на экране: запись читается при открытии.
  const [computer] = useState(() => {
    const zone = computerZone()
    return zone === refusedZone() ? null : zone
  })
  const [now] = useState(() => new Date())
  const differ = useMemo(
    () => computer !== null && differWithinYear(computer, viewer, now),
    [computer, viewer, now],
  )
  const [answer, setAnswer] = useState<'asked' | 'saving' | 'failed' | 'kept'>('asked')
  // Настройки ещё не пришли — неизвестно, спрашивали ли уже.
  if (timeZone === undefined || timeZoneOffered === undefined || answer === 'kept') return null
  if (computer === null || !differ) return null
  if (timeZoneOffered !== null && sameTimeZone(timeZoneOffered, computer)) return null

  async function choose(zone: string) {
    setAnswer('saving')
    const saved = await save({ timeZone: zone, timeZoneOffered: zone })
    setAnswer(saved ? 'asked' : 'failed')
  }
  function keep(zone: string) {
    // Ответ не сохранился — спросим при следующем открытии; сейчас человек уже ответил.
    setAnswer('kept')
    void save({ timeZoneOffered: zone })
  }

  return (
    <section className="app-layout__alerts" aria-label={t('zoneOffer.label')}>
      <div className="ui-notice">
        <span>
          {t('zoneOffer.text', {
            computer: zoneTitle(computer, now),
            current: zoneTitle(viewer, now),
          })}
        </span>
        <Button
          size="sm"
          variant="primary"
          busy={answer === 'saving'}
          onClick={() => void choose(computer)}
        >
          {t('zoneOffer.choose')}
        </Button>
        <Button
          size="sm"
          variant="quiet"
          disabled={answer === 'saving'}
          onClick={() => keep(computer)}
        >
          {t('zoneOffer.keep')}
        </Button>
      </div>
      {answer === 'failed' && (
        <p className="ui-notice" role="alert">
          {t('zoneOffer.failed')}
        </p>
      )}
    </section>
  )
}
