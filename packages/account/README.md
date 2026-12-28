# @beebeeb/account

The account in a Beebeeb web app: signing in, the keys of the app in this browser, requests, and the account pages. The same names as in the
kits for phones and computers, where they exist there.

**This file and `src/{types,product,core}.ts` are the interface.** Everything else in the package is inside work and may change.
A change here is a commit with `contract:` in its subject.

## In an app

```tsx
// account.ts: the only file of the app that knows this package
import { createAccount } from '@beebeeb/account'

export const account = createAccount({
  product: {
    id: 'pass',
    name: 'Pass',
    icon: 'pass',
    version: __APP_VERSION__,
    welcomeText: 'Your passwords, on every device.',
    keys: 'own',
    onForget: async (userId, why) => removeStore(userId, why),
  },
  server: { apiOrigin: import.meta.env.VITE_API_URL },
  core: async () => {
    const m = await import('beebeeb-wasm')
    await m.default()
    return m
  },
})
```

```tsx
// main.tsx
createRoot(root).render(
  <AccountGate account={account}>
    <BrowserRouter><App /></BrowserRouter>
  </AccountGate>,
)
```

- `createAccount` runs before React and before a router: it reads `/signin` when the browser comes back from the account page, cleans the
  address at once, and puts the page there where the person was. So the router stands inside the gate.
- The children of `AccountGate` exist only while the state is `signedIn`. They never have to ask whether somebody is signed in.
- One client per app. A second `createAccount` with the same product throws.
- The app loads core itself, with its own check of the file, and hands it over. `AccountCore` in `src/core.ts` is what must be in it.
- Styles: Tailwind 4 with the tokens of `@beebeeb/shared`. In the app's CSS, with the path to the packages:
  `@source "../packages/account/src";` and `@source "../packages/shared/src";`
- Content policy: `connect-src` needs the API's origin with `https:` and `wss:`; `img-src` needs `data:` for the QR code. No inline script, no `eval`
  besides core's `'wasm-unsafe-eval'`, no form that is sent, no other host.
- No router, no state library and no text of the app is needed. Texts are English, as in our other apps.

The server has to know the web app: a sign-in client `<id>-web` that may return to `<origin of the app>/signin`, and that origin in its list of web
apps. Without that a sign-in ends with `failed`, and says "Something went wrong".

## Who does what

| | Where |
|---|---|
| Typing the password, the two-step code, a passkey; the 12 words; recovering | the account page, never in an app |
| Making an account | `server.signUpUrl` |
| Changing the password or the email, adding a passkey, approving another device | the account page: they need the master key |
| Everything else about the account | the pages of this package, inside the app |
| The password again, for something that cannot be undone | `confirm`, inside the app |

An app never asks for the password to open itself.

## Signing in

`signIn({ next })` asks the server for a sign-in, keeps what the trip needs, and goes to the account page in the same tab. After approving there the
browser comes back to `/signin`. `signInWithAnotherDevice(signal)` gives a QR code and the same as 12 characters, and waits. `AccountGate` has a screen for
both; an app calls them itself only for a place of its own.

What happens with the result:

| In this browser | Then |
|---|---|
| nobody was signed in | the new session becomes the session of every Beebeeb web app in this browser (one cookie, which no script can read) |
| the same account was signed in | that session stays, and the new one is ended: only the keys were missing |
| another account was signed in | nothing changes: `other-account`. The gate says who is signed in and offers "Sign out first" |

Then the keys are taken, `afterSignIn` runs, and the state becomes `signedIn`. When the account is another one than last time in this app, `onForget`
runs before that with the earlier account and `another-account`. An app that keeps each account apart, sealed under a key of its own, sets `keepsEarlier: true`: then what the
earlier account had stays, because it never signed out, and `onForget` runs only after signing out.

A sign-in can be used once. Two tabs that sign in at the same time don't disturb each other. An address of `/signin` that this tab knows nothing of ends
as `lost`. Codes, addresses of the trip and tokens are never in a log, an error or a history entry.

## The state

`useAccount(account)` in a component; `account.state` with `subscribe` outside one.

| `state.kind` | | `AccountGate` shows |
|---|---|---|
| `loading` | the first moment | nothing for 300 ms, then `loading` |
| `signedOut` | nobody is signed in; `notice` when there is something to say | the sign-in screen, or goes on at once with `straightToSignIn` and no notice |
| `locked` | signed in, the keys are not in this browser | the same screen with the account's name, "Continue" and "Sign out" |
| `signedIn` | | the app |

With `straightToSignIn` it goes at most once per tab: who comes back without a session sees the screen.

What an answer of the server does, for every request of this client:

