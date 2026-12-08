import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { generateIcons } from './generate-icons.mjs'
import { stageAppBundle } from './stage-app.mjs'

const ROOT_DIR = path.resolve(import.meta.dirname, '../..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'))
const VERSION = process.env.BUILD_VERSION || pkg.version || '2.0.0'
const ARCH = process.env.BUILD_ARCH || 'x64'

const DIST_DIR = path.join(ROOT_DIR, 'dist')
const RELEASE_DIR = path.join(DIST_DIR, 'release')
const WIN_WORK_DIR = path.join(DIST_DIR, 'windows')
const APP_NAME = 'WebSlicer Agent'
const STAGE_DIR = path.join(WIN_WORK_DIR, APP_NAME)
const ICONS_DIR = path.join(DIST_DIR, 'icons')

fs.mkdirSync(RELEASE_DIR, { recursive: true })
fs.rmSync(WIN_WORK_DIR, { recursive: true, force: true })
fs.mkdirSync(WIN_WORK_DIR, { recursive: true })

await generateIcons(ICONS_DIR)

const installProdDeps = process.env.SKIP_NPM_CI !== 'true'
stageAppBundle({
    stageDir: STAGE_DIR,
    platform: 'win32',
    arch: ARCH,
    installProdDeps,
})

// Compile native windowless launcher EXE using built-in .NET Framework C# compiler
const cscCandidates = [
    path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
]
const cscPath = cscCandidates.find((p) => fs.existsSync(p))
if (!cscPath) {
    throw new Error('Could not find .NET Framework csc.exe to build Windows launcher')
}

const csSource = path.join(import.meta.dirname, 'windows', 'WebSlicerAgentLauncher.cs')
const icoPath = path.join(ICONS_DIR, 'icon.ico')
const exeOut = path.join(STAGE_DIR, `${APP_NAME}.exe`)

execFileSync(
    cscPath,
    [
        '/nologo',
        '/target:winexe',
        '/optimize+',
        `/win32icon:${icoPath}`,
        `/out:${exeOut}`,
        csSource,
    ],
    { stdio: 'inherit' }
)

fs.copyFileSync(icoPath, path.join(STAGE_DIR, 'webslicer-agent.ico'))

// 1. Portable ZIP
const portableZipPath = path.join(RELEASE_DIR, `WebSlicer-Agent-${VERSION}-win-${ARCH}-portable.zip`)
fs.rmSync(portableZipPath, { force: true })
execFileSync(
    'powershell',
    [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Compress-Archive -Path '${STAGE_DIR}' -DestinationPath '${portableZipPath}' -CompressionLevel Optimal`,
    ],
    { stdio: 'inherit' }
)

// 2. Inno Setup Installer (.exe)
const issPath = path.join(WIN_WORK_DIR, 'webslicer-agent.iss')
const setupBaseName = `WebSlicer-Agent-Setup-${VERSION}-win-${ARCH}`
const issContent = `
[Setup]
AppId={{8D6B7E5C-4D3A-4E64-9D48-2F8F3D91C4A1}
AppName=${APP_NAME}
AppVersion=${VERSION}
AppPublisher=WebSlicer
AppPublisherURL=https://slicer.arcode.online
DefaultDirName={localappdata}\\Programs\\${APP_NAME}
DefaultGroupName=${APP_NAME}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir=${RELEASE_DIR}
OutputBaseFilename=${setupBaseName}
SetupIconFile=${icoPath}
UninstallDisplayIcon={app}\\${APP_NAME}.exe
Compression=lzma2/normal
SolidCompression=yes
WizardStyle=modern
AppMutex=Local\\WebSlicerAgentSingleton
CloseApplications=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "brazilianportuguese"; MessagesFile: "compiler:Languages\\BrazilianPortuguese.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "autostart"; Description: "Iniciar o WebSlicer Agent automaticamente com o Windows"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "${STAGE_DIR}\\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\\${APP_NAME}"; Filename: "{app}\\${APP_NAME}.exe"
Name: "{group}\\Monitor de Câmeras (WebSlicer Agent)"; Filename: "http://127.0.0.1:31337/monitor"
Name: "{group}\\Desinstalar ${APP_NAME}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\\${APP_NAME}"; Filename: "{app}\\${APP_NAME}.exe"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\\Microsoft\\Windows\\CurrentVersion\\Run"; ValueType: string; ValueName: "WebSlicerAgent"; ValueData: """{app}\\${APP_NAME}.exe"""; Flags: uninsdeletevalue; Tasks: autostart

[Run]
Filename: "{app}\\${APP_NAME}.exe"; Description: "{cm:LaunchProgram,${APP_NAME}}"; Flags: nowait postinstall skipifsilent

[Code]
procedure StopRunningAgent();
var
  ResultCode: Integer;
begin
  Exec('powershell.exe',
    '-NoProfile -WindowStyle Hidden -Command "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith(''' + ExpandConstant('{app}') + ''', [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopRunningAgent();
  Result := '';
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
    StopRunningAgent();
end;
`.trimStart()

fs.writeFileSync(issPath, issContent, 'utf8')

const isccCandidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Inno Setup 6', 'ISCC.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Inno Setup 6', 'ISCC.exe'),
]
const isccPath = isccCandidates.find((p) => fs.existsSync(p))
if (!isccPath) {
    throw new Error('Inno Setup 6 (ISCC.exe) not found. Install it via: choco install innosetup -y')
}

execFileSync(isccPath, [issPath], { stdio: 'inherit' })

console.log(`> Built Windows artifacts:\n  - ${path.join(RELEASE_DIR, `${setupBaseName}.exe`)}\n  - ${portableZipPath}`)
