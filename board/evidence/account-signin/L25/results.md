# L25 results

Done check (Legion linux): bunx tsc --noEmit clean; bun test test/account-station.test.tsx 5 pass, 0 fail.

Web side: the StationCard toggles now give the kept scopes (account:device always, others unless off). They ride in the
approve request body as `scopes` (core's approveWithoutKey request, body extended in web), and the approved screen lists them.

Real check NOT run (0/4): server integ 38c566f7 `ApproveBody` (routes/signin/approve.rs) has no `scopes` field, so serde ignores it
and the Station is granted the full requested scope (`signin_requests.scope`). Alerts-off cannot be read back as status-only until the
server narrows the grant at approve. Needs a server change (not in this item's Owns).
