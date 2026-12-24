# How Drive moves over to the account package

File by file: what Drive has today for devices, plan, a copy of the data and deleting, and where it goes in `packages/account`.

## Devices

| Drive today | In the package | What moves |
| --- | --- | --- |
| `src/account/pages/sessions.tsx` | `src/pages/devices.tsx`, `src/api/devices.ts` | The whole list. `listDeviceRows(account)` reads `/api/v1/account/devices` and `/api/v1/devices` together, with `/api/v1/account/sessions` as fallback on a 404. Rows with the same device name stand together; installs with `signed_in: false` that are not this device come along as "ended apps". "Sign out" ends every way the row holds access: `DELETE /api/v1/account/devices/{id}` per session row, `DELETE /api/v1/devices/{deviceId}` with an `X-Confirm-Token` per ended app. "Sign out everywhere" does every other row. Drive's toasts go: what happened stands on the page. |
| `src/pages/settings/security.tsx` — `DevicesSessionsSection`, `SessionsSection` | `src/pages/devices.tsx`, `src/api/devices.ts` | The "Devices & sessions" settings row now opens the account page `devices` through the account gate (`onPage('devices')`). The inline confirm and the "Revoke"/"End" buttons are replaced by the page's one confirm (`account.confirm`). The old list called `/api/v1/account/sessions` directly; the package never calls it except as the fallback in `api/devices.ts`. |
| `src/lib/api-account.ts` (device or session calls), `src/lib/format.ts` helpers for device times | — | Delete the device/session calls; time labels (`Active just now`, `Active N min ago`) live in `pages/devices.tsx`. Keep `format.ts` in Drive for file sizes elsewhere; the package has its own `formatBytes` in `api/plan.ts`. |

## Plan

| Drive today | In the package | What moves |
| --- | --- | --- |
| `src/lib/api-payments.ts` — `getSubscription()` | `src/api/plan.ts` — `getPlan(account)` | Both calls go through `account.json`: `GET /api/v1/account/plan` and `GET /api/v1/billing/subscription`, read in parallel. `planView()` carries the reading of the kits: a trial nobody pays for is no plan, a store retry keeps the plan on hold, storage comes from `quota_bytes` / `used_bytes`. The page changes nothing. |
| `src/lib/billing-period-line.ts` — `billingPeriodLine()` | `src/api/plan.ts` — `periodLine(plan)` | The labels "Renews", "Trial ends", "Trial · first charge on", "Access until", and the second line "Files deleted on". Returns the date ISO; the page prints it with `day()`. |
| `src/pages/settings/plan.tsx` (or the billing block under Settings → Plan) | `src/pages/plan.tsx` | Logo, price and the plan cards stay on the website (`account.server.planUrl`). The account page shows the plan in force, who bills it, billing dates, storage and "Open plans and billing". Drive's `Subscriptions`/`Billing` settings row opens `onPage('plan')`. |
| `src/lib/format.ts` — `formatBytes` (wasm) | `src/api/plan.ts` — `formatBytes(bytes)` | A small decimal formatter (B, KB, MB, GB, TB) so the package needs no with-wasm import. After the shared package carries one, `@beebeeb/shared` replaces both. |

## A copy of your data

| Drive today | In the package | What moves |
| --- | --- | --- |
| `src/pages/settings/privacy.tsx` — `DataExportCard` | `src/pages/export.tsx` | The whole card: request, "Queued — preparing your export…", "Building your export…", "Export ready" with file count, size and expiry, "Download", "Export failed — please try again." / "Try again", and the two notes under it. Drive's toasts go. |
| `src/lib/export-intent.ts` — `dataExportDownloadFilename` | `src/pages/export.tsx` — `downloadFilename` | `beebeeb-export-YYYY-MM-DD.zip`. |
| `src/lib/api-account.ts` (data-export calls), the polling effect in `privacy.tsx` | `src/pages/export.tsx` | `POST /api/v1/me/data-export`, `GET /api/v1/me/data-export/{id}` every 3 s while pending or processing, `GET /api/v1/me/data-export` for the newest on open. The download goes through `account.fetch` on the API's own host only; a link to any other host is refused. There is no `api/export.ts` in this piece; the calls and their types sit in the page and can move to `api/export.ts` if a second caller appears. |
| `src/pages/settings/privacy.tsx` — the "Your data" settings row | `pages/export.tsx` via the account gate | `onPage('export')`. |

