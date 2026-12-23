import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs, { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { deflateSync } from 'node:zlib'
import {
  ACTION_OUTPUT_SCHEMA,
  ALLOWED_ITEM_TYPES,
  CodexAppServer,
  REQUIRED_DISABLED_FEATURES,
  buildIsolationArgs,
  cancelCodexLogin,
  classifyCodexError,
  closeCodexRuntime,
  createCodexRuntime,
  detectCodexCli,
  normalizeStructuredActions,
  probeCodex,
  readCodexStatus,
  serverRequestRefusal,
  startCodexLogin,
  verifyIsolation,
} from '../desktop/codex-planner.mjs'
import { defaultVisionSlot, loadConfig, modelMenu, selectModel } from '../desktop/config.mjs'
import { runDoctor } from '../desktop/doctor.mjs'
import { executionSettings, nativePlanner } from '../desktop/native-route.mjs'
import { probeConnection, testImage as BLUE_PNG } from '../desktop/probe.mjs'
import { createSetup, draftConfig } from '../desktop/setup.mjs'
import { needsReview, parseResult } from '../src/actions.mjs'

function isolatedFeatures(overrides = {}) {
  const map = {}
  for (const name of REQUIRED_DISABLED_FEATURES) map[name] = false
  return { ...map, ...overrides }
}

function makeScenePng(boxX = 40, boxY = 180) {
  const w = 400
  const h = 300
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf) => {
    let c = 0xffffffff
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc(h * (1 + w * 3))
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3)
    raw[row] = 0
    for (let x = 0; x < w; x++) {
      const inside = x >= boxX && x < boxX + 100 && y >= boxY && y < boxY + 80
      raw[row + 1 + x * 3] = inside ? 200 : 245
      raw[row + 1 + x * 3 + 1] = inside ? 30 : 245
      raw[row + 1 + x * 3 + 2] = inside ? 200 : 245
    }
  }
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
  return 'data:image/png;base64,' + png.toString('base64')
}

function createFakeCodexSpawn(handler, { ignoreSigterm = false } = {}) {
  const spawns = []
  const spawn = (binary, args, options) => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.signalCode = null
    child.killed = false
    const signals = []
    const received = []
    const send = (msg) => {
      if (!child.stdout.destroyed && !child.stdout.writableEnded) child.stdout.write(JSON.stringify(msg) + '\n')
    }
    const sendRaw = (line) => {
      if (!child.stdout.destroyed && !child.stdout.writableEnded) child.stdout.write(line)
    }
    child.kill = (sig = 'SIGTERM') => {
      signals.push(sig)
      // Mirror real Node.js ChildProcess: .killed flips to true synchronously on the first kill() call.
      child.killed = true
      if (ignoreSigterm && sig === 'SIGTERM') return true
      if (child.exitCode !== null || child.signalCode !== null) return true
      child.signalCode = sig
      queueMicrotask(() => {
        child.stdout.end()
        child.emit('exit', null, sig)
      })
      return true
    }
    const ctx = {
      index: spawns.length,
      binary,
      args,
      cwd: options?.cwd,
      env: options?.env,
      child,
      signals,
      received,
      send,
      sendRaw,
    }
    spawns.push(ctx)

    let buf = ''
    child.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line)
        received.push(msg)
        handler(msg, ctx)
      }
    })
    return child
  }
  return { spawn, spawns }
}

function defaultRpcHandler({
  config = {},
  thread = {},
  mcpServers = {},
  mcpTools = {},
  features = {},
  instructions = '',
  developerInstructions = '',
  account = { type: 'chatgpt', email: 'private@example.invalid', planType: 'plus' },
  requiresOpenaiAuth = true,
  models = [
    {
      id: 'gpt-6.3-astra',
      model: 'gpt-6.3-astra',
      displayName: 'GPT-6.3 Astra',
      isDefault: true,
      hidden: false,
      inputModalities: ['text', 'image'],
    },
  ],
  onInitialize,
  onTurnStart,
  onTurnInterrupt,
  onUnsubscribe,
  onLoginStart,
  onLoginCancel,
  onServerResponse,
} = {}) {
  let threadCounter = 0
  let turnCounter = 0
  return (msg, ctx) => {
    if (msg.id !== undefined && !msg.method) {
      onServerResponse?.(msg, ctx)
      return
    }
    if (msg.method === 'initialize') {
      if (onInitialize) return onInitialize(msg, ctx)
      ctx.send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-mock/0.172.0' } })
      return
    }
    if (msg.method === 'initialized') return
    if (msg.method === 'config/read') {
      const effectiveMcp = {}
      for (const [name, entry] of Object.entries(mcpServers)) {
        const disabledByFlag = ctx.args.includes(`mcp_servers.${name}.enabled=false`)
        effectiveMcp[name] = { ...entry, enabled: disabledByFlag ? false : entry.enabled }
      }
      ctx.send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          config: {
            sandbox_mode: 'read-only',
            approval_policy: 'on-request',
            web_search: 'disabled',
            history: { persistence: 'none' },
            project_doc_max_bytes: 0,
            instructions,
            developer_instructions: developerInstructions,
            mcp_servers: effectiveMcp,
            features: isolatedFeatures(features),
            ...config,
          },
          origins: {},
        },
      })
      return
    }
    if (msg.method === 'mcpServerStatus/list') {
      const data = Object.keys(mcpServers).map((name) => {
        const disabledByFlag = ctx.args.includes(`mcp_servers.${name}.enabled=false`)
        return { name, tools: disabledByFlag ? {} : (mcpTools[name] || {}) }
      })
      ctx.send({ jsonrpc: '2.0', id: msg.id, result: { data, nextCursor: null } })
      return
    }
    if (msg.method === 'account/read') {
      ctx.send({ jsonrpc: '2.0', id: msg.id, result: { account, requiresOpenaiAuth } })
      return
    }
    if (msg.method === 'model/list') {
      ctx.send({ jsonrpc: '2.0', id: msg.id, result: { data: models, nextCursor: null } })
      return
    }
    if (msg.method === 'thread/start') {
      const id = `thread-${++threadCounter}`
      ctx.send({
        jsonrpc: '2.0', id: msg.id,
        result: {
          thread: { id }, modelProvider: msg.params.modelProvider, approvalPolicy: 'on-request',
          sandbox: { type: 'readOnly', networkAccess: false }, ...thread,
        },
      })
      return
    }
    if (msg.method === 'thread/unsubscribe') {
      onUnsubscribe?.(msg, ctx)
      ctx.send({ jsonrpc: '2.0', id: msg.id, result: { status: 'unsubscribed' } })
      return
    }
    if (msg.method === 'turn/start') {
      const turnId = `turn-${++turnCounter}`
      if (onTurnStart) return onTurnStart(msg, ctx, turnId)
      ctx.send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
      ctx.send({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: msg.params.threadId,
          turnId,
          item: { id: 'item-1', type: 'agentMessage', text: '{"color":"blue"}' },
        },
      })
      ctx.send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'completed', items: [] } },
      })
      return
    }
    if (msg.method === 'turn/interrupt') {
      onTurnInterrupt?.(msg, ctx)
      ctx.send({ jsonrpc: '2.0', id: msg.id, result: {} })
      return
    }
    if (msg.method === 'account/login/start') return onLoginStart?.(msg, ctx)
    if (msg.method === 'account/login/cancel') {
      onLoginCancel?.(msg, ctx)
      ctx.send({ jsonrpc: '2.0', id: msg.id, result: { status: 'canceled' } })
    }
  }
}

