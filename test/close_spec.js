'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const { deferred, settle } = require('./helpers/harness');
const { loadConfined, startSandbox, endSandbox } = require('./helpers/sandbox');

helper.init(require.resolve('node-red'));

// The file nodes use a sandboxed fs (see helpers/sandbox.js), so the tests can see and hold the
// filesystem calls they start.
const fileReadNode = loadConfined('file-read.js');
const fileWriteNode = loadConfined('file-write.js');
const fileTransferNode = loadConfined('file-transfer.js');

const CALLBACK_OPERATIONS = new Set(['appendFile', 'writeFile', 'copyFile', 'rename', 'unlink']);

// Counts the filesystem calls the nodes start from now on, in `sandbox.calls`. With `hold`, each
// callback operation runs for real but its callback waits until the test releases it, with the
// real result or an injected error. With `exdev`, rename does not run and fails as a cross-device
// rename does (EXDEV), so a move falls back to copy and unlink. Returns the held releases.
function instrumentFs(sandbox, { hold = false, exdev = false } = {}) {
    const held = [];
    sandbox.calls = [];
    sandbox.around = (name, args, run) => {
        if (exdev && name === 'rename') {
            const callback = args.pop();
            const fail = () =>
                callback(Object.assign(new Error('cross-device link'), { code: 'EXDEV' }));
            if (!hold) return setImmediate(fail);
            const release = deferred();
            held.push(release);
            release.promise.then(fail);
            return;
        }
        if (hold && CALLBACK_OPERATIONS.has(name)) {
            const callback = args.pop();
            const release = deferred();
            held.push(release);
            args.push((...result) => {
                release.promise.then((error) => callback(...(error ? [error] : result)));
            });
        }
        return run(args);
    };
    return held;
}

const callNames = (sandbox) => sandbox.calls.map((call) => call.name);

// Records what a node reports from the moment of the call: completions (done/_complete),
// sends (messages reaching the wired output node), statuses and errors.
function observe(node) {
    const seen = { completions: [], sends: 0, statuses: [], errors: [] };
    const complete = node._complete;
    node._complete = function (msg, err) {
        seen.completions.push(err);
        return complete.call(this, msg, err);
    };
    helper.getNode('out').on('input', () => (seen.sends += 1));
    node.on('call:status', (call) => seen.statuses.push(call.args[0]));
    node.on('call:error', (call) => seen.errors.push(call.args[0]));
    return seen;
}

function assertQuiet(seen, completions = 1) {
    assert.deepEqual(seen.completions, new Array(completions).fill(undefined));
    assert.equal(seen.sends, 0);
    assert.deepEqual(seen.statuses, []);
    assert.deepEqual(seen.errors, []);
}

// Replaces node.getTypedProperty / setTypedProperty with calls the test releases.
function holdCalls(node, method) {
    const held = [];
    node[method] = () => {
        const call = deferred();
        held.push(call);
        return call.promise;
    };
    return held;
}

// Releases held calls in order, including calls the released ones go on to make.
async function releaseAll(held, value) {
    for (let i = 0; i < held.length; i += 1) {
        held[i].resolve(typeof value === 'function' ? value(i) : value);
        await settle();
    }
}

// Loads the node under test (n1) wired to a helper output node (out).
function load(nodeModule, node) {
    return helper.load(nodeModule, [
        { id: 'n1', ...node, wires: [['out']] },
        { id: 'out', type: 'helper' },
    ]);
}

