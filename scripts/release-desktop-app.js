const fs = require('fs');
const path = require('path');
const https = require('https');
const { execSync } = require('child_process');

async function main() {
    console.log('====================================================');
    console.log('       BOSS TRACKER DESKTOP APP RELEASE PIPELINE     ');
    console.log('   (Releases desktop app ONLY - Zero Vercel deploy)  ');
    console.log('====================================================\n');

    const rootDir = path.resolve(__dirname, '..');
    const desktopDir = path.join(rootDir, 'desktop-app');
    const pkgPath = path.join(desktopDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

    // Check if new version passed as argument
    const argVersion = process.argv[2]?.trim().replace(/^v/, '');
    if (argVersion && argVersion !== pkg.version) {
        console.log(`Bumping desktop-app version: ${pkg.version} -> ${argVersion}`);
        pkg.version = argVersion;
        fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
    }

    const version = pkg.version;
    const tagName = `v${version}`;
    console.log(`Target Release Version: ${version} (Tag: ${tagName})`);

    // Tag the commit being built, not the default branch. GitHub can only tag a pushed commit.
    const headCommit = execSync('git rev-parse HEAD', { cwd: rootDir }).toString().trim();
    const remoteBranches = execSync(`git branch -r --contains ${headCommit}`, { cwd: rootDir }).toString().trim();
    if (!remoteBranches) {
        throw new Error(`Commit ${headCommit} is not pushed to origin. Push it before releasing.`);
    }
    console.log(`Release tag target commit: ${headCommit}`);

    // 1. Pack Desktop App (app.asar + Portable Zip)
    console.log('\n[1/4] Packing Desktop App files...');
    execSync('node scripts/pack-desktop.js', { cwd: rootDir, stdio: 'inherit' });

    // 2. Build NSIS Windows Installer (BossTracker-Setup.exe)
    console.log('\n[2/4] Building Windows Installer (Setup.exe with Desktop Icon)...');
    execSync('node scripts/build-installer.js', { cwd: rootDir, stdio: 'inherit' });

    const setupPath = path.join(desktopDir, 'dist', 'BossTracker-Setup.exe');
    const zipPath = path.join(desktopDir, 'dist', 'BossTracker-Windows-Portable.zip');

    if (!fs.existsSync(setupPath)) throw new Error(`Setup file missing: ${setupPath}`);
    if (!fs.existsSync(zipPath)) throw new Error(`Portable zip missing: ${zipPath}`);

    const setupStat = fs.statSync(setupPath);
    const zipStat = fs.statSync(zipPath);
    // A real build carries the Electron runtime (about 110 MB). Never publish an app that cannot start.
    const MIN_ASSET_BYTES = 50 * 1024 * 1024;
    if (setupStat.size < MIN_ASSET_BYTES || zipStat.size < MIN_ASSET_BYTES) {
        throw new Error(`Assets are too small (${setupStat.size} / ${zipStat.size} bytes): the Electron runtime is missing. Nothing was published.`);
    }
    console.log(`\nAssets verified:`);
    console.log(`- BossTracker-Setup.exe: ${(setupStat.size / 1024 / 1024).toFixed(2)} MB`);
    console.log(`- BossTracker-Windows-Portable.zip: ${(zipStat.size / 1024 / 1024).toFixed(2)} MB`);

    // 3. GitHub Authentication
    console.log('\n[3/4] Authenticating with GitHub...');
    const credOut = execSync('git credential fill', { input: 'protocol=https\nhost=github.com\n\n' }).toString();
    const token = (credOut.match(/password=(.+)/) || [])[1]?.trim();
    if (!token) {
        throw new Error('Could not retrieve GitHub token from git credential manager.');
    }
    console.log('GitHub authentication successful.');

    // 4. Publish
    console.log(`\n[4/4] Publishing Release ${tagName} on GitHub...`);
    const releaseBody = `## Boss Tracker Windows Desktop ${tagName}

### ไฮไลท์การอัปเดตเวอร์ชันนี้:
- 🎨 **สีชื่อบอส**: แอดมินเปลี่ยนสีกลับเป็นค่าเริ่มต้นแล้ว HUD เปลี่ยนตาม ไม่ค้างสีเก่า
- ⌨️ **ปุ่มลัด**: ถ้าปุ่มที่เลือกมีโปรแกรมอื่นใช้อยู่ แอปจะใช้ปุ่มเดิมต่อ และแสดงปุ่มที่ใช้ได้จริง
- 🔤 **ขนาดตัวอักษร** เริ่มที่ 11px ในเครื่องที่เพิ่งติดตั้ง
- 🔄 **คำสั่งบังคับรีโหลดของแอดมิน** ใช้ได้กับ HUD แล้ว
- 📅 **กิจกรรมที่ปิดการจบอัตโนมัติ** ขึ้น NOW ค้างไว้บน HUD เหมือนหน้าเว็บ
- 🚫 **ไม่แจ้งอัปเดตแอปผิด** เมื่อเว็บออกเวอร์ชันใหม่
- 🗑️ **ถอนการติดตั้ง** ลบเฉพาะไฟล์ของแอป ไฟล์อื่นในโฟลเดอร์เดียวกันยังอยู่
- 🔄 **อัปเดตอัตโนมัติ**: กดอัปเดตครั้งเดียว แอปดาวน์โหลด ติดตั้ง และเปิดใหม่ให้เอง
- 🔐 **ตรวจสอบไฟล์อัปเดต (SHA-256)** ก่อนติดตั้งทุกครั้ง`;

    const release = await publishRelease({
        tagName,
        commit: headCommit,
        body: releaseBody,
        files: [
            { name: 'BossTracker-Setup.exe', path: setupPath, size: setupStat.size },
            { name: 'BossTracker-Windows-Portable.zip', path: zipPath, size: zipStat.size }
        ]
    }, {
        api: (method, urlPath, body) => githubApi(method, urlPath, body, token),
        upload: (releaseId, file) => uploadAsset(releaseId, file.path, file.name, file.size, token)
    });
    console.log('Release published! URL:', release.html_url);

    console.log('\n====================================================');
    console.log('       DESKTOP APP RELEASE COMPLETED SUCCESSFULLY!   ');
    console.log('====================================================');
    console.log('\nDirect Download Links:');
    console.log('1. Windows Installer (Setup with Desktop Icon):');
    console.log('   https://github.com/tinnakornid2/Boss-time/releases/latest/download/BossTracker-Setup.exe');
    console.log('2. Portable Zip:');
    console.log('   https://github.com/tinnakornid2/Boss-time/releases/latest/download/BossTracker-Windows-Portable.zip');
    console.log('\nNote: Vercel website deployment was NOT touched. All live web users unaffected.');
}

async function githubApi(method, urlPath, body, token) {
    const res = await fetch(`https://api.github.com/repos/tinnakornid2/Boss-time/releases${urlPath}`, {
        method,
        headers: { 'User-Agent': 'NodeJS', 'Authorization': `Bearer ${token}`, 'Accept': 'application/vnd.github.v3+json' },
        body: body && JSON.stringify(body)
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${urlPath}: HTTP ${res.status} - ${await res.text()}`);
    return res.status === 204 ? null : res.json();
}

// The release stays a draft until its files are up: the apps and the download links take the
// newest published release, and one without files cannot be installed. A draft left by an upload
// that failed is continued.
async function publishRelease({ tagName, commit, body, files }, { api, upload }) {
    const release = (await api('GET', '?per_page=30')).find(r => r.tag_name === tagName) || await api('POST', '', {
        tag_name: tagName, target_commitish: commit, name: `Boss Tracker Windows Desktop ${tagName}`, body, draft: true
    });
    for (const file of files) {
        const old = release.assets?.find(asset => asset.name === file.name);
        if (old) await api('DELETE', `/assets/${old.id}`);
        console.log(`Uploading ${file.name}...`);
        await upload(release.id, file);
    }
    return api('PATCH', `/${release.id}`, { target_commitish: commit, body, draft: false, make_latest: 'true' });
}

function uploadAsset(releaseId, filePath, assetName, fileSize, token) {
    return new Promise((resolve, reject) => {
        const options = {
            hostname: 'uploads.github.com',
            path: `/repos/tinnakornid2/Boss-time/releases/${releaseId}/assets?name=${encodeURIComponent(assetName)}`,
            method: 'POST',
            headers: {
                'User-Agent': 'NodeJS',
                'Authorization': `Bearer ${token}`,
                'Accept': 'application/vnd.github.v3+json',
                'Content-Type': 'application/octet-stream',
                'Content-Length': fileSize
            }
        };

        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                if (res.statusCode === 201) {
                    try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
                } else {
                    reject(new Error(`Failed to upload ${assetName}: HTTP ${res.statusCode} - ${data}`));
                }
            });
        });

        req.on('error', reject);

        const readStream = fs.createReadStream(filePath);
        let uploaded = 0;
        let lastLoggedMb = 0;

        readStream.on('data', (chunk) => {
            uploaded += chunk.length;
            const currentMb = Math.floor(uploaded / 1024 / 1024);
            if (currentMb >= lastLoggedMb + 10) {
                lastLoggedMb = currentMb;
                const pct = ((uploaded / fileSize) * 100).toFixed(1);
                console.log(`Uploaded ${currentMb} MB / ${(fileSize / 1024 / 1024).toFixed(1)} MB (${pct}%)`);
            }
        });

        readStream.pipe(req);
    });
}

if (require.main === module) {
    main().catch(err => {
        console.error('\nFatal error releasing desktop app:', err.message);
        process.exit(1);
    });
}

module.exports = { main, publishRelease };
