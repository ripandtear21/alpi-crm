import { act, configure, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n/index.ts'
import type { SessionCache, SessionTrouble } from '../session-cache.ts'
import { Button } from '../ui/button.tsx'
import { Dialog } from '../ui/dialog.tsx'
import { ToastProvider, useToast } from '../ui/toast.tsx'
import { SessionNoticeProvider } from './session-notice.tsx'

// Полоса «сессия не читается» и открытые окна (тикет crm-build/22). Снаружи модального окна кнопка
// полосы недоступна, поэтому проверяется, в каком узле она лежит. happy-dom недоступность страницы
// под окном не изображает: настоящий щелчок — в e2e/quick-add.spec.ts.

function fakeSession() {
  let trouble: SessionTrouble | null = null
  const listeners = new Set<() => void>()
  const retry = vi.fn()
  const cache = {
    trouble: () => trouble,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    retry,
  } as unknown as SessionCache
  const set = (next: SessionTrouble | null) =>
    act(() => {
      trouble = next
      for (const listener of listeners) listener()
    })
  return { cache, retry, set }
}

/** Окно с полем, над ним — второе. */
function Windows() {
  const [open, setOpen] = useState(false)
  const [inner, setInner] = useState(false)
  const toast = useToast()
  return (
    <>
      <Button onClick={() => setOpen(true)}>Открыть</Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Сделка"
        footer={<Button>Да</Button>}
      >
        <input aria-label="Название" />
        <Button onClick={() => toast('Сохранено')}>Сохранить</Button>
        <Button onClick={() => setInner(true)}>Подробнее</Button>
        <Dialog open={inner} onClose={() => setInner(false)} title="Контакт">
          <Button onClick={() => setInner(false)}>Готово</Button>
        </Dialog>
      </Dialog>
    </>
  )
}

function WithoutToasts() {
  const [open, setOpen] = useState(true)
  return (
    <Dialog open={open} onClose={() => setOpen(false)} title="Вход">
      Код
    </Dialog>
  )
}

function renderPage(children: ReactNode) {
  const session = fakeSession()
  const view = render(
    <I18nextProvider i18n={createI18n('ru')}>
      <SessionNoticeProvider sessionCache={session.cache}>{children}</SessionNoticeProvider>
    </I18nextProvider>,
  )
  return { ...session, ...view, user: userEvent.setup() }
}
const renderWindows = () =>
  renderPage(
    <ToastProvider>
      <Windows />
    </ToastProvider>,
  )

const retryButton = () => screen.getByRole('button', { name: 'Попробовать ещё раз' })
/** Узел, в котором лежит полоса; она одна. */
function hostOfNotice() {
  const notices = document.querySelectorAll('.session-notice')
  expect(notices).toHaveLength(1)
  return notices[0]?.parentElement
}

afterEach(() => configure({ reactStrictMode: false }))

describe.each([
  { mode: 'обычный рендер', strict: false },
  { mode: 'React StrictMode', strict: true },
])('полоса «сессия не читается» и окна ($mode)', ({ strict }) => {
  beforeEach(() => configure({ reactStrictMode: strict }))

  it('появилась при открытом окне: лежит в нём, щелчок повторяет чтение, окно и введённое целы', async () => {
    const { set, retry, user } = renderWindows()
    await user.click(screen.getByRole('button', { name: 'Открыть' }))
    const dialog = screen.getByRole('dialog', { name: 'Сделка' })
    await user.type(within(dialog).getByLabelText('Название'), 'черновик')

    set('offline')
    expect(hostOfNotice()).toBe(dialog)
    await user.click(retryButton())
    expect(retry).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('dialog', { name: 'Сделка' })).toBe(dialog)
    expect(within(dialog).getByLabelText<HTMLInputElement>('Название').value).toBe('черновик')

    set(null)
    expect(screen.queryByRole('button', { name: 'Попробовать ещё раз' })).toBeNull()
  })

  it('окно открыли при видимой полосе: она переходит в него, после закрытия — обратно и работает', async () => {
    const { set, retry, user } = renderWindows()
    set('busy')
    const button = retryButton()
    expect(hostOfNotice()).toBe(document.body)

    await user.click(screen.getByRole('button', { name: 'Открыть' }))
    expect(hostOfNotice()).toBe(screen.getByRole('dialog', { name: 'Сделка' }))
    await user.click(retryButton())
    expect(retry).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'Закрыть' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(hostOfNotice()).toBe(document.body)
    expect(retryButton()).toBe(button)
    await user.click(button)
    expect(retry).toHaveBeenCalledTimes(2)
  })

  it('два окна: полоса и уведомления — в верхнем, после его закрытия — в нижнем', async () => {
    const { set, user } = renderWindows()
    set('offline')
    await user.click(screen.getByRole('button', { name: 'Открыть' }))
    await user.click(screen.getByRole('button', { name: 'Сохранить' }))
    const outer = screen.getByRole('dialog', { name: 'Сделка' })
    const toasts = document.querySelector('.ui-toasts')
    await user.click(screen.getByRole('button', { name: 'Подробнее' }))
    const inner = screen.getByRole('dialog', { name: 'Контакт' })
    expect(hostOfNotice()).toBe(inner)
    expect(toasts?.parentElement).toBe(inner)

    await user.click(within(inner).getByRole('button', { name: 'Готово' }))
    expect(hostOfNotice()).toBe(outer)
    expect(toasts?.parentElement).toBe(outer)
    // Порядок узлов: заголовок, полоса, тело, подвал, уведомления — на нём же держатся стили.
    expect([...outer.children].map((node) => node.classList[0])).toEqual([
      'ui-dialog__head',
      'session-notice',
      'ui-dialog__body',
      'ui-dialog__foot',
      'ui-toasts',
    ])
  })

  it('окно вне области уведомлений (экраны входа) тоже принимает полосу', async () => {
    const { set, user } = renderPage(<WithoutToasts />)
    set('offline')
    expect(hostOfNotice()).toBe(screen.getByRole('dialog', { name: 'Вход' }))
    await user.click(screen.getByRole('button', { name: 'Закрыть' }))
    expect(hostOfNotice()).toBe(document.body)
  })

  it('экраны с открытым окном сняли — полоса остаётся на странице и работает', async () => {
    const { cache, set, retry, user, rerender } = renderWindows()
    set('offline')
    await user.click(screen.getByRole('button', { name: 'Открыть' }))
    rerender(
      <I18nextProvider i18n={createI18n('ru')}>
        <SessionNoticeProvider sessionCache={cache}>
          <p>Загрузка</p>
        </SessionNoticeProvider>
      </I18nextProvider>,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(hostOfNotice()).toBe(document.body)
    await user.click(retryButton())
    expect(retry).toHaveBeenCalledTimes(1)
  })
})
