const fs = require('fs');
const path = require('path');

// The NSIS lines that take away what the installer put in $INSTDIR: each file, then each folder
// that is empty afterwards. The user can pick any folder, so other things in it must stay.
function removeInstalledFiles(builtDir) {
    const inFolder = (folder) => fs.readdirSync(path.join(builtDir, folder), { withFileTypes: true }).flatMap(entry => {
        const name = path.win32.join(folder, entry.name);
        return entry.isDirectory() ? [...inFolder(name), `RMDir "$INSTDIR\\${name.replace(/\$/g, '$$$$')}"`] : [`Delete "$INSTDIR\\${name.replace(/\$/g, '$$$$')}"`];
    });
    return [...inFolder(''), 'Delete "$INSTDIR\\Uninstall.exe"', 'RMDir "$INSTDIR"'].join('\n  ');
}

module.exports = { removeInstalledFiles };
