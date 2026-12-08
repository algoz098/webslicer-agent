import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { generateIcons } from './generate-icons.mjs'
import { stageAppBundle } from './stage-app.mjs'

const ROOT_DIR = path.resolve(import.meta.dirname, '../..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'))
const VERSION = process.env.BUILD_VERSION || pkg.version || '2.0.0'
const ARCH = process.env.BUILD_ARCH || process.arch // arm64 or x64

const DIST_DIR = path.join(ROOT_DIR, 'dist')
const RELEASE_DIR = path.join(DIST_DIR, 'release')
const MAC_WORK_DIR = path.join(DIST_DIR, 'macos')
const APP_NAME = 'WebSlicer Agent'
const APP_BUNDLE = path.join(MAC_WORK_DIR, `${APP_NAME}.app`)
const ICONS_DIR = path.join(DIST_DIR, 'icons')

fs.mkdirSync(RELEASE_DIR, { recursive: true })
fs.rmSync(MAC_WORK_DIR, { recursive: true, force: true })
fs.mkdirSync(MAC_WORK_DIR, { recursive: true })

await generateIcons(ICONS_DIR)

const contentsDir = path.join(APP_BUNDLE, 'Contents')
const macosDir = path.join(contentsDir, 'MacOS')
const resourcesDir = path.join(contentsDir, 'Resources')

// Stage Node runtime + app into Contents/Resources FIRST (stageAppBundle recreates stageDir)
const installProdDeps = process.env.SKIP_NPM_CI !== 'true'
stageAppBundle({
    stageDir: resourcesDir,
    platform: 'darwin',
    arch: ARCH,
    installProdDeps,
})

fs.mkdirSync(macosDir, { recursive: true })
fs.mkdirSync(resourcesDir, { recursive: true })

fs.copyFileSync(path.join(ICONS_DIR, 'icon.icns'), path.join(resourcesDir, 'AppIcon.icns'))

// Write Info.plist (LSUIElement=true runs cleanly in menu bar without Dock clutter)
const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>webslicer-agent</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>online.arcode.webslicer-agent</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`
fs.writeFileSync(path.join(contentsDir, 'Info.plist'), plist, 'utf8')

// Write executable launcher
const launcher = `#!/usr/bin/env bash
set -euo pipefail
CONTENTS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
LOG_DIR="$HOME/Library/Logs/WebSlicer Agent"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/agent.log"

# Keep log bounded (~5 MB)
if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE")" -gt 5242880 ]; then
  mv "$LOG_FILE" "$LOG_FILE.1" || true
fi

cd "$RESOURCES_DIR/app"
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
exec "$RESOURCES_DIR/runtime/bin/node" "$RESOURCES_DIR/app/src/index.js" "$@" >> "$LOG_FILE" 2>&1
`
const launcherPath = path.join(macosDir, 'webslicer-agent')
fs.writeFileSync(launcherPath, launcher, 'utf8')
fs.chmodSync(launcherPath, 0o755)

// Ad-hoc sign the app bundle
try {
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', APP_BUNDLE], { stdio: 'inherit' })
} catch (err) {
    console.warn('> Warning: codesign failed:', err.message)
}

// Create .zip archive
const zipName = `WebSlicer-Agent-${VERSION}-macos-${ARCH}.zip`
const zipPath = path.join(RELEASE_DIR, zipName)
fs.rmSync(zipPath, { force: true })
execFileSync('ditto', ['-c', '-k', '--keepParent', APP_BUNDLE, zipPath], { stdio: 'inherit' })

// Create .dmg installer image with /Applications symlink
const dmgStageDir = path.join(MAC_WORK_DIR, 'dmg-stage')
fs.rmSync(dmgStageDir, { recursive: true, force: true })
fs.mkdirSync(dmgStageDir, { recursive: true })
execFileSync('ditto', [APP_BUNDLE, path.join(dmgStageDir, `${APP_NAME}.app`)], { stdio: 'inherit' })
fs.symlinkSync('/Applications', path.join(dmgStageDir, 'Applications'))

const dmgName = `WebSlicer-Agent-${VERSION}-macos-${ARCH}.dmg`
const dmgPath = path.join(RELEASE_DIR, dmgName)
fs.rmSync(dmgPath, { force: true })
execFileSync(
    'hdiutil',
    [
        'create',
        '-volname',
        APP_NAME,
        '-srcfolder',
        dmgStageDir,
        '-ov',
        '-format',
        'UDZO',
        dmgPath,
    ],
    { stdio: 'inherit' }
)

console.log(`> Built macOS artifacts:\n  - ${dmgPath}\n  - ${zipPath}`)
