// The types each typed field offers in the editor. A configured type outside these fails clearly
// before anything is read or changed.
const TYPES = {
    source: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    destination: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    target: ['msg', 'flow', 'global'],
};

module.exports = function (RED) {
    const fs = require('fs');
    const path = require('path');
    const { extendNode } = require('@faigle/node-red-runtime-utils')(RED);
    const guard = require('./lib/path-guard');
    const { targetValue, validateTarget, writeTarget } = require('./lib/output')(RED);

    function createError(message, code) {
        const err = new Error(message);
        err.code = code;
        return err;
    }

    function FileTransferNode(config) {
        RED.nodes.createNode(this, config);

        this.dynamic = config.dynamic;
        this.action = config.action;
        this.source = config.source;
        this.sourceType = config.sourceType || 'str';
        this.destination = config.destination;
        this.destinationType = config.destinationType || 'str';
        this.target = targetValue(config.target);
        this.targetType = config.targetType || 'msg';
        this.createDir = config.createDir;
        // Editor-only safety settings; msg cannot change them.
        this.baseDir = guard.resolveBase(config.baseDir);
        this.allowUnc = config.allowUnc === true;

        var node = this;
        extendNode(node);

        // After close, input still in progress starts no new filesystem operation and completes
        // without status, output or error; only a cross-device move stopped part-way completes
        // with an error (see below).
        let closing = false;
        node.on('close', function () {
            closing = true;
        });

        // Copy used inside a base directory (SEC-FILE-01, -03, -04): the source is opened
        // non-blocking, must be a regular file and must still be the checked file inside the base;
        // the destination is opened non-blocking and without following a symlink at its last
        // component (O_NOFOLLOW, where the platform has it).
        async function copyWithoutFollowing(srcPath, destPath) {
            const { O_RDONLY, O_WRONLY, O_CREAT, O_TRUNC, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
            const input = await fs.promises.open(srcPath, O_RDONLY | (O_NONBLOCK || 0));
            try {
                const stats = await input.stat();
                guard.assertNotSpecial(stats, srcPath);
                await guard.assertHandleInBase(fs, node.baseDir, srcPath, stats);
                if (stats.isDirectory()) {
                    const err = new Error(`EISDIR: illegal operation on a directory, ${srcPath}`);
                    err.code = 'EISDIR';
                    throw err;
                }
                const output = await fs.promises.open(
                    destPath,
                    O_WRONLY | O_CREAT | O_TRUNC | (O_NONBLOCK || 0) | (O_NOFOLLOW || 0),
                    stats.mode & 0o777,
                );
                try {
                    const buffer = Buffer.allocUnsafe(1024 * 1024);
                    for (;;) {
                        const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
                        if (bytesRead === 0) break;
                        let offset = 0;
                        while (offset < bytesRead) {
                            const { bytesWritten } = await output.write(
                                buffer,
                                offset,
                                bytesRead - offset,
                                null,
                            );
                            offset += bytesWritten;
                        }
                    }
                } finally {
                    await output.close();
                }
            } finally {
                await input.close();
            }
        }

        // fs.copyFile, or the copy above inside a base directory, with the same callback.
        function copy(srcPath, destPath, callback) {
            if (!node.baseDir) return fs.copyFile(srcPath, destPath, callback);
            copyWithoutFollowing(srcPath, destPath).then(
                () => callback(null),
                (err) => callback(err),
            );
        }

        node.on('input', async function (msg, send, done) {
            const finishClosed = () => {
                if (done) done();
            };
            try {
                if (closing) return finishClosed();
                validateTarget(node.target, node.targetType);
                // Dynamic mode ignores the static paths, and a delete never uses the destination, so
                // those types are not checked.
                if (!node.dynamic) {
                    const fields = [['source', 'Source']];
                    if (node.action !== 'delete') fields.push(['destination', 'Destination']);
                    for (const [field, label] of fields) {
                        const type = node[`${field}Type`];
                        if (!TYPES[field].includes(type)) {
                            throw createError(
                                `${label} type '${type}' is not supported`,
                                'INVALID_CONFIGURATION',
                            );
                        }
                    }
                }

                const currentAction = node.dynamic ? msg.file && msg.file.action : node.action;
                const srcRaw = node.dynamic
                    ? msg.file && msg.file.source
                    : await node.getTypedProperty(node.source, node.sourceType, msg);
                const destRaw = node.dynamic
                    ? msg.file && msg.file.destination
                    : await node.getTypedProperty(node.destination, node.destinationType, msg);
                const createDir = node.dynamic ? msg.file && msg.file.createDir : node.createDir;

                // The node may have closed while the paths were read.
                if (closing) return finishClosed();

                if (!currentAction) throw createError('Action is missing', 'ACTION_MISSING');
                if (!srcRaw) throw createError('Source path is missing', 'SOURCE_PATH_MISSING');

                // Windows network/device paths are refused; with a base directory both paths are
                // resolved against it and must stay inside it (SEC-FILE-01, -05).
                const pathOptions = { base: node.baseDir, allowUnc: node.allowUnc };
                const srcPath = prepare(srcRaw);
                if (!srcPath) return;
                let destPath = null;
                let parsed = null;

                if (currentAction !== 'delete') {
                    if (!destRaw)
                        throw createError(
                            'Destination path is missing',
                            'DESTINATION_PATH_MISSING',
                        );

                    destPath = prepare(destRaw);
                    if (!destPath) return;

                    if (srcPath === destPath) {
                        await finishAction('Source and Destination are identical');
                        return;
                    }

                    if (currentAction !== 'copy' && currentAction !== 'move') {
                        throw createError(
                            `Unknown action type: ${currentAction}`,
                            'INVALID_ACTION',
                        );
                    }
                }

                try {
                    await checkPaths(srcPath, destPath);
                } catch (err) {
                    return handleError(err);
                }
                if (closing) return finishClosed();

                if (currentAction !== 'delete') {
                    if (createDir) {
                        const destDir = path.dirname(destPath);
                        if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
                    }

                    parsed = path.parse(destPath);
                } else parsed = path.parse(srcPath);

                var file = {
                    filetype: 'file',
                    action: currentAction,
                    success: true,
                    source: srcPath,
                    destination: destPath,
                    path: destPath || srcPath,
                    dir: parsed.dir,
                    name: parsed.name,
                    base: parsed.base,
                    ext: parsed.ext,
                };

                switch (currentAction) {
                    case 'copy':
                        copy(srcPath, destPath, (err) => {
                            if (err) return handleError(err);

                            finishAction(`Copied ${file.base}`).catch(handleError);
                        });
                        break;

                    case 'move':
                        fs.rename(srcPath, destPath, (err) => {
                            if (err && err.code === 'EXDEV') {
                                // A cross-device move copies, then removes the source. After close
                                // it starts no next step and completes with an error, so the move
                                // is not reported as done. The source is kept because its removal
                                // never starts; a copy already made stays.
                                if (closing) return moveStoppedOnClose('before copying');
                                // The fallback opens the source and destination: no FIFOs or
                                // devices from msg (SEC-FILE-04).
                                const special = refusedSpecialFile(srcPath, destPath);
                                if (special) return handleError(guard.notRegularFile(special));
                                copy(srcPath, destPath, (copyErr) => {
                                    if (closing)
                                        return moveStoppedOnClose('after copying', copyErr);
                                    if (copyErr) return handleError(copyErr);
                                    fs.unlink(srcPath, (unlinkErr) => {
                                        if (unlinkErr) return handleError(unlinkErr);

                                        finishAction(`Moved ${file.base}`).catch(handleError);
                                    });
                                });
                            } else if (err) {
                                return handleError(err);
                            } else {
                                finishAction(`Moved ${file.base}`).catch(handleError);
                            }
                        });
                        break;

                    case 'delete':
                        if (destRaw) node.log(`Destination Path ${destRaw} will be ignored`);

                        fs.unlink(srcPath, (err) => {
                            if (err) return handleError(err);

                            finishAction(`Deleted ${file.base}`).catch(handleError);
                        });
                        break;
                }

                // The raw path prepared for use; on a refusal, reports it and returns null. A
                // non-string path still fails as before, through the outer catch.
                function prepare(raw) {
                    try {
                        return guard.preparePath(raw, pathOptions);
                    } catch (err) {
                        if (err.code === 'ERR_INVALID_ARG_TYPE') throw err;
                        handleError(err);
                        return null;
                    }
                }

                // Checks before any filesystem operation starts. With a base directory, a source
                // that is read (copy, move) must really lie inside it; a destination, or a deleted
                // entry, must not lie behind a symlinked parent, and a destination must not be a
                // symlink. A copy refuses FIFOs and devices from msg as source or destination. A
                // move refuses protected directories as its source.
                async function checkPaths(src, dest) {
                    if (node.baseDir) {
                        if (currentAction === 'delete') {
                            await guard.assertEntryInBase(fs, node.baseDir, src, {
                                allowSymlink: true,
                            });
                        } else {
                            await guard.assertRealInBase(fs, node.baseDir, src);
                            await guard.assertEntryInBase(fs, node.baseDir, dest);
                        }
                    }
                    if (currentAction === 'copy') {
                        const special = refusedSpecialFile(src, dest);
                        if (special) throw guard.notRegularFile(special);
                    }
                    if (currentAction === 'move') {
                        // Other stat errors are left for rename to report, as before.
                        let stats;
                        try {
                            stats = fs.statSync(src, { throwIfNoEntry: false });
                        } catch {
                            stats = null;
                        }
                        if (stats && stats.isDirectory()) {
                            await guard.assertNotProtected(fs, RED, src, 'move');
                        }
                    }
                }

                // The source or destination that is a FIFO, socket or device and does not come from
                // an author-typed string/env path, or null. At such author paths, special files
                // keep working as before (SEC-FILE-04).
                function refusedSpecialFile(src, dest) {
                    const checks = [
                        [src, node.sourceType],
                        [dest, node.destinationType],
                    ];
                    for (const [p, type] of checks) {
                        if (!guard.isAuthorPath(node, type) && guard.specialFileAt(fs, p)) return p;
                    }
                    return null;
                }

                // A cross-device move stopped by close reports an error (a copy error as itself),
                // without status.
                function moveStoppedOnClose(stage, copyErr) {
                    const err =
                        copyErr ||
                        createError(
                            `Cross-device move stopped on close ${stage}; the source file was kept`,
                            'NODE_CLOSING',
                        );
                    if (done) done(err);
                    else node.error(err, msg);
                }

                // The operation callbacks may run after close.
                async function finishAction(statusText) {
                    if (closing) return finishClosed();
                    if (file) {
                        await writeTarget(node, node.target, node.targetType, msg, file, {
                            merge: true,
                            isClosing: () => closing,
                        });
                    }
                    if (closing) return finishClosed();
                    node.status.succeeded(statusText);
                    send(msg);
                    if (done) done();
                }

                function handleError(err) {
                    if (closing) return finishClosed();
                    node.status.failed(err.code || 'Error');
                    if (done) done(err);
                    else node.error(err, msg);
                }
            } catch (err) {
                if (closing) return finishClosed();
                node.status.failed('Configuration error');
                if (done) done(err);
                else node.error(err, msg);
            }
        });
    }

    RED.nodes.registerType('file-transfer', FileTransferNode);
};

module.exports.TYPES = TYPES;
