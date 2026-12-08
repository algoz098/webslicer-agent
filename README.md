# WebSlicer Agent

Desktop agent and local 3D printer bridge for **WebSlicer** — providing system tray controls, OAuth browser login, LAN/Cloud printer connectivity (Bambu Lab, Creality K1/K2, Anycubic, Moonraker/Klipper), camera streaming/snapshots, filament management, and local ONNX AI print-failure (spaghetti) detection.

## Downloads

Pre-built desktop packages for **Windows**, **Linux (Desktop)**, and **macOS** are published on the [**GitHub Releases**](../../releases/latest) page:

| Platform | Package | Notes |
| --- | --- | --- |
| **Windows (x64)** | `WebSlicer-Agent-Setup-<version>-win-x64.exe` | Windows installer (Start Menu, optional autostart) |
| **Windows (x64)** | `WebSlicer-Agent-<version>-win-x64-portable.zip` | Portable ZIP bundle (`WebSlicer Agent.exe`) |
| **Linux Desktop (x64)** | `webslicer-agent_<version>_amd64.deb` | Debian / Ubuntu / Pop!_OS / Mint package |
| **Linux Desktop (x64)** | `WebSlicer-Agent-<version>-linux-x64.AppImage` | Portable AppImage for any desktop distro |
| **Linux Desktop (x64)** | `WebSlicer-Agent-<version>-linux-x64.tar.gz` | Archive with `install-desktop.sh` launcher |
| **macOS (Apple Silicon)** | `WebSlicer-Agent-<version>-macos-arm64.dmg` / `.zip` | M1/M2/M3/M4 Macs |

> **macOS note:** Release builds are currently ad-hoc signed. If macOS Gatekeeper blocks the app on first launch, run:
> ```bash
> xattr -cr "/Applications/WebSlicer Agent.app"
> ```

## Local Development

Requirements: **Node.js 22+**

```bash
npm ci
npm start        # Start agent with system tray
npm run headless # Start without system tray
npm test         # Run test suite
```

### Local Packaging

```bash
npm run package:macos    # macOS (.app, .dmg, .zip)
npm run package:windows  # Windows (.exe setup & portable .zip)
npm run package:linux    # Linux (.deb, .AppImage, .tar.gz)
```

### Release Workflow

Pushing a version tag (`v*`, e.g. `git tag v2.0.0 && git push origin v2.0.0`) or manually triggering **Build & Release WebSlicer Agent** in GitHub Actions builds all Windows, Linux, and macOS packages and publishes them to GitHub Releases.

## Configuration

Configuration is stored in `~/.webslicer-agent/agent-config.json` (with automatic fallback to legacy `~/.arcode3d/agent-config.json`).

Supported environment variables:
- `WEBSLICER_API_URL` / `ARCODE_API_URL`
- `WEBSLICER_URL` / `ARCODE_WEBSLICER_URL`
- `WEBSLICER_AGENT_KEY` / `ARCODE_AGENT_KEY`
- `WEBSLICER_CONFIG_PATH` / `ARCODE_CONFIG_PATH`
- `WEBSLICER_FILAMENTS_PATH` / `ARCODE_FILAMENTS_PATH`
- `PORT` (default: `31337`)
- `HEADLESS=true`
