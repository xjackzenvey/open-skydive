import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Control } from '../desktop/control.mjs'
import {
  CATEGORY_DEFINITIONS,
  PROVENANCE_SOURCES,
  SCHEMA_VERSION,
  TASK_STATUSES,
  compareWithBaseline,
  nearestRankPercentile,
  parseCliArgs,
  renderMarkdownReport,
  runBenchmarkSuite,
} from '../tools/benchmark-suite.mjs'

test('nearestRankPercentile computes exact nearest-rank percentiles and even medians', () => {
  assert.equal(nearestRankPercentile([], 50), null)
  assert.equal(nearestRankPercentile([10], 50), 10)
  assert.equal(nearestRankPercentile([10, 20, 30, 40], 50), 25)
  assert.equal(nearestRankPercentile([10, 20, 30, 40, 50], 50), 30)
  assert.equal(nearestRankPercentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10)
})

test('runBenchmarkSuite produces complete 30-task schema with strict provenance separation', async () => {
  const report = await runBenchmarkSuite({ skipSpeech: true })

  assert.equal(report.schemaVersion, SCHEMA_VERSION)
  assert.equal(report.summary.total, 30)
  assert.equal(report.categories.length, 6)

  const expectedCounts = CATEGORY_DEFINITIONS.map((c) => c.expectedCount)
  assert.deepEqual(expectedCounts, [5, 5, 5, 5, 6, 4])
  assert.deepEqual(
    report.categories.map((c) => c.total),
    expectedCounts,
  )

  let taskCount = 0
  for (const cat of report.categories) {
    assert.equal(cat.passed + cat.failed + cat.unsupported + cat.untested, cat.total)
    for (const task of cat.tasks) {
      taskCount++
      assert.ok(TASK_STATUSES.includes(task.status), `Invalid status ${task.status}`)
      assert.ok(PROVENANCE_SOURCES.includes(task.source), `Invalid source ${task.source}`)
      assert.equal(typeof task.durationMs, 'number')
    }
  }
  assert.equal(taskCount, 30)

  const sourceSum = PROVENANCE_SOURCES.reduce((acc, s) => acc + report.summary.bySource[s].total, 0)
  assert.equal(sourceSum, 30)
  assert.equal(report.summary.bySource.real_device.total, 0)
  assert.equal(report.summary.bySource.external_service.total, 0)
  assert.equal(report.summary.bySource.controlled_fixture.total, 10)
  assert.equal(report.summary.bySource.simulated_protocol.total, 20)
  const tasks = report.categories.flatMap((c) => c.tasks)
  assert.equal(new Set(tasks.map((t) => t.id)).size, 30)
  assert.deepEqual(tasks.filter((t) => t.status === 'failed').map((t) => [t.id, t.error]), [])
  assert.deepEqual(tasks.filter((t) => t.status === 'unsupported').map((t) => t.id), [])
  assert.equal(report.summary.passed, 30)
  assert.equal(report.summary.untested, 0)

  const m = report.metrics
  for (const key of [
    'firstTrialCompletionMs',
    'speechColdStartMs',
    'speechWarmStartMs',
    'speechEndToFirstProposalMs',
    'pointerBorrowReturnMs',
    'interruptToStopMs',
  ]) {
    assert.ok(m[key], `Missing metric ${key}`)
    assert.ok(PROVENANCE_SOURCES.includes(m[key].source))
    assert.equal(m[key].unit, 'ms')
    assert.equal(typeof m[key].n, 'number')
  }
  assert.equal(m.speechColdStartMs.n, 0)
  assert.equal(m.speechEndToFirstProposalMs.n, 0)
  assert.equal(m.interruptToStopMs.n, 15)
  assert.equal(m.duplicateInputs.count, 0)
  assert.equal(m.duplicateInputs.passed, true)
  assert.equal(m.postCancelActions.count, 0)
  assert.equal(m.postCancelActions.passed, true)
  assert.equal(typeof m.meanConfirmations.mean, 'number')

  const md = renderMarkdownReport(report)
  assert.match(md, /Strict provenance notice/i)
  for (const src of PROVENANCE_SOURCES) {
    assert.ok(md.includes('`' + src + '`'), `Markdown missing provenance source ${src}`)
  }
  assert.match(md, /Duplicate inputs \(target 0\)/)
  assert.match(md, /Post-cancel actions \(target 0\)/)
})