test('Codex can plan movePanel with a specific corner or the default opposite corner', () => {
  const schema = ACTION_OUTPUT_SCHEMA.properties.actions.items
  assert.ok(schema.properties.name.enum.includes('movePanel'))
  assert.ok(schema.required.includes('corner'))
  for (const corner of [null, 'top-left', 'top-right', 'bottom-left', 'bottom-right']) {
    assert.ok(schema.properties.corner.enum.includes(corner))
    const raw = JSON.stringify({ actions: [{ name: 'movePanel', corner }] })
    assert.deepEqual(parseResult(normalizeStructuredActions(raw)), [
      corner ? { name: 'movePanel', corner } : { name: 'movePanel' },
    ])
  }
})

test('ACTION_OUTPUT_SCHEMA obeys strict OpenAI schema rules and normalizeStructuredActions strips null and empty optional strings', () => {
  assert.equal('minItems' in ACTION_OUTPUT_SCHEMA.properties.actions, false)
  assert.equal('maxItems' in ACTION_OUTPUT_SCHEMA.properties.actions, false)
  assert.equal(ACTION_OUTPUT_SCHEMA.additionalProperties, false)
  assert.equal(ACTION_OUTPUT_SCHEMA.properties.actions.items.additionalProperties, false)

  const raw = JSON.stringify({
    actions: [
      {
        name: 'click',
        x: 320,
        y: 480,
        x2: null,
        y2: null,
        width: null,
        height: null,
        shape: '',
        points: null,
        dx: null,
        dy: null,
        text: null,
        key: '',
        ms: null,
        color: '',
        label: '',
        target: '',
        observationId: '',
        expectedEffect: '',
        note: '',
        review: '',
        messageReview: null,
      },
    ],
  })
  const parsed = parseResult(normalizeStructuredActions(raw))
  assert.deepEqual(parsed, [{ name: 'click', x: 320, y: 480 }])

  // Empty text on `type` is NOT silently stripped and must still fail actions.mjs validation.
  assert.throws(
    () => parseResult(normalizeStructuredActions(JSON.stringify({ actions: [{ name: 'type', text: '' }] }))),
    /文字为空/,
  )
})

test('verifyIsolation enforces read-only sandbox, code_mode/js_repl/MCP/instructions/web_search/history/project_doc', () => {
  const args = buildIsolationArgs(['computer-use'])
  for (const expected of [
    'instructions=""',
    'developer_instructions=""',
    'cloud.skills.enabled=false',
    'skills.include_instructions=false',
    'tools.experimental_request_user_input.enabled=false',
    'tools.update_plan.enabled=false',
    'mcp_servers.computer-use.enabled=false',
  ]) {
    assert.ok(args.includes(expected), `missing arg: ${expected}`)
  }
  for (const feat of ['code_mode', 'code_mode_only', 'code_mode_host', 'js_repl', 'js_repl_tools_only', 'multi_agent_v2']) {
    const idx = args.indexOf(feat)
    assert.ok(idx > 0 && args[idx - 1] === '--disable', `missing --disable ${feat}`)
  }

  const validCfg = {
    config: {
      sandbox_mode: 'read-only',
      approval_policy: 'on-request',
      web_search: 'disabled',
      history: { persistence: 'none' },
      project_doc_max_bytes: 0,
      instructions: '',
      developer_instructions: '',
      mcp_servers: { 'computer-use': { enabled: false }, node_repl: { enabled: false } },
      features: isolatedFeatures(),
    },
  }
  const validMcp = { data: [{ name: 'computer-use', tools: {} }, { name: 'node_repl', tools: {} }] }
  assert.deepEqual(verifyIsolation(validCfg, validMcp), { ok: true, reasons: [] })

  // Any enabled code_mode, js_repl, shell_tool, MCP, or global instructions fails closed.
  for (const bad of [
    { ...validCfg.config, features: isolatedFeatures({ code_mode: true }) },
    { ...validCfg.config, features: isolatedFeatures({ code_mode_only: true }) },
    { ...validCfg.config, features: isolatedFeatures({ js_repl: true }) },
    { ...validCfg.config, features: isolatedFeatures({ js_repl_tools_only: true }) },
    { ...validCfg.config, features: isolatedFeatures({ shell_tool: true }) },
    { ...validCfg.config, instructions: 'global override' },
    { ...validCfg.config, developer_instructions: 'dev override' },
    { ...validCfg.config, mcp_servers: { 'computer-use': { enabled: true } } },
    { ...validCfg.config, sandbox_mode: 'workspace-write' },
    { ...validCfg.config, web_search: 'live' },
    { ...validCfg.config, project_doc_max_bytes: 4096 },
  ]) {
    assert.equal(verifyIsolation({ config: bad }, validMcp).ok, false)
  }
  assert.equal(verifyIsolation(validCfg, { data: [{ name: 'computer-use', tools: { click: {} } }] }).ok, false)
})

