# Security Audit – @faigle/node-red-contrib-file

Date: 2026-11-04 · Scope: `src/file-read.{js,html}`, `src/file-write.{js,html}`, `src/file-transfer.{js,html}` · Threat model: msg/runtime data untrusted, flow author trusted.

## Summary

| ID          | Severity | Category              | Title                                                                                                                                                   | Status                       |
| ----------- | -------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| SEC-FILE-01 | Low      | Path traversal        | Dynamic mode and msg-typed paths give msg unrestricted read/write/append/copy/move/delete; the sidebar help has no warning                              | Open                         |
| SEC-FILE-02 | Medium   | Resource exhaustion   | file-read reads the whole file synchronously with no size limit and no file-type check: one msg can crash or freeze the runtime                         | Open                         |
| SEC-FILE-03 | Low      | Path traversal        | Symlinks at the final path component are followed for read, write, append and copy                                                                      | Open                         |
| SEC-FILE-04 | Low      | Resource exhaustion   | file-write/file-transfer open FIFOs in the libuv threadpool; four messages stall all asynchronous I/O                                                   | Open                         |
| SEC-FILE-05 | Low      | SSRF / Path traversal | Windows UNC and device-namespace paths are not rejected                                                                                                 | Open (not verified on Linux) |
| SEC-FILE-06 | Info     | Path traversal        | Verified: literal msg paths, string-only read paths, NUL rejection, no msg-set mode/flag/encoding, symlink-safe delete and move, no prototype pollution | Guarded                      |
| SEC-FILE-07 | Info     | Command injection     | Verified: no `child_process`/`eval`; shell metacharacters stay literal                                                                                  | Guarded                      |
| SEC-FILE-08 | Info     | Authorization         | Verified: no HTTP endpoints, no credentials                                                                                                             | Guarded                      |

The nodes do not claim a containment boundary, so no finding is a bypass of an intended restriction. The one Medium finding is a single-message denial of service.

## Findings

### SEC-FILE-01 – Dynamic mode and msg-typed paths give msg unrestricted file operations

- **Severity / Category**: Low (documented by-design behavior) / Path traversal
- **Location**: `src/file-read.js:65-92` (dynamic `msg.file.path`, `msg.file.action`), `:122`, `:127`, `:132`; `src/file-write.js:104-111` (dynamic `action`, `path`, `data`, `createDir`), `:129`, `:147`, `:155`; `src/file-transfer.js:62-69` (dynamic `action`, `source`, `destination`, `createDir`), `:104`, `:124`, `:133`, `:163`; help text `src/file-read.html:146`, `src/file-write.html:173`, `src/file-transfer.html:201`
- **Precondition**: **Load from msg.file** is enabled, or a static path field uses type `msg` (or a JSONata expression built from msg data), and the msg carries untrusted data.
- **Impact**: Paths are only `path.normalize`d; absolute paths and `..` are accepted, and there is no base-directory option. msg can:
    - read any file the runtime account can read, including `~/.node-red/flows_cred.json` together with `.config.runtime.json` (the credential secret), SSH keys and `.env` files;
    - learn whether any path exists, and its `fs.Stats`;
    - write or append any writable file, for example `~/.node-red/settings.js`, a module under `~/.node-red/node_modules`, `~/.bashrc` or `~/.ssh/authorized_keys`. That is code execution on the next restart or login when msg also controls `data`;
    - copy, move or delete any file;
    - create directory chains (`createDir`).

    Writes, copies and moves overwrite existing targets without an overwrite flag (`writeFile` flag `w`, `copyFile` without `COPYFILE_EXCL`, `rename`). The README ("Errors and operational boundaries") says "This is not a filesystem sandbox" and asks flows to validate untrusted paths. The sidebar help that flow authors read in the editor has no warning.

