# 25b: Drive web QR / another-device sign-in in Firefox

Cause (one line): there is no hang in Drive web or in the account page: Firefox runs the approver's OPAQUE login in WASM in ~5 s (Chromium ~2.2 s), the 25 probe re-clicked "Sign in" after a fixed 4 s wait while the button already read "Signing in…" (it never matches /^sign in$/), and the spec had no step at all for the password + 12 words the account page asks after Approve.

Fix: e2e/drive-account-signin.spec.ts, new afterApprove(): after Approve wait for whichever comes next (password form, 12 words, signin-done) and wait for the login to end before the next step. No product code changed.

Local stack (own ports: API :3101, account page :5276, Drive dev :5373 with VITE_ACCOUNT_URL=:5276, Mailpit :36485), Playwright Firefox 1522 / Chromium 1223 (headless, fresh contexts).
- QR / another device approve, Firefox: 3/3 (1.1 min each); Chromium: 3/3 (47 s each)
- e2e/drive-account-signin.spec.ts whole file, once: Firefox 2/2, Chromium 2/2
- approver "Confirm it is you" login time: Firefox 4.8-5.3 s, Chromium 2.2 s
- first full run failed in both browsers at "Sign in" ("That did not work"): my Drive dev server had no VITE_ACCOUNT_URL (default :5176, the other runner's page); fixed in the rig, not in code.
- Done check: bunx tsc --noEmit (clean) && bun test test/account-signin.test.tsx (5 pass)
Design files DR-01/DR-02 opened; no screen changed.
