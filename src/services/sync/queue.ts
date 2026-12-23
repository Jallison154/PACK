import { db, type DbTransaction } from '../../db/database'
import type { SyncOperation, SyncQueueItem, SyncTable } from './types'
import { logSyncCreate, logSyncDelete, logSyncUpdate } from '../../utils/personLog'
import { scheduleDebouncedSync } from './debouncedSync'

let syncTrigger: (() => void | Promise<void>) | null = null

export function registerSyncTrigger(trigger: () => void | Promise<void>): void {
  syncTrigger = trigger
}

export function unregisterSyncTrigger(): void {
  syncTrigger = null
}

export function requestSyncAfterChange(): void {
  if (!syncTrigger) return
  scheduleDebouncedSync(syncTrigger)
}

const SYNC_TABLES: SyncTable[] = [
  'people',
  'places',
  'companies',
  'households',
  'interactions',
  'tags',
  'person_tags',
]

export function isSyncableTable(name: string): name is SyncTable {
  return SYNC_TABLES.includes(name as SyncTable)
}

function queueIdFor(tableName: SyncTable, recordId: string): string {
  return `${tableName}:${recordId}`
}

let lastQueueStamp = 0

/** Strictly increasing, so each queued version of a record can be told apart. */
function nextQueueStamp(): string {
  lastQueueStamp = Math.max(Date.now(), lastQueueStamp + 1)
  return new Date(lastQueueStamp).toISOString()
}

/** Marks a restored record, so its upload also clears a cloud-side deletion. */
export const RESTORE_FLAG = '__restore'

/**
 * Queue a change. Changes are recorded even while sync is switched off, so that
 * they upload when it is switched back on.
 */
export async function enqueueInTransaction(
  tx: DbTransaction,
  tableName: SyncTable,
  recordId: string,
  operation: SyncOperation,
  payload: Record<string, unknown>,
): Promise<void> {
  const queueId = queueIdFor(tableName, recordId)

  const [existing] = await tx.query<{ operation: string; payload: string }>(
    'SELECT operation, payload FROM sync_queue WHERE id = ?',
    [queueId],
  )
  let finalOperation = operation
  let finalPayload = payload
  if (existing?.operation === 'insert' && operation === 'update') {
    finalOperation = 'insert'
  } else if (existing?.operation === 'update' && operation === 'insert') {
    finalOperation = 'update'
  }
  if (
    existing &&
    operation !== 'delete' &&
    !payload.deleted_at &&
    (JSON.parse(existing.payload) as Record<string, unknown>)[RESTORE_FLAG]
  ) {
    finalPayload = { ...payload, [RESTORE_FLAG]: true }
  }

  await tx.run(
    `INSERT OR REPLACE INTO sync_queue (id, table_name, record_id, operation, payload, created_at, attempts)
     VALUES (?, ?, ?, ?, ?, ?, COALESCE((SELECT attempts FROM sync_queue WHERE id = ?), 0))`,
    [
      queueId,
      tableName,
      recordId,
      finalOperation,
      JSON.stringify(finalPayload),
      nextQueueStamp(),
      queueId,
    ],
  )

  if (finalOperation === 'delete') {
    logSyncDelete(tableName, recordId)
  } else if (finalOperation === 'insert') {
    logSyncCreate(tableName, recordId)
  } else {
    logSyncUpdate(tableName, recordId)
  }
}

export async function enqueueSyncChange(
  tableName: SyncTable,
  recordId: string,
  operation: SyncOperation,
  payload: Record<string, unknown>,
): Promise<void> {
  await db.transaction((tx) =>
    enqueueInTransaction(tx, tableName, recordId, operation, payload),
  )
  requestSyncAfterChange()
}

export async function listSyncQueue(): Promise<SyncQueueItem[]> {
  const rows = await db.query<{
    id: string
    table_name: string
    record_id: string
    operation: string
    payload: string
    created_at: string
    attempts: number
  }>('SELECT * FROM sync_queue ORDER BY created_at ASC')

  return rows.map((row) => ({
    id: row.id,
    tableName: row.table_name as SyncTable,
    recordId: row.record_id,
    operation: row.operation as SyncOperation,
    payload: row.payload,
    createdAt: row.created_at,
    attempts: row.attempts,
  }))
}

/**
 * Finish an uploaded item. Removes only the version that was uploaded: an edit
 * made during the upload has a newer stamp and stays queued.
 */
export async function completeSyncQueueItem(
  item: SyncQueueItem,
  known: { add?: string[]; remove?: string[] } = {},
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.run('DELETE FROM sync_queue WHERE id = ? AND created_at = ?', [
      item.id,
      item.createdAt,
    ])
    for (const recordId of known.remove ?? []) {
      await tx.run('DELETE FROM sync_known WHERE table_name = ? AND record_id = ?', [
        item.tableName,
        recordId,
      ])
    }
    for (const recordId of known.add ?? []) {
      await tx.run('INSERT OR IGNORE INTO sync_known (table_name, record_id) VALUES (?, ?)', [
        item.tableName,
        recordId,
      ])
    }
  })
}

export async function markSyncQueueAttempt(id: string): Promise<void> {
  await db.run('UPDATE sync_queue SET attempts = attempts + 1 WHERE id = ?', [id])
}

const WRITE_RE =
  /^(INSERT(?:\s+OR\s+(?:REPLACE|IGNORE))?\s+INTO|UPDATE|DELETE\s+FROM)\s+([a-z_]+)/i

export function parseWriteForSync(
  sql: string,
  params: unknown[],
): { table: SyncTable; operation: SyncOperation; recordId: string } | null {
  const trimmed = sql.trim()
  const match = trimmed.match(WRITE_RE)
  if (!match) return null

  const verb = match[1].toUpperCase()
  const table = match[2].toLowerCase()
  if (!isSyncableTable(table)) return null

  if (verb.startsWith('DELETE')) {
    const id = params[0]
    return typeof id === 'string'
      ? { table, operation: 'delete', recordId: id }
      : null
  }

  if (verb.startsWith('UPDATE')) {
    const id = params[params.length - 1]
    return typeof id === 'string'
      ? { table, operation: 'update', recordId: id }
      : null
  }

  const isInsertOrReplace = /INSERT\s+OR\s+REPLACE/i.test(trimmed)
  const isInsertOrIgnore = /INSERT\s+OR\s+IGNORE/i.test(trimmed)
  if (isInsertOrReplace) {
    const id = params[0]
    return typeof id === 'string'
      ? { table, operation: 'update', recordId: id }
      : null
  }

  if (isInsertOrIgnore) {
    return null
  }

  const id = params[0]
  return typeof id === 'string'
    ? { table, operation: 'insert', recordId: id }
    : null
}

export async function loadRowPayload(
  table: SyncTable,
  recordId: string,
  source: Pick<DbTransaction, 'query'> = db,
): Promise<Record<string, unknown> | null> {
  if (table === 'person_tags') {
    const rows = await source.query(
      'SELECT person_id, tag_id FROM person_tags WHERE person_id = ? OR tag_id = ? LIMIT 1',
      [recordId, recordId],
    )
    return (rows[0] as Record<string, unknown>) ?? null
  }

  const rows = await source.query(`SELECT * FROM ${table} WHERE id = ?`, [recordId])
  return (rows[0] as Record<string, unknown>) ?? null
}
