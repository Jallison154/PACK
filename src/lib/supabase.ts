import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import {
  getAppUrl,
  getSupabaseAnonKey,
  getSupabaseUrl,
  isCloudSyncAvailable,
  validateCloudEnv,
} from './env'

const REQUEST_TIMEOUT_MS = 30_000

/** Phones can leave a suspended request hanging forever, which would block later syncs. */
const fetchWithTimeout: typeof fetch = (input, init) => {
  if (init?.signal || typeof AbortSignal.timeout !== 'function') return fetch(input, init)
  return fetch(input, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
}

let client: SupabaseClient | null = null
let warnedAboutConfig = false

export function getSupabase(): SupabaseClient | null {
  if (!isCloudSyncAvailable()) {
    if (!warnedAboutConfig) {
      const validation = validateCloudEnv()
      console.warn(
        `[Pack Sync] Cloud sync disabled. Missing environment: ${validation.missing.join(', ')}`,
      )
      warnedAboutConfig = true
    }
    return null
  }
  if (!client) {
    client = createClient(getSupabaseUrl()!, getSupabaseAnonKey()!, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        storage: localStorage,
        flowType: 'pkce',
      },
      global: {
        headers: { 'X-Client-Info': 'pack-web' },
        fetch: fetchWithTimeout,
      },
    })
  }
  return client
}

export function getPasswordResetRedirectUrl(): string {
  return `${getAppUrl()}/settings/account`
}
