'use strict';

// Security audit tests (see audit/file-SECURITY-AUDIT.md in the development workspace). `[open]` tests assert the desired behavior of an
// open finding and are pending until the code is fixed; `[guard]` tests pin verified-secure
// behavior. Every filesystem path used here lives in a fresh fs.mkdtemp sandbox under os.tmpdir().
// The file nodes get a confining `fs`: any call whose path argument resolves outside the sandbox
// is recorded and rejected before the real function runs. A blocking read or open of a FIFO is
// recorded and rejected the same way, so no test can hang on one, and so is any read of a device
// other than /dev/null (such as /dev/zero), so no test can read without bound even against
// regressed code. A test may register a FIFO it holds a reader for in `jail.fifoReaders`, and may
// set `jail.before(name, args)` to act just before a call runs (to simulate a race).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');
const helper = require('node-red-node-test-helper');
const { trigger } = require('./helpers/harness');
const guard = require('../src/lib/path-guard.js');

helper.init(require.resolve('node-red'));

const SRC = path.join(__dirname, '../src');

// --- confining fs -------------------------------------------------------------------------------

const TWO_PATHS = new Set(['copyFile', 'cp', 'rename', 'link']);
// Functions that block on a FIFO without a peer (open without O_NONBLOCK, then read until EOF).
const BLOCKING_ON_FIFO = new Set([
    'readFile',
    'createReadStream',
    'open',
    'writeFile',
    'appendFile',
]);
let jail = null; // { root, calls: [{ name, paths, outside, fifo, device, args }], fifoReaders, before }

function baseName(name) {
    return name.replace(/^promises\./, '').replace(/Sync$/, '');
}

function pathArgs(name, args) {
    const base = baseName(name);
    if (TWO_PATHS.has(base)) return args.slice(0, 2);
    if (base === 'symlink') return args.slice(1, 2);
    return args.slice(0, 1);
}

function isFifo(p) {
    try {
        return fs.statSync(p).isFIFO();
    } catch {
        return false;
    }
}

function isDevice(p) {
    try {
        const stats = fs.statSync(p);
        return stats.isCharacterDevice() || stats.isBlockDevice();
    } catch {
        return false;
    }
}

function isReadOnly(flags) {
    if (flags === undefined || flags === null) return true;
    if (typeof flags === 'number') return (flags & 3) === fs.constants.O_RDONLY;
    return /^(r|rs|sr)$/.test(String(flags));
}

// Any call that reads a device other than /dev/null (endless streams such as /dev/zero).
function readsDevice(name, args, paths) {
    const base = baseName(name);
    const reads =
        ['readFile', 'createReadStream', 'copyFile'].includes(base) ||
        (base === 'open' && isReadOnly(args[1]));
    if (!reads || !paths[0] || !isDevice(paths[0])) return false;
    try {
        return fs.realpathSync(paths[0]) !== '/dev/null';
    } catch {
        return true;
    }
}

function writeFlags(name, args) {
    const base = baseName(name);
    if (base === 'open') return args[1];
    if (base === 'writeFile' || base === 'appendFile') return (args[2] || {}).flag;
    return undefined;
}

function opensFifoBlocking(name, args, paths) {
    const base = baseName(name);
    if (base === 'copyFile') return isFifo(paths[0]);
    if (!BLOCKING_ON_FIFO.has(base) || !paths[0] || !isFifo(paths[0])) return false;
    const flags = writeFlags(name, args);
    if (typeof flags === 'number' && flags & fs.constants.O_NONBLOCK) return false;
    // Writing to a FIFO whose reader the test holds open does not block.
    const writes =
        base === 'writeFile' || base === 'appendFile' || (base === 'open' && !isReadOnly(flags));
    return !(writes && jail.fifoReaders && jail.fifoReaders.has(paths[0]));
}

function confine(name, real) {
    const wrapped = function (...args) {
        if (!jail) throw new Error(`fs.${name} called outside a security test`);
        const paths = pathArgs(name, args)
            .filter((p) => typeof p === 'string' || Buffer.isBuffer(p) || p instanceof URL)
            .map((p) => path.resolve(Buffer.isBuffer(p) ? p.toString() : String(p)));
        const outside = paths.some((p) => p !== jail.root && !p.startsWith(jail.root + path.sep));
        const fifo = !outside && opensFifoBlocking(name, args, paths);
        const device = !outside && !fifo && readsDevice(name, args, paths);
        jail.calls.push({ name, paths, outside, fifo, device, args });
        if (outside || fifo || device) {
            const why = outside
                ? 'outside the sandbox'
                : fifo
                  ? 'would block on a FIFO'
                  : 'would read a device';
            const err = new Error(`fs.${name} ${why}: ${paths.join(', ')}`);
            err.code = outside ? 'ESANDBOX' : fifo ? 'EFIFOBLOCK' : 'EDEVICE';
            throw err;
        }
        if (jail.before) jail.before(name, args);
        return real(...args);
    };
    if (typeof real.native === 'function') wrapped.native = confine(`${name}.native`, real.native);
    return wrapped;
}

function confinedModule(real, prefix) {
    return new Proxy(real, {
        get(target, prop) {
            const value = Reflect.get(target, prop);
            if (prop === 'promises' && !prefix) return confinedPromises;
            if (typeof value !== 'function' || !/^[a-z]/.test(String(prop))) return value;
            return confine(`${prefix}${String(prop)}`, value.bind(target));
        },
    });
}

