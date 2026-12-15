const test = require('node:test');
const assert = require('node:assert/strict');
const w = require('../tools/mumu-watcher/watcher.js');

const MIN = 60 * 1000;
const record = (id, text, created, pkg = 'com.ncsoft.community') => `    NotificationRecord(0x03d3a407: pkg=${pkg} user=UserHandle{0} id=${id} tag=null importance=4 key=0|${pkg}|${id}|null|10057: Notification(channel=purple_on_2_6))
      uid=10057 userId=0
      key=0|${pkg}|${id}|null|10057
      notification=
            when=${created - 80}/${created - 80}
            extras={
                android.title=String (Lineage2M (เอริกะ09 · Test))
                android.text=String (${text})
                android.bigText=String (${text})
            }
      mCreationTimeMs=${created}
      mUpdateTimeMs=${created + 900}
`;
const MALUK = 'รอยแยกปราสาทของมัลลุคได้ปรากฏ';

test('MuMu watcher: finds only PURPLE\'s Maluk notification', () => {
    const now = 1797325709414;
    const list = w.parseNotifications('Current Notification Manager state:\n' + record(10001, MALUK, now)
        + record(10002, 'Test กำลังถูกโจมตี', now) + record(5, MALUK, now, 'com.other.app'));
    assert.equal(list.length, 3);
    assert.equal(list[0].title, 'Lineage2M (เอริกะ09 · Test)');
    assert.equal(list[0].created, now);
    assert.deepEqual(list.filter(n => w.isMalukOpened(n)).map(n => n.key), ['0|com.ncsoft.community|10001|null|10057']);
    assert.deepEqual(w.parseNotifications(''), []);
});

test('MuMu watcher: late deliveries after a start or a pause are never sent as a fresh opening', () => {
    const now = 1797325709414;
    const n = { created: now - 4000 };
    const ok = { now, bootAt: now - 60 * MIN, quietUntil: 0 };
    assert.equal(w.decide(n, ok), 'send');
    assert.equal(w.decide(n, { ...ok, bootAt: now - MIN }), 'after_start');
    assert.equal(w.decide(n, { ...ok, quietUntil: now + MIN }), 'after_pause');
    assert.equal(w.decide({ created: now - 30 * MIN }, ok), 'too_old');
});

test('MuMu watcher: a fresh signal keeps the site\'s own delay setting; a late retry sends its age', () => {
    assert.deepEqual(w.requestBody(269, 5000), { boss_id: 269 });
    assert.deepEqual(w.requestBody(269, 3 * MIN), { boss_id: 269, delay_min: 3 });
});
