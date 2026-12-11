import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const AGENTS_PATH = join(PLUGIN_ROOT, 'agents.json');
const PANEL_HTML_PATH = join(PLUGIN_ROOT, 'ui', 'panel.html');
const PANEL_URI = 'ui://orchestrator/panel.html';

const TASKS = new Map(); // taskId -> TaskRecord

function loadAgentsConfig() {
  const raw = readFileSync(AGENTS_PATH, 'utf8');
  return JSON.parse(raw);
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return join(homedir(), p.slice(2));
  }
  return p;
}

function resolveCommandInfo(cmd, fallbacks = []) {
  const expanded = expandHome(cmd);
  if (existsSync(expanded)) return { found: true, path: expanded };

  const isWin = process.platform === 'win32';
  const lookup = isWin ? 'where.exe' : 'which';
  const candidates =
    isWin && !/\.[a-z0-9]+$/i.test(expanded)
      ? [`${expanded}.cmd`, `${expanded}.exe`, expanded]
      : [expanded];

  for (const candidate of candidates) {
    const res = spawnSync(lookup, [candidate], { encoding: 'utf8', windowsHide: true });
    if (res.status === 0 && res.stdout) {
      const firstLine = res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      if (firstLine) return { found: true, path: firstLine };
    }
  }

  for (const fb of fallbacks) {
    const fbExpanded = expandHome(fb);
    if (existsSync(fbExpanded)) return { found: true, path: fbExpanded };
  }
  return { found: false, path: expanded };
}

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

function discoverCodebuddyModels() {
  const models = new Set();
  let defaultModel = '';

  const settingsPath = expandHome('~/.codebuddy/settings.json');
  if (existsSync(settingsPath)) {
    try {
      const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
      if (typeof s.model === 'string' && s.model.trim()) {
        defaultModel = s.model.trim();
        models.add(defaultModel);
      }
    } catch {
      // ignore
    }
  }

  const storageDir = expandHome('~/.codebuddy/local_storage');
  if (existsSync(storageDir)) {
    try {
      const files = readdirSync(storageDir).filter((f) => f.endsWith('.info'));
      for (const file of files) {
        try {
          const raw = readFileSync(join(storageDir, file), 'utf8');
          if (!raw.includes('"models"')) continue;
          const parsed = JSON.parse(raw);
          const entries = Array.isArray(parsed) ? parsed : [parsed];
          for (const entry of entries) {
            const agents = entry?.data?.agents;
            if (!Array.isArray(agents)) continue;
            for (const ag of agents) {
              if (Array.isArray(ag?.models)) {
                for (const m of ag.models) {
                  if (typeof m === 'string' && m.trim()) models.add(m.trim());
                }
              }
            }
          }
        } catch {
          // ignore non-json or unrelated cache entries
        }
      }
    } catch {
      // ignore
    }
  }

  return { defaultModel, models: Array.from(models) };
}

