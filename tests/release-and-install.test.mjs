import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { root } from '../tools/stage-app.mjs'
import { buildReleaseManifest, releaseAssetNames, renderHomebrewCask } from '../tools/release-manifest.mjs'

const hexSha = (buf) => createHash('sha256').update(buf).digest('hex')
const runFile = promisify(execFile)

test('buildReleaseManifest generates latest.json, SHA256SUMS.txt and Homebrew cask and detects tampered sidecars', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-release-manifest-'))
  try {
    const names = releaseAssetNames('0.7.0')
    for (const [key, name] of Object.entries(names)) {
      const content = `payload-${key}`
      writeFileSync(join(dir, name), content)
      writeFileSync(join(dir, name + '.sha256'), `${hexSha(content)}  ${name}\n`)
    }
    writeFileSync(join(dir, 'open-skydive.html'), '<!doctype html><title>demo</title>')

    const caskOut = join(dir, 'cask-out', 'open-skydive.rb')
    const latest = await buildReleaseManifest({
      dir,
      version: '0.7.0',
      repo: 'Valen-Team/open-skydive',
      caskPath: caskOut,
    })

    assert.equal(latest.version, '0.7.0')
    assert.equal(latest.tag, 'v0.7.0')
    assert.equal(latest.assets['darwin-arm64-dmg'].sha256, hexSha('payload-darwin-arm64-dmg'))
    assert.equal(latest.assets['standalone-html'].sha256, hexSha('<!doctype html><title>demo</title>'))
    assert.ok(existsSync(join(dir, 'latest.json')))
    assert.ok(existsSync(join(dir, 'latest.json.sha256')))
    assert.ok(existsSync(caskOut))

    const caskText = readFileSync(caskOut, 'utf8')
    assert.match(caskText, /version "0\.7\.0"/)
    assert.doesNotMatch(caskText, /com\.apple\.quarantine/)
    assert.match(caskText, new RegExp(`sha256 "${hexSha('payload-darwin-arm64-dmg')}"`))

    const sums = readFileSync(join(dir, 'SHA256SUMS.txt'), 'utf8')
    assert.match(sums, /Open-Skydive-0\.7\.0-mac-arm64\.dmg/)
    assert.match(sums, /latest\.json/)

    // Corrupting a .sha256 sidecar must fail release generation.
    writeFileSync(join(dir, names['win32-x64-exe'] + '.sha256'), `${'0'.repeat(64)}  ${names['win32-x64-exe']}\n`)
    await assert.rejects(() => buildReleaseManifest({ dir, version: '0.7.0' }), /Checksum sidecar mismatch/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('in-repo Homebrew Cask matches canonical template structure', () => {
  const caskFile = join(root, 'Casks', 'open-skydive.rb')
  const actual = readFileSync(caskFile, 'utf8').replaceAll('\r\n', '\n')
  const verMatch = /version "(\d+\.\d+\.\d+)"/.exec(actual)
  const shaMatch = /sha256 "([0-9a-f]{64})"/.exec(actual)
  assert.ok(verMatch, 'Missing version in Casks/open-skydive.rb')
  assert.ok(shaMatch, 'Missing sha256 in Casks/open-skydive.rb')
  assert.equal(actual, renderHomebrewCask({ version: verMatch[1], sha256: shaMatch[1] }))
})

test('scripts/install.sh resolves both latest.json and legacy sidecar releases and rejects bad checksums', { skip: process.platform === 'win32' }, async () => {
  if (process.platform === 'darwin' && process.arch !== 'arm64') return
  if (process.platform === 'linux' && process.arch !== 'x64') return

  const script = join(root, 'scripts', 'install.sh')
  const assetKey = process.platform === 'darwin' ? 'darwin-arm64-dmg' : 'linux-x64-tar'
  const assetName080 = releaseAssetNames('0.8.0')[assetKey]
  const assetName060 = releaseAssetNames('0.6.0')[assetKey]
  const payload = Buffer.from('verified-installer-bytes')
  const goodSha = hexSha(payload)
  let serveManifest = true
  let tamperDownload = false

  const server = createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}/releases`
    if (req.url === '/releases/latest/download/latest.json') {
      if (!serveManifest) {
        res.writeHead(404).end('not found')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          version: '0.8.0',
          tag: 'v0.8.0',
          assets: {
            [assetKey]: {
              name: assetName080,
              url: `${base}/download/v0.8.0/${assetName080}`,
              sha256: goodSha,
            },
          },
        }),
      )
      return
    }
    if (req.url === '/releases/latest') {
      res.writeHead(302, { location: `${base}/tag/v0.6.0` }).end()
      return
    }
    if (req.url === '/releases/tag/v0.6.0') {
      res.writeHead(200).end('ok')
      return
    }
    if (req.url === `/releases/download/v0.6.0/${assetName060}.sha256`) {
      res.writeHead(200).end(`${goodSha}  ${assetName060}\n`)
      return
    }
    if (req.url === `/releases/download/v0.8.0/${assetName080}` || req.url === `/releases/download/v0.6.0/${assetName060}`) {
      res.writeHead(200)
      res.end(tamperDownload ? Buffer.from('tampered-bytes') : payload)
      return
    }
    res.writeHead(404).end('not found')
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = `http://127.0.0.1:${server.address().port}/releases`
  const tempInstall = mkdtempSync(join(tmpdir(), 'skydive-install-sh-'))
  try {
    const { stdout: outManifest } = await runFile(
      '/bin/sh',
      [script, '--dry-run', '--base-url', baseUrl, '--install-dir', tempInstall],
      { encoding: 'utf8' },
    )
    assert.match(outManifest, /version=0\.8\.0/)
    assert.match(outManifest, new RegExp(`asset=${assetName080.replaceAll('.', '\\.')}`))
    assert.match(outManifest, new RegExp(`sha256=${goodSha}`))

    serveManifest = false
    const { stdout: outFallback } = await runFile(
      '/bin/sh',
      [script, '--dry-run', '--base-url', baseUrl, '--install-dir', tempInstall],
      { encoding: 'utf8' },
    )
    assert.match(outFallback, /version=0\.6\.0/)
    assert.match(outFallback, new RegExp(`asset=${assetName060.replaceAll('.', '\\.')}`))
    assert.match(outFallback, new RegExp(`sha256=${goodSha}`))

    // Tampered payload must be rejected before mounting or extracting.
    serveManifest = true
    tamperDownload = true
    await assert.rejects(
      () => runFile('/bin/sh', [script, '--base-url', baseUrl, '--install-dir', tempInstall], { encoding: 'utf8' }),
      (err) => /SHA-256 verification failed/.test(err.stderr || err.message),
    )
    assert.equal(existsSync(join(tempInstall, 'Open Skydive.app')), false)
    assert.equal(existsSync(join(tempInstall, 'open-skydive')), false)
  } finally {
    server.closeAllConnections?.()
    server.close()
    rmSync(tempInstall, { recursive: true, force: true })
  }
})

test('scripts/install.sh rejects unsafe manifest names/URLs and accepts trailing-slash tag redirects', { skip: process.platform === 'win32' }, async () => {
  if (process.platform === 'darwin' && process.arch !== 'arm64') return
  if (process.platform === 'linux' && process.arch !== 'x64') return

  const script = join(root, 'scripts', 'install.sh')
  const assetKey = process.platform === 'darwin' ? 'darwin-arm64-dmg' : 'linux-x64-tar'
  const assetName050 = releaseAssetNames('0.5.0')[assetKey]
  const assetName080 = releaseAssetNames('0.8.0')[assetKey]
  const goodSha = hexSha(Buffer.from('verified-installer-bytes'))
  let manifestPayload = null

  const server = createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}/releases`
    if (req.url === '/releases/latest/download/latest.json') {
      if (!manifestPayload) {
        res.writeHead(404).end('not found')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(manifestPayload))
      return
    }
    if (req.url === '/releases/latest') {
      res.writeHead(302, { location: `${base}/tag/v0.5.0/` }).end()
      return
    }
    if (req.url === '/releases/tag/v0.5.0/') {
      res.writeHead(200).end('ok')
      return
    }
    if (req.url === `/releases/download/v0.5.0/${assetName050}.sha256`) {
      res.writeHead(200).end(`${goodSha}  ${assetName050}\n`)
      return
    }
    res.writeHead(404).end('not found')
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = `http://127.0.0.1:${server.address().port}/releases`
  const tempInstall = mkdtempSync(join(tmpdir(), 'skydive-install-sh-sec-'))
  try {
    // Legacy redirect with trailing slash /tag/v0.5.0/ must succeed.
    const { stdout: outTrailing } = await runFile(
      '/bin/sh',
      [script, '--dry-run', '--base-url', baseUrl, '--install-dir', tempInstall],
      { encoding: 'utf8' },
    )
    assert.match(outTrailing, /version=0\.5\.0/)
    assert.match(outTrailing, new RegExp(`asset=${assetName050.replaceAll('.', '\\.')}`))

    const validUrl = `${baseUrl}/download/v0.8.0/${assetName080}`
    const badManifestCases = [
      { label: 'parent traversal name', name: '../evil.exe', url: validUrl, pattern: /Invalid asset name/ },
      { label: 'nested path name', name: 'a/b.exe', url: validUrl, pattern: /Invalid asset name/ },
      { label: 'backslash path name', name: 'a\\b.exe', url: validUrl, pattern: /Invalid asset name/ },
      { label: 'dotdot name', name: '..', url: validUrl, pattern: /Invalid asset name/ },
      { label: 'untrusted HTTPS origin', name: assetName080, url: `https://untrusted.example/releases/download/v0.8.0/${assetName080}`, pattern: /Untrusted or invalid asset URL/ },
      { label: 'prefix spoofing URL', name: assetName080, url: `${baseUrl}.attacker.com/download/v0.8.0/${assetName080}`, pattern: /Untrusted or invalid asset URL/ },
      { label: 'URL dotdot escape', name: assetName080, url: `${baseUrl}/../other/download/v0.8.0/${assetName080}`, pattern: /Untrusted or invalid asset URL/ },
      { label: 'non-loopback http URL', name: assetName080, url: `http://example.com/releases/download/v0.8.0/${assetName080}`, pattern: /Untrusted or invalid asset URL/ },
      { label: 'file:// URL', name: assetName080, url: 'file:///etc/passwd', pattern: /Untrusted or invalid asset URL/ },
    ]

    for (const tc of badManifestCases) {
      manifestPayload = {
        version: '0.8.0',
        tag: 'v0.8.0',
        assets: {
          [assetKey]: { name: tc.name, url: tc.url, sha256: goodSha },
        },
      }
      await assert.rejects(
        () => runFile('/bin/sh', [script, '--dry-run', '--base-url', baseUrl, '--install-dir', tempInstall], { encoding: 'utf8' }),
        (err) => tc.pattern.test(err.stderr || err.message),
        `Expected install.sh to reject ${tc.label}`,
      )
    }

    // Non-loopback HTTP and file:// base URLs must also be rejected.
    for (const badBase of ['http://example.com/releases', 'file:///tmp/releases']) {
      await assert.rejects(
        () => runFile('/bin/sh', [script, '--dry-run', '--base-url', badBase, '--install-dir', tempInstall], { encoding: 'utf8' }),
        (err) => /Invalid or insecure release base URL/.test(err.stderr || err.message),
        `Expected install.sh to reject base URL ${badBase}`,
      )
    }
  } finally {
    server.closeAllConnections?.()
    server.close()
    rmSync(tempInstall, { recursive: true, force: true })
  }
})

test('scripts/install.ps1 resolves latest.json, handles trailing-slash tag redirects, and rejects unsafe manifest entries', { skip: process.platform !== 'win32' }, async () => {
  const script = join(root, 'scripts', 'install.ps1')
  const scriptText = readFileSync(script, 'utf8')
  assert.match(scriptText, /\$req\.Timeout\s*=\s*\d+/, 'HttpWebRequest must configure an explicit Timeout')

  const assetName080 = releaseAssetNames('0.8.0')['win32-x64-exe']
  const assetName050 = releaseAssetNames('0.5.0')['win32-x64-exe']
  const goodSha = hexSha(Buffer.from('verified-win-installer-bytes'))
  let manifestPayload = null

  const server = createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}/releases`
    if (req.url === '/releases/latest/download/latest.json') {
      if (!manifestPayload) {
        res.writeHead(404).end('not found')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(manifestPayload))
      return
    }
    if (req.url === '/releases/latest') {
      res.writeHead(302, { location: `${base}/tag/v0.5.0/` }).end()
      return
    }
    if (req.url === '/releases/tag/v0.5.0/') {
      res.writeHead(200).end()
      return
    }
    if (req.url === `/releases/download/v0.5.0/${assetName050}.sha256`) {
      res.writeHead(200).end(`${goodSha}  ${assetName050}\n`)
      return
    }
    res.writeHead(404).end('not found')
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = `http://127.0.0.1:${server.address().port}/releases`
  const runPs1 = (extraArgs = [], envOverrides = {}) =>
    runFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...extraArgs],
      {
        encoding: 'utf8',
        env: { ...process.env, SKYDIVE_VERSION: '', SKYDIVE_GITHUB_MIRROR: '', SKYDIVE_RELEASE_BASE_URL: '', ...envOverrides },
      },
    )

  try {
    // Valid latest.json via SKYDIVE_RELEASE_BASE_URL env var.
    const validUrl = `${baseUrl}/download/v0.8.0/${assetName080}`
    manifestPayload = {
      version: '0.8.0',
      tag: 'v0.8.0',
      assets: {
        'win32-x64-exe': { name: assetName080, url: validUrl, sha256: goodSha },
      },
    }
    const { stdout: outManifest } = await runPs1(['-DryRun'], { SKYDIVE_RELEASE_BASE_URL: baseUrl })
    assert.match(outManifest, /version=0\.8\.0/)
    assert.match(outManifest, new RegExp(`asset=${assetName080.replaceAll('.', '\\.')}`))
    assert.match(outManifest, new RegExp(`sha256=${goodSha}`))

    // Legacy redirect fallback with trailing slash (/tag/v0.5.0/).
    manifestPayload = null
    const { stdout: outFallback } = await runPs1(['-DryRun', '-BaseUrl', baseUrl])
    assert.match(outFallback, /version=0\.5\.0/)
    assert.match(outFallback, new RegExp(`asset=${assetName050.replaceAll('.', '\\.')}`))
    assert.match(outFallback, new RegExp(`sha256=${goodSha}`))

    // Negative manifest cases must all fail closed without falling back to /latest.
    const badManifestCases = [
      { label: 'parent traversal name', name: '../evil.exe', url: validUrl, pattern: /Invalid asset name/ },
      { label: 'nested path name', name: 'a/b.exe', url: validUrl, pattern: /Invalid asset name/ },
      { label: 'backslash path name', name: 'a\\b.exe', url: validUrl, pattern: /Invalid asset name/ },
      { label: 'dotdot name', name: '..', url: validUrl, pattern: /Invalid asset name/ },
      { label: 'untrusted HTTPS origin', name: assetName080, url: `https://untrusted.example/releases/download/v0.8.0/${assetName080}`, pattern: /Untrusted asset URL/ },
      { label: 'prefix spoofing URL', name: assetName080, url: `${baseUrl}.attacker.com/download/v0.8.0/${assetName080}`, pattern: /Untrusted asset URL/ },
      { label: 'URL dotdot escape', name: assetName080, url: `${baseUrl}/../other/download/v0.8.0/${assetName080}`, pattern: /Untrusted asset URL/ },
      { label: 'non-loopback http URL', name: assetName080, url: `http://example.com/releases/download/v0.8.0/${assetName080}`, pattern: /must use HTTPS/ },
      { label: 'file:// URL', name: assetName080, url: 'file:///C:/Windows/win.ini', pattern: /must use HTTPS/ },
    ]

    for (const tc of badManifestCases) {
      manifestPayload = {
        version: '0.8.0',
        tag: 'v0.8.0',
        assets: {
          'win32-x64-exe': { name: tc.name, url: tc.url, sha256: goodSha },
        },
      }
      await assert.rejects(
        () => runPs1(['-DryRun', '-BaseUrl', baseUrl]),
        (err) => tc.pattern.test(err.stderr || err.message),
        `Expected install.ps1 to reject ${tc.label}`,
      )
    }

    // Non-loopback HTTP and file:// base URLs must also be rejected.
    for (const badBase of ['http://example.com/releases', 'file:///C:/releases']) {
      await assert.rejects(
        () => runPs1(['-DryRun', '-BaseUrl', badBase]),
        (err) => /must use HTTPS/.test(err.stderr || err.message),
        `Expected install.ps1 to reject base URL ${badBase}`,
      )
    }
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})
