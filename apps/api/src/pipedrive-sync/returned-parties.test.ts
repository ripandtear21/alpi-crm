import { withProject } from '@alpi/db'
import { fullPermissions } from '@alpi/shared'
import { sql } from 'kysely'
import { describe, expect, it } from 'vitest'
import { DEAL_CONTACT_DEPENDENTS } from '../deals/dependents.ts'
import { runPoll, runRefresh } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { type Base, load, loadBench, openBase, stopAt, syncOptions } from './testing/load-bench.ts'
import { openIssueLines } from './testing/record-sets.ts'

// Контакт и организация в корзине CRM, живые в Pipedrive (тикет crm-pipedrive-sync/39): копию, которую
// убрала синхронизация, возвращают та же версия и — после чтения по id — более старая; удалённую в CRM и
// слитую — ничто. Настоящий PostgreSQL против поддельного Pipedrive, данные выдуманные. Персона 903 —
// контакт сделки 1003 (ALPI) и участник 1005, её организация — 803.

const LATER = '2026-01-11T10:00:00Z'

loadBench()

type Kind = 'persons' | 'organizations'
const KINDS: Record<Kind, { id: number; type: 'contact' | 'organization' }> = {
  persons: { id: 903, type: 'contact' },
  organizations: { id: 803, type: 'organization' },
}

const opened = (name: string) =>
  openBase(name, (state) => {
    state.participants.set(1005, [905, 903])
    state.deals.set(1003, { ...state.deals.get(1003), org_id: 803 })
  })
const reconcile = (base: Base) => runReconcile(syncOptions(base))

/** Копия в CRM: в корзине ли и что к ней привязано. */
async function copy(base: Base, kind: Kind) {
  const { id, type } = KINDS[kind]
  const { rows } = await sql<{ id: string; trashed: boolean; links: string }>`
    select t.id, t.deleted_at is not null as trashed, (
      select string_agg(l.entity_type || ' ' || l.external_id, ', ' order by l.entity_type, l.external_id)
      from external_link l where l.entity_type in ('deal', 'deal_participant', 'contact') and (
        l.entity_id in (select d.id::text from deal d where d.deleted_at is null
          and (d.primary_contact_id = t.id or d.organization_id = t.id))
        or l.entity_id in (select p.id::text from deal_participant p where p.contact_id = t.id)
        or l.entity_id in (select c.id::text from contact c where c.organization_id = t.id
          and c.deleted_at is null))
    ) as links
    from external_link x join ${sql.table(type)} t on t.id::text = x.entity_id
    where x.entity_type = ${type} and x.external_id = ${String(id)}
  `.execute(base.owner)
  if (rows.length !== 1 || !rows[0]) throw new Error(`копий ${kind}/${id}: ${rows.length}`)
  return rows[0]
}
/** Запросы по id этой сущности. */
const asked = (base: Base, kind: Kind) =>
  base.fake.paths().filter((path) => path === `/api/v2/${kind}/${KINDS[kind].id}`).length
const issues = async (base: Base) => (await openIssueLines(base.owner)).join('\n')

/** Выдуманный ключ API проекта ALPI. */
async function apiKey(base: Base): Promise<string> {
  const { rows } = await sql<{ id: string }>`
    insert into api_key (project_id, name, secret_hash, secret_prefix, created_by)
    select p.id, 'Вигаданий ключ', ${'9'.repeat(64)}, 'vygadka3', (select id from "user" limit 1)
    from project p where p.code = 'alpi' returning id
  `.execute(base.owner)
  if (!rows[0]) throw new Error('ключ не создан')
  return rows[0].id
}

