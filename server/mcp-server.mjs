import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const AGENTS_PATH = join(PLUGIN_ROOT, 'agents.json');

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return join(homedir(), p.slice(2));
  }
  return p;
}

function resolveCommand(cmd, fallbacks = []) {
  const expanded = expandHome(cmd);
  if (existsSync(expanded)) return expanded;

  const isWin = process.platform === 'win32';
  const lookup = isWin ? 'where.exe' : 'which';
  const candidates = isWin && !/\.[a-z0-9]+$/i.test(expanded) ? [`${expanded}.cmd`, `${expanded}.exe`, expanded] : [expanded];

  for (const candidate of candidates) {
    const res = spawnSync(lookup, [candidate], { encoding: 'utf8', windowsHide: true });
    if (res.status === 0 && res.stdout) {
      const firstLine = res.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      if (firstLine) return firstLine;
    }
  }

  for (const fb of fallbacks) {
    const fbExpanded = expandHome(fb);
    if (existsSync(fbExpanded)) return fbExpanded;
  }
  return expanded;
}

function loadAgentsConfig() {
  const raw = readFileSync(AGENTS_PATH, 'utf8');
  return JSON.parse(raw);
}

/**
 * Lightweight, zero-dependency extractor for dsh cordis.patch.yml
 * to discover reverse-proxied providers, models, and default model config.
 */
