import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, readFileSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { action, isAxClick, observedLabel } from '../src/actions.mjs'
import { evaluateApproval } from '../src/safety-floor.mjs'
import { Session } from '../src/session.mjs'
import {
  MAX_WORKFLOW_STEPS,
  exportWorkflowJson,
  extractPlaceholders,
  extractWorkflowDraft,
  findWorkflowByNameOrId,
  isSameFocusOwner,
  importWorkflowJson,
  matchSemanticControl,
  parseWorkflowTrigger,
  renderWorkflowSteps,
  resolveCanvasWorkflowStep,
  resolveWorkflowParams,
  validateWorkflow,
} from '../src/workflows.mjs'
import { resolveAxFocusTarget } from '../desktop/ax.mjs'
import { requestText } from '../desktop/vision.mjs'
import { createWorkflowRunner, createWorkflowStore } from '../desktop/workflows.mjs'

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'open-skydive-wf-test-'))
}

function makeAxObservation({
  observationId = 'obs-1',
  windowId = 'pid:42:win:1',
  area = { x: 0, y: 0, width: 1000, height: 1000 },
  candidates = [],
  protectedRects = [],
  sensitiveFocused = false,
  readOnly = false,
} = {}) {
  const bindings = {}
  for (const c of candidates) {
    bindings[c.id] = {
      id: c.id,
      windowId,
      role: c.role || 'button',
      ...(c.subrole ? { subrole: c.subrole } : {}),
      name: c.name || '',
      context: c.context || '',
      rawRect: c.rawRect || { x: c.x - 20, y: c.y - 10, width: 40, height: 20 },
    }
  }
  return {
    observationId,
    windowId,
    scope: { area },
    candidates,
    bindings,
    protectedRects,
    sensitiveFocused,
    readOnly,
  }
}

test('extractWorkflowDraft parameterizes typed text by default, preserves semantic metadata, and excludes sensitive steps', () => {
  const draftRes = extractWorkflowDraft({
    goal: '更新标题并保存',
    desktop: true,
    appHint: 'Notes',
    steps: [
      {
        name: 'click',
        target: '标题输入框',
        role: 'AXTextField',
        context: '编辑器顶部',
        expectedEffect: '聚焦标题框',
        relativePos: { x: 240, y: 120 },
      },
      {
        name: 'type',
        target: '标题输入框',
        role: 'AXTextField',
        context: '编辑器顶部',
        text: '2026 Q4 季度复盘',
        expectedEffect: '填入新标题',
      },
      // Sensitive password field MUST be excluded completely!
      {
        name: 'type',
        target: '密码',
        role: 'AXSecureTextField',
        text: 'SuperSecretPass123!',
        sensitiveFocused: true,
      },
      // Protected rect click MUST be excluded completely!
      {
        name: 'click',
        target: 'Confirm',
        protectedHit: true,
        relativePos: { x: 500, y: 500 },
      },
      // Secret API key typed into ordinary field MUST be excluded completely!
      {
        name: 'type',
        target: '备注',
        text: 'sk-proj-1234567890abcdef1234567890',
      },
      {
        name: 'click',
        target: '保存草稿',
        role: 'button',
        context: '工具栏',
        expectedEffect: '保存草稿完成',
        relativePos: { x: 860, y: 90 },
      },
    ],
  })

  assert.equal(draftRes.excludedSensitiveCount, 3)
  assert.ok(draftRes.warnings.length >= 1)
  const wf = draftRes.workflow
  assert.equal(wf.steps.length, 3)
  assert.equal(wf.steps[0].target, '标题输入框')
  assert.equal(wf.steps[0].role, 'AXTextField')
  assert.equal(wf.steps[0].context, '编辑器顶部')
  assert.deepEqual(wf.steps[0].relativePos, { x: 240, y: 120 })
  // User typed value was converted to {{参数名}} placeholder by default (not hardcoded!)
  assert.equal(wf.steps[1].text, '{{标题输入框}}')
  assert.deepEqual(extractPlaceholders(wf), ['标题输入框'])
  assert.equal(wf.params.length, 1)
  assert.equal(wf.params[0].name, '标题输入框')
  assert.equal(wf.params[0].defaultValue, '')

  const serialized = JSON.stringify(wf)
  assert.doesNotMatch(serialized, /SuperSecretPass123|sk-proj-|2026 Q4/)

  // Missing param detection & single-pass parameter substitution (no recursive expansion!).
  const missingCheck = resolveWorkflowParams(wf, {})
  assert.equal(missingCheck.missing.length, 1)
  assert.equal(missingCheck.missing[0].name, '标题输入框')

  const rendered = renderWorkflowSteps(wf, { 标题输入框: '周一例会 {{不会二次展开}}' })
  assert.equal(rendered[1].text, '周一例会 {{不会二次展开}}')
})

test('optional workflow parameters render empty values and preserve defaults and single-pass substitution', () => {
  const workflow = {
    name: 'Report',
    params: [{ name: 'note', required: false }],
    steps: [{ name: 'type', text: 'Report{{note}}' }],
  }
  for (const values of [{}, { note: '' }]) {
    assert.deepEqual(resolveWorkflowParams(workflow, values).missing, [])
    assert.equal(renderWorkflowSteps(workflow, values)[0].text, 'Report')
  }
  assert.equal(renderWorkflowSteps(workflow, { note: ' detail' })[0].text, 'Report detail')
  assert.equal(renderWorkflowSteps(workflow, { note: ' {{literal}}' })[0].text, 'Report {{literal}}')

  const withDefault = {
    ...workflow,
    params: [{ name: 'note', required: false, defaultValue: ' default' }],
  }
  for (const values of [{}, { note: '' }]) {
    assert.equal(renderWorkflowSteps(withDefault, values)[0].text, 'Report default')
  }
  assert.equal(renderWorkflowSteps(withDefault, { note: ' override' })[0].text, 'Report override')
})

test('required workflow parameters still reject missing and empty values', () => {
  for (const params of [undefined, [{ name: 'note' }], [{ name: 'note', required: true }]]) {
    const workflow = { name: 'Report', steps: [{ name: 'type', text: 'Report{{note}}' }], params }
    for (const values of [{}, { note: '' }]) {
      assert.throws(() => renderWorkflowSteps(workflow, values), /缺少必填参数：note/)
    }
  }
})

