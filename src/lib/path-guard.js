'use strict';

// Path and file-type checks shared by the file nodes (SEC-FILE-01 to -05). Every function that
// needs the filesystem takes the node's own `fs` module as its first argument, so a test that
// confines a node's filesystem also confines these checks. This module never requires 'fs' itself.

const os = require('os');
const path = require('path');

function createError(message, code) {
    const err = new Error(message);
    err.code = code;
    Object.defineProperty(err, 'statusText', { value: message });
    return err;
}

// True when `child` is `parent` itself or lies below it. Lexical only; `..` segments must already
// be resolved (path.resolve). path.win32.relative compares case-insensitively.
function isWithin(parent, child, pathApi = path) {
    const rel = pathApi.relative(parent, child);
    return (
        rel === '' ||
        (rel !== '..' && !rel.startsWith('..' + pathApi.sep) && !pathApi.isAbsolute(rel))
    );
}

// --- Windows network and device paths (SEC-FILE-05) ---------------------------------------------

// Reserved DOS device names open a device, with or without an extension.
const RESERVED_DEVICE =
    /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

// Classifies a path with Windows rules: 'unc' for \\server\share (also //server/share), 'device'
// for the \\?\ and \\.\ namespaces and reserved device names, otherwise null.
function windowsPathKind(p) {
    if (typeof p !== 'string' || p === '') return null;
    const normalized = path.win32.normalize(p);
    if (/^[\\/]{2}[?.][\\/]/.test(p) || /^\\\\[?.]\\/.test(normalized)) return 'device';
    if (/^[\\/]{2}/.test(p) || normalized.startsWith('\\\\')) return 'unc';
    const base = path.win32.basename(normalized).replace(/[ .]+$/, '');
    if (RESERVED_DEVICE.test(base)) return 'device';
    return null;
}

// On Windows, refuses device paths always and UNC paths unless the author allowed them. A UNC path
// makes Windows open an SMB session to the named host, which can leak the service account's NTLM
// response. Other platforms treat these strings as ordinary names, so nothing is refused there.
function assertAllowedWindowsPath(p, { platform = process.platform, allowUnc = false } = {}) {
    if (platform !== 'win32') return;
    const kind = windowsPathKind(p);
    if (kind === 'device') {
        throw createError(`Windows device paths are not allowed: ${p}`, 'DEVICE_PATH_NOT_ALLOWED');
    }
    if (kind === 'unc' && !allowUnc) {
        throw createError(
            `Windows network (UNC) paths are not allowed: ${p}`,
            'UNC_PATH_NOT_ALLOWED',
        );
    }
}

// --- base directory (SEC-FILE-01, -03) -----------------------------------------------------------

// The configured base directory as an absolute path, or null when none is set.
function resolveBase(baseDir) {
    if (typeof baseDir !== 'string' || baseDir.trim() === '') return null;
    return path.resolve(baseDir);
}

// Turns a raw path from the configuration or msg into the path the node operates on. Without a
// base directory it is only normalized, as before. With one, a relative path is resolved against
// it and the result must stay inside it (lexical check, before any filesystem access). Windows
// network and device paths are refused first.
function preparePath(raw, { base = null, allowUnc = false, platform = process.platform } = {}) {
    assertAllowedWindowsPath(raw, { platform, allowUnc });
    let result;
    if (base) {
        result = path.resolve(base, raw);
        if (!isWithin(base, result)) {
            throw createError(`Path is outside the base directory: ${raw}`, 'PATH_OUTSIDE_BASE');
        }
    } else {
        result = path.normalize(raw);
    }
    assertAllowedWindowsPath(result, { platform, allowUnc });
    return result;
}

async function lexists(fs, p) {
    try {
        await fs.promises.lstat(p);
        return true;
    } catch {
        return false;
    }
}

