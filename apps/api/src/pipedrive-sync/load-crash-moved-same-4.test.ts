import { vi } from 'vitest'
import { crashSweep } from './testing/crash-sweep.ts'

// Часть перебора обрывов загрузки: какая — по имени файла (testing/crash-sweep.ts).
vi.mock('./archive.ts', async (original) =>
  (await import('./testing/crash.ts')).crashingArchive(
    await original<typeof import('./archive.ts')>(),
  ),
)

crashSweep(import.meta.url)