- **Evidence**: test `SEC-FILE-01 [open] the help of every node warns that msg-supplied paths are not sandboxed` in `test/security_spec.js`.
- **Recommendation**: Add an optional allowlist root ("Base directory" per node, or a runtime setting such as `RED.settings.faigleFileRoots`). When it is set, resolve every path against it, `realpath` the longest existing prefix and reject results outside it, so `..`, absolute paths and symlinks cannot escape. Consider an "overwrite" option for write, copy and move. Add a sentence to each node's help: "With Load from msg.file the message can name any path the Node-RED user can access. Paths are not sandboxed."

### SEC-FILE-02 – file-read loads files synchronously with no size limit and no file-type check

- **Severity / Category**: Medium / Resource exhaustion
- **Location**: `src/file-read.js:122` (`file.data = fs.readFileSync(filename)`); nothing checks size or type first
- **Precondition**: Read action with a path chosen by msg (dynamic `msg.file.path`, or a static Source typed `msg`/JSONata). It also applies to a configured path where an untrusted party can place a large file or a FIFO.
- **Impact**: One message can take down the whole runtime:
    - **Devices and endless streams** (`/dev/zero`, `/dev/urandom`, a FIFO fed by a writer): Node's 2 GiB guard applies only to regular files with a known size, so `readFileSync` keeps reading until memory runs out. Reproduced with a sandbox FIFO fed by `yes`: the event loop froze, RSS was 0.48 GB after 1 s and 1.4 GB after 3 s, and growth continued until the process was killed.
    - **FIFO without a writer**: `open()` blocks the main thread forever. Reproduced: no timer ever fired again, and `timeout` had to kill the process.
    - **Regular files**: up to 2 GiB per message is read synchronously into one Buffer. Concurrent messages add up, and Node-RED deep-clones the message, Buffer included, for every additional wire.
- **Evidence**: tests in `test/security_spec.js`, both run without `.skip` and failing for the stated reason:
    - `SEC-FILE-02 [open] file-read refuses a non-regular file (FIFO) without opening it for reading`. The test fs records the `readFileSync` of the FIFO and rejects it instead of blocking.
    - `SEC-FILE-02 [open] file-read rejects a file larger than its configured maxSize without reading it`. The 64-byte file is read and sent despite `maxSize: 16`.

    The freeze and memory-growth reproductions were run manually in child processes on a sandbox FIFO, with a timeout.

- **Recommendation**:
    - Open with `O_RDONLY | O_NONBLOCK`, `fstat` the handle, and reject `!stats.isFile()` with a coded error.
    - Reject `stats.size > maxSize` with `FILE_TOO_LARGE`. `maxSize` should be a node property in bytes, with a default such as 64 MiB and `0` meaning unlimited.
    - Read asynchronously with a byte cap that still holds if the file grows while it is read.
    - The open tests assume the names `maxSize` and `FILE_TOO_LARGE`. Adjust them if the fix chooses others.

### SEC-FILE-03 – Symlinks at the final path component are followed

- **Severity / Category**: Low / Path traversal
- **Location**: `src/file-read.js:122`, `:127`, `:132`; `src/file-write.js:147` (`appendFile`), `:155` (`writeFile`); `src/file-transfer.js:124`, `:140` (`copyFile`, both source and destination)
- **Precondition**: The flow author configured static paths in a directory where an untrusted local party can create entries, such as a shared drop folder or `/tmp`. Or the paths come from directory-watch events in such a folder.
- **Impact**: A planted `out/report.txt -> ~/.node-red/settings.js` makes the next write, append or copy-to overwrite the link's target with flow data. Checked in a sandbox: `writeFile`, `appendFile` and `copyFile` write through a destination symlink. A planted link in an input folder makes file-read return the content of a file outside that folder, which the flow may then forward. `createDir` uses an `existsSync` and then `mkdirSync` sequence (`src/file-write.js:129`, `src/file-transfer.js:104`), a harmless TOCTOU. Delete (`unlink`) and move (`rename`) act on the link itself (guarded).
- **Evidence**: code review and the sandbox check above. The guards `deleting a symlink removes only the link` and `a move onto a planted symlink replaces the link` pin the safe cases.
- **Recommendation**: Offer a "Do not follow symlinks" option. With it, `lstat` and refuse symlinks before reading, open write and append targets with `fs.constants.O_NOFOLLOW`, and write through a temporary file plus `rename` (which also makes writes atomic). Use `COPYFILE_EXCL` where overwrite is not wanted.

