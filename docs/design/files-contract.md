# `axis.files/1` reads: list, stat, read (DC-1a)

Status: accepted contract note for ticket DC-1a (`docs/design/own-shell-plan.md` DC-1); the code gets its own security review. A NEW
contract. Writes (`write`, `create`, `rename`, `delete`) are DC-1b and get their own note; nothing here writes.

## 1. Why, and who

The Files module (OS-14) shows a worktree as a lazy tree and opens a file in a viewer. Today the daemon serves file bytes
only through `axis.review/1.content` (changed files, from the snapshot tree). `axis.files/1` reads the work tree itself.

- **Caller:** the `user` actor of the desktop shell only. Policy rows are `userRule(0)` for `list` and `stat`, and
  `userRule(1)` for `read`. Each handler also refuses any other actor itself (`E_NOT_FOUND`), as `axis.review/1` does.
- **Never reachable by:**
  - a plugin view: `axis.files/` joins `PLUGIN_DENY_CONTRACTS`;
  - a web caller: no files method joins `WEB_ALLOWED`;
  - a composer run, a CLI run or the messaging path: no binding gives them a files port.

  Tests pin each of these, including that the composer's and the CLI's tool tables have no route.
- **Untrusted projects:** reads are allowed, as for `diff` (ADR 0011, decisions 5.4 and 5.8). Nothing here runs a program
  of the repository: no git command reads content, and no hook, filter or fsmonitor can run.
- **Threat model, honestly.** The reader is the user's own renderer. A renderer that is compromised but still authorised
  can read everything these methods serve, sensitive files included (section 3.5). This contract does not protect against
  that renderer. It protects the Git directory, other projects and the daemon (bounded work, no raw paths in errors), and on
  Linux it serves only objects reached from the admitted root through the anchored walk (section 3.9). That is capability
  traversal, not current-tree containment: a same-user process that reparents directories during a call can make the walk
  reach an object that is outside the root at that instant (RR-115).

## 2. Roots: a files-only, read-only adapter

The broker's `resolveRoot` is the composer's DMN-2 gate: it refuses any root inside a registered repository, so the local
checkout fails with `root-in-repository`. That exclusion stays as it is for the composer and the CLI. Files builds its
own registry for each call instead:

- **Target.** A strict, exclusive union: `{ workspaceId }` or `{ projectId }`, with no other key.
  - `{ workspaceId }`: the root is the workspace locator's journal-managed linked worktree, the canonical path the journal
    recorded at creation, admitted only as a linked worktree of its own project's bound repository (workspace admission,
    below). The locator alone checks state, pathname and the managed root, never which repository the directory belongs to.
  - `{ projectId }`: the root is the project's registered path, admitted only by the recorded repository identity (next
    bullet). It is not rediscovered from `git worktree list`: a different repository initialised at the same path has the
    same path strings but is not the repository the user registered.
- **The per-call registry** holds exactly that one root, under a fixed internal id, with `repositoryRoots()` empty. It is
  built inside the files handler for one call and is never shared, exported or reused. This is the documented
  user-read exception to DMN-2: DMN-2 keeps composer and CLI writes out of the user's checkout, and these are user reads.
- **Checkout admission: the recorded repository identity.** The host's root admission (not the broker) reads
  `readRepositoryBinding(row.path)` (`projects/binding.ts`) and requires `bindingMatches(row, binding)`: the stored
  `commonDir` AND the stored `gitDirId` (`dev:ino` of the `.git` directory) both equal what is on disk now. That is the
  check the run-trust gate makes (`gate/project-trust-gate.ts`), but files calls it WITHOUT the trust flag: a bound,
  unchanged, untrusted project stays readable. Files never changes the row (it does not clear trust on a mismatch; the
  trust gate does that on its own calls).
  - It runs on the ANCHORED root (next bullet but one), before the root is admitted and again after the call's last
    file-system step and before the reply is sent. A mismatch either time is `E_NOT_FOUND` `not_found`, and the reply holds
    nothing read (the handler buffers everything until that last check).
  - **Fail closed** with `E_NOT_FOUND` `not_found`: a legacy row without a binding (`commonDir` or `gitDirId` null, from
    before schema v11); a binding that reads `not_a_repository` (the path's `.git` is gone, is a symlink, is not owned by
    this user, or is a FILE: a project registered at a linked worktree has no binding); a bare repository.
  - `E_UNAVAILABLE`: the binding could not be read in time (2 s).
  - **Served on Linux only (a spec change made with DC-1a PR 5b).** The host serves `axis.files/1` only where the root can
    be anchored (Linux, `files-compose.ts`); on macOS and Windows the contract is not served at all, so `hello` does not
    offer it and a call answers `E_METHOD_NOT_FOUND`. Admission also refuses any other platform (`E_UNAVAILABLE`).
  - A project registered at a linked worktree is therefore not readable as `{ projectId }` in v1. Its files are readable
    through a workspace target, or by registering the main checkout itself.