function discoverDshModels(patchPaths = []) {
  const providers = {};
  let defaultConfig = null;

  for (const rawPath of patchPaths) {
    const p = expandHome(rawPath);
    if (!p || !existsSync(p)) continue;
    const lines = readFileSync(p, 'utf8').split(/\r?\n/);

    let inDefaultModel = false;
    let inProviders = false;
    let currentProvider = null;
    let inModelsList = false;
    let inCatalogList = false;
    let currentPlugin = null;

    for (const line of lines) {
      if (/^- id:\s*(\S+)/.test(line)) {
        const id = RegExp.$1.replace(/['"]/g, '');
        inDefaultModel = id === 'agent-default-model';
        inProviders = false;
        inModelsList = false;
        inCatalogList = false;
        currentProvider = null;
        currentPlugin = id;
        continue;
      }

      if (inDefaultModel) {
        if (/^\s+provider:\s*(.+)$/.test(line)) {
          defaultConfig = defaultConfig || {};
          defaultConfig.provider = RegExp.$1.trim().replace(/^['"]|['"]$/g, '');
        } else if (/^\s+model:\s*(.+)$/.test(line)) {
          defaultConfig = defaultConfig || {};
          defaultConfig.model = RegExp.$1.trim().replace(/^['"]|['"]$/g, '');
        } else if (/^\s+reasoningEffort:\s*(.+)$/.test(line)) {
          defaultConfig = defaultConfig || {};
          defaultConfig.reasoningEffort = RegExp.$1.trim().replace(/^['"]|['"]$/g, '');
        }
      }

      if (/^\s{4}providers:\s*$/.test(line)) {
        inProviders = true;
        currentProvider = null;
        inModelsList = false;
        continue;
      }

      if (inProviders) {
        if (/^\s{6}([a-zA-Z0-9._-]+):\s*$/.test(line)) {
          currentProvider = RegExp.$1;
          providers[currentProvider] = providers[currentProvider] || new Set();
          inModelsList = false;
          continue;
        }
        if (currentProvider && /^\s{8}models:\s*$/.test(line)) {
          inModelsList = true;
          continue;
        }
        if (currentProvider && inModelsList && /^\s{8}-\s*id:\s*(.+)$/.test(line)) {
          const modelId = RegExp.$1.trim().replace(/^['"]|['"]$/g, '');
          providers[currentProvider].add(modelId);
          continue;
        }
        if (/^\s{0,4}\S/.test(line)) {
          inProviders = false;
        }
      }

      // Also capture plugin catalogs (e.g. dsh-connect-workbuddy lastCatalog)
      if (currentPlugin && /^\s+lastCatalog:\s*$/.test(line)) {
        inCatalogList = true;
        continue;
      }
      if (inCatalogList) {
        if (/^\s+-\s*id:\s*(.+)$/.test(line)) {
          const modelId = RegExp.$1.trim().replace(/^['"]|['"]$/g, '');
          const key = `${currentPlugin}-catalog`;
          providers[key] = providers[key] || new Set();
          providers[key].add(modelId);
        } else if (/^\s{2,6}[a-zA-Z0-9_-]+:/.test(line) && !/^\s+name:/.test(line)) {
          inCatalogList = false;
        }
      }
    }
  }

  const formattedProviders = {};
  for (const [k, set] of Object.entries(providers)) {
    formattedProviders[k] = Array.from(set);
  }
  return { defaultConfig, providers: formattedProviders };
}

function runProcess({ command, args, cwd, stdinText, timeoutMs = 600000 }) {
  return new Promise((resolvePromise) => {
    const isWin = process.platform === 'win32';
    const spawnCmd = isWin ? 'cmd.exe' : command;
    const spawnArgs = isWin ? ['/d', '/c', command, ...args] : args;

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: cwd || process.cwd(),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolvePromise({ code: 1, stdout, stderr: `${stderr}\n${err.message}`.trim(), timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code: code ?? 1, stdout, stderr, timedOut });
    });

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

function parseDshModelArg(modelArg, workerCfg, discovered) {
  let provider = workerCfg.defaultProvider || discovered.defaultConfig?.provider || 'workbuddy-global';
  let model = workerCfg.defaultModel || discovered.defaultConfig?.model || 'deepseek-v4.1-flash';

  if (modelArg && modelArg.trim()) {
    const trimmed = modelArg.trim();
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx > 0) {
      provider = trimmed.slice(0, slashIdx);
      model = trimmed.slice(slashIdx + 1);
    } else {
      model = trimmed;
      // Auto-match provider if model exists in discovered providers
      for (const [prov, models] of Object.entries(discovered.providers)) {
        if (!prov.endsWith('-catalog') && models.includes(model)) {
          provider = prov;
          break;
        }
      }
    }
  }
  return { provider, model };
}

function extractDshResult(stdout) {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
  let sessionId = null;
  let finalText = '';
  const events = [];

  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      events.push(ev);
      if (ev.sessionId) sessionId = ev.sessionId;
      if (ev.session_id) sessionId = ev.session_id;
      if (typeof ev.text === 'string') finalText = ev.text;
      if (typeof ev.message === 'string') finalText = ev.message;
      if (typeof ev.result === 'string') finalText = ev.result;
      if (ev.type === 'assistant' && ev.message?.content) {
        const texts = Array.isArray(ev.message.content)
          ? ev.message.content.filter((c) => c.type === 'text').map((c) => c.text)
          : [String(ev.message.content)];
        if (texts.length) finalText = texts.join('\n');
      }
    } catch {
      // ignore non-json lines
    }
  }
  return {
    sessionId,
    output: finalText || stdout.trim(),
    eventCount: events.length,
  };
}

function extractCodebuddyResult(stdout) {
  const trimmed = stdout.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const resultItem = [...parsed].reverse().find((item) => item?.type === 'result') || {};
      const assistantMsg = [...parsed].reverse().find((item) => item?.role === 'assistant');
      const assistantText = Array.isArray(assistantMsg?.content)
        ? assistantMsg.content.filter((c) => c.type === 'output_text' || c.type === 'text').map((c) => c.text).join('\n')
        : '';
      return {
        sessionId: resultItem.session_id || resultItem.sessionId || assistantMsg?.sessionId || null,
        output: resultItem.result || assistantText || trimmed,
      };
    }
    return {
      sessionId: parsed.session_id || parsed.sessionId || null,
      output: parsed.result || parsed.text || parsed.message || trimmed,
    };
  } catch {
    return { sessionId: null, output: trimmed };
  }
}

async function handleListWorkers() {
  const cfg = loadAgentsConfig();
  const result = {};

  for (const [id, worker] of Object.entries(cfg.workers || {})) {
    const info = {
      type: worker.type,
      description: worker.description,
      defaultModel: worker.defaultModel || '(auto)',
      defaultEffort: worker.defaultEffort || 'medium',
      effortLevels: Object.keys(worker.effortPresets || {}),
    };
    if (worker.type === 'dsh-headless') {
      const discovered = discoverDshModels(worker.dshProfileDirs || []);
      info.defaultProvider = worker.defaultProvider || discovered.defaultConfig?.provider;
      info.discoveredProviders = discovered.providers;
      info.note = 'Pass model as "provider/model" or just "model" (auto-matched against discoveredProviders).';
    }
    result[id] = info;
  }

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(result, null, 2),
      },
    ],
  };
}

async function handleDispatchTask(args) {
  const { worker: workerId, task, cwd, model, effort, sessionId } = args || {};
  if (!workerId || !task) {
    throw new Error('Both "worker" and "task" are required.');
  }

  const cfg = loadAgentsConfig();
  const worker = cfg.workers?.[workerId];
  if (!worker) {
    throw new Error(`Unknown worker "${workerId}". Available: ${Object.keys(cfg.workers || {}).join(', ')}`);
  }

  const workDir = cwd ? resolve(cwd) : process.cwd();
  if (!existsSync(workDir)) {
    throw new Error(`Working directory does not exist: ${workDir}`);
  }

  const effortKey = effort || worker.defaultEffort || 'medium';
  const preset = worker.effortPresets?.[effortKey];
  if (!preset && worker.effortPresets) {
    throw new Error(`Unknown effort "${effortKey}" for ${workerId}. Available: ${Object.keys(worker.effortPresets).join(', ')}`);
  }

  if (worker.type === 'dsh-headless') {
    const discovered = discoverDshModels(worker.dshProfileDirs || []);
    const { provider, model: resolvedModel } = parseDshModelArg(model, worker, discovered);
    const reasoningEffort = preset?.reasoningEffort || effortKey;
    const permissionMode = preset?.permissionMode || 'workspace-write';
    const approvalPolicy = preset?.approvalPolicy || 'never';

    const tmpDir = mkdtempSync(join(tmpdir(), 'agy-orch-dsh-'));
    const patchFile = join(tmpDir, 'override.yml');
    const writePatch = (includeEffort) => {
      const lines = [
        '- id: agent-default-model',
        '  name: "@deepseek-ai/dsh-agent-default-model"',
        '  config:',
        `    provider: ${JSON.stringify(provider)}`,
        `    model: ${JSON.stringify(resolvedModel)}`,
      ];
      if (includeEffort && reasoningEffort) {
        lines.push(`    reasoningEffort: ${JSON.stringify(reasoningEffort)}`);
      }
      lines.push('');
      writeFileSync(patchFile, lines.join('\n'), 'utf8');
    };

    const runDsh = async (includeEffort) => {
      writePatch(includeEffort);
      const cmdArgs = [
        '--profile',
        'headless',
        '--patch',
        patchFile,
        '--json',
        '--permission-mode',
        permissionMode,
        '--approval-policy',
        approvalPolicy,
      ];
      if (sessionId) {
        cmdArgs.push('--session-id', sessionId);
      }
      cmdArgs.push('-');
      return runProcess({
        command: resolveCommand(worker.command, worker.fallbackCommands || []),
        args: cmdArgs,
        cwd: workDir,
        stdinText: task,
      });
    };

    try {
      let res = await runDsh(true);
      let usedReasoningEffort = reasoningEffort;
      if (res.code !== 0 && /UNSUPPORTED_REASONING_EFFORT/i.test(`${res.stderr}\n${res.stdout}`)) {
        res = await runDsh(false);
        usedReasoningEffort = null;
      }
      const parsed = extractDshResult(res.stdout);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                worker: workerId,
                provider,
                model: resolvedModel,
                effort: effortKey,
                appliedReasoningEffort: usedReasoningEffort,
                exitCode: res.code,
                timedOut: res.timedOut,
                sessionId: parsed.sessionId,
                output: parsed.output,
                stderr: res.stderr.trim() || undefined,
              },
              null,
              2
            ),
          },
        ],
        isError: res.code !== 0,
      };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (worker.type === 'codebuddy-cli') {
    const maxTurns = preset?.maxTurns ?? 12;
    const permissionMode = preset?.permissionMode || 'auto';
    const resolvedModel = (model && model.trim()) || worker.defaultModel || '';

    const cmdArgs = [
      '-p',
      '--output-format',
      'json',
      '--permission-mode',
      permissionMode,
      '--max-turns',
      String(maxTurns),
    ];
    if (resolvedModel) {
      cmdArgs.push('--model', resolvedModel);
    }
    if (sessionId) {
      cmdArgs.push('-r', sessionId);
    }

    const res = await runProcess({
      command: resolveCommand(worker.command, worker.fallbackCommands || []),
      args: cmdArgs,
      cwd: workDir,
      stdinText: task,
    });
    const parsed = extractCodebuddyResult(res.stdout);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              worker: workerId,
              model: resolvedModel || '(default)',
              effort: effortKey,
              maxTurns,
              exitCode: res.code,
              timedOut: res.timedOut,
              sessionId: parsed.sessionId,
              output: parsed.output,
              stderr: res.stderr.trim() || undefined,
            },
            null,
            2
          ),
        },
      ],
      isError: res.code !== 0,
    };
  }

  // Generic extensible CLI worker
  if (worker.type === 'custom-cli') {
    const resolvedModel = (model && model.trim()) || worker.defaultModel || '';
    const rawArgs = preset?.args || worker.args || [];
    const cmdArgs = rawArgs.map((a) =>
      String(a)
        .replaceAll('{task}', task)
        .replaceAll('{model}', resolvedModel)
        .replaceAll('{effort}', effortKey)
        .replaceAll('{cwd}', workDir)
        .replaceAll('{sessionId}', sessionId || '')
    );
    const res = await runProcess({
      command: resolveCommand(worker.command, worker.fallbackCommands || []),
      args: cmdArgs,
      cwd: workDir,
      stdinText: worker.useStdin ? task : undefined,
    });
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              worker: workerId,
              model: resolvedModel || '(default)',
              effort: effortKey,
              exitCode: res.code,
              timedOut: res.timedOut,
              output: res.stdout.trim(),
              stderr: res.stderr.trim() || undefined,
            },
            null,
            2
          ),
        },
      ],
      isError: res.code !== 0,
    };
  }

  throw new Error(`Unsupported worker type: ${worker.type}`);
}

