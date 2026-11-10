'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const { loadEditor } = require('./helpers/editor');
const { loadConfined, startSandbox, endSandbox } = require('./helpers/sandbox');

helper.init(require.resolve('node-red'));

// The typed fields of the file nodes. T1 pins what each editor offers, T2 checks that each runtime
// allows exactly those types, T3 evaluates every offered type, T4 rejects any other type before the
// filesystem is touched, and T6 pins what the file-write data types write. The defaults of flows
// saved without the fields (T5) are pinned by the node specs, whose flows omit the types.

const VALUE = ['msg', 'flow', 'global', 'str', 'jsonata', 'env'];
const TARGET = ['msg', 'flow', 'global'];
const DATA = ['msg', 'flow', 'global', 'str', 'json', 'bin', 'jsonata', 'env'];

// What each editor offers: the types in order, the selected default type, and the saved defaults
// of the value and of its type field.
const EDITORS = {
    'file-read': {
        source: { types: VALUE, default: 'str', value: '', type: 'str' },
        target: { types: TARGET, default: 'msg', value: 'file', type: 'msg' },
    },
    'file-write': {
        target: { types: VALUE, default: 'str', value: '', type: 'str' },
        data: { types: DATA, default: 'msg', value: 'file.data', type: 'msg' },
        output: { types: TARGET, default: 'msg', value: 'file', type: 'msg' },
    },
    'file-transfer': {
        source: { types: VALUE, default: 'str', value: '', type: 'str' },
        destination: { types: VALUE, default: 'str', value: '', type: 'str' },
        target: { types: TARGET, default: 'msg', value: 'file', type: 'msg' },
    },
};

const fileReadNode = loadConfined('file-read.js');
const fileWriteNode = loadConfined('file-write.js');
const fileTransferNode = loadConfined('file-transfer.js');

const RUNTIME = {
    'file-read': fileReadNode.TYPES,
    'file-write': fileWriteNode.TYPES,
    'file-transfer': fileTransferNode.TYPES,
};

// Sends one message and resolves with the output message or the error it completes with.
function run(node, msg) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ timeout: true }), 1500);
        helper.getNode('out').once('input', (out) => {
            clearTimeout(timer);
            resolve({ msg: out });
        });
        node.once('call:error', (call) => {
            clearTimeout(timer);
            resolve({ err: call.args[0] });
        });
        node.receive(msg);
    });
}