| Answer | State | What the app kept |
|---|---|---|
| 401 `device_revoked`: this browser was signed out from another device | `onForget` with `signed-out-elsewhere`, or with `signed-out-in-another-app` when the cookie of the next row is there too; then `signedOut`, `signed-out-elsewhere` | gone, or kept as below |
| 401 `unauthorized`, after signing out in another Beebeeb web app here (the server left the cookie `bb_signed_out=1`) | `onForget` with `signed-out-in-another-app`, then `signedOut` | gone, or kept as below |
| 401 `unauthorized`, any other time | `signedOut`, `session-ended` | stays; opens again for the same account |
| 403 `account_suspended` | `signedOut`, `account-suspended` | stays |
| 403 `account_deleted` | `onForget` with `signed-out-elsewhere`, then `signedOut`, `account-deleted` | gone |
| 409 `account_mismatch`: another account signed in here, in another app | as at a start: `locked` with that account, or `signedIn` with `keys: 'none'` | stays until that account signs in to this app |
| no answer | no change | stays |

A 401 is checked once with a call of its own before anything is cleared. In all these cases the keys leave the browser at once.

## When what the app kept has to go

`onForget(userId, why)` gets the account it was and one of these (`ForgetReason`):

| `why` | When |
|---|---|
| `signed-out-here` | somebody signed out in this app; `beforeSignOut` ran before |
| `signed-out-in-another-app` | another Beebeeb web app in this browser signed out, or it can't be told who did |
| `another-account` | another account signs in, and the earlier one never signed out |
| `signed-out-elsewhere` | this browser was signed out from another device, or the account was deleted |

With the two in the middle this app could not ask the person first. An app that does not want to lose data without a question may keep it then,
as long as only that account can open it again. It says so on the sign-in screen with `keptHere`: one or two sentences (`text`), a text button
(`button`), the question before anything goes (`question`), and `remove()`, which runs after that question. When `remove()` rejects, the
question stays and says that it did not work. The words never say whose data it is.

An `onForget` that failed three times, or was broken off, runs again at the next start with the same `why`, unless that account opens the app
first. A reason that still waits goes before `signed-out-in-another-app` and `another-account`; the other two go before a reason that waits.

## The keys

```ts
const key = account.keys.productKey()     // 32 bytes, a fresh copy
engine.open(key)
key.fill(0)
```

- `productKey()` and `recordsKey()` are made by core from the master key and the app's `id`, the same in every app of that name. They open nothing of Drive
  or of another app.
- `withDriveKey(use)` exists for one case: an app that reads and writes files in Drive, with the functions of Drive's web app. That key opens the whole
  account. It lives as long as `use` runs, and goes to nothing but those functions.
- The master key is never in the browser of an app with `keys: 'none'` or `'own'`: core makes the keys of the app in one step from what the sign-in
  brought, and wipes the rest.
- Kept in the browser: the keys sealed by core in IndexedDB, and 32 random bytes that open them in `localStorage`. Both go when the app locks, signs
  out, or was not used for `stayUnlocked` minutes (default 30, at most 60; with 0 nothing is stored at all). An open tab goes on working until it is locked or
  closed.
- With `keys: 'none'` nothing of a key is ever stored, and the state is never `locked`.

## Requests

| | For |
|---|---|
| `json<T>(path, { method, body })` | the app's own calls |
| `fetch(path, init)` | a stream, a download |
| `request(method, path, headers, body, options)` | a core module that makes its own requests; bytes in, bytes out |

All three: `path` starts with `/api/v1`, anything else throws. They send the cookie, the name and version of the app, and the account they mean
(`X-Beebeeb-Expected-User`): when another account has signed in here meanwhile, the server refuses instead of answering for the wrong one. They read the answers of
the table above. `json` and `fetch` try once more after a lost connection when the method is GET; `request` never does, its module has its own rules.
`X-Confirm-Token` goes along in `headers`.

## Tabs

- Locking, signing out and a finished sign-in reach every tab of the app at once. A new tab opens with the stored keys, without a question.
- The app looks who is signed in at its start, when a tab becomes visible after a minute or more, and after a 401 or 409: `refresh()`.
- At each start, and once a day while a tab is open, the session gets its next 30 days.
- Without `BroadcastChannel` or Web Locks every tab does it for itself.

Another web app of ours in the same browser has its own keys and its own store. It notices a sign-out when it is looked at again, and runs `onForget` then: the
server leaves a cookie `bb_signed_out=1` that every page of ours can read, and takes it away at the next sign-in. There is nothing else in it.

## This browser as a device, and signals

`install()` registers the browser for the app and gives its `deviceId`. Only for an app that hangs something on a device. The random id it registers with is
kept in `localStorage`; clearing the browser's data makes it a new device.

```ts
const stop = account.signals((signal) => {
  if (signal.type === 'records.changed') void readRecords()
  if (signal.type === 'wake') void fetchNew().then(() => signal.acknowledge())
})
```