test('pointer benchmark rejects a missing or duplicated click even when the cursor returns', async (t) => {
  const perform = Control.prototype.perform
  for (const clicks of [0, 2]) {
    const fake = t.mock.method(Control.prototype, 'perform', async function (...args) {
      for (let i = 0; i < clicks; i++) await perform.apply(this, args)
    })
    const report = await runBenchmarkSuite({ skipSpeech: true })
    fake.mock.restore()
    const task = report.categories.flatMap((c) => c.tasks).find((item) => item.id === 'g3_pointer_borrow_return')
    assert.equal(task.status, 'failed')
    assert.match(task.error, /one left click/)
    assert.equal(report.metrics.duplicateInputs.count, clicks === 2 ? 1 : 0)
    assert.equal(report.metrics.pointerBorrowReturnMs.n, 0)
  }
})

test('compareWithBaseline supports v0.6.2 frozen baseline format and blocks cross-hardware speedup deltas', async () => {
  const report = await runBenchmarkSuite({ skipSpeech: true })

  const sameHwBaseline = {
    capturedAt: '2026-12-19T14:10:28.590Z',
    baselineVersion: '0.6.2',
    baselineCommit: '101868509345358ef7350641b243859e675bbd31',
    environment: {
      os: report.environment.os,
      arch: report.environment.arch,
      cpu: report.environment.cpu,
      ramBytes: report.environment.ramBytes,
      electron: report.environment.electron,
    },
    metrics: {
      pointerBorrowReturnSimulatedMs: { n: 15, p50: 16.84, p95: 26.27 },
      cancelToStopSimulatedMs: { n: 15, p50: 0, p95: 0 },
      duplicateInputs: 0,
      postCancelActions: 0,
    },
    thirtyTaskBaseline: {
      total: 30,
      passed: 16,
      failed: 0,
      unsupported: 14,
      untested: 0,
      categories: CATEGORY_DEFINITIONS.map((c, idx) => ({
        category: c.titleZh,
        total: c.expectedCount,
        passed: [5, 0, 3, 5, 3, 0][idx],
        failed: 0,
        unsupported: [0, 5, 2, 0, 3, 4][idx],
        untested: 0,
      })),
    },
  }

  const sameCmp = compareWithBaseline(report, sameHwBaseline)
  assert.equal(sameCmp.sameHardware, true)
  assert.equal(sameCmp.crossHardwareSpeedupDisabled, false)
  const ptrRow = sameCmp.metrics.find((r) => r.metric === 'pointerBorrowReturnMs')
  assert.equal(ptrRow.comparable, true)
  assert.equal(typeof ptrRow.p50DeltaMs, 'number')
  const firstTrialRow = sameCmp.metrics.find((r) => r.metric === 'firstTrialCompletionMs')
  assert.equal(firstTrialRow.comparable, false)
  assert.equal(firstTrialRow.reason, 'missing_in_baseline')

  const unknown = { ...report, environment: { ...report.environment, cpu: 'unknown' } }
  assert.equal(compareWithBaseline(unknown, unknown).sameHardware, false)
  const noRam = { ...report, environment: { ...report.environment, ramBytes: 0 } }
  assert.equal(compareWithBaseline(noRam, noRam).sameHardware, false)
  assert.throws(() => compareWithBaseline(report, {}), /baseline/)
  assert.throws(() => compareWithBaseline(report, { summary: { ...report.summary, passed: 31 } }), /baseline/)
  const cold = compareWithBaseline(
    { ...report, metrics: { ...report.metrics, speechColdStartMs: { n: 1, p50: 1200, source: 'real_device' } } },
    { ...sameHwBaseline, metrics: { speech: { coldStartMs: 0.47 } } },
  ).metrics.find((row) => row.metric === 'speechColdStartMs')
  assert.equal(cold.reason, 'different_method')
  assert.equal(cold.p50DeltaMs, null)

  const wrongUnits = structuredClone(report)
  wrongUnits.metrics.pointerBorrowReturnMs.unit = 's'
  const pointer = compareWithBaseline(report, wrongUnits).metrics.find((row) => row.metric === 'pointerBorrowReturnMs')
  assert.equal(pointer.reason, 'different_unit')
  assert.equal(pointer.p50DeltaMs, null)

  const diffHwBaseline = {
    ...sameHwBaseline,
    environment: {
      ...sameHwBaseline.environment,
      cpu: 'Different CPU X99',
    },
  }
  const diffCmp = compareWithBaseline(report, diffHwBaseline)
  assert.equal(diffCmp.sameHardware, false)
  assert.equal(diffCmp.crossHardwareSpeedupDisabled, true)
  for (const row of diffCmp.metrics) {
    assert.equal(row.comparable, false)
    assert.equal(row.reason, 'different_hardware')
    assert.equal(row.p50DeltaMs, null)
    assert.equal(row.p95DeltaMs, null)
  }

  const mismatchBaseline = {
    ...report,
    metrics: {
      ...report.metrics,
      pointerBorrowReturnMs: {
        ...report.metrics.pointerBorrowReturnMs,
        source: 'real_device',
      },
    },
  }
  const misCmp = compareWithBaseline(report, mismatchBaseline)
  const misPtr = misCmp.metrics.find((r) => r.metric === 'pointerBorrowReturnMs')
  assert.equal(misPtr.comparable, false)
  assert.equal(misPtr.reason, 'provenance_mismatch')
  assert.equal(misPtr.p50DeltaMs, null)
})

