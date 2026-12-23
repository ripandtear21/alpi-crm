// Только для тестов: команда в псевдотерминале — как в окне терминала, с эхом. Псевдотерминал
// даёт python3 (модуль pty): он есть на macOS с инструментами разработчика и в образе CI.
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'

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
/** Предел запуска: меньше предела теста (30 с в vitest.config.ts), чтобы ошибка показала экран. */
const LIMIT_MS = 25_000

export interface TerminalRun {
  /** Всё, что было на экране. */
  screen: string
  code: number
  /** Набранное после команды видно на экране. */
  echoRestored: boolean
}

export interface Terminal {
  /** Печатает в терминал. */
  type(text: string): void
  /** Закрывает окно терминала. */
  closeWindow(): void
}

/**
 * Запускает `command` в псевдотерминале. `steps` — по порядку: появился текст — сделать `act`.
 * Процессы запуска убиваются через `limitMs` и в конце теста, чем бы он ни кончился: иначе один
 * застрявший тест держит всё задание CI. `shell: false` — в окне только сама команда, без sh: кода
 * выхода и пробы эха тогда нет.
 */
export async function runInTerminal(
  command: string[],
  env: NodeJS.ProcessEnv,
  steps: { on: RegExp; act: (terminal: Terminal, match: RegExpExecArray) => void }[],
  { limitMs = LIMIT_MS, shell = true }: { limitMs?: number; shell?: boolean } = {},
): Promise<TerminalRun> {
  const line = shell ? ['sh', '-c', SHELL, 'sh', ...command] : command
  const child = spawn('python3', ['-c', PTY, ...line], {
    env,
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  child.stdin.on('error', () => {})
  // После закрытия окна дерево распадается: что в нём было, запоминается до этого.
  let orphans: number[] = []
  const kill = () => {
    for (const pid of new Set([...processTree(child.pid), ...orphans])) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // Уже завершился.
      }
    }
    orphans = []
  }
  onTestFinished(kill)
  const terminal: Terminal = {
    type: (text) => child.stdin.write(text),
    closeWindow: () => {
      orphans = processTree(child.pid).filter((pid) => pid !== child.pid)
      child.kill('SIGKILL')
    },
  }
  const probe = 'PROVERKA-EHA'
  let screen = ''
  let seen = 0
  const queue = [
    ...steps,
    // Конец ввода после пробы: иначе pty.spawn ждал бы его и после выхода команды.
    { on: /CODE=\d+/, act: () => child.stdin.end(`${probe}\r`) },
  ]
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    screen += chunk
    for (let step = queue[0]; step; step = queue[0]) {
      const match = step.on.exec(screen.slice(seen))
      if (!match) return
      seen += match.index + match[0].length
      queue.shift()
      step.act(terminal, match)
    }
  })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      kill()
      const waiting = queue[0] ? `не появилось ${queue[0].on}` : 'терминал не закрылся'
      reject(new Error(`За ${limitMs} мс ${waiting}. Экран: ${JSON.stringify(screen)}`))
    }, limitMs)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
  })
  return {
    screen,
    code: Number(/CODE=(\d+)/.exec(screen)?.[1]),
    echoRestored: screen.includes(probe),
  }
}

/**
 * Процесс и все его потомки. По дереву, а не по группе: у команды в псевдотерминале своя группа, и
 * сигнал группе python3 до неё не доходит.
 */
function processTree(root: number | undefined): number[] {
  const table = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid='], { encoding: 'utf8' })
  const rows = table.split('\n').map((line) => line.trim().split(/\s+/).map(Number))
  const tree = rows.flatMap(([pid]) => (pid !== undefined && pid === root ? [pid] : []))
  for (const parent of tree) {
    for (const [pid, ppid] of rows) if (ppid === parent && pid !== undefined) tree.push(pid)
  }
  return tree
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