describe('typed inputs', function () {
    this.timeout(10000);

    describe('T1 editor pins and T2 runtime parity', function () {
        for (const [nodeType, fields] of Object.entries(EDITORS)) {
            describe(nodeType, function () {
                const { html, definitions, prepare } = loadEditor(`${nodeType}.html`);
                const definition = definitions.get(nodeType);
                const { inputs } = prepare(nodeType);

                it('creates exactly the expected typed inputs', function () {
                    assert.deepEqual(Object.keys(inputs).sort(), Object.keys(fields).sort());
                });

                for (const [field, expected] of Object.entries(fields)) {
                    it(`${field}: offered types, default type, type field and saved defaults`, function () {
                        assert.deepEqual(inputs[field].types, expected.types);
                        assert.equal(inputs[field].default, expected.default);
                        assert.equal(inputs[field].typeField, `${field}Type`);
                        assert.match(html, new RegExp(`id="node-input-${field}Type"`));
                        assert.equal(definition.defaults[field].value, expected.value);
                        assert.equal(definition.defaults[`${field}Type`].value, expected.type);
                        assert.ok(expected.types.includes(expected.type));
                    });

                    it(`${field}: the runtime allows exactly the offered types`, function () {
                        assert.deepEqual(
                            [...RUNTIME[nodeType][field]].sort(),
                            [...expected.types].sort(),
                        );
                    });
                }
            });
        }
    });

    describe('runtime', function () {
        let sandbox;
        let root;

        beforeEach(function (done) {
            sandbox = startSandbox('file-typed-');
            root = sandbox.root;
            fs.writeFileSync(path.join(root, 'a.txt'), 'a');
            helper.startServer(done);
        });

        afterEach(async function () {
            delete process.env.TYPED_29_VALUE;
            await helper.unload();
            await new Promise((resolve) => helper.stopServer(resolve));
            // Only now, after unload: any later filesystem call of these nodes is refused.
            assert.deepEqual(endSandbox(), [], 'fs calls outside the sandbox');
        });

        const wired = (node) => [
            { id: 'f1', type: 'tab' },
            {
                ...(node.type === 'file-read' ? { target: 'file' } : {}),
                ...node,
                id: 'n1',
                z: 'f1',
                wires: [['out']],
            },
            { id: 'out', type: 'helper', z: 'f1' },
        ];

        // A configured value of each offered type that resolves to `value`, given msg.p, flow and
        // global p, and the environment variable.
        function representative(type, value) {
            process.env.TYPED_29_VALUE = value;
            return {
                msg: ['p', { p: value }],
                flow: ['p', {}],
                global: ['p', {}],
                str: [value, {}],
                jsonata: ['p', { p: value }],
                env: ['TYPED_29_VALUE', {}],
            }[type];
        }

        async function load(module, node, value) {
            await helper.load(module, wired(node));
            const n1 = helper.getNode('n1');
            n1.context().flow.set('p', value);
            n1.context().global.set('p', value);
            return n1;
        }

        describe('T3 every offered type works', function () {
            for (const type of VALUE) {
                it(`file-read source of type ${type} reads the file`, async function () {
                    const file = path.join(root, 'a.txt');
                    const [source, msg] = representative(type, file);
                    const n1 = await load(
                        fileReadNode,
                        { type: 'file-read', source, sourceType: type, actionRead: true },
                        file,
                    );
                    const result = await run(n1, msg);
                    assert.equal(String(result.msg.file.data), 'a');
                });

                it(`file-write target of type ${type} writes the file`, async function () {
                    const file = path.join(root, 'written.txt');
                    const [target, msg] = representative(type, file);
                    const n1 = await load(
                        fileWriteNode,
                        {
                            type: 'file-write',
                            action: 'write',
                            target,
                            targetType: type,
                            data: 'text',
                            dataType: 'str',
                        },
                        file,
                    );
                    const result = await run(n1, msg);
                    assert.ok(result.msg, `written: ${result.err && result.err.message}`);
                    assert.equal(fs.readFileSync(file, 'utf8'), 'text');
                });

                for (const field of ['source', 'destination']) {
                    it(`file-transfer ${field} of type ${type} copies the file`, async function () {
                        const from = path.join(root, 'a.txt');
                        const to = path.join(root, 'copied.txt');
                        const value = field === 'source' ? from : to;
                        const [configured, msg] = representative(type, value);
                        const n1 = await load(
                            fileTransferNode,
                            {
                                type: 'file-transfer',
                                action: 'copy',
                                source: field === 'source' ? configured : from,
                                sourceType: field === 'source' ? type : 'str',
                                destination: field === 'destination' ? configured : to,
                                destinationType: field === 'destination' ? type : 'str',
                            },
                            value,
                        );
                        const result = await run(n1, msg);
                        assert.ok(result.msg, `copied: ${result.err && result.err.message}`);
                        assert.equal(fs.readFileSync(to, 'utf8'), 'a');
                    });
                }
            }

            for (const type of DATA) {
                it(`file-write data of type ${type} writes its value`, async function () {
                    const file = path.join(root, 'written.txt');
                    const values = {
                        json: ['{"k":[1,2]}', '{"k":[1,2]}'],
                        bin: ['[104,105]', 'hi'],
                    };
                    const [configured, msg] = values[type]
                        ? [values[type][0], {}]
                        : representative(type, 'text');
                    const n1 = await load(
                        fileWriteNode,
                        {
                            type: 'file-write',
                            action: 'write',
                            target: file,
                            targetType: 'str',
                            data: configured,
                            dataType: type,
                        },
                        'text',
                    );
                    const result = await run(n1, msg);
                    assert.ok(result.msg, `written: ${result.err && result.err.message}`);
                    assert.equal(
                        fs.readFileSync(file, 'utf8'),
                        values[type] ? values[type][1] : 'text',
                    );
                });
            }

            for (const type of TARGET) {
                it(`file-read target of type ${type} receives the file`, async function () {
                    const file = path.join(root, 'a.txt');
                    const n1 = await load(
                        fileReadNode,
                        {
                            type: 'file-read',
                            source: file,
                            sourceType: 'str',
                            actionRead: true,
                            target: 'out',
                            targetType: type,
                        },
                        file,
                    );
                    const result = await run(n1, {});
                    const written = type === 'msg' ? result.msg.out : n1.context()[type].get('out');
                    assert.equal(String(written.data), 'a');
                });
            }
        });

        describe('T4 any other type fails before the filesystem is touched', function () {
            const cases = [
                ['file-read', fileReadNode, 'source', { actionRead: true, target: 'file' }],
                [
                    'file-write',
                    fileWriteNode,
                    'target',
                    { action: 'write', data: 'x', dataType: 'str' },
                ],
                [
                    'file-write',
                    fileWriteNode,
                    'data',
                    { action: 'write', target: 'w.txt', targetType: 'str' },
                ],
                [
                    'file-transfer',
                    fileTransferNode,
                    'source',
                    { action: 'copy', destination: 'c.txt', destinationType: 'str' },
                ],
                [
                    'file-transfer',
                    fileTransferNode,
                    'destination',
                    { action: 'copy', source: 'a.txt', sourceType: 'str' },
                ],
            ];
            for (const [nodeType, module, field, rest] of cases) {
                for (const type of ['num', 'foo']) {
                    it(`${nodeType} ${field} of type ${type}`, async function () {
                        const node = {
                            type: nodeType,
                            ...rest,
                            [field]: 'a.txt',
                            [`${field}Type`]: type,
                        };
                        // Every path, the checked one included, is inside the case root: code
                        // without the check then fails these assertions instead of the fence.
                        for (const key of ['source', 'target', 'destination']) {
                            if (typeof node[key] === 'string')
                                node[key] = path.join(root, node[key]);
                        }
                        await helper.load(module, wired(node));
                        sandbox.calls = [];
                        const result = await run(helper.getNode('n1'), {});
                        const label = field[0].toUpperCase() + field.slice(1);
                        assert.equal(result.err.code, 'INVALID_CONFIGURATION');
                        assert.equal(
                            result.err.message,
                            `${label} type '${type}' is not supported`,
                        );
                        assert.deepEqual(sandbox.calls, []);
                    });
                }
            }

            for (const type of ['str', 'foo']) {
                it(`file-read target of type ${type} fails as invalid configuration before reading`, async function () {
                    await helper.load(
                        fileReadNode,
                        wired({
                            type: 'file-read',
                            source: path.join(root, 'a.txt'),
                            sourceType: 'str',
                            actionRead: true,
                            target: 'out',
                            targetType: type,
                        }),
                    );
                    sandbox.calls = [];
                    const result = await run(helper.getNode('n1'), {});
                    assert.equal(result.err.code, 'INVALID_CONFIGURATION');
                    assert.match(
                        result.err.message,
                        /Target must be a msg, flow or global property/,
                    );
                    assert.deepEqual(sandbox.calls, []);
                });
            }

            it('the static fields of dynamic nodes are not checked', async function () {
                await helper.load(
                    fileWriteNode,
                    wired({
                        type: 'file-write',
                        dynamic: true,
                        targetType: 'foo',
                        dataType: 'foo',
                    }),
                );
                const file = path.join(root, 'dynamic.txt');
                const result = await run(helper.getNode('n1'), {
                    file: { action: 'write', path: file, data: 'dynamic' },
                });
                assert.ok(result.msg, `written: ${result.err && result.err.message}`);
                assert.equal(fs.readFileSync(file, 'utf8'), 'dynamic');
            });

            it('the static source of a dynamic file-read is not checked', async function () {
                await helper.load(
                    fileReadNode,
                    wired({ type: 'file-read', dynamic: true, sourceType: 'foo' }),
                );
                const result = await run(helper.getNode('n1'), {
                    file: { action: 'read', path: path.join(root, 'a.txt') },
                });
                assert.equal(String(result.msg.file.data), 'a');
            });

            it('the static paths of a dynamic file-transfer are not checked', async function () {
                await helper.load(
                    fileTransferNode,
                    wired({
                        type: 'file-transfer',
                        dynamic: true,
                        sourceType: 'foo',
                        destinationType: 'foo',
                    }),
                );
                const to = path.join(root, 'copied.txt');
                const result = await run(helper.getNode('n1'), {
                    file: { action: 'copy', source: path.join(root, 'a.txt'), destination: to },
                });
                assert.ok(result.msg, `copied: ${result.err && result.err.message}`);
                assert.equal(fs.readFileSync(to, 'utf8'), 'a');
            });

            it('a delete does not check the destination it never uses', async function () {
                await helper.load(
                    fileTransferNode,
                    wired({
                        type: 'file-transfer',
                        action: 'delete',
                        source: path.join(root, 'a.txt'),
                        sourceType: 'str',
                        destinationType: 'foo',
                    }),
                );
                const result = await run(helper.getNode('n1'), {});
                assert.ok(result.msg, `deleted: ${result.err && result.err.message}`);
                assert.equal(fs.existsSync(path.join(root, 'a.txt')), false);
            });
        });

        describe('T6 what file-write writes for each kind of data', function () {
            async function write(dataType, data, msg = {}) {
                const file = path.join(root, `t6-${Math.random().toString(36).slice(2)}.txt`);
                await helper.load(
                    fileWriteNode,
                    wired({
                        type: 'file-write',
                        action: 'write',
                        target: file,
                        targetType: 'str',
                        data,
                        dataType,
                    }),
                );
                const result = await run(helper.getNode('n1'), msg);
                return { result, bytes: fs.existsSync(file) ? fs.readFileSync(file) : null };
            }

            // A string is written as it is and a Buffer unchanged. A number or boolean is not
            // converted to text: fs rejects it at the write, whichever type supplies it. The
            // property helper turns a null result into '', so an empty file is written, not "null".
            for (const [label, dataType, data, msg, expected] of [
                ['a JSON object literal', 'json', '{"a":1,"b":"two"}', {}, '{"a":1,"b":"two"}'],
                ['a JSON array literal', 'json', '[1, "x"]', {}, '[1,"x"]'],
                ['a JSON string literal', 'json', '"plain"', {}, 'plain'],
                ['a bin literal', 'bin', '[0,255,104]', {}, [0, 255, 104]],
                ['a Buffer from msg', 'msg', 'p', { p: Buffer.from([1, 2, 3]) }, [1, 2, 3]],
                ['a JSON null literal', 'json', 'null', {}, ''],
                ['a JSON number literal', 'json', '5', {}, null],
                ['a number from msg', 'msg', 'p', { p: 5 }, null],
                ['a JSON boolean literal', 'json', 'true', {}, null],
            ]) {
                const outcome =
                    expected === null ? 'fails at the write' : `writes ${JSON.stringify(expected)}`;
                it(`${label} ${outcome}`, async function () {
                    const { result, bytes } = await write(dataType, data, msg);
                    if (expected === null) {
                        assert.equal(result.err.code, 'ERR_INVALID_ARG_TYPE');
                        assert.equal(bytes, null);
                    } else {
                        assert.equal(result.err, undefined);
                        if (Array.isArray(expected)) assert.deepEqual([...bytes], expected);
                        else assert.equal(String(bytes), expected);
                    }
                });
            }
        });
    });
});
