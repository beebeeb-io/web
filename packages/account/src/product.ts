// What an app tells the package about itself, and the names of apps in the texts of the package.
import type { BBProduct } from '@beebeeb/shared'

/**
 * Which keys the app needs in the browser.
 * - `none`: no key is taken from a sign-in and nothing of one is stored. The app is never `locked`.
 * - `own`: the key of the app itself and the key of its records.
 * - `own-and-drive`: these two, and the key that opens the files of Drive. Only for an app that reads or writes files there.
 */
export type ProductKeyNeed = 'none' | 'own' | 'own-and-drive'

export interface ProductFact {
  title: string
  text?: string
}

/** The app that uses the package. Made once, at the start. */
export interface Product {
  /** The name the server knows the app by, in lower case: `drive`, `pass`. Its keys are made from it, so it never changes. */
  readonly id: string
  /** As a person reads it: "Drive". */
  readonly name: string
  readonly icon: BBProduct
  /** The version of the app, for the list of devices and for our own error reports. */
  readonly version: string
  /** One sentence under the name on the sign-in screen. */
  readonly welcomeText: string
  /** At most three, under that sentence. */
  readonly facts?: readonly ProductFact[]
  readonly keys: ProductKeyNeed
  /**
   * Runs after every sign-in and every unlock, before `state` becomes `signedIn`. When it throws, the person sees "Something went
   * wrong" with "Try again", which runs it again.
   */
  readonly afterSignIn?: (session: { userId: string; email: string }) => Promise<void>
  /** Runs before signing out here, also from the pages of the package. May ask the person something. `false` stops the sign-out. */
  readonly beforeSignOut?: () => Promise<boolean>
  /**
   * One sentence on the sign-in screen about what still stands in this browser of who was signed in before, such as text that was not sent
   * yet. Asked each time that screen is drawn; null when there is nothing to say.
   */
  readonly signedOutNote?: () => string | null
  /**
   * What the app keeps of this account in the browser has to go: after signing out, after this browser was signed out from another device,
   * and when another account signs in (not with `keepsEarlier`). It gets 15 seconds, three times; `state` is `loading` meanwhile. When it
   * still fails, it is called again at the next start, before anything else. Runs in one tab; `userId` is the account it was.
   */
  readonly onForget?: (userId: string) => Promise<void>
  /**
   * `true`: when another account signs in and the earlier one never signed out, what the earlier one had stays and `onForget` does not run
   * for it. Its session may have ended by itself, with text that was not sent yet. Only for an app that keeps each account apart, sealed
   * under a key and a name of its own, and shows nothing of the other. After signing out `onForget` always runs.
   */
  readonly keepsEarlier?: boolean
}

/** Where the server and the pages are. All without a slash at the end. */
export interface AccountServer {
  /** `https://api.beebeeb.io` */
  readonly apiOrigin: string
  /** The account page. Default `https://account.beebeeb.io`. */
  readonly accountOrigin?: string
  /** Where somebody makes an account. Default `https://app.beebeeb.io/signup`. */
  readonly signUpUrl?: string
  /** Where somebody sees and changes their plan. Default `https://app.beebeeb.io/settings/billing`. */
  readonly planUrl?: string
}

/**
 * The apps that the texts of this package name, for a sentence like "Changing it signs you out of Drive and Pass on your other devices".
 * No page writes an app's name in a sentence itself. A new app is added here on the day it is announced.
 */
export const ANNOUNCED_APPS: readonly string[] = ['Drive', 'Pass']

/** "Drive", "Drive and Pass", "Drive, Pass and Photos". */
export function appNames(names: readonly string[] = ANNOUNCED_APPS): string {
  if (names.length < 2) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}
