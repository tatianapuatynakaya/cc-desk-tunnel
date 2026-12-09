import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn as spawnPty } from 'node-pty';
import type { McpHttpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { phrase, type Words } from '@cc-desk-tunnel/i18n';
import type {
  AccountQuota,
  AccountState,
  Effort,
  EventPayload,
  NativeCapabilities,
  NativeMetrics,
  NativeSettings,
  PermissionMode,
  Session,
} from '@cc-desk-tunnel/protocol';
import { effortSchema } from '@cc-desk-tunnel/protocol';
import { prepareNativeDirectory, quotas, sshPath } from './claude.ts';
import type { ClaudeOptions, ClaudeRun } from './claude.ts';
import type { Execution } from './device-terms.ts';
import { said } from './errors.ts';
import { definedEnvironment } from './native-terminal.ts';
import type { TerminalSpawner } from './native-terminal.ts';
import { sessionPrompt } from './session-prompt.ts';
import type { SessionMcpPrompt } from './session-prompt.ts';

type JsonRecord = Record<string, unknown>;

type AcpConfigOptionValue = {
  value: string;
  name?: string;
  description?: string;
};

type AcpConfigOption = {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: AcpConfigOptionValue[];
};

type AcpAvailableCommand = {
  name?: string;
  description?: string;
  input?: { hint?: string };
};

type AcpPermissionOption = {
  optionId: string;
  name?: string;
  kind?: string;
};

type AcpSessionResult = {
  sessionId?: string;
  models?: {
    availableModels?: Array<{ modelId: string; name?: string }>;
    currentModelId?: string;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: Array<{ id: string; name?: string; description?: string }>;
  };
  configOptions?: AcpConfigOption[];
  _meta?: {
    antigravity?: {
      tier?: { name?: string; id?: string };
    };
  };
};

type AcpPromptUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
};

type AcpPromptResult = {
  stopReason?: string;
  usage?: AcpPromptUsage;
};

const AGY_SESSIONS_DIR = 'agy-sessions';

export type ModelPrice = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  longContext?: {
    threshold: number;
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
};

