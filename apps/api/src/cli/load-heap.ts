// Предел кучи первичной загрузки (тикет crm-pipedrive-sync/31): она читает списки по записи и
// большой кучи не требует, а с большим пределом Node копит мусор, и памяти процесс занимает больше.
// Остальные команды того же скрипта (пробный прогон держит списки целиком) идут с пределом из
// package.json, поэтому `load` запускает себя заново со своим — до любой работы и вопросов.

/** МБ; замеры и запас — docs/setup/pipedrive-sync.md, «Сколько это займёт». */
export const LOAD_HEAP_MB = 1024

type Process = Pick<NodeJS.Process, 'argv' | 'env' | 'execArgv' | 'execPath' | 'execve'>

/** `load` — этот же процесс с пределом LOAD_HEAP_MB; где execve нет (Windows) — с прежним. */
export function limitLoadHeap(command: string | undefined, proc: Process = process): void {
  const limit = `--max-old-space-size=${LOAD_HEAP_MB}`
  if (command !== 'load' || proc.execArgv.includes(limit) || !proc.execve) return
  const own = proc.execArgv.filter((arg) => !arg.startsWith('--max-old-space-size'))
  proc.execve(proc.execPath, [proc.execPath, ...own, limit, ...proc.argv.slice(1)], proc.env)
}