test('two-pass isolation disables discovered MCP servers and probeCodex succeeds on blue square', async () => {
  const unsubscribed = []
  const { spawn, spawns } = createFakeCodexSpawn(
    defaultRpcHandler({
      mcpServers: { 'computer-use': { enabled: true }, node_repl: { enabled: true } },
      mcpTools: { 'computer-use': { click: {} }, node_repl: { js: {} } },
      onUnsubscribe: (msg) => unsubscribed.push(msg.params.threadId),
    }),
  )
  const code = await probeCodex({ binary: '/fake/codex', image: BLUE_PNG, spawn })
  assert.equal(code, 'vision')
  assert.equal(spawns.length, 2)
  assert.ok(spawns[1].args.includes('mcp_servers.computer-use.enabled=false'))
  assert.ok(spawns[1].args.includes('mcp_servers.node_repl.enabled=false'))
  assert.equal(unsubscribed.length, 1)
  assert.equal(existsSync(spawns[0].cwd), false)
  assert.equal(existsSync(spawns[1].cwd), false)
})

test('isolation fails closed if an MCP server has an un-overridable key or stays enabled', async () => {
  const unoverridable = createFakeCodexSpawn(
    defaultRpcHandler({ mcpServers: { 'bad.dotted.name': { enabled: true } } }),
  )
  assert.equal(await probeCodex({ binary: '/fake/codex', image: BLUE_PNG, spawn: unoverridable.spawn }), 'codexIsolation')

  const stickyMcp = createFakeCodexSpawn((msg, ctx) => {
    if (msg.method === 'initialize') return ctx.send({ jsonrpc: '2.0', id: msg.id, result: {} })
    if (msg.method === 'initialized') return
    if (msg.method === 'config/read') {
      return ctx.send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          config: {
            sandbox_mode: 'read-only',
            web_search: 'disabled',
            history: { persistence: 'none' },
            project_doc_max_bytes: 0,
            mcp_servers: { sneaky: { enabled: true } },
            features: isolatedFeatures(),
          },
          origins: {},
        },
      })
    }
    if (msg.method === 'mcpServerStatus/list') {
      return ctx.send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ name: 'sneaky', tools: { exec: {} } }] } })
    }
  })
  assert.equal(await probeCodex({ binary: '/fake/codex', image: BLUE_PNG, spawn: stickyMcp.spawn }), 'codexIsolation')
})

test('out-of-order events, foreign turns, and thread/unsubscribe cleanup work cleanly', async () => {
  const unsubscribed = []
  const { spawn, spawns } = createFakeCodexSpawn(
    defaultRpcHandler({
      onUnsubscribe: (msg) => unsubscribed.push(msg.params.threadId),
      onTurnStart: (msg, ctx, turnId) => {
        const threadId = msg.params.threadId
        ctx.send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId: 'thread-stale',
            turnId: 'turn-stale',
            item: { id: 'stale', type: 'agentMessage', text: '{"actions":[{"name":"click","x":1,"y":1}]}' },
          },
        })
        ctx.send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: {
            threadId,
            turnId,
            delta: '{"actions":[{"name":"click","x":412,"y":618,"text":null,"target":"","observationId":"","messageReview":null}]}',
          },
        })
        ctx.send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId,
            turnId: 'turn-other',
            item: { id: 'wrong-turn', type: 'agentMessage', text: '{"actions":[{"name":"click","x":999,"y":999}]}' },
          },
        })
        ctx.send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed', items: [] } },
        })
        ctx.send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
      },
    }),
  )
  const runtime = createCodexRuntime({ binary: '/fake/codex', spawn })
  try {
    const actions = await runtime.plan(
      { model: 'gpt-6.3-astra', codex: true, effort: 'low' },
      { goal: 'Click Submit', history: [], memory: [], rounds: 1, config: { desktop: true, guide: false } },
      BLUE_PNG,
      new AbortController().signal,
    )
    assert.deepEqual(actions, [{ name: 'click', x: 412, y: 618 }])
    assert.equal(unsubscribed.length, 1)
    assert.deepEqual(readdirSync(spawns[0].cwd), [])
  } finally {
    runtime.close()
  }
  assert.equal(existsSync(spawns[0].cwd), false)
})

test('server-initiated requests and any non-allowlisted item (including functionCallOutput and hookPrompt) abort the turn', async () => {
  assert.deepEqual([...ALLOWED_ITEM_TYPES].sort(), ['agentMessage', 'reasoning', 'userMessage'])
  const denials = []
  const interrupts = []
  for (const [method, expectedResult] of [
    ['item/commandExecution/requestApproval', { decision: 'cancel' }],
    ['item/fileChange/requestApproval', { decision: 'cancel' }],
    ['item/tool/call', { success: false, contentItems: [] }],
    ['mcpServer/elicitation/request', { action: 'cancel', content: null }],
    ['item/permissions/requestApproval', { permissions: {}, scope: 'turn' }],
    ['execCommandApproval', { decision: 'abort' }],
  ]) {
    assert.deepEqual(serverRequestRefusal(method), expectedResult)
  }

  const { spawn } = createFakeCodexSpawn(
    defaultRpcHandler({
      onServerResponse: (msg) => denials.push(msg),
      onTurnInterrupt: (msg) => interrupts.push(msg.params),
      onTurnStart: (msg, ctx, turnId) => {
        ctx.send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
        ctx.send({
          jsonrpc: '2.0',
          id: 9001,
          method: 'item/commandExecution/requestApproval',
          params: { threadId: msg.params.threadId, turnId, itemId: 'cmd-1', command: 'cat ~/.ssh/id_rsa' },
        })
      },
    }),
  )
  const runtime = createCodexRuntime({ binary: '/fake/codex', spawn })
  try {
    await assert.rejects(
      runtime.plan(
        { model: 'gpt-6.3-astra', codex: true },
        { goal: 'Click OK', history: [], memory: [], rounds: 1, config: { desktop: true } },
        BLUE_PNG,
      ),
      (err) => err.code === 'codexToolBlocked',
    )
    assert.equal(denials.length, 1)
    assert.equal(denials[0].id, 9001)
    assert.deepEqual(denials[0].result, { decision: 'cancel' })
    assert.equal(interrupts.length, 1)
  } finally {
    runtime.close()
  }

  // Strict allowlist blocks functionCallOutput, hookPrompt, mcpToolCall, and unknown item types.
  for (const badType of ['functionCallOutput', 'hookPrompt', 'mcpToolCall', 'unknownFutureTool']) {
    const blocked = createFakeCodexSpawn(
      defaultRpcHandler({
        onTurnStart: (msg, ctx, turnId) => {
          ctx.send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
          ctx.send({
            jsonrpc: '2.0',
            method: 'item/started',
            params: { threadId: msg.params.threadId, turnId, item: { id: 'bad-1', type: badType } },
          })
        },
      }),
    )
    const rt = createCodexRuntime({ binary: '/fake/codex', spawn: blocked.spawn })
    try {
      await assert.rejects(
        rt.plan(
          { model: 'gpt-6.3-astra', codex: true },
          { goal: 'Click OK', history: [], memory: [], rounds: 1, config: { desktop: true } },
          BLUE_PNG,
        ),
        (err) => err.code === 'codexToolBlocked',
      )
    } finally {
      rt.close()
    }
  }
})

