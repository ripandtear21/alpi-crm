// Должность и день рождения контактов, место задач для pnpm seed (тикет crm-deals/23). Значение
// зависит только от номера в ключе плана (`contact-00012`, `task-…-7`), а не от генератора: люди,
// сделки и задачи при том же зерне не меняются. Заполнены не все записи: пустое поле — обычное дело.
// Все значения выдуманные.

const JOB_TITLES = [
  'Директорка школи',
  'Методист',
  'Керівник гуртка',
  'Вчителька початкових класів',
  'Адміністратор центру',
]

const LOCATIONS = [
  'https://meet.example.com/alpi-demo',
  'Офіс, кімната переговорів',
  'вул. Тестова, 12, другий поверх',
]

/** Последнее число ключа плана; без числа — 0. */
const numberOf = (key: string): number => Number(/(\d+)\D*$/.exec(key)?.[1] ?? 0)

const pad = (value: number) => String(value).padStart(2, '0')

/** Должность — у каждого третьего контакта, день рождения — у каждого четвёртого. */
export function contactExtra(key: string): { job_title: string | null; birthday: string | null } {
  const n = numberOf(key)
  return {
    job_title: n % 3 === 1 ? (JOB_TITLES[n % JOB_TITLES.length] ?? null) : null,
    birthday: n % 4 === 1 ? `${1965 + (n % 35)}-${pad(1 + (n % 12))}-${pad(1 + (n % 28))}` : null,
  }
}

/** Место — у каждой третьей задачи. */
export function taskLocation(key: string): string | null {
  const n = numberOf(key)
  return n % 3 === 1 ? (LOCATIONS[n % LOCATIONS.length] ?? null) : null
}
