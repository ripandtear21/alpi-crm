import { fullPermissions, type RolePermissions } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { settle } from '../../test/settle.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { MAX_FILE_BYTES, TimelineApiError } from '../timeline/timeline-api.ts'
import { fakeValueListsApi } from '../value-lists/fake-value-lists-api.ts'
import { ValueListsApiProvider } from '../value-lists/value-lists-api.tsx'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTaskFile,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from './fake-tasks-api.ts'
import { TaskForm } from './task-form.tsx'
import { createTasksApi, type Task, TasksApiError } from './tasks-api.ts'
import { TasksApiProvider } from './tasks-api-context.tsx'

// Файлы в форме задачи (тикет crm-pipedrive-sync/46): список, скачать, приложить, убрать в корзину — по
// правам на задачу; у новой задачи раздела нет. Данные вымышленные.

const PROJECT = 'project-1'
const DELETE = 'Видалити файл'

function renderForm(api: FakeTasksApi, task: Task | null) {
  const saved: Task[] = []
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ValueListsApiProvider api={fakeValueListsApi()}>
          <TasksApiProvider api={api}>
            <main>
              <TaskForm
                projectId={PROJECT}
                currentUserId={ids.me}
                {...(task === null ? {} : { task })}
                onSaved={(value) => saved.push(value)}
              />
            </main>
          </TasksApiProvider>
        </ValueListsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return { saved }
}

/** Задача `fields` в подставном клиенте. */
function stored(api: FakeTasksApi, fields: Partial<Task> = {}): Task {
  const task = fakeTask(fields)
  api.tasks.push(task)
  return task
}

function rights(change: (permissions: RolePermissions) => void): RolePermissions {
  const permissions = fullPermissions()
  change(permissions)
  return permissions
}

const section = () => screen.findByRole('region', { name: 'Файли' })
const rowOf = (name: string) => screen.getByText(name).closest('li') as HTMLElement

afterEach(() => {
  vi.restoreAllMocks()
})

