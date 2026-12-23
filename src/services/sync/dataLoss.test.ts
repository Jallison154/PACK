import { createRequire } from 'node:module'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

/** In-memory Supabase: row cap, unique names, server timestamps, empty reads when signed out. */
const cloud = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  signedIn: true,
  rowCap: 1000,
  clock: Date.parse('2026-06-01T00:00:00Z'),
  beforeUpsert: null as null | (() => Promise<void>),
  afterSelect: null as null | ((table: string) => Promise<void>),
}))

vi.mock('sql.js/dist/sql-wasm-browser.wasm?url', () => ({
  default: createRequire(import.meta.url).resolve('sql.js/dist/sql-wasm.wasm'),
}))

vi.mock('../../lib/supabase', () => {
  const rowsOf = (table: string) => (cloud.tables[table] ??= [])
  const compare = (a: unknown, b: unknown) => (String(a) < String(b) ? -1 : a === b ? 0 : 1)

  const select = (table: string) => {
    const filters: ((row: Row) => boolean)[] = []
    const order: string[] = []
    const builder = {
      eq: (column: string, value: unknown) => (filters.push((r) => r[column] === value), builder),
      gt: (column: string, value: unknown) => (
        filters.push((r) => compare(r[column], value) > 0), builder
      ),
      or: (expression: string) => {
        const [, person, tag] = expression.match(/person_id\.gt\."(.*?)".*tag_id\.gt\."(.*?)"/)!
        filters.push(
          (r) =>
            compare(r.person_id, person) > 0 ||
            (r.person_id === person && compare(r.tag_id, tag) > 0),
        )
        return builder
      },
      order: (column: string) => (order.push(column), builder),
      limit: async (limit: number) => {
        const matching = cloud.signedIn
          ? rowsOf(table).filter((row) => filters.every((filter) => filter(row)))
          : []
        matching.sort((a, b) => order.reduce((acc, c) => acc || compare(a[c], b[c]), 0))
        const data = matching.slice(0, Math.min(limit, cloud.rowCap)).map((row) => ({ ...row }))
        await cloud.afterSelect?.(table)
        return { data, error: null, count: matching.length }
      },
    }
    return builder
  }

  const mutate = (apply: (matches: (row: Row) => boolean) => void) => {
    const filters: ((row: Row) => boolean)[] = []
    const builder = {
      eq: (column: string, value: unknown) => (filters.push((r) => r[column] === value), builder),
      then: (resolve: (result: { error: null }) => void) => {
        apply((row) => filters.every((filter) => filter(row)))
        resolve({ error: null })
      },
    }
    return builder
  }

  const upsert = async (table: string, payload: Row | Row[]) => {
    const hook = cloud.beforeUpsert
    cloud.beforeUpsert = null
    await hook?.()
    const rows = rowsOf(table)
    for (const row of Array.isArray(payload) ? payload : [payload]) {
      if (
        (table === 'companies' || table === 'tags') &&
        rows.some((r) => r.name === row.name && r.id !== row.id)
      ) {
        return { error: { code: '23505', message: 'duplicate key value' } }
      }
      const existing = rows.find((r) => r.id === row.id)
      if (existing) {
        cloud.clock += 1000
        Object.assign(existing, row, { updated_at: new Date(cloud.clock).toISOString() })
      } else rows.push({ ...row })
    }
    return { error: null }
  }

  const client = {
    auth: {
      getUser: async () => ({ data: { user: cloud.signedIn ? { id: 'me' } : null }, error: null }),
    },
    from: (table: string) => ({
      select: () => select(table),
      upsert: (payload: Row | Row[]) => upsert(table, payload),
      update: (patch: Row) =>
        mutate((matches) =>
          rowsOf(table).filter(matches).forEach((row) => Object.assign(row, patch)),
        ),
      delete: () =>
        mutate((matches) => {
          cloud.tables[table] = rowsOf(table).filter((row) => !matches(row))
        }),
    }),
  }
  return { getSupabase: () => client }
})

const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
})
vi.stubGlobal('navigator', { onLine: true })

