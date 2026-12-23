import type { RealtimeChannel } from '@supabase/supabase-js'
import { db } from '../../db/database'
import { getSupabase } from '../../lib/supabase'
import { applyRemoteRow, type SyncTableName } from './engine'
import { forgetRecord, hasPendingChange } from './localRecords'
import { logSupabaseError } from './errors'
import { notifyDataChanged } from './dataEvents'

const REALTIME_TABLES: SyncTableName[] = [
  'people',
  'places',
  'companies',
  'interactions',
  'households',
  'tags',
]

export type RealtimeConnectionState = 'disconnected' | 'connecting' | 'connected' | 'unavailable'

let channel: RealtimeChannel | null = null
let connectionState: RealtimeConnectionState = 'disconnected'
let stateListener: ((state: RealtimeConnectionState) => void) | null = null
let activeUserId: string | null = null

export function getRealtimeConnectionState(): RealtimeConnectionState {
  return connectionState
}

export function onRealtimeConnectionStateChange(
  listener: (state: RealtimeConnectionState) => void,
): () => void {
  stateListener = listener
  listener(connectionState)
  return () => {
    if (stateListener === listener) {
      stateListener = null
    }
  }
}

function setConnectionState(state: RealtimeConnectionState): void {
  connectionState = state
  stateListener?.(state)
}

async function handleRealtimePayload(
  userId: string,
  table: SyncTableName,
  eventType: 'INSERT' | 'UPDATE' | 'DELETE',
  row: Record<string, unknown> | null,
  oldRow: Record<string, unknown> | null,
): Promise<void> {
  const record = eventType === 'DELETE' ? (oldRow ?? row) : row
  const recordId = String(record?.id ?? '')
  if (!record || !recordId) return

  await db.transaction(async (tx) => {
    if (db.getActiveUserId() !== userId) return

    if (eventType !== 'DELETE') {
      await applyRemoteRow(tx, table, record)
      return
    }

    if (await hasPendingChange(tx, table, recordId)) return
    if (table === 'people' || table === 'places') {
      const now = new Date().toISOString()
      await tx.run(`UPDATE ${table} SET deleted_at = ?, updated_at = ? WHERE id = ?`, [
        now,
        now,
        recordId,
      ])
    } else {
      await tx.run(`DELETE FROM ${table} WHERE id = ?`, [recordId])
    }
    await forgetRecord(tx, table, recordId)
  })

  notifyDataChanged('realtime', [table])
}

export function subscribeToRealtimeChanges(userId: string): void {
  const supabase = getSupabase()
  if (!supabase) {
    setConnectionState('unavailable')
    return
  }

  if (channel && activeUserId === userId) {
    return
  }

  unsubscribeFromRealtimeChanges()
  activeUserId = userId
  setConnectionState('connecting')

  channel = supabase.channel(`pack-sync:${userId}`)

  for (const table of REALTIME_TABLES) {
    channel.on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table,
        filter: `user_id=eq.${userId}`,
      },
      (payload) => {
        void handleRealtimePayload(
          userId,
          table,
          payload.eventType as 'INSERT' | 'UPDATE' | 'DELETE',
          payload.new as Record<string, unknown> | null,
          payload.old as Record<string, unknown> | null,
        ).catch((error) => {
          logSupabaseError({
            operation: 'realtime apply',
            table,
            userId,
            ...extractError(error),
          })
        })
      },
    )
  }

  channel.subscribe((status) => {
    if (status === 'SUBSCRIBED') {
      setConnectionState('connected')
      return
    }

    if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
      setConnectionState('unavailable')
      logSupabaseError({
        operation: 'realtime subscribe',
        userId,
        message: `Realtime channel status: ${status}`,
      })
      return
    }

    if (status === 'CLOSED') {
      setConnectionState('disconnected')
    }
  })
}

function extractError(error: unknown) {
  if (error instanceof Error) {
    return { message: error.message }
  }
  return { message: String(error) }
}

export function unsubscribeFromRealtimeChanges(): void {
  const supabase = getSupabase()
  if (channel && supabase) {
    void supabase.removeChannel(channel)
  }
  channel = null
  activeUserId = null
  setConnectionState('disconnected')
}
