// Submit only the two locally signed installers. Preserve the signed originals.
import { execFile, execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { manifest, root, sha256 } from './stage-app.mjs'

const profile = 'open-skydive'
const out = join(root, 'out', 'notarized')
const exec = (command, ...args) => execFileSync(command, args, { stdio: 'inherit' })
mkdirSync(out, { recursive: true })
const dir = mkdtempSync(join(out, '.notarize-'))
const run = promisify(execFile)

async function notary(action, item) {
  const args = ['notarytool', action, item, '--keychain-profile', profile, '--output-format', 'json']
  if (process.env.NOTARY_KEYCHAIN) args.push('--keychain', process.env.NOTARY_KEYCHAIN)
  const { stdout } = await run('xcrun', args)
  return JSON.parse(stdout)
}

async function notarize(ext) {
  const name = `Open-Skydive-${manifest.version}-mac-arm64.${ext}`
  const path = join(dir, name)
  copyFileSync(join(root, 'out', 'signed', name), path)
  console.log(`Submitting ${name} to Apple for notarization…`)
  const { id } = await notary('submit', path)
  console.log(`${name} submitted as ${id}`)
  const { status } = await notary('wait', id)
  if (status !== 'Accepted')
    throw Error(`Notarization ${status}. Run xcrun notarytool log ${id} --keychain-profile ${profile}`)
  exec('xcrun', 'stapler', 'staple', path)
  exec('xcrun', 'stapler', 'validate', path)
  const type = ext === 'pkg' ? ['install'] : ['open', '--context', 'context:primary-signature']
  exec('spctl', '--assess', '--verbose=2', '--type', ...type, path)
  writeFileSync(path + '.sha256', (await sha256(path)) + '  ' + name + '\n')
  for (const suffix of ['', '.sha256']) renameSync(path + suffix, join(out, name + suffix))
}

try {
  const results = await Promise.allSettled(['dmg', 'pkg'].map(notarize))
  for (const result of results) {
    if (result.status === 'rejected') {
      console.error(result.reason.message)
      process.exitCode = 1
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
