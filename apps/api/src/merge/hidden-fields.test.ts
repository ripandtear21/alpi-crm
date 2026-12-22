import { fullPermissions } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createRole } from '../testing/api-key.ts'
import type { MergeEntity, UndoSkip } from './registry.ts'
import type { MergeView } from './store.ts'

// Поля скрытых от роли групп в ответах слияния и отката (тикет crm-integrations-api/29): ни кода,
// ни значения нет ни в одном ответе, а откат говорит одной строкой, что вернулось не всё. Журнал
// проекта пишет пропуски как прежде. Значения — выдуманные.

const ROUTE = { contact: 'contacts', deal: 'deals' } as const
const MERGED_ID = { contact: 'merge_contact_id', deal: 'merge_deal_id' } as const
// Коды полей: два в скрытой группе и одно в открытой. У открытого код у контактов и сделок разный:
// видимость, спрошенная не у той сущности, его закрыла бы.
const HIDDEN = ['taiemne_odyn', 'taiemne_dva'] as const
const OPEN = { contact: 'vidkryte_kontaktu', deal: 'vidkryte_uhody' } as const
/** Любой код или значение скрытой группы содержит одно из этих слов. */
const SECRET = /taiemne|секрет/i

const HIDDEN_ROW: UndoSkip = {
  kind: 'hidden_field',
  itemId: null,
  field: null,
  value: null,
  reason: 'changed',
}
const skippedField = (code: string, value: string): UndoSkip => ({
  kind: 'field',
  itemId: null,
  field: `custom.${code}`,
  value,
  reason: 'changed',
})

