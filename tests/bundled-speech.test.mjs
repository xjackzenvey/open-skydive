import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Speech,
  bundledVoiceDirs,
  defaultModel,
  modelFiles,
  modelManifest,
  modelName,
  resolveVoice,
  resolveVoiceDir,
} from '../desktop/speech.mjs'
import { loadConfig } from '../desktop/config.mjs'
import { runDoctor } from '../desktop/doctor.mjs'
import { collectBundledVoiceFiles, root } from '../tools/stage-app.mjs'
import { parseBuildArgs } from '../tools/build-installers.mjs'
import { parsePackageArgs } from '../tools/package-desktop.mjs'
import { buildReleaseManifest, releaseAssetNames } from '../tools/release-manifest.mjs'

function writeMockModel(dir) {
  mkdirSync(dir, { recursive: true })
  // Sparse files exercise startup metadata checks without loading the model.
  for (const [file, [size]] of Object.entries(modelManifest)) {
    writeFileSync(join(dir, file), '')
    truncateSync(join(dir, file), size)
  }
  return dir
}

const hexSha = (buf) => createHash('sha256').update(buf).digest('hex')

test('resolveVoice enforces strict SKYDIVE_ASR_DIR > user cache > bundled priority and falls back from corrupt cache', () => {
  const temp = mkdtempSync(join(tmpdir(), 'skydive-bundled-priority-'))
  try {
    const envDir = writeMockModel(join(temp, 'env-asr'))
    const homeDir = join(temp, 'home')
    const cacheModel = writeMockModel(join(homeDir, '.cache', 'open-skydive', modelName))
    const resourcesPath = join(temp, 'resources')
    const bundledModel = writeMockModel(join(resourcesPath, 'voice', modelName))
    const appRoot = join(temp, 'app-root')
    const appBundledModel = writeMockModel(join(appRoot, 'resources', 'voice', modelName))

    // 1. SKYDIVE_ASR_DIR has highest priority over both user cache and bundled voice.
    const fromEnv = resolveVoice({
      env: { HOME: homeDir, SKYDIVE_ASR_DIR: envDir },
      resourcesPath,
      appRoot,
    })
    assert.equal(fromEnv?.source, 'env')
    assert.equal(fromEnv?.dir, envDir)

    // 2. Explicit broken SKYDIVE_ASR_DIR must fail closed rather than silently masking misconfiguration.
    const brokenEnv = resolveVoice({
      env: { HOME: homeDir, SKYDIVE_ASR_DIR: join(temp, 'missing-env-asr') },
      resourcesPath,
      appRoot,
    })
    assert.equal(brokenEnv, null)

    // 3. Valid user cache wins over bundled voice when SKYDIVE_ASR_DIR is unset.
    const fromCache = resolveVoice({
      env: { HOME: homeDir },
      resourcesPath,
      appRoot,
    })
    assert.equal(fromCache?.source, 'cache')
    assert.equal(fromCache?.dir, cacheModel)
    writeFileSync(join(cacheModel, 'encoder-old.onnx'), '')
    assert.deepEqual(resolveVoice(fromCache.dir)?.files, fromCache.files)

    // 4. Corrupt user cache (zero-byte, missing file, non-directory, or symlink) falls back to bundled voice without throwing.
    const damages = [
      () => writeFileSync(join(cacheModel, 'tokens.txt'), ''),
      () => writeFileSync(join(cacheModel, 'decoder.onnx'), 'x'),
      () => rmSync(join(cacheModel, 'bpe.model')),
      () => rmSync(join(cacheModel, 'joiner.int8.onnx'), { force: true }),
      () => {
        rmSync(cacheModel, { recursive: true, force: true })
        writeFileSync(cacheModel, 'not-a-dir')
      },
      () => {
        rmSync(cacheModel, { recursive: true, force: true })
        writeMockModel(cacheModel)
        rmSync(join(cacheModel, 'encoder.int8.onnx'))
        symlinkSync(join(envDir, 'encoder.int8.onnx'), join(cacheModel, 'encoder.int8.onnx'))
      },
    ]
    for (const corrupt of damages) {
      rmSync(cacheModel, { recursive: true, force: true })
      writeMockModel(cacheModel)
      corrupt()
      const fallback = resolveVoice({ env: { HOME: homeDir }, resourcesPath, appRoot })
      assert.equal(fallback?.source, 'bundled')
      assert.equal(fallback?.dir, bundledModel)
    }

    // 5. Missing user cache hits process.resourcesPath/voice/<modelName> first, then app-level resources/voice/<modelName>.
    rmSync(join(homeDir, '.cache'), { recursive: true, force: true })
    assert.equal(resolveVoiceDir({ env: { HOME: homeDir }, resourcesPath, appRoot }), bundledModel)
    assert.equal(resolveVoiceDir({ env: { HOME: homeDir }, resourcesPath: join(temp, 'empty-res'), appRoot }), appBundledModel)

    // 6. Packaged <resources>/app sibling lookup works even when process.resourcesPath is absent (e.g. ELECTRON_RUN_AS_NODE=1).
    const packagedAppRoot = join(resourcesPath, 'app')
    mkdirSync(packagedAppRoot, { recursive: true })
    const sibling = resolveVoice({ env: { HOME: homeDir }, resourcesPath: '', appRoot: packagedAppRoot })
    assert.equal(sibling?.source, 'bundled')
    assert.equal(sibling?.dir, bundledModel)

    // 7. No cache and no bundled voice resolves cleanly to null.
    assert.equal(resolveVoice({ env: { HOME: homeDir }, resourcesPath: '', appRoot: join(temp, 'no-voice-app') }), null)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('only an explicit model override may follow a directory link', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'skydive-voice-link-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const resourcesPath = join(root, 'resources')
  const bundled = writeMockModel(join(resourcesPath, 'voice', modelName))
  const custom = writeMockModel(join(root, 'custom'))
  const link = join(root, '.cache', 'open-skydive', modelName)
  mkdirSync(join(root, '.cache', 'open-skydive'), { recursive: true })
  symlinkSync(custom, link, process.platform === 'win32' ? 'junction' : 'dir')
  const env = { HOME: root }
  assert.equal(resolveVoice({ env, resourcesPath }).dir, bundled)
  env.SKYDIVE_ASR_DIR = link
  const resolved = resolveVoice({ env, resourcesPath })
  assert.equal(resolved.source, 'env')
  assert.equal(resolved.dir, realpathSync(custom))
  assert.equal(modelFiles(link), undefined)
  rmSync(custom, { recursive: true })
  assert.equal(resolveVoice({ env, resourcesPath }), null)
})

test('unreadable cache falls back to the bundle without breaking boot or doctor', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'skydive-voice-permissions-'))
  const cache = writeMockModel(join(root, '.cache', 'open-skydive', modelName))
  const resourcesPath = join(root, 'resources')
  const bundled = writeMockModel(join(resourcesPath, 'voice', modelName))
  t.after(() => {
    chmodSync(cache, 0o700)
    rmSync(root, { recursive: true, force: true })
  })
  const env = { HOME: root }
  chmodSync(cache, 0)
  assert.equal(resolveVoice({ env, resourcesPath }).dir, bundled)
  assert.equal(resolveVoice({ env, resourcesPath: '', appRoot: '' }), null)
  assert.equal(resolveVoice({ env, resourcesPath, voicePath: cache }), null)
  const report = await runDoctor({ env, resourcesPath, exec: async () => ({ stdout: '' }), checkTts: async () => ({ available: false }) })
  assert.match(report.checks.find((item) => item.id === 'speech').detail, /bundled/)
  chmodSync(cache, 0o700)
  chmodSync(join(cache, 'tokens.txt'), 0)
  assert.equal(resolveVoice({ env, resourcesPath }).dir, bundled)
})

