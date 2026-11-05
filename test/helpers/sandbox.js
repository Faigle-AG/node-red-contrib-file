'use strict';

// Loads a src module whose `fs` is confined to a sandbox directory. While a sandbox is active, each
// call is recorded in `sandbox.calls` as { name, paths, outside, fifo, device, args }, and rejected
// before the real function runs when a path argument lies outside the sandbox root (ESANDBOX), when
// it would open a FIFO blocking (EFIFOBLOCK), or when it would read a device other than /dev/null
// (EDEVICE). So no test can touch the real filesystem, hang on a FIFO or read without bound, even
// against regressed code. With no active sandbox, every call fails. A test may list FIFOs it holds
// a reader for in `sandbox.fifoReaders`, and may set `sandbox.around(name, args, run)` to run a
// call itself (`run(args)` runs the real function), to hold its callback or simulate a race.
// Mocha, the test helper and Node keep the real fs.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const TWO_PATHS = new Set(['copyFile', 'cp', 'rename', 'link']);
// Functions that block on a FIFO without a peer (open without O_NONBLOCK, then read until EOF).
const BLOCKING_ON_FIFO = new Set([
    'readFile',
    'createReadStream',
    'open',
    'writeFile',
    'appendFile',
]);
let sandbox = null;

const baseName = (name) => name.replace(/^promises\./, '').replace(/Sync$/, '');

function pathArgs(name, args) {
    const base = baseName(name);
    if (TWO_PATHS.has(base)) return args.slice(0, 2);
    if (base === 'symlink') return args.slice(1, 2);
    return args.slice(0, 1);
}

function statOf(p) {
    try {
        return fs.statSync(p);
    } catch {
        return null;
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
    const stats = reads && paths[0] && statOf(paths[0]);
    if (!stats || !(stats.isCharacterDevice() || stats.isBlockDevice())) return false;
    try {
        return fs.realpathSync(paths[0]) !== '/dev/null';
    } catch {
        return true;
    }
}

function opensFifoBlocking(name, args, paths) {
    const base = baseName(name);
    if (base !== 'copyFile' && !BLOCKING_ON_FIFO.has(base)) return false;
    if (!paths[0] || !statOf(paths[0])?.isFIFO()) return false;
    if (base === 'copyFile') return true;
    const flags =
        base === 'open'
            ? args[1]
            : base === 'writeFile' || base === 'appendFile'
              ? (args[2] || {}).flag
              : undefined;
    if (typeof flags === 'number' && flags & fs.constants.O_NONBLOCK) return false;
    // Writing to a FIFO whose reader the test holds open does not block.
    const writes =
        base === 'writeFile' || base === 'appendFile' || (base === 'open' && !isReadOnly(flags));
    return !(writes && sandbox.fifoReaders && sandbox.fifoReaders.has(paths[0]));
}

function confine(name, real) {
    return function (...args) {
        if (!sandbox) throw new Error(`fs.${name} called outside a sandbox`);
        const paths = pathArgs(name, args)
            .filter((p) => typeof p === 'string' || Buffer.isBuffer(p) || p instanceof URL)
            .map((p) => path.resolve(String(p)));
        const outside = paths.some(
            (p) => p !== sandbox.root && !p.startsWith(sandbox.root + path.sep),
        );
        const fifo = !outside && opensFifoBlocking(name, args, paths);
        const device = !outside && !fifo && readsDevice(name, args, paths);
        sandbox.calls.push({ name, paths, outside, fifo, device, args });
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
        if (sandbox.around) return sandbox.around(name, args, (runArgs) => real(...runArgs));
        return real(...args);
    };
}

function confinedModule(real, prefix) {
    return new Proxy(real, {
        get(target, prop) {
            if (prop === 'promises' && !prefix) return confinedPromises;
            const value = Reflect.get(target, prop);
            if (typeof value !== 'function' || !/^[a-z]/.test(String(prop))) return value;
            return confine(`${prefix}${String(prop)}`, value.bind(target));
        },
    });
}

const confinedPromises = confinedModule(fs.promises, 'promises.');
const confinedFs = confinedModule(fs, '');

// Loads src/<file> with require('fs') (and 'fs/promises') returning the confined module.
function loadConfined(file) {
    const filename = path.join(__dirname, '../../src', file);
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

// Creates a fresh directory under os.tmpdir() (its real path) and makes it the active sandbox.
function startSandbox(prefix) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    sandbox = { root, calls: [], fifoReaders: null, around: null };
    return sandbox;
}

// Ends the active sandbox, removes its directory, and returns the calls that were outside it.
function endSandbox() {
    if (!sandbox) return [];
    const outside = sandbox.calls.filter((call) => call.outside);
    fs.rmSync(sandbox.root, { recursive: true, force: true });
    sandbox = null;
    return outside;
}

module.exports = { loadConfined, startSandbox, endSandbox, confinedFs };
