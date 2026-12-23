import { db } from '../db/database'
import type { PersonWithTags } from '../types'
import { LOCAL_COLUMNS, enqueueCurrentRow, hasUniqueName } from './sync/localRecords'
import { RESTORE_FLAG, requestSyncAfterChange } from './sync/queue'

export async function exportToJSON(): Promise<string> {
  const [people, interactions, places, locations, companies, tags, personTags, households] = await Promise.all([
    db.query('SELECT * FROM people'),
    db.query('SELECT * FROM interactions'),
    db.query('SELECT * FROM places'),
    db.query('SELECT * FROM locations'),
    db.query('SELECT * FROM companies'),
    db.query('SELECT * FROM tags'),
    db.query('SELECT * FROM person_tags'),
    db.query('SELECT * FROM households'),
  ])

  return JSON.stringify(
    {
      version: 2,
      exportedAt: new Date().toISOString(),
      data: { people, interactions, places, locations, companies, tags, personTags, households },
    },
    null,
    2,
  )
}

export async function exportToCSV(): Promise<string> {
  const people = await db.query('SELECT * FROM people WHERE deleted_at IS NULL')
  if (people.length === 0) return 'No data'

  const headers = [
    'name',
    'workspace',
    'phone',
    'email',
    'company',
    'job_title',
    'where_met',
    'event',
    'city',
    'state',
    'date_met',
    'last_seen_at',
    'last_seen_date',
    'notes',
    'relationship_type',
    'is_favorite',
  ]

  const escape = (val: unknown) => {
    const str = String(val ?? '')
    if (str.includes(',') || str.includes('"') || str.includes('\n')) {
      return `"${str.replace(/"/g, '""')}"`
    }
    return str
  }

  const rows = people.map((p: Record<string, unknown>) =>
    headers.map((h) => escape(p[h])).join(','),
  )

  return [headers.join(','), ...rows].join('\n')
}

export function downloadFile(content: string, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

type BackupRow = Record<string, unknown>

function backupRows(data: Record<string, unknown>, key: string): BackupRow[] {
  const rows = data[key] ?? []
  if (!Array.isArray(rows)) throw new Error(`Invalid backup format: ${key}`)
  return rows as BackupRow[]
}

function backupId(row: BackupRow, table: string): string {
  if (typeof row.id !== 'string' || !row.id) {
    throw new Error(`Invalid backup format: a record in ${table} has no id`)
  }
  return row.id
}

/**
 * Restore a JSON backup. Records in the backup replace the ones with the same id;
 * everything else on the device is kept. A bad file changes nothing.
 */
export async function importFromJSON(jsonStr: string): Promise<void> {
  const data = JSON.parse(jsonStr)?.data as Record<string, unknown> | undefined
  if (!data || typeof data !== 'object') throw new Error('Invalid backup format')

  await db.transaction(async (tx) => {
    // Backup id -> id already used on this device for the same company or tag name.
    const renamed = new Map<string, string>()

    const restore = async (table: keyof typeof LOCAL_COLUMNS, rows: BackupRow[]) => {
      for (const source of rows) {
        const id = backupId(source, table)

        if (hasUniqueName(table)) {
          const [sameName] = await tx.query<{ id: string }>(
            `SELECT id FROM ${table} WHERE name = ? AND id <> ?`,
            [source.name ?? null, id],
          )
          if (sameName) {
            renamed.set(id, sameName.id)
            continue
          }
        }

        const row = { ...source }
        if (table === 'people') {
          row.where_met_place_id ??= row.location_id
          row.company_id = renamed.get(String(row.company_id)) ?? row.company_id
        }
        if (table === 'people' || table === 'places' || table === 'interactions') {
          row.updated_at ??= row.created_at
        }

        const columns = LOCAL_COLUMNS[table].filter((column) => row[column] !== undefined)
        const values = columns.map((column) => row[column])
        const exists = await tx.query(`SELECT id FROM ${table} WHERE id = ?`, [id])
        if (exists.length > 0) {
          await tx.run(
            `UPDATE ${table} SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`,
            [...values, id],
          )
        } else {
          await tx.run(
            `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
            values,
          )
        }
        await enqueueCurrentRow(tx, table, id, { [RESTORE_FLAG]: true })
      }
    }

    await restore('households', backupRows(data, 'households'))
    await restore('companies', backupRows(data, 'companies'))
    await restore('places', backupRows(data, 'places'))
    await restore('tags', backupRows(data, 'tags'))
    await restore('people', backupRows(data, 'people'))
    await restore('interactions', backupRows(data, 'interactions'))

    for (const loc of backupRows(data, 'locations')) {
      await tx.run(
        'INSERT OR IGNORE INTO locations (id, name, city, state, type, created_at, sync_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [
          backupId(loc, 'locations'),
          loc.name ?? null,
          loc.city ?? null,
          loc.state ?? null,
          loc.type ?? null,
          loc.created_at ?? null,
          loc.sync_version ?? 1,
        ],
      )
    }

    const taggedPeople = new Set<string>()
    for (const link of backupRows(data, 'personTags')) {
      if (typeof link.person_id !== 'string' || typeof link.tag_id !== 'string') {
        throw new Error('Invalid backup format: personTags')
      }
      await tx.run('INSERT OR IGNORE INTO person_tags (person_id, tag_id) VALUES (?, ?)', [
        link.person_id,
        renamed.get(link.tag_id) ?? link.tag_id,
      ])
      taggedPeople.add(link.person_id)
    }
    for (const personId of taggedPeople) {
      await enqueueCurrentRow(tx, 'person_tags', personId)
    }
  })

  requestSyncAfterChange()
}

export async function createAutomaticBackup(): Promise<void> {
  const json = await exportToJSON()
  const key = `pack_backup_${new Date().toISOString().split('T')[0]}`
  localStorage.setItem(key, json)

  const keys = Object.keys(localStorage)
    .filter((k) => k.startsWith('pack_backup_'))
    .sort()

  while (keys.length > 7) {
    localStorage.removeItem(keys.shift()!)
  }
}

export async function getAllPeopleForExport(): Promise<PersonWithTags[]> {
  const rows = await db.query('SELECT * FROM people WHERE deleted_at IS NULL ORDER BY name')
  return rows.map((row: Record<string, unknown>) => ({
    ...row,
    tags: [],
  })) as unknown as PersonWithTags[]
}