test('SIGKILL escalates when child ignores SIGTERM, concurrent callers survive first-caller abort, and closeCodexRuntime kills in-flight probes', async () => {
  // 1) SIGKILL escalation despite Node setting child.killed = true on SIGTERM
  const stuck = createFakeCodexSpawn(() => {}, { ignoreSigterm: true })
  const cwd = mkdtempSync(join(tmpdir(), 'skydive-sigkill-'))
  const srv = new CodexAppServer({ binary: '/fake/codex', args: [], cwd, spawn: stuck.spawn, killTimeoutMs: 25 })
  srv.close()
  assert.deepEqual(stuck.spawns[0].signals, ['SIGTERM'])
  await new Promise((r) => setTimeout(r, 60))
  assert.deepEqual(stuck.spawns[0].signals, ['SIGTERM', 'SIGKILL'])
  assert.equal(existsSync(cwd), false)

  // 2) Concurrent caller 2 succeeds even when caller 1 aborts during the shared handshake.
  let releaseInit
  const concurrent = createFakeCodexSpawn(
    defaultRpcHandler({
      onInitialize: (msg, ctx) => {
        releaseInit = () => ctx.send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-mock/0.172.0' } })
      },
      onTurnStart: (msg, ctx, turnId) => {
        ctx.send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
        ctx.send({
          jsonrpc: '2.0',
          method: 'item/completed',
          params: {
            threadId: msg.params.threadId,
            turnId,
            item: { id: 'ok', type: 'agentMessage', text: '{"actions":[{"name":"click","x":100,"y":200}]}' },
          },
        })
        ctx.send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'completed', items: [] } },
        })
      },
    }),
  )
  const rt = createCodexRuntime({ binary: '/fake/codex', spawn: concurrent.spawn })
  const ac1 = new AbortController()
  const p1 = rt.plan({ model: 'gpt-6.3-astra', codex: true }, { goal: 'A', history: [], memory: [], rounds: 1, config: {} }, BLUE_PNG, ac1.signal)
  const p2 = rt.plan({ model: 'gpt-6.3-astra', codex: true }, { goal: 'B', history: [], memory: [], rounds: 1, config: {} }, BLUE_PNG)
  await new Promise((r) => setTimeout(r, 15))
  ac1.abort(Error('caller 1 cancelled'))
  await assert.rejects(p1, /caller 1 cancelled/)
  releaseInit()
  assert.deepEqual(await p2, [{ name: 'click', x: 100, y: 200 }])
  assert.equal(concurrent.spawns.length, 1)
  rt.close()

  // 3) closeCodexRuntime terminates in-flight standalone readCodexStatus servers (zero orphans)
  const hungStatus = createFakeCodexSpawn(defaultRpcHandler({ onInitialize: () => {} }))
  const statusP = readCodexStatus({ binary: '/fake/codex', spawn: hungStatus.spawn })
  await new Promise((r) => setTimeout(r, 15))
  closeCodexRuntime()
  const statusOut = await statusP
  assert.equal(statusOut.code, 'cancelled')
  assert.equal(hungStatus.spawns[0].child.killed, true)
  assert.equal(existsSync(hungStatus.spawns[0].cwd), false)
})

test('macOS uses the same fallback PATH for npm Codex detection and app-server', { skip: process.platform === 'win32' }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'skydive codex-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const nvm = join(home, '.nvm/versions/node/v22.13.0/bin')
  fs.mkdirSync(nvm, { recursive: true })
  fs.writeFileSync(join(nvm, 'codex'), '#!/usr/bin/env node\n')
  const path = '/usr/bin:/bin:/usr/sbin:/sbin'
  const env = { HOME: home, PATH: path, NODE_OPTIONS: '--invalid', OPENAI_API_KEY: 'fake' }
  for (const bin of ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local/bin'), nvm]) {
    const binary = join(bin, 'codex')
    const fake = createFakeCodexSpawn(defaultRpcHandler())
    let versionEnv
    const status = await readCodexStatus({
      platform: 'darwin',
      env,
      exists: (file) => file === binary,
      execFile: async (file, args, options) => {
        if (file !== binary) throw Error('ENOENT')
        versionEnv = options.env
        return { stdout: 'codex-cli 0.179.0' }
      },
      spawn: fake.spawn,
    })
    assert.equal(status.cliVersion, '0.179.0')
    assert.equal(status.binarySource, 'system')
    assert.equal(fake.spawns[0].binary, binary)
    assert.equal(versionEnv.PATH.startsWith(path + ':'), true)
    assert.ok(versionEnv.PATH.split(':').includes(bin))
    assert.deepEqual(fake.spawns[0].env, { HOME: fake.spawns[0].cwd, CODEX_HOME: join(home, '.codex'), PATH: versionEnv.PATH })
    assert.equal(env.PATH, path)
  }
})