import { db } from '../../db/database'
import { createInteraction, deleteInteraction } from '../../db/repositories/interactions'
import {
  createPerson,
  deletePerson,
  getPersonById,
  mergePeople,
  updatePerson,
} from '../../db/repositories/people'
import { exportToJSON, importFromJSON } from '../export'
import {
  pullRemoteChanges,
  pushSyncQueue,
  runFullSync,
  runInitialCloudSync,
  uploadLocalDatabaseToCloud,
} from './engine'
import { listSyncQueue } from './queue'

const T0 = '2026-01-01T00:00:00.000Z'
const cloudRow = (id: string, extra: Row = {}): Row => ({
  id,
  user_id: 'me',
  name: id,
  created_at: T0,
  updated_at: T0,
  ...extra,
})
const cloudInteraction = (id: string, personId: string): Row => {
  const { name: _name, ...row } = cloudRow(id, { person_id: personId, date: '2026-01-01' })
  return row
}
const names = async () =>
  (await db.query<{ name: string }>('SELECT name FROM people WHERE deleted_at IS NULL ORDER BY name'))
    .map((row) => row.name)
const queued = async () => (await listSyncQueue()).map((item) => `${item.tableName}:${item.recordId}`)

interface DatabaseInternals {
  loadFromIndexedDB: (key: string) => Promise<Uint8Array | null>
  saveToIndexedDB: (data: Uint8Array, key: string) => Promise<void>
}
const internals = db as unknown as DatabaseInternals
let saves = 0

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await db.detachUser()
  storage.clear()
  storage.set('pack_sync_mode', 'cloud')
  Object.assign(cloud, {
    tables: {},
    signedIn: true,
    rowCap: 1000,
    beforeUpsert: null,
    afterSelect: null,
  })
  internals.loadFromIndexedDB = async () => null
  internals.saveToIndexedDB = async () => {
    saves++
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  await db.attachUser('me')
})

describe('uploads', () => {
  it('keeps an edit made while the same record is uploading', async () => {
    const person = await createPerson({ name: 'Before' })
    cloud.beforeUpsert = async () => {
      await updatePerson(person.id, { name: 'After' })
    }
    await pushSyncQueue('me')
    expect(await queued()).toContain(`people:${person.id}`)

    await pushSyncQueue('me')
    expect(cloud.tables.people[0].name).toBe('After')
    expect(await queued()).toEqual([])
  })

  it('queues changes made while a download is running', async () => {
    cloud.tables.people = Array.from({ length: 500 }, (_, i) => cloudRow(`p${i}`))
    const pull = pullRemoteChanges('me')
    const created = Promise.all(['A', 'B', 'C'].map((name) => createPerson({ name })))
    await pull
    await created
    expect((await queued()).filter((key) => key.startsWith('people:'))).toHaveLength(3)
  })

  it('queues changes made while sync is switched off', async () => {
    storage.set('pack_sync_mode', 'local')
    const person = await createPerson({ name: 'Offline' })
    expect(await queued()).toContain(`people:${person.id}`)
  })

  it('does not let a download overwrite an edit waiting to upload', async () => {
    cloud.tables.people = [cloudRow('p1', { name: 'Old' })]
    await pullRemoteChanges('me')
    await updatePerson('p1', { name: 'Mine' })
    cloud.tables.people[0].name = 'Theirs'
    cloud.tables.people[0].updated_at = '2099-01-01T00:00:00Z'
    await runInitialCloudSync('me')
    expect(await names()).toEqual(['Mine'])
    expect(cloud.tables.people[0].name).toBe('Mine')
  })
})

