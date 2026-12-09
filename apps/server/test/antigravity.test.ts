import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventPayload } from '@cc-desk-tunnel/protocol';
import {
  TurnTimingTracker,
  antigravityAccountLogout,
  antigravityAccountStatus,
  antigravityDeleteSession,
  antigravityForkSession,
  antigravityPrepareTerminal,
  estimateAntigravityCostUsd,
  extractToolOutput,
  loadAntigravityPricing,
  mapAcpConfigToCapabilities,
  mapAcpModeToProtocol,
  mapProtocolModeToAcp,
  parseAntigravityUsage,
  readAgySessionId,
  readAntigravityStatus,
  runAntigravity,
} from '../src/antigravity.ts';
import { clearServiceVariables, environmentConfig } from '../src/config.ts';
import { NativeInput } from '../src/native-input.ts';
import { UsageLog } from '../src/usage.ts';
import { DatabaseSync } from 'node:sqlite';

function writeFakeAcpScript(dir: string) {
  const scriptPath = join(dir, 'fake-agy.mjs');
  const script = `
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
let permPending = new Map();
let nextReqId = 1;
const configOptions = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'gemini-4-neon',
    options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    ],
  },
  {
    id: 'thought_level',
    name: 'Thinking Level',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ],
  },
  {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'accept-edits', name: 'Accept edits' },
      { value: 'plan', name: 'Plan' },
    ],
  },
];

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id != null && permPending.has(msg.id)) {
    const resolve = permPending.get(msg.id);
    permPending.delete(msg.id);
    resolve(msg.result);
    return;
  }
  if (msg.method === 'initialize') {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Fake Antigravity ACP', version: '1.5.24' },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }
  if (msg.method === 'logout') {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/list') {
    if (process.env.FAKE_UNAUTH === '1') {
      send({ id: msg.id, error: { code: -32000, message: 'Authentication required' } });
    } else {
      send({ id: msg.id, result: { sessions: [] } });
    }
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    const sid = msg.params?.sessionId || '11111111-1111-4111-8111-111111111111';
    send({
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions,
        _meta: { antigravity: { tier: { name: 'Google AI Pro' } } },
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'compact', description: 'Compact context' }],
        },
      },
    });
    return;
  }
  if (msg.method === 'session/fork') {
    send({
      id: msg.id,
      result: {
        sessionId: '22222222-2222-4222-8222-222222222222',
        configOptions,
      },
    });
    return;
  }
  if (msg.method === 'session/close') {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    for (const opt of configOptions) {
      if (opt.id === msg.params.configId) opt.currentValue = msg.params.value;
    }
    send({ id: msg.id, result: { configOptions } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    send({
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'session_info_update', title: 'Test Title' } },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } },
      },
    });
    const toolId = 'call_1';
    send({
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: toolId,
          name: 'run_command',
          status: 'pending',
          rawInput: { CommandLine: 'echo hi' },
        },
      },
    });
    const reqId = String(nextReqId++);
    permPending.set(reqId, (permResult) => {
      const allowed = permResult?.outcome?.optionId === 'allow';
      send({
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: toolId,
            name: 'run_command',
            status: allowed ? 'completed' : 'denied',
            rawOutput: { output: allowed ? 'hi\\n' : 'denied', exit_code: allowed ? 0 : 1 },
          },
        },
      });
      send({
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? 'DONE' : 'DENIED' } },
        },
      });
      send({
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 1000, size: 100000 } },
      });
      send({
        id: msg.id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 800, outputTokens: 20, cachedReadTokens: 100, cachedWriteTokens: 0 },
        },
      });
    });
    send({
      id: reqId,
      method: 'session/request_permission',
      params: {
        sessionId: sid,
        toolCall: { toolCallId: toolId, name: 'run_command', rawInput: { CommandLine: 'echo hi' } },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
  }
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = join(dir, 'fake-agy.cmd');
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = join(dir, 'fake-agy.sh');
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
    mode: 0o755,
  });
  return shPath;
}

test('environmentConfig accepts PROXY_ADAPTER=antigravity and clears AGY vars', () => {
  const env: NodeJS.ProcessEnv = {
    PROXY_ADAPTER: 'antigravity',
    PROXY_TOKEN: 'a'.repeat(32),
    PROXY_TLS_MODE: 'reverse-proxy',
    AGY_PATH: '/custom/bin/agy',
    AGY_MODEL: 'gemini-4-neon',
  };
  const { options, native } = environmentConfig(env, '/tmp/data');
  assert.equal(native, true);
  assert.equal(options.claude?.backend, 'antigravity');
  assert.equal(options.claude?.executable, '/custom/bin/agy');
  assert.equal(options.claude?.model, 'gemini-4-neon');
  assert.equal(options.updates?.repository, 'tatianapuatynakaya/cc-desk-tunnel');
  assert.equal(options.updates?.skipClaudeCli, true);

  const disabled = environmentConfig({ ...env, PROXY_RELEASE_REPO: 'none' }, '/tmp/data');
  assert.equal(disabled.options.updates, undefined);

  clearServiceVariables(env);
  assert.equal(env.AGY_PATH, undefined);
  assert.equal(env.AGY_MODEL, undefined);
  assert.equal(env.PROXY_ADAPTER, undefined);
});

test('mode mapping and tool output extraction helpers work', () => {
  assert.equal(mapProtocolModeToAcp('acceptEdits'), 'accept-edits');
  assert.equal(mapProtocolModeToAcp('plan'), 'plan');
  assert.equal(mapProtocolModeToAcp('auto', ['default', 'accept-edits']), 'accept-edits');
  assert.equal(mapProtocolModeToAcp('auto', ['default', 'auto']), 'auto');
  assert.equal(mapAcpModeToProtocol('accept-edits'), 'acceptEdits');
  assert.equal(mapAcpModeToProtocol('default', true), 'bypassPermissions');

  assert.deepEqual(extractToolOutput({ rawOutput: { output: 'ok', exit_code: 0 } }), {
    output: 'ok',
    exitCode: 0,
  });
  assert.deepEqual(
    extractToolOutput({ content: [{ type: 'content', content: { type: 'text', text: 'hello' } }] }),
    { output: 'hello', exitCode: null },
  );

  const caps = mapAcpConfigToCapabilities(
    [
      { id: 'model', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
      { id: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] },
    ],
    [{ name: '/compact', description: 'Compact' }],
    'Google AI Pro',
  );
  assert.equal(caps.models[0]?.value, 'gemini-4-neon');
  assert.deepEqual(caps.models[0]?.supportedEffortLevels, ['low', 'high']);
  assert.deepEqual(caps.commands, ['compact']);

  const quotaWindows = parseAntigravityUsage(
    [
      'Gemini Models\tWeekly Limit Remaining\t69%\t2026-12-11T05:42:28Z',
      'Gemini Models\tFive Hour Limit Remaining\t74%\t2026-12-05T10:06:46Z',
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
      'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
    ].join('\n'),
  );
  assert.deepEqual(quotaWindows, [
    { name: 'five_hour', utilization: 26, resetsAt: '2026-12-05T10:06:46Z' },
    { name: 'seven_day', utilization: 31, resetsAt: '2026-12-11T05:42:28Z' },
    { name: 'Claude and GPT (5h)', utilization: 0, resetsAt: null },
    { name: 'seven_day:Claude and GPT', utilization: 0, resetsAt: null },
  ]);

  // Pricing estimation: longest prefix, cache read, and longContext tier
  const neonCost = estimateAntigravityCostUsd('gemini-4-neon-high', {
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    cacheReadTokens: 1_000_000,
    cacheCreationTokens: 0,
  });
  assert.equal(neonCost, 4.65);

  const customDir = mkdtempSync(join(tmpdir(), 'agy-price-'));
  try {
    const customFile = join(customDir, 'pricing.json');
    writeFileSync(
      customFile,
      JSON.stringify({
        models: {
          'gemini-4-neon': {
            input: 1.0,
            output: 2.0,
            cacheRead: 0.1,
            longContext: { threshold: 200_000, input: 2.0, output: 4.0, cacheRead: 0.2 },
          },
        },
      }),
    );
    const loaded = loadAntigravityPricing(customFile);
    assert.equal(
      estimateAntigravityCostUsd(
        'gemini-4-neon-xhigh',
        { inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 0, cacheCreationTokens: 0 },
        loaded,
      ),
      0.2,
    );
    assert.equal(
      estimateAntigravityCostUsd(
        'gemini-4-neon-xhigh',
        { inputTokens: 250_000, outputTokens: 50_000, cacheReadTokens: 0, cacheCreationTokens: 0 },
        loaded,
      ),
      0.7,
    );
  } finally {
    rmSync(customDir, { recursive: true, force: true });
  }

  // TurnTimingTracker: deducts tool pause and computes accurate visible tok/s despite flushed thought chunks
  const tracker = new TurnTimingTracker(1000);
  tracker.onThoughtChunk(5478); // thought summary flushed at +4478ms
  tracker.onToolStart('t1', 5500);
  tracker.onToolEnd('t1', 15500); // 10s tool/approval wait
  tracker.onMessageChunk(16000);
  tracker.onMessageChunk(17370); // 1370ms visible streaming for 147 visible tokens (352 total, 205 thought)
  const timing = tracker.finish(17420, 352, 205);
  assert.equal(timing.durationMs, 6420); // 16420ms total - 10000ms tool pause
  assert.ok(timing.ttftMs !== null && timing.ttftMs > 0);
  const tokPerSec = 352 / ((timing.durationMs - timing.ttftMs!) / 1000);
  assert.ok(tokPerSec > 100 && tokPerSec < 115, `expected ~107 tok/s, got ${tokPerSec}`);

  // Single-chunk short reply omits tok/s (ttftMs === null) instead of producing huge spikes
  const shortTracker = new TurnTimingTracker(1000);
  shortTracker.onMessageChunk(1500);
  const shortTiming = shortTracker.finish(1505, 10, 0);
  assert.equal(shortTiming.ttftMs, null);
});

test('runAntigravity drives ACP turn, permission approval, fork, status, and terminal prep', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-test-'));
  try {
    const fakeExe = writeFakeAcpScript(tmp);
    const dataDir = join(tmp, 'data');
    const proxySessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const events: EventPayload[] = [];
    const input = new NativeInput(proxySessionId, (e) => events.push(e));
    input.submit('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'hello');
    const controller = new AbortController();

    let approvedToolId = '';
    let endedTurnTokens = 0;
    const db = new DatabaseSync(':memory:');
    const usageLog = new UsageLog(db);

    const status = await runAntigravity(
      { backend: 'antigravity', executable: fakeExe },
      {
        sessionId: proxySessionId,
        nativeRoot: proxySessionId,
        projectPath: 'E:\\demo',
        permissionMode: 'acceptEdits',
        model: 'gemini-4-carbon',
        effort: 'low',
        input,
        dataDir,
        resume: false,
        signal: controller.signal,
        emit: (e) => events.push(e),
        approve: async (toolId) => {
          approvedToolId = toolId;
          return { allowed: true };
        },
        waiting: () => {},
        turnEnded: (t) => {
          endedTurnTokens = t.outputTokens;
        },
        recordUsage: (entry) => usageLog.recordRequest(entry),
        controls: {},
      },
    );

    assert.equal(status, 'completed');
    assert.equal(approvedToolId, 'call_1');
    assert.equal(endedTurnTokens, 20);
    const recordedStats = usageLog.sessionStats(proxySessionId);
    assert.equal(recordedStats.requests, 1);
    assert.equal(recordedStats.inputTokens, 800);
    assert.equal(recordedStats.outputTokens, 20);
    assert.equal(recordedStats.cacheReadTokens, 100);
    assert.ok(recordedStats.costUsd > 0);
    db.close();
    assert.equal(readAgySessionId(dataDir, proxySessionId), '11111111-1111-4111-8111-111111111111');
    assert.ok(events.some((e) => e.type === 'native.session' && e.model === 'gemini-4-carbon'));
    assert.ok(events.some((e) => e.type === 'thinking.delta' && e.text === 'thinking...'));
    assert.ok(events.some((e) => e.type === 'text.delta' && e.text === 'DONE'));
    assert.ok(
      events.some((e) => e.type === 'tool.result' && e.status === 'completed' && e.exitCode === 0),
    );
    assert.ok(events.some((e) => e.type === 'native.title' && e.title === 'Test Title'));
    assert.ok(events.some((e) => e.type === 'native.metrics' && e.context?.usedTokens === 1000));

    // Fork test
    const forkedProxyId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const forked = await antigravityForkSession(
      { backend: 'antigravity', executable: fakeExe },
      dataDir,
      proxySessionId,
      proxySessionId,
      forkedProxyId,
    );
    assert.equal(forked, true);
    assert.equal(readAgySessionId(dataDir, forkedProxyId), '22222222-2222-4222-8222-222222222222');

    // Status & account tests
    const statusEvents = await readAntigravityStatus(
      { backend: 'antigravity', executable: fakeExe },
      dataDir,
      proxySessionId,
      proxySessionId,
      controller.signal,
    );
    assert.ok(statusEvents.some((e) => e.type === 'native.capabilities'));
    const acct = await antigravityAccountStatus({ backend: 'antigravity', executable: fakeExe });
    assert.equal(acct.loggedIn, true);
    await antigravityAccountLogout({
      backend: 'antigravity',
      executable: fakeExe,
      environment: { HOME: tmp },
    });

    // Terminal preparation writes AGENTS.md and passes --conversation
    const term = antigravityPrepareTerminal(
      { backend: 'antigravity', executable: fakeExe },
      dataDir,
      proxySessionId,
      {
        id: proxySessionId,
        title: 'Test',
        projectPath: 'E:\\demo',
        permissionMode: 'acceptEdits',
        model: 'gemini-4-neon',
        effort: 'high',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        activeRun: null,
        autoTitle: true,
      },
      {},
    );
    assert.ok(term.args.includes('--conversation'));
    assert.ok(term.args.includes('11111111-1111-4111-8111-111111111111'));
    assert.ok(readFileSync(join(term.cwd, 'AGENTS.md'), 'utf8').includes('run_command'));

    antigravityDeleteSession(dataDir, proxySessionId);
    assert.equal(readAgySessionId(dataDir, proxySessionId), undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
