import type { DbTransaction } from '../../db/database'
import { enqueueInTransaction, loadRowPayload } from './queue'
import type { SyncTable } from './types'

/** Columns that sync writes locally. The backup importer uses the same lists. */
export const LOCAL_COLUMNS: Record<Exclude<SyncTable, 'person_tags'>, readonly string[]> = {
  households: ['id', 'name', 'address', 'shared_notes', 'pets', 'general_notes', 'created_at', 'sync_version'],
  companies: ['id', 'name', 'created_at', 'sync_version'],
  places: [
    'id',
    'name',
    'address',
    'city',
    'state',
    'latitude',
    'longitude',
    'category',
    'mapbox_id',
    'postal_code',
    'country',
    'poi_categories',
    'brand',
    'source',
    'feature_type',
    'notes',
    'is_favorite',
    'created_at',
    'updated_at',
    'sync_version',
    'deleted_at',
  ],
  tags: ['id', 'name', 'created_at', 'sync_version'],
  people: [
    'id',
    'name',
    'workspace',
    'phone',
    'email',
    'company',
    'company_id',
    'job_title',
    'where_met',
    'event',
    'city',
    'state',
    'location_id',
    'where_met_place_id',
    'where_met_latitude',
    'where_met_longitude',
    'where_met_location_source',
    'where_met_location_accuracy',
    'where_met_captured_at',
    'where_met_is_approximate',
    'where_met_area_label',
    'last_seen_place_id',
    'date_met',
    'notes',
    'relationship_type',
    'household_id',
    'home_address',
    'work_location',
    'last_seen_at',
    'last_seen_date',
    'last_interaction_notes',
    'profile_color',
    'is_favorite',
    'created_at',
    'updated_at',
    'sync_version',
    'deleted_at',
  ],
  interactions: [
    'id',
    'person_id',
    'date',
    'location',
    'place_id',
    'interaction_type',
    'notes',
    'next_follow_up',
    'event',
    'created_at',
    'updated_at',
    'sync_version',
  ],
}

/** Tables whose local `name` column is unique, so two devices can create clashing rows. */
export type UniqueNameTable = 'companies' | 'tags'

export function hasUniqueName(table: string): table is UniqueNameTable {
  return table === 'companies' || table === 'tags'
}

export function personTagKey(personId: unknown, tagId: unknown): string {
  return `${String(personId)}:${String(tagId)}`
}

/** Local edits not yet uploaded always win over downloads, or they would be lost. */
export async function hasPendingChange(
  tx: DbTransaction,
  table: SyncTable,
  recordId: string,
): Promise<boolean> {
  const rows = await tx.query('SELECT id FROM sync_queue WHERE table_name = ? AND record_id = ?', [
    table,
    recordId,
  ])
  return rows.length > 0
}

export async function listKnownRecords(
  tx: Pick<DbTransaction, 'query'>,
  table: SyncTable,
): Promise<Set<string>> {
  const rows = await tx.query<{ record_id: string }>(
    'SELECT record_id FROM sync_known WHERE table_name = ?',
    [table],
  )
  return new Set(rows.map((row) => row.record_id))
}

export async function markKnown(
  tx: DbTransaction,
  table: SyncTable,
  recordId: string,
): Promise<void> {
  const rows = await tx.query(
    'SELECT record_id FROM sync_known WHERE table_name = ? AND record_id = ?',
    [table, recordId],
  )
  if (rows.length > 0) return
  await tx.run('INSERT INTO sync_known (table_name, record_id) VALUES (?, ?)', [table, recordId])
}

export async function forgetRecord(
  tx: DbTransaction,
  table: SyncTable,
  recordId: string,
): Promise<void> {
  await tx.run('DELETE FROM sync_known WHERE table_name = ? AND record_id = ?', [table, recordId])
}

/** Queue the current local version of a record for upload. */
export async function enqueueCurrentRow(
  tx: DbTransaction,
  table: SyncTable,
  recordId: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  if (table === 'person_tags') {
    await enqueueInTransaction(tx, table, recordId, 'update', {
      person_id: recordId,
      sync_all_tags: true,
    })
    return
  }
  const row = await loadRowPayload(table, recordId, tx)
  if (row) await enqueueInTransaction(tx, table, recordId, 'update', { ...row, ...extra })
}

/**
 * Replace a local company or tag with the cloud's copy of the same name, moving
 * everything that pointed at the local id. The cloud id wins on every device, so
 * all devices end up agreeing.
 */
export async function adoptCloudId(
  tx: DbTransaction,
  table: UniqueNameTable,
  localId: string,
  cloudId: string,
): Promise<void> {
  if (table === 'companies') {
    const people = await tx.query<{ id: string }>('SELECT id FROM people WHERE company_id = ?', [
      localId,
    ])
    for (const { id } of people) {
      await tx.run('UPDATE people SET company_id = ? WHERE id = ?', [cloudId, id])
      await enqueueCurrentRow(tx, 'people', id)
    }
  } else {
    const people = await tx.query<{ person_id: string }>(
      'SELECT person_id FROM person_tags WHERE tag_id = ?',
      [localId],
    )
    for (const { person_id } of people) {
      await tx.run('INSERT OR IGNORE INTO person_tags (person_id, tag_id) VALUES (?, ?)', [
        person_id,
        cloudId,
      ])
      await tx.run('DELETE FROM person_tags WHERE person_id = ? AND tag_id = ?', [
        person_id,
        localId,
      ])
      await enqueueCurrentRow(tx, 'person_tags', person_id)
    }
  }

  await tx.run(`DELETE FROM ${table} WHERE id = ?`, [localId])
  await tx.run('DELETE FROM sync_queue WHERE table_name = ? AND record_id = ?', [table, localId])
  await forgetRecord(tx, table, localId)
}
