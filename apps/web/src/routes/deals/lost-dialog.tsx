import type { LostReasonGroupSummary } from '@alpi/shared'
import { type FormEvent, type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { Combobox, type ComboboxOption } from '../../ui/combobox.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { Field, Textarea } from '../../ui/field.tsx'
import type { LoseInput } from './deals-api.ts'
import './kanban.css'

// Окно «Позначити як програну» — одно для канбана и карточки сделки, как в Pipedrive
// (тикет crm-pipedrive-look/24; опись docs/research/pipedrive-screens.md §3.5). Поле
// «Причина програшу» — список с поиском, плоский: «Група | Причина», только действующие
// (архивные причины и группы не предлагаются), в порядке справочника. Если введённого текста
// в списке нет — пункт «Інша причина: <текст>»: причина свободным вводом уходит как
// `lostReasonText` (тикет 23). Комментарий необязателен. Справочник загружен целиком, поэтому
// список открывается сразу, без ввода текста; ввод его сужает (тикет crm-pipedrive-look/69).
// Причину можно пропустить (тикет crm-deals/25), кроме проекта, который её требует: там без
// выбранной причины кнопка недоступна — как и API отвечает 422. Введённый, но не выбранный текст
// кнопку закрывает всегда: иначе он молча пропал бы.

/** Пределы API (apps/api/src/deals/store.ts): свободная причина и комментарий. */
const MAX_REASON_TEXT_LENGTH = 200
const MAX_COMMENT_LENGTH = 2000
/** id пункта «Інша причина»: не совпадает ни с одним uuid справочника. */
const FREE_OPTION_ID = 'free'

type Choice = { kind: 'reason'; id: string } | { kind: 'text'; text: string }

/** Действующие причины плоским списком «Група | Причина» в порядке групп и причин справочника. */
export function reasonOptions(groups: LostReasonGroupSummary[]): ComboboxOption[] {
  return [...groups]
    .filter((group) => group.archivedAt === null)
    .sort((a, b) => a.position - b.position)
    .flatMap((group) =>
      [...group.reasons]
        .filter((reason) => reason.archivedAt === null)
        .sort((a, b) => a.position - b.position)
        .map((reason) => ({ id: reason.id, label: `${group.name} | ${reason.name}` })),
    )
}

const normalize = (text: string) => text.trim().toLocaleLowerCase()

export function LostDialog({
  groups,
  reasonRequired,
  busy = false,
  error,
  onClose,
  onSubmit,
}: {
  /** undefined — справочник ещё загружается. */
  groups: LostReasonGroupSummary[] | undefined
  /** Проект требует причину (lost-reason-required.ts); ответа ещё нет — false, решает API. */
  reasonRequired: boolean
  /** Запрос уже ушёл: кнопка занята. */
  busy?: boolean
  /** Отказ API под полями (карточка сделки показывает его в окне). */
  error?: ReactNode
  onClose: () => void
  onSubmit: (input: LoseInput) => void
}) {
  const { t } = useTranslation('deals')
  const formId = useId()
  const [query, setQuery] = useState('')
  const [choice, setChoice] = useState<Choice | null>(null)
  const [comment, setComment] = useState('')
  const all = reasonOptions(groups ?? [])

  const text = query.trim()
  // Текст выбранной причины — не поиск: список, открытый снова, показывает все причины.
  const words = choice === null ? normalize(query).split(/\s+/).filter(Boolean) : []
  const found = all.filter((option) => {
    const label = normalize(option.label)
    return words.every((word) => label.includes(word))
  })
  // «Нет в списке» — ни пункт целиком, ни название причины не совпадают с введённым.
  const listed = all.some(
    (option) =>
      normalize(option.label) === normalize(text) ||
      normalize(option.label.split(' | ').at(-1) ?? '') === normalize(text),
  )
  const offerFree = text !== '' && !listed && text.length <= MAX_REASON_TEXT_LENGTH
  const options = offerFree
    ? [...found, { id: FREE_OPTION_ID, label: t('lost.other', { text }) }]
    : found

  function select(option: ComboboxOption) {
    if (option.id === FREE_OPTION_ID) {
      setQuery(text)
      setChoice({ kind: 'text', text })
      return
    }
    setQuery(option.label)
    setChoice({ kind: 'reason', id: option.id })
  }

  const blocked = choice === null && (reasonRequired || text !== '')

  function submit(event: FormEvent) {
    event.preventDefault()
    if (blocked) return
    const reason =
      choice === null
        ? {}
        : choice.kind === 'reason'
          ? { lostReasonId: choice.id }
          : { lostReasonText: choice.text }
    const note = comment.trim()
    onSubmit(note === '' ? reason : { ...reason, lostComment: note })
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('lost.title')}
      className="lost-dialog"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('lost.cancel')}
          </Button>
          <Button variant="danger-solid" type="submit" form={formId} disabled={blocked} busy={busy}>
            {t('lost.submit')}
          </Button>
        </>
      }
    >
      {groups === undefined ? (
        <p>{t('lost.loading')}</p>
      ) : (
        <form id={formId} className="kanban-form" onSubmit={submit} noValidate>
          <Combobox
            label={reasonRequired ? t('lost.reason') : t('lost.reasonOptional')}
            value={query}
            onValueChange={(value) => {
              setQuery(value)
              setChoice(null)
            }}
            options={options}
            onSelect={select}
            openOnFocus
            placeholder={t('lost.choose')}
            emptyText={
              text.length > MAX_REASON_TEXT_LENGTH
                ? t('lost.tooLong', { max: MAX_REASON_TEXT_LENGTH })
                : t('lost.nothing')
            }
          />
          <Field label={t('lost.comment')}>
            <Textarea
              rows={3}
              maxLength={MAX_COMMENT_LENGTH}
              value={comment}
              onChange={(event) => setComment(event.target.value)}
            />
          </Field>
          <p className="ui-field__hint">{t('lost.settingsHint')}</p>
          {error}
        </form>
      )}
    </Dialog>
  )
}