describe.each(['persons', 'organizations'] as const)(
  '%s: в корзине CRM, а в Pipedrive жива',
  (kind) => {
    const { id } = KINDS[kind]
    const short = kind === 'persons' ? 'person' : 'org'

    it.each([
      ['одну ночь её не было ни в списке, ни по id', 'gone'],
      ['удалена и восстановлена с тем же временем', 'same'],
      ['удалена и восстановлена с более старым временем', 'older'],
    ])(
      'убрала синхронизация — вернулась со связями, ночью больше не спрашивается: %s',
      async (_, how) => {
        const base = await opened(`${short}_${how}`)
        expect(await load(base)).not.toBeNull()
        const before = await copy(base, kind)
        const quiet = await issues(base)
        expect(before.links).toContain('deal 1003')
        const list = base.fake.state[kind]
        const record = { ...list.get(id) }
        if (how === 'gone') base.fake.remove(kind, id)
        else list.set(id, { ...record, is_deleted: true, update_time: LATER })
        await reconcile(base)
        expect((await copy(base, kind)).trashed).toBe(true)
        // Сделку правили, пока её контакта и организации не было: она ждёт их.
        base.fake.change('deals', 1003, { update_time: LATER, title: 'Правка' })
        await runPoll(syncOptions(base))

        list.set(id, how === 'same' ? { ...record, update_time: LATER } : record)
        base.fake.mark()
        await reconcile(base)
        expect(await copy(base, kind)).toEqual(before)
        expect(asked(base, kind)).toBe(how === 'older' ? 1 : 0)
        // Ожидание сделки снимает та же ночь.
        expect(await issues(base)).toBe(quiet)

        base.fake.mark()
        await reconcile(base)
        expect(await copy(base, kind)).toEqual(before)
        expect(base.fake.paths().filter((path) => /\/\d+(\/participants)?$/.test(path))).toEqual([])
      },
    )

    it.each([
      ['человек', 'by_user'],
      // Только отметка, без журнала: её одной достаточно.
      ['ключ API', 'by_key'],
      ['ключ API до миграции 0086 (автора нет, есть журнал)', 'by_old_key'],
    ])('удалил %s — не возвращают ни та же версия, ни более старая', async (_, who) => {
      const base = await opened(`${short}_${who}`)
      await load(base)
      const { type } = KINDS[kind]
      const { id: copyId } = await copy(base, kind)
      const projectId = base.projects.find((p) => p.code === 'alpi')?.id ?? ''
      const { id: userId } = await base.owner
        .selectFrom('user')
        .select('id')
        .limit(1)
        .executeTakeFirstOrThrow()
      const keyId = who === 'by_key' ? await apiKey(base) : null
      await withProject(base.app, projectId, async (trx) => {
        const at = new Date()
        const author = who === 'by_user' ? userId : null
        await trx
          .updateTable(type)
          .set({ deleted_at: at, deleted_by: author, deleted_by_api_key_id: keyId })
          .where('id', '=', copyId)
          .execute()
        if (keyId !== null) return
        await sql`
        insert into change_log (project_id, entity_type, entity_id, field, before, after, actor_id)
        values (${projectId}, ${type}, ${copyId}::uuid, 'deletedAt', null,
          to_jsonb(${at.toISOString()}::text), ${author})
      `.execute(trx)
      })
      const list = base.fake.state[kind]
      await reconcile(base)
      expect((await copy(base, kind)).trashed).toBe(true)
      // Удалена и в Pipedrive, затем восстановлена с прежним временем.
      const record = { ...list.get(id) }
      list.set(id, { ...record, is_deleted: true, update_time: LATER })
      await reconcile(base)
      list.set(id, record)
      base.fake.mark()
      await reconcile(base)
      await runPoll(syncOptions(base))
      expect((await copy(base, kind)).trashed).toBe(true)
      expect(asked(base, kind)).toBe(0)
    })

    it('слитая в Pipedrive не возвращается', async () => {
      const base = await opened(`${short}_merged`)
      await load(base)
      const { id: loser } = await copy(base, kind)
      const record = { ...base.fake.state[kind].get(id) }
      base.fake.merge(kind, id, id + 2)
      await reconcile(base)
      // И когда список ещё показывает её прежней версией.
      base.fake.state[kind].set(id, record)
      await reconcile(base)
      const row = await base.owner
        .selectFrom(KINDS[kind].type)
        .select('deleted_at')
        .where('id', '=', loser)
        .executeTakeFirst()
      expect(row?.deleted_at).toBeInstanceOf(Date)
    })

    it('загрузка из старого архива не возвращает удалённую позже', async () => {
      const base = await opened(`${short}_archive`)
      await load(base)
      // Вторая загрузка скачала списки и оборвалась на новой записи; пока она стояла, эту удалили.
      const list = base.fake.state[kind]
      const before = [...list]
      list.clear()
      list.set(9990, { ...before[0]?.[1], id: 9990 })
      for (const [key, raw] of before) list.set(key, raw)
      const go = await stopAt(base, KINDS[kind].type, 9990)
      expect(await load(base)).toBeNull()
      await go()
      base.fake.remove(kind, id)
      await reconcile(base)
      expect((await copy(base, kind)).trashed).toBe(true)
      base.fake.mark()
      expect(await load(base)).not.toBeNull()
      expect(base.fake.paths()).not.toContain(`/api/v2/${kind}`)
      expect((await copy(base, kind)).trashed).toBe(true)
    })

    it('перечитывание записи по id возвращает и более старую версию', async () => {
      const base = await opened(`${short}_refresh`)
      await load(base)
      const list = base.fake.state[kind]
      const record = { ...list.get(id) }
      list.set(id, { ...record, is_deleted: true, update_time: LATER })
      await reconcile(base)
      list.set(id, record)
      const message = { entity: KINDS[kind].type, pipedriveId: id }
      expect(await runRefresh(syncOptions(base), message)).toBe('written')
      expect((await copy(base, kind)).trashed).toBe(false)
    })
  },
)

