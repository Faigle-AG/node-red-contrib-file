'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const { trigger, deferred, settle } = require('./helpers/harness');
const { loadConfined, startSandbox, endSandbox } = require('./helpers/sandbox');

helper.init(require.resolve('node-red'));

const cases = [
    {
        type: 'file-read',
        target: 'target',
        config: (root) => ({
            source: path.join(root, 'source.txt'),
            actionRead: true,
            actionExists: true,
            actionStat: true,
        }),
    },
    {
        type: 'file-write',
        target: 'output',
        config: (root) => ({
            action: 'write',
            target: path.join(root, 'written.txt'),
            data: 'new content',
            dataType: 'str',
        }),
    },
    {
        type: 'file-transfer',
        target: 'target',
        config: (root) => ({ action: 'delete', source: path.join(root, 'source.txt') }),
    },
];

describe('findings: optional file result targets', function () {
    this.timeout(10000);
    let root;
    beforeEach(function (done) {
        root = startSandbox('file-output-targets-').root;
        fs.writeFileSync(path.join(root, 'source.txt'), 'source content');
        helper.startServer(done);
    });
    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
        assert.deepEqual(endSandbox(), [], 'filesystem stays within the fixture');
    });

    async function load(testCase, outputConfig) {
        await helper.load(loadConfined(`${testCase.type}.js`), [
            { id: 'flow', type: 'tab' },
            {
                id: 'worker',
                z: 'flow',
                type: testCase.type,
                ...testCase.config(root),
                ...outputConfig,
                wires: [['out']],
            },
            { id: 'out', z: 'flow', type: 'helper' },
        ]);
        return helper.getNode('worker');
    }
    for (const testCase of cases) {
        for (const value of [undefined, '', '   ']) {
            it(`${testCase.type}: ${String(value)} target leaves incoming data unchanged`, async function () {
                await load(testCase, value === undefined ? {} : { [testCase.target]: value });
                const input = { payload: 'keep payload', file: { keep: 'input configuration' } };
                const result = await trigger(helper, 'worker', 'out', input);
                assert.ifError(result.err);
                assert.equal(result.msg.payload, 'keep payload');
                assert.deepEqual(result.msg.file, { keep: 'input configuration' });
                if (testCase.type === 'file-write')
                    assert.equal(
                        fs.readFileSync(path.join(root, 'written.txt'), 'utf8'),
                        'new content',
                    );
                if (testCase.type === 'file-transfer')
                    assert.equal(fs.existsSync(path.join(root, 'source.txt')), false);
            });
        }
        for (const scope of ['msg', 'flow', 'global']) {
            it(`${testCase.type}: writes its whole result only to a nested ${scope} target`, async function () {
                const node = await load(testCase, {
                    [testCase.target]: 'results.file',
                    [`${testCase.target}Type`]: scope,
                });
                const result = await trigger(helper, 'worker', 'out', {
                    payload: 'unchanged',
                    file: { untouched: true },
                });
                assert.ifError(result.err);
                assert.equal(result.msg.payload, 'unchanged');
                assert.deepEqual(result.msg.file, { untouched: true });
                const output =
                    scope === 'msg'
                        ? result.msg.results.file
                        : node.context()[scope].get('results.file');
                assert.equal(output.filetype, 'file');
                assert.ok(output.path);
                if (testCase.type === 'file-read') {
                    assert.equal(output.data.toString(), 'source content');
                    assert.equal(output.exists, true);
                    assert.ok(output.stats.isFile());
                } else assert.equal(output.success, true);
                if (scope !== 'msg') assert.equal(result.msg.results, undefined);
            });
        }
        for (const outcome of ['resolve', 'reject']) {
            it(`${testCase.type}: close during a result lookup (${outcome}) writes and emits nothing`, async function () {
                const node = await load(testCase, {
                    [testCase.target]: 'results.metadata',
                    [`${testCase.target}Type`]: 'flow',
                });
                const entered = deferred();
                const pending = deferred();
                const read = node.getTypedProperty.bind(node);
                node.getTypedProperty = (property, ...args) => {
                    if (property !== 'results.metadata') return read(property, ...args);
                    entered.resolve();
                    return pending.promise;
                };
                const writes = [];
                const statuses = [];
                const sends = [];
                const completions = [];
                node.setTypedProperty = async (...args) => {
                    writes.push(args);
                };
                const complete = node._complete;
                node._complete = function (msg, err) {
                    completions.push(err);
                    return complete.call(this, msg, err);
                };
                node.on('call:status', (call) => statuses.push(call.args[0]));
                helper.getNode('out').on('input', (msg) => sends.push(msg));
                node.receive({});
                await entered.promise;
                await node.close();
                statuses.length = 0;
                if (outcome === 'resolve') pending.resolve({ keep: true });
                else pending.reject(new Error('lookup rejected after close'));
                await settle();
                assert.deepEqual(writes, []);
                assert.deepEqual(sends, []);
                assert.deepEqual(statuses, []);
                assert.deepEqual(completions, [undefined]);
            });
        }
        it(`${testCase.type}: rejects an active invalid target before filesystem effects`, async function () {
            await load(testCase, {
                [testCase.target]: 'result',
                [`${testCase.target}Type`]: 'str',
            });
            const result = await trigger(helper, 'worker', 'out', {});
            assert.equal(result.err?.code, 'INVALID_CONFIGURATION');
            assert.equal(fs.readFileSync(path.join(root, 'source.txt'), 'utf8'), 'source content');
            assert.equal(fs.existsSync(path.join(root, 'written.txt')), false);
        });
    }
});