### SEC-FILE-04 – FIFOs block libuv threadpool workers in file-write and file-transfer

- **Severity / Category**: Low / Resource exhaustion
- **Location**: `src/file-write.js:147`, `:155`; `src/file-transfer.js:124`, `:140` (`copyFile` opens a FIFO source for reading)
- **Precondition**: A msg-chosen path names an existing FIFO that has no peer. Such paths are uncommon but exist: application FIFOs in `/run` or `/tmp`, and pipe entries under `/proc/<pid>/fd/`.
- **Impact**: Each message holds one libuv threadpool thread indefinitely; there are 4 by default. After four messages, all asynchronous `fs`, `dns.lookup`, `crypto` and `zlib` work in the runtime stalls: context file store, flow saves, other file nodes. The blocked threads cannot be cancelled. Reproduced: after four `writeFile` calls on a sandbox FIFO, an unrelated `fs.stat` never completed while the event loop kept running.
- **Evidence**: manual reproduction in a child process with a timeout.
- **Recommendation**: `stat` existing targets and copy sources first, and reject non-regular files. Alternatively open with `O_NONBLOCK` and `fstat` before writing.

### SEC-FILE-05 – Windows UNC and device-namespace paths are not rejected

- **Severity / Category**: Low / SSRF, Path traversal
- **Location**: `src/file-read.js:108`, `src/file-write.js:124`, `src/file-transfer.js:77`, `:88` (`path.normalize` is the only processing)
- **Precondition**: The runtime runs on Windows, and the path comes from msg.
- **Impact**: `\\attacker\share\x`, or `//attacker/share/x`, which `path.win32.normalize` turns into the same UNC path (checked), makes Windows open an SMB session to a host the attacker chooses. That exposes the service account's NTLM challenge-response (capture or relay). A write to a UNC path also sends flow data to that host. The `\\?\` and `\\.\` device namespaces bypass normal path parsing.
- **Evidence**: not reproducible on this Linux host. Only the `path.win32.normalize` behavior was checked.
- **Recommendation**: On `win32`, reject paths whose parsed root starts with `\\` unless the flow author explicitly allows them.

### SEC-FILE-06 – Verified path-handling properties (guards)

- **Severity / Category**: Info / Path traversal
- **Location**: `src/file-read.js:49-57`, `:103-108`, `:139-142`; `src/file-write.js:88-101`; `src/file-transfer.js:46-57`, `:133`, `:163`
- **Evidence**: `[guard]` tests in `test/security_spec.js`:
    - dynamic mode uses `msg.file.path` literally; `pathType` and `sourceType` are ignored, so msg cannot make the node evaluate `env`, `global` or `jsonata`
    - a msg-typed path value is used literally and not evaluated again
    - file-read rejects non-string paths (Buffer, object) with `INVALID_PATH` before any fs call
    - a NUL byte in a read or write path is rejected (`ERR_INVALID_ARG_VALUE`) before any I/O
    - msg cannot set the mode, open flag or encoding of a write (`mode: 0o4777`, `flag: 'a'`, `encoding: 'base64'` are ignored, and the created file has no execute, setuid or setgid bits)
    - deleting a symlink removes only the link, and a move onto a planted symlink replaces the link, not its target
    - an own `__proto__` key in `msg.file` does not pollute `Object.prototype`; merges use object spread

### SEC-FILE-07 – No command execution (guards)

- **Severity / Category**: Info / Command injection
- **Evidence**: `SEC-FILE-07 [guard] no child_process, eval or shell is used by any node` (source scan) and `SEC-FILE-07 [guard] shell metacharacters and option-like names are used as literal file names` (`$(touch pwned)`, `a;touch pwned`, `` `touch pwned` ``, `--force`).

### SEC-FILE-08 – No HTTP endpoints or credentials (guards)

