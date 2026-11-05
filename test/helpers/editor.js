'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const field = (selector) => selector.replace(/^#node-(config-)?input-/, '');

// Runs the registration scripts of src/<file> against a RED stub and a recording jQuery stub.
// Returns the html, the registered definitions by type, and prepare(type, values), which runs
// oneditprepare for a node with the editor defaults plus `values` and returns the typed inputs it
// creates (by field) and every open state passed to the Advanced container's toggle().
function loadEditor(file) {
    const html = fs.readFileSync(path.join(__dirname, '../../src', file), 'utf8');
    const definitions = new Map();
    let seen = null;
    const element = (selector) =>
        new Proxy(function () {}, {
            get(target, prop) {
                if (prop === 'selector') return selector;
                if (prop === 'length') return 0;
                if (prop === 'val') return (...args) => (args.length ? element(selector) : '');
                if (prop === 'prop' || prop === 'is') return () => false;
                if (prop === 'typedInput') {
                    return (options) => {
                        if (options && typeof options === 'object') {
                            seen.inputs[field(selector)] = {
                                // Copied into this realm: the editor script runs in its own.
                                types: Array.from(options.types, (t) =>
                                    typeof t === 'string' ? t : t.value,
                                ),
                                default: options.default,
                                typeField: field(options.typeField.selector),
                            };
                        }
                        return element(selector);
                    };
                }
                if (prop === 'toggle') {
                    return (open) => {
                        if (selector === '#node-advanced') seen.toggles.push(open);
                        return element(selector);
                    };
                }
                return () => element(selector);
            },
            apply: () => element(selector),
        });
    const RED = {
        nodes: { registerType: (type, definition) => definitions.set(type, definition) },
        validators: new Proxy({}, { get: () => () => () => true }),
        _: (key) => key,
    };
    for (const [, script] of html.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g))
        vm.runInNewContext(script, { RED, $: (selector) => element(String(selector)) });

    function prepare(type, values = {}) {
        const definition = definitions.get(type);
        const node = Object.fromEntries(
            Object.entries(definition.defaults).map(([key, spec]) => [key, spec.value]),
        );
        seen = { inputs: {}, toggles: [] };
        if (definition.oneditprepare) definition.oneditprepare.call({ ...node, ...values });
        return seen;
    }

    return { html, definitions, prepare };
}

module.exports = { loadEditor };