const TOOLS = [
  {
    name: 'list_workers',
    description:
      'List all registered external agent workers (e.g. deepseek-harness, workbuddy), their discovered reverse-proxied models, and supported effort levels (low, medium, high, max).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_task',
    description:
      'Dispatch a scoped task to an external agent worker with explicit model and effort level, returning structured output and sessionId for follow-up/rework.',
    inputSchema: {
      type: 'object',
      properties: {
        worker: {
          type: 'string',
          description: 'Worker ID from list_workers (e.g. "deepseek-harness" or "workbuddy").',
        },
        task: {
          type: 'string',
          description: 'Clear, self-contained task prompt including scope, constraints, and expected verification.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute working directory path for the worker.',
        },
        model: {
          type: 'string',
          description: 'Optional model ID (for deepseek-harness, "provider/model" or "model").',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'max'],
          description: 'Execution intensity / reasoning effort level.',
        },
        sessionId: {
          type: 'string',
          description: 'Optional session ID from a previous dispatch_task call to resume or request rework.',
        },
      },
      required: ['worker', 'task'],
      additionalProperties: false,
    },
  },
];

function send(msg, useContentLength = false) {
  const json = JSON.stringify(msg);
  if (useContentLength) {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleRpc(req, useContentLength) {
  const { id, method, params } = req;
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      send(
        {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'agent-orchestrator', version: '1.0.0' },
          },
        },
        useContentLength
      );
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} }, useContentLength);
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } }, useContentLength);
    } else if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      let result;
      if (name === 'list_workers') {
        result = await handleListWorkers();
      } else if (name === 'dispatch_task') {
        result = await handleDispatchTask(args);
      } else {
        throw new Error(`Unknown tool: ${name}`);
      }
      send({ jsonrpc: '2.0', id, result }, useContentLength);
    } else {
      send(
        {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        },
        useContentLength
      );
    }
  } catch (err) {
    send(
      {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err?.message || String(err) },
      },
      useContentLength
    );
  }
}

