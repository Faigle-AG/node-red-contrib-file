'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const { exampleFiles, readExample, loadExample } = require('./helpers/examples');

helper.init(require.resolve('node-red'));

describe('published file examples', function () {
    let workDir;
    beforeEach(function (done) {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-examples-'));
        helper.startServer(done);
    });
    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    for (const file of exampleFiles()) {
        it(path.relative(path.join(__dirname, '../examples'), file), async function () {
            const flow = readExample(file, workDir);
            const { click, errors } = await loadExample(flow, [
                require('../src/file-read'),
                require('../src/file-write'),
                require('../src/file-transfer'),
            ]);
            for (const button of flow.filter((node) => node.type === 'inject')) {
                const outputs = await click(button.id);
                for (const { msg } of outputs) {
                    const result = msg.result || msg.file;
                    assert.ok(result && result.path, 'result includes path metadata');
                    if (result.action === 'delete') {
                        assert.equal(fs.existsSync(result.path), false);
                    } else if (result.exists === false) {
                        assert.equal(fs.existsSync(result.path), false);
                    } else {
                        assert.equal(fs.existsSync(result.path), true);
                        if (result.data && Buffer.isBuffer(result.data)) {
                            assert.deepEqual(result.data, fs.readFileSync(result.path));
                        }
                    }
                    if (result.action === 'move') assert.equal(fs.existsSync(result.source), false);
                    if (result.action === 'copy') assert.equal(fs.existsSync(result.source), true);
                }
            }
            assert.deepEqual(errors, []);
            if (file.includes('05 JSONata')) {
                const data = helper
                    .getNode(flow.find((n) => n.type === 'file-read').id)
                    .context()
                    .flow.get('lastFile').data;
                assert.deepEqual(JSON.parse(data.toString()), { name: 'Ada', count: 4 });
            }
            if (file.includes('file-write/03')) {
                assert.equal(
                    fs.readFileSync(path.join(workDir, 'file/write-3/sample.txt'), 'utf8'),
                    'write dynamically\nappend dynamically\n',
                );
            }
        });
    }
});