- **Workspace admission: the project's repository, not the pathname.** For `{ workspaceId }` the host reads the workspace
  row, then ITS project's row (`ws.projectId`), and requires, independently of the trust flag:
  - the project binding check above (`bindingMatches`, stored `commonDir` and `gitDirId`);
  - the workspace root's `.git` is a FILE, read without following a link, whose absolute `gitdir` is exactly
    `<commonDir>/worktrees/<name>`. A relative pointer (`worktree.useRelativePaths`) is refused: that fails closed;
  - the admin directory is reached one no-follow name at a time from the common directory's descriptor (`worktrees`, then
    `<name>`), so a `worktrees` link is never followed. Its own descriptor path must be `<commonDir>/worktrees/<name>` and
    its `dev:ino` is kept and compared again in the final check;
  - that directory's `commondir` resolves back to the bound `commonDir`, and its `gitdir` back-pointer names this root's
    `.git`, so a plain directory cannot borrow another worktree's admin directory;
  - the common directory as opened has the bound `gitDirId`, so a repository B placed at the same paths is refused.

  This is the membership test of the trust gate's `worktreeBelongs`, REIMPLEMENTED through descriptors in the files
  admission (that helper is path-based and does not check the back-pointer); `linked: true` alone is not membership.

  Refusals are as for a checkout: a legacy unbound project, a project without a binding, or a mismatch is `E_NOT_FOUND`
  `not_found`; a binding timeout, or Windows, is `E_UNAVAILABLE`. Execution callers keep their own checks unchanged.
- **The anchored root: identity pinned to the read (Linux).** Checking a path before and after a call does not bind the
  repository to the read: the root can be renamed aside, another repository put at the same path for the whole read, and
  the original put back before the last check. So on Linux the admitted root is pinned as an object:
  - admission opens the root directory once (`O_RDONLY | O_DIRECTORY | O_NOFOLLOW`), and the common directory for a
    workspace too, and runs the identity checks above THROUGH those descriptors (`/proc/self/fd/N/.git` and so on);
  - every broker resolution, open and enumeration of the call then walks from the root descriptor, one kernel-resolved
    name at a time (a new shared broker option, `anchor`; the walk is section 3.9). A directory placed at the root's path
    is never consulted;
  - the final check runs through the same descriptors.

  Containment stays in the broker; repository identity stays in host admission; the two meet only at the anchor.
- **macOS, if it is ever served: path-based, and said so (RR-105).** Not served in v1 (above). Node has no
  descriptor-relative lookup on macOS, so there the checks would be
  the two binding and membership checks around the call, on paths. A persistent replacement is refused. A swap-and-restore
  of the whole root around one call is not: a local process with the user's rights that moves the repository away and back
  within one call can make one reply carry another repository's content under this target. That process could read that
  content itself; the harm is a wrong label in the user's own UI. Accepted for v1 and registered; no test claims it is
  refused.
- **No silent re-authorisation.** `resolveRoot` still requires the root to equal its own `realpath` at use, and
  `readRepositoryBinding` requires the registered path to be its own `realpath`. A workspace root that was replaced by a
  symlink, or whose parent was, is refused (`root-moved`, sent as `E_NOT_FOUND`). Path containment stays in the shared
  broker only; repository identity is the host's admission step above.
- **Root spelling.** The wire's `""` (only in `list`) becomes the broker's internal root form before the broker sees it.
  The request schema still refuses `.` and every other spelling of the root.

## 3. Paths and the dangerous parts

### 3.1 Path rules

- **Schema (first layer, the envelope's `E_INVALID_ARGUMENT`):**
  - the full joined path at most 4,096 UTF-8 bytes and 256 segments;
  - `relativePathSchema` rules: no absolute or drive path, no `\`, no empty, `.` or `..` segment, no control, bidi or
    zero-width character, no `.git` segment in any spelling, and no `:` or `-` at the START of the path (files passes no
    path to git, so a later segment that begins with them is an ordinary name);
  - files' own `filesPathSchema` adds: no lone surrogate, and no segment over 255 bytes.
  - **Entry names:** an entry's `name` is sent only when the joined request path (the directory's path plus the name)
    passes `filesPathSchema`; otherwise `name: null` and `addressable: false`.
- **Handler (second layer):** `@axis/broker` `lexicalSegments` for the daemon's own platform (reserved names, trailing dots
  and spaces, `:` streams, 8.3 short names on Windows). A refusal here is `E_INVALID_ARGUMENT` `invalid_path` from the
  handler, distinct from the schema's.

### 3.2 One containment implementation, extended

All three methods go through `@axis/broker`: `resolveTarget` then the matching opener. Today it cannot serve a directory or
a special file, so DC-1a adds two shared primitives to the broker. These are the only new containment code, reused later by
any caller that needs them:

| Primitive | What it does |
|---|---|
| `resolveTarget(..., "inspect")` (new mode) | Accepts any kind at the final name (file, dir, symlink, other) after the same parent and symlink rules. It opens nothing and returns `before` from `lstat`. Used only for `stat` of a special file: the answer is metadata, never bytes. |
| `openContainedDir(deps, target)` | Opens the directory with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`. Then it requires the open handle to be a directory with the identity seen at resolve time (`fstat` `dev:ino`), the parent still at the same real place, and, on Linux, the descriptor's path (`/proc/self/fd/N`) equal to the authorised real path. It returns a handle that enumerates and inspects through that descriptor (section 3.3). |
| `anchor` (new option of `resolveRoot`, `resolveTarget`, `openContained`, `openContainedDir`; Linux) | The root as an open directory descriptor instead of a path: every lookup is the anchored walk of section 3.9, one name at a time through an open handle, never a resolution by name. So a directory put at the root's path after admission is never consulted (section 2). Without the option the functions behave as today, so the composer and the CLI are unchanged. The LEGACY write helpers (`swapContained`, the composer's broker) refuse an anchor. A later anchored writer (DC-4) needs a prerequisite of its own in DC-4a: descriptor-relative temporary-file creation, rename and cleanup through the retained parent handle. It must never be met by switching back to an absolute path. |

