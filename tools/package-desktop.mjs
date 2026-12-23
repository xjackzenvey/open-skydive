// Build on a clean Linux x64 npm ci installation with Electron already installed.
// Default: builds portable open-skydive-linux-x64.tar.gz + .sha256.
// Explicit --appimage: builds Open-Skydive-<version>-x86_64.AppImage + .sha256 (add --tar to build both).
import { execFileSync } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { modelManifest, modelName } from '../desktop/speech.mjs'
import { manifest, root, sha256, stageApp } from './stage-app.mjs'

export const PORTABLE_STEM = 'open-skydive-linux-x64'
export const PORTABLE_ARCHIVE = PORTABLE_STEM + '.tar.gz'

export function appImageFilename(version = manifest.version) {
  return `Open-Skydive-${version}-x86_64.AppImage`
}

export function parsePackageArgs(argv = []) {
  let appimage = false
  let tar = false
  let withVoice = null
  let unknown = null
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--appimage') appimage = true
    else if (arg === '--tar') tar = true
    else if (arg === '--with-voice' || arg.startsWith('--with-voice=')) {
      const value = arg.includes('=') ? arg.slice('--with-voice='.length) : argv[++i]
      if (!value || value.startsWith('--')) throw Error('Missing value for --with-voice')
      withVoice = value
    } else unknown = arg
  }
  if (unknown) throw Error(`Unknown option: ${unknown} (expected --appimage, --tar and/or --with-voice <path>)`)
  if (!appimage && !tar) tar = true
  return withVoice ? { tar, appimage, withVoice } : { tar, appimage }
}

export function renderAppRun() {
  return [
    '#!/bin/sh',
    'set -eu',
    'HERE=$(CDPATH="" cd -- "$(dirname -- "$0")" && pwd)',
    'APP_DIR="$HERE/usr/lib/open-skydive"',
    'export LD_LIBRARY_PATH="$APP_DIR${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"',
    'export PATH="$APP_DIR${PATH:+:$PATH}"',
    'if [ "${1:-}" = "--install-voice" ]; then',
    '  shift',
    '  exec "$APP_DIR/install-voice" "$@"',
    'fi',
    'exec "$APP_DIR/open-skydive" "$@"',
    '',
  ].join('\n')
}

export function renderDesktopEntry(version = manifest.version) {
  return [
    '[Desktop Entry]',
    'Version=1.0',
    'Type=Application',
    'Name=Open Skydive',
    'Comment=Control your desktop with text and voice',
    'Exec=open-skydive %U',
    'Icon=open-skydive',
    'Terminal=false',
    'Categories=Utility;Accessibility;',
    'StartupWMClass=open-skydive',
    `X-AppImage-Version=${version}`,
    '',
  ].join('\n')
}

export function findExecutable(name, env = process.env) {
  const override = name === 'appimagetool' ? env.APPIMAGETOOL?.trim() : ''
  if (override) {
    accessSync(override, constants.X_OK)
    return override
  }
  const pathEnv = env.PATH || ''
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Continue scanning PATH.
    }
  }
  return null
}

