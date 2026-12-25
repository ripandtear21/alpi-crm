import type { MemberProfileRequest, MemberSummary } from '@alpi/shared'
import { type FormEvent, type ReactNode, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { Field, Input } from '../../ui/field.tsx'
import { RolesApiError } from './roles-api.ts'

// Учётная запись участника (тикет crm-build/31): окно имени и email и окно сброса входа. Перед сбросом
// и перед сменой email администратор вводит код своего второго фактора. Отказ — в том же окне: набранное
// не пропадает. Запрос — сразу, не через useMutation: без сети тот отложил бы сброс до её появления.

interface AccountDialogProps {
  member: Pick<MemberSummary, 'name' | 'email'>
  errorText: (error: unknown) => string
  onClose: () => void
}

/** Код второго фактора того, кто действует. */
function CodeField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t } = useTranslation('settings')
  return (
    <Field label={t('members.account.code')} hint={t('members.account.codeHint')}>
      <Input
        size="sm"
        className="ui-input--code"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]{6}"
        maxLength={6}
        required
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  )
}

/** Окно с формой: отправка, ожидание и отказ. */
function AccountDialog({
  title,
  submit,
  danger = false,
  disabled = false,
  errorText,
  onSubmit,
  onClose,
  children,
}: {
  title: string
  submit: string
  danger?: boolean
  disabled?: boolean
  errorText: (error: unknown) => string
  onSubmit: () => Promise<void>
  onClose: () => void
  children: ReactNode
}) {
  const { t } = useTranslation('settings')
  const formId = useId()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    setPending(true)
    setError(null)
    try {
      await onSubmit()
    } catch (failure) {
      setError(errorText(failure))
      setPending(false)
    }
  }

  return (
    <Dialog
      open
      // Ответ со временным паролем показывается один раз: пока он идёт, окно не закрыть.
      onClose={() => {
        if (!pending) onClose()
      }}
      title={title}
      className="member-account"
      footer={
        <>
          <Button size="sm" type="button" disabled={pending} onClick={onClose}>
            {t('members.account.cancel')}
          </Button>
          <Button
            size="sm"
            type="submit"
            form={formId}
            variant={danger ? 'danger' : 'primary'}
            busy={pending}
            disabled={disabled}
          >
            {submit}
          </Button>
        </>
      }
    >
      <form id={formId} className="member-account__form" onSubmit={send}>
        {children}
        {error && (
          <p className="ui-notice" role="alert">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  )
}

/** «Скинути вхід»: что произойдёт и код. */
export function ResetSignInDialog({
  member,
  errorText,
  onReset,
  onClose,
}: AccountDialogProps & { onReset: (code: string) => Promise<void> }) {
  const { t } = useTranslation('settings')
  const [code, setCode] = useState('')
  const name = member.name || member.email
  return (
    <AccountDialog
      title={t('members.account.resetOf', { name })}
      submit={t('members.account.reset')}
      danger
      errorText={errorText}
      onSubmit={() => onReset(code)}
      onClose={onClose}
    >
      <p>{t('members.account.resetHint')}</p>
      <CodeField value={code} onChange={setCode} />
    </AccountDialog>
  )
}

/**
 * Имя и email; поле кода появляется, когда email другой. Без права менять вход (`emailEditable`) —
 * только имя. Своё имя в личных настройках — это же окно (тикет crm-build/37).
 */
export function MemberProfileDialog({
  member,
  emailEditable,
  errorText,
  onSave,
  onClose,
}: AccountDialogProps & {
  emailEditable: boolean
  onSave: (change: MemberProfileRequest) => Promise<void>
}) {
  const { t } = useTranslation('settings')
  // Как было при открытии: список участников может перечитаться, пока окно открыто.
  const [initial] = useState({ name: member.name, email: member.email })
  const [name, setName] = useState(initial.name)
  const [email, setEmail] = useState(initial.email)
  const [code, setCode] = useState('')
  const newName = name.trim() !== initial.name
  // API хранит email в нижнем регистре: другой регистр — не смена.
  const newEmail = email.trim().toLowerCase() !== initial.email.toLowerCase()
  return (
    <AccountDialog
      title={t(emailEditable ? 'members.account.editOf' : 'members.account.editNameOf', {
        name: initial.name || initial.email,
      })}
      submit={t('members.account.save')}
      disabled={name.trim() === '' || (!newName && !newEmail)}
      errorText={(error) =>
        error instanceof RolesApiError && error.code === 'EMAIL_TAKEN'
          ? t('members.account.emailTaken')
          : errorText(error)
      }
      onSubmit={() =>
        onSave({
          ...(newName ? { name: name.trim() } : {}),
          ...(newEmail ? { email: email.trim(), code } : {}),
        })
      }
      onClose={onClose}
    >
      <Field label={t('members.name')}>
        <Input
          size="sm"
          autoComplete="off"
          required
          maxLength={100}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      {emailEditable && (
        <Field label={t('members.email')}>
          <Input
            size="sm"
            type="email"
            autoComplete="off"
            required
            maxLength={254}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
      )}
      {newEmail && (
        <>
          <p>{t('members.account.emailHint')}</p>
          <CodeField value={code} onChange={setCode} />
        </>
      )}
    </AccountDialog>
  )
}