## Deleting

| Drive today | In the package | What moves |
| --- | --- | --- |
| `src/pages/delete-account.tsx` (old flow: type DELETE, checkbox, step-up, code) | `src/pages/delete-account.tsx` | The new server flow: `GET /api/v1/auth/account/deletion` says `none`, `requested` or `scheduled`. `none` → warning + "Delete my account" → `account.confirm` → `POST /api/v1/auth/account/delete-request` → "Check your email" with "Send the email again" (60 s). `requested` → "Check your email", link expiry, `POST /api/v1/auth/account/delete-resend`, poll every 5 s. `scheduled` → the day (`shred_after`), "Keep my account" → `account.confirm` → `POST /api/v1/auth/account/delete-cancel` (`{}` + `X-Confirm-Token`). Two-factor code, store renewal (`store_renewal_known: true` after "I know, go on"), `delete_subscription_active` → plan page, `delete_already_scheduled`, `delete_email_failed`, dead links and rate limits each end in a state on the page. No typed DELETE and no toasts. |
| `src/lib/account-delete-link.ts` | `src/api/delete.ts` | Signed-in calls through `account.json`; the email link calls (`delete-check`, `delete-confirm`, `delete-cancel`) stay signed out, plain `fetch`, `credentials: 'omit'`, `cache: 'no-store'`, `referrerPolicy: 'no-referrer'`, 20 s timeout, token in the JSON body. The store renewal texts and the App Store link move with it; Google Play words are added for `managed_by_google`. |
| `src/components/store-renewal.tsx` | `src/pages/delete-account.tsx` (the `store` phase) | "Before you delete your account", the App Store / Google Play link, "I know, go on" and "Cancel". |
| `src/pages/account-delete-confirm.tsx` (the link page at `/account/delete/confirm#t=<token>`) | `src/api/delete.ts` — `checkDeleteLink`, `confirmDeleteLink`, `cancelDeleteLink` | The page in Drive keeps the route and the design; it calls these three instead of `account-delete-link.ts` and shows `shredAfter`, `cancelUntil`, `storeRenews` from the answers. `delete-check` decides: link works, already scheduled, store subscription still active. |
| `src/components/settings` — "Delete account" row, `src/components/account-banner` deletion notice | `src/pages/home.tsx` / `src/pages/banner.tsx` (other pieces) | The row opens `onPage('delete-account')`; the banner already says "Your account will be deleted after <day>" and its "Keep my account" opens the same page. |
| `src/lib/api-payments.ts` — cancel call from the old delete flow | — | No web cancel from the delete page: when the plan is paid on the web the server answers `delete_subscription_active` and the page sends the person to the plan page / website. Store plans show the renewal notice instead. |

## After the package lands in Drive

1. Replace the Drive pages above with the account pages through the gate (`AccountPage` with `PAGES`), delete the old calls and helpers, and let the settings rows navigate to the account pages.
2. Drive's `src/pages/account-delete-confirm.tsx` stays the link page (it is a public route) and switches to `checkDeleteLink` / `confirmDeleteLink` / `cancelDeleteLink`.
3. Types (`AccountSession`, subscription, export and deletion answers) come from `@beebeeb/shared` once P44 brings them; until then the local types in `src/api/*.ts` stand beside their calls.
4. Remove Drive's now-unused formatters, toasts and imports; nothing in this package owns a router, a toast or a cookie.
