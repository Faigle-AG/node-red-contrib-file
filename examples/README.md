# File examples

Import one JSON flow via **Menu → Import → Examples → @faigle/node-red-contrib-file**. Deploy, then press the numbered Inject buttons in order. Debug shows results. No environment variables or checkout fixtures are required.

| Folder          | Coverage                                                                           |
| --------------- | ---------------------------------------------------------------------------------- |
| `file-read`     | Static read, dynamic actions, custom result Target, message Source                 |
| `file-write`    | Static write, append, dynamic actions, message Destination, JSONata/context values |
| `file-transfer` | Copy, move, dynamic operations, message paths                                      |

Each flow uses its own disposable directory under `./node-red-examples/file`, relative to Node-RED's working directory. Read/copy/move flows create their own sample files first. Writes replace sample files; append adds data; moves and deletes change only the named example paths. Do not place valuable files there. Check the comment in each flow for setup and ordering.

Source and Destination are paths; the Target in each **Output** fieldset is an optional writable property. file-write retains `target` for its path and uses `output` for the result. For `msg` fields enter `payload`, not `msg.payload`. Dynamic actions read `msg.file`; context targets still forward the message. These aligned node-only exports import into the selected existing tab and select their result destinations and numeric limits explicitly (file-read: 16 MiB). Clearing a result target suppresses its write, not the operation.

Tests execute all 13 shipped flows using actual package/core nodes and isolated temporary files. When finished, remove only the dedicated example directories; no automatic cleanup runs against user data.