describe('close during in-flight work', function () {
    this.timeout(10000);
    let sandbox;
    let root;
    let held;

    beforeEach(function (done) {
        sandbox = startSandbox('file-close-');
        root = sandbox.root;
        helper.startServer(done);
    });

    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
        assert.deepEqual(endSandbox(), [], 'fs calls outside the sandbox');
    });

    const readNode = (source = 'unused') => ({
        type: 'file-read',
        source,
        sourceType: 'str',
        actionRead: true,
        actionExists: true,
        actionStat: true,
        target: 'file',
        targetType: 'msg',
    });
    const writeNode = (action = 'write', target = 'unused') => ({
        type: 'file-write',
        action,
        target,
        targetType: 'str',
        data: 'hello',
        dataType: 'str',
        createDir: true,
    });
    const transferNode = (action, source = 'unused', destination = 'unused') => ({
        type: 'file-transfer',
        action,
        source,
        sourceType: 'str',
        destination,
        destinationType: 'str',
        createDir: true,
    });

    // Each node, with what its i-th held path (or data) read resolves to.
    const NODES = [
        ['file-read', () => fileReadNode, () => readNode(), () => path.join(root, 'in.txt')],
        [
            'file-write',
            () => fileWriteNode,
            () => writeNode(),
            (i) => (i < 2 ? path.join(root, `out-${i}.txt`) : 'hello'),
        ],
        [
            'file-transfer',
            () => fileTransferNode,
            () => transferNode('copy'),
            (i) => path.join(root, i < 2 ? 'in.txt' : `copy-${i}.txt`),
        ],
    ];

    for (const [type, module, config, value] of NODES) {
        describe(type, function () {
            it('a path read rejected after close completes quietly', async function () {
                await load(module(), config());
                const n1 = helper.getNode('n1');
                const reads = holdCalls(n1, 'getTypedProperty');
                n1.receive({});
                await settle();
                await n1.close();
                const seen = observe(n1);
                reads[0].reject(new Error('context store failed'));
                await settle();
                assertQuiet(seen);
            });

            it('concurrent inputs held at the reads all complete quietly after close', async function () {
                fs.writeFileSync(path.join(root, 'in.txt'), 'data');
                await load(module(), config());
                const n1 = helper.getNode('n1');
                const reads = holdCalls(n1, 'getTypedProperty');
                instrumentFs(sandbox);
                n1.receive({});
                n1.receive({});
                await settle();
                assert.equal(reads.length, 2);
                await n1.close();
                const seen = observe(n1);
                await releaseAll(reads, value);
                assert.deepEqual(callNames(sandbox), []);
                assertQuiet(seen, 2);
            });
        });
    }

    // Write, append, copy, a same-device move and delete; the cross-device move follows below.
    for (const [action, module, config] of [
        ['write', () => fileWriteNode, () => writeNode('write', path.join(root, 'out.txt'))],
        ['append', () => fileWriteNode, () => writeNode('append', path.join(root, 'out.txt'))],
        ...['copy', 'move', 'delete'].map((name) => [
            name,
            () => fileTransferNode,
            () => transferNode(name, path.join(root, 'in.txt'), path.join(root, 'out.txt')),
        ]),
    ]) {
        for (const outcome of ['succeeds', 'fails']) {
            it(`${action} whose callback ${outcome} after close reports nothing`, async function () {
                fs.writeFileSync(path.join(root, 'in.txt'), 'data');
                await load(module(), config());
                const n1 = helper.getNode('n1');
                held = instrumentFs(sandbox, { hold: true });
                n1.receive({});
                await settle();
                assert.equal(held.length, 1);
                await n1.close();
                const seen = observe(n1);
                held[0].resolve(outcome === 'fails' ? new Error('disk failed') : undefined);
                await settle();
                assertQuiet(seen);
            });
        }
    }

    describe('file-read', function () {
        it('closing while the source is read starts no read, exists or stat and completes quietly', async function () {
            const file = path.join(root, 'in.txt');
            fs.writeFileSync(file, 'data');
            await load(fileReadNode, readNode());
            const n1 = helper.getNode('n1');
            const reads = holdCalls(n1, 'getTypedProperty');
            instrumentFs(sandbox);
            n1.receive({});
            await settle();
            await n1.close();
            const seen = observe(n1);
            reads[0].resolve(file);
            await settle();
            assert.deepEqual(callNames(sandbox), []);
            assertQuiet(seen);
        });

        it('closing while the target is read starts no target write and completes quietly', async function () {
            const file = path.join(root, 'in.txt');
            fs.writeFileSync(file, 'data');
            await load(fileReadNode, readNode());
            const n1 = helper.getNode('n1');
            const reads = holdCalls(n1, 'getTypedProperty');
            const writes = holdCalls(n1, 'setTypedProperty');
            n1.receive({});
            await settle();
            reads[0].resolve(file);
            await settle();
            assert.equal(reads.length, 2);
            await n1.close();
            const seen = observe(n1);
            reads[1].resolve({});
            await settle();
            assert.equal(writes.length, 0);
            assertQuiet(seen);
        });

        for (const outcome of ['resolves', 'rejects']) {
            it(`a target write that ${outcome} after close reports nothing`, async function () {
                const file = path.join(root, 'in.txt');
                fs.writeFileSync(file, 'data');
                await load(fileReadNode, readNode(file));
                const n1 = helper.getNode('n1');
                const writes = holdCalls(n1, 'setTypedProperty');
                n1.receive({});
                await settle();
                assert.equal(writes.length, 1);
                await n1.close();
                const seen = observe(n1);
                if (outcome === 'resolves') writes[0].resolve();
                else writes[0].reject(new Error('context store failed'));
                await settle();
                assertQuiet(seen);
            });
        }
    });

    describe('file-write', function () {
        it('closing while the target and data are read starts no write and completes quietly', async function () {
            await load(fileWriteNode, writeNode());
            const n1 = helper.getNode('n1');
            const reads = holdCalls(n1, 'getTypedProperty');
            instrumentFs(sandbox);
            n1.receive({});
            await settle();
            reads[0].resolve(path.join(root, 'out', 'new.txt'));
            await settle();
            assert.equal(reads.length, 2);
            await n1.close();
            const seen = observe(n1);
            reads[1].resolve('hello');
            await settle();
            assert.deepEqual(callNames(sandbox), []);
            assert.equal(fs.existsSync(path.join(root, 'out')), false);
            assertQuiet(seen);
        });
    });

    describe('file-transfer', function () {
        it('closing while the paths are read starts no copy and completes quietly', async function () {
            const source = path.join(root, 'in.txt');
            fs.writeFileSync(source, 'data');
            await load(fileTransferNode, transferNode('copy'));
            const n1 = helper.getNode('n1');
            const reads = holdCalls(n1, 'getTypedProperty');
            instrumentFs(sandbox);
            n1.receive({});
            await settle();
            reads[0].resolve(source);
            await settle();
            assert.equal(reads.length, 2);
            await n1.close();
            const seen = observe(n1);
            reads[1].resolve(path.join(root, 'out', 'copy.txt'));
            await settle();
            assert.deepEqual(callNames(sandbox), []);
            assert.equal(fs.existsSync(path.join(root, 'out')), false);
            assertQuiet(seen);
        });

        // Cross-device move (EXDEV): rename fails, so the node copies and then removes the source.
        // After close it starts no next step and completes with an error, without status.
        async function startMove(destinationContent) {
            const source = path.join(root, 'in.txt');
            const destination = path.join(root, 'out.txt');
            fs.writeFileSync(source, 'data');
            if (destinationContent !== undefined) fs.writeFileSync(destination, destinationContent);
            await load(fileTransferNode, transferNode('move', source, destination));
            held = instrumentFs(sandbox, { hold: true, exdev: true });
            helper.getNode('n1').receive({});
            await settle();
            assert.deepEqual(callNames(sandbox).slice(-1), ['rename']);
            return { n1: helper.getNode('n1'), source, destination };
        }

        // One error completion, no output and no status.
        function assertStoppedWithError(seen, check) {
            assert.equal(seen.completions.length, 1);
            check(seen.completions[0]);
            assert.equal(seen.sends, 0);
            assert.deepEqual(seen.statuses, []);
        }
        const nodeClosing = (err) => assert.equal(err && err.code, 'NODE_CLOSING');

        it('a cross-device move closed before its copy copies nothing, keeps the source and fails with NODE_CLOSING', async function () {
            const { n1, source, destination } = await startMove();
            await n1.close();
            const seen = observe(n1);
            held[0].resolve();
            await settle();
            assert.equal(callNames(sandbox).includes('copyFile'), false);
            assert.equal(fs.existsSync(source), true);
            assert.equal(fs.readFileSync(source, 'utf8'), 'data');
            assert.equal(fs.existsSync(destination), false);
            assertStoppedWithError(seen, nodeClosing);
        });

        it('a cross-device move closed after its copy removes nothing, keeps the copy and fails with NODE_CLOSING', async function () {
            const { n1, source, destination } = await startMove();
            held[0].resolve();
            await settle();
            assert.equal(held.length, 2);
            await n1.close();
            const seen = observe(n1);
            held[1].resolve();
            await settle();
            assert.equal(callNames(sandbox).includes('unlink'), false);
            assert.equal(fs.existsSync(source), true);
            assert.equal(fs.readFileSync(source, 'utf8'), 'data');
            assert.equal(fs.readFileSync(destination, 'utf8'), 'data');
            assertStoppedWithError(seen, nodeClosing);
        });

        it('a cross-device move closed after its copy has replaced an existing destination and fails with NODE_CLOSING', async function () {
            const { n1, source, destination } = await startMove('old');
            held[0].resolve();
            await settle();
            await n1.close();
            const seen = observe(n1);
            held[1].resolve();
            await settle();
            assert.equal(fs.existsSync(source), true);
            assert.equal(fs.readFileSync(source, 'utf8'), 'data');
            assert.equal(fs.readFileSync(destination, 'utf8'), 'data');
            assertStoppedWithError(seen, nodeClosing);
        });

        it('a cross-device copy that fails after close removes nothing and fails with the copy error', async function () {
            const { n1, source } = await startMove();
            held[0].resolve();
            await settle();
            await n1.close();
            const seen = observe(n1);
            const copyError = new Error('disk failed');
            held[1].resolve(copyError);
            await settle();
            assert.equal(callNames(sandbox).includes('unlink'), false);
            assert.equal(fs.existsSync(source), true);
            assert.equal(fs.readFileSync(source, 'utf8'), 'data');
            assertStoppedWithError(seen, (err) => assert.equal(err, copyError));
        });

        // Control: passes before and after the change.
        it('a cross-device move with no close copies, removes the source and reports once', async function () {
            const source = path.join(root, 'in.txt');
            const destination = path.join(root, 'out.txt');
            fs.writeFileSync(source, 'data');
            await load(fileTransferNode, transferNode('move', source, destination));
            const n1 = helper.getNode('n1');
            const seen = observe(n1);
            instrumentFs(sandbox, { exdev: true });
            n1.receive({});
            await settle();
            // existsSync and statSync are read-only checks (createDir, SEC-FILE-04).
            assert.deepEqual(
                callNames(sandbox).filter((name) => name !== 'existsSync' && name !== 'statSync'),
                ['rename', 'copyFile', 'unlink'],
            );
            assert.equal(fs.existsSync(source), false);
            assert.equal(fs.readFileSync(destination, 'utf8'), 'data');
            assert.equal(seen.sends, 1);
            assert.deepEqual(seen.completions, [undefined]);
        });
    });
});
