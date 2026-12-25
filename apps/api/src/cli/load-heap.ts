// Предел кучи загрузки, пробного прогона и сверки (тикеты crm-pipedrive-sync/31, 37, 40): они читают списки
// частями и большой кучи не требуют, а с большим пределом Node копит мусор, и памяти процесс
// занимает больше. Остальные команды того же скрипта идут с пределом из package.json, поэтому
// эти команды запускают себя заново со своим — до любой работы и вопросов. Больше данных, чем в
// замерах, — предел поднимает переменная LOAD_HEAP_ENV: кода менять не надо.

/** МБ; замеры, запас и что делать, когда не хватило, — docs/setup/pipedrive-sync.md. */
export const LOAD_HEAP_MB = 1024
export const LOAD_HEAP_ENV = 'PIPEDRIVE_LOAD_HEAP_MB'
/** Меньше команде не запуститься, больше — опечатка. */
const LOWEST_MB = 256
const HIGHEST_MB = 65_536

type Process = Pick<NodeJS.Process, 'argv' | 'env' | 'execArgv' | 'execPath' | 'execve' | 'exit'>

/** Предел из окружения; не задан — LOAD_HEAP_MB, не число в границах — null. */
function heapMb(value: string | undefined): number | null {
  if (!value) return LOAD_HEAP_MB
  const mb = /^\d{1,6}$/.test(value) ? Number(value) : 0
  return mb >= LOWEST_MB && mb <= HIGHEST_MB ? mb : null
}

/** `load`, `probe` и `reconcile` — этот же процесс со своим пределом кучи; где execve нет (Windows) — с прежним. */
export function limitHeap(command: string | undefined, proc: Process = process): void {
  if (command !== 'load' && command !== 'probe' && command !== 'reconcile') return
  const mb = heapMb(proc.env[LOAD_HEAP_ENV])
  if (mb === null) {
    console.error(
      `${LOAD_HEAP_ENV} — предел памяти загрузки, пробного прогона и сверки, целое число мегабайт от ${LOWEST_MB} до ${HIGHEST_MB}; без неё — ${LOAD_HEAP_MB}`,
    )
    proc.exit(1)
    return
  }
  const limit = `--max-old-space-size=${mb}`
  if (proc.execArgv.includes(limit) || !proc.execve) return
  const own = proc.execArgv.filter((arg) => !arg.startsWith('--max-old-space-size'))
  proc.execve(proc.execPath, [proc.execPath, ...own, limit, ...proc.argv.slice(1)], proc.env)
}