test('empty optional parameters retain final-field validation and sensitive target checks', () => {
  for (const [step, values, error] of [
    [{ name: 'type', text: '{{note}}' }, {}, /替换后的输入文本长度/],
    [{ name: 'click', target: '{{note}}' }, {}, /替换后的目标控件为空/],
    [{ name: 'click', target: 'Save', expectedEffect: '{{note}}' }, {}, /替换后的预期效果为空/],
    [{ name: 'mark', label: '{{note}}', relativePos: { x: 100, y: 100 } }, {}, /替换后的标注文字为空/],
    [{ name: 'click', target: 'Send', messageReview: { recipient: '{{note}}', text: 'Report' } }, {}, /替换后的收件人为空/],
    [{ name: 'click', target: 'Send', messageReview: { recipient: 'Alex', text: '{{note}}' } }, {}, /替换后的消息内容无效/],
    [{ name: 'type', text: 'Report{{note}}' }, { note: '\nInjected' }, /非法控制字符|换行/],
    [{ name: 'click', target: 'Save{{note}}' }, { note: '\x00' }, /非法控制字符|换行/],
    [{ name: 'click', target: 'Save {{note}}' }, { note: 'Bearer test_only_placeholder_token' }, /敏感信息/],
  ]) {
    const workflow = { name: 'Report', params: [{ name: 'note', required: false }], steps: [step] }
    assert.throws(() => renderWorkflowSteps(workflow, values), error)
  }
})

test('imported optional workflow parameters start replay without a missing-parameter prompt', async () => {
  const [workflow] = importWorkflowJson(exportWorkflowJson({
    name: 'Report',
    scope: 'canvas',
    params: [{ name: 'note', required: false }],
    steps: [{ name: 'type', text: 'Report{{note}}' }],
  }))
  assert.equal(workflow.params[0].required, false)
  const submitted = []
  const session = {
    config: { desktop: false },
    submitWorkflow(task, options) {
      submitted.push({ steps: task.steps, voice: options.voice })
      return Promise.resolve()
    },
  }
  const runner = createWorkflowRunner({
    session,
    store: { get: () => workflow },
    onEvent: () => assert.fail('Optional parameters must not prompt for a value'),
  })
  for (const voice of [false, true]) {
    const result = runner.trigger(workflow.id, { voice })
    assert.equal(result.status, 'started')
    assert.equal(result.flow, true)
    await result.promise
  }
  assert.deepEqual(submitted, [
    { steps: [{ name: 'type', text: 'Report' }], voice: false },
    { steps: [{ name: 'type', text: 'Report' }], voice: true },
  ])
})

