'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const fileWriteNode = require('../src/file-write.js');
const { trigger, lastStatusText } = require('./helpers/harness');

helper.init(require.resolve('node-red'));

describe('file-write node', function () {
    let workDir;
    const work = (...segments) => path.join(workDir, ...segments);

    // Loads file-write (n1) wired to a helper output node (out).
    function load(config) {
        return helper.load(fileWriteNode, [
            { id: 'n1', type: 'file-write', output: 'file', wires: [['out']], ...config },
            { id: 'out', type: 'helper' },
        ]);
    }

    beforeEach(function (done) {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-write-'));
        helper.startServer(done);
    });

    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    it('writes msg.payload to a file and merges its metadata into msg.file', async function () {
        const target = work('write.txt');
        await load({
            action: 'write',
            target,
            targetType: 'str',
            data: 'payload',
            dataType: 'msg',
        });

        const result = await trigger(helper, 'n1', 'out', { payload: 'hello\n' });

        assert.equal(fs.readFileSync(target, 'utf8'), 'hello\n');
        assert.deepEqual(result.msg.file, {
            filetype: 'file',
            action: 'write',
            success: true,
            path: target,
            dir: workDir,
            name: 'write',
            base: 'write.txt',
            ext: '.txt',
        });
        assert.equal(lastStatusText(result), 'Wrote write.txt');
    });

    it('appends msg.payload to an existing file', async function () {
        const target = work('append.txt');
        fs.writeFileSync(target, 'first\n');
        await load({ action: 'append', target, data: 'payload', dataType: 'msg' });

        const result = await trigger(helper, 'n1', 'out', { payload: 'second\n' });

        assert.equal(fs.readFileSync(target, 'utf8'), 'first\nsecond\n');
        assert.equal(lastStatusText(result), 'Appended append.txt');
    });

    it('stringifies objects that are not Buffers before writing', async function () {
        await load({ action: 'write', target: work('o.json'), data: 'payload', dataType: 'msg' });

        await trigger(helper, 'n1', 'out', { payload: { ok: true } });

        assert.equal(fs.readFileSync(work('o.json'), 'utf8'), '{"ok":true}');
    });

    // A flow saved without target and data types writes msg.file.data to a string path.
    it('merges metadata into msg.file and leaves msg.payload untouched', async function () {
        await load({ action: 'write', target: work('out.txt') });

        const result = await trigger(helper, 'n1', 'out', {
            payload: 'untouched',
            file: { data: 'hello', custom: 1 },
        });

        assert.equal(fs.readFileSync(work('out.txt'), 'utf8'), 'hello');
        assert.equal(result.msg.payload, 'untouched');
        assert.equal(result.msg.file.custom, 1);
        assert.equal(result.msg.file.base, 'out.txt');
        assert.equal(lastStatusText(result), 'Wrote out.txt');
    });

    it('writes from msg.file, creating the parent directory, and keeps its other fields', async function () {
        const target = work('dynamic', 'write.txt');
        await load({ dynamic: true });

        const result = await trigger(helper, 'n1', 'out', {
            file: {
                action: 'write',
                path: target,
                createDir: true,
                data: 'dynamic\n',
                extra: 'preserved',
            },
        });

        assert.equal(fs.readFileSync(target, 'utf8'), 'dynamic\n');
        assert.equal(result.msg.file.path, target);
        assert.equal(result.msg.file.extra, 'preserved');
    });

    it('legacy: static data with msg.file but no data writes an empty file', async function () {
        await load({ action: 'write', target: work('empty.txt') });

        const result = await trigger(helper, 'n1', 'out', { file: {} });

        assert.ok(result.msg);
        assert.equal(fs.readFileSync(work('empty.txt'), 'utf8'), '');
    });

    it('static data without msg.file fails as DATA_MISSING, keeping the TypeError', async function () {
        await load({ action: 'write', target: work('none.txt') });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.ok(result.err instanceof TypeError);
        assert.equal(result.err.code, 'DATA_MISSING');
        assert.equal(lastStatusText(result), 'Configuration error');
        assert.equal(fs.existsSync(work('none.txt')), false);
    });

    it('keeps unrelated TypeErrors from msg data getters uncoded', async function () {
        await load({ action: 'write', target: work('getter.txt') });
        const own = {};
        Object.defineProperty(own, 'file', {
            enumerable: true,
            get() {
                throw new TypeError('own getter failed');
            },
        });
        const inherited = Object.create({
            get file() {
                throw new TypeError('inherited getter failed');
            },
        });

        for (const [input, message] of [
            [own, 'own getter failed'],
            [inherited, 'inherited getter failed'],
        ]) {
            const result = await trigger(helper, 'n1', 'out', input);
            assert.ok(result.err instanceof TypeError);
            assert.equal(result.err.message, message);
            assert.equal(result.err.code, undefined);
        }
        assert.equal(fs.existsSync(work('getter.txt')), false);
    });

    it('legacy: dynamic null writes "null"; dynamic numbers are rejected by fs', async function () {
        await load({ dynamic: true });

        await trigger(helper, 'n1', 'out', {
            file: { action: 'write', path: work('null.txt'), data: null },
        });
        assert.equal(fs.readFileSync(work('null.txt'), 'utf8'), 'null');

        const number = await trigger(helper, 'n1', 'out', {
            file: { action: 'write', path: work('num.txt'), data: 42 },
        });
        assert.equal(number.err.code, 'ERR_INVALID_ARG_TYPE');
        assert.equal(lastStatusText(number), 'Configuration error');
    });

    it('validation errors carry codes and still show "Configuration error"', async function () {
        await load({ dynamic: true });

        for (const [file, message, code] of [
            [{ action: 'write', data: 'x' }, 'Target path is missing', 'TARGET_PATH_MISSING'],
            [{ path: work('x.txt'), data: 'x' }, 'Action is missing', 'ACTION_MISSING'],
            [
                { action: 'write', path: work('x.txt') },
                'Data to write is undefined',
                'DATA_MISSING',
            ],
            [
                { action: 'remove', path: work('x.txt'), data: 'x' },
                'Unknown action type: remove',
                'INVALID_ACTION',
            ],
        ]) {
            const result = await trigger(helper, 'n1', 'out', { file });
            assert.equal(result.err.message, message);
            assert.equal(result.err.code, code);
            assert.equal(lastStatusText(result), 'Configuration error');
        }
        assert.equal(fs.existsSync(work('x.txt')), false);
    });

    it('fails with ENOENT for a missing parent unless createDir is set', async function () {
        await load({ dynamic: true });

        const missing = await trigger(helper, 'n1', 'out', {
            file: { action: 'write', path: work('d', 'x.txt'), data: 'x' },
        });
        assert.equal(missing.err.code, 'ENOENT');
        assert.equal(lastStatusText(missing), 'ENOENT');

        const created = await trigger(helper, 'n1', 'out', {
            file: { action: 'write', path: work('d', 'x.txt'), data: 'x', createDir: true },
        });
        assert.ok(created.msg);
        assert.equal(fs.readFileSync(work('d', 'x.txt'), 'utf8'), 'x');
    });

    it('legacy: keeps significant whitespace in file names', async function () {
        await load({ dynamic: true });

        await trigger(helper, 'n1', 'out', {
            file: { action: 'write', path: work(' spaced.txt '), data: 's' },
        });

        assert.equal(fs.readFileSync(work(' spaced.txt '), 'utf8'), 's');
    });

    it('rejects an unknown action before creating parent directories', async function () {
        await load({ dynamic: true });

        const result = await trigger(
            helper,
            'n1',
            'out',
            {
                file: {
                    action: 'remove',
                    path: work('newdir', 'x.txt'),
                    data: 'x',
                    createDir: true,
                },
            },
            { settleMs: 50 },
        );

        assert.equal(result.err.code, 'INVALID_ACTION');
        assert.equal(fs.existsSync(work('newdir')), false);
        assert.deepEqual(result.extra, { outputs: 0, errors: 0 });
    });
});