function spawnManagedProcess({ command, args, cwd, stdinText, timeoutMs = 1800000 }) {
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

  const promise = new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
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

  return { child, promise };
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

  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      if (ev.sessionId) sessionId = ev.sessionId;
      if (ev.session_id) sessionId = ev.session_id;
      if (typeof ev.text === 'string' && ev.text) finalText = ev.text;
      if (typeof ev.message === 'string' && ev.message) finalText = ev.message;
      if (typeof ev.result === 'string' && ev.result) finalText = ev.result;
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
        ? assistantMsg.content
            .filter((c) => c.type === 'output_text' || c.type === 'text')
            .map((c) => c.text)
            .join('\n')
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

function getWorkersSnapshot() {
  const cfg = loadAgentsConfig();
  const result = {};

  for (const [id, worker] of Object.entries(cfg.workers || {})) {
    const cmdInfo = resolveCommandInfo(worker.command, worker.fallbackCommands || []);
    const info = {
      type: worker.type,
      description: worker.description,
      command: worker.command,
      commandFound: cmdInfo.found,
      resolvedCommand: cmdInfo.path,
      defaultModel: worker.defaultModel || '(auto)',
      defaultEffort: worker.defaultEffort || 'medium',
      effortLevels: Object.keys(worker.effortPresets || {}),
    };
    if (worker.type === 'dsh-headless') {
      const discovered = discoverDshModels(worker.dshProfileDirs || []);
      info.defaultProvider = worker.defaultProvider || discovered.defaultConfig?.provider;
      info.discoveredProviders = discovered.providers;
      info.note = 'Pass model as "provider/model" or just "model" (auto-matched against discoveredProviders).';
    } else if (worker.type === 'codebuddy-cli') {
      const discovered = discoverCodebuddyModels();
      if (!worker.defaultModel && discovered.defaultModel) {
        info.defaultModel = discovered.defaultModel;
      }
      if (discovered.models.length) {
        info.discoveredModels = discovered.models;
      }
    }
    result[id] = info;
  }
  return result;
}

function getTasksSummary() {
  const now = Date.now();
  return Array.from(TASKS.values())
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, 20)
    .map((t) => ({
      taskId: t.taskId,
      worker: t.worker,
      model: t.model,
      effort: t.effort,
      status: t.status,
      elapsedSec: Math.round(((t.finishedAt || now) - t.startedAt) / 1000),
      sessionId: t.result?.sessionId || null,
    }));
}

