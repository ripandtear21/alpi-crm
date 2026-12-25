import { vi } from 'vitest'

/**
 * Только для тестов: браузер называет пояс компьютера `timeZone`, даже если это не «Область/Город».
 * Переменная TZ не подходит: `EET` новые версии ICU сами заменяют городом. Вернуть — mockRestore().
 */
export const fakeComputerZone = (timeZone: string) =>
  vi
    .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
    .mockReturnValue({ timeZone } as Intl.ResolvedDateTimeFormatOptions)
