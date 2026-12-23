const STORAGE_KEY = 'pack_passcode'
const PREFIX = 'pbkdf2'
const ITERATIONS = 600_000

/**
 * The passcode is a screen lock, not encryption. Hashing keeps the code itself out of
 * storage, but anyone who can read this browser's storage can still try every code.
 */
export function isPasscodeSet(): boolean {
  return localStorage.getItem(STORAGE_KEY) !== null
}

export function isValidPasscode(code: string): boolean {
  return /^\d{4}$/.test(code)
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16))
}

async function hash(code: string, salt: Uint8Array<ArrayBuffer>, iterations: number) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(code), 'PBKDF2', false, [
    'deriveBits',
  ])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    256,
  )
  return toHex(new Uint8Array(bits))
}

export async function setPasscode(code: string): Promise<void> {
  if (!isValidPasscode(code)) throw new Error('The passcode must be 4 digits.')
  // Browsers only offer crypto.subtle over HTTPS or on localhost.
  if (!crypto.subtle) throw new Error('Open Pack over HTTPS to set a passcode.')
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const digest = await hash(code, salt, ITERATIONS)
  localStorage.setItem(STORAGE_KEY, [PREFIX, ITERATIONS, toHex(salt), digest].join(':'))
}

export function clearPasscode(): void {
  localStorage.removeItem(STORAGE_KEY)
}

export async function verifyPasscode(code: string): Promise<boolean> {
  const stored = localStorage.getItem(STORAGE_KEY)
  if (stored === null) return true

  const [prefix, iterations, salt, digest] = stored.split(':')
  if (prefix === PREFIX && digest) {
    return (await hash(code, fromHex(salt), Number(iterations))) === digest
  }

  // Older versions stored the code itself. Replace it once it has been entered correctly.
  if (code !== stored) return false
  await setPasscode(code).catch(() => {})
  return true
}