describe('что ещё возвращается с контактом', () => {
  it('слитый в CRM контакт не возвращается', async () => {
    const base = await opened('merged_crm')
    await load(base)
    const { id } = await copy(base, 'persons')
    await sql`
      update contact set deleted_at = now(), merged_at = now(), merged_into_id = (
        select c.id from contact c where c.id <> ${id}::uuid and c.project_id = contact.project_id limit 1)
      where id = ${id}::uuid
    `.execute(base.owner)
    await reconcile(base)
    expect((await copy(base, 'persons')).trashed).toBe(true)
  })

  it('удалённый человеком контакт сделки не тянет за собой — сделка остаётся без него', async () => {
    const base = await opened('kept_deal')
    await load(base)
    const { id } = await copy(base, 'persons')
    const projectId = base.projects.find((p) => p.code === 'alpi')?.id ?? ''
    const permissions = fullPermissions()
    await withProject(base.app, projectId, async (trx) => {
      const ctx = {
        db: trx,
        projectId,
        actorId: null,
        permissions,
        scope: permissions.scopes.deals,
        viewer: { userId: null, teamUserIds: [] },
      }
      const at = new Date()
      await trx.updateTable('contact').set({ deleted_at: at }).where('id', '=', id).execute()
      await sql`
        insert into change_log (project_id, entity_type, entity_id, field, before, after)
        values (${projectId}, 'contact', ${id}::uuid, 'deletedAt', null, to_jsonb(${at.toISOString()}::text))
      `.execute(trx)
      const { rows } = await sql<{ id: string }>`
        select id from deal where primary_contact_id = ${id}::uuid
      `.execute(trx)
      await DEAL_CONTACT_DEPENDENTS.keep(
        ctx,
        id,
        rows.map((row) => row.id),
      )
    })
    await reconcile(base)
    await reconcile(base)
    expect((await copy(base, 'persons')).trashed).toBe(true)
  })

  it('правка контакта в CRM переживает корзину: старая версия Pipedrive её не затирает', async () => {
    for (const how of ['gone', 'deleted'] as const) {
      const base = await opened(`edited_${how}`)
      await load(base)
      const { id } = await copy(base, 'persons')
      const { rows } = await sql<{ at: Date }>`
        with edited as (
          update contact set first_name = 'Правка CRM', updated_at = '2026-01-10T10:00:00Z'
          where id = ${id}::uuid returning *)
        insert into change_log
          (project_id, entity_type, entity_id, field, before, after, occurred_at, actor_id)
        select project_id, 'contact', id, 'firstName', null, '"Правка CRM"', updated_at,
          (select id from "user" limit 1) from edited
        returning occurred_at as at
      `.execute(base.owner)
      const list = base.fake.state.persons
      const record = { ...list.get(903) }
      if (how === 'gone') list.delete(903)
      else list.set(903, { ...record, is_deleted: true, update_time: LATER })
      await reconcile(base)
      expect((await copy(base, 'persons')).trashed).toBe(true)
      list.set(903, record)
      await reconcile(base)
      const row = await base.owner
        .selectFrom('contact')
        .select(['first_name', 'updated_at', 'deleted_at'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
      expect(row).toEqual({
        first_name: 'Правка CRM',
        updated_at: rows[0]?.at,
        deleted_at: null,
      })
    }
  })

  it('сделка: правкой считается только строка истории с автором (тикет 41)', async () => {
    const base = await opened('deal_edited')
    await load(base)
    // Одно и то же у двух сделок: у 1003 строку записала система (стёрли её организацию), у 1005 — человек.
    for (const [id, byUser] of [
      [1003, false],
      [1005, true],
    ] as const) {
      await sql`
        insert into change_log
          (project_id, entity_type, entity_id, field, before, after, occurred_at, actor_id)
        select l.project_id, 'deal', l.entity_id::uuid, 'organizationId', null, null,
          '2026-01-10T10:00:00Z', case when ${byUser}::boolean then (select id from "user" limit 1) end
        from external_link l where l.entity_type = 'deal' and l.external_id = ${String(id)}
      `.execute(base.owner)
    }
    const records = [1003, 1005].map((id) => ({ ...base.fake.state.deals.get(id) }))
    for (const id of [1003, 1005]) base.fake.remove('deals', id)
    await reconcile(base)
    const deals = async () =>
      (
        await sql<{ line: string }>`
          select concat_ws(' ', l.external_id, d.title, case when d.deleted_at is not null then 'в корзине' end)
            as line
          from external_link l join deal d on d.id::text = l.entity_id
          where l.entity_type = 'deal' and l.external_id in ('1003', '1005') order by 1
        `.execute(base.owner)
      ).rows.map((row) => row.line)
    expect(await deals()).toEqual(['1003 Угода 3 в корзине', '1005 Угода 5 в корзине'])
    for (const record of records) {
      base.fake.state.deals.set(Number(record.id), { ...record, title: 'З Pipedrive' })
    }
    await reconcile(base)
    expect(await deals()).toEqual(['1003 З Pipedrive', '1005 Угода 5'])
  })

  it('заметка, ушедшая к организации, возвращается к контакту; новый участник — тоже', async () => {
    const base = await opened('note')
    const note = { ...base.fake.state.notes.get(4011), person_id: 903, org_id: 803 }
    base.fake.state.notes.set(4900, { ...note, id: 4900 })
    await load(base)
    const attached = async () =>
      (
        await sql<{ to: string }>`
          select case when n.contact_id is not null then 'контакт' else 'организация' end as to
          from external_link l join note n on n.id::text = l.entity_id
          where l.entity_type = 'note' and l.external_id = '4900' and n.deleted_at is null
        `.execute(base.owner)
      ).rows
    expect(await attached()).toEqual([{ to: 'контакт' }])
    const record = { ...base.fake.state.persons.get(903) }
    base.fake.remove('persons', 903)
    await reconcile(base)
    // Пока контакта нет, его добавили участником ещё одной сделки.
    base.fake.state.participants.set(1007, [
      Number(base.fake.state.deals.get(1007)?.person_id),
      903,
    ])
    base.fake.change('deals', 1007, { update_time: LATER })
    await reconcile(base)
    expect(await attached()).toEqual([{ to: 'организация' }])

    base.fake.state.persons.set(903, record)
    await reconcile(base)
    expect(await attached()).toEqual([{ to: 'контакт' }])
    expect((await copy(base, 'persons')).links).toContain('deal_participant 1007:903')
  })
})

describe('задача и заметка, которые убрал ключ API', () => {
  it('та же версия не возвращает — ни на месте, ни в другом проекте после переезда сделки', async () => {
    const base = await opened('records_by_key')
    await load(base)
    // Задача 3003 и заметка 4003 — на сделке 1003 (ALPI); 3005 и 4005 — на 1005, их никто не убирал.
    const alive = async () =>
      (
        await sql<{ line: string }>`
          select concat_ws(' ', l.entity_type, l.external_id, p.code) as line
          from external_link l join project p on p.id = l.project_id
          left join task t on t.id::text = l.entity_id left join note n on n.id::text = l.entity_id
          where (l.entity_type, l.external_id) in
              (('task', '3003'), ('note', '4003'), ('task', '3005'), ('note', '4005'))
            and coalesce(t.id, n.id) is not null and coalesce(t.deleted_at, n.deleted_at) is null
          order by 1
        `.execute(base.owner)
      ).rows.map((row) => row.line)
    expect(await alive()).toEqual([
      'note 4003 alpi',
      'note 4005 alpi',
      'task 3003 alpi',
      'task 3005 alpi',
    ])
    const keyId = await apiKey(base)
    for (const [table, id] of [
      ['task', '3003'],
      ['note', '4003'],
    ] as const) {
      await sql`
        update ${sql.table(table)} set deleted_at = now(), deleted_by_api_key_id = ${keyId}
        where id::text in (select entity_id from external_link
          where entity_type = ${table} and external_id = ${id})
      `.execute(base.owner)
    }
    for (const pass of [runReconcile, runReconcile, runPoll]) {
      await pass(syncOptions(base))
      expect(await alive()).toEqual(['note 4005 alpi', 'task 3005 alpi'])
    }
    for (const id of [1003, 1005]) {
      base.fake.change('deals', id, { pipeline_id: 2, stage_id: 21, update_time: LATER })
    }
    await reconcile(base)
    await reconcile(base)
    expect(await alive()).toEqual(['note 4005 franch', 'task 3005 franch'])
  })
})

describe('заметка с правкой человека (тикет crm-deals/30)', () => {
  /** Живая копия заметки: к чему привязана, текст и прежние тексты по порядку. */
  async function noteOf(base: Base, id: number) {
    const { rows } = await sql<{ to: string; text: string; history: string | null }>`
      select case when n.contact_id is not null then 'контакт'
          when n.organization_id is not null then 'организация' else 'сделка' end as to, n.text,
        (select string_agg(c.before #>> '{}', ' → ' order by c.occurred_at) from change_log c
          where c.entity_type = 'note' and c.entity_id = n.id and c.field = 'text') as history
      from external_link l join note n on n.id::text = l.entity_id
      where l.entity_type = 'note' and l.external_id = ${String(id)} and n.deleted_at is null
    `.execute(base.owner)
    return rows
  }
  /** Правка текста в CRM: отметка, время и строка журнала. */
  const editNote = (base: Base, id: number, text: string) =>
    sql`
      with old as (
        select n.id, n.project_id, n.text, (select id from "user" limit 1) as editor from note n
        where n.id::text in (select entity_id from external_link
          where entity_type = 'note' and external_id = ${String(id)})
      ), edited as (
        update note set text = ${text}, updated_at = '2026-01-10T10:00:00Z',
          edited_at = '2026-01-10T10:00:00Z', edited_by = old.editor
        from old where note.id = old.id
      )
      insert into change_log
        (project_id, entity_type, entity_id, field, before, after, actor_id, occurred_at)
      select project_id, 'note', id, 'text', to_jsonb(text), to_jsonb(${text}::text), editor,
        '2026-01-10T10:00:00Z'::timestamptz from old
    `.execute(base.owner)

  it('убрала синхронизация — новая версия возвращает её с прежними текстами', async () => {
    const base = await opened('note_back')
    await load(base)
    await editNote(base, 4003, '<p>Від людини</p>')
    const record = { ...base.fake.state.notes.get(4003) }
    base.fake.remove('notes', 4003)
    await reconcile(base)
    expect(await noteOf(base, 4003)).toEqual([])

    const back = { ...record, content: '<p>Нова</p>', update_time: '2026-01-12 10:00:00' }
    base.fake.state.notes.set(4003, back)
    for (const _ of [1, 2]) {
      await reconcile(base)
      expect(await noteOf(base, 4003)).toEqual([
        { to: 'сделка', text: '<p>Нова</p>', history: '<p>Нотатка 3</p> → <p>Від людини</p>' },
      ])
    }
  })

  it('контакт ушёл в корзину и вернулся — заметка ходит к организации и обратно с прежними текстами', async () => {
    const base = await opened('note_history')
    const note = { ...base.fake.state.notes.get(4011), person_id: 903, org_id: 803 }
    base.fake.state.notes.set(4900, { ...note, id: 4900, content: '<p>Перша</p>' })
    await load(base)
    await editNote(base, 4900, '<p>Від людини</p>')
    base.fake.change('notes', 4900, {
      content: '<p>Нова</p>',
      update_time: '2026-01-12 10:00:00',
    })
    await reconcile(base)
    const written = { text: '<p>Нова</p>', history: '<p>Перша</p> → <p>Від людини</p>' }
    expect(await noteOf(base, 4900)).toEqual([{ to: 'контакт', ...written }])

    const record = { ...base.fake.state.persons.get(903) }
    base.fake.remove('persons', 903)
    await reconcile(base)
    await reconcile(base)
    expect(await noteOf(base, 4900)).toEqual([{ to: 'организация', ...written }])
    base.fake.state.persons.set(903, record)
    await reconcile(base)
    await reconcile(base)
    expect(await noteOf(base, 4900)).toEqual([{ to: 'контакт', ...written }])
  })

  it('стёртую из корзины человека не возвращают ни сверка, ни опрос, ни повторная загрузка', async () => {
    const base = await opened('note_erased')
    await load(base)
    const id = sql`(select entity_id::uuid from external_link
      where entity_type = 'note' and external_id = '4003')`
    await sql`
      update note set deleted_at = now(), deleted_by = (select id from "user" limit 1)
      where id = ${id}
    `.execute(base.owner)
    await sql`delete from note where id = ${id}`.execute(base.owner)
    for (const pass of [runReconcile, runReconcile, runPoll]) {
      await pass(syncOptions(base))
      expect(await noteOf(base, 4003)).toEqual([])
    }
    expect(await load(base)).not.toBeNull()
    expect(await noteOf(base, 4003)).toEqual([])
  })
})

describe('расход: копии в корзине', () => {
  it('удалённые в Pipedrive по id каждую ночь не спрашиваются', async () => {
    const base = await opened('dead')
    await load(base)
    for (const id of [903, 911, 913]) base.fake.remove('persons', id)
    base.fake.mark()
    await reconcile(base)
    const byId = () => base.fake.paths().filter((path) => /\/api\/v2\/persons\/\d+$/.test(path))
    expect(byId()).toHaveLength(3)
    base.fake.mark()
    await reconcile(base)
    expect(byId()).toEqual([])
  })
})
