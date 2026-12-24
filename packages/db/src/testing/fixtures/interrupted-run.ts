// Прогон, который прервут: поднимает тестовую базу в папке из аргумента и ждёт (leftovers.test.ts).
import { startTestDatabase } from '../index.ts'

const [, , parentDir] = process.argv
if (!parentDir) throw new Error('Нужна папка')
await startTestDatabase({ parentDir })
process.stdout.write('ready\n')
