import { beforeEach, expect, it, vi } from 'vitest'
import { clearPasscode, isPasscodeSet, setPasscode, verifyPasscode } from './passcode'

const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
})
beforeEach(() => storage.clear())

it('stores a salted hash, never the code', async () => {
  await setPasscode('4821')
  const first = storage.get('pack_passcode')!
  expect(first).toMatch(/^pbkdf2:600000:[0-9a-f]{32}:[0-9a-f]{64}$/)
  expect(await verifyPasscode('4821')).toBe(true)
  expect(await verifyPasscode('4822')).toBe(false)
  await setPasscode('4821')
  expect(storage.get('pack_passcode')).not.toBe(first)
  clearPasscode()
  expect(isPasscodeSet()).toBe(false)
})

it('upgrades a plain-text code once it is entered correctly', async () => {
  storage.set('pack_passcode', '1234')
  expect(await verifyPasscode('9999')).toBe(false)
  expect(storage.get('pack_passcode')).toBe('1234')
  expect(await verifyPasscode('1234')).toBe(true)
  expect(storage.get('pack_passcode')).toMatch(/^pbkdf2:/)
  expect(await verifyPasscode('1234')).toBe(true)
})

it('rejects codes the lock screen could not accept', async () => {
  await expect(setPasscode('abcd')).rejects.toThrow('4 digits')
  expect(isPasscodeSet()).toBe(false)
})
