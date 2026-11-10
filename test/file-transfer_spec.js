'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const fileTransferNode = require('../src/file-transfer.js');
const { trigger, lastStatusText } = require('./helpers/harness');

helper.init(require.resolve('node-red'));

describe('file-transfer node', function () {
    let workDir;
    const work = (...segments) => path.join(workDir, ...segments);

    // Loads file-transfer (n1) wired to a helper output node (out).
    function load(config) {
        return helper.load(fileTransferNode, [
            { id: 'n1', type: 'file-transfer', target: 'file', wires: [['out']], ...config },
            { id: 'out', type: 'helper' },
        ]);
    }

    beforeEach(function (done) {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-transfer-'));
        fs.writeFileSync(work('a.txt'), 'alpha');
        helper.startServer(done);
    });

    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    // A flow saved without source and destination types uses string paths.
    it('copies a file, creating the parent directory, and merges the destination metadata', async function () {
        const destination = work('nested', 'copy.txt');
        await load({ action: 'copy', source: work('a.txt'), destination, createDir: true });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.equal(fs.readFileSync(destination, 'utf8'), 'alpha');
        assert.ok(fs.existsSync(work('a.txt')));
        assert.deepEqual(result.msg.file, {
            filetype: 'file',
            action: 'copy',
            success: true,
            source: work('a.txt'),
            destination,
            path: destination,
            dir: work('nested'),
            name: 'copy',
            base: 'copy.txt',
            ext: '.txt',
        });
        assert.equal(lastStatusText(result), 'Copied copy.txt');
    });

    it('moves a file', async function () {
        await load({
            action: 'move',
            source: work('a.txt'),
            sourceType: 'str',
            destination: work('moved.txt'),
            destinationType: 'str',
        });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.equal(fs.existsSync(work('a.txt')), false);
        assert.equal(fs.readFileSync(work('moved.txt'), 'utf8'), 'alpha');
        assert.equal(result.msg.file.action, 'move');
        assert.equal(result.msg.file.path, work('moved.txt'));
        assert.equal(lastStatusText(result), 'Moved moved.txt');
    });

    it('delete reports success inside the selected result and preserves msg.payload', async function () {
        await load({ action: 'delete', source: work('a.txt') });

        const result = await trigger(helper, 'n1', 'out', { payload: 'before' });

        assert.equal(fs.existsSync(work('a.txt')), false);
        assert.equal(result.msg.payload, 'before');
        assert.equal(result.msg.file.success, true);
        assert.equal(result.msg.file.action, 'delete');
        assert.equal(result.msg.file.source, work('a.txt'));
        assert.equal(result.msg.file.path, work('a.txt'));
        assert.equal(result.msg.file.destination, null);
        assert.equal(result.msg.file.deleted, undefined);
        assert.equal(lastStatusText(result), 'Deleted a.txt');
    });

    it('copies from msg.file and keeps its other fields', async function () {
        await load({ dynamic: true });

        const result = await trigger(helper, 'n1', 'out', {
            file: {
                action: 'copy',
                source: work('a.txt'),
                destination: work('copy.txt'),
                extra: 'preserved',
            },
        });

        assert.equal(fs.readFileSync(work('copy.txt'), 'utf8'), 'alpha');
        assert.equal(result.msg.file.action, 'copy');
        assert.equal(result.msg.file.extra, 'preserved');
    });

    it('legacy: the same source and destination forward the message without metadata', async function () {
        await load({ action: 'copy', source: work('a.txt'), destination: work('.', 'a.txt') });

        const result = await trigger(helper, 'n1', 'out', { file: { keep: 1 } });

        assert.deepEqual(result.msg.file, { keep: 1 });
        assert.equal(lastStatusText(result), 'Source and Destination are identical');
        assert.equal(fs.readFileSync(work('a.txt'), 'utf8'), 'alpha');
    });

    for (const action of ['delete', 'copy']) {
        it(`fails with ENOENT when the source of a ${action} is missing`, async function () {
            await load({ action, source: work('missing.txt'), destination: work('b.txt') });

            const result = await trigger(helper, 'n1', 'out', {});

            assert.equal(result.err.code, 'ENOENT');
            assert.equal(lastStatusText(result), 'ENOENT');
            assert.equal(fs.existsSync(work('b.txt')), false);
        });
    }

    it('falls back to copy and unlink when rename fails with EXDEV', async function () {
        const originalRename = fs.rename;
        fs.rename = (from, to, callback) => {
            const err = new Error('cross-device link not permitted');
            err.code = 'EXDEV';
            process.nextTick(callback, err);
        };
        try {
            await load({ action: 'move', source: work('a.txt'), destination: work('moved.txt') });

            const result = await trigger(helper, 'n1', 'out', {});

            assert.equal(fs.existsSync(work('a.txt')), false);
            assert.equal(fs.readFileSync(work('moved.txt'), 'utf8'), 'alpha');
            assert.equal(lastStatusText(result), 'Moved moved.txt');
        } finally {
            fs.rename = originalRename;
        }
    });

    it('rejects an unknown action before creating the destination directory', async function () {
        await load({
            action: 'rename',
            source: work('a.txt'),
            destination: work('newdir', 'b.txt'),
            createDir: true,
        });

        const result = await trigger(helper, 'n1', 'out', {}, { settleMs: 50 });

        assert.equal(result.err.message, 'Unknown action type: rename');
        assert.equal(result.err.code, 'INVALID_ACTION');
        assert.equal(lastStatusText(result), 'Configuration error');
        assert.equal(fs.existsSync(work('newdir')), false);
        assert.deepEqual(result.extra, { outputs: 0, errors: 0 });
    });

    it('copy/move without a destination fails with DESTINATION_PATH_MISSING', async function () {
        await load({ dynamic: true });

        const result = await trigger(helper, 'n1', 'out', {
            file: { action: 'copy', source: work('a.txt') },
        });

        assert.equal(result.err.message, 'Destination path is missing');
        assert.equal(result.err.code, 'DESTINATION_PATH_MISSING');
    });
});