test('cross-platform packaged resource paths map consistently to resources/voice/<modelName>', () => {
  const temp = mkdtempSync(join(tmpdir(), 'skydive-bundled-platforms-'))
  try {
    const layouts = [
      { label: 'macOS .app/.dmg/.pkg', resourcesPath: join(temp, 'Open Skydive.app', 'Contents', 'Resources') },
      { label: 'Windows NSIS', resourcesPath: join(temp, 'Open Skydive', 'resources') },
      { label: 'Linux .deb', resourcesPath: join(temp, 'opt', 'open-skydive', 'resources') },
      { label: 'Linux .tar.gz', resourcesPath: join(temp, 'open-skydive-linux-x64', 'resources') },
      { label: 'Linux .AppImage', resourcesPath: join(temp, 'Open-Skydive.AppDir', 'usr', 'lib', 'open-skydive', 'resources') },
    ]
    const emptyHome = join(temp, 'fresh-home')
    mkdirSync(emptyHome, { recursive: true })

    for (const { label, resourcesPath } of layouts) {
      const expectedDir = writeMockModel(join(resourcesPath, 'voice', modelName))
      const candidates = bundledVoiceDirs({ resourcesPath, appRoot: '' })
      assert.equal(candidates[0], expectedDir, `${label} bundled candidate mismatch`)
      const resolved = resolveVoice({ env: { HOME: emptyHome }, resourcesPath, appRoot: '' })
      assert.equal(resolved?.source, 'bundled', `${label} should resolve bundled source`)
      assert.equal(resolved?.dir, expectedDir, `${label} should resolve bundled directory`)
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('runDoctor reports bundled speech ready with empty HOME cache and warns in no-voice builds', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'skydive-doctor-bundled-'))
  try {
    const emptyHome = join(temp, 'home')
    mkdirSync(emptyHome, { recursive: true })
    const resourcesPath = join(temp, 'resources')
    writeMockModel(join(resourcesPath, 'voice', modelName))

    const bundledReport = await runDoctor({
      platform: 'linux',
      nodeVersion: '22.14.0',
      env: { HOME: emptyHome, DISPLAY: ':0' },
      config: loadConfig('/missing', {}),
      exec: async () => ({ stdout: 'eng\n' }),
      resourcesPath,
      appRoot: '',
    })
    const bundledSpeech = bundledReport.checks.find((c) => c.id === 'speech')
    assert.equal(bundledSpeech.status, 'ok')
    assert.match(bundledSpeech.detail, /bundled/)
    assert.equal(bundledSpeech.fix, '')

    const lightReport = await runDoctor({
      platform: 'linux',
      nodeVersion: '22.14.0',
      env: { HOME: emptyHome, DISPLAY: ':0' },
      config: loadConfig('/missing', {}),
      exec: async () => ({ stdout: 'eng\n' }),
      resourcesPath: join(temp, 'no-voice'),
      appRoot: '',
    })
    const lightSpeech = lightReport.checks.find((c) => c.id === 'speech')
    assert.equal(lightSpeech.status, 'warn')
    assert.match(lightSpeech.fix, /voice:install/)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('upgrade from v0.6.2 to v0.6.3 hits bundled voice offline while preserving existing user cache and preferences', () => {
  const temp = mkdtempSync(join(tmpdir(), 'skydive-upgrade-voice-'))
  try {
    const homeDir = join(temp, 'home')
    const userData = join(temp, 'userData')
    const installDir = join(temp, 'install')
    const resources = join(installDir, 'resources')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(userData, { recursive: true })
    mkdirSync(resources, { recursive: true })
    writeFileSync(join(userData, 'updater.json'), JSON.stringify({ autoCheck: true, lastCheckedAt: 12345 }) + '\n')

    // v0.6.2 (no bundled voice, no user cache): voice is unavailable.
    assert.equal(resolveVoice({ env: { HOME: homeDir }, resourcesPath: resources, appRoot: '' }), null)

    // Upgrade to v0.6.3 (installs bundled resources/voice/<modelName>): immediately ready offline.
    const bundledDir = writeMockModel(join(resources, 'voice', modelName))
    const afterUpgrade = resolveVoice({ env: { HOME: homeDir }, resourcesPath: resources, appRoot: '' })
    assert.equal(afterUpgrade?.source, 'bundled')
    assert.equal(afterUpgrade?.dir, bundledDir)
    assert.deepEqual(JSON.parse(readFileSync(join(userData, 'updater.json'), 'utf8')), {
      autoCheck: true,
      lastCheckedAt: 12345,
    })

    // If the user previously installed a valid cache in v0.6.2, v0.6.3 preserves and prefers it.
    const userCacheDir = writeMockModel(join(homeDir, '.cache', 'open-skydive', modelName))
    const withCache = resolveVoice({ env: { HOME: homeDir }, resourcesPath: resources, appRoot: '' })
    assert.equal(withCache?.source, 'cache')
    assert.equal(withCache?.dir, userCacheDir)

    // Deleting or damaging user cache falls back cleanly to bundled voice.
    rmSync(join(userCacheDir, 'decoder.onnx'))
    const fallback = resolveVoice({ env: { HOME: homeDir }, resourcesPath: resources, appRoot: '' })
    assert.equal(fallback?.source, 'bundled')
    assert.equal(fallback?.dir, bundledDir)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('CLI flags and release manifest stay consistent with canonical filenames for v0.6.3 bundled builds', async () => {
  const signed = parseBuildArgs(['darwin-arm64', '--sign', '--with-voice', '/tmp/voice'])
  assert.equal(signed.sign, true)
  assert.equal(signed.withVoice, '/tmp/voice')
  assert.throws(() => parseBuildArgs(['linux-x64', '--sign']), /requires darwin-arm64/)
  assert.throws(() => parseBuildArgs(['darwin-arm64']), /Electron ZIP/)
  assert.deepEqual(parseBuildArgs(['darwin-arm64', '/tmp/electron.zip', '--check', '--with-voice', '/tmp/voice']), {
    target: 'darwin-arm64',
    input: '/tmp/electron.zip',
    sign: false,
    check: true,
    withVoice: '/tmp/voice',
  })
  assert.deepEqual(parseBuildArgs(['linux-x64', '/tmp/electron.zip', '--with-voice=/tmp/voice.tar.bz2']), {
    target: 'linux-x64',
    input: '/tmp/electron.zip',
    sign: false,
    check: false,
    withVoice: '/tmp/voice.tar.bz2',
  })
  assert.throws(() => parseBuildArgs(['linux-x64', '/tmp/electron.zip', '--with-voice']), /Missing value/)
  assert.throws(() => parseBuildArgs(['linux-x64', '/tmp/electron.zip', '--unknown']), /Unknown option/)

  assert.deepEqual(parsePackageArgs(['--with-voice', '/tmp/voice']), {
    tar: true,
    appimage: false,
    withVoice: '/tmp/voice',
  })
  assert.deepEqual(parsePackageArgs(['--appimage', '--with-voice=/tmp/voice.tar.bz2']), {
    tar: false,
    appimage: true,
    withVoice: '/tmp/voice.tar.bz2',
  })
  assert.throws(() => parsePackageArgs(['--with-voice']), /Missing value/)

  // Verify release-manifest.mjs produces one canonical target per platform for v0.6.3.
  const dir = mkdtempSync(join(tmpdir(), 'skydive-release-063-'))
  try {
    const names = releaseAssetNames('0.6.3')
    assert.deepEqual(names, {
      'darwin-arm64-dmg': 'Open-Skydive-0.6.3-mac-arm64.dmg',
      'darwin-arm64-pkg': 'Open-Skydive-0.6.3-mac-arm64.pkg',
      'win32-x64-exe': 'Open-Skydive-0.6.3-windows-x64.exe',
      'linux-x64-deb': 'open-skydive_0.6.3_amd64.deb',
      'linux-x64-tar': 'open-skydive-linux-x64.tar.gz',
    })
    for (const [key, name] of Object.entries(names)) {
      const content = `bundled-0.6.3-${key}`
      writeFileSync(join(dir, name), content)
      writeFileSync(join(dir, name + '.sha256'), `${hexSha(content)}  ${name}\n`)
    }
    const latest = await buildReleaseManifest({ dir, version: '0.6.3' })
    assert.equal(latest.version, '0.6.3')
    assert.equal(Object.keys(latest.assets).length, 5)
    const sums = readFileSync(join(dir, 'SHA256SUMS.txt'), 'utf8')
    for (const name of Object.values(names)) {
      assert.ok(sums.includes(`${latest.assets[Object.keys(names).find((k) => names[k] === name)].sha256}  ${name}`))
    }
    const cask = readFileSync(join(dir, 'open-skydive.rb'), 'utf8')
    assert.match(cask, /version "0\.6\.3"/)
    assert.match(cask, new RegExp(`sha256 "${latest.assets['darwin-arm64-dmg'].sha256}"`))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fresh install with empty HOME recognizes real Mandarin/English speech offline from bundled resources/voice', (t) => {
  const localModel = modelFiles(defaultModel)
  const sampleWav = join(defaultModel, 'test_wavs', '0.wav')
  if (!localModel || !existsSync(sampleWav)) {
    t.skip('Real speech model or test WAV not present in local cache')
    return
  }

  const temp = mkdtempSync(join(tmpdir(), 'skydive-real-bundled-asr-'))
  try {
    const isolatedHome = join(temp, 'isolated-home')
    mkdirSync(isolatedHome, { recursive: true })
    const resourcesPath = join(temp, 'Contents', 'Resources')
    const bundledDir = join(resourcesPath, 'voice', modelName)
    mkdirSync(bundledDir, { recursive: true })

    // Bundle ONLY the allowlisted inference files + licenses (no test_onnx.py or test_wavs).
    for (const entry of collectBundledVoiceFiles(defaultModel)) {
      copyFileSync(entry.source, join(bundledDir, entry.name))
    }
    copyFileSync(join(root, 'docs', 'licenses', 'x-asr-notice.txt'), join(bundledDir, 'NOTICE-x-asr-model.txt'))
    copyFileSync(join(root, 'tools', 'licenses', 'Apache-2.0.txt'), join(bundledDir, 'LICENSE-x-asr-model.txt'))
    assert.equal(existsSync(join(bundledDir, 'test_onnx.py')), false)
    assert.equal(existsSync(join(bundledDir, 'test_wavs')), false)
    // The worker receives only the directory and must keep the selected model.
    writeFileSync(join(bundledDir, 'encoder-old.onnx'), '')

    // Run recognition in a clean subprocess whose HOME has NO ~/.cache/open-skydive.
    const script = `
      import { readFileSync } from 'node:fs'
      import { Speech, resolveVoice } from './desktop/speech.mjs'
      const resolved = resolveVoice({ resourcesPath: process.env.TEST_RESOURCES, appRoot: '' })
      if (!resolved || resolved.source !== 'bundled') throw Error('Expected bundled voice, got: ' + JSON.stringify(resolved))
      const buf = readFileSync(process.env.TEST_WAV)
      let offset = 12
      let dataOffset = 44
      let dataSize = buf.length - 44
      while (offset + 8 <= buf.length) {
        const id = buf.toString('ascii', offset, offset + 4)
        const size = buf.readUInt32LE(offset + 4)
        if (id === 'data') { dataOffset = offset + 8; dataSize = size; break }
        offset += 8 + size + (size % 2)
      }
      const count = Math.floor(Math.min(dataSize, buf.length - dataOffset) / 2)
      const pcm = new Float32Array(count)
      for (let i = 0; i < count; i++) pcm[i] = buf.readInt16LE(dataOffset + i * 2) / 32768
      const transcripts = []
      const speech = new Speech(resolved.dir, (text, final) => { if (final && text) transcripts.push(text) }, 'normal')
      for (let i = 0; i < pcm.length; i += 3200) speech.push(pcm.subarray(i, Math.min(i + 3200, pcm.length)))
      speech.drain()
      console.log(JSON.stringify({ source: resolved.source, dir: resolved.dir, transcripts }))
    `
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        TEST_RESOURCES: resourcesPath,
        TEST_WAV: sampleWav,
      },
      timeout: 90000,
    })
    assert.equal(run.status, 0, `Bundled ASR subprocess failed: ${run.stderr}`)
    const parsed = JSON.parse(run.stdout.trim())
    assert.equal(parsed.source, 'bundled')
    assert.equal(parsed.dir, bundledDir)
    assert.ok(Array.isArray(parsed.transcripts) && parsed.transcripts.join(' ').trim().length > 0, 'Expected non-empty offline transcript')
    assert.equal(existsSync(join(isolatedHome, '.cache', 'open-skydive')), false, 'Must not create or require ~/.cache/open-skydive')
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('Speech constructor rejects missing model directory clearly', () => {
  const temp = mkdtempSync(join(tmpdir(), 'skydive-speech-missing-'))
  try {
    assert.throws(() => new Speech(join(temp, 'absent'), () => {}), /缺少本地语音包/)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
