// Thai boss names. boss.name stays the English name and is the only identity used for matching,
// logs, colours and the PURPLE hook; this file only decides which text is shown.
// Order: the Admin's own Thai name (boss.name_th), then the list below, then the English name.
// List source: https://l2mdb.com (same monster id in EN and TH, read 2026-12-24).
// desktop-app/overlay/boss-names.js is an identical copy for the HUD (test/boss-names.test.js).
(function (root, factory) {
    const api = factory();
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (typeof window !== 'undefined') root.BossTrackerNames = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';

    const THAI = {
        'Andras': 'แอนเดราส',
        'Askith': 'อัสคิส',
        'Awakened Andras': 'อันดราสปลุกพลัง',
        'Awakened Balbo': 'บัลโบปลุกพลัง',
        'Awakened Basila': 'บาซิลลาปลุกพลัง',
        'Awakened Behemoth': 'เบฮีมอธปลุกพลัง',
        'Awakened Black Lily': 'แบล็ค ลิลลี่ปลุกพลัง',
        'Awakened Cabrio': 'คาบริโอปลุกพลัง',
        'Awakened Chertuba': 'เชอร์ทูบาปลุกพลัง',
        'Awakened Core Susceptor': 'คอร์ซัสเซปเตอร์ปลุกพลัง',
        'Awakened Cruma': 'ครูม่าปลุกพลัง',
        'Awakened Dragon Beast': 'ดราก้อนบีสต์ปลุกพลัง',
        'Awakened Felis': 'เฟลิสปลุกพลัง',
        'Awakened Flynt': 'ฟลินท์ปลุกพลัง',
        'Awakened Gahareth': 'แกเร็ธปลุกพลัง',
        'Awakened Glaki': 'กลากิปลุกพลัง',
        'Awakened Haff': 'ฮาร์ฟปลุกพลัง',
        'Awakened Katan': 'คาทานปลุกพลัง',
        'Awakened Landor': 'แลนดอร์ปลุกพลัง',
        'Awakened Matura': 'มาทูราปลุกพลัง',
        'Awakened Medusa': 'เมดูซ่าปลุกพลัง',
        'Awakened Orfen': 'ออร์เฟนปลุกพลัง',
        'Awakened Pan Dryad': 'พัน ดรายด์ปลุกพลัง',
        'Awakened Queen Ant': 'ราชินีมดปลุกพลัง',
        'Awakened Rahha': 'ลาฮา',
        'Awakened Repiro': 'เรปิโรปลุกพลัง',
        'Awakened Sarka': 'ซาร์กาปลุกพลัง',
        'Awakened Savan': 'ซาบันปลุกพลัง',
        'Awakened Selu': 'เซลลูปลุกพลัง',
        'Awakened Stonegeist': 'สตันปลุกพลัง',
        'Awakened Talakin': 'ทาราคินปลุกพลัง',
        'Awakened Talkin': 'ทัลคินปลุกพลัง',
        'Awakened Timiniel': 'ทิมิเนียลปลุกพลัง',
        'Awakened Timitris': 'ทิมิทริสปลุกพลัง',
        'Awakened Valefar': 'เทมเพสต์ปลุกพลัง',
        'Balbo': 'บัลโบ',
        'Basila': 'บาซิลา',
        'Behemoth': 'เบฮีมอธ',
        'Bella': 'เบลล่า',
        'Black Lily': 'แบล็ค ลิลลี่',
        'Breka': 'เบรก้า',
        'Cabrio': 'คาบริโอ',
        'Carnifex': 'คานิเฟกซ์',
        'Chertuba': 'เชอร์ทูบา',
        'Contaminated Cruma': 'ครูม่าที่ถูกปนเปื้อน',
        'Core Susceptor': 'คอร์ซัสเซปเตอร์',
        'Coroon': 'โครูน',
        'Created Anaxa': 'ผู้สรรค์สร้างอนาซ่า',
        'Dark Trader': 'เทรดเดอร์',
        'Dimensional Core Susceptor': 'คอร์ ซูสเคปเตอร์แห่งมิติ',
        'Dimensional Cruma': 'ครูม่าแห่งมิติ',
        'Dimensional Orfen': 'ออร์เฟนแห่งมิติ',
        'Distorted Prine Elder': 'ผู้อาวุโสพรานบิดเบี้ยว',
        'Dragon Beast': 'ดราก้อนบีสต์',
        'Enkura': 'เอนคูรา',
        'Ezenon': 'เอเจนอน',
        'Fallos': 'พัลลุส',
        'Felis': 'เฟลิส',
        'Fire Prine Elder': 'ผู้อาวุโสพรานแห่งไฟ',
        'Flynt': 'ฟลินท์',
        'Freed Earth Guardian': 'ผู้พิทักษ์แห่งดินที่ได้รับการปลดปล่อย',
        'Freed Fire Guardian': 'ผู้พิทักษ์แห่งไฟที่ถูกปลดปล่อย',
        'Freed Water Guardian': 'ผู้พิทักษ์แห่งสายน้ำที่ถูกปลดปล่อย',
        'Freed Wind Guardian': 'ผู้พิทักษ์สายลมที่ถูกปลดปล่อย',
        'Frost': 'ฟรอสต์',
        'Gahareth': 'แกเร็ธ',
        'Gaika': 'กายก้า',
        'Galaxia': 'กาแล็กเซีย',
        'Glaki': 'กลากิ',
        'Haff': 'ฮาร์ป',
        'Hallate': 'ฮัลลาท',
        'Harnak': 'ฮาร์นัค',
        'Hatura': 'ฮาทูรา',
        'Hisilrome': 'ฮิซิโลเม',
        'Imperfect Cruma': 'ครูม่าที่ไม่สมบูรณ์',
        'Invading Dragon Beast': 'ดรากอน บีสต์แห่งการรุกราน',
        'Invading Orfen': 'ออร์เฟนแห่งการรุกราน',
        'Katan': 'คาทาน',
        'Kelsus': 'เคลซอส',
        'Kernon': 'เคร์นอน',
        'Ketra': 'เคทรา',
        'Ketra Assault Captain': 'ผู้บัญชาการหน่วยจู่โจมเคทรา',
        'Ketra Destruction Captain': 'หัวหน้าภารกิจทำลายเคทรา',
        'Ketra Guard Captain': 'หัวหน้าผู้คุ้มกันเคทรา',
        'Kiritz': 'คิริส',
        'Kustor (Expert)': 'คุสตอร์ (ระดับสูงสุด)',
        'Lameer': 'ลาแมร์',
        'Landor': 'แลนเดอร์',
        'Lilith': 'ลิลิธ',
        'Lilith\'s Doll': 'ตุ๊กตาของลิลิธ',
        'Macmeth': 'แม็กแมส',
        'Malphas': 'มาลฟัส',
        'Maluk': 'มัลลุค',
        'Mardil': 'มาร์ดิล',
        'Mashu': 'มาชู',
        'Matrio': 'มาทริโอ',
        'Matura': 'มาทูรา',
        'Medusa': 'เมดูซ่า',
        'Meruk': 'เมอร์ลุค',
        'Metanua': 'เมทานัว',
        'Mirmax': 'มีร์เมกซ์',
        'Mirror of Oblivion': 'กระจกแห่งการหลงลืม',
        'Moof': 'มูฟ',
        'Morrs': 'มอร์ส',
        'Mutated Cruma': 'ครูม่ามนุษย์กลายพันธุ์',
        'Normus': 'นอร์มุส',
        'Olkuth': 'โอล์คุส',
        'Orfen': 'ออร์เฟน',
        'Orga': 'ออร์กา',
        'Pan Dra\'eed': 'พัน ดรายด์',
        'Pan Narod': 'พันนาโรด',
        'Phoenix': 'ฟีนิกซ์',
        'Queen Ant': 'ราชินีมด',
        'Rahha': 'ลาฮา',
        'Ramdal': 'รัมดาล',
        'Repiro': 'เรปิโร',
        'Rune Golem Controller': 'ผู้ควบคุมโกเล็มรูน',
        'Rune Golem Guardian': 'ผู้พิทักษ์รูนโกเล็ม',
        'Rune Golem Spirit Warlock': 'นักเวทวิญญาณโกเลมรูน',
        'Samuel': 'ซามูเอล',
        'Sarka': 'ซาร์ก้า',
        'Savan': 'ซาบัน',
        'Selihoden': 'เซลิโฮเดน',
        'Selu': 'เซลลู',
        'Shila': 'ชิลลา',
        'Shuriel': 'ชูเรียล',
        'Stonegeist': 'สตัน',
        'Talakin': 'ทาลาคิน',
        'Talkin': 'ทัลคิน',
        'Tarim': 'ทาริม',
        'Thanatos': 'ทานาทอส',
        'Timiniel': 'ทิมิเนล',
        'Timitris': 'ทิมิทริส',
        'Tisiphone': 'ทีซิโฟเน่',
        'Tromba': 'ทรอมบา',
        'Ukanba': 'อูคานบา',
        'Valefar': 'เทมเพสต์',
        'Veritas': 'เบริทัส',
        'Wind Prine Elder': 'ผู้อาวุโสพรานแห่งสายลม',
        'Zaken (Expert)': 'ซาเคน (ระดับสูงสุด)',
        'Zepar': 'เซฟาร์'
    };

    // Spellings used on this tracker that differ from the game database.
    const ALIASES = {
        'Basilla': 'Basila',
        'Cont. Cruma': 'Contaminated Cruma',
        'Core Susceptors': 'Core Susceptor'
    };

    // "🦑 𝙈𝙖𝙡𝙪𝙠" and "maluk " are the same boss: styled letters, case, spaces and symbols are ignored.
    const key = name => String(name || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');

    const byKey = new Map(Object.entries(THAI).map(([en, th]) => [key(en), th]));
    for (const [alias, en] of Object.entries(ALIASES)) byKey.set(key(alias), THAI[en]);

    // The built-in Thai name with the leading symbol of the English one ("🦑 มัลลุค"), or ''.
    function suggest(name) {
        const th = byKey.get(key(name));
        if (!th) return '';
        const symbol = String(name).match(/^[^\p{L}\p{N}]+/u);
        return (symbol ? symbol[0] : '') + th;
    }

    function thai(boss) {
        if (!boss) return '';
        return String(boss.name_th || '').trim() || suggest(boss.name) || String(boss.name || '');
    }

    const isEvent = item => Boolean(item && (item.is_event || item.event_time !== undefined));

    // The text to show. Event names are written by the Admin and are never translated.
    function display(item, lang) {
        if (!item) return '';
        return lang === 'th' && !isEvent(item) ? thai(item) : String(item.name || '');
    }

    // display() in the dashboard language (browser only).
    function shown(item) {
        let lang = 'en';
        try { lang = localStorage.getItem('tracker_lang') === 'th' ? 'th' : 'en'; } catch (_) {}
        return display(item, lang);
    }

    // Search finds a boss by either name, whatever the language.
    function matches(item, query) {
        const q = String(query || '').trim().toLowerCase();
        if (!item || !q) return !q;
        return String(item.name || '').toLowerCase().includes(q) || (!isEvent(item) && thai(item).toLowerCase().includes(q));
    }

    // null = use the built-in list. The name lands in HTML on some screens, so markup is dropped.
    function cleanThai(value) {
        const text = String(value === undefined || value === null ? '' : value).replace(/[<>"`\u0000-\u001f]/g, '').trim().slice(0, 100);
        return text || null;
    }

    return { key, suggest, thai, display, shown, matches, cleanThai, THAI };
});