// Default public API reference rates (USD per 1M tokens).
// Users can override or extend these anytime in `/data/config/pricing.json` (hot-reloaded without restarting).
export const DEFAULT_ANTIGRAVITY_PRICING: Record<string, ModelPrice> = {
  'gemini-4-carbon': { input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 0 },
  'gemini-4-argon': { input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 0 },
  'gemini-4-neon': { input: 3.0, output: 15.0, cacheRead: 0.15, cacheWrite: 0 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
  'gemini-pro-orchestrator-neon': { input: 3.0, output: 15.0, cacheRead: 0.15, cacheWrite: 0 },
  'gemini-pro-orchestrator-argon': { input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 0 },
  'gemini-pro-orchestrator': { input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 0 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
  'gemini-3.7-flash': { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
  'gemini-3.6-flash': { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
  'claude-opus-5-5': { input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 5.0 },
  'claude-sonnet-5-5': { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
};

let cachedPricingFile: {
  path: string;
  mtimeMs: number;
  models: Record<string, ModelPrice>;
} | null = null;

export function defaultPricingPath(dataDir: string) {
  return join(dirname(dataDir), 'config', 'pricing.json');
}

export function loadAntigravityPricing(
  pricingPath: string,
  { seedIfMissing = true }: { seedIfMissing?: boolean } = {},
): Record<string, ModelPrice> {
  if (!existsSync(pricingPath)) {
    if (seedIfMissing) {
      try {
        mkdirSync(dirname(pricingPath), { recursive: true, mode: 0o700 });
        writeFileSync(
          pricingPath,
          `${JSON.stringify(
            {
              _comment:
                'USD per 1M tokens. Longest prefix matches model IDs (e.g. gemini-4-neon matches gemini-4-neon-high). Edits take effect immediately without restart.',
              models: DEFAULT_ANTIGRAVITY_PRICING,
            },
            null,
            2,
          )}\n`,
          { mode: 0o600 },
        );
      } catch {
        // Ignore if directory is read-only; fall back to built-in defaults.
      }
    }
    return DEFAULT_ANTIGRAVITY_PRICING;
  }

  try {
    const mtimeMs = statSync(pricingPath).mtimeMs;
    if (
      cachedPricingFile &&
      cachedPricingFile.path === pricingPath &&
      cachedPricingFile.mtimeMs === mtimeMs
    ) {
      return cachedPricingFile.models;
    }
    const raw = JSON.parse(readFileSync(pricingPath, 'utf8')) as
      { models?: Record<string, ModelPrice> } | Record<string, ModelPrice>;
    const custom =
      raw &&
      typeof raw === 'object' &&
      'models' in raw &&
      raw.models &&
      typeof raw.models === 'object'
        ? raw.models
        : (raw as Record<string, ModelPrice>);
    const merged: Record<string, ModelPrice> = { ...DEFAULT_ANTIGRAVITY_PRICING };
    for (const [key, value] of Object.entries(custom)) {
      if (
        !key.startsWith('_') &&
        value &&
        typeof value === 'object' &&
        typeof value.input === 'number' &&
        typeof value.output === 'number'
      ) {
        merged[key.toLowerCase()] = value;
      }
    }
    cachedPricingFile = { path: pricingPath, mtimeMs, models: merged };
    return merged;
  } catch {
    return DEFAULT_ANTIGRAVITY_PRICING;
  }
}

export function estimateAntigravityCostUsd(
  model: string,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
  },
  pricing: Record<string, ModelPrice> = DEFAULT_ANTIGRAVITY_PRICING,
): number {
  const normalized = model.trim().toLowerCase();
  if (!normalized) return 0;
  let matchedKey = '';
  for (const key of Object.keys(pricing)) {
    const k = key.toLowerCase();
    if (
      (normalized === k || normalized.startsWith(`${k}-`) || normalized.startsWith(k)) &&
      k.length > matchedKey.length
    ) {
      matchedKey = key;
    }
  }
  const price = matchedKey ? pricing[matchedKey] : undefined;
  if (!price) return 0;
  const totalInput = usage.inputTokens + usage.cacheReadTokens;
  const tier =
    price.longContext && totalInput > price.longContext.threshold ? price.longContext : price;
  const cost =
    (usage.inputTokens * tier.input +
      usage.outputTokens * tier.output +
      usage.cacheReadTokens * (tier.cacheRead ?? 0) +
      usage.cacheCreationTokens * (tier.cacheWrite ?? 0)) /
    1_000_000;
  return Number.isFinite(cost) && cost > 0 ? Math.round(cost * 1e6) / 1e6 : 0;
}

function agySessionFile(dataDir: string, proxySessionId: string) {
  return join(dataDir, AGY_SESSIONS_DIR, `${proxySessionId}.txt`);
}

export function readAgySessionId(dataDir: string, proxySessionId: string): string | undefined {
  const path = agySessionFile(dataDir, proxySessionId);
  if (!existsSync(path)) return undefined;
  const value = readFileSync(path, 'utf8').trim();
  return value || undefined;
}

export function writeAgySessionId(dataDir: string, proxySessionId: string, agySessionId: string) {
  const dir = join(dataDir, AGY_SESSIONS_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(agySessionFile(dataDir, proxySessionId), `${agySessionId}\n`, { mode: 0o600 });
}

export function antigravityDeleteSession(dataDir: string, proxySessionId: string) {
  rmSync(agySessionFile(dataDir, proxySessionId), { force: true });
}

export function antigravityInstructionsPath() {
  return join(homedir(), '.gemini', 'GEMINI.md');
}

export function emptyAntigravitySettings(): NativeSettings {
  return {
    autoCompactEnabled: null,
    autoCompactWindow: null,
    alwaysThinkingEnabled: null,
    showThinkingSummaries: null,
    fastMode: null,
    autoContinueAtUsageLimit: null,
    switchModelsOnFlag: null,
    autoMemoryEnabled: null,
    fileCheckpointingEnabled: null,
    promptCacheTtl: null,
    language: null,
    precomputeCompactionEnabled: null,
    autoDreamEnabled: null,
    subagentPromptCacheTtl: null,
    fallbackModel: null,
    askUserQuestionTimeout: null,
    bashOutputMaxChars: null,
    attribution: null,
    includeGitInstructions: null,
    enableArtifact: null,
    toolSearch: null,
    todoTools: null,
    denyInsteadOfPrompting: null,
    blockWritesOutsideWorkingDirectories: null,
  };
}

export function mapProtocolModeToAcp(
  mode: PermissionMode,
  availableModes: string[] = ['default', 'accept-edits', 'plan'],
): string {
  if (mode === 'bypassPermissions')
    return availableModes.includes('accept-edits') ? 'accept-edits' : 'default';
  if (mode === 'acceptEdits')
    return availableModes.includes('accept-edits') ? 'accept-edits' : 'default';
  if (mode === 'plan') return availableModes.includes('plan') ? 'plan' : 'default';
  if (mode === 'auto') {
    if (availableModes.includes('auto')) return 'auto';
    if (availableModes.includes('accept-edits')) return 'accept-edits';
    return 'default';
  }
  return 'default';
}

export function mapAcpModeToProtocol(acpMode: string | undefined, bypass = false): PermissionMode {
  if (bypass) return 'bypassPermissions';
  switch (acpMode) {
    case 'accept-edits':
      return 'acceptEdits';
    case 'plan':
      return 'plan';
    case 'auto':
      return 'auto';
    default:
      return 'default';
  }
}

function asEffort(value: string | undefined): Effort | undefined {
  if (!value) return undefined;
  const parsed = effortSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function mapAcpConfigToCapabilities(
  configOptions: AcpConfigOption[] = [],
  availableCommands: AcpAvailableCommand[] = [],
  tierName?: string,
  configuredModel?: string,
): NativeCapabilities {
  const modelOpt = configOptions.find((opt) => opt.id === 'model' || opt.category === 'model');
  const effortOpt = configOptions.find(
    (opt) => opt.id === 'thought_level' || opt.category === 'thought_level',
  );
  const supportedEffortLevels: Effort[] = (effortOpt?.options ?? [])
    .map((o) => asEffort(o.value))
    .filter((v): v is Effort => v !== undefined);

  const models: NativeCapabilities['models'] = (modelOpt?.options ?? []).map((opt) => ({
    value: opt.value,
    displayName: opt.name ?? opt.value,
    description: opt.description ?? '',
    source: 'native' as const,
    supportedEffortLevels,
  }));

  if (configuredModel && !models.some((m) => m.value === configuredModel)) {
    models.unshift({
      value: configuredModel,
      displayName: configuredModel,
      description: '',
      source: 'configured',
      supportedEffortLevels,
    });
  }

  const commandDetails = availableCommands
    .filter(
      (cmd): cmd is AcpAvailableCommand & { name: string } =>
        typeof cmd.name === 'string' && !!cmd.name,
    )
    .map((cmd) => ({
      name: cmd.name.replace(/^\//, ''),
      description: cmd.description ?? '',
      argumentHint: cmd.input?.hint ?? '',
    }));

  return {
    type: 'native.capabilities',
    models,
    account: {
      subscriptionType: tierName || 'Antigravity',
      apiProvider: 'antigravity',
    },
    commands: commandDetails.map((c) => c.name),
    commandDetails,
  };
}

export function extractToolOutput(update: JsonRecord): { output: string; exitCode: number | null } {
  const rawOutput = update.rawOutput;
  let exitCode: number | null = null;
  if (rawOutput && typeof rawOutput === 'object') {
    const record = rawOutput as JsonRecord;
    if (typeof record.exit_code === 'number') exitCode = record.exit_code;
    else if (typeof record.exitCode === 'number') exitCode = record.exitCode;
    if (typeof record.output === 'string') return { output: record.output, exitCode };
    if (typeof record.error === 'string') return { output: record.error, exitCode };
  }
  if (Array.isArray(update.content)) {
    const texts: string[] = [];
    for (const entry of update.content) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as JsonRecord;
      if (item.type === 'text' && typeof item.text === 'string') {
        texts.push(item.text);
      } else if (item.type === 'content' && item.content && typeof item.content === 'object') {
        const inner = item.content as JsonRecord;
        if (inner.type === 'text' && typeof inner.text === 'string') texts.push(inner.text);
      } else if (item.type === 'diff' && typeof item.path === 'string') {
        texts.push(`Updated ${item.path}`);
      }
    }
    if (texts.length) return { output: texts.join('\n'), exitCode };
  }
  if (typeof rawOutput === 'string') return { output: rawOutput, exitCode };
  if (rawOutput !== undefined) return { output: JSON.stringify(rawOutput, null, 2), exitCode };
  return { output: '', exitCode };
}

function buildAgySystemPrompt(
  projectPath: string,
  sessionId: string,
  execution?: Execution,
  help?: string,
  mcp?: SessionMcpPrompt,
) {
  const base = sessionPrompt(projectPath, sessionId, execution, help, mcp);
  return [
    base,
    '',
    '## Antigravity tool mapping',
    'Your shell execution tool is `run_command` (equivalent to the Bash tool referenced above). Use `run_command` to run `ssh`, `scp`, `sftp`, `devices`, and `forward` against the user computers.',
  ].join('\n');
}

function toAcpMcpServers(mcpServers?: Record<string, McpHttpServerConfig>) {
  if (!mcpServers) return [];
  return Object.entries(mcpServers).map(([name, cfg]) => ({
    name,
    type: 'http',
    url: cfg.url,
    headers: Object.entries(cfg.headers ?? {}).map(([headerName, value]) => ({
      name: headerName,
      value,
    })),
  }));
}

type PendingCall = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
};

export class AgyAcpClient {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private closed = false;
  stderr = '';
  onUpdate?: (sessionId: string, update: JsonRecord) => void;
  onPermission?: (params: {
    sessionId: string;
    toolCall?: JsonRecord;
    options?: AcpPermissionOption[];
  }) => Promise<{ outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }>;

  constructor(
    executable: string,
    args: string[],
    options: { cwd: string; env: Record<string, string> },
  ) {
    this.proc = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable) ? { shell: true } : {}),
    });
    this.proc.stderr.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-8192);
    });
    const rl = createInterface({ input: this.proc.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg: JsonRecord;
      try {
        msg = JSON.parse(line) as JsonRecord;
      } catch {
        return;
      }
      if (typeof msg.id === 'number' && this.pending.has(msg.id) && !('method' in msg)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) {
          const errObj = msg.error as JsonRecord;
          const code = errObj.code !== undefined ? `[${errObj.code}] ` : '';
          entry.reject(new Error(`${code}${String(errObj.message ?? JSON.stringify(errObj))}`));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }
      if (msg.method === 'session/update') {
        const params = (msg.params ?? {}) as JsonRecord;
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
        const update = (params.update ?? {}) as JsonRecord;
        this.onUpdate?.(sessionId, update);
        return;
      }
      if (msg.method === 'session/request_permission' && msg.id !== undefined) {
        const requestId = msg.id;
        const params = (msg.params ?? {}) as {
          sessionId: string;
          toolCall?: JsonRecord;
          options?: AcpPermissionOption[];
        };
        void (async () => {
          try {
            const result = this.onPermission
              ? await this.onPermission(params)
              : { outcome: { outcome: 'cancelled' as const } };
            this.write({ id: requestId, result });
          } catch {
            this.write({ id: requestId, result: { outcome: { outcome: 'cancelled' } } });
          }
        })();
      }
    });
    const rejectAll = (reason: Error) => {
      this.closed = true;
      for (const entry of this.pending.values()) entry.reject(reason);
      this.pending.clear();
    };
    this.proc.on('error', (error) => rejectAll(error));
    this.proc.on('exit', (code, signal) => {
      rejectAll(
        new Error(
          this.stderr.trim() ||
            `Antigravity ACP exited (${signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`}).`,
        ),
      );
    });
  }

  private write(payload: JsonRecord) {
    if (this.closed || this.proc.stdin.destroyed) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  }

  call<T = unknown>(method: string, params?: JsonRecord): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Antigravity ACP process is closed.'));
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      this.write({ id, method, ...(params !== undefined ? { params } : {}) });
    });
  }

  notify(method: string, params?: JsonRecord) {
    this.write({ method, ...(params !== undefined ? { params } : {}) });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.proc.stdin.end();
    } catch {}
    try {
      this.proc.kill('SIGTERM');
    } catch {}
    setTimeout(() => {
      try {
        if (!this.proc.killed) this.proc.kill('SIGKILL');
      } catch {}
    }, 2000).unref();
  }
}

let cachedCapabilities: {
  models: NativeCapabilities['models'];
  tierName?: string;
  commands: AcpAvailableCommand[];
} | null = null;

function buildSpawnEnv(options: ClaudeOptions, run?: Pick<ClaudeRun, 'ssh'>) {
  return {
    ...definedEnvironment(process.env),
    ...options.environment,
    ...(run?.ssh ? sshPath(run.ssh, process.env.PATH) : {}),
  };
}

export class TurnTimingTracker {
  private startedAt: number;
  private activeTools = new Set<string>();
  private toolPausedSince: number | null = null;
  private toolPausedMs = 0;
  private msgChunkCount = 0;
  private msgBurstStart: number | null = null;
  private msgBurstEnd: number | null = null;
  private msgStreamedMs = 0;

  constructor(startedAt: number) {
    this.startedAt = startedAt;
  }

  private flushMsgBurst() {
    if (
      this.msgBurstStart !== null &&
      this.msgBurstEnd !== null &&
      this.msgBurstEnd > this.msgBurstStart
    ) {
      this.msgStreamedMs += this.msgBurstEnd - this.msgBurstStart;
    }
    this.msgBurstStart = null;
    this.msgBurstEnd = null;
  }

  private resumeFromTools(now: number) {
    if (this.toolPausedSince !== null) {
      this.toolPausedMs += Math.max(0, now - this.toolPausedSince);
      this.toolPausedSince = null;
      this.activeTools.clear();
    }
  }

  onMessageChunk(now: number) {
    this.resumeFromTools(now);
    this.msgChunkCount++;
    if (this.msgBurstStart === null) this.msgBurstStart = now;
    this.msgBurstEnd = now;
  }

  onThoughtChunk(now: number) {
    this.resumeFromTools(now);
  }

  onToolStart(toolId: string, now: number) {
    this.flushMsgBurst();
    if (this.activeTools.size === 0 && this.toolPausedSince === null) {
      this.toolPausedSince = now;
    }
    this.activeTools.add(toolId);
  }

  onToolEnd(toolId: string, now: number) {
    this.activeTools.delete(toolId);
    if (this.activeTools.size === 0 && this.toolPausedSince !== null) {
      this.toolPausedMs += Math.max(0, now - this.toolPausedSince);
      this.toolPausedSince = null;
    }
  }

  finish(
    endedAt: number,
    outputTokens: number,
    thoughtTokens = 0,
  ): { durationMs: number; ttftMs: number | null } {
    this.flushMsgBurst();
    if (this.toolPausedSince !== null) {
      this.toolPausedMs += Math.max(0, endedAt - this.toolPausedSince);
      this.toolPausedSince = null;
    }
    const totalMs = Math.max(1, endedAt - this.startedAt);
    const pureModelMs = Math.max(1, totalMs - this.toolPausedMs);
    const visibleTokens = Math.max(0, outputTokens - Math.max(0, thoughtTokens));

    // Only compute streaming rate when visible text genuinely streamed across multiple chunks
    // (avoids huge tok/s spikes from single-chunk replies or summary-flushed thought chunks).
    if (
      this.msgChunkCount < 2 ||
      this.msgStreamedMs < 200 ||
      visibleTokens < 20 ||
      outputTokens <= 0
    ) {
      return { durationMs: pureModelMs, ttftMs: null };
    }

    // UsageLog computes `outputTokens / ((durationMs - ttftMs) / 1000)`.
    // Scale visible streaming time proportionally to total outputTokens (which include thoughtTokens)
    // so the reported tok/s reflects the real visible generation rate without inflating by flushed thoughts.
    const scaledStreamMs = Math.round(this.msgStreamedMs * (outputTokens / visibleTokens));
    if (scaledStreamMs >= pureModelMs) {
      return { durationMs: pureModelMs, ttftMs: null };
    }
    const ttftMs = Math.max(1, pureModelMs - scaledStreamMs);
    return { durationMs: pureModelMs, ttftMs };
  }
}

export async function runAntigravity(
  options: ClaudeOptions,
  run: ClaudeRun,
): Promise<'completed' | 'failed' | 'cancelled'> {
  const cwd = prepareNativeDirectory(options, run.dataDir, run.nativeRoot);
  const savedAgyId = run.resume ? readAgySessionId(run.dataDir, run.sessionId) : undefined;
  if (run.resume && !savedAgyId) {
    run.emit({
      type: 'run.error',
      code: 'native_context_missing',
      ...said(phrase('service:run.contextMissing')),
    });
    return 'failed';
  }

  const bypass = run.permissionMode === 'bypassPermissions';
  const acpMcps = toAcpMcpServers(run.mcpServers);
  const args = [
    'acp',
    ...(bypass ? ['--dangerously-skip-permissions'] : []),
    ...(acpMcps.length ? ['--process-per-session'] : []),
    ...(options.help ? ['--add-dir', options.help] : []),
  ];

  const client = new AgyAcpClient(options.executable, args, {
    cwd,
    env: buildSpawnEnv(options, run),
  });

  const tools = new Map<string, { id: string; name: string; finished: boolean; denied: boolean }>();
  let messageId: string = randomUUID();
  let agySessionId = savedAgyId ?? '';
  let currentModel = run.model ?? options.model ?? '';
  let currentEffort: Effort | null = run.effort ?? null;
  let currentMode: PermissionMode = run.permissionMode;
  let latestConfigOptions: AcpConfigOption[] = [];
  let latestCommands: AcpAvailableCommand[] = cachedCapabilities?.commands ?? [];
  let tierName = cachedCapabilities?.tierName;
  const contextState: { latest: { used: number; size: number } | null } = { latest: null };
  let turnTiming: TurnTimingTracker | null = null;
  let totalUsage = {
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let turnFailed = false;
  let failure: Error | undefined;

  const ensureTool = (toolId: string, name: string, rawInput: unknown) => {
    const existing = tools.get(toolId);
    const inputText =
      typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? {}, null, 2);
    if (existing) {
      if (rawInput !== undefined) run.emit({ type: 'tool.input', toolId, input: inputText });
      return existing;
    }
    const created = { id: toolId, name, finished: false, denied: false };
    tools.set(toolId, created);
    run.emit({
      type: 'tool.requested',
      toolId,
      name,
      input: inputText,
      target: 'Linux',
    });
    return created;
  };

  const emitCapabilities = () => {
    const caps = mapAcpConfigToCapabilities(
      latestConfigOptions,
      latestCommands,
      tierName,
      options.model,
    );
    cachedCapabilities = {
      models: caps.models,
      tierName,
      commands: latestCommands,
    };
    run.emit(caps);
  };

  client.onUpdate = (_sid, update) => {
    const kind = String(update.sessionUpdate ?? '');
    if (kind === 'agent_message_chunk') {
      const content = update.content as JsonRecord | undefined;
      if (content?.type === 'text' && typeof content.text === 'string' && content.text) {
        turnTiming?.onMessageChunk(Date.now());
        run.emit({ type: 'text.delta', messageId, text: content.text });
      }
      return;
    }
    if (kind === 'agent_thought_chunk') {
      const content = update.content as JsonRecord | undefined;
      if (content?.type === 'text' && typeof content.text === 'string' && content.text) {
        turnTiming?.onThoughtChunk(Date.now());
        run.emit({ type: 'thinking.delta', messageId, text: content.text });
      }
      return;
    }
    if (kind === 'tool_call') {
      const toolId = String(update.toolCallId ?? randomUUID());
      const name = String(update.name ?? update.title ?? 'tool');
      turnTiming?.onToolStart(toolId, Date.now());
      ensureTool(toolId, name, update.rawInput ?? update.args ?? {});
      return;
    }
    if (kind === 'tool_call_update') {
      const toolId = String(update.toolCallId ?? '');
      if (!toolId) return;
      const name = String(update.name ?? update.title ?? tools.get(toolId)?.name ?? 'tool');
      const tool = ensureTool(toolId, name, update.rawInput ?? update.args);
      const status = String(update.status ?? '');
      if (['completed', 'failed', 'cancelled', 'denied'].includes(status) && !tool.finished) {
        tool.finished = true;
        turnTiming?.onToolEnd(toolId, Date.now());
        const { output, exitCode } = extractToolOutput(update);
        const mappedStatus: 'completed' | 'failed' | 'denied' | 'cancelled' = tool.denied
          ? 'denied'
          : status === 'failed'
            ? 'failed'
            : status === 'cancelled'
              ? 'cancelled'
              : status === 'denied'
                ? 'denied'
                : 'completed';
        run.emit({
          type: 'tool.result',
          toolId,
          status: mappedStatus,
          output,
          exitCode,
        });
      }
      return;
    }
    if (kind === 'session_info_update') {
      const title = typeof update.title === 'string' ? update.title.trim() : '';
      if (title) run.emit({ type: 'native.title', title: title.slice(0, 120) });
      return;
    }
    if (kind === 'usage_update') {
      const used = Number(update.used);
      const size = Number(update.size);
      if (Number.isFinite(used) && Number.isFinite(size) && size > 0) {
        contextState.latest = { used, size };
      }
      return;
    }
    if (kind === 'available_commands_update') {
      if (Array.isArray(update.availableCommands)) {
        latestCommands = update.availableCommands as AcpAvailableCommand[];
        if (latestConfigOptions.length) emitCapabilities();
      }
      return;
    }
    if (kind === 'config_option_update') {
      if (Array.isArray(update.configOptions)) {
        latestConfigOptions = update.configOptions as AcpConfigOption[];
        const modeOpt = latestConfigOptions.find((c) => c.id === 'mode' || c.category === 'mode');
        if (modeOpt?.currentValue) {
          const nextMode = mapAcpModeToProtocol(modeOpt.currentValue, bypass);
          if (nextMode !== currentMode) {
            currentMode = nextMode;
            run.emit({ type: 'native.mode', permissionMode: nextMode });
          }
        }
      }
    }
  };

  client.onPermission = async ({ toolCall, options: permOptions = [] }) => {
    const toolId = String(toolCall?.toolCallId ?? randomUUID());
    const name = String(toolCall?.name ?? toolCall?.title ?? 'tool');
    turnTiming?.onToolStart(toolId, Date.now());
    const tool = ensureTool(toolId, name, toolCall?.rawInput ?? toolCall?.args ?? {});
    const decision = await run.approve(toolId, 'approval');
    if (run.signal.aborted) {
      return { outcome: { outcome: 'cancelled' } };
    }
    if (decision.allowed) {
      const allowOpt =
        permOptions.find((o) => o.kind === 'allow_once') ??
        permOptions.find((o) => String(o.kind ?? '').startsWith('allow')) ??
        permOptions[0];
      return { outcome: { outcome: 'selected', optionId: allowOpt?.optionId ?? 'allow' } };
    }
    tool.denied = true;
    const rejectOpt =
      permOptions.find((o) => o.kind === 'reject_once') ??
      permOptions.find((o) => String(o.kind ?? '').startsWith('reject')) ??
      permOptions.at(-1);
    return { outcome: { outcome: 'selected', optionId: rejectOpt?.optionId ?? 'deny' } };
  };

  const onAbort = () => {
    if (agySessionId) client.notify('session/cancel', { sessionId: agySessionId });
    setTimeout(() => client.close(), 1500).unref();
  };
  run.signal.addEventListener('abort', onAbort, { once: true });
  if (run.signal.aborted) onAbort();

  run.controls.refresh = async (asked) => {
    await refreshAntigravityQuota(options, { asked: Boolean(asked) });
  };

  try {
    const init = await client.call<{
      agentInfo?: { name?: string; version?: string };
    }>('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'cc-desk-tunnel', version: '0.3.25' },
      clientCapabilities: {},
    });

    const appendPrompt = buildAgySystemPrompt(
      run.projectPath,
      run.sessionId,
      run.execution,
      options.help,
      run.mcpPrompt,
    );
    const sessionMeta = {
      antigravity: {
        systemPrompt: { append: appendPrompt },
      },
    };

    const sessionRes = savedAgyId
      ? await client.call<AcpSessionResult>('session/resume', {
          sessionId: savedAgyId,
          cwd,
          mcpServers: acpMcps,
          _meta: sessionMeta,
        })
      : await client.call<AcpSessionResult>('session/new', {
          cwd,
          mcpServers: acpMcps,
          _meta: sessionMeta,
        });

    agySessionId = sessionRes.sessionId || savedAgyId || '';
    if (!agySessionId) throw new Error('Antigravity ACP did not return a sessionId.');
    writeAgySessionId(run.dataDir, run.sessionId, agySessionId);

    latestConfigOptions = sessionRes.configOptions ?? [];
    tierName = sessionRes._meta?.antigravity?.tier?.name ?? tierName;

    // Apply requested model, effort, and mode before starting the turn.
    const desiredModel = run.model ?? options.model ?? undefined;
    if (desiredModel) {
      const modelOpt = latestConfigOptions.find((c) => c.id === 'model' || c.category === 'model');
      if (modelOpt && modelOpt.currentValue !== desiredModel) {
        const setRes = await client
          .call<{ configOptions?: AcpConfigOption[] }>('session/set_config_option', {
            sessionId: agySessionId,
            configId: modelOpt.id,
            value: desiredModel,
          })
          .catch(() => undefined);
        if (setRes?.configOptions) latestConfigOptions = setRes.configOptions;
      }
    }

    if (run.effort) {
      const effortOpt = latestConfigOptions.find(
        (c) => c.id === 'thought_level' || c.category === 'thought_level',
      );
      if (
        effortOpt &&
        effortOpt.currentValue !== run.effort &&
        (effortOpt.options ?? []).some((o) => o.value === run.effort)
      ) {
        const setRes = await client
          .call<{ configOptions?: AcpConfigOption[] }>('session/set_config_option', {
            sessionId: agySessionId,
            configId: effortOpt.id,
            value: run.effort,
          })
          .catch(() => undefined);
        if (setRes?.configOptions) latestConfigOptions = setRes.configOptions;
      }
    }

    const modeOpt = latestConfigOptions.find((c) => c.id === 'mode' || c.category === 'mode');
    const availableModes = modeOpt?.options?.map((o) => o.value) ??
      sessionRes.modes?.availableModes?.map((m) => m.id) ?? ['default', 'accept-edits', 'plan'];
    const desiredAcpMode = mapProtocolModeToAcp(run.permissionMode, availableModes);
    if (modeOpt && modeOpt.currentValue !== desiredAcpMode) {
      const setRes = await client
        .call<{ configOptions?: AcpConfigOption[] }>('session/set_config_option', {
          sessionId: agySessionId,
          configId: modeOpt.id,
          value: desiredAcpMode,
        })
        .catch(() => undefined);
      if (setRes?.configOptions) latestConfigOptions = setRes.configOptions;
    }

    const activeModelOpt = latestConfigOptions.find(
      (c) => c.id === 'model' || c.category === 'model',
    );
    const activeEffortOpt = latestConfigOptions.find(
      (c) => c.id === 'thought_level' || c.category === 'thought_level',
    );
    const activeModeOpt = latestConfigOptions.find((c) => c.id === 'mode' || c.category === 'mode');

    currentModel =
      activeModelOpt?.currentValue ?? sessionRes.models?.currentModelId ?? currentModel;
    currentEffort = asEffort(activeEffortOpt?.currentValue) ?? currentEffort;
    currentMode = mapAcpModeToProtocol(
      activeModeOpt?.currentValue ?? sessionRes.modes?.currentModeId,
      bypass,
    );

    run.emit({
      type: 'native.session',
      nativeSessionId: agySessionId,
      model: currentModel,
      version: init.agentInfo?.version ?? '',
      requestedPermissionMode: run.permissionMode,
      permissionMode: currentMode,
      requestedEffort: run.effort,
      effort: currentEffort,
    });
    emitCapabilities();

    for await (const userMessage of run.input.stream()) {
      if (run.signal.aborted) break;
      const turnStartedAt = Date.now();
      turnTiming = new TurnTimingTracker(turnStartedAt);
      messageId = randomUUID();
      const promptContent =
        typeof userMessage.message.content === 'string'
          ? userMessage.message.content
          : JSON.stringify(userMessage.message.content);

      // Mark message received as soon as we submit it to ACP.
      run.input.observe({
        type: 'assistant',
        user_message_uuid: userMessage.uuid,
      } as never);

      const promptResult = await client.call<AcpPromptResult>('session/prompt', {
        sessionId: agySessionId,
        prompt: [{ type: 'text', text: promptContent }],
      });

      const turnEndedAt = Date.now();
      const turnUsage = promptResult.usage;
      const outTokens = turnUsage?.outputTokens ?? 0;
      const inTokens = turnUsage?.inputTokens ?? 0;
      const cacheRead = turnUsage?.cachedReadTokens ?? 0;
      const cacheWrite = turnUsage?.cachedWriteTokens ?? 0;
      const pricingFile = options.pricingPath ?? defaultPricingPath(run.dataDir);
      const pricingTable = loadAntigravityPricing(pricingFile);
      const turnCostUsd = estimateAntigravityCostUsd(
        currentModel || 'antigravity',
        {
          inputTokens: inTokens,
          outputTokens: outTokens,
          cacheReadTokens: cacheRead,
          cacheCreationTokens: cacheWrite,
        },
        pricingTable,
      );
      if (turnUsage) {
        totalUsage = {
          costUsd: Math.round((totalUsage.costUsd + turnCostUsd) * 1e6) / 1e6,
          inputTokens: totalUsage.inputTokens + inTokens,
          outputTokens: totalUsage.outputTokens + outTokens,
          cacheReadTokens: totalUsage.cacheReadTokens + cacheRead,
          cacheWriteTokens: totalUsage.cacheWriteTokens + cacheWrite,
        };
      }

      const promptId = userMessage.uuid ?? randomUUID();
      const thoughtTokens = turnUsage?.thoughtTokens ?? 0;
      const timing = turnTiming.finish(turnEndedAt, outTokens, thoughtTokens);
      turnTiming = null;
      run.recordUsage?.({
        at: turnEndedAt,
        sessionId: run.sessionId,
        model: currentModel || 'antigravity',
        inputTokens: inTokens,
        outputTokens: outTokens,
        cacheReadTokens: cacheRead,
        cacheCreationTokens: cacheWrite,
        costUsd: turnCostUsd,
        durationMs: timing.durationMs,
        ttftMs: timing.ttftMs,
        source: 'sdk',
        requestId: randomUUID(),
        promptId,
      });

      run.turnEnded({
        messageId: userMessage.uuid,
        startedAt: turnStartedAt,
        endedAt: turnEndedAt,
        requests: 1,
        outputTokens: outTokens,
        promptIds: [promptId],
        background: false,
      });

      const nowIso = new Date().toISOString();
      const ctx = contextState.latest;
      const contextPayload: NativeMetrics['context'] = ctx
        ? {
            model: currentModel || 'antigravity',
            usedTokens: ctx.used,
            windowTokens: ctx.size,
            percentage: Math.min(100, Math.round((ctx.used / ctx.size) * 1000) / 10),
            measuredAt: nowIso,
            categories: [
              { name: 'Used', tokens: ctx.used, kind: 'used' },
              {
                name: 'Free',
                tokens: Math.max(0, ctx.size - ctx.used),
                kind: 'free',
              },
            ],
          }
        : null;

      run.emit({
        type: 'native.metrics',
        context: contextPayload,
        usage: {
          costUsd: totalUsage.costUsd,
          inputTokens: totalUsage.inputTokens,
          outputTokens: totalUsage.outputTokens,
          cacheReadTokens: totalUsage.cacheReadTokens,
          cacheWriteTokens: totalUsage.cacheWriteTokens,
          measuredAt: nowIso,
        },
      });

      const syntheticResult = {
        type: 'result',
        is_error: promptResult.stopReason === 'error',
        user_message_uuid: userMessage.uuid,
      } as never;
      void refreshAntigravityQuota(options).catch(() => {});
      run.input.observe(syntheticResult);
      if (promptResult.stopReason === 'error') turnFailed = true;
      if (run.input.endTurn(syntheticResult, false)) {
        run.input.close();
        break;
      }
    }
  } catch (error) {
    failure = error instanceof Error ? error : new Error('Antigravity ACP run failed.');
  } finally {
    run.controls.refresh = undefined;
    run.controls.stopTask = undefined;
    run.controls.backgroundTask = undefined;
    run.controls.setMcpServers = undefined;
    run.input.close();
    run.signal.removeEventListener('abort', onAbort);
    client.close();
  }

  if (agySessionId) {
    run.emit({
      type: 'native.context',
      nativeSessionId: agySessionId,
      persisted: true,
      updatedAt: new Date().toISOString(),
    });
  }

  for (const tool of tools.values()) {
    if (!tool.finished) {
      const { message: output, phrase: note } = said(phrase('service:tool.endedUnknown'));
      run.emit({
        type: 'tool.result',
        toolId: tool.id,
        status: 'unknown',
        output,
        phrase: note,
        exitCode: null,
      });
    }
  }

  if (run.signal.aborted) return 'cancelled';
  if (failure || turnFailed) {
    run.emit({
      type: 'run.error',
      code: 'cli_process_failed',
      message:
        failure?.message ?? (client.stderr.trim() || 'Antigravity ACP exited with an error.'),
    });
    return 'failed';
  }
  return 'completed';
}

export async function readAntigravityStatus(
  options: ClaudeOptions,
  dataDir: string,
  nativeRoot: string,
  sessionId: string,
  signal: AbortSignal,
  { asked = false, previous = null }: { asked?: boolean; previous?: NativeMetrics['usage'] } = {},
): Promise<EventPayload[]> {
  void refreshAntigravityQuota(options, { asked }).catch(() => {});
  const cwd = prepareNativeDirectory(options, dataDir, nativeRoot);
  const client = new AgyAcpClient(options.executable, ['acp'], {
    cwd,
    env: buildSpawnEnv(options),
  });
  const timer = setTimeout(() => client.close(), 15_000);
  const onAbort = () => client.close();
  signal.addEventListener('abort', onAbort, { once: true });
  let commands: AcpAvailableCommand[] = [];
  client.onUpdate = (_sid, update) => {
    if (
      update.sessionUpdate === 'available_commands_update' &&
      Array.isArray(update.availableCommands)
    ) {
      commands = update.availableCommands as AcpAvailableCommand[];
    }
  };
  try {
    await client.call('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'cc-desk-tunnel', version: '0.3.25' },
      clientCapabilities: {},
    });
    const saved = readAgySessionId(dataDir, sessionId);
    const res = saved
      ? await client.call<AcpSessionResult>('session/resume', {
          sessionId: saved,
          cwd,
          mcpServers: [],
        })
      : await client.call<AcpSessionResult>('session/new', { cwd, mcpServers: [] });
    if (!saved && res.sessionId) {
      await client.call('session/close', { sessionId: res.sessionId }).catch(() => {});
    }
    const caps = mapAcpConfigToCapabilities(
      res.configOptions ?? [],
      commands,
      res._meta?.antigravity?.tier?.name,
      options.model,
    );
    cachedCapabilities = {
      models: caps.models,
      tierName: res._meta?.antigravity?.tier?.name,
      commands,
    };
    const metrics: NativeMetrics = {
      type: 'native.metrics',
      context: null,
      usage: previous,
    };
    return [caps, metrics];
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    client.close();
  }
}

type QuotaWindows = NonNullable<AccountQuota['rateLimits']>['windows'];

export function parseAntigravityUsage(output: string): QuotaWindows {
  const windows: QuotaWindows = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const [group, period, pctText, resetText] = cols;
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(pctText ?? '');
    if (!pctMatch) continue;
    const remaining = Number(pctMatch[1]);
    if (!Number.isFinite(remaining)) continue;
    const utilization = Math.max(0, Math.min(100, Math.round((100 - remaining) * 10) / 10));
    const parsedReset = resetText ? Date.parse(resetText) : NaN;
    // Ignore Unix epoch placeholder (`1970-01-01T00:00:00Z`) when a bucket hasn't been used yet.
    const resetsAt = Number.isFinite(parsedReset) && parsedReset > 86_400_000 ? resetText : null;
    const isGemini = /^gemini\b/i.test(group ?? '');
    const isFiveHour = /five\s*hour|5\s*hour/i.test(period ?? '');
    const isWeekly = /week/i.test(period ?? '');
    let name: string;
    if (isGemini && isFiveHour) name = 'five_hour';
    else if (isGemini && isWeekly) name = 'seven_day';
    else if (isWeekly) name = `seven_day:${group!.replace(/\s+models$/i, '')}`;
    else if (isFiveHour) name = `${group!.replace(/\s+models$/i, '')} (5h)`;
    else name = `${group} (${period})`;
    windows.push({ name, utilization, resetsAt });
  }
  const rank = (name: string) =>
    name === 'five_hour' ? 0 : name === 'seven_day' ? 1 : name.startsWith('seven_day:') ? 3 : 2;
  return windows.sort((a, b) => rank(a.name) - rank(b.name));
}

let lastQuotaReadAt = 0;
let pendingQuotaRead: Promise<void> | undefined;

export async function refreshAntigravityQuota(
  options: ClaudeOptions,
  { asked = false, minIntervalMs = 30_000 }: { asked?: boolean; minIntervalMs?: number } = {},
): Promise<void> {
  if (pendingQuotaRead) return pendingQuotaRead;
  const now = Date.now();
  if (!asked && lastQuotaReadAt && now - lastQuotaReadAt < minIntervalMs) return;
  pendingQuotaRead = (async () => {
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          options.executable,
          ['-p', '/usage'],
          {
            env: buildSpawnEnv(options),
            timeout: 15_000,
            ...(process.platform === 'win32' && /\.(cmd|bat)$/i.test(options.executable)
              ? { shell: true }
              : {}),
          },
          (error, out) => {
            if (error && !out?.trim()) reject(error);
            else resolve(out ?? '');
          },
        );
      });
      const windows = parseAntigravityUsage(stdout);
      lastQuotaReadAt = Date.now();
      if (windows.length) {
        quotas.record(
          'antigravity',
          { available: true, windows, measuredAt: new Date(lastQuotaReadAt).toISOString() },
          lastQuotaReadAt,
        );
      }
    } catch {
      // Quota read is best-effort; never fail an active turn or status query.
    } finally {
      pendingQuotaRead = undefined;
    }
  })();
  return pendingQuotaRead;
}

const ansiSequences = /\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]/g;

export class AntigravityLogin {
  url: Promise<string>;
  readonly method = 'browser' as const;
  error?: Words;
  cancelled = false;
  private process: ReturnType<TerminalSpawner>;
  private output = '';
  private timer: ReturnType<typeof setTimeout>;
  private enterTimer?: ReturnType<typeof setTimeout>;

  constructor(
    executable: string,
    exit: (succeeded: boolean, token?: string) => void,
    reply: (text: string) => void = () => {},
    options: { spawn?: TerminalSpawner; timeoutMs?: number } = {},
  ) {
    let found!: (url: string) => void;
    let failed!: (error: Error) => void;
    this.url = new Promise((resolve, reject) => {
      found = resolve;
      failed = reject;
    });
    this.url.catch(() => {});

    this.process = (options.spawn ?? spawnPty)(executable, ['acp', '--login'], {
      cwd: process.cwd(),
      cols: 4000,
      rows: 24,
      env: { ...definedEnvironment(process.env), TERM: 'dumb' },
      name: 'dumb',
    });

    this.timer = setTimeout(
      () => {
        this.error = phrase('service:account.authTimeout');
        try {
          this.process.kill();
        } catch {}
      },
      options.timeoutMs ?? 10 * 60 * 1000,
    );

    let urlFound = false;
    this.process.onData((text) => {
      this.output = (this.output + text).slice(-16384);
      const clean = this.output.replace(ansiSequences, '');
      const link = /https:\/\/[^\s\x00-\x1f]+/.exec(clean);
      if (link && !urlFound) {
        urlFound = true;
        found(link[0]);
      } else if (urlFound) {
        const trimmed = text.replace(ansiSequences, '').trim();
        if (trimmed && /error|failed|invalid/i.test(trimmed)) reply(trimmed.slice(0, 300));
      }
    });

    this.process.onExit(({ exitCode }) => {
      clearTimeout(this.timer);
      clearTimeout(this.enterTimer);
      const succeeded = !this.cancelled && exitCode === 0;
      if (!succeeded && !this.cancelled && !this.error) {
        const clean = this.output.replace(ansiSequences, '').trim();
        this.error = clean.slice(-300) || `agy acp --login exited with code ${exitCode}`;
      }
      if (!urlFound)
        failed(
          new Error(
            typeof this.error === 'string' ? this.error : 'Login exited before printing URL.',
          ),
        );
      exit(succeeded);
    });
  }

  submit(code: string) {
    const trimmed = code.trim();
    if (!trimmed) return;
    this.process.write(trimmed);
    clearTimeout(this.enterTimer);
    this.enterTimer = setTimeout(() => {
      try {
        this.process.write('\r');
      } catch {}
    }, 150);
  }

  cancel() {
    this.cancelled = true;
    clearTimeout(this.timer);
    clearTimeout(this.enterTimer);
    try {
      this.process.kill();
    } catch {}
  }
}

export async function antigravityAccountStatus(
  options: ClaudeOptions,
): Promise<Omit<AccountState, 'login' | 'notice'>> {
  const client = new AgyAcpClient(options.executable, ['acp'], {
    cwd: process.cwd(),
    env: buildSpawnEnv(options),
  });
  const timer = setTimeout(() => client.close(), 10_000);
  try {
    await client.call('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'cc-desk-tunnel', version: '0.3.25' },
      clientCapabilities: {},
    });
    await client.call('session/list', {});
    return {
      loggedIn: true,
      authMethod: process.env.GEMINI_API_KEY ? 'gemini-api-key' : 'antigravity',
      subscriptionType: cachedCapabilities?.tierName ?? 'Antigravity',
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : '';
    if (msg.includes('-32000') || /auth/i.test(msg)) {
      return { loggedIn: false };
    }
    return { loggedIn: false };
  } finally {
    clearTimeout(timer);
    client.close();
  }
}

export async function antigravityAccountLogout(options: ClaudeOptions): Promise<void> {
  const client = new AgyAcpClient(options.executable, ['acp'], {
    cwd: process.cwd(),
    env: buildSpawnEnv(options),
  });
  const timer = setTimeout(() => client.close(), 10_000);
  try {
    await client.call('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'cc-desk-tunnel', version: '0.3.28' },
      clientCapabilities: {},
    });
    await client.call('logout', {});
  } finally {
    clearTimeout(timer);
    client.close();
  }
  const home = options.environment?.HOME || homedir();
  rmSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), { force: true });
  rmSync(join(home, '.config', 'antigravity', 'credential-user-scope'), { force: true });
  cachedCapabilities = null;
  lastQuotaReadAt = 0;
}

export async function antigravityForkSession(
  options: ClaudeOptions,
  dataDir: string,
  nativeRoot: string,
  sourceProxyId: string,
  targetProxyId: string,
): Promise<boolean> {
  const sourceAgyId = readAgySessionId(dataDir, sourceProxyId);
  if (!sourceAgyId) return false;
  const cwd = prepareNativeDirectory(options, dataDir, nativeRoot);
  const client = new AgyAcpClient(options.executable, ['acp'], {
    cwd,
    env: buildSpawnEnv(options),
  });
  const timer = setTimeout(() => client.close(), 15_000);
  try {
    await client.call('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'cc-desk-tunnel', version: '0.3.25' },
      clientCapabilities: {},
    });
    const forked = await client.call<AcpSessionResult>('session/fork', {
      sessionId: sourceAgyId,
      cwd,
      mcpServers: [],
    });
    if (!forked.sessionId) return false;
    writeAgySessionId(dataDir, targetProxyId, forked.sessionId);
    return true;
  } finally {
    clearTimeout(timer);
    client.close();
  }
}

export function antigravityPrepareTerminal(
  options: ClaudeOptions,
  dataDir: string,
  nativeRoot: string,
  session: Session,
  {
    execution,
    mcpPrompt,
  }: {
    execution?: Execution;
    mcpPrompt?: SessionMcpPrompt;
  },
): { cwd: string; args: string[] } {
  const cwd = prepareNativeDirectory(options, dataDir, nativeRoot);
  const promptText = buildAgySystemPrompt(
    session.projectPath,
    session.id,
    execution,
    options.help,
    mcpPrompt,
  );
  // Interactive `agy` reads AGENTS.md from its working directory.
  writeFileSync(join(cwd, 'AGENTS.md'), `${promptText}\n`, { mode: 0o600 });

  const agySessionId = readAgySessionId(dataDir, session.id);
  const args: string[] = [];
  if (agySessionId) args.push('--conversation', agySessionId);
  if (session.permissionMode === 'bypassPermissions') {
    args.push('--dangerously-skip-permissions');
  } else if (session.permissionMode !== 'default') {
    const mode = mapProtocolModeToAcp(session.permissionMode, [
      'default',
      'accept-edits',
      'auto',
      'plan',
    ]);
    if (mode !== 'default') args.push('--mode', mode);
  }
  const model = session.model ?? options.model;
  if (model) args.push('--model', model);
  if (session.effort) args.push('--effort', session.effort);
  if (options.help) args.push('--add-dir', options.help);
  return { cwd, args };
}