describe('downloads', () => {
  it('downloads past the row cap, including tag links', async () => {
    cloud.rowCap = 100
    cloud.tables.people = Array.from({ length: 1050 }, (_, i) => cloudRow(`p${i}`))
    cloud.tables.tags = ['t1', 't2', 't3'].map((id) => cloudRow(id))
    cloud.tables.person_tags = cloud.tables.people
      .slice(0, 80)
      .flatMap((p) => ['t1', 't2', 't3'].map((t) => ({ user_id: 'me', person_id: p.id, tag_id: t })))
    await pullRemoteChanges('me')
    expect(await names()).toHaveLength(1050)
    expect(await db.query('SELECT * FROM person_tags')).toHaveLength(240)
  })

  it('merges a company and tag created separately on two devices', async () => {
    const person = await createPerson({ name: 'Ada', company: 'Acme', tags: ['vip'] })
    cloud.tables.companies = [cloudRow('cloud-acme', { name: 'Acme' })]
    cloud.tables.tags = [cloudRow('cloud-vip', { name: 'vip' })]
    cloud.tables.people = [cloudRow('p9')]

    await runFullSync('me')
    await runFullSync('me')

    expect(await db.query('SELECT id FROM companies')).toEqual([{ id: 'cloud-acme' }])
    expect(await db.query('SELECT id FROM tags')).toEqual([{ id: 'cloud-vip' }])
    expect((await getPersonById(person.id))?.tags).toEqual(['vip'])
    expect(await names()).toEqual(['Ada', 'p9'])
    const uploaded = cloud.tables.people.find((row) => row.id === person.id)
    expect(uploaded?.company_id).toBe('cloud-acme')
    expect(cloud.tables.person_tags.map((row) => row.tag_id)).toEqual(['cloud-vip'])
    expect(await queued()).toEqual([])
  })

  it('stores the remaining rows when one is unusable, and reports it', async () => {
    cloud.tables.people = [cloudRow('bad', { name: null }), cloudRow('good')]
    await expect(runFullSync('me')).rejects.toThrow('1 downloaded records')
    expect(await names()).toEqual(['good'])
  })

  it('does not rewrite the database for reads or unchanged downloads', async () => {
    cloud.tables.people = Array.from({ length: 300 }, (_, i) => cloudRow(`p${i}`, { is_favorite: true }))
    await pullRemoteChanges('me')
    const before = saves
    await names()
    await pullRemoteChanges('me')
    expect(saves).toBe(before)
  })
})

describe('deletions', () => {
  beforeEach(async () => {
    cloud.tables.people = [cloudRow('p1'), cloudRow('p2')]
    cloud.tables.tags = [cloudRow('t1')]
    cloud.tables.interactions = [cloudInteraction('i1', 'p1'), cloudInteraction('i2', 'p2')]
    cloud.tables.person_tags = [{ user_id: 'me', person_id: 'p1', tag_id: 't1' }]
    await runInitialCloudSync('me')
  })
  const interactions = async () =>
    (await db.query<{ id: string }>('SELECT id FROM interactions ORDER BY id')).map((row) => row.id)

  it('removes interactions and tags that were deleted on another device', async () => {
    cloud.tables.interactions = [cloudInteraction('i2', 'p2')]
    cloud.tables.person_tags = []
    await runFullSync('me')
    expect(await interactions()).toEqual(['i2'])
    expect(await db.query('SELECT * FROM person_tags')).toEqual([])
  })

  it('keeps new local interactions that are not uploaded yet', async () => {
    const created = await createInteraction({ personId: 'p1', date: '2026-02-02' })
    await pullRemoteChanges('me')
    expect(await interactions()).toContain(created.id)
  })

  it('keeps everything when the session expires mid-sync', async () => {
    cloud.afterSelect = async (table) => {
      if (table === 'people') cloud.signedIn = false
    }
    await pullRemoteChanges('me')
    expect(await interactions()).toEqual(['i1', 'i2'])
  })

  it('keeps everything when the cloud looks empty', async () => {
    cloud.tables = {}
    await pullRemoteChanges('me')
    expect(await interactions()).toEqual(['i1', 'i2'])
  })

  it('does not bring back an interaction deleted here', async () => {
    await deleteInteraction('i1')
    await runInitialCloudSync('me')
    expect(await interactions()).toEqual(['i2'])
    expect(cloud.tables.interactions.map((row) => row.id)).toEqual(['i2'])
  })

  it("deletes a deleted person's interactions from the cloud", async () => {
    await deletePerson('p1')
    await runFullSync('me')
    expect(cloud.tables.interactions.map((row) => row.id)).toEqual(['i2'])
    expect(cloud.tables.people.find((row) => row.id === 'p1')?.deleted_at).toBeTruthy()
  })

  it('uploads interactions moved by a merge', async () => {
    await mergePeople('p2', 'p1')
    await runFullSync('me')
    expect(cloud.tables.interactions.map((row) => row.person_id)).toEqual(['p2', 'p2'])
    expect(await db.query("SELECT id FROM interactions WHERE person_id = 'p2'")).toHaveLength(2)
  })
})