const confinedPromises = confinedModule(fs.promises, 'promises.');
const confinedFs = confinedModule(fs, '');

function loadConfined(file) {
    const filename = require.resolve(file);
    const mod = new Module(filename, module);
    mod.filename = filename;
    const load = Module.createRequire(filename);
    mod.require = (id) => {
        const bare = id.replace(/^node:/, '');
        if (bare === 'fs') return confinedFs;
        if (bare === 'fs/promises') return confinedPromises;
        return load(id);
    };
    mod._compile(fs.readFileSync(filename, 'utf8'), filename);
    return mod.exports;
}

const fileReadNode = loadConfined('../src/file-read.js');
const fileWriteNode = loadConfined('../src/file-write.js');
const fileTransferNode = loadConfined('../src/file-transfer.js');

function helpText(file, type) {
    const html = fs.readFileSync(path.join(SRC, file), 'utf8');
    const match = html.match(
        new RegExp(`<script type="text/markdown" data-help-name="${type}">([\\s\\S]*?)</script>`),
    );
    return match[1];
}

// --- flows --------------------------------------------------------------------------------------

function flow(type, config) {
    return [
        { id: 'n1', type, wires: [['out']], ...config },
        { id: 'out', type: 'helper' },
    ];
}

const DYNAMIC = { dynamic: true, target: 'file', targetType: 'msg' };

// Runs `fn` while process.platform reports `platform` (for the Windows-only path checks).
async function onPlatform(platform, fn) {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    try {
        return await fn();
    } finally {
        Object.defineProperty(process, 'platform', descriptor);
    }
}

function mkfifo(file, context) {
    try {
        execFileSync('mkfifo', [file]);
    } catch {
        context.skip();
    }
    return file;
}

