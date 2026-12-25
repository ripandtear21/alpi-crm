// Последний личный пояс из ответа сервера — в этом браузере, по человеку (тикет crm-build/35): экран
// открывается сразу его часами, а не мигает часами проекта. Ключ — с id человека: чужой пояс не
// возьмётся. Запись видят другие вкладки. Кто пояс не выбирал, записи не имеет.

const keyOf = (userId: string) => `alpi.time-zone.${userId}`

/** Запомненный пояс; нет его или localStorage недоступен — null. */
export function rememberedZone(userId: string): string | null {
  try {
    return window.localStorage.getItem(keyOf(userId))
  } catch {
    return null
  }
}

export function rememberZone(userId: string, zone: string | null): void {
  try {
    if (zone === null) window.localStorage.removeItem(keyOf(userId))
    else window.localStorage.setItem(keyOf(userId), zone)
  } catch {
    // Не записали — экран до ответа сервера покажет часы проекта.
  }
}

/**
 * Следить за записью других вкладок. `pageshow` — страница вернулась из кэша браузера («назад»):
 * событий `storage` она не получала. Возвращает отписку.
 */
export function watchRememberedZone(
  userId: string,
  onZone: (zone: string | null) => void,
): () => void {
  const check = () => onZone(rememberedZone(userId))
  window.addEventListener('storage', check)
  window.addEventListener('pageshow', check)
  return () => {
    window.removeEventListener('storage', check)
    window.removeEventListener('pageshow', check)
  }
}
