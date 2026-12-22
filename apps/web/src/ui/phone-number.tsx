import { formatPhone, normalizePhone } from '@alpi/shared'
import { type ClipboardEvent, Fragment } from 'react'

/**
 * Номер телефона целиком на одной строке (тикет crm-build/19): внутри не переносится, даже если
 * строка не разбирается как номер. `raw` — показать номер так, как он хранится, без formatPhone.
 */
export function PhoneNumber({ value, raw = false }: { value: string; raw?: boolean }) {
  return <span className="whitespace-nowrap">{raw ? value : formatPhone(value)}</span>
}

/**
 * Вся строка — номер телефона. normalizePhone находит номер и внутри текста («0671234567 доб. 12»,
 * «javascript:0671234567»), поэтому лишние знаки проверяются отдельно.
 */
export function isPhone(value: string): boolean {
  return /^[\d\s+().-]+$/.test(value) && normalizePhone(value) !== null
}

/**
 * Телефон в ячейке списка (тикет crm-pipedrive-look/73): вид — как в карточке, ссылка `tel:` — с
 * номером из базы, без пробелов. Пробелы — только вид: выделенный целиком номер копируется так,
 * как хранится.
 *
 * shortcut: выделение, которое захватило и соседние ячейки, копирует браузер — номер с пробелами;
 * переделать, если строки списка начнут копировать в таблицы.
 */
export function PhoneLink({ value }: { value: string }) {
  const copyStored = (event: ClipboardEvent) => {
    if (window.getSelection()?.toString().trim() !== formatPhone(value)) return
    event.preventDefault()
    event.clipboardData.setData('text/plain', value)
  }
  return (
    <a href={`tel:${normalizePhone(value) ?? value}`} onCopy={copyStored}>
      <PhoneNumber value={value} />
    </a>
  )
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
