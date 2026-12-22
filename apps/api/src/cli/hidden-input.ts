// Ввод секрета в команде (пароль владельца — create-owner.ts, токен Pipedrive — local-stand.ts):
// значение не показывается на экране и не попадает ни в аргументы, ни в историю терминала.

/** Первая строка стандартного ввода; в терминале вводимые символы не показываются. */
export async function readHidden(prompt: string): Promise<string> {
  const { stdin, stderr } = process
  if (!stdin.isTTY) {
    let input = ''
    for await (const chunk of stdin) input += String(chunk)
    return input.split(/\r?\n/)[0] ?? ''
  }
  // Сначала выключить эхо, потом спросить: вставленное сразу после вопроса не появится.
  stdin.setRawMode(true)
  stdin.setEncoding('utf8')
  stderr.write(prompt)
  return new Promise((resolve) => {
    let value = ''
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          stdin.setRawMode(false)
          stdin.pause()
          stdin.off('data', onData)
          stderr.write('\n')
          resolve(value)
          return
        }
        if (char === '\u0003') {
          // Ctrl+C
          stdin.setRawMode(false)
          process.exit(130)
        }
        value = char === '\u007f' || char === '\b' ? value.slice(0, -1) : value + char
      }
    }
    stdin.on('data', onData)
    stdin.resume()
  })
}
