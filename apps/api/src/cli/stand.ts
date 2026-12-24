// `pnpm stand …` — вход в команды локального стенда (local-stand.ts).
//
// Эхо терминала выключается здесь, до загрузки остальных модулей и подключения к базе: токен или
// пароль, вставленный, не дожидаясь вопроса, на экране не появляется. Раньше этого работает только
// запуск pnpm и Node (у `load` и `probe` — дважды: со своим пределом кучи) — их не закрыть, поэтому
// инструкция просит дождаться вопроса.
import { homedir } from 'node:os'
import { hideInput } from './hidden-input.ts'
import { limitHeap } from './load-heap.ts'

const args = process.argv.slice(2)
limitHeap(args[0])
const hidden = ['load', 'probe', 'owner'].includes(args[0] ?? '') ? hideInput() : undefined
try {
  const { runLocalStand } = await import('./local-stand.ts')
  process.exitCode = await runLocalStand(args, {
    env: { HOME: homedir(), ...process.env },
    ...(hidden ? { hidden } : {}),
  })
} finally {
  hidden?.close()
}
