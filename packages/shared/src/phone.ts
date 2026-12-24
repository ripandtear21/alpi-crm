import { parsePhoneNumberFromString, validatePhoneNumberLength } from 'libphonenumber-js'
import { hasNul } from './nul.ts'

// Телефон и email контакта. Номер хранится и показывается так, как его ввели, страна не
// угадывается (решение владельца 2026-12-24, spec.md MVP, 13.0.5; тикет crm-deals/18); рядом
// хранится ключ сравнения — phoneKey. Email хранится в нижнем регистре (normalizeEmail).

/** Наибольшая длина номера вместе со словами («067 123 45 67, доб. 12, бухгалтерія»). */
export const PHONE_MAX_LENGTH = 100

/**
 * С какого числа цифр номер связывает двух клиентов; по стольким же последним цифрам номера
 * сравниваются без кода страны. Короче — внутренний или неполный номер: он хранится и ищется, но у
 * двух клиентов совпадает случайно.
 */
export const PHONE_LINK_DIGITS = 9

/**
 * Коды украинских мобильных операторов: «0», код и ещё 7 цифр без кода страны — украинский номер.
 * Источник — метаданные libphonenumber (metadata.max.json, UA, mobile), сверенные со списком
 * https://uk.wikipedia.org/wiki/Коди_мобільних_операторів_України: взяты коды, которые есть в
 * обоих, кроме 039 (бывший «Голден Телеком»).
 *
 * Известный остаток: французский мобильный тоже пишут как 06 или 07 и ещё 8 цифр. Без «+33» он
 * совпадёт с украинским, если первые три цифры есть в этом списке («06 71 23 45 67»).
 */
export const UA_MOBILE_CODES: readonly string[] = [
  ...['050', '063', '066', '067', '068', '073', '075', '077'],
  ...['091', '092', '093', '094', '095', '096', '097', '098', '099'],
]

/** Полноширинные цифры и «＋» — обычными. */
const plain = (input: string) => input.normalize('NFKC')

/** «+» стоит до первой цифры. */
const hasPlus = (text: string) => /^\D*\+/.test(text)

/**
 * Между цифрами — буквы, знак добавочного или второй номер («доб. 12», «#2», «;5», «/ 12»): цифры
 * после них — не продолжение номера.
 */