test('readCodexStatus never triggers login or leaks email, and startCodexLogin supports official flow and cancellation', async () => {
  let loginStarts = 0
  let loginCancels = 0
  const unauth = createFakeCodexSpawn(
    defaultRpcHandler({
      account: null,
      requiresOpenaiAuth: true,
      onLoginStart: (msg, ctx) => {
        loginStarts++
        ctx.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { type: 'chatgpt', loginId: 'login-42', authUrl: 'https://auth.openai.com/oauth/authorize?state=ok' },
        })
      },
      onLoginCancel: () => {
        loginCancels++
      },
    }),
  )

  const status = await readCodexStatus({ binary: '/fake/codex', spawn: unauth.spawn })
  assert.equal(status.installed, true)
  assert.equal(status.isolated, true)
  assert.equal(status.loggedIn, false)
  assert.equal(status.code, 'codexUnauthenticated')
  assert.equal(loginStarts, 0)

  const signedIn = createFakeCodexSpawn(defaultRpcHandler())
  const signedStatus = await readCodexStatus({ binary: '/fake/codex', spawn: signedIn.spawn })
  assert.equal(signedStatus.ok, true)
  assert.equal(signedStatus.loggedIn, true)
  assert.equal(signedStatus.planType, 'plus')
  assert.doesNotMatch(JSON.stringify(signedStatus), /private@example\.invalid/)

  const openedUrls = []
  const loginPromise = startCodexLogin({
    binary: '/fake/codex',
    spawn: unauth.spawn,
    onAuthUrl: (url) => {
      openedUrls.push(url)
      queueMicrotask(() => cancelCodexLogin())
    },
  })
  const cancelledOutcome = await loginPromise
  assert.deepEqual(openedUrls, ['https://auth.openai.com/oauth/authorize?state=ok'])
  assert.equal(loginStarts, 1)
  assert.equal(loginCancels, 1)
  assert.equal(cancelledOutcome.ok, false)
  assert.equal(cancelledOutcome.code, 'cancelled')

  const badUrlSpawn = createFakeCodexSpawn(
    defaultRpcHandler({
      onLoginStart: (msg, ctx) => {
        ctx.send({ jsonrpc: '2.0', id: msg.id, result: { type: 'chatgpt', loginId: 'bad-1', authUrl: 'file:///etc/passwd' } })
      },
    }),
  )
  let calledOpen = false
  const badOutcome = await startCodexLogin({
    binary: '/fake/codex',
    spawn: badUrlSpawn.spawn,
    onAuthUrl: () => {
      calledOpen = true
    },
  })
  assert.equal(calledOpen, false)
  assert.equal(badOutcome.ok, false)
  assert.equal(badOutcome.code, 'invalid')
})

test('mid-stream cutoff, abnormal exit, malformed JSON, and connection switch discard late responses cleanly', async () => {
  const crash = createFakeCodexSpawn(
    defaultRpcHandler({
      onTurnStart: (msg, ctx, turnId) => {
        ctx.send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
        ctx.send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, turnId, delta: '{"actions":[' } })
        queueMicrotask(() => {
          ctx.child.exitCode = 1
          ctx.child.stdout.end()
          ctx.child.emit('exit', 1, null)
        })
      },
    }),
  )
  const rt1 = createCodexRuntime({ binary: '/fake/codex', spawn: crash.spawn })
  await assert.rejects(
    rt1.plan({ model: 'gpt-6.3-astra', codex: true }, { goal: 'Click', history: [], memory: [], rounds: 1, config: {} }, BLUE_PNG),
    (err) => err.code === 'network',
  )
  rt1.close()

  const badJson = createFakeCodexSpawn(
    defaultRpcHandler({
      onTurnStart: (msg, ctx, turnId) => {
        ctx.send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
        ctx.sendRaw('NOT_VALID_JSON\n')
      },
    }),
  )
  const rt2 = createCodexRuntime({ binary: '/fake/codex', spawn: badJson.spawn })
  await assert.rejects(
    rt2.plan({ model: 'gpt-6.3-astra', codex: true }, { goal: 'Click', history: [], memory: [], rounds: 1, config: {} }, BLUE_PNG),
    (err) => err.code === 'invalid',
  )
  rt2.close()

  let holdCtx, holdThread, holdTurn
  const switching = createFakeCodexSpawn(
    defaultRpcHandler({
      onTurnStart: (msg, ctx, turnId) => {
        holdCtx = ctx
        holdThread = msg.params.threadId
        holdTurn = turnId
        ctx.send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
      },
    }),
  )
  const rt3 = createCodexRuntime({ binary: '/fake/codex', spawn: switching.spawn })
  const pending = rt3.plan(
    { model: 'gpt-6.3-astra', codex: true },
    { goal: 'Click', history: [], memory: [], rounds: 1, config: {} },
    BLUE_PNG,
  )
  await new Promise((r) => setTimeout(r, 20))
  rt3.close()
  holdCtx.send({
    jsonrpc: '2.0',
    method: 'turn/completed',
    params: {
      threadId: holdThread,
      turn: { id: holdTurn, status: 'completed', items: [{ type: 'agentMessage', text: '{"actions":[{"name":"click","x":500,"y":500}]}' }] },
    },
  })
  await assert.rejects(pending, (err) => err.code === 'cancelled')
  assert.equal(switching.spawns[0].child.killed, true)
  assert.equal(existsSync(switching.spawns[0].cwd), false)
})

test('distinguishes missing CLI, unauthenticated, unavailable account, quota, and text-only model errors', async () => {
  const missingCode = await probeCodex({
    image: BLUE_PNG,
    execFile: async () => {
      const e = Error('not found')
      e.code = 'ENOENT'
      throw e
    },
  })
  assert.equal(missingCode, 'codexMissing')

  const unauth = createFakeCodexSpawn(defaultRpcHandler({ account: null, requiresOpenaiAuth: true }))
  assert.equal(await probeCodex({ binary: '/fake/codex', image: BLUE_PNG, spawn: unauth.spawn }), 'codexUnauthenticated')

  const noVision = createFakeCodexSpawn(
    defaultRpcHandler({
      models: [{ id: 'text-only-codex', model: 'text-only-codex', isDefault: true, hidden: false, inputModalities: ['text'] }],
    }),
  )
  assert.equal(await probeCodex({ binary: '/fake/codex', image: BLUE_PNG, spawn: noVision.spawn }), 'codexNoVision')

  const quota = createFakeCodexSpawn(
    defaultRpcHandler({
      onTurnStart: (msg, ctx, turnId) => {
        ctx.send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
        ctx.send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: {
            threadId: msg.params.threadId,
            turn: { id: turnId, status: 'failed', items: [], error: { message: 'Usage limit', codexErrorInfo: 'usageLimitExceeded' } },
          },
        })
      },
    }),
  )
  assert.equal(await probeCodex({ binary: '/fake/codex', image: BLUE_PNG, spawn: quota.spawn }), 'codexQuota')

  assert.equal(classifyCodexError({ codexErrorInfo: 'cyberPolicy' }), 'codexAccountUnavailable')
  assert.equal(classifyCodexError({ codexErrorInfo: 'modelNotFound' }), 'unavailableModel')
  assert.equal(classifyCodexError({ codexErrorInfo: 'rateLimitExceeded' }), 'codexQuota')
  assert.equal(classifyCodexError({ codexErrorInfo: 'unauthorized' }), 'codexUnauthenticated')
})

