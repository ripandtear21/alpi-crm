import { readFileSync } from 'node:fs'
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

/** Страница с двумя полями и ссылкой между ними и полосой. */
function Fields({ withPhone = true }: { withPhone?: boolean }) {
  return (
    <>
      <input aria-label="Имя" />
      {withPhone && <input aria-label="Телефон" />}
      <a href="#next">Дальше</a>
    </>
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

  it('полоса исчезла вместе с кнопкой: фокус с клавиатуры возвращается в последнее поле', async () => {
    const { set, retry, user } = renderPage(<Fields />)
    screen.getByLabelText('Имя').focus()
    set('offline')
    await user.tab()
    expect(document.activeElement).toBe(screen.getByLabelText('Телефон'))
    await user.tab()
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Дальше' }))
    await user.tab()
    expect(document.activeElement).toBe(retryButton())
    // Причина сменилась — та же кнопка, фокус на ней.
    set('busy')
    expect(document.activeElement).toBe(retryButton())
    await user.keyboard('{Enter}')
    expect(retry).toHaveBeenCalledTimes(1)
    set(null)
    expect(document.activeElement).toBe(screen.getByLabelText('Телефон'))
  })

  it('в окне фокус возвращается в поле окна', async () => {
    const { set, user } = renderWindows()
    await user.click(screen.getByRole('button', { name: 'Открыть' }))
    const field = screen.getByLabelText('Название')
    field.focus()
    set('offline')
    retryButton().focus()
    set(null)
    expect(document.activeElement).toBe(field)
  })

  it('поля уже нет — фокус никуда не прыгает; фокус не на кнопке — остаётся где был', async () => {
    const { cache, set, rerender } = renderPage(<Fields />)
    screen.getByLabelText('Телефон').focus()
    set('offline')
    retryButton().focus()
    rerender(
      <I18nextProvider i18n={createI18n('ru')}>
        <SessionNoticeProvider sessionCache={cache}>
          <Fields withPhone={false} />
        </SessionNoticeProvider>
      </I18nextProvider>,
    )
    set(null)
    expect(document.activeElement).toBe(document.body)

    set('offline')
    const link = screen.getByRole('link', { name: 'Дальше' })
    screen.getByLabelText('Имя').focus()
    link.focus()
    set(null)
    expect(document.activeElement).toBe(link)

    // Человек сам убрал фокус со страницы.
    screen.getByLabelText('Имя').focus()
    set('offline')
    screen.getByLabelText('Имя').blur()
    set(null)
    expect(document.activeElement).toBe(document.body)
  })

  it('щелчок по кнопке не уводит фокус из поля', async () => {
    const { set, retry, user } = renderPage(<Fields />)
    const field = screen.getByLabelText('Имя')
    field.focus()
    set('offline')
    await user.click(retryButton())
    expect(retry).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(field)
  })
})

// happy-dom стили не применяет, поэтому проверяются правила файла.
it('пустая область остаётся в дереве доступности: ни display: none, ни visibility: hidden', () => {
  const { set } = renderPage(<Fields />)
  const region = document.querySelector('.session-notice')
  expect(region?.getAttribute('aria-live')).toBe('polite')
  expect(region?.childNodes).toHaveLength(0)
  const css = readFileSync(`${import.meta.dirname}/session-notice.css`, 'utf8')
  expect(css).toContain('.session-notice:empty')
  expect(css.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/display:\s*none|visibility:\s*hidden/)
  set('offline')
  expect(document.querySelector('.session-notice')).toBe(region)
  expect(region?.textContent).not.toBe('')
})
