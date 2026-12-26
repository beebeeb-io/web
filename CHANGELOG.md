# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `/account/delete/confirm`: the page the account deletion email links to. It confirms the deletion on a press,
  shows until when the account can be kept, and keeps it with the same link.
- A browser that was signed out from another device clears its keys and local vault on the next answer from the
  server, and the sign-in page says why.

### Changed
- Deleting an account asks for the email with the confirmation link (password, and the two-factor code where the
  account has one). Nothing is deleted before that link is confirmed, and the person stays signed in.
- Adding a passkey says before it is made that a copy of the master key, locked with that passkey, is stored on the
  server. While the server stores no copies for the account, none is made and the app does not promise one.
- Adding a payment method during a free period asks for your billing details first and shows what is charged and when.
- A business whose VAT number is checked sees the total without VAT before it pays. The form says that a business needs a VAT number.

### Removed
- `design/hifi/`: a stale snapshot of UI mockups committed with the initial import (46 files). Its mockup
  copy claimed that this code had been externally audited (naming a security firm and a date). That was
  never true: no external audit has taken place. The mockups live in the private design workspace
  (`../../design/hifi/`); this repo is the web client. (task 1365; same removal as `core`)

## [1.1.0] - 2026-10-24

Collect the current web client into a named minor release. The package version
identifies the app and upload writer; deployment SHA remains separately recorded
in `/version.json`. Authored scope and validation limits are in
[RELEASE_NOTES.md](RELEASE_NOTES.md). Existing entries below are retained.

### Added
- `/receive` (Constellation transfer): real X25519 + HKDF transfer-key derivation and AES-256-GCM decrypt of the received blob + filename, SAS words derived from the shared secret (authenticates the key exchange). End-to-end once the mobile sender produces real transfer-key blobs. (task 0855b)

### Fixed
- Trash: "Empty trash" and "Restore all" now act on EVERY trashed item (full listing via `listAllFiles`), not just the first ~200; permanent delete batches into ≤500-id requests. (QA #4)
- Settings → Data Residency: read `available_regions`/`example_city` (was a non-existent field → stuck on one region); selecting a region sends `preferred_region` (was silently clearing it). (QA #6/#7)
- Settings → Security Activity: render real `description`/`device`/`country_code` + the server's actual event names with proper paging (was blank columns + a false "no events" empty state + infinite "Load more"). (QA #15/#16)
- Drive/Recent/Starred: file-details Trash now trashes (was only closing the panel); Move + Star/Unstar wired on all three pages. (QA #10/#11/#12)
- Move dialog: removed the mislabeled "Copy here" button that actually MOVED the file (no copy endpoint exists). (QA #1)
- Trash: empty/multi-select permanent delete send ONE `POST /files/permanent`; multi-select move-to-trash sends ONE `POST /files/trash`. (task 0832)

### Removed
- Nothing yet.

### Security
- Step-up confirm (`confirmAction`) uses the OPAQUE handshake against `/auth/confirm-opaque-{start,finish}` — the plaintext password no longer leaves the browser for OPAQUE accounts (legacy Argon2 accounts fall back to `/auth/confirm`). (task 0854a)

## [1.0.0] - 2026-05-13

### Added
- Encrypted file management with upload, download, rename, and delete
- Folder sharing with link-based access and permission controls
- File preview for images, PDFs, video, audio, and text
- Drag-and-drop upload with progress tracking
- Starred, recent, and trash views
- Stripe billing integration with plan management
- Passkey (WebAuthn) authentication
- Public user profiles
- Responsive layout for desktop and mobile browsers

### Changed
- Nothing yet.

### Fixed
- Nothing yet.

### Removed
- Nothing yet.

### Security
- Client-side encryption and decryption via WASM (core library)
- Self-hosted Inter and JetBrains Mono fonts (no Google or Cloudflare CDN)