- **Severity / Category**: Info / Authorization
- **Evidence**: `SEC-FILE-08 [guard] the nodes register no HTTP admin or HTTP node endpoints` loads every node module with a recording `RED`. It also scans the JS and HTML for `httpAdmin`, `httpNode` and `credentials:`.

## Category review

### SSRF

No network code: the nodes require only `fs`, `path` and `@faigle/node-red-runtime-utils`. The only outbound effect is Windows SMB for UNC paths (SEC-FILE-05). Result: no SSRF on POSIX.

### Path traversal

| Node          | msg-controllable inputs                                                                                                                                    | Root/base concept |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| file-read     | dynamic: `msg.file.path`, `msg.file.action` (`src/file-read.js:65-92`); static: Source when typed `msg` or JSONata                                         | none              |
| file-write    | dynamic: `msg.file.action`, `.path`, `.data`, `.createDir` (`src/file-write.js:104-111`); static: File name and Data when typed `msg` or JSONata           | none              |
| file-transfer | dynamic: `msg.file.action`, `.source`, `.destination`, `.createDir` (`src/file-transfer.js:62-69`); static: Source/Destination when typed `msg` or JSONata | none              |

- `..`, absolute paths and drive forms are accepted as given. No restriction exists to bypass (SEC-FILE-01).
- Symlinks: SEC-FILE-03 covers the followed cases. Delete and move are link-safe (guarded).
- NUL bytes are rejected by Node (guarded). Windows forms: SEC-FILE-05.
- There is no overwrite flag; write, copy and move replace existing files. Mode, flags and encoding cannot be set from msg (guarded).
- `createDir` from msg is truthiness-checked, so the string `'false'` creates directories. Only parent directories are created, so this is harmless.
- Static typed inputs are checked against a whitelist before evaluation (`src/file-read.js:49-57`, `src/file-write.js:88-101`, `src/file-transfer.js:46-57`). Dynamic mode never evaluates msg values as typed inputs (guarded).
- The legacy string parser for `msg.file.action` matches substrings, so `'thread'` selects read. msg already controls the action in dynamic mode, so this adds no capability. It is documented in the README.
- Prototype pollution: only object spreads of msg data (`src/file-read.js:139-142`, `src/file-write.js:149`, `:157`, `src/file-transfer.js:127`, `:147`, `:154`, `:166`) (guarded). Output paths come from the editor and go through `RED.util.setMessageProperty`.

### Command injection

No `child_process`, `vm`, `eval` or `new Function`. Paths and data reach only `fs` APIs, so leading `-` and shell metacharacters have no meaning (SEC-FILE-07 guards). Object data is serialized with `JSON.stringify` (`src/file-write.js:134`); a msg from JSON carries no functions.

### Resource exhaustion

- Unbounded synchronous read: SEC-FILE-02 (Medium).
- Threadpool stall through FIFOs: SEC-FILE-04.
- `existsSync` and `statSync` do not block on FIFOs.
- Write size is the size of the msg data, which already sits in memory.
- No timers or listeners are created per message. The status helper keeps one timer per node and clears it on close.
- Close handling (`closing` flag; the cross-device move stops between steps) is covered by `test/close_spec.js`. A running synchronous read cannot be interrupted.

### TLS handling

Not applicable: no network connections.

### Authorization

- No `RED.httpAdmin`/`RED.httpNode` routes and no `credentials` (SEC-FILE-08).
- Examples contain no secrets.
- Errors include paths and native messages, which editor users and Catch nodes see. A msg sender who receives the error output can probe whether paths exist (Info). The dynamic `exists` action already allows that by design.
- file-write and file-transfer set status text to the error code only.

### Dependency usage

- No third-party runtime dependency besides `@faigle/node-red-runtime-utils@0.6.9`. Its `getTypedProperty` is only called with editor-chosen types in static mode, so msg cannot select a type.
- Node `fs` defaults matter:
    - `readFileSync` with no limit (SEC-FILE-02)
    - write flags without `O_NOFOLLOW` (SEC-FILE-03)
    - `copyFile` without `COPYFILE_EXCL` (overwrites)

## Test mocking review

