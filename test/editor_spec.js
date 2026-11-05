'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Topic colours from the shared palette: File Storage (Soft Tan).
const EDITORS = [
    { file: 'file-read.html', type: 'file-read', color: '#DEB887' },
    { file: 'file-write.html', type: 'file-write', color: '#DEB887' },
    { file: 'file-transfer.html', type: 'file-transfer', color: '#DEB887' },
];

// Evaluates the editor's registration scripts against a minimal RED stub and returns
// the registered definitions by type.
function loadDefinitions(html) {
    const registered = new Map();
    const anything = () =>
        new Proxy(function () {}, { get: () => anything(), apply: () => anything() });
    const RED = {
        nodes: { registerType: (type, definition) => registered.set(type, definition) },
        validators: anything(),
        _: (key) => key,
    };
    const scripts = [...html.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)];
    for (const [, source] of scripts) vm.runInNewContext(source, { RED, $: anything() });
    return registered;
}

// Editor-only safety options added by the security fixes, with their saved defaults. The runtime
// applies the same defaults to flows saved without them.
const SAFETY_OPTIONS = {
    'file-read': {
        defaults: { baseDir: '', allowUnc: false, maxFileSize: 100 },
        help: [/Base directory/, /Max file size/, /Allow Windows network paths/, /not sandboxed/],
    },
    'file-write': {
        defaults: { baseDir: '', allowUnc: false },
        help: [/Base directory/, /O_NOFOLLOW/, /Allow Windows network paths/, /not sandboxed/],
    },
    'file-transfer': {
        defaults: { baseDir: '', allowUnc: false },
        help: [/Base directory/, /PROTECTED_PATH/, /Allow Windows network paths/, /not sandboxed/],
    },
};

describe('file editors', function () {
    for (const editor of EDITORS) {
        describe(editor.file, function () {
            const html = fs.readFileSync(path.join(__dirname, '../src', editor.file), 'utf8');

            it(`registers ${editor.type} with the File Storage colour`, function () {
                const definition = loadDefinitions(html).get(editor.type);
                assert.ok(definition, `${editor.type} is registered`);
                assert.equal(definition.color, editor.color);
                assert.equal(definition.category, 'storage');
            });

            it('uses the shared editor.css and .faigle-node-editor wrapper', function () {
                assert.match(
                    html,
                    /href="resources\/@faigle\/node-red-runtime-utils\/editor\.css"/,
                );
                assert.match(html, /class="faigle-node-editor"/);
            });

            it('offers the safety options with their saved defaults, inputs and help', function () {
                const { defaults, help } = SAFETY_OPTIONS[editor.type];
                const definition = loadDefinitions(html).get(editor.type);
                for (const [field, value] of Object.entries(defaults)) {
                    assert.equal(definition.defaults[field].value, value, field);
                    assert.match(html, new RegExp(`id="node-input-${field}"`), field);
                }
                const markdown = html.slice(html.indexOf('<script type="text/markdown"'));
                for (const pattern of help) assert.match(markdown, pattern);
            });
        });
    }
});

describe('file-read Max file size', function () {
    const html = fs.readFileSync(path.join(__dirname, '../src/file-read.html'), 'utf8');

    it('accepts only non-negative numbers of MiB', function () {
        const validate = loadDefinitions(html).get('file-read').defaults.maxFileSize.validate;
        for (const value of ['0', '0.5', '100', 2048]) {
            assert.equal(validate.call({}, value), true, String(value));
        }
        for (const value of ['', '-1', 'abc']) {
            assert.equal(validate.call({}, value), false, String(value));
        }
    });

    it('has the same runtime default as the editor', function () {
        assert.equal(require('../src/file-read.js').DEFAULT_MAX_FILE_SIZE_MIB, 100);
    });
});
