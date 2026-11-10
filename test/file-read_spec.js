'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const fileReadNode = require('../src/file-read.js');
const catchNode = require('@node-red/nodes/core/common/25-catch.js');
const { trigger, lastStatusText } = require('./helpers/harness');

helper.init(require.resolve('node-red'));

describe('file-read node', function () {
    let workDir;
    const work = (...segments) => path.join(workDir, ...segments);

    // Loads file-read (n1) wired to a helper output node (out), plus `extraNodes`.
    function load(config, extraNodes = []) {
        return helper.load(
            [fileReadNode, catchNode],
            [
                { id: 'f1', type: 'tab' },
                {
                    id: 'n1',
                    z: 'f1',
                    type: 'file-read',
                    target: 'file',
                    wires: [['out']],
                    ...config,
                },
                { id: 'out', z: 'f1', type: 'helper' },
                ...extraNodes.map((node) => ({ z: 'f1', ...node })),
            ],
        );
    }

    beforeEach(function (done) {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-read-'));
        fs.writeFileSync(work('a.txt'), 'alpha');
        helper.startServer(done);
    });

    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    it('reads a file into msg.file.data as a Buffer, with its metadata', async function () {
        await load({ actionRead: true, source: work('a.txt'), sourceType: 'str' });

        const result = await trigger(helper, 'n1', 'out', { payload: true });

        assert.ok(Buffer.isBuffer(result.msg.file.data));
        assert.deepEqual(result.msg.file, {
            filetype: 'file',
            path: work('a.txt'),
            dir: workDir,
            name: 'a',
            base: 'a.txt',
            ext: '.txt',
            data: Buffer.from('alpha'),
        });
        assert.equal(lastStatusText(result), 'Read');
    });

    it('checks whether a file exists, without failing for a missing one', async function () {
        for (const [name, exists] of [
            ['a.txt', true],
            ['missing.txt', false],
        ]) {
            await load({ actionExists: true, source: work(name) });
            const result = await trigger(helper, 'n1', 'out', {});
            assert.equal(result.msg.file.exists, exists);
            assert.equal(result.msg.file.path, work(name));
            assert.equal(lastStatusText(result), exists ? 'Exists' : 'Not Found');
            await helper.unload();
        }
    });

    it('returns the fs stats of a file', async function () {
        await load({ actionStat: true, source: work('a.txt') });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.ok(result.msg.file.stats.isFile());
        assert.equal(result.msg.file.stats.size, 5);
    });

    it('reads from msg.file and keeps its other fields', async function () {
        await load({ dynamic: true });

        const result = await trigger(helper, 'n1', 'out', {
            file: { action: 'read', path: work('a.txt'), extra: 'preserved' },
        });

        assert.equal(result.msg.file.data.toString(), 'alpha');
        assert.equal(result.msg.file.extra, 'preserved');
    });

    it('legacy: string actions match by substring', async function () {
        await load({ dynamic: true });

        const bread = await trigger(helper, 'n1', 'out', {
            file: { action: 'bread', path: work('a.txt') },
        });
        assert.equal(bread.msg.file.data.toString(), 'alpha');

        const status = await trigger(helper, 'n1', 'out', {
            file: { action: 'status', path: work('a.txt') },
        });
        assert.ok(status.msg.file.stats.isFile());
    });

    it('legacy: array actions are case-sensitive; flag objects are truthy', async function () {
        await load({ dynamic: true });

        const upper = await trigger(helper, 'n1', 'out', {
            file: { action: ['READ'], path: work('a.txt') },
        });
        assert.equal(upper.msg.file.data, undefined);
        assert.equal(lastStatusText(upper), 'Did nothing to the file...');

        const truthy = await trigger(helper, 'n1', 'out', {
            file: { action: { read: 'yes' }, path: work('a.txt') },
        });
        assert.equal(truthy.msg.file.data.toString(), 'alpha');
    });

    it('legacy: read and stat of a missing file fail with native ENOENT', async function () {
        await load({ dynamic: true });

        for (const action of ['read', 'stat', ['read', 'exists']]) {
            const result = await trigger(helper, 'n1', 'out', {
                file: { action, path: work('missing.txt') },
            });
            assert.equal(result.err.code, 'ENOENT', JSON.stringify(action));
            assert.equal(lastStatusText(result), 'ENOENT');
        }
    });

    it('validation errors carry codes but keep the message as status text', async function () {
        await load({ actionRead: true, source: '' });
        const noSource = await trigger(helper, 'n1', 'out', {}, { settleMs: 50 });
        assert.equal(noSource.err.code, 'SOURCE_PATH_MISSING');
        assert.equal(noSource.err.message, 'Source path is missing');
        assert.equal(lastStatusText(noSource), 'Source path is missing');
        assert.deepEqual(noSource.extra, { outputs: 0, errors: 0 });

        await helper.unload();
        await load({ dynamic: true });
        const noAction = await trigger(helper, 'n1', 'out', { file: { path: 'x' } });
        assert.equal(noAction.err.code, 'ACTION_MISSING');
        assert.equal(
            noAction.err.message,
            'Dynamic action requested but msg.file.action is missing',
        );
    });

    // A flow saved without source and target types reads a string path into msg.file.
    it('legacy: resolves dot segments with path.normalize instead of rejecting them', async function () {
        await load({ actionRead: true, source: work('sub', '..', 'a.txt') });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.equal(result.msg.file.path, work('a.txt'));
        assert.equal(result.msg.file.data.toString(), 'alpha');
    });

    it('replaces a string target with metadata rather than spreading indexed characters', async function () {
        await load({ actionExists: true, source: work('a.txt') });

        const result = await trigger(helper, 'n1', 'out', { file: 'ab' });

        assert.equal(Object.hasOwn(result.msg.file, '0'), false);
        assert.equal(Object.hasOwn(result.msg.file, '1'), false);
        assert.equal(result.msg.file.path, work('a.txt'));
        assert.equal(result.msg.file.exists, true);
    });

    it('exposes native and validation codes to Catch nodes', async function () {
        await load({ dynamic: true }, [
            { id: 'c1', type: 'catch', scope: null, uncaught: false, wires: [['caught']] },
            { id: 'caught', type: 'helper' },
        ]);
        const caught = [];
        helper.getNode('caught').on('input', (msg) => caught.push(msg));

        helper.getNode('n1').receive({ file: { action: 'read', path: work('missing') } });
        helper.getNode('n1').receive({ file: { path: work('a.txt') } });
        await new Promise((resolve) => setTimeout(resolve, 100));

        assert.equal(caught.length, 2);
        const codes = caught.map((msg) => msg.error.code);
        assert.ok(codes.includes('ENOENT'));
        assert.ok(codes.includes('ACTION_MISSING'));
    });
});