export function populateAppDir({ appDir, bundleDir, version = manifest.version, iconPath = join(root, 'assets/icon.png') }) {
  if (!existsSync(iconPath) || !lstatSync(iconPath).isFile()) {
    throw Error('Missing application icon: ' + iconPath)
  }
  const libDir = join(appDir, 'usr/lib/open-skydive')
  mkdirSync(dirname(libDir), { recursive: true })
  cpSync(bundleDir, libDir, { recursive: true, preserveTimestamps: false })

  const appRunPath = join(appDir, 'AppRun')
  writeFileSync(appRunPath, renderAppRun(), { mode: 0o755 })
  chmodSync(appRunPath, 0o755)

  const desktopText = renderDesktopEntry(version)
  for (const dest of [
    join(appDir, 'open-skydive.desktop'),
    join(appDir, 'usr/share/applications/open-skydive.desktop'),
  ]) {
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, desktopText, { mode: 0o644 })
  }

  for (const dest of [
    join(appDir, 'open-skydive.png'),
    join(appDir, '.DirIcon'),
    join(appDir, 'usr/share/icons/hicolor/512x512/apps/open-skydive.png'),
  ]) {
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(iconPath, dest)
    chmodSync(dest, 0o644)
  }
  return { appDir, libDir }
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function verifyAppDir(
  appDir,
  { version = manifest.version, expectedAppFiles = [], expectBundledVoice = false } = {},
) {
  const issues = []
  const checkFile = (rel, { executable = false, png = false } = {}) => {
    const full = join(appDir, rel)
    if (!existsSync(full)) {
      issues.push(`missing file: ${rel}`)
      return null
    }
    const st = statSync(full)
    if (!st.isFile()) {
      issues.push(`not a regular file: ${rel}`)
      return null
    }
    if (executable && process.platform !== 'win32' && (st.mode & 0o111) === 0) {
      issues.push(`not executable: ${rel}`)
    }
    if (png) {
      const head = readFileSync(full).subarray(0, 8)
      if (!head.equals(PNG_MAGIC)) issues.push(`invalid PNG header: ${rel}`)
    }
    return full
  }

  const appRun = checkFile('AppRun', { executable: true })
  if (appRun) {
    const text = readFileSync(appRun, 'utf8')
    if (!text.startsWith('#!/bin/sh\n') || !text.includes('open-skydive')) {
      issues.push('AppRun must start with #!/bin/sh and exec open-skydive')
    }
  }

  for (const desktopRel of ['open-skydive.desktop', 'usr/share/applications/open-skydive.desktop']) {
    const file = checkFile(desktopRel)
    if (file) {
      const text = readFileSync(file, 'utf8')
      for (const line of ['[Desktop Entry]', 'Type=Application', 'Name=Open Skydive', 'Icon=open-skydive', `X-AppImage-Version=${version}`]) {
        if (!text.includes(line)) issues.push(`${desktopRel} missing "${line}"`)
      }
    }
  }

  checkFile('open-skydive.png', { png: true })
  checkFile('.DirIcon', { png: true })
  checkFile('usr/share/icons/hicolor/512x512/apps/open-skydive.png', { png: true })

  checkFile('usr/lib/open-skydive/open-skydive', { executable: true })
  checkFile('usr/lib/open-skydive/install-voice', { executable: true })

  const appRoot = 'usr/lib/open-skydive/resources/app'
  const pkgPath = checkFile(join(appRoot, 'package.json'))
  if (pkgPath) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    if (pkg.version !== version || pkg.main !== 'desktop/main.mjs') {
      issues.push(`staged package.json mismatch (version=${pkg.version}, main=${pkg.main})`)
    }
  }

  for (const required of ['desktop/wayland.mjs', 'desktop/wayland-portal.py', 'desktop/x11.mjs', 'assets/icon.png', ...expectedAppFiles]) {
    checkFile(join(appRoot, required))
  }

  const voiceRel = join('usr/lib/open-skydive/resources/voice', modelName)
  const voiceFull = join(appDir, voiceRel)
  if (expectBundledVoice) {
    checkFile(join(voiceRel, 'tokens.txt'))
    checkFile(join(voiceRel, 'LICENSE-x-asr-model.txt'))
    checkFile(join(voiceRel, 'NOTICE-x-asr-model.txt'))
  }
  if (existsSync(voiceFull)) {
    for (const entry of readdirSync(voiceFull)) {
      if (/\.py$/i.test(entry) || entry === 'test_wavs') {
        issues.push(`unexpected upstream test artifact in bundled voice: ${entry}`)
      }
    }
  }

  if (issues.length) {
    throw Error('AppDir verification failed:\n- ' + issues.join('\n- '))
  }
  return { ok: true }
}

