// Runs the real desktop-app/overlay/overlay.js on a small stand-in page, so a test can feed it
// tracker data and read what the HUD shows. No Electron, no network, no timers of its own.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const overlay = (file) => fs.readFileSync(path.join(__dirname, '../../desktop-app/overlay', file), 'utf8');

function element(id) {
    const classes = new Set();
    const attributes = {};
    return {
        id, style: { setProperty() {}, removeProperty() {} }, dataset: {}, children: [], options: [], on: {},
        textContent: '', innerHTML: '', value: '', checked: false,
        classList: {
            add: (...names) => names.forEach(name => classes.add(name)), remove: (...names) => names.forEach(name => classes.delete(name)),
            toggle: (name, on = !classes.has(name)) => { if (on) classes.add(name); else classes.delete(name); }, contains: (name) => classes.has(name)
        },
        setAttribute: (name, value) => { attributes[name] = String(value); }, getAttribute: (name) => attributes[name] ?? null, removeAttribute: (name) => { delete attributes[name]; },
        addEventListener(type, run) { this.on[type] = run; },
        querySelector: () => null, querySelectorAll: () => [], closest: () => null, contains: () => false,
        appendChild(child) { this.children.push(child); }, remove() {}, getBoundingClientRect: () => ({ width: 0 }), clientWidth: 0
    };
}

function openHud({ saved = {}, api = {}, now = Date.parse('2026-12-25T10:00:00.000Z') } = {}) {
    const elements = {};
    const byId = (id) => (elements[id] ||= element(id));
    const store = new Map(Object.entries(saved));
    const clock = { now };
    const timers = [];
    const calls = { reloads: 0, reloadApp: 0 };
    let push = null;
    class FakeDate extends Date {
        constructor(...args) { super(...(args.length ? args : [clock.now])); }
        static now() { return clock.now; }
    }
    const electronAPI = {
        getClickThrough: async () => false, onClickThroughChanged() {}, onTrackerDataUpdated: (run) => { push = run; },
        getTrackerData: async () => {}, reloadApp: () => { calls.reloadApp++; }, ...api
    };
    const window = { electronAPI, addEventListener() {}, location: { reload: () => { calls.reloads++; } } };
    const ctx = {
        window, console, Math, Date: FakeDate,
        document: { getElementById: byId, createElement: () => element(''), addEventListener() {}, querySelectorAll: () => [], body: element('body'), documentElement: element('html') },
        localStorage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => { store.set(key, String(value)); }, removeItem: (key) => { store.delete(key); } },
        setTimeout: (run, wait) => { timers.push({ run, wait }); return timers.length; }, clearTimeout() {}, requestAnimationFrame() {}
    };
    vm.createContext(ctx);
    for (const file of ['hud-connection.js', 'boss-names.js', 'overlay.js']) vm.runInContext(overlay(file), ctx);
    return {
        elements, store, calls, clock,
        list: () => byId('bossListContainer').innerHTML,
        toasts: () => byId('toastContainer').children.map(toast => toast.textContent || toast.innerHTML),
        poll: (data) => push({ ok: true, data: { serverTime: clock.now, bosses: [], events: [], ...data } }),
        // The waits that a snapshot or a click started, except the one-second tick.
        async runTimers(min = 1100) { for (const { run } of timers.splice(0).filter(timer => timer.wait >= min)) run(); await null; }
    };
}

module.exports = { openHud };
