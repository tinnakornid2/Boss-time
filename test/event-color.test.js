const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/realtime-alerts.js'), 'utf8').replace(/\r\n/g, '\n');

function element(classes = '', children = []) {
    const style = {};
    const attributes = {};
    return {
        textContent: 'Siege', classList: { contains: (name) => classes.split(' ').includes(name) }, css: style,
        style: { setProperty: (key, value) => { style[key] = value; }, removeProperty: (key) => { delete style[key]; } },
        setAttribute: (key, value) => { attributes[key] = value; }, getAttribute: (key) => attributes[key] ?? null,
        hasAttribute: (key) => key in attributes, removeAttribute: (key) => { delete attributes[key]; }, querySelectorAll: () => children
    };
}

test('a colour picked for an event colours its name, which the page draws as a gradient', () => {
    const start = source.indexOf('    function applyRowEventColor(');
    const paint = vm.runInNewContext(`${source.slice(start, source.indexOf('\n    }\n', start) + 7)}\napplyRowEventColor`);
    const name = element('bg-clip-text text-transparent');
    const place = element('text-white/40');
    const row = element('', [element('', [place, name])]);
    paint(row, { id: 1, name: 'Siege', color: '#10b981' });
    assert.equal(name.css.color, '#10b981');
    assert.equal(name.css['background-image'], 'none');
    assert.equal(place.css.color, undefined, 'only the name');
    paint(row, { id: 1, name: 'Siege', color: null });
    assert.deepEqual(name.css, {}, 'the gradient is back');
});
