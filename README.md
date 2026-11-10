# @faigle/node-red-contrib-file

Node-RED nodes that read, write, copy, move and delete files on the local filesystem.

## Install

In your Node-RED user directory (usually `~/.node-red`), then restart Node-RED:

```sh
npm install @faigle/node-red-contrib-file
```

Requires Node-RED 4.x or 5.x on Node.js 20, 22 or 24. The nodes appear in the **storage** category.

## Nodes

Errors go to Catch nodes as `msg.error` (with `msg.error.code` when known), and no message is sent.
A typed field set to a type the editor does not offer fails before anything is touched
(`INVALID_CONFIGURATION` for path and data fields). Paths are normalized with the host's rules; dot
segments are resolved and spaces are kept.

### Optional results and migration

The **Output** fieldset selects a `msg`, `flow` or `global` destination. Enter `file`, not
`msg.file`, for a message property. Blank, whitespace-only or absent targets disable result writes,
not filesystem operations or message forwarding. New-node suggestions are not runtime fallbacks.
Only an existing object at the selected destination is merged; unrelated fields stay unchanged.

For existing flows, explicitly select `file` to retain the previous metadata location. file-write
stores this result destination as `output/outputType`; its existing `target/targetType` still selects
the filesystem path. file-read and file-transfer use `target/targetType` for results. Delete now
reports `success` inside the selected result, not a separate boolean in `msg.payload`.

### file-read

Reads a file, checks whether it exists, or returns its stats, in any combination. A read returns a
Buffer and is limited by **Max file size**.

**Input:** any message triggers the node. With **Load configuration from msg.file**, the request is
`msg.file = { action, path }`; `action` is `read`, `exists`, `stat`, or an array of them.

**Output:** the optional **Target** (new-node suggestion `msg.file`) receives the file metadata (`filetype: 'file'`, `path`,
`dir`, `base`, `name`, `ext`) plus `data`, `exists` or `stats`, merged into its current value.

| Option                           | Default       | Description                                         |
| -------------------------------- | ------------- | --------------------------------------------------- |
| Load configuration from msg.file | off           | Ignore Actions and Source path; read `msg.file`.    |
| Actions                          | all three     | Read, Check Exists, Get Stat.                       |
| Source path                      | empty (`str`) | `msg`, `flow`, `global`, `str`, `jsonata` or `env`. |
| Target                           | `msg.file`    | Where the result goes (`msg`, `flow`, `global`).    |

Error codes: `ACTION_MISSING`, `SOURCE_PATH_MISSING`, `INVALID_PATH` (path is not a string),
`FILE_TOO_LARGE`, `NOT_REGULAR_FILE`, and native codes such as `ENOENT` (read or stat of a missing
file; exists alone returns `false`).

### file-write

Writes or appends data to a file. Objects other than Buffers are written as JSON text; numbers and
booleans are rejected (`ERR_INVALID_ARG_TYPE`).

**Input:** any message triggers the node. With **Load configuration from msg.file**, the request is
`msg.file = { action, path, data, createDir }`; `action` is `write` or `append`, and an omitted
`createDir` means off.

**Output:** the optional result **Target** receives `action`, `success: true` and file metadata.
There is no implicit write to `msg.file` or `msg.payload`.

| Option                           | Default         | Description                                                            |
| -------------------------------- | --------------- | ---------------------------------------------------------------------- |
| Load configuration from msg.file | off             | Ignore the options below; read `msg.file`.                             |
| Action                           | Write           | Write (replace) or Append.                                             |
| Destination path                 | empty (`str`)   | `msg`, `flow`, `global`, `str`, `jsonata` or `env`.                    |
| Data                             | `msg.file.data` | Also `json` and `bin`. With `msg.file = {}`, an empty file is written. |
| Create parent folders            | on              | Create the missing parent folders of the file.                         |

Error codes: `TARGET_PATH_MISSING`, `ACTION_MISSING`, `DATA_MISSING`, `INVALID_ACTION`,
`NOT_REGULAR_FILE`, `SYMLINK_NOT_ALLOWED`, and native codes such as `ENOENT`.

### file-transfer

Copies, moves (renames) or deletes one file. The destination includes the file name. A move across
devices falls back to copy and delete. When source and destination are the same path, the message
is forwarded with any configured operation result; no file is copied or moved.

**Input:** any message triggers the node. With **Load configuration from msg.file**, the request is
`msg.file = { action, source, destination, createDir }`; `action` is `copy`, `move` or `delete`.

**Output:** the optional **Target** receives `filetype`, `action`, `success: true`, `source`,
`destination` (`null` for a delete) and the metadata of the destination (of the source for a delete).
No other message property is written.