async function handleOpenPanel() {
  const workers = getWorkersSnapshot();
  const tasks = getTasksSummary();
  const payload = { workers, tasks };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

async function handleListWorkers() {
  const workers = getWorkersSnapshot();
  return {
    content: [{ type: 'text', text: JSON.stringify(workers, null, 2) }],
    structuredContent: { workers, tasks: getTasksSummary() },
  };
}

function startWorkerExecution({ workerId, worker, task, workDir, model, effortKey, preset, sessionId, timeoutMs }) {
  const taskId = `task-${randomUUID().slice(0, 8)}`;
  const record = {
    taskId,
    worker: workerId,
    model: model || worker.defaultModel || '(default)',
    effort: effortKey,
    cwd: workDir,
    status: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    child: null,
    result: null,
    donePromise: null,
  };

  const cmdInfo = resolveCommandInfo(worker.command, worker.fallbackCommands || []);

  const runAsync = async () => {
    try {
      if (!cmdInfo.found) {
        record.status = 'failed';
        record.finishedAt = Date.now();
        record.result = {
          worker: workerId,
          status: 'failed',
          exitCode: 127,
          output: '',
          stderr: `Command not found: ${worker.command}`,
        };
        return record.result;
      }

      if (worker.type === 'dsh-headless') {
        const discovered = discoverDshModels(worker.dshProfileDirs || []);
        const { provider, model: resolvedModel } = parseDshModelArg(model, worker, discovered);
        record.model = `${provider}/${resolvedModel}`;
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
          if (sessionId) cmdArgs.push('--session-id', sessionId);
          cmdArgs.push('-');

          const managed = spawnManagedProcess({
            command: cmdInfo.path,
            args: cmdArgs,
            cwd: workDir,
            stdinText: task,
            timeoutMs,
          });
          record.child = managed.child;
          return managed.promise;
        };

        try {
          let res = await runDsh(true);
          let usedReasoningEffort = reasoningEffort;
          if (
            record.status !== 'cancelled' &&
            res.code !== 0 &&
            /UNSUPPORTED_REASONING_EFFORT/i.test(`${res.stderr}\n${res.stdout}`)
          ) {
            res = await runDsh(false);
            usedReasoningEffort = null;
          }
          const parsed = extractDshResult(res.stdout);
          if (record.status !== 'cancelled') {
            record.status = res.code === 0 ? 'completed' : 'failed';
          }
          record.finishedAt = Date.now();
          record.result = {
            taskId,
            status: record.status,
            worker: workerId,
            provider,
            model: resolvedModel,
            effort: effortKey,
            appliedReasoningEffort: usedReasoningEffort,
            exitCode: res.code,
            timedOut: res.timedOut,
            elapsedSec: Math.round((record.finishedAt - record.startedAt) / 1000),
            sessionId: parsed.sessionId,
            output: parsed.output,
            stderr: res.stderr.trim() || undefined,
          };
          return record.result;
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      }

      if (worker.type === 'codebuddy-cli') {
        const maxTurns = preset?.maxTurns ?? 12;
        const permissionMode = preset?.permissionMode || 'auto';
        const resolvedModel = (model && model.trim()) || worker.defaultModel || '';
        record.model = resolvedModel || '(default)';

        const cmdArgs = [
          '-p',
          '--output-format',
          'json',
          '--permission-mode',
          permissionMode,
          '--max-turns',
          String(maxTurns),
        ];
        if (resolvedModel) cmdArgs.push('--model', resolvedModel);
        if (sessionId) cmdArgs.push('-r', sessionId);

        const managed = spawnManagedProcess({
          command: cmdInfo.path,
          args: cmdArgs,
          cwd: workDir,
          stdinText: task,
          timeoutMs,
        });
        record.child = managed.child;
        const res = await managed.promise;
        const parsed = extractCodebuddyResult(res.stdout);
        const authError = /Authentication required/i.test(res.stderr || '');
        if (record.status !== 'cancelled') {
          record.status = res.code === 0 && !authError ? 'completed' : 'failed';
        }
        record.finishedAt = Date.now();
        record.result = {
          taskId,
          status: record.status,
          worker: workerId,
          model: resolvedModel || '(default)',
          effort: effortKey,
          maxTurns,
          exitCode: authError ? 1 : res.code,
          timedOut: res.timedOut,
          elapsedSec: Math.round((record.finishedAt - record.startedAt) / 1000),
          sessionId: parsed.sessionId,
          output: parsed.output,
          stderr: res.stderr.trim() || undefined,
        };
        return record.result;
      }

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
        const managed = spawnManagedProcess({
          command: cmdInfo.path,
          args: cmdArgs,
          cwd: workDir,
          stdinText: worker.useStdin ? task : undefined,
          timeoutMs,
        });
        record.child = managed.child;
        const res = await managed.promise;
        if (record.status !== 'cancelled') {
          record.status = res.code === 0 ? 'completed' : 'failed';
        }
        record.finishedAt = Date.now();
        record.result = {
          taskId,
          status: record.status,
          worker: workerId,
          model: resolvedModel || '(default)',
          effort: effortKey,
          exitCode: res.code,
          timedOut: res.timedOut,
          elapsedSec: Math.round((record.finishedAt - record.startedAt) / 1000),
          output: res.stdout.trim(),
          stderr: res.stderr.trim() || undefined,
        };
        return record.result;
      }

      throw new Error(`Unsupported worker type: ${worker.type}`);
    } catch (err) {
      record.status = 'failed';
      record.finishedAt = Date.now();
      record.result = {
        taskId,
        status: 'failed',
        worker: workerId,
        exitCode: 1,
        output: '',
        stderr: err?.message || String(err),
      };
      return record.result;
    }
  };

  record.donePromise = runAsync();
  TASKS.set(taskId, record);
  return record;
}

async function waitForRecord(record, waitSeconds) {
  const clamped = Math.max(0, Math.min(120, Number.isFinite(waitSeconds) ? waitSeconds : 45));
  if (record.status !== 'running') {
    return record.result;
  }
  if (clamped === 0) {
    return {
      taskId: record.taskId,
      status: 'running',
      worker: record.worker,
      model: record.model,
      effort: record.effort,
      elapsedSec: Math.round((Date.now() - record.startedAt) / 1000),
      hint: 'Task started in background. Call get_task_status(taskId) to wait for completion.',
    };
  }

  let timer;
  const timeoutSentinel = Symbol('wait-timeout');
  const winner = await Promise.race([
    record.donePromise,
    new Promise((r) => {
      timer = setTimeout(() => r(timeoutSentinel), clamped * 1000);
    }),
  ]);
  clearTimeout(timer);

  if (winner === timeoutSentinel) {
    return {
      taskId: record.taskId,
      status: 'running',
      worker: record.worker,
      model: record.model,
      effort: record.effort,
      elapsedSec: Math.round((Date.now() - record.startedAt) / 1000),
      hint: `Task is still running after ${clamped}s (no error, still active). Call get_task_status(taskId: "${record.taskId}") to continue waiting until it finishes.`,
    };
  }
  return winner;
}

