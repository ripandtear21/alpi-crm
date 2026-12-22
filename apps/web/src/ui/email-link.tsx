/** Email в ячейке списка: ссылка `mailto:` с адресом, как он хранится. */
export function EmailLink({ value }: { value: string }) {
  return <a href={`mailto:${value}`}>{value}</a>
}
