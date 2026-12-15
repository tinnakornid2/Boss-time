// Game servers (owner 2026-12-14): one dashboard per server. Each page looks exactly like the
// old dashboard and shows only the bosses, invasion, rifts and events of the server picked here.
// - The tab's server comes from ?server=, else the device's saved choice (bt_server cookie +
//   localStorage), else the main server. The server scopes the page, /poll and every write by
//   the header x-tracker-server, which this script adds to the page's own fetch and XHR calls.
// - Picking a server saves it on this device and reloads the page for that server.
// - Admin manages servers (name, colour, invasion label and colour) from the ⚙ button.
// Outside the React root: it never touches React-managed rows. Loaded before the dashboard.
(function () {
    'use strict';
    if (typeof window === 'undefined' || window.__bossTrackerServerSwitcher) return;
    window.__bossTrackerServerSwitcher = true;

    const COOKIE = 'bt_server';
    const STORE_KEY = 'tracker_server';
    const HEADER = 'x-tracker-server';
    const ID_RE = /^(main|s[0-9]{1,6})$/;
    const ONE_YEAR = 365 * 24 * 60 * 60;

    function readCookie(name) {
        for (const part of String(document.cookie || '').split(';')) {
            const eq = part.indexOf('=');
            if (eq > 0 && part.slice(0, eq).trim() === name) {
                try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch (_) { return ''; }
            }
        }
        return '';
    }

    function saveChoice(id) {
        const value = ID_RE.test(id) ? id : 'main';
        document.cookie = `${COOKIE}=${encodeURIComponent(value)}; Path=/; Max-Age=${ONE_YEAR}; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`;
        try { localStorage.setItem(STORE_KEY, value); } catch (_) {}
    }

    function initialServer() {
        const fromUrl = new URLSearchParams(location.search).get('server');
        if (fromUrl && ID_RE.test(fromUrl)) return fromUrl;
        const fromCookie = readCookie(COOKIE);
        if (ID_RE.test(fromCookie)) return fromCookie;
        let fromStore = '';
        try { fromStore = localStorage.getItem(STORE_KEY) || ''; } catch (_) {}
        return ID_RE.test(fromStore) ? fromStore : 'main';
    }

    window.__trackerServer = initialServer();
    // A link with ?server= is also this device's new choice; a choice kept only in
    // localStorage (cookie cleared) is copied back so the first page load is already right.
    if (readCookie(COOKIE) !== window.__trackerServer) saveChoice(window.__trackerServer);

    // ---------- Per-server device settings (owner 2026-12-14) ----------
    // "การตั้งค่าส่วนแอทมินเหมือนกันทุกเซิฟ แต่ตั้งค่าอื่นแยกกัน": the Display, Audio and Invasion
    // tabs are kept per server on each device; the Admin tab (row actions, table UX) is one for
    // all servers. The main server keeps the old keys, so nothing changes for it; another server
    // reads and writes "<key>@<server>". A server's first read starts from the main server's
    // value, except for values that belong to the server's own data.
    const PER_SERVER_KEYS = new Set([
        // Display
        'showSpawnTime', 'showLocation', 'showChance', 'swapCountdown', 'spawnWindow', 'separateEventsTable',
        'wrapperOpacity', 'webMaxWidthRem', 'fontSize', 'appFont', 'bandedRowColor',
        // Audio
        'alertVolume', 'alertBeforeMinutes', 'alertSound', 'justSpawnedSound', 'preSpawnSound', 'mutedBossIds', 'hideMuted',
        // Invasion
        'invasionLabelPosition', 'invasionLabelSeparate', 'invasionUserEmoji', 'splitInvasion',
        'invasionColor', 'hideInvasionBosses', 'invasionLabel'
    ].map(key => 'dashboard.' + key));
    // Copies of the server's own shared data or its own boss IDs: never borrowed from main.
    const NO_MAIN_FALLBACK = new Set(['invasionColor', 'hideInvasionBosses', 'invasionLabel', 'mutedBossIds'].map(key => 'dashboard.' + key));

    function scopeStorage(serverId) {
        if (serverId === 'main' || typeof Storage === 'undefined') return;
        const proto = Storage.prototype;
        const nativeGet = proto.getItem;
        const nativeSet = proto.setItem;
        const nativeRemove = proto.removeItem;
        const scoped = (key) => `${key}@${serverId}`;
        const cleared = (key) => `${key}@${serverId}#cleared`;
        const applies = (storage, key) => {
            try { return storage === window.localStorage && PER_SERVER_KEYS.has(String(key)); } catch (_) { return false; }
        };
        proto.getItem = function (key) {
            if (!applies(this, key)) return nativeGet.call(this, key);
            const own = nativeGet.call(this, scoped(key));
            // A reset (removeItem) on this server means "default here", not "use main's value".
            if (own !== null || NO_MAIN_FALLBACK.has(String(key)) || nativeGet.call(this, cleared(key)) === '1') return own;
            return nativeGet.call(this, key);
        };
        proto.setItem = function (key, value) {
            if (!applies(this, key)) return nativeSet.call(this, key, value);
            nativeRemove.call(this, cleared(key));
            return nativeSet.call(this, scoped(key), value);
        };
        proto.removeItem = function (key) {
            if (!applies(this, key)) return nativeRemove.call(this, key);
            nativeSet.call(this, cleared(key), '1');
            return nativeRemove.call(this, scoped(key));
        };
    }
    scopeStorage(window.__trackerServer);

    // ---------- Scope every request from this page ----------
    function sameOrigin(url) {
        try { return new URL(url, location.href).origin === location.origin; } catch (_) { return false; }
    }

    const nativeFetch = window.fetch ? window.fetch.bind(window) : null;
    if (nativeFetch) {
        window.fetch = function (input, init) {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            if (!sameOrigin(url)) return nativeFetch(input, init);
            const options = { ...(init || {}) };
            const headers = new Headers(options.headers || (input && typeof input !== 'string' ? input.headers : undefined) || {});
            if (!headers.has(HEADER)) headers.set(HEADER, window.__trackerServer);
            options.headers = headers;
            return nativeFetch(input, options).then((response) => {
                if (/\/poll(\?|$)/.test(url) && response && response.ok) {
                    response.clone().json().then(readServers).catch(() => {});
                }
                return response;
            });
        };
    }

    const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (proto) {
        const nativeOpen = proto.open;
        const nativeSend = proto.send;
        proto.open = function (method, url, ...rest) {
            this.__trackerSameOrigin = sameOrigin(url);
            return nativeOpen.call(this, method, url, ...rest);
        };
        proto.send = function (...args) {
            if (this.__trackerSameOrigin) {
                try { this.setRequestHeader(HEADER, window.__trackerServer); } catch (_) {}
            }
            return nativeSend.apply(this, args);
        };
    }

    // ---------- Data ----------
    const state = { servers: [], current: window.__trackerServer, isAdmin: false, canManage: false };

    function lang() {
        try { return localStorage.getItem('tracker_lang') === 'th' ? 'th' : 'en'; } catch (_) { return 'en'; }
    }
    const TEXT = {
        en: { copyEvents: 'Copy events from main', eventsAdded: 'Added {n} events', eventsNone: 'Nothing to add: all main events are here', manage: 'Servers', title: 'Game servers', add: 'Add server', name: 'Server name', color: 'Colour', invLabel: 'Invasion label', invColor: 'Invasion colour', save: 'Save', del: 'Delete', close: 'Close', mainNote: 'Main server (cannot be deleted)', confirmDel: 'Delete server "{name}" and all its bosses and events? This cannot be undone.', needName: 'Enter a server name', failed: 'Could not save. Try again.', adminPass: 'Admin password', memberPass: 'Member password', passSet: 'set · blank = keep', passNone: 'not set', passNote: 'Admin sees every server. A server\'s Member password opens only that server. Every password must be different, at least 8 characters.', copyNote: 'A new server starts as a copy of everything on the main server (bosses, invasion, rift, events, maintenance delays), all Unset. After that each server is separate.' },
        th: { copyEvents: 'คัดลอกกิจกรรมจากเซิร์ฟหลัก', eventsAdded: 'เพิ่มแล้ว {n} กิจกรรม', eventsNone: 'มีกิจกรรมครบแล้ว ไม่มีอะไรต้องเพิ่ม', manage: 'เซิร์ฟเวอร์', title: 'เซิร์ฟเวอร์เกม', add: 'เพิ่มเซิร์ฟเวอร์', name: 'ชื่อเซิร์ฟ', color: 'สี', invLabel: 'ป้ายอินเว', invColor: 'สีอินเว', save: 'บันทึก', del: 'ลบ', close: 'ปิด', mainNote: 'เซิร์ฟหลัก (ลบไม่ได้)', confirmDel: 'ลบเซิร์ฟ "{name}" พร้อมบอสและกิจกรรมทั้งหมดของเซิร์ฟนี้? ย้อนกลับไม่ได้', needName: 'ใส่ชื่อเซิร์ฟ', failed: 'บันทึกไม่สำเร็จ ลองใหม่', adminPass: 'รหัส Admin', memberPass: 'รหัส Member', passSet: 'ตั้งแล้ว · เว้นว่าง = ใช้รหัสเดิม', passNone: 'ยังไม่ได้ตั้ง', passNote: 'Admin เห็นทุกเซิร์ฟ รหัส Member ของเซิร์ฟไหน เข้าได้เฉพาะเซิร์ฟนั้น ทุกรหัสต้องไม่ซ้ำกัน อย่างน้อย 8 ตัวอักษร', copyNote: 'เซิร์ฟใหม่จะคัดลอกทุกอย่างจากเซิร์ฟหลัก (บอส อินเว บอสริฟ กิจกรรม ค่าดีเลย์ปิดปรับปรุง) โดยยังไม่ลงเวลา หลังจากนั้นแต่ละเซิร์ฟแยกกันทั้งหมด' }
    };
    const tr = (key, vars) => String(TEXT[lang()][key] || TEXT.en[key] || key).replace(/\{(\w+)\}/g, (_, k) => (vars && vars[k] !== undefined ? vars[k] : ''));

    function readServers(data) {
        if (!data || !Array.isArray(data.servers)) return;
        const changed = JSON.stringify(data.servers) !== JSON.stringify(state.servers);
        state.servers = data.servers;
        if (data.currentServer && data.currentServer !== state.current) {
            // The server this tab asked for is gone: the server answered with the main one.
            state.current = data.currentServer;
            window.__trackerServer = data.currentServer;
            saveChoice(data.currentServer);
        }
        if (changed) render();
    }

    function readPageProps() {
        const root = document.getElementById('app');
        if (!root) return;
        try {
            const page = JSON.parse(root.getAttribute('data-page') || '{}');
            state.isAdmin = page?.props?.auth?.user?.role === 'admin';
            state.canManage = Boolean(page?.props?.canManageServers);
            readServers(page.props || {});
        } catch (_) {}
    }

    // ---------- Bar ----------
    function el(tag, attrs, children) {
        const node = document.createElement(tag);
        for (const [key, value] of Object.entries(attrs || {})) {
            if (key === 'style') node.style.cssText = value;
            else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
            else if (value !== undefined && value !== null) node.setAttribute(key, value);
        }
        for (const child of [].concat(children || [])) {
            if (child === null || child === undefined) continue;
            node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
        }
        return node;
    }

    function goTo(id) {
        if (id === state.current) return;
        saveChoice(id);
        location.href = id === 'main' ? '/' : `/?server=${encodeURIComponent(id)}`;
    }

    function render() {
        const shell = document.querySelector('.browser-shell');
        if (!shell) return;
        let bar = document.getElementById('server-switcher-bar');
        // A login with a server's own password gets only its server: no bar at all.
        const show = state.servers.length > 1 || state.canManage;
        document.documentElement.classList.toggle('has-server-bar', show);
        if (!show) { if (bar) bar.remove(); return; }
        if (!bar) {
            bar = el('div', { id: 'server-switcher-bar', role: 'navigation', 'aria-label': 'Servers' });
            shell.insertBefore(bar, shell.firstChild);
        }
        bar.replaceChildren();
        const list = el('div', { class: 'ssb-list' });
        for (const server of state.servers) {
            const active = server.id === state.current;
            list.appendChild(el('button', {
                type: 'button',
                class: `ssb-btn${active ? ' active' : ''}`,
                style: active ? `border-color:${server.color};box-shadow:inset 0 -2px 0 ${server.color}` : '',
                'aria-pressed': active ? 'true' : 'false',
                onclick: () => goTo(server.id)
            }, [el('span', { class: 'ssb-dot', style: `background:${server.color}` }), server.name]));
        }
        bar.appendChild(list);
        if (state.canManage) {
            bar.appendChild(el('button', { type: 'button', class: 'ssb-btn ssb-manage', title: tr('manage'), onclick: openManager }, ['⚙ ', tr('manage')]));
        }
    }

    // ---------- Admin: manage servers ----------
    async function call(method, url, body) {
        const response = await window.fetch(url, {
            method,
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
            credentials: 'same-origin',
            body: body ? JSON.stringify(body) : undefined
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.success) throw new Error(data.message || tr('failed'));
        if (Array.isArray(data.servers)) readServers({ servers: data.servers });
        return data;
    }

    function serverRow(server) {
        const name = el('input', { type: 'text', maxlength: '40', value: server ? server.name : '', placeholder: tr('name'), class: 'ssm-input' });
        const color = el('input', { type: 'color', value: server ? server.color : '#38bdf8', title: tr('color'), class: 'ssm-color' });
        const invLabel = el('input', { type: 'text', maxlength: '12', value: server ? server.invasionLabel : 'L3', placeholder: tr('invLabel'), title: tr('invLabel'), class: 'ssm-input ssm-short' });
        const invColor = el('input', { type: 'color', value: server ? server.invasionColor : '#facc15', title: tr('invColor'), class: 'ssm-color' });
        const error = el('div', { class: 'ssm-error' });
        const withPasswords = !server || !server.main;
        const passField = (key, has) => el('input', { type: 'password', autocomplete: 'new-password', minlength: '8', class: 'ssm-input', placeholder: `${tr(key)} (${has ? tr('passSet') : tr('passNone')})`, title: tr(key) });
        const memberPass = withPasswords ? passField('memberPass', server && server.hasMemberPassword) : null;
        const save = el('button', { type: 'button', class: 'ssb-btn' }, [server ? tr('save') : tr('add')]);
        save.addEventListener('click', async () => {
            error.textContent = '';
            if (!name.value.trim()) { error.textContent = tr('needName'); return; }
            save.disabled = true;
            try {
                const body = { name: name.value, color: color.value, invasionLabel: invLabel.value, invasionColor: invColor.value };
                if (memberPass && memberPass.value.trim()) body.memberPassword = memberPass.value;
                if (server) await call('PUT', `/servers/${encodeURIComponent(server.id)}`, body);
                else await call('POST', '/servers', body);
                fillManager();
            } catch (e) {
                error.textContent = e.message || tr('failed');
            } finally {
                save.disabled = false;
            }
        });
        const actions = [save];
        if (server && !server.main) {
            const del = el('button', { type: 'button', class: 'ssb-btn ssm-del' }, [tr('del')]);
            del.addEventListener('click', async () => {
                if (!window.confirm(tr('confirmDel', { name: server.name }))) return;
                del.disabled = true;
                try {
                    await call('DELETE', `/servers/${encodeURIComponent(server.id)}`);
                    if (server.id === state.current) { goTo('main'); return; }
                    fillManager();
                } catch (e) {
                    error.textContent = e.message || tr('failed');
                    del.disabled = false;
                }
            });
            actions.push(del);
        }
        // Adds only the main events this server lacks; its own events stay as they are.
        let events = null;
        if (server && !server.main) {
            const result = el('span', { class: 'ssm-note', role: 'status' });
            const copy = el('button', { type: 'button', class: 'ssb-btn' }, [tr('copyEvents')]);
            copy.addEventListener('click', async () => {
                error.textContent = '';
                result.textContent = '';
                copy.disabled = true;
                try {
                    const { added } = await call('POST', `/servers/${encodeURIComponent(server.id)}/copy-events`);
                    result.textContent = added ? tr('eventsAdded', { n: added }) : tr('eventsNone');
                } catch (e) {
                    error.textContent = e.message || tr('failed');
                } finally {
                    copy.disabled = false;
                }
            });
            events = el('div', { class: 'ssm-fields ssm-pass' }, [copy, result]);
        }
        return el('div', { class: 'ssm-row' }, [
            el('div', { class: 'ssm-fields' }, [color, name, invColor, invLabel, ...actions]),
            withPasswords ? el('div', { class: 'ssm-fields ssm-pass' }, [memberPass]) : null,
            events,
            server && server.main ? el('div', { class: 'ssm-note' }, [tr('mainNote')]) : null,
            error
        ]);
    }

    function fillManager() {
        const body = document.getElementById('server-manager-body');
        if (!body) return;
        body.replaceChildren();
        body.appendChild(el('div', { class: 'ssm-head' }, [`${tr('color')} · ${tr('name')} · ${tr('invColor')} · ${tr('invLabel')}`]));
        body.appendChild(el('div', { class: 'ssm-note' }, [tr('passNote')]));
        for (const server of state.servers) body.appendChild(serverRow(server));
        body.appendChild(el('div', { class: 'ssm-add-title' }, [`+ ${tr('add')}`]));
        body.appendChild(el('div', { class: 'ssm-note' }, [tr('copyNote')]));
        body.appendChild(serverRow(null));
    }

    function closeManager() {
        const overlay = document.getElementById('server-manager');
        if (overlay) overlay.remove();
    }

    function openManager() {
        closeManager();
        // role=dialog sits on the panel: the page's global div[role="dialog"] width rule must not shrink the backdrop.
        const overlay = el('div', { id: 'server-manager', onclick: (e) => { if (e.target === overlay) closeManager(); } }, [
            el('div', { class: 'ssm-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': tr('title') }, [
                el('div', { class: 'ssm-title' }, [el('span', {}, [tr('title')]), el('button', { type: 'button', class: 'ssb-btn', onclick: closeManager }, [tr('close')])]),
                el('div', { id: 'server-manager-body' })
            ])
        ]);
        document.body.appendChild(overlay);
        fillManager();
    }

    const css = `
html.has-server-bar:not(.page-analytics):not(.page-login):not(.page-download) .browser-shell{flex-direction:column!important;align-items:center!important}
html.has-server-bar:not(.page-analytics):not(.page-login):not(.page-download) .browser-shell>#app{flex:1 1 auto!important;height:auto!important;min-height:0!important}
html.has-server-bar:not(.page-analytics):not(.page-login):not(.page-download) .browser-shell>#server-switcher-bar{flex:0 0 auto!important;height:auto!important;border-inline-width:1px!important}
#server-switcher-bar{display:flex;align-items:center;gap:6px;padding:5px 8px;background:#0b0b0d;border-bottom:1px solid #27272a;box-sizing:border-box;overflow-x:auto;scrollbar-width:none;font-family:inherit}
#server-switcher-bar::-webkit-scrollbar{display:none}
#server-switcher-bar .ssb-list{display:flex;gap:6px;flex:1 1 auto;min-width:0}
.ssb-btn{display:inline-flex;align-items:center;gap:6px;white-space:nowrap;border:1px solid #3f3f46;background:#18181b;color:#d4d4d8;padding:3px 10px;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer;line-height:1.5}
.ssb-btn:hover{border-color:#71717a;color:#fff}
.ssb-btn.active{color:#fff;background:#202024}
.ssb-btn:disabled{opacity:.6;cursor:default}
.ssb-manage{flex:0 0 auto;color:#a1a1aa}
.ssb-dot{width:9px;height:9px;border-radius:50%;display:inline-block;flex:0 0 auto}
#server-manager{position:fixed;inset:0;z-index:1000000;background:rgba(0,0,0,.6);display:flex;align-items:flex-start;justify-content:center;padding:6vh 12px;overflow:auto}
.ssm-panel{width:min(560px,100%);background:#101012;border:1px solid #3f3f46;border-radius:14px;padding:14px;color:#e4e4e7;font-size:13px}
.ssm-title{display:flex;justify-content:space-between;align-items:center;font-weight:700;margin-bottom:10px}
.ssm-head{color:#a1a1aa;font-size:11px;margin-bottom:6px}
.ssm-row{border-top:1px solid #27272a;padding:8px 0}
.ssm-fields{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.ssm-input{background:#09090b;border:1px solid #3f3f46;border-radius:6px;color:#fff;padding:5px 8px;font-size:13px;min-width:0;flex:1 1 120px}
.ssm-short{flex:0 1 70px}
.ssm-color{width:30px;height:28px;padding:0;border:1px solid #3f3f46;border-radius:6px;background:none;cursor:pointer}
.ssm-del{color:#f87171}
.ssm-note{color:#71717a;font-size:11px;margin-top:4px}
.ssm-error{color:#f87171;font-size:12px;margin-top:4px}
.ssm-add-title{margin-top:10px;font-weight:700;color:#a1a1aa}
.ssm-pass{margin-top:6px}`;

    function start() {
        if (!document.getElementById('server-switcher-style')) {
            document.head.appendChild(el('style', { id: 'server-switcher-style' }, [css]));
        }
        readPageProps();
        render();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
    // Reload the text when the dashboard language changes.
    window.addEventListener('storage', (e) => { if (e.key === 'tracker_lang') render(); });
})();