async function handleDispatchTask(args) {
  const { worker: workerId, task, cwd, model, effort, sessionId, waitSeconds } = args || {};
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

  const record = startWorkerExecution({
    workerId,
    worker,
    task,
    workDir,
    model,
    effortKey,
    preset,
    sessionId,
    timeoutMs: 1800000, // 30 min max background lifetime
  });

  const payload = await waitForRecord(record, waitSeconds ?? 45);
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: payload.status === 'failed',
  };
}

async function handleGetTaskStatus(args) {
  const { taskId, waitSeconds } = args || {};
  if (!taskId) throw new Error('"taskId" is required.');
  const record = TASKS.get(taskId);
  if (!record) {
    throw new Error(`Unknown taskId "${taskId}".`);
  }
  const payload = await waitForRecord(record, waitSeconds ?? 45);
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: payload.status === 'failed',
  };
}

async function handleCancelTask(args) {
  const { taskId } = args || {};
  if (!taskId) throw new Error('"taskId" is required.');
  const record = TASKS.get(taskId);
  if (!record) {
    throw new Error(`Unknown taskId "${taskId}".`);
  }
  if (record.status === 'running') {
    record.status = 'cancelled';
    record.finishedAt = Date.now();
    try {
      record.child?.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  const payload = { taskId, status: record.status };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

async function handleTestWorker(args) {
  const { worker: workerId, mode = 'quick', model } = args || {};
  if (!workerId) throw new Error('"worker" is required.');

  const cfg = loadAgentsConfig();
  const worker = cfg.workers?.[workerId];
  if (!worker) {
    throw new Error(`Unknown worker "${workerId}". Available: ${Object.keys(cfg.workers || {}).join(', ')}`);
  }

  const t0 = Date.now();
  const cmdInfo = resolveCommandInfo(worker.command, worker.fallbackCommands || []);

  if (!cmdInfo.found) {
    const payload = {
      ok: false,
      worker: workerId,
      mode,
      latencyMs: Date.now() - t0,
      message: `未找到可执行文件: ${worker.command}`,
      detail: '请检查该 Agent CLI 是否已安装并加入系统 PATH，或在 agents.json 中配置路径。',
    };
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
  }

  if (mode === 'quick') {
    const managed = spawnManagedProcess({
      command: cmdInfo.path,
      args: ['--version'],
      cwd: process.cwd(),
      timeoutMs: 15000,
    });
    const res = await managed.promise;
    const versionText = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || '';
    let extraNote = '';

    if (worker.type === 'dsh-headless') {
      const headlessPkg = expandHome('~/.dsh/profiles/headless/package.json');
      if (existsSync(headlessPkg)) {
        try {
          const pkg = JSON.parse(readFileSync(headlessPkg, 'utf8'));
          const deps = Object.keys(pkg.dependencies || {});
          extraNote = `headless 已安装插件: ${deps.length ? deps.join(', ') : '(无)'}`;
        } catch {
          // ignore
        }
      }
    }

    const ok = res.code === 0;
    const payload = {
      ok,
      worker: workerId,
      mode: 'quick',
      latencyMs: Date.now() - t0,
      message: ok ? `CLI 可用 (${versionText || cmdInfo.path})` : `CLI 启动异常 (exit ${res.code})`,
      detail: [extraNote, !ok ? res.stderr.trim() : ''].filter(Boolean).join('\n'),
    };
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
  }

  // mode === 'live'
  const effortKey = worker.effortPresets?.low ? 'low' : worker.defaultEffort || 'medium';
  const preset = worker.effortPresets?.[effortKey];
  const record = startWorkerExecution({
    workerId,
    worker,
    task: 'Reply with exactly: OK. Do not read any files or run any commands.',
    workDir: process.cwd(),
    model,
    effortKey,
    preset,
    sessionId: null,
    timeoutMs: 45000,
  });
  const res = await record.donePromise;
  const ok = res.status === 'completed' && !res.timedOut;
  const payload = {
    ok,
    worker: workerId,
    mode: 'live',
    model: res.provider ? `${res.provider}/${res.model}` : res.model,
    latencyMs: Date.now() - t0,
    message: ok ? `连通成功，模型返回: ${String(res.output || '').slice(0, 80)}` : '连通失败',
    detail: ok ? '' : res.stderr || res.output || `exitCode=${res.exitCode}`,
  };
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
}

const TOOLS = [
  {
    name: 'open_orchestrator_panel',
    title: 'Agent Orchestrator',
    description:
      'Open the interactive Agent Orchestrator panel showing available external agents, reverse-proxied models, one-click connectivity tests, and background tasks.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: PANEL_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Agent Orchestrator' },
          { type: 'global', title: 'Agent Orchestrator' },
        ],
      },
    },
  },
  {
    name: 'list_workers',
    description:
      'List all registered external agent workers (e.g. deepseek-harness, workbuddy), their CLI availability, discovered reverse-proxied models, and supported effort levels (low, medium, high, max).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'test_worker',
    description:
      'Test connectivity and availability of a registered external agent worker. mode="quick" checks CLI & profile with 0 tokens; mode="live" sends a minimal ping.',
    inputSchema: {
      type: 'object',
      properties: {
        worker: { type: 'string', description: 'Worker ID (e.g. "deepseek-harness" or "workbuddy").' },
        mode: {
          type: 'string',
          enum: ['quick', 'live'],
          description: 'Test mode: "quick" (0 tokens, checks CLI/version/profile) or "live" (minimal token ping).',
        },
        model: { type: 'string', description: 'Optional model ID to test in live mode.' },
      },
      required: ['worker'],
      additionalProperties: false,
    },
  },
  {
    name: 'dispatch_task',
    description:
      'Dispatch a scoped task to an external agent worker with explicit model and effort level. Waits up to waitSeconds (default 45s, max 120s) to avoid MCP timeouts; if still running, returns status="running" with taskId so you can call get_task_status(taskId) until completion.',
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
        waitSeconds: {
          type: 'number',
          description: 'Seconds to wait synchronously before returning a background taskId (default 45, max 120). Prevents MCP timeouts on long tasks.',
        },
      },
      required: ['worker', 'task'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_task_status',
    description:
      'Check or wait for a background worker task started by dispatch_task. Waits up to waitSeconds (default 45, max 120) and returns the final output once completed.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task ID returned by dispatch_task.' },
        waitSeconds: { type: 'number', description: 'Seconds to wait before returning (default 45, max 120).' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_task',
    description: 'Cancel a running background worker task.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task ID to cancel.' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
];