| Option                           | Default       | Description                                           |
| -------------------------------- | ------------- | ----------------------------------------------------- |
| Load configuration from msg.file | off           | Ignore the options below; read `msg.file`.            |
| Action                           | Move / Rename | Move / Rename, Copy or Delete.                        |
| Source path, Destination path    | empty (`str`) | `msg`, `flow`, `global`, `str`, `jsonata` or `env`.   |
| Create parent folders            | on            | Create the missing parent folders of the destination. |

Error codes: `ACTION_MISSING`, `SOURCE_PATH_MISSING`, `DESTINATION_PATH_MISSING`, `INVALID_ACTION`,
`NOT_REGULAR_FILE`, `SYMLINK_NOT_ALLOWED`, `PROTECTED_PATH`, and native codes such as `ENOENT` (a
missing file, also for a delete). A cross-device move stopped by a redeploy fails with
`NODE_CLOSING` and keeps the source.

### Advanced (all nodes)

Also applies with Load configuration from msg.file; msg cannot change it.

| Option                      | Default          | Description                                                                                                                                                                                                                    |
| --------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Base directory              | empty            | Relative paths resolve against it, and every path must stay inside it, also after symlinks are resolved (`PATH_OUTSIDE_BASE`; `BASE_DIR_INVALID` when it is missing). A symlink as write, copy or move destination is refused. |
| Max file size (MiB)         | `16` (file-read) | A larger file fails with `FILE_TOO_LARGE` before it is read, also when it grows while it is read. `0` means no limit.                                                                                                          |
| Allow Windows network paths | off              | Windows only: UNC paths (`\\server\share`) fail with `UNC_PATH_NOT_ALLOWED` unless enabled. Device paths (`\\?\`, `\\.\`, `NUL`, `COM1`, …) always fail.                                                                       |

## Security

- **Paths are not sandboxed by default.** With Load configuration from msg.file, or a path typed
  `msg` or `jsonata`, a message can read, write, copy, move or delete any file the Node-RED account
  can access, for example `flows_cred.json`, `settings.js` or `~/.ssh/authorized_keys`. Set **Base
  directory** whenever paths come from untrusted data, and do not give untrusted parties write
  access to the base directory itself: a folder swapped for a symlink between check and operation is
  not detected.
- FIFOs, sockets and devices are refused (`NOT_REGULAR_FILE`, without opening them) when the path
  comes from msg, context or JSONata, or lies inside a base directory. Paths typed as a string or
  `env` keep working with them, e.g. `/dev/null` or a FIFO with a reader.
- Without a base directory, a write or copy follows a symlink at the destination. Delete and move act
  on the link itself.
- file-transfer refuses to move the filesystem root, the home directory, the working directory, the
  Node-RED user directory or a directory that contains one of them (`PROTECTED_PATH`).
- Writes, appends, copies and cross-device moves are not transactional; nothing is rolled back.

### Upgrade notes

- file-read limits reads to Max file size (default 16 MiB; previously 100 MiB); set `0` for no limit.
- FIFOs, sockets and devices from msg, context or JSONata paths are refused; type such paths as a
  string or `env`.
- file-read reads asynchronously: a small file can now be sent before a large one that arrived
  earlier. Serialize the messages when the order matters.
- Inside a base directory, a read or copy source must still be the checked file when it is opened.
- Writes and appends open the file non-blocking; regular files behave as before.
- file-transfer refuses to move protected directories (`PROTECTED_PATH`).
- Windows UNC paths are refused unless **Allow Windows network paths** is set; device paths always.
- New optional **Base directory**; empty keeps the old behavior. With it, `msg.file` paths are
  absolute.

## Examples

Import them with **Menu → Import → Examples → @faigle/node-red-contrib-file**. They work under
`./node-red-examples/file` and create their own sample files. See
[examples/README.md](examples/README.md).

- `file-read/01 Static read`: read a prepared file.
- `file-read/02 Dynamic actions`: read, exists and stat from `msg.file`.
- `file-read/03 Custom target`: the result in a custom Target.
- `file-read/04 Message source`: the path from the message.
- `file-write/01 Static write`: write a file.
- `file-write/02 Append`: append to a file.
- `file-write/03 Dynamic actions`: write and append from `msg.file`.
- `file-write/04 Message target`: the destination from the message.
- `file-write/05 JSONata and flow context`: data from JSONata and flow context.
- `file-transfer/01 Static copy`: copy a prepared file.
- `file-transfer/02 Move with setup`: move a prepared file.
- `file-transfer/03 Dynamic actions`: copy, move and delete from `msg.file`.
- `file-transfer/04 Message paths`: source and destination from the message.

## License

MIT
