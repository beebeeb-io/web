/**
 * What the web sign-up remembers in this tab for 30 minutes: the address typed,
 * when the code was sent, whether it was verified and whether the master key
 * words were shown. The ticket, the code, the pilot key, a word and the
 * password never live here.
 */
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export const SIGNUP_DRAFT_KEY = 'bb_signup_draft'
export const SIGNUP_DRAFT_TTL_MS = 30 * 60 * 1000

export interface SignupDraft {
  email: string
  sentAt: number | null
  verified: boolean
  wordsShown: boolean
  /** The account was asked for and no clear answer came: it may exist. */
  finishing?: boolean
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function storage(): StorageLike | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}

function remove(store: StorageLike | null): void {
  try {
    store?.removeItem(SIGNUP_DRAFT_KEY)
  } catch {
    /* storage blocked */
  }
}

/** The draft in this tab, or null when absent, malformed, stale or for an invalid address. A bad one is removed. */
export function readSignupDraft(now = Date.now(), store: StorageLike | null = storage()): SignupDraft | null {
  try {
    const raw = store?.getItem(SIGNUP_DRAFT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') {
      remove(store)
      return null
    }
    const p = parsed as Record<string, unknown>
    const sentAtOk = p.sentAt === null || typeof p.sentAt === 'number'
    if (
      p.v !== 1 ||
      typeof p.at !== 'number' ||
      now - p.at > SIGNUP_DRAFT_TTL_MS ||
      p.at > now + 60_000 ||
      typeof p.email !== 'string' ||
      !EMAIL_RE.test(p.email) ||
      !sentAtOk ||
      typeof p.verified !== 'boolean' ||
      typeof p.wordsShown !== 'boolean'
    ) {
      remove(store)
      return null
    }
    return {
      email: p.email,
      sentAt: p.sentAt as number | null,
      verified: p.verified,
      wordsShown: p.wordsShown,
      ...(p.finishing === true ? { finishing: true } : {}),
    }
  } catch {
    remove(store)
    return null
  }
}

/** Merge `patch` into the draft and stamp it with `now`. Nothing is kept for an invalid address. */
export function saveSignupDraft(
  patch: Partial<SignupDraft>,
  now = Date.now(),
  store: StorageLike | null = storage(),
): void {
  try {
    const base = readSignupDraft(now, store) ?? { email: '', sentAt: null, verified: false, wordsShown: false }
    const finishing = patch.finishing ?? base.finishing
    const next: SignupDraft = {
      email: patch.email ?? base.email,
      sentAt: patch.sentAt !== undefined ? patch.sentAt : base.sentAt,
      verified: patch.verified ?? base.verified,
      wordsShown: patch.wordsShown ?? base.wordsShown,
      ...(finishing ? { finishing: true } : {}),
    }
    if (!EMAIL_RE.test(next.email)) return
    store?.setItem(SIGNUP_DRAFT_KEY, JSON.stringify({ v: 1, at: now, ...next }))
  } catch {
    /* storage blocked */
  }
}

export function clearSignupDraft(store: StorageLike | null = storage()): void {
  remove(store)
}
