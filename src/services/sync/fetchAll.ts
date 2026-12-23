import type { SupabaseClient } from '@supabase/supabase-js'

const PAGE_SIZE = 1000

function quoted(value: unknown): string {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * Download every row of a table. Supabase caps each response (1,000 rows by
 * default), so continue from the last key until the reported count is reached.
 * Continuing by key, not offset, means a concurrent delete cannot skip a row.
 */
export async function fetchAllRows(
  supabase: SupabaseClient,
  table: string,
  userId: string,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = []

  for (;;) {
    const last = rows[rows.length - 1]
    let query = supabase.from(table).select('*', { count: 'exact' }).eq('user_id', userId)

    if (table === 'person_tags') {
      if (last) {
        const person = quoted(last.person_id)
        query = query.or(
          `person_id.gt.${person},and(person_id.eq.${person},tag_id.gt.${quoted(last.tag_id)})`,
        )
      }
      query = query.order('person_id').order('tag_id')
    } else {
      if (last) query = query.gt('id', last.id)
      query = query.order('id')
    }

    const { data, error, count } = await query.limit(PAGE_SIZE)
    if (error) throw error
    if (!data || data.length === 0) return rows

    rows.push(...(data as Record<string, unknown>[]))
    // `count` is what remained before this page, ignoring the row cap.
    if (count != null && data.length >= count) return rows
  }
}