const RESOURCES = [
  {
    uri: PANEL_URI,
    name: 'Agent Orchestrator Panel',
    description: 'Interactive panel for viewing available external agents and testing connectivity.',
    mimeType: 'text/html;profile=mcp-app',
    _meta: { ui: { prefersBorder: false } },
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
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: 'agent-orchestrator', version: '1.1.0' },
          },
        },
        useContentLength
      );
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} }, useContentLength);
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } }, useContentLength);
    } else if (method === 'resources/list') {
      send({ jsonrpc: '2.0', id, result: { resources: RESOURCES } }, useContentLength);
    } else if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri !== PANEL_URI) {
        throw new Error(`Unknown resource URI: ${uri}`);
      }
      const html = readFileSync(PANEL_HTML_PATH, 'utf8');
      send(
        {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: PANEL_URI,
                mimeType: 'text/html;profile=mcp-app',
                text: html,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        },
        useContentLength
      );
    } else if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      let result;
      if (name === 'open_orchestrator_panel') {
        result = await handleOpenPanel();
      } else if (name === 'list_workers') {
        result = await handleListWorkers();
      } else if (name === 'test_worker') {
        result = await handleTestWorker(args);
      } else if (name === 'dispatch_task') {
        result = await handleDispatchTask(args);
      } else if (name === 'get_task_status') {
        result = await handleGetTaskStatus(args);
      } else if (name === 'cancel_task') {
        result = await handleCancelTask(args);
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
