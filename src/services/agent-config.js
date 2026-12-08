import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function getAgentConfigPath() {
    if (process.env.WEBSLICER_CONFIG_PATH) {
        return process.env.WEBSLICER_CONFIG_PATH
    }
    if (process.env.ARCODE_CONFIG_PATH) {
        return process.env.ARCODE_CONFIG_PATH
    }
    return path.join(os.homedir(), '.webslicer-agent', 'agent-config.json')
}

function getLegacyAgentConfigPath() {
    return path.join(os.homedir(), '.arcode3d', 'agent-config.json')
}

export function readAgentConfig() {
    const filePath = getAgentConfigPath()
    const candidates = [filePath]
    if (!process.env.WEBSLICER_CONFIG_PATH && !process.env.ARCODE_CONFIG_PATH) {
        candidates.push(getLegacyAgentConfigPath())
    }
    for (const candidate of candidates) {
        try {
            if (!fs.existsSync(candidate)) continue
            const raw = fs.readFileSync(candidate, 'utf8')
            const parsed = JSON.parse(raw)
            if (parsed && typeof parsed === 'object') return parsed
        } catch {
            // Try next candidate
        }
    }
    return null
}

export function writeAgentConfig(nextConfig) {
    const filePath = getAgentConfigPath()
    const dir = path.dirname(filePath)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const existing = readAgentConfig() || {}
    const merged = { ...existing, ...nextConfig, updatedAt: new Date().toISOString() }
    fs.writeFileSync(filePath, JSON.stringify(merged, null, 2), { encoding: 'utf8', mode: 0o600 })
    try {
        fs.chmodSync(filePath, 0o600)
    } catch {
        // Ignore chmod errors on Windows
    }
    return merged
}

export function clearAgentAuth() {
    const existing = readAgentConfig()
    if (!existing) return null
    const updated = {
        apiUrl: existing.apiUrl,
        webslicerUrl: existing.webslicerUrl,
        agentKey: '',
        agentId: null,
        agentName: existing.agentName || os.hostname(),
        userEmail: '',
    }
    return writeAgentConfig(updated)
}