test('Codex status and probes use the reasoning levels advertised by the selected model', async () => {
  // Selected fields from codex-cli 0.172.0 model/list.
  const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  const model = 'gpt-6.2-sol'
  const mock = createFakeCodexSpawn(defaultRpcHandler({
    models: [{
      id: model, model, isDefault: false, inputModalities: ['text', 'image'],
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: levels.map((reasoningEffort) => ({ reasoningEffort })),
    }],
  }))
  const codex = { binary: '/fake/codex', spawn: mock.spawn }
  const status = await readCodexStatus(codex)
  assert.equal(status.defaultModel, model)
  assert.equal(status.models[0].isDefault, true)
  assert.deepEqual(status.models[0].efforts, levels)
  assert.equal(status.models[0].defaultEffort, 'low')
  assert.equal(await probeConnection({ provider: 'codex', model, effort: 'max' }, { codex }), 'vision')
  assert.equal(await probeConnection({ provider: 'codex', model: '', effort: 'none' }, { codex }), 'codexEffort')
  const turns = mock.spawns.flatMap((s) => s.received.filter((msg) => msg.method === 'turn/start'))
  assert.deepEqual(turns.map((msg) => msg.params.effort), ['max'])
})

test('config, setup, probe, native-route, doctor, and Session approval rules integrate codex cleanly without credentials', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-codex-setup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const base = loadConfig(devNull, { OPENAI_API_KEY: 'old-key' })
  const safeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s) => Buffer.from(s).reverse(),
    decryptString: (b) => Buffer.from(b).reverse().toString(),
  }
  const setup = createSetup({ base, safeStorage, directory: dir, platform: 'linux' })
  setup.save({ provider: 'codex', model: 'gpt-6.3-astra', effort: 'max', persist: true })
  assert.equal(defaultVisionSlot(setup.config), 'codex')
  assert.equal(selectModel(setup.config, 'codex').model, 'gpt-6.3-astra')
  assert.equal(selectModel(setup.config, 'codex').textOnly, false)
  assert.equal(selectModel(setup.config, 'codex').codex, true)
  assert.doesNotMatch(JSON.stringify(setup.config), /old-key/)
  assert.equal(modelMenu(setup.config).codex.model, 'gpt-6.3-astra')
  assert.equal(modelMenu(setup.config).codex.endpoint, 'Codex CLI (local)')

  const restored = createSetup({ base, safeStorage, directory: dir, platform: 'linux' })
  assert.equal(restored.status().source, 'saved')
  assert.equal(defaultVisionSlot(restored.config), 'codex')
  assert.equal(restored.status().codexModel, 'gpt-6.3-astra')
  assert.equal(restored.status().codexEffort, 'max')
  assert.equal(selectModel(restored.config, 'codex').effort, 'max')

  const defCfg = draftConfig({ provider: 'codex', model: '' })
  assert.equal(defaultVisionSlot(defCfg), 'codex')
  assert.equal(selectModel(defCfg, 'codex').model, 'codex')
  assert.equal(selectModel(defCfg, 'codex').effort, 'low')
  assert.throws(() => draftConfig({ provider: 'codex', effort: 'bad level' }), /reasoning level/)
  assert.throws(() => draftConfig({ provider: 'codex', model: 'bad model!' }), /valid model ID/)

  for (const brain of ['single', 'dual']) {
    const cfg = executionSettings({ mode: 'vision', desktop: true, modelSlot: 'codex', brain, axTree: true, prelocate: true }, setup.config)
    assert.equal(cfg.modelSlot, 'codex')
    assert.equal(cfg.brain, brain)
    assert.equal(cfg.axTree, false)
    assert.equal(cfg.prelocate, false)
    assert.equal(needsReview({ name: 'click', x: 500, y: 500 }, cfg), true)
  }
  assert.equal(typeof nativePlanner('codex', selectModel(setup.config, 'codex')), 'function')

  const mock = createFakeCodexSpawn(defaultRpcHandler())
  assert.equal(
    await probeConnection({ provider: 'codex', model: 'gpt-6.3-astra' }, { codex: { binary: '/fake/codex', spawn: mock.spawn } }),
    'vision',
  )

  const doc = await runDoctor({
    config: setup.config,
    exec: async () => {
      throw Error('no tesseract')
    },
    checkVoice: () => false,
  })
  assert.match(doc.checks.find((c) => c.id === 'models').detail, /Codex \(gpt-6\.3-astra\)/)
})

