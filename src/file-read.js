// The types each typed field offers in the editor (Phase 2.9). A configured type outside these
// fails clearly before anything is read or changed.
const TYPES = {
    source: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    target: ['msg', 'flow', 'global'],
};

// Default for "Max file size", in MiB (SEC-FILE-02).
const DEFAULT_MAX_FILE_SIZE_MIB = 100;
// Bytes requested per read call.
const READ_CHUNK = 1024 * 1024;

module.exports = function (RED) {
    const fs = require('fs');
    const path = require('path');
    const { extendNode } = require('@faigle/node-red-runtime-utils')(RED);
    const guard = require('./lib/path-guard');

    // Codes added to previously uncoded errors keep their message as status text,
    // so Status-node consumers see the same text as before.
    function createError(message, code) {
        const err = new Error(message);
        err.code = code;
        Object.defineProperty(err, 'statusText', { value: message });
        return err;
    }

    function FileReadNode(config) {
        RED.nodes.createNode(this, config);
        this.dynamic = config.dynamic;
        this.actionRead = config.actionRead;
        this.actionExists = config.actionExists;
        this.actionStat = config.actionStat;
        this.source = config.source;
        this.sourceType = config.sourceType || 'str';
        this.target = config.target || 'file';
        this.targetType = config.targetType || 'msg';
        // Editor-only safety settings; msg cannot change them.
        this.baseDir = guard.resolveBase(config.baseDir);
        this.maxFileSize = guard.parseMebibytes(config.maxFileSize, DEFAULT_MAX_FILE_SIZE_MIB);
        this.allowUnc = config.allowUnc === true;

        var node = this;
        extendNode(node);

        // After close, input still in progress starts no new filesystem operation or output write
        // and completes without status, output or error.
        let closing = false;
        node.on('close', function () {
            closing = true;
        });

        function tooLarge(filename) {
            const mib = +(node.maxFileSize / 1048576).toFixed(3);
            return createError(
                `${filename} is larger than Max file size (${mib} MiB)`,
                'FILE_TOO_LARGE',
            );
        }

        function assertReadable(stats, filename, allowSpecial) {
            if (!allowSpecial) guard.assertNotSpecial(stats, filename);
            if (node.maxFileSize && stats.isFile() && stats.size > node.maxFileSize) {
                throw tooLarge(filename);
            }
        }

        // Reads a file asynchronously with the size cap (SEC-FILE-02). stat never opens the file,
        // so a FIFO, socket or device named by msg (or context, JSONata, or any path inside a base
        // directory) is refused without blocking. At an author-typed string/env path one is read
        // as before: opened blocking, so a FIFO waits for its writer, with the cap still applied.
        // A regular file is opened non-blocking and checked again through its handle, in case it
        // was replaced meanwhile; inside a base directory the handle must be the checked file. The
        // cap is enforced while reading, in case the file grows.
        async function readFileCapped(filename, allowSpecial) {
            const before = fs.statSync(filename);
            assertReadable(before, filename, allowSpecial);
            const nonBlocking = guard.isSpecialFile(before) ? 0 : fs.constants.O_NONBLOCK || 0;
            const handle = await fs.promises.open(filename, fs.constants.O_RDONLY | nonBlocking);
            try {
                const stats = await handle.stat();
                assertReadable(stats, filename, allowSpecial);
                if (node.baseDir) await guard.assertHandleInBase(fs, node.baseDir, filename, stats);
                const limit = node.maxFileSize;
                const chunks = [];
                let total = 0;
                for (;;) {
                    let want = Math.min(READ_CHUNK, Math.max(65536, stats.size - total + 1));
                    if (limit) want = Math.min(want, limit + 1 - total);
                    const buffer = Buffer.allocUnsafe(want);
                    const { bytesRead } = await handle.read(buffer, 0, want, null);
                    if (bytesRead === 0) break;
                    chunks.push(bytesRead === want ? buffer : buffer.subarray(0, bytesRead));
                    total += bytesRead;
                    if (limit && total > limit) throw tooLarge(filename);
                    if (closing) break;
                }
                return Buffer.concat(chunks, total);
            } finally {
                await handle.close();
            }
        }

        node.on('input', async function (msg, send, done) {
            const finishClosed = () => {
                if (done) done();
            };
            try {
                // Dynamic mode ignores the static source, so its type is not checked there.
                if (!node.dynamic && !TYPES.source.includes(node.sourceType)) {
                    throw createError(
                        `Source type '${node.sourceType}' is not supported`,
                        'INVALID_CONFIGURATION',
                    );
                }
                if (!TYPES.target.includes(node.targetType)) {
                    throw new Error(`Unsupported target property type: ${node.targetType}`);
                }

                let sourcePathRaw;
                let runRead;
                let runExists;
                let runStat;

                if (node.dynamic) {
                    if (!msg.file || !msg.file.action)
                        throw createError(
                            'Dynamic action requested but msg.file.action is missing',
                            'ACTION_MISSING',
                        );
                    if (!msg.file || !msg.file.path)
                        throw createError(
                            'Dynamic action requested but msg.file.path is missing',
                            'SOURCE_PATH_MISSING',
                        );

                    sourcePathRaw = msg.file.path;

                    const act = msg.file.action;
                    if (Array.isArray(act)) {
                        runRead = act.includes('read');
                        runExists = act.includes('exists');
                        runStat = act.includes('stat');
                    } else if (typeof act === 'string') {
                        const actLower = act.toLowerCase();
                        runRead = actLower.includes('read');
                        runExists = actLower.includes('exists');
                        runStat = actLower.includes('stat');
                    } else if (typeof act === 'object') {
                        runRead = !!act.read;
                        runExists = !!act.exists;
                        runStat = !!act.stat;
                    }
                } else {
                    sourcePathRaw = await node.getTypedProperty(node.source, node.sourceType, msg);
                    runRead = node.actionRead;
                    runExists = node.actionExists;
                    runStat = node.actionStat;
                }

                // The node may have closed while the source path was read.
                if (closing) return finishClosed();

                if (!sourcePathRaw)
                    throw createError('Source path is missing', 'SOURCE_PATH_MISSING');
                if (typeof sourcePathRaw !== 'string')
                    throw createError('Source path must resolve to a string', 'INVALID_PATH');

                // Windows network/device paths are refused; with a base directory the path is
                // resolved against it and must stay inside it, also after symlinks are resolved.
                const filename = guard.preparePath(sourcePathRaw, {
                    base: node.baseDir,
                    allowUnc: node.allowUnc,
                });
                if (node.baseDir) await guard.assertRealInBase(fs, node.baseDir, filename);
                if (closing) return finishClosed();
                const parsed = path.parse(filename);

                var file = {
                    filetype: 'file',
                    path: filename,
                    dir: parsed.dir,
                    name: parsed.name,
                    base: parsed.base,
                    ext: parsed.ext,
                };

                let acts = [];
                if (runRead) {
                    file.data = await readFileCapped(
                        filename,
                        guard.isAuthorPath(node, node.sourceType),
                    );
                    if (closing) return finishClosed();
                    acts.push('Read');
                }

                if (runExists) {
                    file.exists = fs.existsSync(filename);
                    acts.push(file.exists ? 'Exists' : 'Not Found');
                }

                if (runStat) {
                    file.stats = fs.statSync(filename);
                    acts.push('Stat');
                }

                let currentTargetValue =
                    (await node.getTypedProperty(node.target, node.targetType, msg)) || {};
                if (closing) return finishClosed();
                await node.setTypedProperty(node.target, node.targetType, msg, {
                    ...currentTargetValue,
                    ...file,
                });
                if (closing) return finishClosed();

                if (acts.length > 0) node.status.succeeded(acts.join(', '));
                else node.status.info('Did nothing to the file...');

                send(msg);

                if (done) done();
            } catch (err) {
                if (closing) return finishClosed();
                node.status.failed(
                    err.statusText || err.code || err.message || 'Configuration error',
                );
                if (done) done(err);
                else node.error(err, msg);
            }
        });
    }

    RED.nodes.registerType('file-read', FileReadNode);
};

module.exports.TYPES = TYPES;
module.exports.DEFAULT_MAX_FILE_SIZE_MIB = DEFAULT_MAX_FILE_SIZE_MIB;