describe('security (file nodes)', function () {
    this.timeout(10000);

    let sandbox;

    beforeEach(function (done) {
        sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-security-')));
        jail = { root: sandbox, calls: [] };
        helper.startServer(done);
    });

    afterEach(function (done) {
        helper.unload().then(() =>
            helper.stopServer(() => {
                jail = null;
                fs.rmSync(sandbox, { recursive: true, force: true });
                done();
            }),
        );
    });

    function put(name, content) {
        const file = path.join(sandbox, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
        return file;
    }

    describe('path traversal', function () {
        // SEC-FILE-01: before the fix the sidebar help never said that dynamic mode lets msg name any
        // path (only the README did).
        it('SEC-FILE-01 [fixed] the help of every node warns that msg-supplied paths are not sandboxed', function () {
            for (const type of ['file-read', 'file-write', 'file-transfer']) {
                assert.match(
                    helpText(`${type}.html`, type),
                    /sandbox|untrusted|any (file|path|directory)/i,
                    `${type} help has no warning`,
                );
            }
        });

        it('SEC-FILE-06 [guard] dynamic mode uses msg.file.path literally; msg cannot select a typed-input type', async function () {
            const literal = put("$env('HOME')", 'literal');
            await helper.load(fileReadNode, flow('file-read', DYNAMIC));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'read', path: literal, pathType: 'env', sourceType: 'jsonata' },
            });
            assert.ifError(result.err);
            assert.equal(result.msg.file.data.toString(), 'literal');
            assert.deepEqual(
                jail.calls.filter((call) => call.outside),
                [],
            );
        });

        it('SEC-FILE-06 [guard] a msg-typed path value is used literally, not re-evaluated', async function () {
            const literal = put('${HOME}', 'literal');
            await helper.load(
                fileReadNode,
                flow('file-read', {
                    actionRead: true,
                    source: 'payload',
                    sourceType: 'msg',
                    target: 'file',
                    targetType: 'msg',
                }),
            );
            const result = await trigger(helper, 'n1', 'out', { payload: literal });
            assert.ifError(result.err);
            assert.equal(result.msg.file.data.toString(), 'literal');
        });

        it('SEC-FILE-06 [guard] file-read rejects a non-string path (Buffer, object) before any fs call', async function () {
            await helper.load(fileReadNode, flow('file-read', DYNAMIC));
            for (const value of [Buffer.from(put('b.txt', 'b')), { toString: () => sandbox }]) {
                const result = await trigger(helper, 'n1', 'out', {
                    file: { action: 'read', path: value },
                });
                assert.equal(result.err && result.err.code, 'INVALID_PATH');
            }
            assert.deepEqual(jail.calls, []);
        });

        it('SEC-FILE-06 [guard] a NUL byte in a read or write path is rejected before any I/O', async function () {
            put('secret.txt', 'secret');
            await helper.load(fileReadNode, flow('file-read', DYNAMIC));
            const read = await trigger(helper, 'n1', 'out', {
                file: { action: 'read', path: path.join(sandbox, 'secret.txt\0.png') },
            });
            assert.equal(read.err && read.err.code, 'ERR_INVALID_ARG_VALUE');
            await helper.unload();

            await helper.load(fileWriteNode, flow('file-write', { dynamic: true }));
            const write = await trigger(helper, 'n1', 'out', {
                file: { action: 'write', path: path.join(sandbox, 'out.txt\0.png'), data: 'x' },
            });
            assert.equal(write.err && write.err.code, 'ERR_INVALID_ARG_VALUE');
            assert.deepEqual(fs.readdirSync(sandbox), ['secret.txt']);
        });

        it('SEC-FILE-06 [guard] msg cannot set the mode, open flag or encoding of a write', async function () {
            const control = put('control.txt', 'control');
            const target = put('target.txt', 'old');
            await helper.load(fileWriteNode, flow('file-write', { dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: {
                    action: 'write',
                    path: target,
                    data: 'new',
                    mode: 0o4777,
                    flag: 'a',
                    encoding: 'base64',
                },
            });
            assert.ifError(result.err);
            assert.equal(fs.readFileSync(target, 'utf8'), 'new');
            const created = path.join(sandbox, 'created.txt');
            const second = await trigger(helper, 'n1', 'out', {
                file: { action: 'write', path: created, data: 'x', mode: 0o4777 },
            });
            assert.ifError(second.err);
            const mode = fs.statSync(created).mode & 0o7777;
            assert.equal(mode, fs.statSync(control).mode & 0o7777);
            assert.equal(mode & 0o7111, 0);
        });

        it('SEC-FILE-06 [guard] deleting a symlink removes only the link, not its target', async function () {
            const secret = put('outside/secret.txt', 'secret');
            const link = path.join(sandbox, 'link.txt');
            fs.symlinkSync('outside/secret.txt', link);
            await helper.load(fileTransferNode, flow('file-transfer', { dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'delete', source: link },
            });
            assert.ifError(result.err);
            assert.throws(() => fs.lstatSync(link), { code: 'ENOENT' });
            assert.equal(fs.readFileSync(secret, 'utf8'), 'secret');
        });

        it('SEC-FILE-06 [guard] a move onto a planted symlink replaces the link, not its target', async function () {
            const secret = put('outside/secret.txt', 'secret');
            const src = put('in/report.txt', 'report');
            const dest = path.join(sandbox, 'out.txt');
            fs.symlinkSync('outside/secret.txt', dest);
            await helper.load(fileTransferNode, flow('file-transfer', { dynamic: true }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'move', source: src, destination: dest },
            });
            assert.ifError(result.err);
            assert.equal(fs.lstatSync(dest).isSymbolicLink(), false);
            assert.equal(fs.readFileSync(dest, 'utf8'), 'report');
            assert.equal(fs.readFileSync(secret, 'utf8'), 'secret');
        });

        it('SEC-FILE-06 [guard] an own "__proto__" key in msg.file does not pollute Object.prototype', async function () {
            const file = JSON.parse(
                `{"action":"exists","path":${JSON.stringify(put('p.txt', 'p'))},` +
                    '"__proto__":{"polluted":"yes"}}',
            );
            await helper.load(fileReadNode, flow('file-read', DYNAMIC));
            const result = await trigger(helper, 'n1', 'out', { file });
            assert.ifError(result.err);
            assert.equal(result.msg.file.exists, true);
            assert.equal({}.polluted, undefined);
            assert.equal(Object.prototype.polluted, undefined);
        });
    });

    describe('resource exhaustion', function () {
        // FIFO and device cases: a regression must fail fast, not hang.
        this.timeout(4000);

        // SEC-FILE-02: before the fix file-read called fs.readFileSync on a FIFO. Unconfined, that
        // blocked the event loop until a writer appeared and then read without bound (the same
        // happened for /dev/zero or /dev/urandom); the confining fs rejected the call instead.
        it('SEC-FILE-02 [fixed] file-read refuses a non-regular file (FIFO) without opening it for reading', async function () {
            const fifo = path.join(sandbox, 'pipe');
            try {
                execFileSync('mkfifo', [fifo]);
            } catch {
                this.skip();
            }
            await helper.load(fileReadNode, flow('file-read', DYNAMIC));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'read', path: fifo },
            });
            assert.ok(result.err, 'the read must fail');
            assert.equal(result.err.code, 'NOT_REGULAR_FILE');
            assert.deepEqual(
                jail.calls.filter((call) => call.fifo),
                [],
            );
            assert.deepEqual(
                jail.calls.filter((call) => /open|read/i.test(call.name)),
                [],
                'the FIFO is not opened at all',
            );
        });

        // SEC-FILE-02: before the fix file-read had no size limit; the whole file was read
        // synchronously into one Buffer (up to Node's 2 GiB limit per message). The option is
        // `maxFileSize` in MiB (the audit test assumed `maxSize` in bytes), so the file here is a
        // sparse 1 MiB + 1 byte against a 1 MiB limit.
        it('SEC-FILE-02 [fixed] file-read rejects a file larger than its configured maxFileSize without reading it', async function () {
            const big = put('big.bin', '');
            fs.truncateSync(big, 1024 * 1024 + 1);
            await helper.load(fileReadNode, flow('file-read', { ...DYNAMIC, maxFileSize: 1 }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'read', path: big },
            });
            assert.equal(result.err && result.err.code, 'FILE_TOO_LARGE');
            assert.equal(result.msg, undefined);
            assert.deepEqual(
                jail.calls.filter((call) => /open|read/i.test(call.name)),
                [],
                'the file is not opened',
            );
        });
    });

    describe('base directory (SEC-FILE-01, SEC-FILE-03)', function () {
        // A base directory with a file, a sibling directory outside it with a secret, and symlinks
        // inside the base that lead out of it: one to the outside directory, one to the secret.
        function layout() {
            const base = path.join(sandbox, 'base');
            put('base/in/report.txt', 'report');
            const secret = put('outside/secret.txt', 'secret');
            fs.symlinkSync('../outside', path.join(base, 'escape'));
            fs.symlinkSync('../outside/secret.txt', path.join(base, 'secret-link.txt'));
            return { base, secret, outside: path.dirname(secret) };
        }

        function assertOutsideIntact(outside) {
            assert.deepEqual(fs.readdirSync(outside), ['secret.txt']);
            assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'secret');
        }

        function load(base) {
            return helper.load(
                [fileReadNode, fileWriteNode, fileTransferNode],
                [
                    { id: 'r', type: 'file-read', ...DYNAMIC, baseDir: base, wires: [['out']] },
                    { id: 'w', type: 'file-write', dynamic: true, baseDir: base, wires: [['out']] },
                    {
                        id: 't',
                        type: 'file-transfer',
                        dynamic: true,
                        baseDir: base,
                        wires: [['out']],
                    },
                    { id: 'out', type: 'helper' },
                ],
            );
        }

        it('SEC-FILE-01 [fixed] relative paths resolve against the base directory, and work inside it', async function () {
            const { base } = layout();
            await load(base);
            const read = await trigger(helper, 'r', 'out', {
                file: { action: ['read', 'exists'], path: 'in/report.txt' },
            });
            assert.ifError(read.err);
            assert.equal(read.msg.file.data.toString(), 'report');
            assert.equal(read.msg.file.path, path.join(base, 'in', 'report.txt'));
            const steps = [
                ['w', { action: 'write', path: 'out/new.txt', data: 'new', createDir: true }],
                ['w', { action: 'append', path: 'out/new.txt', data: '+' }],
                ['t', { action: 'copy', source: 'in/report.txt', destination: 'out/copy.txt' }],
                ['t', { action: 'move', source: 'out/copy.txt', destination: 'out/moved.txt' }],
                ['t', { action: 'delete', source: 'out/moved.txt' }],
                ['t', { action: 'delete', source: 'secret-link.txt' }],
            ];
            for (const [id, file] of steps) {
                const result = await trigger(helper, id, 'out', { file });
                assert.ifError(result.err);
            }
            assert.equal(fs.readFileSync(path.join(base, 'out', 'new.txt'), 'utf8'), 'new+');
            assert.deepEqual(fs.readdirSync(path.join(base, 'out')), ['new.txt']);
            // Deleting a link inside the base removes the link only.
            assert.equal(fs.existsSync(path.join(base, 'secret-link.txt')), false);
        });

        it('SEC-FILE-01 [fixed] ".." and absolute paths outside the base directory are refused before any fs call', async function () {
            const { base, secret, outside } = layout();
            await load(base);
            const requests = (target) => [
                ['r', { action: ['read', 'exists', 'stat'], path: target }],
                ['w', { action: 'write', path: target, data: 'pwned', createDir: true }],
                ['w', { action: 'append', path: target, data: 'pwned' }],
                ['t', { action: 'copy', source: target, destination: 'in/stolen.txt' }],
                ['t', { action: 'copy', source: 'in/report.txt', destination: target }],
                ['t', { action: 'move', source: target, destination: 'in/stolen.txt' }],
                ['t', { action: 'move', source: 'in/report.txt', destination: target }],
                ['t', { action: 'delete', source: target }],
            ];
            for (const target of ['../outside/secret.txt', secret, path.join(base, '..', 'x')]) {
                for (const [id, file] of requests(target)) {
                    jail.calls = [];
                    const result = await trigger(helper, id, 'out', { file });
                    const label = `${id} ${JSON.stringify(file)}`;
                    assert.equal(result.err && result.err.code, 'PATH_OUTSIDE_BASE', label);
                    assert.deepEqual(jail.calls, [], `${label} touched the filesystem`);
                }
            }
            assertOutsideIntact(outside);
            assert.equal(fs.readFileSync(path.join(base, 'in', 'report.txt'), 'utf8'), 'report');
        });

        it('SEC-FILE-01 [fixed] symlinks inside the base directory cannot lead out of it', async function () {
            const { base, outside } = layout();
            await load(base);
            const refused = [
                ['r', { action: 'read', path: 'secret-link.txt' }],
                ['r', { action: 'stat', path: 'escape/secret.txt' }],
                ['w', { action: 'write', path: 'escape/secret.txt', data: 'pwned' }],
                ['w', { action: 'write', path: 'escape/new.txt', data: 'pwned' }],
                ['w', { action: 'write', path: 'escape/deep/new.txt', data: 'x', createDir: true }],
                ['t', { action: 'copy', source: 'secret-link.txt', destination: 'in/stolen.txt' }],
                [
                    't',
                    { action: 'copy', source: 'in/report.txt', destination: 'escape/planted.txt' },
                ],
                [
                    't',
                    { action: 'move', source: 'escape/secret.txt', destination: 'in/stolen.txt' },
                ],
                ['t', { action: 'move', source: 'in/report.txt', destination: 'escape/moved.txt' }],
                ['t', { action: 'delete', source: 'escape/secret.txt' }],
            ];
            for (const [id, file] of refused) {
                const result = await trigger(helper, id, 'out', { file });
                const label = `${id} ${JSON.stringify(file)}`;
                assert.equal(result.err && result.err.code, 'PATH_OUTSIDE_BASE', label);
            }
            assertOutsideIntact(outside);
            assert.deepEqual(fs.readdirSync(path.join(base, 'in')), ['report.txt']);
        });

        it('SEC-FILE-03 [fixed] inside a base directory, write, append, copy and move never follow a symlink at the destination', async function () {
            const { base, outside } = layout();
            // A link to a file inside the base is refused as well: writing through it would
            // change its target.
            fs.symlinkSync('in/report.txt', path.join(base, 'inner-link.txt'));
            await load(base);
            for (const destination of ['secret-link.txt', 'inner-link.txt']) {
                for (const [id, file] of [
                    ['w', { action: 'write', path: destination, data: 'pwned' }],
                    ['w', { action: 'append', path: destination, data: 'pwned' }],
                    ['t', { action: 'copy', source: 'in/report.txt', destination }],
                    ['t', { action: 'move', source: 'in/report.txt', destination }],
                ]) {
                    const result = await trigger(helper, id, 'out', { file });
                    const label = `${id} ${JSON.stringify(file)}`;
                    assert.ok(result.err, label);
                    assert.match(
                        result.err.code,
                        /^(SYMLINK_NOT_ALLOWED|PATH_OUTSIDE_BASE)$/,
                        label,
                    );
                }
            }
            assertOutsideIntact(outside);
            assert.equal(fs.readFileSync(path.join(base, 'in', 'report.txt'), 'utf8'), 'report');
            assert.ok(fs.lstatSync(path.join(base, 'inner-link.txt')).isSymbolicLink());
        });

        it('SEC-FILE-03 [fixed] inside a base directory, write, append and copy open the destination with O_NOFOLLOW', async function () {
            const { base } = layout();
            await load(base);
            for (const [id, file] of [
                ['w', { action: 'write', path: 'a.txt', data: 'a' }],
                ['w', { action: 'append', path: 'a.txt', data: 'b' }],
                ['t', { action: 'copy', source: 'in/report.txt', destination: 'c.txt' }],
            ]) {
                const result = await trigger(helper, id, 'out', { file });
                assert.ifError(result.err);
            }
            const flags = (call) =>
                call.name === 'promises.open' ? call.args[1] : (call.args[2] || {}).flag;
            const opens = jail.calls.filter(
                (call) =>
                    ['writeFile', 'appendFile', 'promises.open'].includes(call.name) &&
                    call.paths[0] !== path.join(base, 'in', 'report.txt'),
            );
            assert.deepEqual(
                opens.map((call) => call.name),
                ['writeFile', 'appendFile', 'promises.open'],
            );
            for (const call of opens) {
                assert.equal(typeof flags(call), 'number', call.name);
                assert.ok(flags(call) & fs.constants.O_NOFOLLOW, `${call.name} without O_NOFOLLOW`);
                assert.ok(flags(call) & fs.constants.O_NONBLOCK, `${call.name} without O_NONBLOCK`);
            }
            assert.equal(fs.readFileSync(path.join(base, 'a.txt'), 'utf8'), 'ab');
            assert.equal(fs.readFileSync(path.join(base, 'c.txt'), 'utf8'), 'report');
        });

        it('SEC-FILE-01 [fixed] a missing base directory fails every request with BASE_DIR_INVALID', async function () {
            const base = path.join(sandbox, 'missing-base');
            await load(base);
            const result = await trigger(helper, 'w', 'out', {
                file: { action: 'write', path: 'x.txt', data: 'x', createDir: true },
            });
            assert.equal(result.err && result.err.code, 'BASE_DIR_INVALID');
            assert.equal(fs.existsSync(base), false);
        });

        it('SEC-FILE-01 [fixed] file-transfer refuses to move a protected directory (home stand-in)', async function () {
            const home = path.join(sandbox, 'home');
            put('home/keep.txt', 'keep');
            const savedHome = process.env.HOME;
            process.env.HOME = home;
            try {
                await helper.load(fileTransferNode, flow('file-transfer', { dynamic: true }));
                for (const source of [home, `${home}${path.sep}sub${path.sep}..`, sandbox]) {
                    const result = await trigger(helper, 'n1', 'out', {
                        file: { action: 'move', source, destination: path.join(sandbox, 'away') },
                    });
                    assert.equal(result.err && result.err.code, 'PROTECTED_PATH', source);
                }
            } finally {
                process.env.HOME = savedHome;
            }
            assert.equal(fs.readFileSync(path.join(home, 'keep.txt'), 'utf8'), 'keep');
        });
    });

    describe('file types and sizes (SEC-FILE-02, SEC-FILE-04)', function () {
        // FIFO and device cases: a regression must fail fast, not hang.
        this.timeout(4000);

        it('SEC-FILE-02 [fixed] a symlink to a character device (/dev/zero) is refused without opening it', async function () {
            if (!fs.existsSync('/dev/zero')) this.skip();
            const link = path.join(sandbox, 'zero');
            fs.symlinkSync('/dev/zero', link);
            await helper.load(fileReadNode, flow('file-read', DYNAMIC));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'read', path: link },
            });
            assert.equal(result.err && result.err.code, 'NOT_REGULAR_FILE');
            assert.deepEqual(
                jail.calls.filter((call) => call.device || /open|read/i.test(call.name)),
                [],
            );
        });

        it('SEC-FILE-02 [fixed] the size cap also holds while reading, when the declared size is wrong', async function () {
            // procfs reports size 0 for /proc/self/maps, which holds several KiB.
            if (!fs.existsSync('/proc/self/maps')) this.skip();
            const link = path.join(sandbox, 'maps');
            fs.symlinkSync('/proc/self/maps', link);
            await helper.load(
                fileReadNode,
                flow('file-read', { ...DYNAMIC, maxFileSize: 1 / 1024 }),
            );
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'read', path: link },
            });
            assert.equal(result.err && result.err.code, 'FILE_TOO_LARGE');
            assert.equal(result.msg, undefined);
        });

        it('SEC-FILE-02 [fixed] Max file size defaults to 100 MiB, 0 means no limit, and msg cannot change it', async function () {
            const big = put('big.bin', '');
            fs.truncateSync(big, 1024 * 1024 + 1);
            await helper.load(fileReadNode, flow('file-read', DYNAMIC));
            assert.equal(helper.getNode('n1').maxFileSize, 100 * 1024 * 1024);
            await helper.unload();
            await helper.load(fileReadNode, flow('file-read', { ...DYNAMIC, maxFileSize: 0 }));
            const unlimited = await trigger(helper, 'n1', 'out', {
                file: { action: 'read', path: big },
            });
            assert.ifError(unlimited.err);
            assert.equal(unlimited.msg.file.data.length, 1024 * 1024 + 1);
            await helper.unload();
            await helper.load(fileReadNode, flow('file-read', { ...DYNAMIC, maxFileSize: 1 }));
            const raised = await trigger(helper, 'n1', 'out', {
                file: { action: 'read', path: big, maxFileSize: 0, maxSize: 0 },
            });
            assert.equal(raised.err && raised.err.code, 'FILE_TOO_LARGE');
        });

        it('SEC-FILE-02 [fixed] file-read reads asynchronously (no readFileSync)', async function () {
            const file = put('a.txt', 'alpha');
            await helper.load(fileReadNode, flow('file-read', DYNAMIC));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'read', path: file },
            });
            assert.equal(result.msg.file.data.toString(), 'alpha');
            const names = jail.calls.map((call) => call.name);
            assert.ok(names.includes('promises.open'), names.join());
            assert.equal(names.includes('readFileSync'), false);
        });

        it('SEC-FILE-04 [fixed] file-write refuses a FIFO target without opening it', async function () {
            const fifo = mkfifo(path.join(sandbox, 'pipe'), this);
            await helper.load(fileWriteNode, flow('file-write', { dynamic: true }));
            for (const action of ['write', 'append']) {
                const result = await trigger(helper, 'n1', 'out', {
                    file: { action, path: fifo, data: 'x' },
                });
                assert.equal(result.err && result.err.code, 'NOT_REGULAR_FILE', action);
            }
            assert.deepEqual(
                jail.calls.filter((call) => call.fifo),
                [],
            );
        });

        it('SEC-FILE-04 [fixed] writes open the target non-blocking, in case it is replaced by a FIFO after the check', async function () {
            const target = path.join(sandbox, 'out.txt');
            await helper.load(fileWriteNode, flow('file-write', { dynamic: true }));
            for (const action of ['write', 'append']) {
                const result = await trigger(helper, 'n1', 'out', {
                    file: { action, path: target, data: 'x' },
                });
                assert.ifError(result.err);
            }
            const writes = jail.calls.filter((call) => /^(writeFile|appendFile)$/.test(call.name));
            assert.equal(writes.length, 2);
            for (const call of writes) {
                assert.ok(call.args[2].flag & fs.constants.O_NONBLOCK, call.name);
                // Without a base directory, a symlink at the target is still followed.
                assert.equal(call.args[2].flag & fs.constants.O_NOFOLLOW, 0, call.name);
            }
            assert.equal(fs.readFileSync(target, 'utf8'), 'xx');
        });

        it('SEC-FILE-04 [fixed] file-transfer refuses a FIFO as copy source or destination, and in a cross-device move', async function () {
            const fifo = mkfifo(path.join(sandbox, 'pipe'), this);
            const file = put('a.txt', 'alpha');
            await helper.load(fileTransferNode, flow('file-transfer', { dynamic: true }));
            for (const [source, destination] of [
                [fifo, path.join(sandbox, 'copy.txt')],
                [file, fifo],
            ]) {
                const result = await trigger(helper, 'n1', 'out', {
                    file: { action: 'copy', source, destination },
                });
                assert.equal(result.err && result.err.code, 'NOT_REGULAR_FILE', source);
            }
            const rename = fs.rename;
            fs.rename = (from, to, callback) =>
                process.nextTick(
                    callback,
                    Object.assign(new Error('cross-device'), { code: 'EXDEV' }),
                );
            try {
                const moved = await trigger(helper, 'n1', 'out', {
                    file: {
                        action: 'move',
                        source: fifo,
                        destination: path.join(sandbox, 'moved'),
                    },
                });
                assert.equal(moved.err && moved.err.code, 'NOT_REGULAR_FILE');
            } finally {
                fs.rename = rename;
            }
            assert.deepEqual(
                jail.calls.filter((call) => call.fifo),
                [],
            );
            assert.equal(fs.statSync(fifo).isFIFO(), true);
            assert.equal(fs.existsSync(path.join(sandbox, 'copy.txt')), false);
        });
    });

    describe('author-typed paths to FIFOs and devices (SEC-FILE-04)', function () {
        // A regression must fail fast, not hang.
        this.timeout(4000);

        it('SEC-FILE-04 [fixed] an author-typed string path to /dev/null still works for write, append and read', async function () {
            if (!fs.existsSync('/dev/null')) this.skip();
            const devNull = path.join(sandbox, 'null');
            fs.symlinkSync('/dev/null', devNull);
            for (const action of ['write', 'append']) {
                await helper.load(
                    fileWriteNode,
                    flow('file-write', {
                        action,
                        target: devNull,
                        targetType: 'str',
                        data: 'discarded',
                        dataType: 'str',
                    }),
                );
                const result = await trigger(helper, 'n1', 'out', {});
                assert.ifError(result.err);
                await helper.unload();
            }
            await helper.load(
                fileReadNode,
                flow('file-read', {
                    actionRead: true,
                    source: devNull,
                    sourceType: 'str',
                    target: 'file',
                    targetType: 'msg',
                }),
            );
            const read = await trigger(helper, 'n1', 'out', {});
            assert.ifError(read.err);
            assert.equal(read.msg.file.data.length, 0);
        });

        it('SEC-FILE-04 [fixed] an author-typed string path to a FIFO with a reader is written as before', async function () {
            const fifo = mkfifo(path.join(sandbox, 'pipe'), this);
            const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
            jail.fifoReaders = new Set([fifo]);
            try {
                await helper.load(
                    fileWriteNode,
                    flow('file-write', {
                        action: 'write',
                        target: fifo,
                        targetType: 'str',
                        data: 'hello',
                        dataType: 'str',
                    }),
                );
                const result = await trigger(helper, 'n1', 'out', {});
                assert.ifError(result.err);
                const buffer = Buffer.alloc(16);
                const read = fs.readSync(reader, buffer, 0, buffer.length, null);
                assert.equal(buffer.toString('utf8', 0, read), 'hello');
            } finally {
                fs.closeSync(reader);
            }
        });

        it('SEC-FILE-04 [fixed] a static path typed msg that names a FIFO or device is refused like a dynamic one', async function () {
            const fifo = mkfifo(path.join(sandbox, 'pipe'), this);
            const zero = path.join(sandbox, 'zero');
            if (fs.existsSync('/dev/zero')) fs.symlinkSync('/dev/zero', zero);
            const file = put('a.txt', 'alpha');
            await helper.load(
                [fileReadNode, fileWriteNode, fileTransferNode],
                [
                    {
                        id: 'r',
                        type: 'file-read',
                        actionRead: true,
                        source: 'payload',
                        sourceType: 'msg',
                        target: 'file',
                        targetType: 'msg',
                        wires: [['out']],
                    },
                    {
                        id: 'w',
                        type: 'file-write',
                        action: 'write',
                        target: 'payload',
                        targetType: 'msg',
                        data: 'x',
                        dataType: 'str',
                        wires: [['out']],
                    },
                    {
                        id: 't',
                        type: 'file-transfer',
                        action: 'copy',
                        source: file,
                        sourceType: 'str',
                        destination: 'payload',
                        destinationType: 'msg',
                        wires: [['out']],
                    },
                    { id: 'out', type: 'helper' },
                ],
            );
            const cases = [
                ['w', fifo],
                ['t', fifo],
                ['r', fifo],
            ];
            if (fs.existsSync(zero)) cases.push(['r', zero]);
            for (const [id, payload] of cases) {
                const result = await trigger(helper, id, 'out', { payload });
                assert.equal(result.err && result.err.code, 'NOT_REGULAR_FILE', `${id} ${payload}`);
            }
            assert.deepEqual(
                jail.calls.filter((call) => call.fifo || call.device),
                [],
            );
        });
    });

    describe('races inside a base directory (SEC-FILE-01)', function () {
        it('SEC-FILE-01 [fixed] a read or copy source swapped for a symlink after the check is refused', async function () {
            const base = path.join(sandbox, 'base');
            const target = put('base/report.txt', 'report');
            const secret = put('outside/secret.txt', 'secret');
            // Just before the node opens the checked file, it is replaced by a link to the secret.
            const swapBeforeOpen = () => {
                let swapped = false;
                jail.before = (name, args) => {
                    if (swapped || name !== 'promises.open' || args[0] !== target) return;
                    swapped = true;
                    fs.unlinkSync(target);
                    fs.symlinkSync(secret, target);
                };
            };
            await helper.load(
                [fileReadNode, fileTransferNode],
                [
                    { id: 'r', type: 'file-read', ...DYNAMIC, baseDir: base, wires: [['out']] },
                    {
                        id: 't',
                        type: 'file-transfer',
                        dynamic: true,
                        baseDir: base,
                        wires: [['out']],
                    },
                    { id: 'out', type: 'helper' },
                ],
            );
            swapBeforeOpen();
            const read = await trigger(helper, 'r', 'out', {
                file: { action: 'read', path: 'report.txt' },
            });
            assert.equal(read.err && read.err.code, 'PATH_OUTSIDE_BASE');
            assert.equal(read.msg, undefined);

            fs.unlinkSync(target);
            fs.writeFileSync(target, 'report');
            swapBeforeOpen();
            const copied = await trigger(helper, 't', 'out', {
                file: { action: 'copy', source: 'report.txt', destination: 'copy.txt' },
            });
            assert.equal(copied.err && copied.err.code, 'PATH_OUTSIDE_BASE');
            assert.equal(fs.existsSync(path.join(base, 'copy.txt')), false);
            jail.before = null;
        });
    });

    describe('limit parsing', function () {
        it('SEC-FILE-02 [fixed] a tiny positive Max file size never rounds down to 0 (no limit)', function () {
            assert.equal(guard.parseMebibytes(1e-9, 100), 1);
            assert.equal(guard.parseMebibytes(0.5, 100), 512 * 1024);
            assert.equal(guard.parseMebibytes(0, 100), 0);
            assert.equal(guard.parseMebibytes('', 100), 100 * 1024 * 1024);
            assert.equal(guard.parseMebibytes(-1, 100), 100 * 1024 * 1024);
        });
    });

    describe('Windows network and device paths (SEC-FILE-05)', function () {
        it('SEC-FILE-05 [fixed] UNC, device-namespace and reserved device paths are classified with Windows rules', function () {
            for (const p of ['\\\\server\\share\\x', '//server/share/x', '\\\\server\\share']) {
                assert.equal(guard.windowsPathKind(p), 'unc', p);
            }
            for (const p of [
                '\\\\?\\C:\\x',
                '\\\\.\\pipe\\x',
                '//./COM1',
                'C:\\data\\nul.txt',
                'aux',
            ]) {
                assert.equal(guard.windowsPathKind(p), 'device', p);
            }
            for (const p of ['C:\\data\\in.txt', 'data\\in.txt', '/data/in.txt', 'nullable.txt']) {
                assert.equal(guard.windowsPathKind(p), null, p);
            }
            const win = { platform: 'win32' };
            assert.throws(() => guard.preparePath('\\\\host\\share\\x', win), {
                code: 'UNC_PATH_NOT_ALLOWED',
            });
            assert.doesNotThrow(() =>
                guard.preparePath('\\\\host\\share\\x', { ...win, allowUnc: true }),
            );
            assert.throws(() => guard.preparePath('\\\\.\\pipe\\x', { ...win, allowUnc: true }), {
                code: 'DEVICE_PATH_NOT_ALLOWED',
            });
            assert.doesNotThrow(() =>
                guard.preparePath('\\\\host\\share\\x', { platform: 'linux' }),
            );
        });

        it('SEC-FILE-05 [fixed] the nodes refuse a UNC path before any fs call (win32 simulated)', async function () {
            await helper.load(
                [fileReadNode, fileWriteNode, fileTransferNode],
                [
                    { id: 'r', type: 'file-read', ...DYNAMIC, wires: [['out']] },
                    { id: 'w', type: 'file-write', dynamic: true, wires: [['out']] },
                    { id: 't', type: 'file-transfer', dynamic: true, wires: [['out']] },
                    { id: 'out', type: 'helper' },
                ],
            );
            const unc = '\\\\attacker\\share\\x.txt';
            const local = path.join(sandbox, 'local.txt');
            const results = await onPlatform('win32', async () => [
                await trigger(helper, 'r', 'out', { file: { action: 'read', path: unc } }),
                await trigger(helper, 'w', 'out', {
                    file: { action: 'write', path: '//attacker/share/x.txt', data: 'x' },
                }),
                await trigger(helper, 't', 'out', {
                    file: { action: 'copy', source: local, destination: unc },
                }),
                await trigger(helper, 't', 'out', { file: { action: 'delete', source: unc } }),
            ]);
            for (const result of results) {
                assert.equal(result.err && result.err.code, 'UNC_PATH_NOT_ALLOWED');
            }
            assert.deepEqual(jail.calls, []);
        });
    });

    describe('command injection', function () {
        it('SEC-FILE-07 [guard] no child_process, eval or shell is used by any node', function () {
            // Includes the shared helpers under src/lib.
            const files = fs
                .readdirSync(SRC, { recursive: true })
                .filter((name) => String(name).endsWith('.js'));
            assert.ok(files.includes(path.join('lib', 'path-guard.js')));
            for (const file of files) {
                const source = fs.readFileSync(path.join(SRC, file), 'utf8');
                assert.doesNotMatch(
                    source,
                    /child_process|\bexecSync\b|\bexecFile|\bspawn\b|\bfork\(|\beval\(|new Function|require\(['"]vm['"]\)/,
                    file,
                );
            }
        });

        it('SEC-FILE-07 [guard] shell metacharacters and option-like names are used as literal file names', async function () {
            const names = ['$(touch pwned)', 'a;touch pwned', '`touch pwned`', '--force'];
            await helper.load(fileWriteNode, flow('file-write', { dynamic: true }));
            for (const name of names) {
                const result = await trigger(helper, 'n1', 'out', {
                    file: { action: 'write', path: path.join(sandbox, name), data: name },
                });
                assert.ifError(result.err);
            }
            assert.deepEqual(fs.readdirSync(sandbox).sort(), [...names].sort());
        });
    });

    describe('authorization', function () {
        it('SEC-FILE-08 [guard] the nodes register no HTTP admin or HTTP node endpoints', function () {
            const touched = [];
            const recorder = (surface) =>
                new Proxy(
                    {},
                    {
                        get: (target, prop) => () => touched.push(`${surface}.${String(prop)}`),
                    },
                );
            const registered = [];
            const RED = {
                nodes: { registerType: (type) => registered.push(type), createNode() {} },
                util: {},
                httpAdmin: recorder('httpAdmin'),
                httpNode: recorder('httpNode'),
                auth: { needsPermission: () => () => {} },
                settings: {},
            };
            for (const file of fs.readdirSync(SRC).filter((name) => name.endsWith('.js'))) {
                require(path.join(SRC, file))(RED);
                for (const ext of ['.js', '.html']) {
                    const text = fs.readFileSync(
                        path.join(SRC, file.replace(/\.js$/, ext)),
                        'utf8',
                    );
                    assert.doesNotMatch(text, /httpAdmin|httpNode|credentials\s*:/, file);
                }
            }
            assert.deepEqual(registered.sort(), ['file-read', 'file-transfer', 'file-write']);
            assert.deepEqual(touched, []);
        });
    });
});
