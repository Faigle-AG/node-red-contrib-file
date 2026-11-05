'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const { util } = require('@node-red/util');
const { exampleFiles, readExample, loadExample } = require('./helpers/examples');
const { loadEditor } = require('./helpers/editor');

helper.init(require.resolve('node-red'));

const EXAMPLES = path.join(__dirname, '../examples');

// Every editor's definition and the typed inputs its dialog creates, by node type.
const editors = new Map();
for (const file of fs
    .readdirSync(path.join(__dirname, '../src'))
    .filter((f) => f.endsWith('.html'))) {
    const { definitions, prepare } = loadEditor(file);
    for (const [type, definition] of definitions) {
        editors.set(type, { definition, inputs: prepare(type).inputs });
    }
}

const CORE = new Set([
    'inject',
    'debug',
    'comment',
    'change',
    'function',
    'switch',
    'file',
    'file in',
    'catch',
    'status',
    'delay',
    'tab',
]);

describe('example import contracts', function () {
    const examples = exampleFiles();

    it('ships examples for every worker node', function () {
        assert.ok(examples.length > 0);
        const used = new Set(
            examples.flatMap((file) => readExample(file).map((node) => node.type)),
        );
        for (const [type, { definition }] of editors) {
            if (definition.category !== 'config')
                assert.ok(used.has(type), `missing example for ${type}`);
        }
    });

    const allIds = new Set();
    for (const file of examples) {
        it(path.relative(EXAMPLES, file), function () {
            const flow = readExample(file);
            const ids = new Map(flow.map((node) => [node.id, node]));
            assert.equal(ids.size, flow.length, 'IDs are unique within a flow');
            assert.ok(
                flow.some((node) => node.type === 'comment' && node.info),
                'setup instructions are in the flow',
            );
            assert.ok(
                flow.some((node) => node.type === 'debug' && node.active),
                'visible result',
            );
            for (const node of flow) {
                assert.ok(!allIds.has(node.id), `ID collides with another example: ${node.id}`);
                allIds.add(node.id);
                assert.ok(
                    CORE.has(node.type) || editors.has(node.type),
                    `unknown node: ${node.type}`,
                );
                assert.ok(!node.disabled && !node.d, 'example is not silently disabled');
                if (node.z) assert.equal(ids.get(node.z)?.type, 'tab');
                for (const outputs of node.wires || [])
                    for (const id of outputs) {
                        assert.ok(ids.has(id), `dangling wire: ${id}`);
                    }
                if (node.type === 'inject') {
                    assert.equal(node.once, false, 'manual activation');
                    assert.ok(!node.repeat && !node.crontab, 'no automatic repetition');
                    for (const prop of node.props || []) {
                        const value = prop.v === undefined ? node[prop.p] : prop.v;
                        const type = prop.vt || node[prop.p + 'Type'];
                        if (type === 'json') assert.doesNotThrow(() => JSON.parse(value));
                        if (type === 'jsonata')
                            assert.doesNotThrow(() => util.prepareJSONataExpression(value, {}));
                    }
                }
                const record = editors.get(node.type);
                if (!record) continue;
                for (const [field, spec] of Object.entries(record.definition.defaults)) {
                    if (editors.has(spec.type)) {
                        assert.equal(
                            ids.get(node[field])?.type,
                            spec.type,
                            `${node.type}.${field} configuration reference`,
                        );
                    }
                }
                for (const [field, { types, typeField }] of Object.entries(record.inputs)) {
                    const type = node[typeField] || record.definition.defaults[typeField].value;
                    assert.ok(types.includes(type), `${node.type}.${field}: unsupported ${type}`);
                    const value = node[field];
                    if (value === '' || value === undefined) continue;
                    if (['msg', 'flow', 'global'].includes(type)) {
                        assert.ok(
                            !String(value).startsWith(type + '.'),
                            'typed property must not repeat its scope',
                        );
                    }
                    if (type === 'json') assert.doesNotThrow(() => JSON.parse(value));
                    if (type === 'jsonata')
                        assert.doesNotThrow(() => util.prepareJSONataExpression(value, {}));
                }
            }
        });
    }
});

describe('published file examples run', function () {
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
        it(path.relative(EXAMPLES, file), async function () {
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