// The real location of `p`: the realpath of `p` itself when it exists (a symlink at the last
// component is followed), otherwise the realpath of its nearest existing ancestor with the missing
// part appended. With `strict`, a symlink that exists but cannot be resolved (dangling) is refused:
// whatever is created through it could land anywhere.
async function realLocation(fs, p, { strict = false } = {}) {
    const rest = [];
    let current = path.resolve(p);
    for (;;) {
        try {
            const real = await fs.promises.realpath(current);
            return rest.length ? path.join(real, ...rest) : real;
        } catch (err) {
            if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
            if (strict && err.code === 'ENOENT' && (await lexists(fs, current))) {
                throw createError(
                    `Cannot resolve the symbolic link ${current}`,
                    'PATH_OUTSIDE_BASE',
                );
            }
            const parent = path.dirname(current);
            if (parent === current) throw err;
            rest.unshift(path.basename(current));
            current = parent;
        }
    }
}

// Refuses `p` (already lexically inside `base`) when its real location lies outside the real base
// directory, so symlinks inside the base cannot lead out of it.
async function assertRealInBase(fs, base, p) {
    let realBase;
    try {
        realBase = await fs.promises.realpath(base);
    } catch (err) {
        throw createError(
            `Base directory is not accessible: ${base} (${err.code || err.message})`,
            'BASE_DIR_INVALID',
        );
    }
    const real = await realLocation(fs, p, { strict: true });
    if (!isWithin(realBase, real)) {
        throw createError(`Path is outside the base directory: ${p}`, 'PATH_OUTSIDE_BASE');
    }
    return real;
}

// For operations on the entry itself (write, append, copy or move destination, delete): the real
// location of its parent plus its name must lie inside the real base directory, so no symlinked
// ancestor leads out of it. Unless `allowSymlink` is set, a symlink as the entry itself is refused
// too (SEC-FILE-03): writing through it would change the link's target.
async function assertEntryInBase(fs, base, p, { allowSymlink = false } = {}) {
    const resolved = path.resolve(p);
    let realBase;
    try {
        realBase = await fs.promises.realpath(base);
    } catch (err) {
        throw createError(
            `Base directory is not accessible: ${base} (${err.code || err.message})`,
            'BASE_DIR_INVALID',
        );
    }
    const parent = await realLocation(fs, path.dirname(resolved), { strict: true });
    const real = path.join(parent, path.basename(resolved));
    if (!isWithin(realBase, real)) {
        throw createError(`Path is outside the base directory: ${p}`, 'PATH_OUTSIDE_BASE');
    }
    if (!allowSymlink) {
        let stats = null;
        try {
            stats = await fs.promises.lstat(resolved);
        } catch (err) {
            if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
        }
        if (stats && stats.isSymbolicLink()) {
            throw createError(
                `Symbolic links are not followed inside the base directory: ${p}`,
                'SYMLINK_NOT_ALLOWED',
            );
        }
    }
    return real;
}

// After a file was opened by path inside a base directory (SEC-FILE-01): refuses the handle unless
// the path still resolves inside the base and to the very file that was opened (same device and
// inode). A path swapped for a symlink between the check and the open is caught this way.
async function assertHandleInBase(fs, base, p, handleStats) {
    const real = await assertRealInBase(fs, base, p);
    const stats = await fs.promises.stat(real);
    if (stats.dev !== handleStats.dev || stats.ino !== handleStats.ino) {
        throw createError(`Path changed while it was opened: ${p}`, 'PATH_OUTSIDE_BASE');
    }
}

// Paths the flow author typed in as a string or environment variable, without a base directory.
// FIFOs and devices stay usable there as before (a static /dev/stdout, /dev/null or a FIFO with a
// reader); paths that come from msg, context or JSONata may not name one.
const AUTHOR_PATH_TYPES = ['str', 'env'];
function isAuthorPath({ dynamic, baseDir }, type) {
    return !dynamic && !baseDir && AUTHOR_PATH_TYPES.includes(type);
}

// --- protected directories ----------------------------------------------------------------------