test('CLI flags write valid JSON and Markdown reports cleanly with --skip-speech', () => {
  const opts = parseCliArgs(['--baseline', 'b.json', '--out-json', 'out.json', '--out-md', 'out.md', '--skip-speech'])
  assert.deepEqual(opts, {
    baseline: 'b.json',
    jsonOut: 'out.json',
    mdOut: 'out.md',
    format: 'markdown',
    skipSpeech: true,
  })

  assert.throws(() => parseCliArgs(['--out-json', '--skip-speech']), /Missing value/)
  assert.throws(() => parseCliArgs(['--baseline', 'b.json', '--json', './b.json']), /different/)
  assert.throws(() => parseCliArgs(['--skip-speach']), /Unknown option/)
  assert.throws(() => parseCliArgs(['--format', 'csv']), /Invalid format/)

  const dir = mkdtempSync(join(tmpdir(), 'skydive-bench-cli-'))
  try {
    const jsonPath = join(dir, 'out', 'report.json')
    const mdPath = join(dir, 'out', 'report.md')
    const basePath = join(dir, 'baseline.json')
    writeFileSync(
      basePath,
      JSON.stringify({
        baselineVersion: '0.6.2',
        environment: { os: 'Other OS', arch: 'x64', cpu: 'Other', ramBytes: 1024 },
        thirtyTaskBaseline: { total: 30, passed: 16, failed: 0, unsupported: 14, untested: 0, categories: [] },
      }),
    )
    const alias = join(dir, 'also-baseline.json')
    linkSync(basePath, alias)
    assert.throws(() => parseCliArgs(['--baseline', basePath, '--json', alias]), /different/)
    execFileSync(
      process.execPath,
      ['tools/benchmark-suite.mjs', '--skip-speech', '--baseline', basePath, '--json', jsonPath, '--md', mdPath],
      { encoding: 'utf8' },
    )
    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'))
    const md = readFileSync(mdPath, 'utf8')
    assert.equal(parsed.summary.total, 30)
    assert.equal(parsed.comparison.sameHardware, false)
    assert.match(md, /Baseline comparison vs 0\.6\.2/)
    assert.match(md, /different_hardware/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
