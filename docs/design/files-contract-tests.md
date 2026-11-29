# `axis.files/1` reads: acceptance tests (DC-1a)

Section 8 of `docs/design/files-contract.md`, kept in its own file for length. Section numbers refer to that note.

## Tests (written first)

Real files throughout, with the swap seams `@axis/broker` already has for interleaving a change between check and use.

- Protocol:
  - every schema guarded and strict, and the exclusive target union;
  - path rules on both platforms' spellings, 4,096 bytes and 256 segments;
  - the closed reasons;
  - `reveal` only `true`;
  - bounds: 500 entries, a forged and an oversized cursor, and labels;
  - cursors: maximum-length names heavy in quotes, backslashes and control bytes (and invalid UTF-8 on POSIX) at non-final
    page boundaries; complete pages of unaddressable names; a cursor replayed on another target or path (`bad_cursor`);
    the directory replaced at the same path (`changed`); and every server cursor validated by the request schema, with
    the pages together listing every entry exactly once;
  - maximum-length multi-byte names beyond 510 UTF-8 bytes (255 UTF-16 units of a three-byte character, decomposed forms
    included) at non-final boundaries, as macOS returns them; Windows UTF-16 keys compared as units (`U+00FF` before
    `U+0100`); a 1,025-byte key refusing `name_too_long`; non-canonical base64url and odd-length or lone-surrogate Windows
    keys refused `bad_cursor`.
- Round trip, daemon to client through the real envelope and reader:
  - a text reply of 262,144 bytes is complete, and 262,145 is cut with `complete: false`;
  - each refusal of section 5, with the code and reason the client sees;
  - a hostile file system error (a message with a path, a `cause`, a throwing getter) never reaches the reply.
- Roots:
  - the root listing (`""`);
  - a checkout registered through a linked tree is refused `not_found`;
  - the registered repository moved aside and a DIFFERENT plain repository initialised at the same path (same path strings,
    another inode) is refused, before the root is admitted and when it stays for the rest of the call;
  - **swap-and-restore (Linux):** after admission, repository B is put at the root's path for the WHOLE broker
    resolve/open/read, and A is put back before the final check. No content or metadata of B appears in any successful
    reply (the anchored root reads A throughout). On macOS the same fixture documents RR-105 and asserts nothing more;
  - **workspace of another repository:** the workspace row is unchanged and its root is replaced by a valid linked worktree
    of repository B; separately, its `.git` is retargeted to B. Both are refused before any successful reply. An unchanged
    workspace of an untrusted but bound project stays readable;
  - `.git` retargeted (replaced by a gitdir file or a symlink, or another `commondir`) is refused;
  - B's linked worktree at the workspace path with its `.git` naming A's admin path, while A's `worktrees` is a link to
    B's: refused (the link is never followed, and the admin descriptor's path and `dev:ino` must be A's);
  - a plain directory whose `.git` borrows another workspace's admin directory: refused by the `gitdir` back-pointer;
  - an oversized `commondir` (over 4 KiB of trailing blanks) is refused, whatever trimming would leave;
  - one project holds at most 8 of the 32 call slots, the 33rd call opens nothing, and an aborted call refuses
    `E_UNAVAILABLE` while still settling what it opened;
  - an untrusted, unchanged, bound project is readable, and its trust row is not touched;
  - a legacy unbound row is refused;
  - a workspace root reached through a symlinked parent at registration, then that root or parent replaced;
  - the composer's and the CLI's registries still refuse the checkout;
  - a bare repository gives `not_found`.
- Test oracles (every fixture below): the setup is checked to have succeeded, the swapper is checked to have completed
  exchanges, and positive control reads succeed. B steers the resolver to a DIFFERENT READABLE path inside A, so refusing
  outside targets cannot hide a wrong selection. Every successful anchored fixture, listings included, records its calls
  and refuses any `realpath` of a descriptor path.
- The anchored walk (3.9, Linux):
  - an exchange race: a loop of `renameat2(RENAME_EXCHANGE)` between A and B, thousands of iterations, while calls resolve
    and read through an anchor on A. ZERO results carry B's content, layout or metadata;
  - a parent that is a link at resolve time, and a parent swapped for a link before the open, inside and outside the
    root: refused, and nothing read or created through it;
  - an internal absolute link re-walked from the anchor; a link climbing above the root refused; a link loop stops at 40
    hops;
  - forced reuse of the anchor's descriptor number (closed by an owner that did not flip `live()`) with B at the root
    path: refused, never B;
  - `/proc/self/fd` unavailable: refused `E_UNAVAILABLE`, never a path lookup;
  - a pending lookup is released after a throw too;
  - the legacy writers refuse an anchor BEFORE any file system effect (tested apart from the "nothing created" cases, which
    would otherwise pass vacuously);
  - 40 link hops succeed and 41 refuse; chains of final links;
  - relative `..` that stays inside versus one that crosses the root, even when later components return inside;
  - lexical absolute targets: component boundaries (a prefix sibling such as `/root-evil`), case and normalisation aliases,
    and an absolute link to the registered root while A is renamed;
  - the anchored create-open, if a caller ever uses it: its side effects;
  - **characterisation of RR-115:** `A/sub` opened, renamed out of A, its leaf opened there, `sub` restored before the
    after-open checks. The test asserts what IS guaranteed (every opened object was reached through the walk) and records
    that the outside open is not refused;
  - a listing with `sub/link -> ../target` while `sub` is held and moved: `escapes` from the link text and the re-walk,
    and the `realpath` mutant consulting the other layout is killed;
  - the descriptor peak: a deep listing with internal links, a cancellation and a throw never exceed 8 per call.
