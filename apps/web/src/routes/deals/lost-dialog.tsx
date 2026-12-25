import type { LostReasonGroupSummary } from '@alpi/shared'
import { type FormEvent, type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { Combobox, type ComboboxOption } from '../../ui/combobox.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { Field, Textarea } from '../../ui/field.tsx'
import type { LoseInput } from './deals-api.ts'
import { MomentInput, useMomentField } from './moment-field.tsx'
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
// кнопку закрывает всегда: иначе он молча пропал бы. Дата проигрыша — «сейчас», её можно поменять
// (тикет crm-deals/28). Поля и сборка запроса — отдельно (useLossForm, LossFields): они же в форме
// новой сделки.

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

/** Введённое в поле причины: текст и выбранный пункт. */
interface ReasonDraft {
  query: string
  choice: Choice | null
}

const NO_REASON: ReasonDraft = { query: '', choice: null }

/** Причину нужно выбрать: проект её требует или текст введён, но пункт не выбран. */
const reasonMissing = ({ query, choice }: ReasonDraft, required: boolean) =>
  choice === null && (required || query.trim() !== '')

/** Выбранная причина — полями запроса. */
function reasonInput({ choice }: ReasonDraft): Omit<LoseInput, 'lostComment' | 'lostAt'> {
  if (choice === null) return {}
  return choice.kind === 'reason' ? { lostReasonId: choice.id } : { lostReasonText: choice.text }
}

/** Поле «Причина програшу»: список с поиском и «Інша причина». */
function LostReasonField({
  groups,
  required,
  value: { query, choice },
  onChange,
}: {
  groups: LostReasonGroupSummary[]
  required: boolean
  value: ReasonDraft
  onChange: (value: ReasonDraft) => void
}) {
  const { t } = useTranslation('deals')
  const all = reasonOptions(groups)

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

  return (
    <Combobox
      label={required ? t('lost.reason') : t('lost.reasonOptional')}
      value={query}
      onValueChange={(next) => onChange({ query: next, choice: null })}
      options={options}
      onSelect={(option) =>
        onChange(
          option.id === FREE_OPTION_ID
            ? { query: text, choice: { kind: 'text', text } }
            : { query: option.label, choice: { kind: 'reason', id: option.id } },
        )
      }
      openOnFocus
      placeholder={t('lost.choose')}
      emptyText={
        text.length > MAX_REASON_TEXT_LENGTH
          ? t('lost.tooLong', { max: MAX_REASON_TEXT_LENGTH })
          : t('lost.nothing')
      }
    />
  )
}

/** Введённое о проигрыше: причина, дата и комментарий. */
export function useLossForm(reasonRequired: boolean) {
  const [reason, setReason] = useState(NO_REASON)
  const [comment, setComment] = useState('')
  const lostAt = useMomentField('project')
  return {
    reasonRequired,
    reason,
    setReason,
    comment,
    setComment,
    lostAt,
    /** Причину ещё нужно выбрать: отправлять нельзя. */
    blocked: reasonMissing(reason, reasonRequired),
    /** Поля запроса; null — ошибка в дате, она уже у поля. */
    read: (): LoseInput | null => {
      const at = lostAt.read()
      if (at === null) return null
      const note = comment.trim()
      return {
        ...reasonInput(reason),
        ...(note === '' ? {} : { lostComment: note }),
        ...(at === '' ? {} : { lostAt: at }),
      }
    },
  }
}

/** Поля проигрыша: причина, дата, комментарий. */
export function LossFields({
  form,
  groups,
}: {
  form: ReturnType<typeof useLossForm>
  groups: LostReasonGroupSummary[]
}) {
  const { t } = useTranslation('deals')
  return (
    <>
      <LostReasonField
        groups={groups}
        required={form.reasonRequired}
        value={form.reason}
        onChange={form.setReason}
      />
      <MomentInput label={t('lost.date')} field={form.lostAt} />
      <Field label={t('lost.comment')}>
        <Textarea
          rows={3}
          maxLength={MAX_COMMENT_LENGTH}
          value={form.comment}
          onChange={(event) => form.setComment(event.target.value)}
        />
      </Field>
    </>
  )
}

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
  const form = useLossForm(reasonRequired)

  function submit(event: FormEvent) {
    event.preventDefault()
    if (form.blocked) return
    const input = form.read()
    if (input !== null) onSubmit(input)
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
          <Button
            variant="danger-solid"
            type="submit"
            form={formId}
            disabled={form.blocked}
            busy={busy}
          >
            {t('lost.submit')}
          </Button>
        </>
      }
    >
      {groups === undefined ? (
        <p>{t('lost.loading')}</p>
      ) : (
        <form id={formId} className="kanban-form" onSubmit={submit} noValidate>
          <LossFields form={form} groups={groups} />
          <p className="ui-field__hint">{t('lost.settingsHint')}</p>
          {error}
        </form>
      )}
    </Dialog>
  )
}
