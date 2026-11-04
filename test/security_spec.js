'use strict';

// Security audit tests (see SECURITY-AUDIT.md). `[open]` tests assert the desired behavior of an
// open finding and are pending until the code is fixed; `[guard]` tests pin verified-secure
// behavior. Every filesystem path used here lives in a fresh fs.mkdtemp sandbox under os.tmpdir().
// The file nodes get a confining `fs`: any call whose path argument resolves outside the sandbox
// is recorded and rejected before the real function runs. A blocking read or open of a FIFO is
// recorded and rejected the same way, so no test can hang on one.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');
const helper = require('node-red-node-test-helper');
const { trigger } = require('./helpers/harness');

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
let jail = null; // { root, calls: [{ name, paths, outside, fifo }] }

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

function opensFifoBlocking(name, args, paths) {
    const base = baseName(name);
    if (base === 'copyFile') return isFifo(paths[0]);
    if (!BLOCKING_ON_FIFO.has(base) || !paths[0] || !isFifo(paths[0])) return false;
    const flags = base === 'open' ? args[1] : undefined;
    return !(typeof flags === 'number' && flags & fs.constants.O_NONBLOCK);
}

function confine(name, real) {
    const wrapped = function (...args) {
        if (!jail) throw new Error(`fs.${name} called outside a security test`);
        const paths = pathArgs(name, args)
            .filter((p) => typeof p === 'string' || Buffer.isBuffer(p) || p instanceof URL)
            .map((p) => path.resolve(Buffer.isBuffer(p) ? p.toString() : String(p)));
        const outside = paths.some((p) => p !== jail.root && !p.startsWith(jail.root + path.sep));
        const fifo = !outside && opensFifoBlocking(name, args, paths);
        jail.calls.push({ name, paths, outside, fifo });
        if (outside || fifo) {
            const why = outside ? 'outside the sandbox' : 'would block on a FIFO';
            const err = new Error(`fs.${name} ${why}: ${paths.join(', ')}`);
            err.code = outside ? 'ESANDBOX' : 'EFIFOBLOCK';
            throw err;
        }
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
        // Demonstrates SEC-FILE-01: the sidebar help never says that dynamic mode lets msg name any
        // path (the README does).
        it.skip('SEC-FILE-01 [open] the help of every node warns that msg-supplied paths are not sandboxed', function () {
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
        // Demonstrates SEC-FILE-02: file-read calls fs.readFileSync on a FIFO. Unconfined, that
        // blocks the event loop until a writer appears and then reads without bound (the same
        // happens for /dev/zero or /dev/urandom); here the confining fs rejects the call instead.
        it.skip('SEC-FILE-02 [open] file-read refuses a non-regular file (FIFO) without opening it for reading', async function () {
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
            assert.deepEqual(
                jail.calls.filter((call) => call.fifo),
                [],
            );
        });

        // Demonstrates SEC-FILE-02: file-read has no size limit; the whole file is read
        // synchronously into one Buffer (up to Node's 2 GiB limit per message).
        it.skip('SEC-FILE-02 [open] file-read rejects a file larger than its configured maxSize without reading it', async function () {
            const big = put('big.bin', Buffer.alloc(64, 1));
            await helper.load(fileReadNode, flow('file-read', { ...DYNAMIC, maxSize: 16 }));
            const result = await trigger(helper, 'n1', 'out', {
                file: { action: 'read', path: big },
            });
            assert.equal(result.err && result.err.code, 'FILE_TOO_LARGE');
            assert.equal(result.msg, undefined);
        });
    });

    describe('command injection', function () {
        it('SEC-FILE-07 [guard] no child_process, eval or shell is used by any node', function () {
            for (const file of fs.readdirSync(SRC).filter((name) => name.endsWith('.js'))) {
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