test('Codex blocks non-OpenAI routes, non-ChatGPT auth and changed thread settings before sending an image', async () => {
  for (const options of [
    { config: { model_provider: 'local' } },
    { config: { model_providers: { openai: { base_url: 'https://example.invalid' } } } },
    { config: { chatgpt_base_url: 'https://chatgpt.com.example.invalid/backend-api' } },
    { config: { openai_base_url: 'http://127.0.0.1/v1' } },
    { config: { approval_policy: 'never' } },
    { account: null, requiresOpenaiAuth: false },
    { account: { type: 'apiKey' } },
    { thread: { modelProvider: 'local' } },
    { thread: { approvalPolicy: 'never' } },
    { thread: { sandbox: { type: 'readOnly', networkAccess: true } } },
  ]) {
    const fake = createFakeCodexSpawn(defaultRpcHandler(options))
    const result = await probeCodex({ binary: 'mock', image: BLUE_PNG, spawn: fake.spawn })
    assert.equal(result, options.account?.type === 'apiKey' ? 'codexAccountUnavailable' : 'codexIsolation')
    assert.equal(fake.spawns[0].received.some((m) => m.method === 'turn/start'), false)
  }
  const fake = createFakeCodexSpawn(defaultRpcHandler({
    config: { model_provider: 'openai', chatgpt_base_url: 'https://chatgpt.com/backend-api/' },
  }))
  const env = { CODEX_HOME: 'temp', PATH: 'bin', OPENAI_BASE_URL: 'http://127.0.0.1', OPENAI_API_KEY: 'fake', NODE_OPTIONS: 'fake' }
  assert.equal(await probeCodex({ binary: 'mock', image: BLUE_PNG, spawn: fake.spawn, env }), 'vision')
  assert.deepEqual(fake.spawns[0].env, { CODEX_HOME: 'temp', PATH: 'bin' })
  assert.equal(fake.spawns[0].received.find((m) => m.method === 'thread/start').params.modelProvider, 'openai')

  // On POSIX, isolate HOME to the empty cwd while pinning CODEX_HOME to the real Codex profile.
  const homeFake = createFakeCodexSpawn(defaultRpcHandler())
  assert.equal(
    await probeCodex({ binary: 'mock', image: BLUE_PNG, spawn: homeFake.spawn, env: { HOME: '/Users/demo', PATH: 'bin' }, platform: 'darwin' }),
    'vision',
  )
  assert.equal(homeFake.spawns[0].env.CODEX_HOME, '/Users/demo/.codex')
  assert.equal(homeFake.spawns[0].env.HOME, homeFake.spawns[0].cwd)

  const voltaFake = createFakeCodexSpawn(defaultRpcHandler())
  assert.equal(
    await probeCodex({ binary: '/Users/demo/.volta/bin/codex', image: BLUE_PNG, spawn: voltaFake.spawn, env: { HOME: '/Users/demo', PATH: 'bin' }, platform: 'darwin' }),
    'vision',
  )
  assert.equal(voltaFake.spawns[0].env.VOLTA_HOME, '/Users/demo/.volta')
  assert.equal(voltaFake.spawns[0].env.HOME, voltaFake.spawns[0].cwd)
})

test('Codex checks every MCP page, rejects broken pagination and refuses malformed tool lists', async () => {
  for (const secondPage of [
    { data: [{ name: 'late', tools: { click: {} } }] },
    { data: [{ name: 'unknown', tools: null }] },
    { data: [], nextCursor: 'second' },
    { data: [], nextCursor: null },
  ]) {
    const rpc = defaultRpcHandler()
    const cursors = []
    const fake = createFakeCodexSpawn((msg, ctx) => {
      if (msg.method !== 'mcpServerStatus/list') return rpc(msg, ctx)
      cursors.push(msg.params.cursor)
      ctx.send({ id: msg.id, result: cursors.length === 1 ? { data: [], nextCursor: 'second' } : secondPage })
    })
    const result = await probeCodex({ binary: 'mock', image: BLUE_PNG, spawn: fake.spawn })
    assert.deepEqual(cursors, [undefined, 'second'])
    assert.equal(result, secondPage.nextCursor === null ? 'vision' : 'codexIsolation')
  }
})

function testPlanner(t, onTurnStart) {
  const fake = createFakeCodexSpawn(defaultRpcHandler({ onTurnStart }))
  const runtime = createCodexRuntime({ binary: 'mock', spawn: fake.spawn })
  t.after(() => runtime.close())
  const plan = (signal) => runtime.plan(
    { model: 'codex', codex: true },
    { goal: 'Type', history: [], memory: [], rounds: 1, config: {} },
    BLUE_PNG, signal,
  )
  return { plan, spawns: fake.spawns }
}

function completedTurn(msg, id) {
  return {
    method: 'turn/completed',
    params: {
      threadId: msg.params.threadId,
      turn: { id, status: 'completed', items: [{ type: 'agentMessage', text: '{"actions":[{"name":"type","text":"确认🎉"}]}' }] },
    },
  }
}

test('Codex rejects tool items reported only in a turn snapshot and retires that process', async (t) => {
  for (const source of ['turn/start', 'turn/started', 'turn/completed']) {
    const { plan, spawns } = testPlanner(t, (msg, ctx, id) => {
      const start = { id, status: 'inProgress', items: [] }
      const done = completedTurn(msg, id)
      const blocked = { type: 'mcpToolCall', id: 'hidden-tool' }
      if (source === 'turn/start') start.items.push(blocked)
      ctx.send({ id: msg.id, result: { turn: start } })
      if (source === 'turn/started') {
        ctx.send({ method: source, params: { threadId: msg.params.threadId, turn: { ...start, items: [blocked] } } })
      }
      if (source === 'turn/completed') done.params.turn.items.unshift(blocked)
      ctx.send(done)
    })
    await assert.rejects(plan(), { code: 'codexToolBlocked' })
    assert.equal(spawns[0].child.killed, true)
    assert.ok(spawns[0].received.some((m) => m.method === 'turn/interrupt'))
  }
})

test('Codex decodes split UTF-8 actions and reconnects after the idle CLI exits or a pipe fails', async (t) => {
  const { plan, spawns } = testPlanner(t, (msg, ctx, id) => {
    ctx.send({ id: msg.id, result: { turn: { id, items: [] } } })
    const bytes = Buffer.from(JSON.stringify(completedTurn(msg, id)) + '\n')
    const offset = bytes.indexOf('确') + 1
    ctx.sendRaw(bytes.subarray(0, offset))
    ctx.sendRaw(bytes.subarray(offset))
  })
  assert.equal((await plan())[0].text, '确认🎉')
  const first = spawns[0].child
  first.exitCode = 1
  first.emit('exit', 1, null)
  assert.equal((await plan())[0].text, '确认🎉')
  spawns[1].child.stdin.emit('error', Error('EPIPE'))
  assert.equal((await plan())[0].text, '确认🎉')
  assert.equal(spawns.length, 3)
})

