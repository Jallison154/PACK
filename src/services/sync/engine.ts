import { db, type DbTransaction } from '../../db/database'
import { getSupabase } from '../../lib/supabase'
import { isCloudSyncAvailable } from '../../lib/env'
import {
  cloudTableForSync,
  localPersonToCloud,
  localPlaceToCloud,
  withUserId,
} from './mappers'
import { isSoftDeleteTable, parseMissingCloudColumn, sanitizeCloudRow } from './cloudSchema'
import {
  RESTORE_FLAG,
  completeSyncQueueItem,
  enqueueSyncChange,
  listSyncQueue,
  loadRowPayload,
  markSyncQueueAttempt,
} from './queue'
import {
  LOCAL_COLUMNS,
  adoptCloudId,
  enqueueCurrentRow,
  forgetRecord,
  hasPendingChange,
  hasUniqueName,
  listKnownRecords,
  markKnown,
  personTagKey,
} from './localRecords'
import { fetchAllRows } from './fetchAll'
import { SYNC_STORAGE_KEYS, type SyncStatus } from './types'
import {
  formatSyncError,
  recordSyncError,
  recordSyncSuccess,
} from './diagnostics'
import { logSyncCreate, logSyncDelete, logSyncUpdate } from '../../utils/personLog'
import { classifySyncError, logSupabaseError } from './errors'
import { notifyDataChanged } from './dataEvents'

export type SyncTableName =
  | 'households'
  | 'companies'
  | 'places'
  | 'tags'
  | 'people'
  | 'interactions'
  | 'person_tags'

const SYNC_TABLES: SyncTableName[] = [
  'households',
  'companies',
  'places',
  'tags',
  'people',
  'interactions',
  'person_tags',
]

let syncTail: Promise<unknown> = Promise.resolve()

/** One sync at a time: an upload landing mid-download would look like a deletion. */
function withSyncLock<T>(fn: () => Promise<T>): Promise<T> {
  const result = syncTail.then(fn)
  syncTail = result.catch(() => undefined)
  return result
}