function protectedDirectories(RED) {
    const list = [];
    try {
        list.push(['the home directory', os.homedir()]);
    } catch {
        // No home directory for this account.
    }
    list.push(['the working directory', process.cwd()]);
    try {
        const userDir = RED && RED.settings && RED.settings.userDir;
        if (userDir) list.push(['the Node-RED user directory', userDir]);
    } catch {
        // Settings without a user directory.
    }
    return list
        .filter(([, dir]) => typeof dir === 'string' && dir !== '')
        .map(([label, dir]) => [label, path.resolve(dir)]);
}

// Refuses to move (rename) a filesystem or drive root, the home directory, the working directory or
// the Node-RED user directory, or any directory that contains one of them. Both the lexical path
// and its real location are compared with the protected directories and their real locations, so
// `.`, `..` and symlinked aliases cannot bypass the check.
async function assertNotProtected(fs, RED, target, verb) {
    const lexical = path.resolve(target);
    const refuse = (what) => {
        throw createError(
            `Refusing to ${verb} ${target}: it is or contains ${what}`,
            'PROTECTED_PATH',
        );
    };
    const isRoot = (p) => path.parse(p).root === p;
    if (isRoot(lexical)) refuse('the filesystem root');

    const candidates = new Set([lexical]);
    try {
        candidates.add(await realLocation(fs, lexical));
    } catch {
        // Unresolvable: the lexical path is still checked.
    }
    const protectedList = [];
    for (const [label, dir] of protectedDirectories(RED)) {
        protectedList.push([label, dir]);
        try {
            protectedList.push([label, await fs.promises.realpath(dir)]);
        } catch {
            // A protected directory that does not exist (or cannot be resolved) keeps its path.
        }
    }
    for (const candidate of candidates) {
        if (isRoot(candidate)) refuse('the filesystem root');
        for (const [label, dir] of protectedList) {
            if (isWithin(candidate, dir)) refuse(label);
        }
    }
}

// --- file types and sizes (SEC-FILE-02, -04) -----------------------------------------------------

// FIFOs, sockets and devices: opening one can block a thread forever (a FIFO without a peer) or
// return an endless stream (/dev/zero). Directories are not special here; they fail natively.
function isSpecialFile(stats) {
    return stats.isFIFO() || stats.isSocket() || stats.isCharacterDevice() || stats.isBlockDevice();
}

function notRegularFile(p) {
    return createError(`Not a regular file (FIFO, socket or device): ${p}`, 'NOT_REGULAR_FILE');
}

// Refuses `stats` of a special file.
function assertNotSpecial(stats, p) {
    if (stats && isSpecialFile(stats)) throw notRegularFile(p);
}

// The stats of an existing special file at `p` (symlinks followed), otherwise null. Uses stat,
// which never opens the file, so it cannot block on a FIFO. Any stat error is left for the
// operation itself to report, as before.
function specialFileAt(fs, p) {
    try {
        const stats = fs.statSync(p, { throwIfNoEntry: false });
        return stats && isSpecialFile(stats) ? stats : null;
    } catch {
        return null;
    }
}

// An editor size in MiB as bytes; `0` means no limit. A missing or invalid value falls back to
// the default; msg never reaches this.
// A positive value never rounds down to 0, which would mean no limit.
function parseMebibytes(value, fallbackMiB) {
    let mib = fallbackMiB;
    if (value !== undefined && value !== null && String(value).trim() !== '') {
        const number = Number(value);
        if (Number.isFinite(number) && number >= 0) mib = number;
    }
    return mib > 0 ? Math.max(1, Math.floor(mib * 1024 * 1024)) : 0;
}

module.exports = {
    createError,
    isWithin,
    windowsPathKind,
    assertAllowedWindowsPath,
    resolveBase,
    preparePath,
    realLocation,
    assertRealInBase,
    assertEntryInBase,
    assertHandleInBase,
    isAuthorPath,
    assertNotProtected,
    isSpecialFile,
    notRegularFile,
    assertNotSpecial,
    specialFileAt,
    parseMebibytes,
};