| External dependency                  | How tests replace it                                                                                                                                    | file:line                                                                                                                                                                                                                                                                                                                                                                       | Network guard result |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Filesystem (file nodes)              | Real fs under `test/data/…` or `os.tmpdir()`; typed-input and close tests give the nodes a confining fs facade that rejects paths outside the case root | `test/file-read_spec.js:9-16`, `test/file-write_spec.js:8-9`, `test/file-transfer_spec.js:9-11`, `test/characterization_spec.js:37`, `test/close_spec.js:26-85`, `test/typed-inputs_spec.js:97-152`, `test/examples_spec.js:15`; new `test/security_spec.js` (mkdtemp sandbox, confining fs with FIFO guard; `mkfifo` is the only binary used, to create a FIFO in the sandbox) | no attempts          |
| Node-RED runtime / HTTP              | `node-red-node-test-helper` in-process, admin server on `127.0.0.1` port 0                                                                              | `node_modules/node-red-node-test-helper/index.js:100-101`                                                                                                                                                                                                                                                                                                                       | loopback only        |
| git / npm / npx (husky hook)         | Fake shell scripts on `PATH` in a temp fixture; hook run with `sh -e`                                                                                   | `test/pre-commit_spec.js:14-50`, `:62`                                                                                                                                                                                                                                                                                                                                          | no attempts          |
| Chromium / Playwright (visual tests) | Not part of `npm test` (`test/visual/*.spec.js` does not match `*_spec.js`); local server on `127.0.0.1`                                                | `test/visual/server.js:69`                                                                                                                                                                                                                                                                                                                                                      | not run              |

No test needs real credentials, external network, Docker or external binaries; the package has no external services. Orchestrator baseline: 198 passing plain and under the network guard, no `file.net.jsonl` written (no non-loopback attempts). `test/security_spec.js` under the guard: 11 passing, 3 pending, empty log.

## Dependencies

`npm audit` was run on 2026-11-04 against the committed `package-lock.json`: 66 advisories in
total. The lockfile was **not** changed. A concurrent session is editing `package.json` and dev
dependencies in this package, so dependency fixes are deferred until that work lands.

**Shipped runtime tree** (`dependencies`): None. The runtime dependencies (`@faigle/node-red-runtime-utils`) have no open advisories.

**Dev / host tree**: 66 advisories (2 critical, 19 high, 41 moderate, 4 low), all reached through the `node-red@5.0.1` devDependency locked in this package. npm counts them even with `--omit=dev`, because `@faigle/node-red-runtime-utils` declares `node-red` as a peer, so npm also flags the helper itself. The most severe:

- `jsonata` 2.0.6: several critical "arbitrary code execution via crafted JSONata
  expressions" advisories, plus `$toMillis` resource exhaustion (fixed in 2.2.1).
- `proxy-addr` 2.0.7: critical IP spoofing (fixed in 2.0.8).
- High: `node-red` / `@node-red/*`, `undici`, `multer`, `body-parser`, `follow-redirects`, `axios`, `brace-expansion`, `tar`, `js-yaml`, `fast-uri`.

These packages are not shipped (the `files` whitelist contains no `node_modules`, and Node-RED is
the host), but the advisories still matter in two places:

- In the test environment.
- On every Node-RED host this package runs on. The nodes' `jsonata` typed inputs are evaluated by
  the host's `@node-red/util`. Under this audit's threat model only the flow author writes
  expressions, but msg data flows into them. Run on Node-RED ≥ 5.0.8 (or ≥ 4.1.16 on the 4.x
  line), and consider raising the documented minimum accordingly.

**Fix (deferred, run once the concurrent dev-dependency work is done)**:

```sh
npm update node-red            # devDependency ^5.0.1 → 5.0.9 (newest 5.x)
npm audit && npm test
```

`npm audit fix --dry-run` currently aborts with `EALLOWREMOTE`. npm 12.2.1's default
`allow-remote=none` refuses the `npm` tarball that `@node-red/registry` depends on. If the
targeted updates above hit the same error, deciding whether to relax `allow-remote` for that
install is a maintainer decision. It was not changed during this audit.