describe('файлы в форме задачи', () => {
  it('список: имя, размер, автор; скачивается, файл-ссылка открывается на своём сайте', async () => {
    const api = fakeTasksApi()
    const task = stored(api)
    api.taskFiles = [
      fakeTaskFile(task.id),
      fakeTaskFile(task.id, {
        name: 'Програма',
        url: 'https://files.example.com/a',
        contentType: null,
        size: null,
        authorId: null,
        authorName: 'Сайт',
      }),
      fakeTaskFile(task.id, { name: 'старий.pdf', authorId: 'user-gone', authorName: null }),
      fakeTaskFile('інша-задача', { name: 'чужий.pdf' }),
    ]
    const download = vi.spyOn(api, 'downloadFile')
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const { saved } = renderForm(api, task)
    const list = await within(await section()).findByRole('list', { name: 'Файли' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(3)
    expect(rowOf('договір.pdf').textContent).toMatch(/2 KB.*Я Менеджер/)
    expect(rowOf('Програма').textContent).toContain('Сайт (ключ API)')
    expect(rowOf('старий.pdf').textContent).toContain('Користувач іншого проєкту')
    const link = within(list).getByRole('link', { name: 'Програма' })
    expect(link.getAttribute('href')).toBe('https://files.example.com/a')

    fireEvent.click(within(list).getByRole('button', { name: 'договір.pdf' }))
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1))
    expect(download).toHaveBeenCalledWith(PROJECT, task.id, api.taskFiles[0]?.id)
    // Кнопки файла форму задачи не отправляют.
    expect(saved).toEqual([])
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('приложить: файл уходит сразу и виден в списке, введённое в форме остаётся', async () => {
    const api = fakeTasksApi()
    const { saved } = renderForm(api, stored(api, { subject: 'Дзвінок' }))
    const files = await section()
    expect(within(files).queryByRole('list')).toBeNull()
    await userEvent.type(screen.getByLabelText('Тема'), ' зранку')
    const file = new File(['PK'], 'архів.zip', { type: 'application/zip' })
    fireEvent.change(within(files).getByLabelText('Файл', { selector: 'input' }), {
      target: { files: [file] },
    })
    expect(await within(files).findByRole('button', { name: 'архів.zip' })).toBeTruthy()
    expect(screen.getByDisplayValue('Дзвінок зранку')).toBeTruthy()
    expect(saved).toEqual([])
    expect(api.calls.update).toEqual([])
  })

  it('больше 25 МБ — отказ до отправки; отказ сервера — его словами', async () => {
    const api = fakeTasksApi()
    renderForm(api, stored(api))
    const upload = vi
      .spyOn(api, 'uploadFile')
      .mockRejectedValue(new TimelineApiError(422, 'FILE_EMPTY'))
    const input = within(await section()).getByLabelText('Файл', { selector: 'input' })
    const big = new File(['x'], 'відео.mp4')
    Object.defineProperty(big, 'size', { value: MAX_FILE_BYTES + 1 })
    fireEvent.change(input, { target: { files: [big] } })
    await screen.findByText('Файл «відео.mp4» більший за 25 МБ — його не надіслано.')
    expect(upload).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { files: [new File([], 'порожній.txt')] } })
    await screen.findByText('Файл порожній.')
  })

  it('убрать — после подтверждения', async () => {
    const api = fakeTasksApi()
    const task = stored(api)
    api.taskFiles = [fakeTaskFile(task.id)]
    renderForm(api, task)
    fireEvent.click(await screen.findByRole('button', { name: DELETE }))
    expect(api.taskFiles).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Так, видалити' }))
    await waitFor(() => expect(screen.queryByText('договір.pdf')).toBeNull())
    expect(api.taskFiles).toEqual([])
  })

  it('права: свой файл убирает право менять задачу, чужой — право удалять; только смотреть — ничего', async () => {
    const both = async (permissions: RolePermissions, ownerId: string = ids.me) => {
      const api = fakeTasksApi()
      api.permissions = permissions
      const task = stored(api, { ownerId })
      api.taskFiles = [
        fakeTaskFile(task.id, { name: 'свій.pdf' }),
        fakeTaskFile(task.id, { name: 'чужий.pdf', authorId: ids.olena, authorName: 'Олена' }),
      ]
      renderForm(api, task)
      await screen.findByRole('button', { name: 'чужий.pdf' })
      await settle()
      const seen = ['свій.pdf', 'чужий.pdf'].map(
        (name) => within(rowOf(name)).queryByRole('button', { name: DELETE }) !== null,
      )
      const picks = screen.queryByLabelText('Файл', { selector: 'input' }) !== null
      cleanup()
      return [...seen, picks]
    }
    expect(await both(fullPermissions())).toEqual([true, true, true])
    const editor = rights((p) => {
      p.actions.tasks = ['view', 'edit']
    })
    expect(await both(editor)).toEqual([true, false, true])
    const reader = rights((p) => {
      p.actions.tasks = ['view']
    })
    expect(await both(reader)).toEqual([false, false, false])
    const own = rights((p) => {
      p.scopes.tasks = { read: 'all', write: 'own' }
    })
    expect(await both(own, ids.olena)).toEqual([false, false, false])
  })

  it('новая задача и чужая без файлов — раздела нет; список не прочитан — сказано об этом', async () => {
    const api = fakeTasksApi()
    const files = vi.spyOn(api, 'files')
    renderForm(api, null)
    await screen.findByRole('form', { name: 'Нова задача' })
    await settle()
    expect(screen.queryByRole('region', { name: 'Файли' })).toBeNull()
    expect(files).not.toHaveBeenCalled()
    cleanup()

    api.permissions = rights((p) => {
      p.actions.tasks = ['view']
    })
    renderForm(api, stored(api))
    await waitFor(() => expect(files).toHaveBeenCalled())
    await settle()
    expect(screen.queryByRole('region', { name: 'Файли' })).toBeNull()
    cleanup()

    files.mockRejectedValue(new TasksApiError(500, ''))
    renderForm(api, stored(api))
    const alert = await within(await section()).findByRole('alert')
    expect(alert.textContent).toBe('Не вдалося завантажити список файлів.')
  })

  it('запросы клиента: права, все страницы списка, загрузка, скачивание, удаление', async () => {
    const calls: string[] = []
    const answers: unknown[] = [
      { permissions: fullPermissions() },
      { data: [{ id: 'f1' }], next_cursor: 'c2' },
      { data: [{ id: 'f2' }], next_cursor: null },
      { id: 'f3', contentType: 'application/pdf' },
      {},
      {},
    ]
    const api = createTasksApi(async (input, init) => {
      calls.push(`${init?.method} ${String(input)}`)
      return Response.json(answers.shift())
    })
    await api.access(PROJECT)
    expect((await api.files(PROJECT, 't1')).map((file) => file.id)).toEqual(['f1', 'f2'])
    await api.uploadFile(PROJECT, 't1', new File(['x'], 'а б.pdf'))
    await api.downloadFile(PROJECT, 't1', 'f1')
    await api.deleteFile(PROJECT, 't1', 'f1')
    expect(calls).toEqual([
      'GET /api/project/access',
      'GET /api/v1/tasks/t1/files?limit=200',
      'GET /api/v1/tasks/t1/files?limit=200&cursor=c2',
      `POST /api/v1/tasks/t1/files?name=${encodeURIComponent('а б.pdf')}`,
      'GET /api/v1/tasks/t1/files/f1',
      'DELETE /api/v1/tasks/t1/files/f1',
    ])
  })
})