describe('поля скрытых групп в ответах слияния', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Все права, кроме групп полей со скрытыми полями. */
  let limited: SignedInUser
  let project: string
  let counter = 0

  /** Текст ответа со статусом `status`. */
  async function send(
    user: SignedInUser,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    path: string,
    body?: unknown,
    status = 200,
  ): Promise<string> {
    const res = await user.api(method, path, { project, ...(body === undefined ? {} : { body }) })
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text
  }

  async function createContact(custom: Record<string, string> = {}): Promise<string> {
    const body = { firstName: `Клієнт ${++counter}`, custom }
    return JSON.parse(await send(admin, 'POST', '/v1/contacts', body, 201)).id
  }

  /** Запись со своими полями `custom`; у каждой сделки — свой контакт. */
  async function create(entity: MergeEntity, custom: Record<string, string> = {}): Promise<string> {
    if (entity === 'contact') return createContact(custom)
    const { id: pipelineId, stage_id: stageId } = pipeline
    const contactId = await createContact()
    const body = { title: `Угода ${++counter}`, pipelineId, stageId, contactId, custom }
    return JSON.parse(await send(admin, 'POST', '/v1/deals', body, 201)).id
  }
  let pipeline: { id: string; stage_id: string }

  /** Меняет свои поля записи после слияния: откат такие поля не трогает. */
  const change = (entity: MergeEntity, id: string, custom: Record<string, string>) =>
    send(admin, entity === 'contact' ? 'PATCH' : 'PUT', `/v1/${ROUTE[entity]}/${id}`, { custom })

  const valuesOf = (entity: MergeEntity) => ({
    [HIDDEN[0]]: 'Секрет 1',
    [HIDDEN[1]]: 'Секрет 2',
    [OPEN[entity]]: 'Сайт',
  })

  /** Группы полей каждого вида записи: скрытая от `limited` и открытая. */
  const groups = {} as Record<MergeEntity, { hidden: string; open: string }>

  /** Новое текстовое поле в группе `groupId`; ответ — id поля. */
  async function addField(groupId: string, code: string): Promise<string> {
    const body = { groupId, nameUk: `Поле ${code}`, code, type: 'text' }
    return JSON.parse(await send(admin, 'POST', '/v1/fields', body, 201)).id
  }

  /** Пара записей: у слитой заполнены поля `custom`, у оставшейся — ни одного; слил `user`. */
  async function mergedPair(
    entity: MergeEntity,
    user: SignedInUser,
    custom: Record<string, string> = valuesOf(entity),
  ) {
    const survivor = await create(entity)
    const merged = await create(entity, custom)
    const body = { [MERGED_ID[entity]]: merged }
    const path = `/v1/${ROUTE[entity]}/${survivor}`
    const preview = await send(user, 'POST', `${path}/merge/preview`, body)
    const result = await send(user, 'POST', `${path}/merge`, body)
    const list = await send(user, 'GET', `${path}/merges`)
    const { merge } = JSON.parse(result) as { merge: MergeView }
    return { survivor, merged, mergeId: merge.id, preview, result, list }
  }

  async function undo(user: SignedInUser, mergeId: string) {
    const text = await send(user, 'POST', `/v1/merges/${mergeId}/undo`)
    return { text, skipped: (JSON.parse(text) as { skipped: UndoSkip[] }).skipped }
  }

  const customOf = async (entity: MergeEntity, id: string) =>
    (
      await h.owner
        .selectFrom(entity)
        .select('custom')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).custom

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_merge_hidden_fields')
    admin = await h.signIn('owner')
    limited = await h.signIn()
    project = (await h.createProject(admin, 'Проєкт')).id
    const permissions = fullPermissions()
    for (const entity of ['contact', 'deal'] as const) {
      const group = async (nameUk: string): Promise<string> =>
        JSON.parse(await send(admin, 'POST', '/v1/field-groups', { entity, nameUk }, 201)).id
      const hidden = await group('Закрита')
      const open = await group('Відкрита')
      for (const code of [...HIDDEN, OPEN[entity]]) {
        await addField(code === OPEN[entity] ? open : hidden, code)
      }
      groups[entity] = { hidden, open }
      permissions.fieldGroups[hidden] = 'hidden'
    }
    const roleId = await createRole(h, project, permissions)
    await h.owner
      .insertInto('project_member')
      .values({ project_id: project, user_id: limited.id, role_id: roleId })
      .execute()
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'zlyttia', name: 'Воронка', position: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: id, name: 'Етап', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    pipeline = { id, stage_id: stage.id }
  }, 180_000)

  afterAll(async () => {
    await h?.stop()
  })

  describe.each(['contact', 'deal'] as const)('%s', (entity) => {
    it('предпросмотр, слияние и список слияний скрытых полей не выдают, а переходят они все', async () => {
      const { survivor, preview, result, list } = await mergedPair(entity, limited)
      for (const text of [preview, result, list]) expect(text).not.toMatch(SECRET)
      expect(JSON.parse(preview).fields).toContainEqual({
        field: `custom.${OPEN[entity]}`,
        value: 'Сайт',
      })
      expect(await customOf(entity, survivor)).toEqual(valuesOf(entity))
    })

    it('откат: вместо скрытых полей — одна строка без кода и значения; открытое поле — как было', async () => {
      const { survivor, merged, mergeId } = await mergedPair(entity, admin)
      const later = { [HIDDEN[0]]: 'Секрет 3', [HIDDEN[1]]: 'Секрет 4', [OPEN[entity]]: 'Дзвінок' }
      await change(entity, survivor, later)

      const { text, skipped } = await undo(limited, mergeId)
      expect(text).not.toMatch(SECRET)
      expect(skipped).toEqual([skippedField(OPEN[entity], 'Сайт'), HIDDEN_ROW])

      // Сам откат и журнал проекта — прежние: изменённое осталось, пропуски записаны все.
      expect(await customOf(entity, survivor)).toEqual(later)
      expect(await customOf(entity, merged)).toEqual(valuesOf(entity))
      const { details } = await h.owner
        .selectFrom('audit_log')
        .select('details')
        .where('action', '=', `${entity}.unmerged`)
        .where(sql<string>`details ->> 'mergeId'`, '=', mergeId)
        .executeTakeFirstOrThrow()
      const logged = (details as { skipped: { field: string }[] }).skipped.map((row) => row.field)
      expect(logged.sort()).toEqual(
        [...HIDDEN, OPEN[entity]].map((code) => `custom.${code}`).sort(),
      )
    })

    it('откат: скрытые поля вернулись — о них ни строки', async () => {
      const { survivor, mergeId } = await mergedPair(entity, admin)
      await change(entity, survivor, { [OPEN[entity]]: 'Дзвінок' })
      const { text, skipped } = await undo(limited, mergeId)
      expect(text).not.toMatch(SECRET)
      expect(skipped).toEqual([skippedField(OPEN[entity], 'Сайт')])
      expect(await customOf(entity, survivor)).toEqual({ [OPEN[entity]]: 'Дзвінок' })
    })

    it('откат: кто видит группу, получает поля с кодом и значением', async () => {
      const { survivor, mergeId } = await mergedPair(entity, admin)
      await change(entity, survivor, { [HIDDEN[0]]: 'Секрет 3' })
      const { skipped } = await undo(admin, mergeId)
      expect(skipped).toEqual([skippedField(HIDDEN[0], 'Секрет 1')])
    })

    it('откат: поле, убранное в архив, показано по праву на группу', async () => {
      const hidden = 'taiemne_arkhivne'
      const open = `vidkryte_arkhivne_${entity}`
      const ids = [
        await addField(groups[entity].hidden, hidden),
        await addField(groups[entity].open, open),
      ]
      const values = { [hidden]: 'Секрет 1', [open]: 'Сайт' }
      const forAdmin = await mergedPair(entity, admin, values)
      const forLimited = await mergedPair(entity, admin, values)
      for (const { survivor } of [forAdmin, forLimited]) {
        await change(entity, survivor, { [hidden]: 'Секрет 3', [open]: 'Дзвінок' })
      }
      for (const id of ids) await send(admin, 'POST', `/v1/fields/${id}/archive`)

      // Порядок строк ответа здесь не важен.
      const full = (await undo(admin, forAdmin.mergeId)).skipped
      expect(full).toHaveLength(2)
      expect(new Set(full)).toEqual(
        new Set([skippedField(hidden, 'Секрет 1'), skippedField(open, 'Сайт')]),
      )
      const { text, skipped } = await undo(limited, forLimited.mergeId)
      expect(text).not.toMatch(SECRET)
      expect(skipped).toEqual([skippedField(open, 'Сайт'), HIDDEN_ROW])
    })

    it('откат: описания поля больше нет — группа неизвестна, и поле закрыто от всех', async () => {
      const code = 'taiemne_vydalene'
      const id = await addField(groups[entity].hidden, code)
      const { survivor, mergeId } = await mergedPair(entity, admin, { [code]: 'Секрет 1' })
      await change(entity, survivor, { [code]: 'Секрет 3' })
      // Окончательное удаление база разрешает только через 30 дней после архивирования.
      const archivedAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)
      await h.owner
        .updateTable('field_definition')
        .set({ archived_at: archivedAt, purge_requested_at: new Date() })
        .where('id', '=', id)
        .execute()
      await h.owner.deleteFrom('field_definition').where('id', '=', id).execute()
      const { skipped } = await undo(admin, mergeId)
      expect(skipped).toEqual([HIDDEN_ROW])
    })
  })
})
