import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'

const ICON_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#F08A43"/>
      <stop offset="100%" stop-color="#D46922"/>
    </linearGradient>
    <filter id="shadow" x="-10%" y="-10%" width="120%" height="120%">
      <feDropShadow dx="0" dy="8" stdDeviation="12" flood-color="#000000" flood-opacity="0.25"/>
    </filter>
  </defs>
  <rect x="24" y="24" width="464" height="464" rx="104" fill="url(#bg)"/>
  <g filter="url(#shadow)" fill="none" stroke="#FFFFFF" stroke-width="26" stroke-linejoin="round" stroke-linecap="round">
    <!-- Outer hexagon / 3D cube -->
    <polygon points="256,104 388,180 388,332 256,408 124,332 124,180" fill="rgba(255,255,255,0.12)"/>
    <polyline points="124,180 256,256 388,180"/>
    <line x1="256" y1="256" x2="256" y2="408"/>
  </g>
  <!-- Print head nozzle accent -->
  <polygon points="228,158 284,158 268,196 256,214 244,196" fill="#FFFFFF"/>
</svg>
`.trim()

/**
 * Encodes multiple PNG buffers into a single Windows .ico file (PNG-compressed entries).
 * Supported natively by Windows Vista+ and Inno Setup.
 */
function buildIcoFromPngs(entries) {
    const count = entries.length
    const headerSize = 6
    const dirEntrySize = 16
    let offset = headerSize + count * dirEntrySize

    const header = Buffer.alloc(headerSize)
    header.writeUInt16LE(0, 0) // reserved
    header.writeUInt16LE(1, 2) // type = 1 (icon)
    header.writeUInt16LE(count, 4)

    const dirBuffers = []
    const imgBuffers = []

    for (const { size, png } of entries) {
        const dir = Buffer.alloc(dirEntrySize)
        dir.writeUInt8(size >= 256 ? 0 : size, 0)
        dir.writeUInt8(size >= 256 ? 0 : size, 1)
        dir.writeUInt8(0, 2) // palette
        dir.writeUInt8(0, 3) // reserved
        dir.writeUInt16LE(1, 4) // color planes
        dir.writeUInt16LE(32, 6) // bits per pixel
        dir.writeUInt32LE(png.length, 8)
        dir.writeUInt32LE(offset, 12)
        dirBuffers.push(dir)
        imgBuffers.push(png)
        offset += png.length
    }

    return Buffer.concat([header, ...dirBuffers, ...imgBuffers])
}

/**
 * Encodes PNG buffers into an Apple .icns container (PNG-wrapped chunks supported since macOS 10.7+).
 */
function buildIcnsFromPngs(generated) {
    const chunkMap = [
        ['icp4', 16],
        ['icp5', 32],
        ['icp6', 64],
        ['ic07', 128],
        ['ic08', 256],
        ['ic09', 512],
        ['ic10', 1024],
        ['ic11', 32],
        ['ic12', 64],
        ['ic13', 256],
        ['ic14', 512],
    ]

    const chunks = []
    let totalSize = 8 // 'icns' + uint32 total length
    for (const [type, size] of chunkMap) {
        const png = generated[size]
        if (!png) continue
        const chunkLen = 8 + png.length
        const header = Buffer.alloc(8)
        header.write(type, 0, 4, 'ascii')
        header.writeUInt32BE(chunkLen, 4)
        chunks.push(header, png)
        totalSize += chunkLen
    }

    const fileHeader = Buffer.alloc(8)
    fileHeader.write('icns', 0, 4, 'ascii')
    fileHeader.writeUInt32BE(totalSize, 4)
    return Buffer.concat([fileHeader, ...chunks])
}

export async function generateIcons(outDir) {
    fs.mkdirSync(outDir, { recursive: true })
    const svgBuf = Buffer.from(ICON_SVG, 'utf8')

    const pngSizes = [16, 32, 48, 64, 128, 256, 512, 1024]
    const generated = {}

    for (const size of pngSizes) {
        const outPath = path.join(outDir, `icon-${size}.png`)
        const buf = await sharp(svgBuf, { density: 300 })
            .resize(size, size)
            .png()
            .toBuffer()
        fs.writeFileSync(outPath, buf)
        generated[size] = buf
    }

    const icoEntries = [16, 32, 48, 64, 128, 256].map((size) => ({
        size,
        png: generated[size],
    }))
    fs.writeFileSync(path.join(outDir, 'icon.ico'), buildIcoFromPngs(icoEntries))
    fs.writeFileSync(path.join(outDir, 'icon.icns'), buildIcnsFromPngs(generated))
    fs.writeFileSync(path.join(outDir, 'icon.png'), generated[256])

    return outDir
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('generate-icons.mjs')) {
    const outDir = process.argv[2] || path.resolve(process.cwd(), 'dist/icons')
    await generateIcons(outDir)
    console.log(`> Generated icons in ${outDir}`)
}
