import { formatPhone, phoneDial } from '@alpi/shared'
import { type ClipboardEvent, Fragment } from 'react'

/**
 * Номер телефона целиком на одной строке (тикет crm-build/19): внутри не переносится, даже если
 * строка не разбирается как номер. `raw` — показать номер так, как он хранится, без formatPhone.
 */
export function PhoneNumber({ value, raw = false }: { value: string; raw?: boolean }) {
  return <span className="whitespace-nowrap">{raw ? value : formatPhone(value)}</span>
}

/**
 * Телефон ссылкой для звонка — в списках и карточках (тикеты crm-pipedrive-look/73 и crm-deals/19):
 * набирается международный вид, если он известен, иначе цифры как введены (phoneDial); текст без
 * цифр — не ссылка. Пробелы — только вид: выделенный целиком номер копируется так, как хранится.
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
  const dial = phoneDial(value)
  if (dial === null) return <PhoneNumber value={value} />
  return (
    <a href={`tel:${dial}`} title={formatPhone(value)} onCopy={copyStored}>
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
