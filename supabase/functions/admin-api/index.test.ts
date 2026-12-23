import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Runs the real Edge Function against a small fake of the Supabase client. */
const fake = vi.hoisted(() => ({
  caller: 'user',
  roles: {} as Record<string, string>,
  verified: new Set<string>(),
  calls: [] as unknown[][],
  audit: [] as Record<string, unknown>[],
  failRoleLookupFor: '',
  failBan: false,
}))

vi.mock('https://esm.sh/@supabase/supabase-js@2.49.1', () => {
  const record = (name: string) => async (...args: unknown[]) => {
    fake.calls.push([name, ...args])
    const failed = name === 'updateUserById' && fake.failBan
    return { data: null, error: failed ? { message: 'ban failed' } : null }
  }
  const from = (table: string) => {
    let id = ''
    let counting = false
    const query = {
      select: (_columns: string, options?: { count?: string }) => {
        counting = Boolean(options?.count)
        return query
      },
      eq: (_column: string, value: string) => {
        id = value
        return query
      },
      maybeSingle: async () =>
        table === 'user_roles' && id === fake.failRoleLookupFor
          ? { data: null, error: { message: 'lookup failed' } }
          : { data: table === 'user_roles' ? { role: fake.roles[id] } : null, error: null },
      update: (value: unknown) => (fake.calls.push([`${table}.update`, value]), query),
      upsert: async (value: unknown) => (fake.calls.push([`${table}.upsert`, value]), { error: null }),
      insert: async (value: Record<string, unknown>) => (
        table === 'admin_audit_log' && fake.audit.push(value), { error: null }
      ),
      then: (resolve: (value: unknown) => void) =>
        resolve({
          error: null,
          count: counting ? Object.values(fake.roles).filter((r) => r === id).length : null,
        }),
    }
    return query
  }
  return {
    createClient: () => ({
      from,
      rpc: record('rpc'),
      auth: {
        getUser: async () => ({ data: { user: { id: fake.caller } }, error: null }),
        resetPasswordForEmail: record('resetPasswordForEmail'),
        resend: record('resend'),
        admin: {
          getUserById: async (id: string) => ({
            data: {
              user: {
                email: `${id}@example.com`,
                email_confirmed_at: fake.verified.has(id) ? 'yes' : null,
              },
            },
            error: null,
          }),
          updateUserById: record('updateUserById'),
          deleteUser: record('deleteUser'),
        },
      },
    }),
  }
})

let handler: (request: Request) => Promise<Response>
vi.stubGlobal('Deno', {
  env: { get: () => 'configured' },
  serve: (fn: typeof handler) => (handler = fn),
})
await import('./index.ts')

async function call(caller: string, action: string, body: Record<string, unknown> = {}) {
  fake.caller = caller
  const response = await handler(
    new Request('https://example.test', {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
      body: JSON.stringify({ action, ...body }),
    }),
  )
  return { status: response.status, body: (await response.json()) as { error?: string } }
}
const called = (name: string) => fake.calls.filter((entry) => entry[0] === name)

beforeEach(() => {
  Object.assign(fake, {
    roles: {
      owner: 'owner',
      admin: 'admin',
      admin2: 'admin',
      support: 'support',
      support2: 'support',
      user: 'user',
      user2: 'user',
    },
    verified: new Set(),
    calls: [],
    audit: [],
    failRoleLookupFor: '',
    failBan: false,
  })
})

const targeted: [string, string, Record<string, unknown>][] = [
  ['updateUserEmail', 'admin', { email: 'new@example.com' }],
  ['setUserPassword', 'admin', { password: 'long-enough' }],
  ['suspendUser', 'admin', {}],
  ['reactivateUser', 'admin', {}],
  ['updateUserProfile', 'support', { firstName: 'X' }],
  ['sendPasswordReset', 'support', {}],
  ['resendVerification', 'support', {}],
  ['signOutAll', 'support', {}],
]

describe.each(targeted)('%s', (action, lowest, body) => {
  it.each(['owner', 'admin2', 'support2'].filter((t) => lowest === 'support' || t !== 'support2'))(
    `is refused for ${lowest} acting on %s`,
    async (userId) => {
      const result = await call(lowest, action, { ...body, userId })
      expect(result.status).toBe(403)
      expect(fake.calls).toEqual([])
      expect(fake.audit).toEqual([])
    },
  )

  it('works on a regular user, and for an owner on an admin', async () => {
    expect((await call(lowest, action, { ...body, userId: 'user' })).status).toBe(200)
    expect((await call('owner', action, { ...body, userId: 'admin' })).status).toBe(200)
    expect(fake.audit).toHaveLength(2)
  })

  it('is refused for a regular user, and when the target role cannot be read', async () => {
    expect((await call('user2', action, { ...body, userId: 'user' })).status).toBe(403)
    fake.failRoleLookupFor = 'owner'
    expect((await call(lowest, action, { ...body, userId: 'owner' })).status).toBe(500)
    expect(fake.calls).toEqual([])
  })
})

describe('repaired actions', () => {
  it('signs a user out by id', async () => {
    await call('support', 'signOutAll', { userId: 'user' })
    expect(called('rpc')).toEqual([['rpc', 'revoke_user_sessions', { target_user: 'user' }]])
  })

  it('lets an owner change someone back to user, and rejects unknown roles', async () => {
    expect((await call('owner', 'changeRole', { userId: 'admin', role: 'user' })).status).toBe(200)
    expect(called('user_roles.upsert')[0][1]).toMatchObject({ user_id: 'admin', role: 'user' })
    for (const role of ['root', 'constructor', undefined]) {
      expect((await call('owner', 'changeRole', { userId: 'admin', role })).status).toBe(400)
    }
    expect((await call('admin', 'changeRole', { userId: 'user', role: 'admin' })).status).toBe(403)
  })

  it('emails the account address, not one supplied by the browser', async () => {
    await call('support', 'sendPasswordReset', { userId: 'user', email: 'other@example.com' })
    await call('support', 'resendVerification', { userId: 'user', email: 'other@example.com' })
    expect(called('resetPasswordForEmail')[0][1]).toBe('user@example.com')
    expect(called('resend')[0][1]).toEqual({ type: 'signup', email: 'user@example.com' })
  })

  it('ends sessions when suspending, and reports a failed ban', async () => {
    expect((await call('admin', 'suspendUser', { userId: 'user' })).status).toBe(200)
    expect(called('rpc')).toHaveLength(1)
    fake.failBan = true
    expect((await call('admin', 'suspendUser', { userId: 'user' })).body.error).toBe('ban failed')
  })

  it('keeps maintenance flags owner-only', async () => {
    const body = { key: 'maintenance_mode', enabled: true }
    expect((await call('admin', 'setFeatureFlag', body)).status).toBe(403)
    expect((await call('owner', 'setFeatureFlag', body)).status).toBe(200)
  })
})

describe('deleteOwnAccount', () => {
  it('deletes only the caller, whatever id is sent', async () => {
    const result = await call('user', 'deleteOwnAccount', { confirm: true, userId: 'user2' })
    expect(result.status).toBe(200)
    expect(called('deleteUser')).toEqual([['deleteUser', 'user']])
  })

  it('needs confirmation and keeps the last owner', async () => {
    expect((await call('user', 'deleteOwnAccount')).status).toBe(400)
    expect((await call('owner', 'deleteOwnAccount', { confirm: true })).status).toBe(400)
    expect(fake.calls).toEqual([])
    fake.roles.user2 = 'owner'
    expect((await call('owner', 'deleteOwnAccount', { confirm: true })).status).toBe(200)
  })
})
