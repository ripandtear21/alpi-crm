// Общее у тестовой базы (index.ts) и постоянной базы локального стенда (persistent.ts).

// Кодировка, сравнение строк и lower()/upper() — одни при любом LANG. Без флагов initdb берёт
// их из локали: без LANG база получалась SQL_ASCII, где нет правила сравнения pg_unicode_fast
// (deals/board.ts), а lower() не меняет кириллицу. Поставщик builtin — сам PostgreSQL, поэтому
// его C.UTF-8 есть и там, где такой локали нет у системы (Windows).
// datcollate и datctype флаги не задают: они по-прежнему из LANG и LC_*. По datctype pg_trgm
// решает, что буква, а что нет: без LANG (datctype = C) у кириллицы нет ни одной триграммы.
export const INITDB_FLAGS = [
  '--encoding=UTF8',
  '--locale-provider=builtin',
  '--builtin-locale=C.UTF-8',
]

// Только адрес из строки подключения. При localhost серверу хватало одного из адресов: если
// порт заняли на 127.0.0.1, он запускался на ::1, а тесты подключались к чужому процессу.
export const LOOPBACK_FLAGS = ['-c', 'listen_addresses=127.0.0.1']

/** Отклоняется, если `promise` не завершился за `ms`; таймер снимается сразу после исхода. */
export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Не завершилось за ${ms} мс`)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}
