'use strict';

const TYPES = ['msg', 'flow', 'global'];

function targetValue(value) {
    if (value === undefined || value === null) return '';
    return typeof value === 'string' ? value.trim() : value;
}

function validateTarget(value, type, label = 'Target') {
    if (value === '') return;
    if (typeof value !== 'string' || !TYPES.includes(type)) {
        throw Object.assign(new Error(`${label} must be a msg, flow or global property`), {
            code: 'INVALID_CONFIGURATION',
        });
    }
    if (type === 'msg' && value.startsWith('msg.')) {
        throw Object.assign(new Error(`${label} must not include the msg. prefix`), {
            code: 'INVALID_CONFIGURATION',
        });
    }
}

module.exports = function (RED) {
    // Node-RED throws when reading a nested property whose parent does not exist. In that
    // specific case there is nothing to merge. Never swallow a context-store or getter error.
    function missingParent(msg, property) {
        let parent = msg;
        const parts = RED.util.normalisePropertyExpression(property, msg);
        for (const key of parts.slice(0, -1)) {
            if (parent === undefined || parent === null) return true;
            const object = Object(parent);
            const descriptor = Object.getOwnPropertyDescriptor(object, key);
            if (!descriptor) return !(key in object);
            if (!('value' in descriptor)) return false;
            parent = descriptor.value;
        }
        return parent === undefined || parent === null;
    }

    async function writeTarget(node, property, type, msg, value, options = {}) {
        const { merge = false, isClosing = () => false } = options;
        validateTarget(property, type);
        if (property === '' || isClosing()) return false;
        if (merge) {
            let current;
            try {
                current = await node.getTypedProperty(property, type, msg);
            } catch (err) {
                if (isClosing()) return false;
                if (!(err instanceof TypeError && type === 'msg' && missingParent(msg, property))) {
                    throw err;
                }
            }
            if (isClosing()) return false;
            const existing =
                current &&
                typeof current === 'object' &&
                !Buffer.isBuffer(current) &&
                !Array.isArray(current)
                    ? current
                    : {};
            value = { ...existing, ...value };
        }
        await node.setTypedProperty(property, type, msg, value);
        return !isClosing();
    }

    return { targetValue, validateTarget, writeTarget };
};

module.exports.TYPES = TYPES;
