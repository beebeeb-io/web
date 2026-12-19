# rc-fix real check (local stack, web = this branch, API 1982c60e, CLI 0.17.5)
B: b2.txt uploaded by web-old (v1, no metadata), replaced by bb 0.17.5 push --replace. web-fix preview scrubber on v1: no error, content shown (bprev-new-b2-v1.png); History Download v1: sha256 2a02e298... = original. PASS
C: c1.txt v1 10000 B, v2 12500 B; scrub to v1, Restore: no "Chunk 0" text, preview snaps to live v3 (c-new-3-restored.png); reopen and reload clean. PASS
D: member (write) uploads new file into owner's shared folder (flag on, custody): init 201, chunk, complete 200, folder-keys 200; owner bb pull sha256 e5e37615... = expected, name d-from-member-fix2.txt. PASS
Finding: a first fix (plain name, no commitment) uploaded but the owner could not read it ("explicit-key content failed authentication"): core writes v2 frames for a foreign id, which need a commitment. Fixed by sealing the name through the member's own child wrap as a write target (folder_wrap origin).
