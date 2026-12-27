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

/**
 * Why what the app keeps of an account has to go.
 * - `signed-out-here`: somebody signed out in this app.
 * - `signed-out-in-another-app`: another Beebeeb web app in this browser signed out, or it can't be told who did. This app could not ask.
 * - `another-account`: another account signs in, and the earlier one never signed out.
 * - `signed-out-elsewhere`: every other ending: this browser was signed out from another device, or the account was deleted.
 */
export type ForgetReason = 'signed-out-here' | 'signed-out-in-another-app' | 'another-account' | 'signed-out-elsewhere'

/** What an app says on the sign-in screen about data it kept in this browser, and the way to remove it without signing in. */
export interface KeptHere {
  /** One or two sentences, without a name or an address of whose it is. */
  readonly text: string
  /** The words on the text button. */
  readonly button: string
  /** What is asked before anything goes. `button` is the red one. */
  readonly question: { readonly title: string; readonly text: string; readonly button: string }
  /** Runs after that question. When it rejects, the question stays with a sentence that it did not work. */
  remove(): Promise<void>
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
   * What the app kept in this browser when it was signed out from outside, under `signedOutNote`. Asked each time that screen is drawn, and
   * again when another tab changes `localStorage`; null when nothing is kept.
   */
  readonly keptHere?: () => KeptHere | null
  /**
   * What the app keeps of this account in the browser has to go: after signing out, after this browser was signed out from another device,
   * and when another account signs in (not with `keepsEarlier`). It gets 15 seconds, three times; `state` is `loading` meanwhile. When it
   * still fails, it is called again at the next start with the same `why`, before anything else. Runs in one tab; `userId` is the account it was.
   * It may run again for an account whose data is gone already. An app may also keep the data, locked, when nobody here was asked: see `why`.
   */
  readonly onForget?: (userId: string, why: ForgetReason) => Promise<void>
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