describe('records stranded by the old version', () => {
  const strand = async (id: string) => {
    await db.transaction((tx) =>
      tx.run('INSERT INTO people (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)', [
        id,
        id,
        T0,
        '2026-02-01T00:00:00.000Z',
      ]),
    )
  }

  it('uploads missing records and newer edits once', async () => {
    cloud.tables.people = [cloudRow('shared', { name: 'stale' })]
    await strand('shared')
    await strand('stranded')
    await runInitialCloudSync('me')
    expect(cloud.tables.people.map((row) => row.name).sort()).toEqual(['shared', 'stranded'])
  })

  it('does not upload automatically into an unrelated account, but does on request', async () => {
    cloud.tables.people = [cloudRow('someone-else')]
    await strand('mine')
    await runInitialCloudSync('me')
    expect(cloud.tables.people).toHaveLength(1)
    expect(await uploadLocalDatabaseToCloud('me')).toBe(1)
    expect(cloud.tables.people).toHaveLength(2)
  })
})

describe('backup import', () => {
  it('changes nothing when the file is bad', async () => {
    await createPerson({ name: 'Keep' })
    const before = await exportToJSON()
    const people = [cloudRow('ok'), { id: 'no-name' }]
    await expect(importFromJSON(JSON.stringify({ data: { people } }))).rejects.toThrow()
    expect(JSON.parse(await exportToJSON()).data).toEqual(JSON.parse(before).data)
  })

  it('round-trips a backup, keeps newer records, and undoes a synced deletion', async () => {
    const ada = await createPerson({
      name: 'Ada',
      company: 'Acme',
      tags: ['vip'],
      whereMetLatitude: 45.5,
      whereMetLongitude: -111,
      whereMetIsApproximate: true,
    })
    await createInteraction({ personId: ada.id, date: '2026-02-02', event: 'Expo' })
    await runFullSync('me')
    const backup = await exportToJSON()

    await deletePerson(ada.id)
    await createPerson({ name: 'Later' })
    await runFullSync('me')
    expect(await names()).toEqual(['Later'])

    await importFromJSON(backup)
    await runFullSync('me')
    await runFullSync('me')

    expect(await names()).toEqual(['Ada', 'Later'])
    const restored = await getPersonById(ada.id)
    expect(restored).toMatchObject({ company: 'Acme', tags: ['vip'], whereMetLatitude: 45.5 })
    expect(await db.query('SELECT event FROM interactions')).toEqual([{ event: 'Expo' }])
    expect(cloud.tables.people.find((row) => row.id === ada.id)?.deleted_at).toBeNull()
  })
})

describe('local storage', () => {
  it('refuses to open, and never overwrites, a Pack it could not read', async () => {
    await db.detachUser()
    internals.loadFromIndexedDB = async () => {
      throw new Error('read failed')
    }
    const before = saves
    await expect(db.attachUser('me')).rejects.toThrow('read failed')
    expect(saves).toBe(before)
  })

  it('survives a reload', async () => {
    let saved: Uint8Array | null = null
    internals.saveToIndexedDB = async (data) => void (saved = data)
    internals.loadFromIndexedDB = async () => saved
    const person = await createPerson({ name: 'Ada' })
    await db.detachUser()
    await db.attachUser('me')
    expect(await names()).toEqual(['Ada'])
    expect(await queued()).toEqual([`people:${person.id}`])
  })
})
