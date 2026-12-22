import { formatPhone } from '@alpi/shared'
import { Fragment } from 'react'

/**
 * Номер телефона целиком на одной строке (тикет crm-build/19): внутри не переносится, даже если
 * строка не разбирается как номер. `raw` — показать номер так, как он хранится, без formatPhone.
 */
export function PhoneNumber({ value, raw = false }: { value: string; raw?: boolean }) {
  return <span className="whitespace-nowrap">{raw ? value : formatPhone(value)}</span>
}

/** Номера через запятую: перенос допускается только между ними. */
export function PhoneList({ values }: { values: readonly string[] }) {
  return values.map((value, index) => (
    <Fragment key={value}>
      {index > 0 && ', '}
      <PhoneNumber value={value} />
    </Fragment>
  ))
}
