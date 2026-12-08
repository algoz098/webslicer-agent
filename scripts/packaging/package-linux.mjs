import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { generateIcons } from './generate-icons.mjs'
import { stageAppBundle } from './stage-app.mjs'

const ROOT_DIR = path.resolve(import.meta.dirname, '../..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'))
const VERSION = process.env.BUILD_VERSION || pkg.version || '2.0.0'
const ARCH = process.env.BUILD_ARCH || (process.arch === 'arm64' ? 'arm64' : 'x64')
const DEB_ARCH = ARCH === 'arm64' ? 'arm64' : 'amd64'

const DIST_DIR = path.join(ROOT_DIR, 'dist')
const RELEASE_DIR = path.join(DIST_DIR, 'release')
const LINUX_WORK_DIR = path.join(DIST_DIR, 'linux')
const STAGE_DIR = path.join(LINUX_WORK_DIR, 'stage')
const ICONS_DIR = path.join(DIST_DIR, 'icons')

fs.mkdirSync(RELEASE_DIR, { recursive: true })
fs.rmSync(LINUX_WORK_DIR, { recursive: true, force: true })
fs.mkdirSync(LINUX_WORK_DIR, { recursive: true })

await generateIcons(ICONS_DIR)

const installProdDeps = process.env.SKIP_NPM_CI !== 'true'
stageAppBundle({
    stageDir: STAGE_DIR,
    platform: 'linux',
    arch: ARCH,
    installProdDeps,
})

const DESKTOP_ENTRY = `[Desktop Entry]
Type=Application
Name=WebSlicer Agent
Comment=Local 3D printer bridge, system tray & AI print failure monitor
Exec=webslicer-agent
Icon=webslicer-agent
Terminal=false
Categories=Utility;Graphics;3DGraphics;
StartupNotify=false
`

// 1. Build .tar.gz portable desktop archive
const tarRootName = `WebSlicer-Agent-${VERSION}-linux-${ARCH}`
const tarStageDir = path.join(LINUX_WORK_DIR, tarRootName)
fs.mkdirSync(tarStageDir, { recursive: true })
fs.cpSync(STAGE_DIR, tarStageDir, { recursive: true })
fs.copyFileSync(path.join(ICONS_DIR, 'icon-256.png'), path.join(tarStageDir, 'webslicer-agent.png'))

const portableLauncher = `#!/usr/bin/env bash
set -euo pipefail
BASE_DIR="$(cd "$(dirname "$0")" && pwd)"
LOG_DIR="\${XDG_STATE_HOME:-$HOME/.local/state}/webslicer-agent"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/agent.log"
cd "$BASE_DIR/app"
exec "$BASE_DIR/runtime/bin/node" "$BASE_DIR/app/src/index.js" "$@" >> "$LOG_FILE" 2>&1
`
const portableLauncherPath = path.join(tarStageDir, 'webslicer-agent')
fs.writeFileSync(portableLauncherPath, portableLauncher, 'utf8')
fs.chmodSync(portableLauncherPath, 0o755)

const installDesktopScript = `#!/usr/bin/env bash
set -euo pipefail
BASE_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$HOME/.local/share/applications"
ICON_DIR="$HOME/.local/share/icons/hicolor/256x256/apps"
mkdir -p "$APP_DIR" "$ICON_DIR"
cp "$BASE_DIR/webslicer-agent.png" "$ICON_DIR/webslicer-agent.png"
cat > "$APP_DIR/webslicer-agent.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=WebSlicer Agent
Comment=Local 3D printer bridge, system tray & AI print failure monitor
Exec="$BASE_DIR/webslicer-agent"
Icon=webslicer-agent
Terminal=false
Categories=Utility;Graphics;3DGraphics;
StartupNotify=false
EOF
chmod +x "$APP_DIR/webslicer-agent.desktop"
echo "Installed desktop launcher to $APP_DIR/webslicer-agent.desktop"
`
const installDesktopPath = path.join(tarStageDir, 'install-desktop.sh')
fs.writeFileSync(installDesktopPath, installDesktopScript, 'utf8')
fs.chmodSync(installDesktopPath, 0o755)

const tarPath = path.join(RELEASE_DIR, `${tarRootName}.tar.gz`)
fs.rmSync(tarPath, { force: true })
execFileSync('tar', ['-czf', tarPath, '-C', LINUX_WORK_DIR, tarRootName], { stdio: 'inherit' })

// 2. Build .deb package
const debDir = path.join(LINUX_WORK_DIR, 'deb')
const debControlDir = path.join(debDir, 'DEBIAN')
const debOptDir = path.join(debDir, 'opt', 'webslicer-agent')
const debBinDir = path.join(debDir, 'usr', 'bin')
const debAppsDir = path.join(debDir, 'usr', 'share', 'applications')
const debIconsDir = path.join(debDir, 'usr', 'share', 'icons', 'hicolor', '256x256', 'apps')

