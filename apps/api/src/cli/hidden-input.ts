// Ввод секрета в команде (пароль владельца — create-owner.ts, токен Pipedrive — local-stand.ts):
// значение не показывается на экране и не попадает ни в аргументы, ни в историю терминала.
import { constants } from 'node:os'

export interface HiddenInput {
  /** Задаёт вопрос и ждёт строку; введённое раньше вопроса — её начало. Потом эхо возвращается. */
  read(prompt: string): Promise<string>
  /** Возвращает эхо, если его ещё не вернули. */
  close(): void
}

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

/**
 * Выключает эхо терминала сразу, а вопрос задаёт потом `read`: пока команда готовится, вставленное
 * не показывается, но принимается. Эхо возвращают `read`, `close` и любое завершение процесса —
 * ошибка, Ctrl+C, SIGTERM, закрытое окно. Ввод не из терминала читается целиком, берётся первая
 * строка.
 */
export function hideInput(): HiddenInput {
  // stdout здесь не нужен, но должен открыться до своих обработчиков сигналов. На macOS открытие
  // терминала, окно которого закрыли, ждёт вечно, а обработчик SIGHUP на JavaScript в это время не
  // выполняется: первое обращение к stdout из модуля, который ещё грузится, оставило бы процесс.
  const { stdin, stdout: _stdout, stderr } = process
  if (!stdin.isTTY) return { read: firstLine, close: () => {} }

  let value = ''
  let complete = false
  let onLine: (() => void) | undefined
  let hidden = true

  const close = () => {
    if (!hidden) return
    hidden = false
    stdin.off('data', onData)
    stdin.setRawMode(false)
    stdin.pause()
    process.off('exit', close)
    for (const signal of SIGNALS) process.off(signal, onSignal)
  }
  const onSignal = (signal: NodeJS.Signals) => {
    close()
    process.exit(128 + constants.signals[signal])
  }
  // Терминала больше нет: ответа не будет, даже если SIGHUP не пришёл. После `close` ошибка
  // терминала (на Linux — EIO при возврате эха в закрытом окне) уже ничего не меняет.
  const onGone = () => {
    if (hidden) onSignal('SIGHUP')
  }
  const onData = (chunk: string) => {
    for (const char of chunk) {
      // Ctrl+C: без эха терминал не превращает его в сигнал.
      if (char === '\u0003') return onSignal('SIGINT')
      if (complete) return
      if (char === '\r' || char === '\n') {
        // Пустая строка до вопроса — случайный Enter, а не ответ.
        if (value === '' && !onLine) continue
        complete = true
        onLine?.()
      } else {
        value = char === '\u007f' || char === '\b' ? value.slice(0, -1) : value + char
      }
    }
  }

  process.on('exit', close)
  for (const signal of SIGNALS) process.on(signal, onSignal)
  stdin.on('end', onGone)
  stdin.on('error', onGone)
  stdin.setRawMode(true)
  stdin.setEncoding('utf8')
  stdin.on('data', onData)
  stdin.resume()

  return {
    async read(prompt) {
      stderr.write(prompt)
      if (!complete) {
        if (value !== '') stderr.write('уже введённое принято, нажмите Enter ')
        await new Promise<void>((resolve) => {
          onLine = resolve
        })
      }
      close()
      stderr.write('\n')
      return value
    },
    close,
  }
}

/** Вопрос и скрытый ответ, когда до вопроса ждать нечего. */
export async function readHidden(prompt: string): Promise<string> {
  const input = hideInput()
  try {
    return await input.read(prompt)
  } finally {
    input.close()
  }
}

async function firstLine(): Promise<string> {
  let input = ''
  for await (const chunk of process.stdin) input += String(chunk)
  return input.split(/\r?\n/)[0] ?? ''
}
