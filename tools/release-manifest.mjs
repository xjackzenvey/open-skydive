// Build release metadata (latest.json, SHA256SUMS.txt, Homebrew cask) from verified installer outputs.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { manifest, sha256 } from './stage-app.mjs'

const VERSION_RE = /^\d+\.\d+\.\d+$/
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const DIGEST_RE = /^[0-9a-f]{64}$/

export function releaseAssetNames(version) {
  if (!VERSION_RE.test(version)) throw Error('Invalid release version: ' + version)
  return {
    'darwin-arm64-dmg': `Open-Skydive-${version}-mac-arm64.dmg`,
    'darwin-arm64-pkg': `Open-Skydive-${version}-mac-arm64.pkg`,
    'win32-x64-exe': `Open-Skydive-${version}-windows-x64.exe`,
    'linux-x64-deb': `open-skydive_${version}_amd64.deb`,
    'linux-x64-tar': 'open-skydive-linux-x64.tar.gz',
  }
}

export function renderHomebrewCask({ version, sha256: digest, repo = 'Valen-Team/open-skydive' }) {
  if (!VERSION_RE.test(version)) throw Error('Invalid cask version: ' + version)
  if (typeof digest !== 'string' || !DIGEST_RE.test(digest.toLowerCase()))
    throw Error('Invalid cask SHA-256: ' + digest)
  if (!REPO_RE.test(repo)) throw Error('Invalid repository: ' + repo)
  const sum = digest.toLowerCase()
  return [
    'cask "open-skydive" do',
    `  version "${version}"`,
    `  sha256 "${sum}"`,
    '',
    `  url "https://github.com/${repo}/releases/download/v#{version}/Open-Skydive-#{version}-mac-arm64.dmg"`,
    '  name "Open Skydive"',
    '  desc "Steer a desktop with speech, text and live annotations"',
    `  homepage "https://github.com/${repo}"`,
    '',
    '  depends_on arch: :arm64',
    '  depends_on macos: ">= :sonoma"',
    '',
    '  app "Open Skydive.app"',
    '',
    '  zap trash: [',
    '    "~/Library/Application Support/open-skydive",',
    '    "~/Library/Preferences/org.valenteam.open-skydive.plist",',
    '    "~/.cache/open-skydive",',
    '  ]',
    'end',
    '',
  ].join('\n')
}

function verifySidecar(sidecarPath, expectedDigest, name) {
  const raw = readFileSync(sidecarPath, 'utf8').trim()
  const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(raw)
  if (!match || match[1].toLowerCase() !== expectedDigest || basename(match[2].trim()) !== name) {
    throw Error(`Checksum sidecar mismatch for ${name}`)
  }
}

export async function buildReleaseManifest({
  dir,
  version = manifest.version,
  repo = 'Valen-Team/open-skydive',
  caskPath,
} = {}) {
  if (!VERSION_RE.test(version)) throw Error('Invalid release version: ' + version)
  if (!REPO_RE.test(repo)) throw Error('Invalid repository: ' + repo)
  const targetDir = resolve(dir)
  const tag = 'v' + version
  const downloadBase = `https://github.com/${repo}/releases/download/${tag}`
  const required = releaseAssetNames(version)
  const assets = {}

  for (const [key, name] of Object.entries(required)) {
    const file = join(targetDir, name)
    if (!existsSync(file) || !statSync(file).isFile()) throw Error('Missing release asset: ' + name)
    const digest = await sha256(file)
    const sidecar = file + '.sha256'
    if (existsSync(sidecar)) verifySidecar(sidecar, digest, name)
    else writeFileSync(sidecar, `${digest}  ${name}\n`)
    assets[key] = {
      name,
      url: `${downloadBase}/${name}`,
      sha256: digest,
      size: statSync(file).size,
    }
  }

  const htmlFile = join(targetDir, 'open-skydive.html')
  if (existsSync(htmlFile) && statSync(htmlFile).isFile()) {
    const digest = await sha256(htmlFile)
    const sidecar = htmlFile + '.sha256'
    if (existsSync(sidecar)) verifySidecar(sidecar, digest, 'open-skydive.html')
    else writeFileSync(sidecar, `${digest}  open-skydive.html\n`)
    assets['standalone-html'] = {
      name: 'open-skydive.html',
      url: `${downloadBase}/open-skydive.html`,
      sha256: digest,
      size: statSync(htmlFile).size,
    }
  }

  const latest = {
    version,
    tag,
    releaseUrl: `https://github.com/${repo}/releases/tag/${tag}`,
    assets,
  }
  const latestFile = join(targetDir, 'latest.json')
  writeFileSync(latestFile, JSON.stringify(latest, null, 2) + '\n')
  const latestDigest = await sha256(latestFile)
  writeFileSync(latestFile + '.sha256', `${latestDigest}  latest.json\n`)

  const cask = renderHomebrewCask({ version, sha256: assets['darwin-arm64-dmg'].sha256, repo })
  writeFileSync(join(targetDir, 'open-skydive.rb'), cask)
  if (caskPath) {
    const resolvedCask = resolve(caskPath)
    mkdirSync(dirname(resolvedCask), { recursive: true })
    writeFileSync(resolvedCask, cask)
  }

  const sumLines = []
  const names = readdirSync(targetDir)
    .filter(
      (name) =>
        !name.startsWith('.') &&
        !name.endsWith('.sha256') &&
        name !== 'SHA256SUMS.txt' &&
        statSync(join(targetDir, name)).isFile(),
    )
    .sort()
  for (const name of names) {
    const file = join(targetDir, name)
    const digest = await sha256(file)
    const sidecar = file + '.sha256'
    if (existsSync(sidecar)) verifySidecar(sidecar, digest, name)
    sumLines.push(`${digest}  ${name}`)
  }
  writeFileSync(join(targetDir, 'SHA256SUMS.txt'), sumLines.join('\n') + '\n')
  return latest
}

function isMain() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return false
  }
}

if (isMain()) {
  const args = process.argv.slice(2)
  const dir = args[0]
  if (!dir) throw Error('Usage: node tools/release-manifest.mjs <dir> [--version X.Y.Z] [--repo owner/repo] [--cask path]')
  let version = manifest.version
  let repo = 'Valen-Team/open-skydive'
  let caskPath
  for (let i = 1; i < args.length; i += 2) {
    const flag = args[i]
    const value = args[i + 1]
    if (!value) throw Error('Missing value for ' + flag)
    if (flag === '--version') version = value
    else if (flag === '--repo') repo = value
    else if (flag === '--cask') caskPath = value
    else throw Error('Unknown flag: ' + flag)
  }
  const latest = await buildReleaseManifest({ dir, version, repo, caskPath })
  console.log(`Wrote release manifest for ${latest.tag} (${Object.keys(latest.assets).length} assets)`)
}