function rowToUpsertPayload(
  userId: string,
  table: string,
  row: Record<string, unknown>,
): Record<string, unknown> {
  if (table === 'person_tags') {
    return sanitizeCloudRow('person_tags', {
      user_id: userId,
      person_id: row.person_id,
      tag_id: row.tag_id,
      id: row.id ?? `${row.person_id}:${row.tag_id}`,
      created_at: row.created_at ?? new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
  }
  if (table === 'people' || table === 'places') {
    const payload =
      table === 'people' ? localPersonToCloud(userId, row) : localPlaceToCloud(userId, row)
    // Null deleted_at is normally left out; a restored record must clear it.
    return row[RESTORE_FLAG] && !row.deleted_at ? { ...payload, deleted_at: null } : payload
  }
  return withUserId(userId, row, table)
}

export function upsertConflictKey(table: string): string {
  return table === 'person_tags' ? 'user_id,person_id,tag_id' : 'id'
}

function logPushError(
  error: unknown,
  table: string,
  recordId: string,
  userId: string,
  operation: string,
): void {
  logSupabaseError({
    operation: `push ${operation}`,
    table,
    recordId,
    userId,
    ...extractErrorFields(error),
  })
  recordSyncError(error, `push ${table}.${recordId}`)
}

function extractErrorFields(error: unknown) {
  if (typeof error === 'object' && error !== null) {
    const e = error as Record<string, unknown>
    return {
      code: e.code != null ? String(e.code) : undefined,
      message: e.message != null ? String(e.message) : undefined,
      details: e.details != null ? String(e.details) : undefined,
      hint: e.hint != null ? String(e.hint) : undefined,
    }
  }
  return { message: String(error) }
}

/**
 * Upsert and, on PGRST204 missing-column errors, strip the column and retry.
 * Lets sync keep working when remote migrations (006/007) lag behind the client.
 */
async function upsertCloudRow(
  table: string,
  payload: Record<string, unknown> | Record<string, unknown>[],
  onConflict: string,
): Promise<void> {
  const supabase = getSupabase()
  if (!supabase) throw new Error('Cloud sync is not configured')

  const isBatch = Array.isArray(payload)
  let current: Record<string, unknown> | Record<string, unknown>[] = payload

  for (let attempt = 0; attempt < 10; attempt++) {
    const { error } = await supabase.from(table).upsert(current, { onConflict })
    if (!error) return

    const missing = parseMissingCloudColumn(error)
    if (!missing) throw error

    if (isBatch) {
      const rows = current as Record<string, unknown>[]
      if (!rows.some((row) => missing in row)) throw error
      current = rows.map((row) => {
        if (!(missing in row)) return row
        const next = { ...row }
        delete next[missing]
        return next
      })
    } else {
      const row = current as Record<string, unknown>
      if (!(missing in row)) throw error
      const next = { ...row }
      delete next[missing]
      current = next
    }

    console.warn(
      `[Pack Sync] Remote schema missing ${table}.${missing} — stripped and retrying. Apply supabase/migrations 006 + 007.`,
    )
  }

  throw new Error(`Remote schema for ${table} is missing too many columns`)
}

async function softDeleteRemoteRow(
  userId: string,
  table: 'people' | 'places',
  recordId: string,
): Promise<void> {
  const supabase = getSupabase()
  if (!supabase) return

  const now = new Date().toISOString()
  const { error } = await supabase
    .from(table)
    .update(sanitizeCloudRow(table, { deleted_at: now, updated_at: now }))
    .eq('user_id', userId)
    .eq('id', recordId)

  if (error) throw error
}

/** Returns the keys of the tag links now in the cloud for this person. */
async function pushPersonTagsForPerson(userId: string, personId: string): Promise<string[]> {
  const supabase = getSupabase()
  if (!supabase) return []

  const localTags = await db.query<{ person_id: string; tag_id: string }>(
    'SELECT person_id, tag_id FROM person_tags WHERE person_id = ?',
    [personId],
  )

  const { error: deleteError } = await supabase
    .from('person_tags')
    .delete()
    .eq('user_id', userId)
    .eq('person_id', personId)

  if (deleteError) throw deleteError

  if (localTags.length === 0) return []

  const now = new Date().toISOString()
  const payload = localTags.map((row) =>
    sanitizeCloudRow('person_tags', {
      user_id: userId,
      person_id: row.person_id,
      tag_id: row.tag_id,
      id: `${row.person_id}:${row.tag_id}`,
      created_at: now,
      updated_at: now,
    }),
  )

  await upsertCloudRow('person_tags', payload, upsertConflictKey('person_tags'))
  return localTags.map((row) => personTagKey(row.person_id, row.tag_id))
}

export async function enqueuePersonTagsCloudSync(personId: string): Promise<void> {
  await enqueueSyncChange('person_tags', personId, 'update', {
    person_id: personId,
    sync_all_tags: true,
  })
}

async function pushQueue(userId: string): Promise<number> {
  const supabase = getSupabase()
  if (!supabase) return 0

  const queue = await listSyncQueue()
  let pushed = 0
  let firstError: unknown = null

  for (const item of queue) {
    const cloudTable = cloudTableForSync(item.tableName)
    if (!cloudTable) {
      await completeSyncQueueItem(item)
      continue
    }

    try {
      const known: { add: string[]; remove: string[] } = { add: [], remove: [] }

      if (item.operation === 'delete') {
        if (item.tableName === 'person_tags') {
          const { error } = await supabase
            .from('person_tags')
            .delete()
            .eq('user_id', userId)
            .eq('person_id', item.recordId)
          if (error) throw error
        } else if (isSoftDeleteTable(item.tableName)) {
          await softDeleteRemoteRow(userId, item.tableName, item.recordId)
        } else {
          const { error } = await supabase
            .from(cloudTable)
            .delete()
            .eq('user_id', userId)
            .eq('id', item.recordId)
          if (error) throw error
        }
        if (item.tableName === 'person_tags') {
          known.remove = [...(await listKnownRecords(db, 'person_tags'))].filter((key) =>
            key.startsWith(`${item.recordId}:`),
          )
        } else {
          known.remove = [item.recordId]
        }
        logSyncDelete(item.tableName, item.recordId, 'pushed')
      } else if (item.tableName === 'person_tags') {
        const payload = JSON.parse(item.payload) as Record<string, unknown>
        if (payload.sync_all_tags) {
          known.add = await pushPersonTagsForPerson(userId, item.recordId)
          logSyncUpdate(item.tableName, item.recordId, 'pushed-tags')
        } else {
          const row =
            Object.keys(payload).length > 1
              ? payload
              : ((await loadRowPayload(item.tableName, item.recordId)) ?? payload)
          const upsert = rowToUpsertPayload(userId, item.tableName, row)
          await upsertCloudRow('person_tags', upsert, upsertConflictKey('person_tags'))
          known.add = [personTagKey(upsert.person_id, upsert.tag_id)]
          logSyncUpdate(item.tableName, item.recordId, 'pushed')
        }
      } else {
        const payload = JSON.parse(item.payload) as Record<string, unknown>
        const row =
          Object.keys(payload).length > 1 && !payload.sync_all_tags
            ? payload
            : ((await loadRowPayload(item.tableName, item.recordId)) ?? payload)

        const upsert = rowToUpsertPayload(userId, item.tableName, row)

        if (!upsert.id || typeof upsert.id !== 'string') {
          throw new Error(`Missing record id for ${item.tableName}.${item.recordId}`)
        }

        await upsertCloudRow(cloudTable, upsert, upsertConflictKey(item.tableName))
        known.add = [upsert.id]

        if (item.operation === 'insert') {
          logSyncCreate(item.tableName, item.recordId, 'pushed')
        } else {
          logSyncUpdate(item.tableName, item.recordId, 'pushed')
        }
      }

      await completeSyncQueueItem(item, known)
      pushed++
    } catch (error) {
      firstError ??= error
      logPushError(error, item.tableName, item.recordId, userId, item.operation)
      await markSyncQueueAttempt(item.id)
    }
  }

  if (firstError) {
    throw new Error(`Some local changes did not sync: ${classifySyncError(firstError)}`)
  }

  return pushed
}

export async function pushSyncQueue(userId: string): Promise<number> {
  return withSyncLock(() => pushQueue(userId))
}

function timeOf(value: unknown): number {
  const time = Date.parse(String(value ?? ''))
  return Number.isNaN(time) ? 0 : time
}

/** Merge one cloud row into the local database. Never queues an upload of that row. */
export async function applyRemoteRow(
  tx: DbTransaction,
  table: SyncTableName,
  row: Record<string, unknown>,
): Promise<void> {
  if (table === 'person_tags') {
    const personId = String(row.person_id)
    await markKnown(tx, table, personTagKey(row.person_id, row.tag_id))
    if (await hasPendingChange(tx, table, personId)) return
    const existing = await tx.query(
      'SELECT person_id FROM person_tags WHERE person_id = ? AND tag_id = ?',
      [row.person_id, row.tag_id],
    )
    if (existing.length > 0) return
    await tx.run('INSERT INTO person_tags (person_id, tag_id) VALUES (?, ?)', [
      row.person_id,
      row.tag_id,
    ])
    return
  }

  const recordId = row.id
  if (typeof recordId !== 'string' || !recordId) return

  await markKnown(tx, table, recordId)
  if (await hasPendingChange(tx, table, recordId)) return

  const local: Record<string, unknown> = {}
  for (const column of LOCAL_COLUMNS[table]) {
    if (!(column in row)) continue
    const value = row[column] ?? null
    local[column] = typeof value === 'boolean' ? Number(value) : value
  }

  if (hasUniqueName(table)) {
    const clash = await tx.query<{ id: string }>(
      `SELECT id FROM ${table} WHERE name = ? AND id <> ?`,
      [local.name, recordId],
    )
    if (clash[0]) await adoptCloudId(tx, table, clash[0].id, recordId)
  }

  const [existing] = await tx.query(`SELECT * FROM ${table} WHERE id = ?`, [recordId])

  if (!existing) {
    const columns = Object.keys(local)
    await tx.run(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      columns.map((column) => local[column]),
    )
    return
  }

  const localTime = timeOf(existing.updated_at ?? existing.created_at)
  const cloudTime = timeOf(local.updated_at ?? row.updated_at ?? local.created_at)
  if (localTime > cloudTime) return

  // Skip unchanged rows, so a routine sync does not rewrite the whole database.
  const changed = Object.keys(local).filter(
    (column) => column !== 'created_at' && local[column] !== (existing[column] ?? null),
  )
  if (changed.length === 0) return

  await tx.run(
    `UPDATE ${table} SET ${changed.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`,
    [...changed.map((column) => local[column]), recordId],
  )
}

export interface PullRemoteResult {
  merged: number
  peopleDownloaded: number
  /** Rows that could not be stored; the rest of the download still applies. */
  failed: number
}

interface PullOptions {
  /** Also queue local records the cloud has never seen. */
  uploadUnsynced?: boolean
}

const REPAIR_KEY = 'unsynced_repair_v1'
const APPLY_CHUNK_SIZE = 200

function assertSameUser(userId: string): void {
  if (db.getActiveUserId() !== userId) {
    throw new Error('Signed-in user changed during sync.')
  }
}

/**
 * Queue records that never reached the cloud: ones it does not have, and local
 * versions newer than its copy. Runs before cloud rows are applied over them.
 */
async function queueUnsyncedRecords(
  tx: DbTransaction,
  table: SyncTableName,
  cloudRows: Record<string, unknown>[],
  known: Set<string>,
): Promise<void> {
  if (table === 'person_tags') {
    const cloudKeys = new Set(cloudRows.map((row) => personTagKey(row.person_id, row.tag_id)))
    const links = await tx.query<{ person_id: string; tag_id: string }>(
      `SELECT pt.person_id, pt.tag_id FROM person_tags pt
       JOIN people p ON p.id = pt.person_id AND p.deleted_at IS NULL`,
    )
    const people = new Set(
      links
        .filter((link) => {
          const key = personTagKey(link.person_id, link.tag_id)
          return !cloudKeys.has(key) && !known.has(key)
        })
        .map((link) => link.person_id),
    )
    for (const personId of people) {
      // Uploading replaces the person's whole tag set, so merge the cloud's tags first.
      if (await hasPendingChange(tx, table, personId)) continue
      for (const row of cloudRows) {
        if (row.person_id === personId) await applyRemoteRow(tx, table, row)
      }
      await enqueueCurrentRow(tx, table, personId)
    }
    return
  }

  const cloudById = new Map(cloudRows.map((row) => [String(row.id), row]))
  const cloudNames = new Set(cloudRows.map((row) => row.name))
  const localRows = await tx.query(
    table === 'interactions'
      ? `SELECT i.* FROM interactions i
         JOIN people p ON p.id = i.person_id AND p.deleted_at IS NULL`
      : `SELECT * FROM ${table}`,
  )

  for (const row of localRows) {
    const id = String(row.id)
    const cloudRow = cloudById.get(id)
    if (cloudRow) {
      if (!row.updated_at || timeOf(row.updated_at) <= timeOf(cloudRow.updated_at)) continue
    } else {
      if (known.has(id)) continue
      // applyRemoteRow switches these to the cloud's id instead.
      if (hasUniqueName(table) && cloudNames.has(row.name)) continue
      if (row.deleted_at) continue
    }
    if (await hasPendingChange(tx, table, id)) continue
    await enqueueCurrentRow(tx, table, id)
  }
}

/** Remove local copies of records that used to be in the cloud and no longer are. */
async function removeDeletedElsewhere(
  tx: DbTransaction,
  table: 'interactions' | 'person_tags',
  cloudRows: Record<string, unknown>[],
  knownBeforeDownload: Set<string>,
): Promise<number> {
  const cloudKeys = new Set(
    cloudRows.map((row) =>
      table === 'person_tags' ? personTagKey(row.person_id, row.tag_id) : String(row.id),
    ),
  )
  let removed = 0

  for (const key of knownBeforeDownload) {
    if (cloudKeys.has(key)) continue

    if (table === 'person_tags') {
      const [link] = await tx.query<{ person_id: string; tag_id: string }>(
        `SELECT person_id, tag_id FROM person_tags WHERE person_id || ':' || tag_id = ?`,
        [key],
      )
      if (link) {
        if (await hasPendingChange(tx, table, link.person_id)) continue
        await tx.run('DELETE FROM person_tags WHERE person_id = ? AND tag_id = ?', [
          link.person_id,
          link.tag_id,
        ])
        removed++
      }
    } else {
      if (await hasPendingChange(tx, table, key)) continue
      removed += await tx.run('DELETE FROM interactions WHERE id = ?', [key])
    }
    await forgetRecord(tx, table, key)
  }

  return removed
}

/** An expired session reads as an empty cloud, which must not look like mass deletion. */
async function isSessionActiveFor(userId: string): Promise<boolean> {
  const supabase = getSupabase()
  if (!supabase) return false
  const { data, error } = await supabase.auth.getUser()
  return !error && data.user?.id === userId
}

async function pullAll(userId: string, options: PullOptions = {}): Promise<PullRemoteResult> {
  const supabase = getSupabase()
  if (!supabase) return { merged: 0, peopleDownloaded: 0, failed: 0 }
  assertSameUser(userId)

  // Read before downloading: records added meanwhile must not look deleted.
  const known = new Map<SyncTableName, Set<string>>()
  for (const table of SYNC_TABLES) known.set(table, await listKnownRecords(db, table))

  const cloud = new Map<SyncTableName, Record<string, unknown>[]>()
  for (const table of SYNC_TABLES) {
    try {
      cloud.set(table, await fetchAllRows(supabase, table, userId))
    } catch (error) {
      logSupabaseError({ operation: 'pull', table, userId, ...extractErrorFields(error) })
      throw error
    }
  }

  const repairDone =
    (await db.query('SELECT value FROM sync_meta WHERE key = ?', [REPAIR_KEY])).length > 0

  if (options.uploadUnsynced || !repairDone) {
    await db.transaction(async (tx) => {
      assertSameUser(userId)
      // Automatic repair only runs when this database clearly belongs to the account.
      const localPeople = await tx.query<{ id: string }>('SELECT id FROM people')
      const cloudPeople = new Set(cloud.get('people')!.map((row) => row.id))
      const sharesPeople = localPeople.some((person) => cloudPeople.has(person.id))
      if (options.uploadUnsynced || sharesPeople) {
        for (const table of SYNC_TABLES) {
          await queueUnsyncedRecords(tx, table, cloud.get(table)!, known.get(table)!)
        }
      }
      await tx.run('INSERT OR REPLACE INTO sync_meta (key, value) VALUES (?, ?)', [
        REPAIR_KEY,
        new Date().toISOString(),
      ])
    })
  }

  let merged = 0
  let failed = 0
  for (const table of SYNC_TABLES) {
    const rows = cloud.get(table)!
    for (let start = 0; start < rows.length; start += APPLY_CHUNK_SIZE) {
      await db.transaction(async (tx) => {
        assertSameUser(userId)
        for (const row of rows.slice(start, start + APPLY_CHUNK_SIZE)) {
          try {
            await applyRemoteRow(tx, table, row)
            merged++
          } catch (error) {
            failed++
            logSupabaseError({
              operation: 'apply download',
              table,
              recordId: String(row.id ?? ''),
              userId,
              ...extractErrorFields(error),
            })
          }
        }
      })
    }
  }

  const peopleDownloaded = cloud.get('people')!.length
  const looksEmptied = peopleDownloaded === 0 && known.get('people')!.size > 0
  if (!looksEmptied && (await isSessionActiveFor(userId))) {
    await db.transaction(async (tx) => {
      assertSameUser(userId)
      for (const table of ['interactions', 'person_tags'] as const) {
        await removeDeletedElsewhere(tx, table, cloud.get(table)!, known.get(table)!)
      }
    })
  }

  notifyDataChanged('sync', [...SYNC_TABLES])
  localStorage.setItem(SYNC_STORAGE_KEYS.initialCloudDownloadAt, new Date().toISOString())
  localStorage.setItem(SYNC_STORAGE_KEYS.initialCloudPeopleDownloaded, String(peopleDownloaded))
  return { merged, peopleDownloaded, failed }
}

function assertAllApplied(result: PullRemoteResult): void {
  if (result.failed > 0) {
    throw new Error(`${result.failed} downloaded records could not be saved on this device`)
  }
}

export async function pullRemoteChanges(userId: string): Promise<PullRemoteResult> {
  return withSyncLock(() => pullAll(userId))
}

export async function pullCloudDataOnly(userId: string): Promise<PullRemoteResult> {
  const result = await pullRemoteChanges(userId)
  assertAllApplied(result)
  return result
}

export async function runFullSync(userId: string): Promise<{ pushed: number; pulled: number }> {
  if (!navigator.onLine) throw new Error('Network offline')
  return withSyncLock(async () => {
    let pushed = 0
    let pushFailed = false
    try {
      pushed = await pushQueue(userId)
    } catch {
      pushFailed = true
    }
    const result = await pullAll(userId)
    // Downloading resolves duplicate names, so a failed upload gets one more try.
    if (pushFailed) pushed += await pushQueue(userId)
    assertAllApplied(result)
    recordSyncSuccess()
    return { pushed, pulled: result.merged }
  })
}

export async function runInitialCloudSync(userId: string): Promise<{
  pushed: number
  pulled: number
  peopleDownloaded: number
}> {
  if (!navigator.onLine) throw new Error('Network offline')
  return withSyncLock(async () => {
    const result = await pullAll(userId)
    const pushed = await pushQueue(userId)
    assertAllApplied(result)
    recordSyncSuccess()
    return { pushed, pulled: result.merged, peopleDownloaded: result.peopleDownloaded }
  })
}

export function getLastSyncTime(): string | null {
  return localStorage.getItem(SYNC_STORAGE_KEYS.lastSyncSuccessAt)
}

export function getSyncStatusLabel(
  status: SyncStatus,
  lastSync: string | null,
  isLoggedIn: boolean,
): string {
  if (!isCloudSyncAvailable()) return 'Cloud sync not configured'
  if (!isLoggedIn) return 'Local only — sign in to sync'
  switch (status) {
    case 'starting':
      return 'Syncing…'
    case 'restoring_session':
      return 'Restoring session…'
    case 'downloading':
      return 'Downloading your Pack…'
    case 'uploading':
      return 'Uploading changes…'
    case 'offline':
      return 'Offline — changes queued'
    case 'saved_locally':
      return 'Saved locally. Pack Sync will retry.'
    case 'error':
      return 'Saved locally. Pack Sync will retry.'
    case 'disabled':
      return 'Local only'
    default:
      return lastSync ? `Up to date ${new Date(lastSync).toLocaleString()}` : 'Starting'
  }
}

/** Upload everything on this device that the cloud does not have yet. */
export async function uploadLocalDatabaseToCloud(userId: string): Promise<number> {
  if (!getSupabase()) throw new Error('Cloud sync is not configured')

  const uploaded = await withSyncLock(async () => {
    const result = await pullAll(userId, { uploadUnsynced: true })
    const pushed = await pushQueue(userId)
    assertAllApplied(result)
    return pushed
  })

  localStorage.setItem(SYNC_STORAGE_KEYS.migrationDone, 'true')
  recordSyncSuccess()
  notifyDataChanged('sync')
  return uploaded
}

export async function deleteCloudAccountData(userId: string): Promise<void> {
  return withSyncLock(() => deleteCloudRows(userId))
}

async function deleteCloudRows(userId: string): Promise<void> {
  const supabase = getSupabase()
  if (!supabase) return

  const tables = [
    'interactions',
    'person_tags',
    'people',
    'tags',
    'places',
    'companies',
    'households',
    'user_settings',
    'backups',
    'profiles',
  ] as const

  for (const table of tables) {
    const query = supabase.from(table).delete()
    const { error } =
      table === 'profiles' ? await query.eq('id', userId) : await query.eq('user_id', userId)
    if (error) {
      logSupabaseError({
        operation: 'delete account',
        table,
        userId,
        ...extractErrorFields(error),
      })
      throw error
    }
  }
}

export { formatSyncError }