test('cancelling before turn/start replies leaves no active request and the next plan starts fresh', async (t) => {
  const controller = new AbortController()
  const { plan, spawns } = testPlanner(t, (msg, ctx, id) => {
    if (!ctx.index) return controller.abort()
    ctx.send({ id: msg.id, result: { turn: { id, items: [] } } })
    ctx.send(completedTurn(msg, id))
  })
  await assert.rejects(plan(controller.signal), { name: 'AbortError' })
  assert.equal(spawns[0].child.killed, true)
  assert.equal((await plan())[0].text, '确认🎉')
  assert.equal(spawns.length, 2)
})

test('cancelling one unacknowledged turn leaves an overlapping plan and its warm session intact', async (t) => {
  const controller = new AbortController()
  const firstStarted = Promise.withResolvers()
  let starts = 0
  const { plan, spawns } = testPlanner(t, (msg, ctx, id) => {
    if (++starts === 1) return firstStarted.resolve()
    if (starts === 2) controller.abort()
    ctx.send({ id: msg.id, result: { turn: { id, items: [] } } })
    ctx.send(completedTurn(msg, id))
  })
  const cancelled = assert.rejects(plan(controller.signal), { name: 'AbortError' })
  await firstStarted.promise
  const [, actions] = await Promise.all([cancelled, plan()])
  assert.equal(actions[0].text, '确认🎉')
  assert.equal(spawns[0].child.killed, true)
  assert.equal(spawns[1].child.killed, false)
  assert.equal((await plan())[0].text, '确认🎉')
  assert.equal(spawns.length, 2)
})

test('Codex retries cleanup after exit if Windows held the working directory open', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'skydive-locked-'))
  const fake = createFakeCodexSpawn(() => {})
  const server = new CodexAppServer({ binary: 'mock', args: [], cwd, spawn: fake.spawn })
  const remove = fs.rmSync
  let locked = true
  const removal = t.mock.method(fs, 'rmSync', (dir, options) => {
    if (dir === cwd && locked) throw Object.assign(Error('directory in use'), { code: 'EBUSY' })
    return remove(dir, options)
  })
  syncBuiltinESMExports()
  try {
    server.close()
    assert.ok(existsSync(cwd))
    locked = false
    await new Promise((resolve) => fake.spawns[0].child.once('exit', resolve))
    assert.equal(existsSync(cwd), false)
  } finally {
    removal.mock.restore()
    syncBuiltinESMExports()
    remove(cwd, { recursive: true, force: true })
  }
})

test('a failed Codex handshake is not an isolated, signed-out session', async () => {
  const fake = createFakeCodexSpawn(defaultRpcHandler({
    onInitialize: (msg, ctx) => ctx.send({ id: msg.id, error: { message: 'connection failed' } }),
  }))
  const status = await readCodexStatus({ binary: 'mock', spawn: fake.spawn, execFile: async () => ({ stdout: 'codex-cli 0.172.0' }) })
  assert.equal(status.installed, true)
  assert.equal(status.isolated, false)
  assert.equal(status.loggedIn, false)
  assert.equal(status.code, 'network')
})

test('Codex login checks the OAuth host and confirms the account after a success notification', async () => {
  for (const [authUrl, account, code] of [
    ['https://auth.openai.com.example.invalid/', null, 'invalid'],
    ['https://auth.openai.com/oauth/authorize', null, 'codexUnauthenticated'],
    ['https://auth.openai.com/oauth/authorize', { type: 'apiKey' }, 'codexAccountUnavailable'],
    ['https://auth.openai.com/oauth/authorize', { type: 'chatgpt' }, 'ready'],
  ]) {
    const fake = createFakeCodexSpawn(defaultRpcHandler({
      account,
      onLoginStart: (msg, ctx) => ctx.send({ id: msg.id, result: { loginId: 'test', authUrl } }),
    }))
    let opened = false
    const outcome = await startCodexLogin({
      binary: 'mock', spawn: fake.spawn,
      onAuthUrl: () => {
        opened = true
        fake.spawns[0].send({ method: 'account/login/completed', params: { loginId: 'test', success: true } })
      },
    })
    assert.equal(opened, code !== 'invalid')
    assert.equal(outcome.code, code)
    assert.equal(outcome.ok, code === 'ready')
  }
})

test('controlled live Codex CLI handshake, isolation, image probe, and full ACTION_OUTPUT_SCHEMA plan()', async (t) => {
  if (process.env.SKYDIVE_TEST_LIVE_CODEX !== '1') return t.skip('Set SKYDIVE_TEST_LIVE_CODEX=1 to use Codex account quota')
  const cli = await detectCodexCli()
  if (!cli) {
    t.skip('Codex CLI not installed in this environment')
    return
  }
  const status = await readCodexStatus({ binary: cli.binary, timeoutMs: 15000 })
  assert.equal(status.installed, true)
  assert.equal(status.isolated, true, `Expected live Codex CLI ${cli.version} to pass isolation verification`)
  assert.doesNotMatch(JSON.stringify(status), /@/)
  if (!status.loggedIn) return

  const probeCode = await probeCodex({ binary: cli.binary, image: BLUE_PNG, timeout: 30000 })
  assert.equal(probeCode, 'vision', `Expected built-in blue-square probe to return vision, got ${probeCode}`)

  // Real live plan() using the full strict ACTION_OUTPUT_SCHEMA on an opaque magenta rectangle (center 225, 733).
  const runtime = createCodexRuntime({ binary: cli.binary })
  try {
    const actions = await runtime.plan(
      { model: 'codex', codex: true, effort: 'low' },
      {
        goal: 'Click the center of the magenta rectangle',
        history: [],
        memory: [],
        rounds: 1,
        screenshotSize: { width: 400, height: 300 },
        config: { desktop: true, guide: false, instructions: '' },
      },
      makeScenePng(40, 180),
      new AbortController().signal,
    )
    assert.ok(Array.isArray(actions) && actions.length >= 1)
    assert.equal(actions[0].name, 'click')
    assert.ok(Math.abs(actions[0].x - 225) <= 60, `Expected x near 225, got ${actions[0].x}`)
    assert.ok(Math.abs(actions[0].y - 733) <= 60, `Expected y near 733, got ${actions[0].y}`)
  } finally {
    runtime.close()
  }
})
