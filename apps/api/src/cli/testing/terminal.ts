// Только для тестов: команда в псевдотерминале — как в окне терминала, с эхом. Псевдотерминал
// даёт python3 (модуль pty): он есть на macOS с инструментами разработчика и в образе CI.
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Пустое чтение — ошибка: иначе pty.spawn старых версий Python на macOS не видит конца команды.
const PTY = `
import os, pty, sys
def read(fd):
    data = os.read(fd, 1024)
    if not data:
        raise OSError("end")
    return data
pty.spawn(sys.argv[1:], read)
`
/** После команды терминал ждёт ещё строку: видно ли её, показывает, вернулось ли эхо. */
const SHELL = '"$@"; echo "CODE=$?"; read probe'

export interface TerminalRun {
  /** Всё, что было на экране. */
  screen: string
  code: number
  /** Набранное после команды видно на экране. */
  echoRestored: boolean
}

/**
 * Запускает `command` в псевдотерминале. `steps` — по порядку: появился текст — сделать `act`
 * (`type` печатает в терминал).
 */
export async function runInTerminal(
  command: string[],
  env: NodeJS.ProcessEnv,
  steps: { on: RegExp; act: (type: (text: string) => void, match: RegExpExecArray) => void }[],
): Promise<TerminalRun> {
  const child = spawn('python3', ['-c', PTY, 'sh', '-c', SHELL, 'sh', ...command], {
    env,
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const probe = 'PROVERKA-EHA'
  let screen = ''
  let seen = 0
  const queue = [
    ...steps,
    // Конец ввода после пробы: иначе pty.spawn ждал бы его и после выхода команды.
    { on: /CODE=\d+/, act: () => child.stdin.end(`${probe}\r`) },
  ]
  child.stdout.on('data', (chunk) => {
    screen += chunk
    for (let step = queue[0]; step; step = queue[0]) {
      const match = step.on.exec(screen.slice(seen))
      if (!match) return
      seen += match.index + match[0].length
      queue.shift()
      step.act((text) => child.stdin.write(text), match)
    }
  })
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  return {
    screen,
    code: Number(/CODE=(\d+)/.exec(screen)?.[1]),
    echoRestored: screen.includes(probe),
  }
}

/**
 * Папка для PATH, в которой `ps` сначала пишет в терминал «PS <номер вызвавшего процесса>» и ждёт
 * секунду. По этому тексту тест знает: команда уже работает, но вопроса ещё не задала.
 */
export function slowPs(dir: string): string {
  mkdirSync(dir)
  const file = join(dir, 'ps')
  writeFileSync(file, '#!/bin/sh\necho "PS $PPID." > /dev/tty\nsleep 1\nexec /bin/ps "$@"\n')
  chmodSync(file, 0o755)
  return dir
}