export async function packAppImage({
  appDir,
  outDir = join(root, 'out'),
  version = manifest.version,
  exec = execFileSync,
  env = process.env,
} = {}) {
  const tool = findExecutable('appimagetool', env)
  if (!tool) {
    throw Error('Missing appimagetool (install appimagetool on PATH or set APPIMAGETOOL=/path/to/appimagetool)')
  }
  const filename = appImageFilename(version)
  mkdirSync(outDir, { recursive: true })
  const temporary = mkdtempSync(join(outDir, '.appimage-'))
  try {
    const tempOut = join(temporary, filename)
    exec(tool, ['--no-appstream', appDir, tempOut], {
      env: { ...env, ARCH: 'x86_64' },
      stdio: 'inherit',
    })
    chmodSync(tempOut, 0o755)
    const digest = await sha256(tempOut)
    const checksum = `${digest}  ${filename}\n`
    writeFileSync(tempOut + '.sha256', checksum)
    for (const suffix of ['', '.sha256']) renameSync(tempOut + suffix, join(outDir, filename + suffix))
    return { filename, path: join(outDir, filename), sha256: digest, checksum: checksum.trim() }
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

async function runCli() {
  const { tar, appimage, withVoice } = parsePackageArgs(process.argv.slice(2))
  if (process.platform !== 'linux' || process.arch !== 'x64') throw Error('Build on Linux x64')
  const json = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'))
  const lock = json('package-lock.json').packages
  const dist = 'node_modules/electron/dist'
  const runtime = readFileSync(join(root, dist, 'version'), 'utf8')
    .trim()
    .replace(/^v/, '')
  if (runtime !== manifest.devDependencies.electron || runtime !== lock['node_modules/electron'].version)
    throw Error('Install the pinned Electron distribution first')

  const stage = mkdtempSync(join(tmpdir(), 'skydive-package-'))
  const bundle = join(stage, PORTABLE_STEM)
  const resources = join(bundle, 'resources')
  const app = join(resources, 'app')
  const out = join(root, 'out')

  function copy(file, destination, executable = false) {
    const source = join(root, file)
    if (realpathSync(source) !== source || !lstatSync(source).isFile()) throw Error('Unexpected file: ' + file)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(source, destination)
    chmodSync(destination, executable ? 0o755 : 0o644)
  }

  function smokeTest() {
    // Resolve from the staged tree, away from the project's own node_modules.
    execFileSync(
      join(bundle, 'open-skydive'),
      [
        '--input-type=module',
        '-e',
        `
      import koffi from 'koffi'
      import { createRequire } from 'node:module'
      import { join } from 'node:path'
      import { modelName, resolveVoice } from './desktop/speech.mjs'
      const { OnlineRecognizer } = createRequire(import.meta.url)('sherpa-onnx-node')
      if (![OnlineRecognizer, koffi.load].every(f => typeof f === 'function'))
        throw Error('Missing runtime dependency')
      if (process.env.SKYDIVE_EXPECTED_RESOURCES) {
        const found = resolveVoice({ env: {}, resourcesPath: process.env.SKYDIVE_EXPECTED_RESOURCES })
        const expected = join(process.env.SKYDIVE_EXPECTED_RESOURCES, 'voice', modelName)
        if (!found || found.source !== 'bundled' || found.dir !== expected)
          throw Error('Bundled speech resolution failed')
      }
    `,
      ],
      {
        cwd: app,
        stdio: 'inherit',
        env: {
          PATH: process.env.PATH,
          LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
          ELECTRON_RUN_AS_NODE: '1',
          ...(withVoice && { SKYDIVE_EXPECTED_RESOURCES: resources }),
        },
      },
    )
    // Exercise the end-user launcher without fetching a model or touching the user's cache.
    const home = join(stage, 'mock home')
    const model = join(home, '.cache/open-skydive', modelName)
    mkdirSync(model, { recursive: true })
    for (const [file, [size]] of Object.entries(modelManifest)) {
      writeFileSync(join(model, file), '')
      truncateSync(join(model, file), size)
    }
    // A supplied archive requests a verified import, even when a pack is cached.
    execFileSync(join(bundle, 'install-voice'), [], {
      cwd: home,
      env: { HOME: home, PATH: process.env.PATH, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH, SKYDIVE_VOICE_URL: 'disabled' },
    })
  }

  async function packTar() {
    mkdirSync(out, { recursive: true })
    const temporary = mkdtempSync(join(out, '.pack-'))
    try {
      const path = join(temporary, PORTABLE_ARCHIVE)
      execFileSync(
        'tar',
        [
          '--sort=name',
          '--mtime=@0',
          '--owner=0',
          '--group=0',
          '--numeric-owner',
          '--mode=u+rw,go+r,a+X,go-w,a-s',
          '-czf',
          path,
          '-C',
          stage,
          PORTABLE_STEM,
        ],
        { env: { PATH: process.env.PATH, LC_ALL: 'C' } },
      )
      const checksum = (await sha256(path)) + '  ' + PORTABLE_ARCHIVE + '\n'
      writeFileSync(path + '.sha256', checksum)
      for (const suffix of ['', '.sha256']) renameSync(path + suffix, join(out, PORTABLE_ARCHIVE + suffix))
      console.log(checksum.trim())
    } finally {
      rmSync(temporary, { recursive: true, force: true })
    }
  }

  try {
    copy(dist + '/electron', join(bundle, 'open-skydive'), true)
    for (const binary of ['chrome-sandbox', 'chrome_crashpad_handler'])
      copy(dist + '/' + binary, join(bundle, binary), true)
    for (const file of [
      'LICENSE',
      'LICENSES.chromium.html',
      'chrome_100_percent.pak',
      'chrome_200_percent.pak',
      'icudtl.dat',
      'libffmpeg.so',
      'libvk_swiftshader.so',
      'libvulkan.so.1',
      'resources.pak',
      'snapshot_blob.bin',
      'v8_context_snapshot.bin',
      'version',
      'vk_swiftshader_icd.json',
    ])
      copy(dist + '/' + file, join(bundle, file))
    for (const file of readdirSync(join(root, dist)))
      if (['libEGL.so', 'libGLESv2.so'].includes(file)) copy(join(dist, file), join(bundle, file))
    const locales = join(dist, 'locales')
    for (const file of readdirSync(join(root, locales)))
      if (/^[\w-]+\.pak$/.test(file)) copy(join(locales, file), join(bundle, 'locales', file))
    const stagedFiles = stageApp('linux-x64', app, { withVoice, resourcesDir: resources })
    writeFileSync(
      join(bundle, 'install-voice'),
      `#!/bin/sh
set -eu
dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
export ELECTRON_RUN_AS_NODE=1
exec "$dir/open-skydive" "$dir/resources/app/tools/voice-install.mjs" "$@"
`,
      { mode: 0o755 },
    )
    smokeTest()
    if (tar) await packTar()
    if (appimage) {
      const appDir = join(stage, 'Open-Skydive.AppDir')
      populateAppDir({ appDir, bundleDir: bundle, version: manifest.version })
      verifyAppDir(appDir, {
        version: manifest.version,
        expectedAppFiles: stagedFiles,
        expectBundledVoice: Boolean(withVoice),
      })
      const delivered = await packAppImage({ appDir, outDir: out, version: manifest.version })
      console.log(delivered.checksum)
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

const isMain =
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))

if (isMain) await runCli()
