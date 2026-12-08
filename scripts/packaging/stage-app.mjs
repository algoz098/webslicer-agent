import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const ROOT_DIR = path.resolve(import.meta.dirname, '../..')

function copyRecursive(src, dest) {
    fs.cpSync(src, dest, { recursive: true, dereference: true })
}

function pruneTrayBinaries(nodeModulesDir, keepPlatform) {
    const trayBinDir = path.join(nodeModulesDir, 'systray2', 'traybin')
    if (!fs.existsSync(trayBinDir)) return

    const keepFile = {
        win32: 'tray_windows_release.exe',
        linux: 'tray_linux_release',
        darwin: 'tray_darwin_release',
    }[keepPlatform]

    for (const entry of fs.readdirSync(trayBinDir)) {
        const full = path.join(trayBinDir, entry)
        if (keepFile && entry !== keepFile) {
            fs.rmSync(full, { recursive: true, force: true })
        } else if (keepPlatform !== 'win32') {
            fs.chmodSync(full, 0o755)
        }
    }
}

function pruneOnnxBinaries(nodeModulesDir, keepPlatform, keepArch = process.arch) {
    const napiRoot = path.join(nodeModulesDir, 'onnxruntime-node', 'bin')
    if (!fs.existsSync(napiRoot)) return

    for (const napiVer of fs.readdirSync(napiRoot)) {
        const verDir = path.join(napiRoot, napiVer)
        if (!fs.statSync(verDir).isDirectory()) continue
        for (const plat of fs.readdirSync(verDir)) {
            const platDir = path.join(verDir, plat)
            if (plat !== keepPlatform) {
                fs.rmSync(platDir, { recursive: true, force: true })
                continue
            }
            if (!fs.statSync(platDir).isDirectory()) continue
            for (const arch of fs.readdirSync(platDir)) {
                if (arch !== keepArch) {
                    fs.rmSync(path.join(platDir, arch), { recursive: true, force: true })
                }
            }
        }
    }
}

export function stageAppBundle({
    stageDir,
    platform = process.platform,
    arch = process.arch,
    installProdDeps = true,
    nodeExecutable = process.execPath,
}) {
    const appDir = path.join(stageDir, 'app')
    const runtimeBinDir = path.join(stageDir, 'runtime', ...(platform === 'win32' ? [] : ['bin']))

    fs.rmSync(stageDir, { recursive: true, force: true })
    fs.mkdirSync(appDir, { recursive: true })
    fs.mkdirSync(runtimeBinDir, { recursive: true })

    // Copy application source, manifests and model weights
    fs.copyFileSync(path.join(ROOT_DIR, 'package.json'), path.join(appDir, 'package.json'))
    if (fs.existsSync(path.join(ROOT_DIR, 'package-lock.json'))) {
        fs.copyFileSync(path.join(ROOT_DIR, 'package-lock.json'), path.join(appDir, 'package-lock.json'))
    }
    copyRecursive(path.join(ROOT_DIR, 'src'), path.join(appDir, 'src'))
    copyRecursive(path.join(ROOT_DIR, 'models'), path.join(appDir, 'models'))

    if (installProdDeps) {
        const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
        execFileSync(npmCmd, ['ci', '--omit=dev', '--ignore-scripts=false'], {
            cwd: appDir,
            stdio: 'inherit',
            shell: process.platform === 'win32',
        })
    } else {
        copyRecursive(path.join(ROOT_DIR, 'node_modules'), path.join(appDir, 'node_modules'))
    }

    pruneTrayBinaries(path.join(appDir, 'node_modules'), platform)
    pruneOnnxBinaries(path.join(appDir, 'node_modules'), platform, arch)

    // Copy Node.js runtime executable
    const nodeFilename = platform === 'win32' ? 'node.exe' : 'node'
    const destNode = path.join(runtimeBinDir, nodeFilename)
    fs.copyFileSync(nodeExecutable, destNode)
    if (platform !== 'win32') {
        fs.chmodSync(destNode, 0o755)
    }

    // Smoke-check runtime imports with bundled Node binary
    execFileSync(
        destNode,
        [
            '--input-type=module',
            '-e',
            "import('express'); import('onnxruntime-node'); import('sharp'); import('systray2'); console.log('Runtime smoke check OK')",
        ],
        { cwd: appDir, stdio: 'inherit' }
    )

    return { appDir, runtimeBinDir, nodePath: destNode }
}