fs.mkdirSync(debControlDir, { recursive: true })
fs.mkdirSync(debOptDir, { recursive: true })
fs.mkdirSync(debBinDir, { recursive: true })
fs.mkdirSync(debAppsDir, { recursive: true })
fs.mkdirSync(debIconsDir, { recursive: true })

fs.cpSync(STAGE_DIR, debOptDir, { recursive: true })

const debBinWrapper = `#!/usr/bin/env bash
set -euo pipefail
LOG_DIR="\${XDG_STATE_HOME:-$HOME/.local/state}/webslicer-agent"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/agent.log"
cd /opt/webslicer-agent/app
exec /opt/webslicer-agent/runtime/bin/node /opt/webslicer-agent/app/src/index.js "$@" >> "$LOG_FILE" 2>&1
`
const debBinPath = path.join(debBinDir, 'webslicer-agent')
fs.writeFileSync(debBinPath, debBinWrapper, 'utf8')
fs.chmodSync(debBinPath, 0o755)

fs.writeFileSync(path.join(debAppsDir, 'webslicer-agent.desktop'), DESKTOP_ENTRY, 'utf8')
fs.copyFileSync(path.join(ICONS_DIR, 'icon-256.png'), path.join(debIconsDir, 'webslicer-agent.png'))

const controlContent = `Package: webslicer-agent
Version: ${VERSION}
Section: utils
Priority: optional
Architecture: ${DEB_ARCH}
Maintainer: WebSlicer <support@arcode.online>
Depends: libayatana-appindicator3-1 | libappindicator3-1, libgtk-3-0
Description: WebSlicer Agent desktop bridge and AI print monitor
 Local 3D printer bridge, system tray controller and ONNX print failure monitor
 for WebSlicer.
`
fs.writeFileSync(path.join(debControlDir, 'control'), controlContent, 'utf8')

const debOutPath = path.join(RELEASE_DIR, `webslicer-agent_${VERSION}_${DEB_ARCH}.deb`)
fs.rmSync(debOutPath, { force: true })
execFileSync('dpkg-deb', ['--build', '--root-owner-group', debDir, debOutPath], { stdio: 'inherit' })

// 3. Build .AppImage if appimagetool is available
const appImageTool = process.env.APPIMAGETOOL_PATH || 'appimagetool'
let hasAppImageTool = false
try {
    execFileSync('which', [appImageTool], { stdio: 'ignore' })
    hasAppImageTool = true
} catch {
    hasAppImageTool = fs.existsSync(appImageTool)
}

if (hasAppImageTool) {
    const appDir = path.join(LINUX_WORK_DIR, 'WebSlicer-Agent.AppDir')
    const appDirLib = path.join(appDir, 'usr', 'lib', 'webslicer-agent')
    fs.mkdirSync(appDirLib, { recursive: true })
    fs.cpSync(STAGE_DIR, appDirLib, { recursive: true })

    const appRun = `#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
LOG_DIR="\${XDG_STATE_HOME:-$HOME/.local/state}/webslicer-agent"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/agent.log"
cd "$HERE/usr/lib/webslicer-agent/app"
exec "$HERE/usr/lib/webslicer-agent/runtime/bin/node" "$HERE/usr/lib/webslicer-agent/app/src/index.js" "$@" >> "$LOG_FILE" 2>&1
`
    const appRunPath = path.join(appDir, 'AppRun')
    fs.writeFileSync(appRunPath, appRun, 'utf8')
    fs.chmodSync(appRunPath, 0o755)

    fs.writeFileSync(path.join(appDir, 'webslicer-agent.desktop'), DESKTOP_ENTRY, 'utf8')
    fs.copyFileSync(path.join(ICONS_DIR, 'icon-256.png'), path.join(appDir, 'webslicer-agent.png'))
    fs.copyFileSync(path.join(ICONS_DIR, 'icon-256.png'), path.join(appDir, '.DirIcon'))

    const appImageOut = path.join(RELEASE_DIR, `WebSlicer-Agent-${VERSION}-linux-${ARCH}.AppImage`)
    fs.rmSync(appImageOut, { force: true })
    execFileSync(appImageTool, [appDir, appImageOut], {
        stdio: 'inherit',
        env: {
            ...process.env,
            APPIMAGE_EXTRACT_AND_RUN: '1',
            ARCH: ARCH === 'arm64' ? 'aarch64' : 'x86_64',
        },
    })
    console.log(`> Built Linux AppImage: ${appImageOut}`)
} else {
    console.log('> Skipping .AppImage (appimagetool not found)')
}

console.log(`> Built Linux artifacts:\n  - ${debOutPath}\n  - ${tarPath}`)