- After each connection comes a `records.changed` for each product and a `products.changed`, without a revision: what happened in between is not kept, so
  who reads on those types misses nothing.
- One tab holds the connection for all tabs, and each tab gets each signal. After a `wake` one `acknowledge()` is enough.
- It comes back by itself, when the tab becomes visible and when the network is back. It waits while nobody is signed in, and it never throws.
- An app calls it in one place, for all its products. A module that opens the socket itself uses `liveUrl`, with a ticket from
  `POST /api/v1/live/ticket`, and not `signals` as well.

## Asking the person

```ts
const token = await account.confirm({ title: 'Delete this vault?', text: 'Its 12 items are gone for good.', action: 'Delete', danger: true })
if (token === null) return
await account.json('/api/v1/…', { method: 'DELETE', headers: { 'X-Confirm-Token': token } })
```

- The token is good for one request, for a few minutes. When the session is too old to confirm with, the sheet says so and offers to sign in again; the answer is
  then null.
- `askOldMasterKey` asks for the 12 words from before a recovery, for things that are still closed with the old key. It is shown only where the app says that
  such things exist.
- Both show a sheet over the app, from `AccountGate`: without a mounted gate they reject.

## The components

| | |
|---|---|
| `AccountGate` | around the whole app, see above; also carries the sheets |
| `AccountRow` | picture, name and email at the bottom of a side bar; opens the app's settings |
| `AccountBanner` | above the content: payment missing, or the day the account is gone with "Keep my account". Nothing when all is well |
| `AccountPage` | one page, without a window, a side bar or a title of the app around it. It fits in a pane of 360 px and wider |

```tsx
<AccountPage account={account} page={page} onPage={(p) => navigate(`/settings/account/${p}`)} />
```

`page` comes from the app's address, so that every page can be opened directly and "back" works. An unknown name: use `'home'`.

| Page | |
|---|---|
| `home` | name and email; rows to the other pages; "Sign out" |
| `sign-in-and-security` | rows with the state of each: password, email, two-factor, passkeys, devices, app lock; the recent activity |
| `two-factor` | on, off, new backup codes |
| `passkeys` | the list, renaming, removing; "Add a passkey" goes to the account page |
| `devices` | where the account is signed in, with the apps on each; signing one or all others out; rows of one device together |
| `app-lock` | "Stay unlocked" and "Lock now". Not with `keys: 'none'` |
| `plan` | the plan and the storage; "Change plan" goes to `server.planUrl` |
| `export` | a copy of the data of the account |
| `delete-account` | deleting, with the day it is final, and stopping it |
| `password`, `email`, `approve-sign-in` | in the app one sentence and a button to the account page, in a new tab |

`home` leaves out rows that have no meaning in the app. The texts name only the apps in `ANNOUNCED_APPS` (`src/product.ts`).

## What stands in the browser

All names begin with `bb-account-<id>-`, or stand in the IndexedDB database `bb-account-<id>`.

| | Where | Until |
|---|---|---|
| `trip`, `next`: the sealed sign-in on its way | `sessionStorage` | it is back, or 10 minutes |
| `trip-seal`: opens it | `localStorage` | the same |
| `keys`: the sealed keys of the app, with the account and the time of last use | IndexedDB | see "The keys" |
| `keys-seal`: opens them | `localStorage` | the same |
| `user`: the id of the account last signed in here | `localStorage` | `onForget` has run |
| `forget`: the ids of the accounts that `onForget` still has to clear, each with its `why` | `localStorage` | it has run for that account |
| `install`: the id of this browser for the app | `localStorage` | signing out |
| `stay`: the choice of `stayUnlocked` | `localStorage` | |
| `straight`: `1` once `straightToSignIn` went to the account page in this tab | `sessionStorage` | the tab is closed |

Never in there: a session token, the password, the 12 words, an open key, an email or a name. When the browser gives no storage, everything works in
that one tab until it is closed, except the trip to the account page: signing in with another device is offered then.

## Errors

- `ApiError` of `@beebeeb/shared` from `json`; `status` 0 is no answer.
- `AccountLockedError` from `keys` when the app is not `signedIn`, or for a key that `product.keys` does not name.
- `signIn`, `signInWithAnotherDevice` and `install` reject with an `ApiError`. A sign-in that went wrong on its way is never an exception: it is `lastSignIn`,
  and the gate says it.

## Layout of the package

| | |
|---|---|
| `src/session/` | the client: sign-in, state, keys in the browser, tabs, requests, signals, install; `inner.ts` is what these files give each other |
| `src/gate/` | `AccountGate` with its screens, the sheets of `confirm` and `askOldMasterKey`, `useAccount` |
| `src/pages/` | one file per page, their common parts in `parts.tsx`, and `AccountPage`, `AccountRow`, `AccountBanner` |
| `src/api/` | the calls of the pages, with their types |

`bun run typecheck` in this folder.
