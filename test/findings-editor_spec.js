'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Inspect the actual template nesting, not just the presence of a fieldset somewhere in the file.
function elements(markup) {
    const stack = [];
    const result = [];
    const voidTags = new Set(['input', 'br', 'hr', 'img', 'link', 'meta']);
    for (const match of markup.matchAll(/<(\/?)([a-z][\w-]*)\b([^>]*)>/gi)) {
        const [, closing, tag, attributes] = match;
        if (closing) {
            const index = stack.findLastIndex((entry) => entry.tag === tag);
            if (index !== -1) stack.splice(index);
            continue;
        }
        const attrs = Object.fromEntries(
            [...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map((attribute) => [
                attribute[1],
                attribute[2],
            ]),
        );
        const entry = { tag, attrs, parents: stack.slice() };
        result.push(entry);
        if (!voidTags.has(tag) && !attributes.trim().endsWith('/')) stack.push(entry);
    }
    assert.equal(stack.length, 0, 'template tags must be balanced');
    return result;
}

function editor(html) {
    const definitions = new Map();
    let values = new Map();
    let writes = new Map();
    function element(selector) {
        return new Proxy(
            {},
            {
                get(_target, property) {
                    if (property === 'length') return 0;
                    if (property === 'val')
                        return (...args) => {
                            if (!args.length) return values.get(selector) ?? '';
                            values.set(selector, args[0]);
                            writes.set(selector, args[0]);
                            return element(selector);
                        };
                    if (property === 'prop')
                        return (name, value) => {
                            if (value === undefined)
                                return values.get(`${selector}:${name}`) ?? false;
                            values.set(`${selector}:${name}`, value);
                            writes.set(`${selector}:${name}`, value);
                            return element(selector);
                        };
                    if (property === 'is') return () => false;
                    return () => element(selector);
                },
            },
        );
    }
    const $ = (selector) => element(String(selector));
    $.getJSON = () => element('request');
    const RED = {
        nodes: {
            registerType: (type, definition) => definitions.set(type, definition),
            node: () => undefined,
        },
        validators: new Proxy({}, { get: () => () => () => true }),
        editor: { getEditStack: () => [] },
        notify() {},
        _: (text) => text,
    };
    for (const [, script] of html.matchAll(
        /<script type="text\/javascript">([\s\S]*?)<\/script>/g,
    )) {
        vm.runInNewContext(script, { RED, $, console });
    }
    function prepare(definition, saved) {
        values = new Map();
        writes = new Map();
        const node = { ...saved, _def: definition };
        definition.oneditprepare?.call(node);
        assert.deepEqual(
            Object.keys(node).sort(),
            [...Object.keys(saved), '_def'].sort(),
            'opening or cancelling a dialog must not populate the saved node object',
        );
        return writes;
    }
    return { definitions, prepare };
}

describe('findings: editor grouping and legacy defaults', function () {
    const source = path.join(__dirname, '../src');
    for (const file of fs.readdirSync(source).filter((name) => name.endsWith('.html'))) {
        const html = fs.readFileSync(path.join(source, file), 'utf8');
        const { definitions, prepare } = editor(html);
        for (const [type, definition] of definitions) {
            const template = html.match(
                new RegExp(
                    `<script type="text/html" data-template-name="${type}">([\\s\\S]*?)</script>`,
                ),
            )[1];
            const dom = elements(template);
            const prefix =
                definition.category === 'config' ? '#node-config-input-' : '#node-input-';
            it(`${type}: Advanced and writable targets are grouped in fieldsets`, function () {
                for (const id of [
                    'node-advanced',
                    'node-advanced-toggle',
                    'node-config-advanced',
                    'node-config-advanced-toggle',
                ]) {
                    const entry = dom.find((item) => item.attrs.id === id);
                    if (entry)
                        assert.ok(
                            entry.parents.some((parent) => parent.tag === 'fieldset'),
                            id,
                        );
                }
                for (const [, id, content] of template.matchAll(
                    /<label\b[^>]*for="([^"]+)"[^>]*>([\s\S]*?)<\/label>/g,
                )) {
                    const label = content
                        .replace(/<[^>]+>/g, '')
                        .replace(/\s+/g, ' ')
                        .trim();
                    if (!/^(?:Metadata )?Target$/i.test(label)) continue;
                    const entry = dom.find((item) => item.attrs.id === id);
                    assert.ok(
                        entry?.parents.some((parent) => parent.tag === 'fieldset'),
                        `${id}: output fieldset`,
                    );
                }
            });
            const numeric = Object.entries(definition.defaults).filter(
                ([, spec]) => typeof spec.value === 'number',
            );
            if (numeric.length) {
                it(`${type}: missing imported numeric settings display their defaults without changing saved values`, function () {
                    for (const empty of [undefined, null, '']) {
                        const saved = Object.fromEntries(numeric.map(([key]) => [key, empty]));
                        const writes = prepare(definition, saved);
                        for (const [key, spec] of numeric) {
                            assert.equal(
                                writes.get(prefix + key),
                                spec.value,
                                `${key}: ${String(empty)}`,
                            );
                            assert.ok(Number.isFinite(spec.value), `${key}: finite default`);
                        }
                    }
                });
                it(`${type}: configured zero limits are not replaced with defaults`, function () {
                    const saved = Object.fromEntries(numeric.map(([key]) => [key, 0]));
                    const writes = prepare(definition, saved);
                    for (const [key] of numeric) {
                        if (writes.has(prefix + key))
                            assert.equal(writes.get(prefix + key), 0, key);
                    }
                });
            }
        }
    }
});