`openContained(..., "read")` stays as it is for regular files.

### 3.3 Listing a directory (B1: which directory was enumerated)

Checking the path before and after a listing does not prove which directory was read. A directory can be renamed aside,
replaced by a link to another place for the `opendir`, and restored before the last check. So the listing comes from the
opened descriptor itself:

- **Linux** (the daemon's supported production host): enumeration is `opendir("/proc/self/fd/N")`. The kernel resolves that
  magic link to the directory the descriptor holds, whatever its path names now. Child metadata is `lstat` of
  `/proc/self/fd/N/<name>`, which looks the name up in THAT directory and never follows the final link: the `fstatat`
  Node lacks.
  - A symlink child's `escapes` comes from its TEXT, read with `readlink` through the listing directory's handle, and
    classified by the shared anchored resolver of section 3.9, never by `realpath`:
    - `escapes: false` when the re-walk from the anchor reaches an existing object through the walk;
    - `escapes: true` when the text leaves the root lexically, or the re-walk ends in a missing name (dangling), an
      intermediate link or a refusal.

    There is no `realpath` fallback.
  - A special child (FIFO, socket, device) is described from the parent-handle `lstat` only; nothing opens it.
  - If `/proc/self/fd` cannot be used (or `fdPath()` reports nothing), `list` refuses with `E_UNAVAILABLE`. It does not fall
    back to path checks.
- **macOS and Windows, if they are ever served (not in v1, section 2):** Node offers no handle-relative enumeration there. `list` opens the directory by path with
  `O_NOFOLLOW` and checks the handle's identity. It enumerates by path and checks the handle's identity and real path
  again after the last entry.
  - **Residual (stated, not claimed away):** a swap-and-restore of the directory between those checks can show names and
    kinds from another directory the daemon can read.
  - The listing grants nothing: names and kinds are advisory metadata. `stat` and `read` resolve each path again,
    independently, through their own walk.
  - The race is registered as a residual (RR-106), and no test claims it is
    refused.
- **Every platform:** a per-entry `lstat` never follows. An entry whose metadata changed while it was read is shown as
  `kind: "other"`.

### 3.4 The rules

| Risk | Rule |
|---|---|
| **Symlinks** | `list` never follows a link. It shows `kind: "symlink"` with `escapes: true` when the target leaves the root or dangles. `stat` and `read` follow a final link only when its text stays lexically under the root and the re-walk from the anchor reaches its target (section 3.9), else `E_CONFLICT` `symlink_escape`. `list` of a linked directory works only on the same condition (`resolveTarget(..., "dir")`). A target is never put on the wire as a path, only as `targetInside: boolean`. |
| **`.git`** | Any path whose requested OR real segments match `matchProtected(...).gitDir` is refused for all three methods: `E_CONFLICT` `git_dir`. `list` leaves out an entry named `.git` (directory or file) entirely. `.git/config` can hold credentials, and git's own state is not the Files module's to show. A symlink whose real target is inside a `.git` is refused the same way. A nested repository's or submodule's own `.git` is refused at any depth; its other files are readable. `.gitignore`, `.gitattributes` and `.gitmodules` are readable (WT-3 may flag them). |
| **Folding** | `.git` and WT-3 match through `foldSegment`, on every host: NFKC, default-ignorable code points removed, case folded, and trailing dots and spaces dropped, plus 8.3 short names where enabled. So `.GIT` and `.Git` are the Git directory on Linux too. This is not `foldName` (NFC and case, by platform), which the broker uses for comparing real paths. The sensitive matcher (3.5) uses `foldSegment` too. |
| **Large files** | `read` returns at most `MAX_FILES_TEXT_BYTES` = 262,144 UTF-8 bytes of text, the protocol's existing per-string ceiling (`MAX_STRING_BYTES`, checked by `guarded`, by `execute`, by the envelope schema and again by the client). The ceiling counts the decoded string's UTF-8 bytes in the structured-clone walk; there is no JSON step, so no quoting or escape overhead. A larger file answers its first part with `complete: false` and its `size`. There are no range reads in v1. The reply is one string of at most 256 KiB plus a few scalars, far inside the 1 MiB message with the envelope. No global limit changes. |
| **Decoding** | The file is opened and `fstat` decides the plan. At most `MAX_FILES_TEXT_BYTES + 1` bytes are read from the descriptor, never by path, which also caps a sparse or growing file. The bytes go through a fatal UTF-8 decoder. When the read is known to be cut, it decodes in streaming mode: an unfinished final sequence is dropped (only that tail), and any malformed sequence in the bytes kept is still refused. At the true end of the file an unfinished sequence is malformed. A NUL or a malformed sequence in the bytes inspected means `binary`. Bytes after the returned part are not inspected: a file with binary content past the first 256 KiB is returned as text with `complete: false`. CRLF and a BOM are kept as they are (the BOM as U+FEFF). |
| **Binary files** | `{ kind: "binary", size, version }` with no bytes. |
| **Suspicious text** | Text goes on the wire raw (a JSON string), because the editor needs the real text. `suspicious: true` when the text holds a code point of `@axis/protocol`'s `CONTENT_REFUSED` set (C0 controls, DEL, C1, U+2028/9, every format character in `CF_RANGES`, including bidi controls, zero-width characters, joiners and tags, and `INVISIBLE_RANGES`). Tab, LF and CR are left out of that set, and so is one U+FEFF at offset 0. An emoji with a zero-width joiner is therefore `suspicious`; the flag is a hint for the editor to show markers (OS-18), never a refusal. Ordinary combining marks do not count. |
| **Protected paths (WT-3)** | The same matcher as `diff` (`matchProtected` with the host's extra rules) flags an entry `protectedPath: true` with `protectedRules` (at most 4 labels, each at most 64 characters). So the tree and the Changes list agree. A read is allowed; the flag matters for writes (DC-1b). |
| **TOCTOU** | `stat` and `read` of a file use `openContained`. After the open, the descriptor must be a regular file with the identity (`dev:ino`) seen at check time, the path must still name it, and the parent must still resolve to the same real place. On Linux the descriptor's own path must equal the authorised real path, and the files adapter refuses (`E_UNAVAILABLE`) when Linux cannot report it; that comparison is a consistency check, while the guarantee is the walk's capability traversal (section 3.9). Any mismatch refuses `E_CONFLICT` `changed`. The bytes come from that descriptor. A directory uses `openContainedDir` (3.2, 3.3). |
| **Special files** | FIFOs, sockets and devices are listed as `kind: "other"` and are never opened. `stat` answers them from `resolveTarget(..., "inspect")`; `read` refuses them (`E_INVALID_ARGUMENT` `not_regular`). The open uses `O_NONBLOCK`, so a FIFO swapped in after the check cannot block the daemon. That is not a deadline for every file system operation (a hung network mount can still stall a call until its timeout). |
| **Names on the wire** | Every entry has a `displayName` from `@axis/protocol` `toDisplayPath`, at most 255 units: control, bidi and zero-width code points become visible `\u{hex}` escapes, a literal backslash and an ellipsis are escaped, and the cut is safe. That is the same convention as `diff`, not the older lossy U+FFFD cleaner. The UI puts it in a text-only sink. `name` is the raw name only when the full joined path would pass the request rules of 3.1 (so the client can send it back). Otherwise `name: null` and `addressable: false`: it is shown, but cannot be opened in v1. |

### 3.5 Sensitive files (advisory)

- **One labelled matcher**, `matchSensitive(segments)`, runs over `foldSegment` forms of BOTH the requested and the real
  segments. In `read` it runs again on the real segments of the opened target. A match on either side counts.
- **Basename rules, at any depth:**
  - `env-file`: `.env`, `.env.*`, `.envrc`;
  - `private-key`: `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `id_rsa*`, `id_dsa*`, `id_ecdsa*`,
    `id_ed25519*`;
  - `credentials-file`: `credentials` (so `.aws/credentials`), `.netrc`, `.pgpass`, `.npmrc`, `.pypirc`,
    `.git-credentials`;
  - `secrets-file`: `secrets.yml`, `secrets.yaml`, `secrets.json`, `*.tfvars`, `*.tfstate`;
  - `password-store`: `*.kdbx`.
- **Ancestor rules:** `secret-store-dir`, for everything under a segment named `.ssh`, `.gnupg`, `.aws`, `.kube` or
  `.docker`. So `.kube/config` and `.docker/config.json` are covered.
- **In `list`:** sensitive entries are listed (the user sees their own file names) with `sensitive: true`.
- **In `read`:** a sensitive file needs `reveal: true`, which the UI sends after the user clicks "Show contents".
  - Without it the answer is `E_CONFLICT` `sensitive`.
  - With it, one `files.reveal` audit event is written BEFORE any byte is returned: the target id, the connection id and
    the fixed rule label, never the path or content. If that write fails, the read fails closed (`E_INTERNAL`).
  - "One event" means one more than the ordinary policy decision row every call gets.
- **Advisory, and said so.** `reveal` is UI friction, not proof of a human click: a compromised authorised renderer can
  send it. That is accepted under ADR 0011 decision 5.8 (the user may view their own secret files) and is not native
  confirmation. If the product ever needs enforced consent, that is a separate, reviewed operation (a higher-tier method
  with the right side effect, or a main-minted single-use ticket bound to the connection, target, version and expiry), not
  a change to this read.
- **Best effort.** The matcher is a closed name set: an arbitrary name, or a hard link with an innocent name, evades it, and
  so does a hard link to a `.git` file. Content is never scanned, logged or cached by the daemon.

### 3.6 `version` and `contentDigest`

- **`version`** is an advisory freshness token, not content identity: an opaque digest of `dev`, `ino`, `size`, `mtimeNs`
  and `ctimeNs` from `fstat` of the SAME descriptor the bytes come from.
  - `read` takes that `fstat` before and after reading. If they differ, it retries once, then refuses `E_CONFLICT`
    `changed`.
  - A same-size in-place rewrite inside one timestamp quantum can leave `version` unchanged, so it must never decide a save
    alone.
- **`contentDigest`** (`sha256:` and 64 lower-case hex, of exactly the bytes returned) comes only with a `complete: true` text reply. It is the
  base a DC-1b save must compare-and-swap on, as the broker's `swap.ts` does today: content digest, rehash and metadata
  check under the write lock.
- A `complete: false` or `binary` reply carries no `contentDigest`, so it cannot authorise an ordinary editor save. DC-1b
  specifies its own atomic-save residuals; a digest alone is not an atomic compare-and-rename.

### 3.7 Bounded work

- **Listing.** `list` enumerates incrementally (`Dir` iteration through the handle) and counts every raw entry. At entry
  20,001 it closes the handle and refuses `E_INVALID_ARGUMENT` `too_large`, before any sort.
  - At most 8 child `lstat` calls run at once.
  - Cancellation is checked between entries. The handle is closed in `finally`, and the request keeps its in-flight slot
    until the work has stopped.
- **Raw names.** On POSIX, entries are read as bytes (`encoding: "buffer"`); a name that is not valid UTF-8 cannot be sent
  back as a path, so it is `name: null`, with a display name decoded with U+FFFD and then escaped. On Windows a name is
  UTF-16 code units. The **sort key** is the raw name, with no folding or normalisation: on POSIX its bytes, in byte order;
  on Windows its UTF-16 code units, compared as units (not as their little-endian bytes, which order differently).
  - **Bound: 1,024 bytes.** The supported file systems give at most: Linux 255 bytes (`NAME_MAX`); APFS 255 code points of
    up to 4 UTF-8 bytes, so 1,020; HFS+ 255 UTF-16 units, so at most 765 UTF-8 bytes through the POSIX API (Apple TN1150);
    Windows 255 units, carried as UTF-16LE, so 510 bytes.
  - A name whose raw key is longer (an unsupported file system) refuses the listing of that directory with
    `E_INVALID_ARGUMENT` `name_too_long`. It is never truncated or skipped.
- **Pages.** Each page enumerates again (at most 20,000 names), sorts by the key, and returns at most 500 entries whose key
  is greater than the cursor's. So one call costs at most one bounded directory read.
- **The cursor** is a compact ASCII string, with no JSON inside, so no name can expand it:

  ```text
  f1.<binding: 32 hex>.<incarnation: 16 hex>.<key: base64url, no padding>
  ```

  - `binding` is the first 32 hex of SHA-256 over an unambiguous tuple (the JSON array `["axis.files.cursor/1", target kind,
    target id, path]`). It names WHICH listing this is. It is not keyed and not a secret: a client that computes it can
    choose a page position, and every call is admitted in full anyway.
  - `incarnation` is the first 16 hex of SHA-256 over the directory's `dev:ino` as opened. It names which directory object
    was listed. It is an opaque freshness hint; a low-entropy inode number can be guessed, and no privacy is claimed.
  - `key` is the last returned sort key, exact and never truncated: at most 1,024 bytes, so at most 1,366 characters.
    Windows keys are UTF-16LE.

  The whole cursor is at most 3 + 32 + 1 + 16 + 1 + 1,366 = 1,419 characters, and the schema bound is 1,419. The schema
  matches the strict shape `^f1\.[0-9a-f]{32}\.[0-9a-f]{16}\.[A-Za-z0-9_-]{0,1366}$`. The handler then decodes the key
  strictly and refuses: non-canonical base64url (a length of 1 mod 4, or nonzero trailing bits); a key over 1,024 bytes; on
  Windows, an odd length or a lone surrogate.
  - A cursor that fails the shape or decoding, or whose `binding` names another target or path (a replay across
    listings), is `E_INVALID_ARGUMENT` `bad_cursor`.
  - A cursor whose `binding` matches but whose `incarnation` does not (this path is now another directory) is `E_CONFLICT`
    `changed`. The two cases never share a refusal.
  - Every cursor the server makes passes this request validation and advances: the next page starts strictly after the
    key, so no entry repeats, and the key is the entry's own, so none is skipped. Names added or removed between pages are
    seen or missed by their sort position: there is no snapshot.
- **Inherited limits:** 16 requests in flight and 100 messages per second (burst 200) per connection, and 64 connections.
  Files also applies the daemon-wide 32-call admission and settlement limit in section 3.8.
- **MethodSpecs**, all three: `sideEffect: "read"`, tier 0 (`list`, `stat`) or 1 (`read`), `idempotency: "none"` (so the
  pipeline never keeps a reply, and no content is replayed or stored), timeout 15 s.

### 3.8 Admission descriptors: ownership and settlement

The anchored root (section 2) is a set of open descriptors whose numbers are used in `/proc/self/fd/N/...` paths. Linux
reuses a closed descriptor's number immediately, so a path formed after a close could name another object. And a timeout
does not stop work already started: the binding reader's 2 s race returns while its filesystem calls continue. So the
descriptors have one owner, a fixed budget, and a settlement rule.

- **The owner.** Each files call has one `Admission` object, created by the files handler (host code, not the broker).
  It holds every descriptor the call opens:
  - the root directory;
  - for a workspace, its common directory and its admin directory (`<commonDir>/worktrees/<name>`);
  - for the binding checks, the project root;
  - the listing's directory handle and its enumeration handle (`opendir` of `/proc/self/fd/N`), or the read's file
    descriptor;
  - the walk's handles: at most two at once (the next component is opened, then the previous closed), and link
    classifications in a listing run ONE at a time, each with its own two.

  That is at most **8 per call** (4 admission, 2 listing, 2 walk), the peak of a deep listing with internal links.
  Admission's other opens are transient and one at a time: `worktrees` (closed once the admin directory is open) and each
  small file read (`.git`, `commondir`, `gitdir`, at most 4 KiB, bounded by the read buffer). So admission peaks at 5, and
  the final check, which reads small files again, runs after the listing's or read's handles are released. Walk
  handles, late opens and enumeration handles are owned and settled like the others. Each successful open is registered with the owner in the same synchronous step as its
  resolution, so a partial admission (a failure after the first open) still owns what it opened.
- **The broker borrows.** The broker receives the anchor as an object, never a number it can keep. It cannot close the
  anchor or retain it past the call. Each lookup the broker or the binding seam makes through an anchor:
  - registers itself as pending with the owner;
  - checks synchronously that the owner is still open before forming the `/proc/self/fd/N/...` path;
  - uses that path in the same system call, and leaves the pending set in `finally`.

  After the owner starts closing, a new lookup refuses (`E_UNAVAILABLE`) instead of forming a path.
- **Settlement.** On every exit (success, refusal, exception, cancellation, disconnect, timeout), the owner:
  1. stops new lookups;
  2. waits until every pending lookup and open has settled, including the binding reader's calls that continue after its
     own timeout;
  3. closes each descriptor exactly once. An open that completes after closing began is closed as soon as it arrives.

  The reply (a refusal, say) may be sent before settlement. The descriptors and the call's slot are released only after
  it. A hung file system can therefore keep a slot charged, but never starts replacement work.
- **The budget.** All files calls share one daemon-wide limit of **32 calls in settlement or flight**, and one project
  (a workspace counts as its own project) holds at most **8** of them. A call over either limit refuses at once with
  `E_UNAVAILABLE` and opens nothing. The call's deadline or cancellation reaches admission as a signal: admission stops at
  its next step and refuses `E_UNAVAILABLE`. A system call already in flight cannot be interrupted, so its slot stays
  charged until it returns; the per-project limit keeps one hung mount from taking every slot. So files holds at most
  32 x 8 = 256 descriptors, whatever the 16-per-connection and 64-connection limits allow. The files module shows this
  `E_UNAVAILABLE` (like any other from the daemon) as a neutral "not available right now, try again" sentence, true for
  both causes; a distinct code for the budget would change an existing refusal, a new major version under ADR 0003 D2, not
  an additive fix.
  The discard's file system (DC-4f) takes its slots from the SAME limit (one per discard or restore, for the whole call),
  so a project's file pressure is one number: with a discard running, a read of that project is refused only when the
  project's other 7 slots are taken too, and it sees the same neutral sentence. The discard methods answer a full limit
  with their own bare `E_BACKPRESSURE` (a new method's answer, not a change to files').
- **No inheritance.** Node opens these descriptors close-on-exec. They are never passed as child stdio, and files runs no
  child process with them open. A test checks the flag in `/proc/self/fdinfo` and that an exec'd child does not inherit
  the anchor.
- **A root renamed away.** The anchor follows A's inode, and every lookup goes through it (section 3.9). So a read reaches
  only objects through A's handle, wherever A now is; the anchor's `readlink` path is a label and a consistency check. The registered-path invariant is kept beside it: at admission and at the final check,
  `realpath(row path)` must be the registered path, and its `dev:ino` must equal the anchor's. So:
  - a persistent move or replacement refuses;
  - a move during the call that is restored before the final check serves A or refuses, never B;
  - a rename is not instantaneous revocation: what was already read from A in this call may be served.
- **The binding through the anchor.** `readRepositoryBinding` is not called with a `/proc/self/fd/N` path (its
  `realpath(path) === path` check would refuse every root). Its `BindingFs` seam is given descriptor-relative operations,
  and the result is compared with the canonical registered `path` and `commonDir`. `bindingMatches` and the realpath check
  are unchanged.
- **Every lookup anchored.** Each later lookup is a step of the walk of section 3.9:
  - the components of the requested path;
  - the target of an internal symlink, re-walked from the anchor;
  - the open of the leaf;
  - the after-open checks.

  Nothing resolves by name through a descriptor path, and nothing opens the original absolute path. A `/proc/self/fd`
  failure refuses (`E_UNAVAILABLE`): there is no unanchored fallback. The `.git`, `dev:ino` and fd-path checks all stay.

### 3.9 The anchored walk (Linux)

`realpath`, and any resolution by name, are never applied to a descriptor path. glibc's `realpath` reads
`/proc/self/fd/N` as a STRING (the directory's current path) and resolves the rest by name, so a rename during the call
could steer it to another directory's layout. Only kernel-resolved lookups of ONE name relative to an open handle are used:
`open` or `lstat` of `/proc/self/fd/<dirfd>/<name>`. There the kernel follows the magic link to the descriptor itself, then
looks up one name in that directory.

- **Component by component.** A path is walked from the anchor. Each directory component is opened
  `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` through the previous handle, and its identity taken from that handle. The leaf is
  opened `O_NOFOLLOW` (or `lstat`ed) through its parent's handle. Each intermediate handle is closed once the walk has
  passed it.
- **Symlinks.** A symlink at an INTERMEDIATE component is refused (`symlink_escape`), never followed, in every method: a
  parent that is a link at resolve time, or one swapped in before the open, reaches nothing. Only the final name may be a
  link. Its TEXT is read (`readlink` through the parent handle) and checked lexically:
  - an absolute target must lie under the root's registered canonical path;
  - `..` is resolved against the walked components and never climbs above the root;
  - otherwise `symlink_escape`.

  The walk then restarts from the anchor with the joined components, whose own components must be link-free, at most 40
  hops. A final link to a directory is listed through only where `list` follows links (section 3.4); a read follows only
  a final link to a file.
- **Real paths only from handles.** Where a real path is needed (the fd-path check, the `rel` text), it comes only from
  `readlink("/proc/self/fd/<handle>")` of that handle itself, after it is open. It is compared with the anchor's own
  `readlink` as a consistency check and used as a label, never as the security claim.
- **Handles across a restart.** At most two walk handles are open at any instant: the next component's is opened, then the
  previous one closed. When the final name is a link, every walk handle is closed BEFORE the walk restarts from the anchor,
  so a restart adds nothing to the peak of section 3.8 (a link classification in a listing holds its own two, one
  classification at a time).
- **The anchor on every use.** The anchor's `dev:ino` (`lstat("/proc/self/fd/<anchor>/.")`) is checked at the start of
  every walk and before every open. A mismatch means the descriptor number was closed and reused, or replaced, and refuses.
  So does a closed anchor (`anchor_closed`, sent as `E_UNAVAILABLE`), and so does `/proc/self/fd` being unusable.
- **No by-name step anywhere:** not for the parent, not for a followed link's target, not for the after-open checks.
- **What the walk guarantees, exactly: capability traversal.** Every object it opens was reached from the anchor, one
  directory handle at a time, through names that were real, non-link directories when they were opened. It does NOT prove
  that the whole chain still descends from the root at the instant the leaf is opened.
  - A directory already opened (say `A/sub`) can be renamed out of A by a same-user process, its leaf opened there, and
    `sub` put back before the after-open checks: every identity check passes.
  - Node has no `openat2` with `RESOLVE_BENEATH`. A stronger mechanism needs a native helper, a future hardening option
    for the native work (OS-21, OS-3p).
  - The `readlink` real paths are labels and a cheap consistency check, never the security claim. A string prefix can be
    fooled by moving A onto a sampled prefix.
  - The `.git` and sensitive classifications are by the walked names, so they share this limit.
  - This is RR-115, within the same-user scope of RR-88: a process that can rename the user's project directories can
    already read them.

## 4. The wire

```text
list { target, path, cursor? }
  -> { entries: Entry[], nextCursor?: string }
     Entry = { name: string | null, displayName, addressable, kind: "file" | "dir" | "symlink" | "other",
               size?: number (files), executable?: boolean (files),
               escapes?: boolean (symlinks: the target leaves the root or dangles),
               sensitive: boolean, protectedPath: boolean, protectedRules: string[] }

stat { target, path }
  -> { kind, size, executable, version, sensitive, protectedPath, protectedRules, targetInside? (symlink) }
     No times, no inode numbers, no owner on the wire.

A worst-case `list` reply (500 entries with every field at its bound, and a maximum cursor) measures 978,558 bytes in the
message walk, of 1,048,576; a protocol test pins it. A cut read's `size` is the `fstat` size before the read; a file
growing while it is read can make a `complete: false` text longer than `size`.

read { target, path, reveal?: true }
  -> { kind: "text", text, size, complete, suspicious, version, contentDigest? (complete only) }
   | { kind: "binary", size, version }
```

Every schema is `guarded` and strict, as the other contracts are. `reveal` is only `true`. Scalars are bounded (`size` a
safe integer, labels at most 64 characters, `displayName` at most 255).

## 5. Errors on the wire

A handler cannot raise `E_POLICY_DENIED`: the daemon turns it into `E_INTERNAL` (`daemon/src/errors.ts`), because that
code belongs to the daemon's own audited policy decisions. A `BrokerError` also becomes `E_INTERNAL` if it escapes. So
the files handlers use handler codes only, with one closed reason enum exported from `@axis/protocol`
(`filesReasonSchema`):

| Code | Reasons |
|---|---|
| `E_NOT_FOUND` | `not_found` (no such path, or the target is not available to this caller) |
| `E_CONFLICT` | `git_dir`, `symlink_escape`, `sensitive`, `changed` |
| `E_INVALID_ARGUMENT` | `invalid_path` (the handler's lexical layer), `not_regular`, `not_a_directory`, `too_large`, `bad_cursor`, `name_too_long` |
| `E_UNAVAILABLE`, `E_CANCELLED`, `E_INTERNAL` | no reason |

- **The mapper is an exhaustive `switch` over the broker's `Reason` type**, so a new broker reason fails the typecheck
  until it is mapped:

  | Broker reason | Wire |
  |---|---|
  | `not-found`, `unregistered`, `root-moved`, `root-in-repository` | `E_NOT_FOUND` `not_found` |
  | `symlink-escape`, `symlink-dangling`, `outside-root` | `E_CONFLICT` `symlink_escape` |
  | `swapped`, `stale`, `path-changed` | `E_CONFLICT` `changed` |
  | `not-regular` | `E_INVALID_ARGUMENT` `not_regular` |
  | `invalid-path`, `dotdot`, `backslash`, `drive-prefix`, `unc-or-device`, `win-name`, `invalid-call` | `E_INVALID_ARGUMENT` `invalid_path` |
  | `aborted` | `E_CANCELLED` |
  | every other reason (`fs-error`, `hardlink`, `exists`, `too-large`, and the approval, tool and git reasons a read never reaches) | `E_UNAVAILABLE` |
- **Generic errors.** A request the schema refuses is the envelope's own `E_INVALID_ARGUMENT` before any handler runs. The
  generic envelope errors (cancel, timeout, backpressure, unavailable, internal) are separate from this set.
- **Messages are fixed.** Error text never holds a path. Nothing from a file system error (message, `cause`, a getter) is
  copied into a reply or a diagnostic.

## 6. What it never does

- No write, no create, no `chmod`, no git command on content, no program of the repository.
- No path out of the root on the wire: a symlink's target is a boolean, never a string.
- No path, name or content in logs or audit rows (`files.reveal` carries ids and a rule label).
- No caching of content in the daemon: every read opens the file again, and `idempotency: "none"` keeps the pipeline from
  keeping replies.
- No following of an intermediate symlink, in any method, and no following of a final link whose text leaves the root
  lexically.
- No route into a model prompt or the messaging path: user-selected secret-file display (3.5) is a separate behaviour from
  the vault and provider credential isolation (1b/L11), which a file-name list does not establish.

## 7. Residuals

This note's residuals are RR-105, RR-106 and RR-115. Allocation, checked 2026-11-29 against main and the open branches:
RR-102 to RR-104 and RR-113 are DC-4's, RR-108 and RR-109 PV-N2's, RR-110 DC-3b's, RR-111 OS-3p's, RR-112 OS-7's and RR-114
OS-3b's. Each number is rechecked when the code registers it.

- **RR-105, macOS root swap-and-restore** (section 2): a swap of the whole root around one call is not refused there.
- **RR-106, macOS and Windows listing** (section 3.3).
- **RR-115, directory reparenting during a call** (section 3.9): the walk is capability traversal, not current-tree
  containment at the open; the same-user scope of RR-88.

- **Hard links.** A file replaced by a hard link to a file elsewhere on the same file system, between the user's last
  listing and a read, is read: a hard link is a real name inside the root. Neither `.git` nor the sensitive rules see an
  innocently named hard link (to `.git/config`, say). Writes (DC-1b) refuse a file with more than one link; reads do not,
  as `@axis/broker` does today.
- **macOS and Windows reads:** there is no descriptor path, so `read`'s after-open check relies on the identity and path
  checks only (part of RR-106).
- **Binding strength.** `gitDirId` is `dev:ino` of the `.git` directory. A deleted and recreated `.git` that gets the
  same inode number, a replacement that keeps or moves the original `.git` along, or a mount presenting the same identity is
  not told apart. Repositories are told apart by this identity, not cryptographically.
- **Mounts.** This is path confinement, not mount isolation: a mount point or bind mount inside the root is inside.
- **Contents are not frozen.** A descriptor that passed its checks keeps reading the same inode, but an in-place writer can
  change the bytes while they are read. 3.6 detects a change it can see in the metadata; it is not a snapshot.
- **Windows** junctions and reparse points are tested on POSIX fixtures only (as FT-1's gate notes, 1a/L27). Native
  Windows behaviour is unverified until run there.

## 8. Tests (written first)

The acceptance tests and the mutants to kill are in `docs/design/files-contract-tests.md`, a part of this contract.