let buffer = Buffer.alloc(0);

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);

  while (buffer.length > 0) {
    // Check for Content-Length header framing
    const strStart = buffer.slice(0, Math.min(buffer.length, 64)).toString('utf8');
    if (/^Content-Length:\s*\d+/i.test(strStart)) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      const altHeaderEnd = headerEnd === -1 ? buffer.indexOf('\n\n') : -1;
      const sepIdx = headerEnd !== -1 ? headerEnd : altHeaderEnd;
      const sepLen = headerEnd !== -1 ? 4 : 2;
      if (sepIdx === -1) break;

      const headerStr = buffer.slice(0, sepIdx).toString('utf8');
      const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
      if (!match) {
        buffer = buffer.slice(sepIdx + sepLen);
        continue;
      }
      const contentLen = Number(match[1]);
      const totalLen = sepIdx + sepLen + contentLen;
      if (buffer.length < totalLen) break;

      const body = buffer.slice(sepIdx + sepLen, totalLen).toString('utf8');
      buffer = buffer.slice(totalLen);
      try {
        const req = JSON.parse(body);
        void handleRpc(req, true);
      } catch {
        // ignore invalid json
      }
      continue;
    }

    // Fallback: newline-delimited JSON
    const nlIdx = buffer.indexOf('\n');
    if (nlIdx === -1) break;
    const line = buffer.slice(0, nlIdx).toString('utf8').trim();
    buffer = buffer.slice(nlIdx + 1);
    if (!line) continue;
    try {
      const req = JSON.parse(line);
      void handleRpc(req, false);
    } catch {
      // ignore invalid json
    }
  }
});