export const hasExtension = (text: string): boolean => /\d\D*[\p{L}#*,;/]\D*\d/u.test(text)

/**
 * «00» в начале — международный набор, только если цифр больше 9: «0012» — конец номера. Одно
 * правило для ключа и для поиска: иначе записанный «0012» не нашёлся бы по своим же цифрам.
 */
const dialsAbroad = (digits: string) => digits.startsWith('00') && digits.length > PHONE_LINK_DIGITS

/**
 * Международный номер из цифр с кодом страны; null — такого не бывает. Из лишнего отбрасывается
 * только ноль сразу после кода страны: другие цифры разбор убирал бы по правилам набора той страны.
 */
function validNumber(digits: string): string | null {
  const parsed = parsePhoneNumberFromString(`+${digits}`)
  if (!parsed?.isValid()) return null
  const code = parsed.countryCallingCode
  const written = [parsed.number, `+${code}0${parsed.number.slice(1 + code.length)}`]
  return written.includes(`+${digits}`) ? parsed.number : null
}

/** 8 и ещё 10 цифр: так пишут номер с междугородней восьмёркой. */
const startsWithEight = (digits: string) => /^8\d{10}$/.test(digits)

/**
 * Ключ сравнения номера: у разных записей одного номера он один. null — в тексте нет цифр.
 * Правила по порядку (тикет crm-deals/18):
 * 1. «+» или «00» в начале — «+» и цифры. Лишний ноль междугороднего набора не считается
 *    («+380 (067) 123-45-67», «+44 (0)20 …»): без него CRM хранила такие номера и раньше.
 *    «+» перед восьмёркой междугороднего набора («+8 800 555 35 35») — лишний, если номера с
 *    ровно такими цифрами нет: ключ тот же, что без «+»;
 * 2. 380 и ещё 9 цифр — «+380…»;
 * 3. 11–15 цифр без «+», если с «+» номер верный и цифры у него те же, — «+» и цифры. Не для:
 *    - номера, который верен только без одной из цифр: «8 800 555 35 35» — не Бангладеш;
 *    - 8 и ещё 10 цифр: так пишут номер с междугородней восьмёркой, и «8 495 123 45 67» — не
 *      Вьетнам. Если 8 — всё же начало кода страны, номер найдётся по последним 9 цифрам;
 *    - цифр с добавочным (hasExtension): «612 345 678 доб. 99» — не австралийский номер;
 * 4. 0 и 9 цифр с кодом украинского мобильного оператора — «+380…» (UA_MOBILE_CODES, там же
 *    известный остаток);
 * 5. остальное — сами цифры: страна не угадывается.
 * Цифры добавочного номера входят в ключ.
 */
export function phoneKey(input: string): string | null {
  const text = plain(input)
  const digits = text.replace(/\D/g, '')
  if (digits === '') return null
  const international = (value: string) => {
    const valid = validNumber(value)
    return startsWithEight(value) && valid !== `+${value}` ? value : (valid ?? `+${value}`)
  }
  if (hasPlus(text)) return international(digits)
  if (dialsAbroad(digits)) return international(digits.slice(2))
  if (/^380\d{9}$/.test(digits)) return `+${digits}`
  if (/^\d{11,15}$/.test(digits) && !startsWithEight(digits) && !hasExtension(text)) {
    if (validNumber(digits) === `+${digits}`) return `+${digits}`
  }
  if (/^0\d{9}$/.test(digits) && UA_MOBILE_CODES.includes(digits.slice(0, 3))) return `+38${digits}`
  return digits
}

/** Номер, как его сохраняет CRM: без пробелов по краям; null — нет цифр или длиннее предела. */
export function phoneText(input: string): string | null {
  const text = input.trim()
  if (text.length > PHONE_MAX_LENGTH || hasNul(text)) return null
  return phoneKey(text) === null ? null : text
}

/** Последние 9 цифр ключа (PHONE_LINK_DIGITS); у короткого номера — все. */
export const phoneTail = (key: string): string => key.replace('+', '').slice(-PHONE_LINK_DIGITS)

/** Ключ номера, который может связать двух клиентов; null — в номере меньше 9 цифр. */
export function phoneLinkKey(input: string): string | null {
  const key = phoneKey(input)
  return key !== null && phoneTail(key).length === PHONE_LINK_DIGITS ? key : null
}

/**
 * Страна названа в самом номере: «+34…», «0034…», «34…». Ноль в начале — запись внутри страны:
 * «067…» ключ считает украинским, но это правило CRM, а не слова того, кто ввёл номер.
 */
export const namesCountry = (input: string): boolean =>
  phoneKey(input)?.startsWith('+') === true && !/^\D*0\D*[1-9]/.test(plain(input))

/**
 * Номер в международном виде E.164 (`+380671234567`) или null — страна не известна, номер
 * неполный или с добавочным (hasExtension): его цифры слились бы с номером в чужой.
 */
export function internationalPhone(input: string): string | null {
  if (hasExtension(plain(input))) return null
  const key = phoneKey(input)
  return key?.startsWith('+') && validNumber(key.slice(1)) === key ? key : null
}

/**
 * Номер без добавочного и без второго номера («032 212 34 56 доб. 12» — «032 212 34 56»): те же
 * знаки, что в hasExtension.
 */
const mainPart = (text: string) => /^\D*(?:\d[^\p{L}#*,;/]*)?/u.exec(text)?.[0] ?? ''

/**
 * Что набирать по ссылке `tel:` (тикет crm-deals/19): международный вид, если он известен, иначе
 * цифры как введены. Добавочный не входит: его цифры слились бы с номером. null — цифр нет.
 */
export const phoneDial = (input: string): string | null => phoneKey(mainPart(plain(input)))

/**
 * Номер похож на неполный: подсказка под полем, записать такой номер можно (тикет crm-deals/19).
 * - с кодом страны — короче, чем бывают номера этой страны;
 * - без кода — меньше 9 цифр, украинский мобильный («067…») без одной цифры или «380» и меньше 9
 *   цифр.
 * Добавочный не считается. Лишняя цифра — не «неполный»: подсказки нет.
 */
export function isPhoneIncomplete(input: string): boolean {
  const key = phoneDial(input)
  if (key === null) return false
  const digits = key.replace('+', '')
  if (key.startsWith('+')) {
    if (validNumber(digits) !== null) return false
    const length = validatePhoneNumberLength(key)
    const short = digits.length < PHONE_LINK_DIGITS
    return short || length === 'TOO_SHORT' || length === 'INVALID_LENGTH'
  }
  if (digits.length < PHONE_LINK_DIGITS) return true
  const mobile = UA_MOBILE_CODES.includes(digits.slice(0, 3)) && digits.length < 10
  return mobile || (digits.startsWith('380') && digits.length < 12)
}

/** Строка поиска или условия — номер телефона, а не текст: цифры, «+» и разделители. */
export const isPhoneLike = (text: string): boolean => /^[\d\s+().-]+$/.test(text) && /\d/.test(text)

/** Цифры, по которым ищется часть номера: «067 123», «+38067123» и «67123» — части одного номера. */
export function phoneSearchDigits(input: string): string {
  const text = plain(input)
  const digits = text.replace(/\D/g, '')
  return !hasPlus(text) && dialsAbroad(digits) ? digits.slice(2) : digits
}

/**
 * Что ищет введённый номер: полный — номер целиком (`full`, международный вид), часть номера — её
 * цифры (`part`). Одно правило у быстрого поиска и отбора по телефону: в полном номере лишний ноль
 * («+380 (067) …», «+44 (0)20 …») не мешает, а по одним цифрам такой номер не нашёлся бы.
 */
export function phoneQuery(input: string): { full: string } | { part: string } {
  const full = internationalPhone(input)
  return full === null ? { part: phoneSearchDigits(input) } : { full }
}

/**
 * Записи номера с ключом `key`, если от записи оставить цифры и «+» перед ними. Для сравнения там,
 * где ключ рядом с номером не хранится (своё поле типа «телефон»).
 */
export function phoneSpellings(key: string): string[] {
  const digits = key.replace('+', '')
  if (!key.startsWith('+')) {
    return [digits, `+${digits}`, `00${digits}`].filter((form) => phoneKey(form) === key)
  }
  const code = parsePhoneNumberFromString(key)?.countryCallingCode
  const forms = code === undefined ? [digits] : [digits, `${code}0${digits.slice(code.length)}`]
  return [
    ...forms.flatMap((form) => [`+${form}`, `00${form}`, form]),
    `0${digits.slice(3)}`,
  ].filter((form) => phoneKey(form) === key)
}

/**
 * Телефон в E.164 (`+380671234567`) или null, если строка — не номер телефона. Номер без кода
 * страны считается украинским. Только для демо-данных (apps/api/src/seed): контакт хранит номер как
 * введён и сравнивает номера по phoneKey.
 *
 * shortcut: проверка по длине номера (метаданные libphonenumber-js «min»), а не по шаблонам
 * операторов, — несуществующий код оператора нужной длины пройдёт.
 */
export function normalizePhone(input: string): string | null {
  const trimmed = input.trim()
  if (trimmed === '') return null
  const digits = trimmed.replace(/[\s().-]/g, '')
  const withPlus = /^380\d{9}$/.test(digits) ? `+${digits}` : trimmed
  const parsed = parsePhoneNumberFromString(withPlus, 'UA')
  if (!parsed?.isValid()) return null
  return parsed.number
}

/**
 * Телефон для показа: номер с «+» — в международном виде (`+380671234567` → `+380 67 123 4567`),
 * остальное — как введено, в том числе номер со словами или добавочным.
 */
export function formatPhone(phone: string): string {
  if (!/^\s*\+[\d\s().-]+$/.test(phone)) return phone
  const parsed = parsePhoneNumberFromString(internationalPhone(phone) ?? '')
  return parsed ? parsed.formatInternational() : phone
}

/** Наибольшая длина адреса email (RFC 5321, путь письма). */
const MAX_EMAIL_LENGTH = 254

/** Та же проверка, что у z.email() из zod 4 (ею Better Auth проверяет email входа). */
const EMAIL =
  /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/

/** Email в нижнем регистре без пробелов по краям или null, если строка — не email. */
export function normalizeEmail(input: string): string | null {
  const email = input.trim().toLowerCase()
  if (email.length > MAX_EMAIL_LENGTH || !EMAIL.test(email)) return null
  return email
}