test('import/export enforces strict schema, rejects prototype pollution, oversized inputs, secrets, screenshots and tokens', () => {
  const valid = validateWorkflow({
    name: '导出周报',
    scope: 'desktop',
    steps: [
      {
        name: 'click',
        target: '主题',
        role: 'textbox',
        context: '表单',
        expectedEffect: '聚焦主题输入',
        relativePos: { x: 300, y: 200 },
      },
      {
        name: 'type',
        target: '主题',
        text: '{{周报主题}}',
      },
    ],
    params: [{ name: '周报主题', label: '周报主题', defaultValue: '研发周报' }],
  })
  const exported = exportWorkflowJson(valid)
  const reimported = importWorkflowJson(exported)
  assert.equal(reimported.length, 1)
  assert.equal(reimported[0].name, '导出周报')
  assert.equal(reimported[0].steps[1].text, '{{周报主题}}')

  // Prototype pollution payloads MUST be rejected before normalization.
  for (const malicious of [
    '{"format":"open-skydive-workflows","version":1,"__proto__":{"polluted":true},"workflows":[]}',
    '{"name":"ok","steps":[{"name":"wait","ms":200,"constructor":{"prototype":{"x":1}}}]}',
    '{"name":"ok","steps":[{"name":"type","text":"hi"}],"params":[{"name":"__proto__","defaultValue":"x"}]}',
    '{"name":"ok","steps":[{"name":"wait","ms":200}],"prototype":{"bad":1}}',
  ]) {
    assert.throws(() => importWorkflowJson(malicious), /原型污染|非法字段名|保留关键字/)
  }
  assert.equal(({}).polluted, undefined)

  // Step count cap & field length cap.
  const tooManySteps = Array.from({ length: MAX_WORKFLOW_STEPS + 1 }, () => ({ name: 'wait', ms: 100 }))
  assert.throws(() => validateWorkflow({ name: 'Too long', steps: tooManySteps }), /步骤不能超过/)
  assert.throws(() => validateWorkflow({ name: 'a'.repeat(81), steps: [{ name: 'wait', ms: 100 }] }), /超出长度限制/)

  // Secrets, credentials, raw screenshots base64, and session tokens MUST be rejected everywhere.
  const forbiddenPayloads = [
    { name: 'bad-key', steps: [{ name: 'type', text: 'sk-1234567890abcdef1234' }] },
    { name: 'bad-gemini', steps: [{ name: 'type', text: 'AIzaSyD1234567890abcdefghijk' }] },
    { name: 'bad-jwt', steps: [{ name: 'type', text: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc' }] },
    { name: 'bad-bearer', steps: [{ name: 'type', text: 'Bearer super_secret_session_token_999' }] },
    { name: 'bad-session', steps: [{ name: 'type', text: 'session_token=abcd1234efgh5678' }] },
    { name: 'bad-screenshot', steps: [{ name: 'type', text: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==' }] },
    { name: 'bad-raw-b64', steps: [{ name: 'type', text: 'A'.repeat(140) + '==' }] },
    { name: 'bad-pw-target', steps: [{ name: 'click', target: 'Password', role: 'textbox', relativePos: { x: 100, y: 100 } }] },
    { name: 'bad-pw-role', steps: [{ name: 'click', target: 'Field', role: 'AXSecureTextField', relativePos: { x: 100, y: 100 } }] },
    { name: 'bad-raw-frame', steps: [{ name: 'wait', ms: 100, frame: 'raw' }] },
    {
      name: 'bad-default',
      steps: [{ name: 'type', text: '{{note}}' }],
      params: [{ name: 'note', defaultValue: 'ghp_1234567890abcdef123456' }],
    },
  ]
  for (const bad of forbiddenPayloads) {
    assert.throws(() => validateWorkflow(bad), /敏感|凭据|密码|禁止落盘/, bad.name)
  }
})

test('createWorkflowStore writes atomically to workflows.json with 0600 permissions, rejects symlinks and leaks zero secrets', () => {
  const dir = makeTempDir()
  try {
    const store = createWorkflowStore({ directory: dir })
    assert.equal(store.filePath, join(dir, 'workflows.json'))
    assert.deepEqual(store.list(), [])

    const saved = store.save({
      name: '晨会整理',
      scope: 'desktop',
      steps: [
        { name: 'click', target: '新建文档', role: 'button', context: '侧边栏', relativePos: { x: 120, y: 180 } },
        { name: 'type', target: '标题', text: '{{日期}}' },
      ],
      params: [{ name: '日期', label: '日期', defaultValue: '' }],
    })
    assert.ok(saved.id)
    assert.equal(store.list().length, 1)

    if (process.platform !== 'win32') {
      const st = statSync(store.filePath)
      assert.equal(st.mode & 0o777, 0o600, 'workflows.json must have 0600 POSIX permissions')
    }

    const diskContent = readFileSync(store.filePath, 'utf8')
    assert.doesNotMatch(diskContent, /sk-|Bearer |data:image|password/i)

    // Attempting to save a workflow with secret text fails without corrupting existing store.
    assert.throws(
      () =>
        store.save({
          name: '泄露测试',
          steps: [{ name: 'type', text: 'api_key=my_super_secret_value_1234' }],
        }),
      /敏感|凭据/,
    )
    assert.equal(store.list().length, 1)

    // Symlink at workflows.json must be rejected on read and write.
    if (process.platform !== 'win32') {
      const linkDir = makeTempDir()
      try {
        const target = join(linkDir, 'other.json')
        writeFileSync(target, '{"version":1,"workflows":[]}\n', { mode: 0o600 })
        symlinkSync(target, join(linkDir, 'workflows.json'))
        const linkStore = createWorkflowStore({ directory: linkDir })
        assert.throws(() => linkStore.list(), /符号链接/)
        assert.throws(
          () => linkStore.save({ name: 'test', steps: [{ name: 'wait', ms: 100 }] }),
          /符号链接|私有权限/,
        )
      } finally {
        rmSync(linkDir, { recursive: true, force: true })
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseWorkflowTrigger parses Chinese/English triggers, inline params, and rejects withdrawn commands', () => {
  assert.deepEqual(parseWorkflowTrigger('运行工作流 发日报')?.name, '发日报')
  assert.deepEqual(parseWorkflowTrigger('请帮我执行工作流 「整理待办」。')?.name, '整理待办')
  assert.deepEqual(parseWorkflowTrigger('run workflow Daily Report!')?.name, 'Daily Report')
  assert.deepEqual(parseWorkflowTrigger('please execute workflow "Sync Notes"')?.name, 'Sync Notes')
  const withInline = parseWorkflowTrigger('运行工作流 发日报 标题="周三进度" 摘要=已完成')
  assert.equal(withInline?.name, '发日报')
  assert.equal(withInline?.inlineParams?.标题, '周三进度')
  assert.equal(withInline?.inlineParams?.摘要, '已完成')

  // Withdrawn commands must NEVER trigger a workflow.
  assert.equal(parseWorkflowTrigger('先别运行工作流 发日报'), null)
  assert.equal(parseWorkflowTrigger('不要执行工作流 发日报'), null)
  assert.equal(parseWorkflowTrigger("don't run workflow Daily Report"), null)
  assert.equal(parseWorkflowTrigger('点击保存按钮'), null)
})

test('semantic relocation succeeds after window moves, pauses on ambiguous same-name controls, and makes zero network calls without a model', async () => {
  const dir = makeTempDir()
  try {
    const store = createWorkflowStore({ directory: dir })
    const wf = store.save({
      name: '移动窗口重定位测试',
      scope: 'desktop',
      steps: [
        {
          name: 'click',
          target: '保存草稿',
          role: 'button',
          context: 'Profile',
          expectedEffect: '保存草稿完成',
          // Original position when recorded: top-left (100, 120)
          relativePos: { x: 100, y: 120 },
        },
      ],
    })

    // Window moved to bottom-right! Live AX reports "保存草稿" in Profile at (780, 810),
    // alongside another same-name button in Billing at (780, 620).
    let axStep = 0
    const movedObs = makeAxObservation({
      observationId: 'obs-moved-1',
      candidates: [
        { id: 'c-profile', role: 'AXButton', name: '保存草稿', context: 'Profile', x: 780, y: 810, width: 70, height: 30 },
        { id: 'c-billing', role: 'AXButton', name: '保存草稿', context: 'Billing', x: 780, y: 620, width: 70, height: 30 },
      ],
    })
    const afterObs = makeAxObservation({
      observationId: 'obs-moved-2',
      candidates: [
        { id: 'c-profile', role: 'AXButton', name: '保存草稿', context: 'Profile', x: 780, y: 810, width: 70, height: 30, selected: true },
      ],
    })

    const performed = []
    let visionCalls = 0
    const session = new Session(
      {
        focusToken: () => 42,
        focusName: () => 'Notes',
        perform: async (a) => {
          performed.push(a)
        },
      },
      () => {},
    )
    // Offline local mode (no vision model configured!) with Smart approval policy.
    session.config = { ...session.config, desktop: true, mode: 'local', askPolicy: 'smart', axTree: true }

    const runner = createWorkflowRunner({
      session,
      store,
      hasControl: () => true,
      assertDisplay: () => {},
      getFocusToken: () => 42,
      getLocalAx: () => ({
        isAuthorized: () => true,
        async snapshot() {
          axStep++
          return { ok: true, observation: axStep === 1 ? movedObs : afterObs }
        },
      }),
      hasAuthorizedVisionModel: () => false,
      relocateWithVision: async () => {
        visionCalls++
        throw Error('MUST NOT CALL VISION')
      },
    })

    const run = runner.trigger(wf.id, { voice: false, source: 'ui' })
    assert.equal(run.status, 'started')
    await run.promise
    assert.equal(session.state.phase, 'done')
    assert.equal(visionCalls, 0, 'Local AX workflow must make zero network/vision calls')
    assert.equal(performed.length, 1)
    // Relocated to moved coordinates (780, 810), NOT stale (100, 120)!
    assert.equal(performed[0].x, 780)
    assert.equal(performed[0].y, 810)
    assert.equal(isAxClick(performed[0]), true)

    // Ambiguous same-name controls (without distinguishing context) MUST pause for disambiguation.
    const ambigWf = store.save({
      name: '同名消歧测试',
      scope: 'desktop',
      steps: [{ name: 'click', target: '保存草稿', role: 'button', relativePos: { x: 100, y: 120 } }],
    })
    const ambigObs = makeAxObservation({
      observationId: 'obs-ambig',
      candidates: [
        { id: 'btn-1', role: 'button', name: '保存草稿', context: '顶部栏', x: 200, y: 100 },
        { id: 'btn-2', role: 'button', name: '保存草稿', context: '底部栏', x: 200, y: 900 },
      ],
    })
    const ambigPerformed = []
    const states = []
    const session2 = new Session(
      {
        focusToken: () => 42,
        focusName: () => 'Notes',
        perform: async (a) => ambigPerformed.push(a),
      },
      (s) => states.push(s),
    )
    session2.config = { ...session2.config, desktop: true, mode: 'local', askPolicy: 'smart', axTree: true }
    const runner2 = createWorkflowRunner({
      session: session2,
      store,
      hasControl: () => true,
      assertDisplay: () => {},
      getFocusToken: () => 42,
      getLocalAx: () => ({
        isAuthorized: () => true,
        async snapshot() {
          return { ok: true, observation: ambigObs }
        },
      }),
      hasAuthorizedVisionModel: () => false,
    })

    const r2 = runner2.trigger(ambigWf.id)
    await r2.promise
    assert.equal(session2.state.phase, 'paused')
    assert.equal(ambigPerformed.length, 0, 'Must NEVER blindly click when same-name controls conflict')
    assert.equal(session2.state.workflowPause?.reason, 'ambiguous_target')
    assert.equal(session2.state.workflowPause?.candidates?.length, 2)

    // After user selects btn-2, workflow resumes and clicks btn-2 (200, 900).
    await session2.resolveWorkflowDisambiguation('btn-2')
    assert.equal(session2.state.phase, 'done')
    assert.equal(ambigPerformed.length, 1)
    assert.equal(ambigPerformed[0].x, 200)
    assert.equal(ambigPerformed[0].y, 900)

    // Missing target when no vision model is authorized -> pauses with zero network calls and zero blind clicks.
    const missingWf = store.save({
      name: '缺失目标测试',
      scope: 'desktop',
      steps: [{ name: 'click', target: '不存在按钮', role: 'button', relativePos: { x: 444, y: 555 } }],
    })
    const missPerformed = []
    let missVisionCalls = 0
    const session3 = new Session(
      {
        focusToken: () => 42,
        focusName: () => 'Notes',
        perform: async (a) => missPerformed.push(a),
      },
      () => {},
    )
    session3.config = { ...session3.config, desktop: true, mode: 'local', askPolicy: 'smart', axTree: true }
    const runner3 = createWorkflowRunner({
      session: session3,
      store,
      hasControl: () => true,
      assertDisplay: () => {},
      getFocusToken: () => 42,
      getLocalAx: () => ({
        isAuthorized: () => true,
        async snapshot() {
          return { ok: true, observation: ambigObs }
        },
      }),
      hasAuthorizedVisionModel: () => false,
      relocateWithVision: async () => {
        missVisionCalls++
        return { status: 'ready', action: { name: 'click', x: 444, y: 555 } }
      },
    })
    const r3 = runner3.trigger(missingWf.id)
    await r3.promise
    assert.equal(session3.state.phase, 'paused')
    assert.equal(session3.state.workflowPause?.reason, 'no_model')
    assert.equal(missVisionCalls, 0)
    assert.equal(missPerformed.length, 0, 'Must NEVER blindly click stale coordinates')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Turbo workflow replay (text flow:true AND voice flow:true,voice:true) ALWAYS requires manual confirmation for sends and high-risk steps, and blocks protectedRects', async () => {
  const dir = makeTempDir()
  try {
    const store = createWorkflowStore({ directory: dir })
    const sendWf = store.save({
      name: '发日报',
      scope: 'desktop',
      params: [{ name: '内容', label: '内容', defaultValue: '' }],
      steps: [
        { name: 'type', target: '消息框', text: '{{内容}}' },
        {
          name: 'click',
          target: '发送',
          role: 'button',
          context: '聊天窗口',
          relativePos: { x: 900, y: 900 },
          messageReview: { recipient: '产品群', text: '{{内容}}' },
        },
        { name: 'key', key: 'enter' },
        { name: 'click', target: 'Delete', role: 'button', context: '聊天窗口', relativePos: { x: 800, y: 200 } },
      ],
    })

    for (const triggerVoice of [false, true]) {
      const reviews = []
      const performed = []
      const obs = makeAxObservation({
        observationId: 'obs-turbo-' + triggerVoice,
        candidates: [
          { id: 'c-msg', role: 'textbox', name: '消息框', context: '聊天窗口', x: 400, y: 880, focused: true },
          { id: 'c-send', role: 'button', name: '发送', context: '聊天窗口', x: 900, y: 900 },
          { id: 'c-del', role: 'button', name: 'Delete', context: '聊天窗口', x: 800, y: 200 },
        ],
      })
      const session = new Session(
        {
          focusToken: () => 77,
          focusName: () => 'Feishu',
          perform: async (a) => performed.push(a),
        },
        (state) => {
          if (state.phase === 'review') {
            reviews.push({ id: state.id, text: state.text, voice: session.task?.voice, flow: session.task?.flow })
            // Approve each review to observe all steps through completion.
            queueMicrotask(() => session.review(state.id, true))
          }
        },
      )
      // Explicit session-only Single-brain Vision Turbo mode!
      session.config = {
        ...session.config,
        desktop: true,
        mode: 'vision',
        brain: 'single',
        askPolicy: 'turbo',
        turbo: true,
        fastDecision: false,
        axTree: true,
      }

      const events = []
      const runner = createWorkflowRunner({
        session,
        store,
        hasControl: () => true,
        assertDisplay: () => {},
        getFocusToken: () => 77,
        getFocusName: () => 'Feishu',
        getLocalAx: () => ({
          isAuthorized: () => true,
          async snapshot() {
            return { ok: true, observation: obs }
          },
        }),
        onEvent: (op, data) => events.push({ op, data }),
      })

      // Trigger with missing parameter via text or voice command!
      const cmd = runner.handleCommand('运行工作流 发日报', { voice: triggerVoice })
      assert.equal(cmd.matched, true)
      assert.equal(cmd.status, 'needs_params')
      assert.equal(cmd.voice, triggerVoice)
      assert.equal(events[0].op, 'workflowParamsNeeded')
      assert.equal(events[0].data.voice, triggerVoice)

      // Fill missing param from UI (even if UI omits voice flag, runner MUST preserve original voice: true!).
      const started = runner.submitPendingParams({ id: sendWf.id, params: { 内容: '今日进展顺利' }, voice: false })
      assert.equal(started.status, 'started')
      assert.equal(started.voice, triggerVoice, 'voice provenance must be preserved across param prompt')
      assert.equal(started.flow, true)
      await started.promise

      assert.equal(session.state.phase, 'done')
      assert.equal(performed.length, 4)
      // Step 2 (发送 + messageReview), Step 3 (Enter), and Step 4 (Delete) MUST ALL have required manual review!
      assert.equal(reviews.length, 3, `Expected 3 manual reviews in Turbo (voice=${triggerVoice}), got ${reviews.length}`)
      for (const r of reviews) {
        assert.equal(r.flow, true, 'flow: true must be explicitly set on workflow replay task')
        assert.equal(r.voice, triggerVoice, `voice provenance must be ${triggerVoice}`)
      }
    }

    // protectedRects MUST be strictly forbidden even in Turbo mode!
    const protectedObs = makeAxObservation({
      observationId: 'obs-prot',
      candidates: [
        {
          id: 'c-safe-name',
          role: 'button',
          name: 'Continue',
          context: 'Auth',
          x: 300,
          y: 300,
          rawRect: { x: 280, y: 290, width: 40, height: 20 },
        },
      ],
      protectedRects: [{ rawRect: { x: 250, y: 250, width: 120, height: 100 } }],
    })
    const protMatch = matchSemanticControl({ target: 'Continue', role: 'button' }, protectedObs)
    assert.equal(protMatch.status, 'blocked_sensitive')

    const protWf = store.save({
      name: '受保护区域禁入测试',
      scope: 'desktop',
      steps: [{ name: 'click', target: 'Continue', role: 'button', relativePos: { x: 300, y: 300 } }],
    })
    const protPerformed = []
    const protSession = new Session(
      { focusToken: () => 88, focusName: () => 'Browser', perform: async (a) => protPerformed.push(a) },
      () => {},
    )
    protSession.config = { ...protSession.config, desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo', axTree: true }
    const protRunner = createWorkflowRunner({
      session: protSession,
      store,
      hasControl: () => true,
      assertDisplay: () => {},
      getFocusToken: () => 88,
      getLocalAx: () => ({
        isAuthorized: () => true,
        async snapshot() {
          return { ok: true, observation: protectedObs }
        },
      }),
    })
    const protRun = protRunner.trigger(protWf.id)
    await protRun.promise
    assert.equal(protSession.state.phase, 'error')
    assert.equal(protPerformed.length, 0, 'protectedRects target must never execute')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('user takeover, focus anomaly, or Esc immediately stops workflow replay with zero residual actions', async () => {
  const dir = makeTempDir()
  try {
    const store = createWorkflowStore({ directory: dir })
    const multiWf = store.save({
      name: '多步中断测试',
      scope: 'desktop',
      steps: [
        { name: 'wait', ms: 60 },
        { name: 'click', target: '步骤一', role: 'button', relativePos: { x: 200, y: 200 } },
        { name: 'click', target: '步骤二', role: 'button', relativePos: { x: 300, y: 300 } },
      ],
    })
    const obs = makeAxObservation({
      candidates: [
        { id: 's1', role: 'button', name: '步骤一', x: 200, y: 200 },
        { id: 's2', role: 'button', name: '步骤二', x: 300, y: 300 },
      ],
    })

    // 1. Esc immediately stops mid-workflow with zero residual actions.
    {
      const performed = []
      let releaseStep1
      const session = new Session(
        {
          focusToken: () => 10,
          focusName: () => 'Editor',
          perform: async (a, _cfg, signal) => {
            performed.push(a)
            if (a.x === 200) {
              await new Promise((resolve, reject) => {
                releaseStep1 = resolve
                signal.addEventListener('abort', () => reject(signal.reason), { once: true })
              })
            }
          },
        },
        () => {},
      )
      session.config = { ...session.config, desktop: true, mode: 'local', askPolicy: 'smart', axTree: true }
      const runner = createWorkflowRunner({
        session,
        store,
        hasControl: () => true,
        assertDisplay: () => {},
        getFocusToken: () => 10,
        getLocalAx: () => ({ isAuthorized: () => true, async snapshot() { return { ok: true, observation: obs } } }),
      })
      const run = runner.trigger(multiWf.id)
      // Wait until step 1 click begins, then press Esc.
      while (performed.length === 0) await new Promise((r) => setTimeout(r, 15))
      session.escape(1000)
      releaseStep1?.()
      await run.promise
      assert.equal(session.state.phase, 'idle')
      assert.equal(performed.length, 1, 'Esc must prevent step 2 from ever executing')
    }

    // 2. Physical user takeover pauses immediately and leaves zero residual actions.
    {
      const performed = []
      const session = new Session(
        {
          focusToken: () => 10,
          focusName: () => 'Editor',
          perform: async (a) => performed.push(a),
        },
        () => {},
      )
      session.config = { ...session.config, desktop: true, mode: 'local', askPolicy: 'smart', axTree: true }
      const runner = createWorkflowRunner({
        session,
        store,
        hasControl: () => true,
        assertDisplay: () => {},
        getFocusToken: () => 10,
        getLocalAx: () => ({
          isAuthorized: () => true,
          async snapshot() {
            // Simulate user physical takeover while resolving step 2.
            if (performed.length === 1) session.takeOver('用户移动鼠标接管')
            return { ok: true, observation: obs }
          },
        }),
      })
      const run = runner.trigger(multiWf.id)
      await run.promise
      assert.equal(session.state.phase, 'paused')
      assert.equal(performed.length, 1, 'Takeover must stop before step 2 executes')
    }

    // 3. Unexpected focus switch during review/dispatch immediately aborts with zero residual actions.
    {
      let currentFocus = 10
      const performed = []
      const session = new Session(
        {
          focusToken: () => currentFocus,
          focusName: () => (currentFocus === 10 ? 'Editor' : 'OtherApp'),
          perform: async (a, _cfg, _sig, assertFocus) => {
            assertFocus?.()
            performed.push(a)
          },
        },
        (state) => {
          if (state.phase === 'review') {
            // Focus unexpectedly switches to another window while awaiting confirmation!
            currentFocus = 99
            session.observeFocus(99)
            queueMicrotask(() => session.review(state.id, true))
          }
        },
      )
      session.config = { ...session.config, desktop: true, mode: 'local', askPolicy: 'always', axTree: true }
      const runner = createWorkflowRunner({
        session,
        store,
        hasControl: () => true,
        assertDisplay: () => {},
        getFocusToken: () => currentFocus,
        getLocalAx: () => ({ isAuthorized: () => true, async snapshot() { return { ok: true, observation: obs } } }),
      })
      const run = runner.trigger(multiWf.id)
      await run.promise
      assert.equal(session.state.phase, 'error')
      assert.equal(performed.length, 0, 'Focus anomaly must abort before any click lands')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('evaluateApproval blocks Turbo auto-send for flow:true and flow:true+voice:true even in search context', () => {
  const turboCfg = { desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo', fastDecision: false }
  const enter = action({ name: 'key', key: 'enter' })
  const searchCtx = { focus: 'app', axFocusedControl: { role: 'searchbox', name: 'Search' } }
  // Even in a searchbox, workflow replay (flow: true) forces review on submit keys.
  for (const flags of [{ flow: true }, { flow: true, voice: true }, { workflow: true, voice: true }]) {
    const decision = evaluateApproval(enter, turboCfg, { ...searchCtx, ...flags })
    assert.equal(decision.requiresReview, true, JSON.stringify(flags))
    assert.equal(decision.safetyFloor, 'message-review', JSON.stringify(flags))
    assert.equal(decision.autoAllowed, false)
  }
})

test('vision-relocated workflow clicks never forge observedLabel/controlLabel, invoke observeLabel, and still enforce high-risk target floor', async () => {
  const dir = makeTempDir()
  try {
    const store = createWorkflowStore({ directory: dir })
    const benignWf = store.save({
      name: '视觉定位普通按钮',
      scope: 'desktop',
      steps: [{ name: 'click', target: 'Bookmarks', role: 'button', relativePos: { x: 200, y: 200 } }],
    })
    const riskyWf = store.save({
      name: '视觉定位高危按钮',
      scope: 'desktop',
      steps: [{ name: 'click', target: 'Delete', role: 'button', relativePos: { x: 200, y: 200 } }],
    })

    // 1. Benign vision click with no local OCR confirmation MUST ask in Smart mode (never forged evidence).
    {
      let observeCalls = 0
      const reviews = []
      const performed = []
      const session = new Session(
        {
          focusToken: () => 50,
          focusName: () => 'Firefox',
          observeLabel: async () => {
            observeCalls++
            return null
          },
          perform: async (a) => performed.push(a),
        },
        (s) => {
          if (s.phase === 'review') {
            reviews.push(s)
            queueMicrotask(() => session.review(s.id, true))
          }
        },
      )
      session.config = { ...session.config, desktop: true, mode: 'vision', brain: 'single', askPolicy: 'smart', axTree: false }
      const runner = createWorkflowRunner({
        session,
        store,
        hasControl: () => true,
        assertDisplay: () => {},
        getFocusToken: () => 50,
        getFocusName: () => 'Firefox',
        getLocalAx: () => null,
        hasAuthorizedVisionModel: () => true,
        relocateWithVision: async () => ({ status: 'ready', action: { name: 'click', x: 320, y: 410 } }),
      })
      await runner.trigger(benignWf.id).promise
      assert.equal(observeCalls, 1, 'Session must call host.observeLabel on vision-relocated workflow clicks')
      assert.equal(reviews.length, 1, 'Unverified vision click must ask in Smart mode')
      assert.equal(performed.length, 1)
      assert.equal(performed[0][observedLabel], undefined, 'relocateWithVision must never stamp observedLabel from step.target')
    }

    // 2. High-risk step.target ('Delete') on vision relocation STILL triggers safety floor even in Turbo when OCR misses.
    {
      const reviews = []
      const session = new Session(
        {
          focusToken: () => 50,
          focusName: () => 'Firefox',
          observeLabel: async () => null,
          perform: async () => {},
        },
        (s) => {
          if (s.phase === 'review') {
            reviews.push(s)
            queueMicrotask(() => session.review(s.id, false))
          }
        },
      )
      session.config = { ...session.config, desktop: true, mode: 'vision', brain: 'single', askPolicy: 'turbo', turbo: true, axTree: false }
      const runner = createWorkflowRunner({
        session,
        store,
        hasControl: () => true,
        assertDisplay: () => {},
        getFocusToken: () => 50,
        getFocusName: () => 'Firefox',
        getLocalAx: () => null,
        hasAuthorizedVisionModel: () => true,
        relocateWithVision: async () => ({ status: 'ready', action: { name: 'click', x: 320, y: 410 } }),
      })
      await runner.trigger(riskyWf.id).promise
      assert.equal(reviews.length, 1, 'High-risk step.target must still require review on vision relocation in Turbo')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('renderWorkflowSteps rejects control chars in single-line fields and runtime secrets/mentions require review in Smart and Turbo', async () => {
  const wf = validateWorkflow({
    name: '参数安全测试',
    scope: 'desktop',
    params: [
      { name: 'btn', defaultValue: '' },
      { name: 'msg', defaultValue: '' },
    ],
    steps: [
      {
        name: 'click',
        target: '{{btn}}',
        expectedEffect: '点击 {{btn}}',
        relativePos: { x: 200, y: 200 },
        messageReview: { recipient: '{{btn}}', text: '{{msg}}' },
      },
      { name: 'type', target: '草稿框', text: '{{msg}}' },
    ],
  })

  // Control characters / newlines injected into single-line substituted fields MUST be rejected.
  assert.throws(() => renderWorkflowSteps(wf, { btn: 'Alex\nInjected', msg: 'hi' }), /非法控制字符|换行/)
  assert.throws(() => renderWorkflowSteps(wf, { btn: 'Alex\x00', msg: 'hi' }), /非法控制字符|换行/)
  assert.throws(() => renderWorkflowSteps(wf, { btn: 'Alex', msg: 'line1\nline2' }), /非法控制字符|换行/)

  // Runtime substituted secrets and @everyone/@所有人 mentions MUST ALWAYS require manual review in Smart and Turbo.
  const dir = makeTempDir()
  try {
    const store = createWorkflowStore({ directory: dir })
    const typeWf = store.save({
      name: '文本参数风控测试',
      scope: 'desktop',
      params: [{ name: 'body', defaultValue: '' }],
      steps: [{ name: 'type', target: '草稿框', text: '{{body}}' }],
    })
    const obs = makeAxObservation({
      candidates: [{ id: 'tb1', role: 'textbox', name: '草稿框', x: 300, y: 300, focused: true }],
    })
    const riskyBodies = [
      'AIzaSyD1234567890abcdefghijk',
      'nvapi-1234567890abcdef123456',
      'xoxb-1234567890-abcdef',
      'Bearer secret_session_token_987654',
      'api_key=my_prod_secret_999',
      'session_token=abcd1234efgh5678',
      'password=MySecretPassword!',
      '-----BEGIN PRIVATE KEY-----',
      '@everyone please read',
      '@channel urgent notice',
      '@所有人 立即查看',
      'OTP 123456',
    ]
    for (const askPolicy of ['smart', 'turbo']) {
      for (const body of riskyBodies) {
        const reviews = []
        const performed = []
        const session = new Session(
          {
            focusToken: () => 66,
            focusName: () => 'Feishu',
            perform: async (a) => performed.push(a),
          },
          (s) => {
            if (s.phase === 'review') {
              reviews.push(s)
              queueMicrotask(() => session.review(s.id, false))
            }
          },
        )
        session.config = {
          ...session.config,
          desktop: true,
          mode: 'vision',
          brain: 'single',
          askPolicy,
          turbo: askPolicy === 'turbo',
          axTree: true,
        }
        const runner = createWorkflowRunner({
          session,
          store,
          hasControl: () => true,
          assertDisplay: () => {},
          getFocusToken: () => 66,
          getFocusName: () => 'Feishu',
          getLocalAx: () => ({ isAuthorized: () => true, async snapshot() { return { ok: true, observation: obs } } }),
        })
        await runner.trigger(typeWf.id, { providedParams: { body } }).promise
        assert.equal(reviews.length, 1, `Must require review under ${askPolicy} for substituted text: ${body}`)
        assert.equal(performed.length, 0, `Must not auto-type under ${askPolicy} for substituted text: ${body}`)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveAxFocusTarget aligns with cross-platform focusToken contracts (macOS, Windows, Linux X11, Linux Wayland)', () => {
  // macOS integer PID
  assert.deepEqual(resolveAxFocusTarget(42, { platform: 'darwin', excludePid: 1 }), { pid: 42 })
  assert.equal(resolveAxFocusTarget(1, { platform: 'darwin', excludePid: 1 }), null)
  assert.equal(resolveAxFocusTarget('123:42', { platform: 'darwin', excludePid: 1 }), null)

  // Windows "<hwnd>:<pid>" string token
  assert.deepEqual(resolveAxFocusTarget('98765:420', { platform: 'win32', excludePid: 1 }), { pid: 420, hwnd: '98765' })
  assert.equal(resolveAxFocusTarget('98765:1', { platform: 'win32', excludePid: 1 }), null)
  assert.equal(resolveAxFocusTarget('bad:420', { platform: 'win32', excludePid: 1 }), null)

  // Linux X11 XID via resolvePid
  assert.deepEqual(
    resolveAxFocusTarget(0x120001, { platform: 'linux', resolvePid: (xid) => (xid === 0x120001 ? 888 : null), excludePid: 1 }),
    { pid: 888, xid: 0x120001 },
  )
  assert.equal(
    resolveAxFocusTarget(0x120001, { platform: 'linux', resolvePid: () => 1, excludePid: 1 }),
    null,
  )

  // Linux Wayland null focus -> allowActiveDiscovery
  assert.deepEqual(resolveAxFocusTarget(null, { platform: 'linux', sessionType: 'wayland', excludePid: 1 }), {
    pid: null,
    allowActiveDiscovery: true,
    sessionType: 'wayland',
  })
})

test('readStore rejects symlinked parent directories and tightens loose permissions via fchmodSync(fd, 0o600)', () => {
  if (process.platform === 'win32') return
  const base = makeTempDir()
  const realDir = join(base, 'real')
  const symDir = join(base, 'symlink-dir')
  try {
    const store = createWorkflowStore({ directory: realDir })
    store.save({ name: '权限测试', steps: [{ name: 'wait', ms: 100 }] })
    // Loosen file mode to 0644, verify readStore tightens it back to 0600 via fd.
    chmodSync(store.filePath, 0o644)
    assert.equal(statSync(store.filePath).mode & 0o777, 0o644)
    assert.equal(store.list().length, 1)
    assert.equal(statSync(store.filePath).mode & 0o777, 0o600)

    // Symlinked directory must be rejected on readStore too!
    symlinkSync(realDir, symDir)
    const symStore = createWorkflowStore({ directory: symDir })
    assert.throws(() => symStore.list(), /符号链接/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('cross-step foreign app focus departure aborts workflow and verifyStep never treats foreign departure as verified', async () => {
  const dir = makeTempDir()
  try {
    const store = createWorkflowStore({ directory: dir })
    const wf = store.save({
      name: '跨步焦点连续性测试',
      scope: 'desktop',
      steps: [
        { name: 'click', target: '第一步', role: 'button', expectedEffect: '选中第一步', relativePos: { x: 200, y: 200 } },
        { name: 'type', target: '输入框', text: 'hello' },
      ],
    })
    const obs = makeAxObservation({
      candidates: [
        { id: 'b1', role: 'button', name: '第一步', x: 200, y: 200 },
        { id: 't1', role: 'textbox', name: '输入框', x: 300, y: 300, focused: true },
      ],
    })

    // 1. Focus departs to an unrelated foreign app ('Safari') during step 1 -> verifyStep rejects as focus_departed, step 2 never runs!
    {
      let currentFocus = 42
      let currentApp = 'Notes'
      const performed = []
      const session = new Session(
        {
          focusToken: () => currentFocus,
          focusName: () => currentApp,
          perform: async (a) => {
            performed.push(a)
            // Foreign app steals focus right after step 1 click!
            currentFocus = 999
            currentApp = 'Safari'
          },
        },
        () => {},
      )
      session.config = { ...session.config, desktop: true, mode: 'local', askPolicy: 'smart', axTree: true }
      const runner = createWorkflowRunner({
        session,
        store,
        hasControl: () => true,
        assertDisplay: () => {},
        getFocusToken: () => currentFocus,
        getFocusName: () => currentApp,
        getLocalAx: () => ({ isAuthorized: () => true, async snapshot() { return { ok: true, observation: obs } } }),
      })
      await runner.trigger(wf.id).promise
      assert.equal(session.state.phase, 'error')
      assert.match(session.state.text, /其他应用/)
      assert.equal(performed.length, 1, 'Step 2 must NEVER type into the foreign app')
    }

    // 2. Same-app child dialog transition (Windows "<hwnd>:<pid>" with same PID) is allowed to continue!
    {
      let currentFocus = '100:42'
      const performed = []
      const session = new Session(
        {
          focusToken: () => currentFocus,
          focusName: () => 'Notes',
          perform: async (a) => {
            performed.push(a)
            if (a.name === 'click') currentFocus = '200:42'
          },
        },
        () => {},
      )
      session.config = { ...session.config, desktop: true, mode: 'local', askPolicy: 'smart', axTree: true }
      const runner = createWorkflowRunner({
        session,
        store,
        hasControl: () => true,
        assertDisplay: () => {},
        getFocusToken: () => currentFocus,
        getFocusName: () => 'Notes',
        getLocalAx: () => ({ isAuthorized: () => true, async snapshot() { return { ok: true, observation: obs } } }),
      })
      await runner.trigger(wf.id).promise
      assert.equal(session.state.phase, 'done')
      assert.equal(performed.length, 2)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveCanvasWorkflowStep preserves messageReview and resolves canvas semantic controls', () => {
  const res = resolveCanvasWorkflowStep(
    {
      name: 'click',
      target: '日落',
      messageReview: { recipient: 'Team', text: 'Done' },
    },
    { dusk: { x: 320, y: 780, width: 80, height: 32 } },
  )
  assert.equal(res.status, 'ready')
  assert.equal(res.action.x, 320)
  assert.equal(res.action.y, 780)
  assert.deepEqual(res.action.messageReview, { recipient: 'Team', text: 'Done' })
})

test('a saved draft cannot repeat private inputs in its name, id, effect, or literal template text', () => {
  const text = 'Client Orion {{untrusted}}'
  const { workflow } = extractWorkflowDraft({
    goal: 'Type ' + text,
    steps: [
      { name: 'type', text, expectedEffect: 'Title becomes ' + text },
      { name: 'key', key: 'enter', messageReview: { recipient: 'Alex {{contact}}', text } },
    ],
  })
  assert.doesNotMatch(exportWorkflowJson(workflow), /orion|untrusted|Alex|contact/i)
  assert.equal(workflow.params.length, 3)
  assert.ok(workflow.params.every((param) => !param.defaultValue))
})

test('workflow scope, application and pending parameters are bound to the intended replay', async () => {
  let workflow = validateWorkflow({ name: 'Write', scope: 'canvas', steps: [{ name: 'type', text: '{{title}}' }] })
  const store = { get: () => workflow }
  const session = new Session({ focusToken: () => 42 }, () => {})
  session.config = { ...session.config, desktop: true }
  const runner = createWorkflowRunner({ session, store, hasControl: () => true, getFocusName: () => 'Other' })
  assert.throws(() => runner.trigger(workflow.id), /画布/)
  assert.throws(() => validateWorkflow({ ...workflow, scope: 'unknown' }), /范围/)
  assert.throws(() => findWorkflowByNameOrId([workflow, { ...workflow, id: 'copy' }], 'write'), /同名/)
  assert.equal(isSameFocusOwner('123:42', 'App', '456:43', 'App'), false)
  workflow = { ...workflow, scope: 'desktop', appHint: 'Notes' }
  const id = workflow.id
  const payload = { id, params: { title: 'Test' } }
  assert.equal(runner.trigger(id).status, 'needs_params')
  runner.cancelPendingParams()
  assert.throws(() => runner.submitPendingParams(payload), /没有等待/)
  runner.trigger(id)
  workflow = { ...workflow, name: 'Changed' }
  assert.throws(() => runner.submitPendingParams(payload), /已更改/)
  assert.equal(session.task, undefined)
  await runner.trigger(id, { providedParams: payload.params }).promise
  assert.equal(session.state.phase, 'error')
  assert.match(session.state.text, /当前应用/)
})

test('disambiguation rejects a recycled AX id even when another control has the same label', () => {
  const step = { target: 'Save', role: 'button' }
  const first = { id: 'a', name: 'Save', role: 'AXButton', context: 'Notes', x: 60, y: 40 }
  const second = { ...first, id: 'b', context: 'Mail', x: 80 }
  const choice = matchSemanticControl(step, makeAxObservation({ candidates: [first, second] }))
  assert.equal(choice.status, 'ambiguous')
  for (const change of [{ name: 'Send' }, { context: 'Mail' }, { x: 300 }, { role: 'link' }]) {
    const next = makeAxObservation({ candidates: [{ ...first, ...change }, second] })
    assert.equal(matchSemanticControl(step, next, { selectedCandidate: choice.candidates[0] }).status, 'stale')
  }
  assert.equal(matchSemanticControl({ ...step, context: 'Notes' }, makeAxObservation({ candidates: [second] })).status, 'not_found')
})

test('vision fallback has the native planner config but no local AX observations or other steps', async () => {
  const privateControl = { id: 'a', name: 'Private local label', role: 'button', x: 60, y: 40 }
  const observation = makeAxObservation({ candidates: [privateControl] })
  const config = { mode: 'vision', localAx: true, axTree: false, desktop: true }
  let call
  const runner = createWorkflowRunner({
    hasControl: () => true,
    getLocalAx: () => ({ snapshot: async () => ({ ok: true, observation }) }),
    hasAuthorizedVisionModel: () => true,
    relocateWithVision: async (req) => { call = req },
  })
  const ctx = {
    config, task: { workflow: { steps: [{ name: 'type', text: 'private value' }] } },
    recordObservation: () => ({ promptControls: () => [privateControl] }),
  }
  const signal = new AbortController().signal
  const [personalized] = renderWorkflowSteps({
    name: 'Open profile', steps: [{ name: 'click', target: '{{client}}' }],
  }, { client: 'Sensitive client name' })
  const paused = await runner.resolveStep(personalized, 0, ctx, signal)
  assert.equal(paused.reason, 'local_target_required')
  assert.equal(call, undefined)
  await runner.resolveStep({ name: 'click', target: 'Save', context: 'Private panel', role: 'AXButton' }, 0, ctx, signal)
  assert.equal(call.task.config, config)
  assert.match(requestText(call.task), /Save/)
  assert.doesNotMatch(JSON.stringify(call.task) + requestText(call.task), /Private local label|private value|Private panel|AXButton/)
})

test('missing effect evidence or takeover during verification never repeats a dispatched step', async () => {
  for (const interrupt of [false, true]) {
    const actions = []
    const session = new Session({ perform: async (a) => actions.push(a.name) }, () => {})
    const workflow = validateWorkflow({
      name: 'Verify', scope: 'canvas',
      steps: [{ name: 'click', target: 'star', expectedEffect: 'Star changes' }, { name: 'click', target: 'reset' }],
    })
    const runner = createWorkflowRunner({
      session, store: { get: () => workflow },
      getCanvasControls: async () => {
        if (!actions.length) return { star: { x: 200, y: 300 } }
        if (interrupt) session.takeOver('paused')
        return null
      },
    })
    await runner.trigger(workflow.id).promise
    assert.equal(session.state.phase, interrupt ? 'paused' : 'error')
    await session.resume()
    assert.deepEqual(actions, ['click'])
  }
})

test('Windows workflow reads check the user ACL before loading saved data', () => {
  const directory = makeTempDir()
  try {
    const store = createWorkflowStore({
      directory, platform: 'win32',
      windowsAcl: { getCurrentUserSid: () => 'user', readSddl: () => 'shared', verify: () => ({ ok: false }) },
    })
    writeFileSync(store.filePath, 'invalid JSON')
    assert.throws(() => store.list(), /私有权限/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('commands use names while UI selections and pending submissions use ids', () => {
  const directory = makeTempDir()
  try {
    const store = createWorkflowStore({ directory })
    const steps = [{ name: 'type', text: '{{value}}' }]
    store.save({ id: 'original', name: 'Report', steps })
    store.importJson(exportWorkflowJson({ id: 'Report', name: 'Other', steps }))
    const runner = createWorkflowRunner({ store, session: { config: { desktop: false } } })
    for (const voice of [false, true]) {
      assert.equal(runner.handleCommand('run workflow Report', { voice }).workflow.id, 'original')
      assert.throws(() => runner.handleCommand('run workflow original', { voice }), /未找到/)
    }
    assert.equal(runner.trigger('Report').workflow.name, 'Other')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('bound typing and keys stop on a different field, including a focus change during review', async () => {
  const field = { id: 'title', name: 'Search', role: 'AXTextField', context: 'Header', x: 100, y: 50, focused: true }
  for (const [step, change, afterReview] of [
    [{ name: 'type', text: 'test' }, { name: 'Message' }, false],
    [{ name: 'key', key: 'enter' }, { context: 'Composer' }, true],
    [{ name: 'type', text: '@everyone' }, { role: 'button' }, true],
  ]) {
    const workflow = validateWorkflow({
      name: 'Search', scope: 'desktop',
      steps: [{ ...step, target: field.name, role: field.role, context: field.context }],
    })
    const performed = []
    let approved = false
    const session = new Session({
      focusToken: () => 42,
      perform: async (a) => performed.push(a),
    }, (state) => {
      if (state.phase === 'review') {
        approved = true
        queueMicrotask(() => session.review(state.id, true))
      }
    })
    session.config = { ...session.config, desktop: true, mode: 'local', localAx: true, askPolicy: 'turbo' }
    const runner = createWorkflowRunner({
      session, store: { get: () => workflow }, hasControl: () => true, getFocusToken: () => 42,
      getLocalAx: () => ({
        snapshot: async () => ({
          ok: true,
          observation: makeAxObservation({ candidates: [afterReview && !approved ? field : { ...field, ...change }] }),
        }),
      }),
    })
    await runner.trigger(workflow.id).promise
    assert.equal(approved, afterReview)
    assert.equal(session.state.phase, 'error')
    assert.match(session.state.text, /焦点/)
    assert.deepEqual(performed, [])
  }
})
