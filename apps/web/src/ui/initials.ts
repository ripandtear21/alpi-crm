/** Слово начинается с буквы любого алфавита (кириллица, латиница, буквы с диакритикой). */
const STARTS_WITH_LETTER = /^\p{L}/u
const FIRST_LETTER = /\p{L}/u

/**
 * Инициалы для круга аватара и ответственного (тикет crm-pipedrive-look/63): первые буквы
 * первых двух слов имени, которые начинаются с буквы, заглавные. Слово со скобкой, цифрой или
 * знаком в начале пропускается: «Анна (тестовий)» → «А», а не «А(». В имени нет таких слов —
 * первая буква `fallback` (email пользователя); нет и её — пустая строка.
 */
export function initials(name: string, fallback = ''): string {
  const letters = name
    .split(/\s+/)
    .filter((word) => STARTS_WITH_LETTER.test(word))
    .slice(0, 2)
    .map((word) => Array.from(word)[0] ?? '')
  const result = letters.length > 0 ? letters.join('') : (FIRST_LETTER.exec(fallback)?.[0] ?? '')
  return result.toUpperCase()
}