- Listing (B1):
  - a deterministic swap-and-restore seam around the open: on Linux the names come from the opened directory or the call
    is refused, never from the other directory;
  - a swap during a per-entry `lstat` gives no wrong type;
  - `/proc/self/fd` unavailable refuses.
- Symlinks:
  - a link to `/etc/passwd` is listed as `escapes: true`, and `read` is refused;
  - a link inside the root is read, and a dangling link is `escapes: true`;
  - a directory link out of the root is not listed through;
  - a link into `.git` is refused.
- `.git`:
  - `.git`, `.GIT` (on Linux too), `GIT~1` and `a/.git/config` are refused;
  - a linked worktree's `.git` file is left out of `list`.
- Sensitive:
  - every rule label, including `.aws/credentials` and `.kube/config`;
  - `notes.txt -> .env` and `.env -> notes.txt` both need `reveal`;
  - folded variants, and false-positive controls (`environment.ts`, `keys.md`);
  - the audit is written before the bytes, and an audit failure fails closed;
  - a test that documents the compromised-renderer case.
- Decoding:
  - a multibyte character straddling the byte cap is dropped from the tail, not called binary;
  - a malformed interior sequence, and an unfinished sequence at the true end, are binary;
  - a NUL in the inspected bytes is binary;
  - CRLF and a BOM come back exact;
  - `suspicious` for a bidi control and a zero-width joiner, and not for an ordinary combining mark.
- `version` and `contentDigest`:
  - a modelled same-size rewrite with unchanged metadata keeps `version` but changes `contentDigest`;
  - a change between `fstat` and the read, or during the read, retries and then refuses;
  - a `complete: false` reply has no `contentDigest`.
- Bounded work:
  - a counted iterator proves enumeration stops at entry 20,001;
  - at most 8 `lstat` calls are active;
  - cancellation closes the iterator;
  - a full page of unaddressable names pages correctly;
  - an idempotency key never caches a read.
- Admission descriptors (3.8):
  - the open descriptors are counted before and after on every path: success, a failure at each successive open, an
    admission mismatch, both outcomes of the final binding check, a read error, an audit failure, abort, disconnect and
    timeout. The count returns to zero after settlement every time;
  - the binding reader delayed past its timeout, with a late open: no descriptor is closed while a pending lookup can
    still form a path through it, and the late handle is closed;
  - a forced reuse of the descriptor number after release: no lookup reaches the new object;
  - 33 calls at once: the 33rd refuses `E_UNAVAILABLE` and opens nothing;
  - close-on-exec in `/proc/self/fdinfo`, and an exec'd child without the anchor;
  - the root renamed away for good (refused), moved during resolve or open (A or refusal), and moved then restored before
    the final check (A or refusal, never B);
  - the binding adapter through the seam accepts an unchanged root and refuses a changed `gitDirId`.
- No-option regression (the composer and the CLI): with `anchor` omitted, the broker's results are the same as before for
  root exclusion, internal and external links, missing, create and upsert, a read through a hard link, a refused write to a
  hard link, `.git` protection and the Linux fd-path fallback. The existing containment, CAS and observed-file suites run
  unchanged.
- Special files:
  - a FIFO swapped in does not block (under a real timeout, with child cleanup);
  - socket and device `stat` come from `lstat`, and `read` refuses them;
  - a directory named like a file is handled.
- Callers:
  - a non-user actor gets `E_NOT_FOUND`;
  - a plugin and a web connection are denied by policy;
  - the composer's tool table has no files route;
  - an untrusted project's workspace is readable.
- Platform-parameterised case, 8.3, NFC and NFD cases.
- Mutants to kill:
  - no `.git` check on the real segments;
  - a symlink followed without the inside check;
  - no identity check after the open, and no identity check of the opened directory;
  - enumeration by path instead of through the handle on Linux;
  - `reveal` ignored;
  - the sensitive match on the requested side only, and on the resolved side only;
  - a name sent raw although it fails the path rules;
  - collect all entries then refuse, instead of stopping early;
  - replacement decoding instead of the fatal streaming decoder;
  - a metadata-only token used as the save base (the content-CAS test fails).
  - checkout admission by path or common-directory string only, without `gitDirId`;
  - admission tied to the trust flag (the untrusted-unchanged test fails);
  - a cursor key truncated to fit, or one refusal for both cursor mismatches;
  - the 510-byte key and 768-character cursor caps restored (the macOS case fails);
  - workspace admission without the membership comparison (the cross-project fixture fails); `worktrees` opened by a
    following lookup together with the admin path check removed (the linked-`worktrees` fixture fails); the back-pointer
    check removed (the borrowed-admin fixture fails);
  - a broker call that resolves by path instead of through the anchor (the swap-and-restore fixture fails on Linux), once
    for each fallback: the followed symlink's target, the open's parent and name, and the after-open checks;
  - descriptor cleanup removed on each exit path; a close before settlement; the slot released before settlement; a late
    handle not closed;
  - the anchor enabled for an execution caller, or strict fd handling in the default path (the no-option regression
    fails).
