const { app, BrowserWindow, ipcMain, dialog, Menu, shell, clipboard, nativeImage, net } = require('electron');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { fileURLToPath } = require('url');
const { execFile, exec, execSync } = require('child_process');
const { rebuildNetDiff } = require('./rebuild-net-diff');
const { isAppOwnedRepoPath } = require('./repo-guard');

// ── File-based logger ──────────────────────────────────────────────────────────
const LOG_DIR = app.getPath('userData');
const LOG_FILE = path.join(LOG_DIR, 'app.log');

function log(level, ...args) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const ts = new Date().toISOString();
    const msg = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
    const line = `[${ts}] [${level}] ${msg}\n`;
    fs.appendFileSync(LOG_FILE, line);
  } catch (err) { console.warn('[log] Failed to write to log file:', err.message); }
  // Also echo to terminal
  if (level === 'ERROR') {
    console.error(...args);
  } else {
    console.log(...args);
  }
}

// Track all open windows
const windows = new Map();
let windowCounter = 0;

// Fix PATH for Electron (launched from dock doesn't inherit shell PATH)
const extraPaths = ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin'];
const currentPath = process.env.PATH || '';
const missingPaths = extraPaths.filter(p => !currentPath.includes(p));
if (missingPaths.length) {
  process.env.PATH = missingPaths.join(':') + ':' + currentPath;
}

function execGh(args, opts = {}) {
  const cmd = `gh ${args}`;
  return new Promise((resolve, reject) => {
    exec(cmd, { timeout: opts.timeout || 30000, encoding: 'utf8', maxBuffer: 5 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve(stdout.trim());
    });
  });
}

// Validate and coerce a PR number to a safe integer string (prevents shell injection)
function safePrNumber(prNumber) {
  if (prNumber === null || prNumber === undefined) return null;
  const str = String(prNumber).trim();
  if (!/^\d+$/.test(str)) return null;
  const num = parseInt(str, 10);
  if (isNaN(num) || num <= 0) return null;
  return String(num);
}

// Atomic file write: write to tmp file then rename (prevents corruption on concurrent writes)
function atomicWriteFileSync(filePath, data) {
  const tmpPath = filePath + '.tmp.' + process.pid;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, filePath);
}

// Load config: private (~/.config/pr-reviewer/config.json) overrides public (./config.json)
function loadConfig() {
  const publicConfigPath = path.join(__dirname, 'config.json');
  const privateConfigPath = path.join(app.getPath('home'), '.config', 'pr-reviewer', 'config.json');

  const defaults = {
    aiCommand: 'hermes',
    aiSendArgs: ['send', '--to'],
    aiChatId: null,
    aiTagPrefix: '@Hermes',
    hermesProfile: 'wt',
    reviewSaveDir: '',  // Will default to app userData/reviews
    prFilter: { reviewRequested: true, titleContains: '', excludeTitleStartsWith: [] },
    repoOwner: '',
    repoName: '',
    repoPath: '',
    editorCommand: 'code',
    contextLines: 5,
    cache: { maxAgeMinutes: 1440, prefetchMetaTtlMinutes: 15 },
    imageUpload: {
      enabled: false,
      provider: 's3',
      s3Bucket: '',
      s3Prefix: '',
      s3Acl: 'public-read',
      awsProfile: 'default',
      awsRegion: 'us-east-1'
    },
    autoFix: {
      enabled: false
    }
  };

  let config = { ...defaults };

  try {
    const raw = fs.readFileSync(publicConfigPath, 'utf8');
    const parsed = JSON.parse(raw);
    config = { ...config, ...parsed };
    if (parsed.imageUpload) config.imageUpload = { ...config.imageUpload, ...parsed.imageUpload };
    if (parsed.prFilter) config.prFilter = { ...config.prFilter, ...parsed.prFilter };
    if (parsed.autoFix) config.autoFix = { ...config.autoFix, ...parsed.autoFix };
    if (parsed.cache) config.cache = { ...config.cache, ...parsed.cache };
  } catch (err) {
    console.error('[loadConfig] Public config not loaded:', err.message);
  }

  try {
    const raw = fs.readFileSync(privateConfigPath, 'utf8');
    const parsed = JSON.parse(raw);
    config = { ...config, ...parsed };
    if (parsed.imageUpload) config.imageUpload = { ...config.imageUpload, ...parsed.imageUpload };
    if (parsed.prFilter) config.prFilter = { ...config.prFilter, ...parsed.prFilter };
    if (parsed.autoFix) config.autoFix = { ...config.autoFix, ...parsed.autoFix };
    if (parsed.cache) config.cache = { ...config.cache, ...parsed.cache };
  } catch (err) {
    console.error('[loadConfig] Private config not loaded:', err.message);
  }

  return config;
}

const appConfig = loadConfig();

// Parse CLI args
let aiChatId = appConfig.aiChatId;
let cliPrNumber = null;
const rawArgs = process.argv.slice(2);
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--chat-id' && rawArgs[i + 1]) {
    aiChatId = rawArgs[++i];
  } else if (rawArgs[i] === '--pr-number' && rawArgs[i + 1]) {
    cliPrNumber = rawArgs[++i];
  }
}

const positionalArgs = rawArgs.filter((_, i) => {
  const prev = rawArgs[i - 1];
  return rawArgs[i] !== '--chat-id' && rawArgs[i] !== '--pr-number'
    && prev !== '--chat-id' && prev !== '--pr-number';
});

function sendAiMessage(message, prNumber) {
  if (!aiChatId) {
    const prefix = prNumber ? `[PR #${prNumber}] ` : '';
    log('INFO', '[ai] No chat-id configured, sending via chat -q');
    // Use hermes chat -q for non-interactive single query (hermes send requires --to)
    const args = ['chat', '-p', appConfig.hermesProfile || 'wt', '-q', prefix + message];
    execFile(appConfig.aiCommand, args, (err, stdout, stderr) => {
      if (err) log('ERROR', `[${appConfig.aiCommand}] send failed:`, err.message, stderr);
      else log('INFO', `[${appConfig.aiCommand}] message sent via chat`);
    });
    return;
  }
  const args = [...appConfig.aiSendArgs, aiChatId, message];
  log('INFO', '[ai] Sending to chat-id:', aiChatId, 'message:', message.substring(0, 100));
  execFile(appConfig.aiCommand, args, (err, stdout, stderr) => {
    if (err) log('ERROR', `[${appConfig.aiCommand}] send failed:`, err.message, stderr);
    else log('INFO', `[${appConfig.aiCommand}] message sent`);
  });
}

// Ask AI and wait for response
function askAiQuestion(question, prNumber) {
  return new Promise((resolve) => {
    const prefix = prNumber ? `[PR #${prNumber}] ` : '';
    const args = ['chat', '-p', appConfig.hermesProfile || 'wt', '-q', prefix + question];
    log('INFO', `[ask] Sending question (first 100): ${(prefix + question).substring(0, 100)}`);
    execFile(appConfig.aiCommand, args, { timeout: 120000 }, (err, stdout) => {
      if (err) {
        log('ERROR', `[${appConfig.aiCommand}] ask failed:`, err.message);
        resolve({ error: err.message });
      } else {
        log('INFO', `[ask] Response received: ${stdout.length} chars`);
        resolve({ response: cleanHermesResponse(stdout) });
      }
    });
  });
}

// Fetch lightweight PR context (title + branches) for the AI chat dropdown
async function getPrChatContext(prNumber, repoKey) {
  if (!prNumber) return '';
  let owner = appConfig.repoOwner || '';
  let repo = appConfig.repoName || '';
  if (repoKey && repoKey.includes('/')) {
    [owner, repo] = repoKey.split('/');
  }
  if (!owner || !repo) return `PR #${prNumber}`;
  try {
    const out = await execPromise(
      `gh pr view ${prNumber} --repo ${owner}/${repo} --json title,headRefName,baseRefName --jq '{title,headRefName,baseRefName}'`,
      { timeout: 15000 }
    );
    const info = JSON.parse(out.trim());
    return `PR #${prNumber} in ${owner}/${repo}${info.title ? ': ' + info.title : ''} (${info.baseRefName || '?'} <- ${info.headRefName || '?'})`;
  } catch (err) {
    log('WARN', '[ai-chat] Failed to fetch PR context:', err.message);
    return `PR #${prNumber} in ${owner}/${repo}`;
  }
}

// The lines every agent prompt must carry when the agent may run git. The app's
// own clone is named explicitly, and the reviewer's checkouts are named as
// off-limits: an agent that picks ~/Website-Toolbox both switched the branch the
// reviewer was working on and left pr-<N> branches behind in it.
function repoWritePolicyLines(repoPath) {
  if (!repoPath) return [];
  return [
    'Repository checkout to use for ALL git commands: ' + repoPath,
    'Run every git command in that directory. NEVER run a branch- or tree-changing command (git checkout, git switch, git fetch, git pull, git push, git merge, git cherry-pick, git worktree add/remove, git commit, git reset) in ~/Website-Toolbox, ~/Repos/Website-Toolbox, /Users/sandeep/Website-Toolbox or any other copy of this repository — those are the user\'s own working copies and their current branch must not change. Read-only commands (git show, git log, git diff with explicit refs, git grep) against them are fine.'
  ];
}

// Build a conversational prompt embedding prior messages for back-and-forth chat
function buildChatPrompt(context, history, message, repoPath) {
  const lines = [
    'You are an AI coding assistant helping review a pull request in the PR Reviewer desktop app.',
    "Answer the user's questions about the code, the branch, or the pull request concisely and helpfully.",
    'When you need to search or locate files/code, ALWAYS prefer `fd` over `find` and `rg` over `grep` — they are installed and far faster.'
  ];
  for (const line of repoWritePolicyLines(repoPath)) lines.push(line);
  if (context) lines.push('Current pull request context: ' + context);
  lines.push('');
  lines.push('Conversation so far:');
  const hist = Array.isArray(history) ? history : [];
  if (hist.length === 0) lines.push('(none)');
  for (const h of hist) {
    if (h && typeof h.content === 'string') {
      lines.push((h.role === 'user' ? 'User' : 'Assistant') + ': ' + h.content);
    }
  }
  lines.push('');
  lines.push('User: ' + message);
  lines.push('Assistant:');
  return lines.join('\n');
}

// Strip hermes CLI UI chrome from `chat -q` output so the user sees only the
// answer: leading "Warning:" banners, the echoed prompt block, box-drawing UI
// (╭─ Hermes ─╮ ... ╰──╯), and the session footer ("Resume session...", etc.).
function cleanHermesResponse(stdout) {
  if (!stdout) return '';
  let text = stdout;

  // Strip leading warning/banner lines (e.g. "Warning: Unknown toolsets: ...")
  text = text.replace(/^(?:Warning:[^\n]*\n*)+/g, '');

  // If hermes drew a box (the final answer is in the last ╭─...╮ block), extract it.
  const lastBoxStart = text.lastIndexOf('╭');
  if (lastBoxStart !== -1) {
    const boxEnd = text.indexOf('╰', lastBoxStart);
    const nl = text.indexOf('\n', lastBoxStart);
    if (boxEnd !== -1 && nl !== -1 && nl < boxEnd) {
      text = text.substring(nl + 1, boxEnd);
      // Strip the "│ " border pipes hermes puts on each box content line.
      text = text.replace(/^│\s*/gm, '').replace(/\s*│$/gm, '');
    }
  } else {
    // No box UI — drop the echoed prompt block and keep whatever follows it.
    const asstIdx = text.lastIndexOf('Assistant:');
    if (asstIdx !== -1) {
      text = text.substring(asstIdx + 'Assistant:'.length);
    }
  }

  // Strip the session footer
  text = text.replace(/\n\s*Resume (?:this session|session) with:[\s\S]*$/i, '');
  text = text.replace(/\n\s*Session:\s*[\w\d_-]+[\s\S]*$/i, '');
  text = text.replace(/\n\s*(Duration|Messages):\s*[\s\S]*$/i, '');

  return text.trim();
}

// AI chat IPC: send a message with conversation history, stream the reply back
// incrementally so the user sees the agent "thinking" live instead of a static
// "Thinking..." bubble. Uses spawn() (not execFile) so stdout chunks arrive as
// they're produced; each chunk is throttled and pushed to the renderer over the
// 'ai-chat-stream' channel, and a final 'done' event carries the cleaned reply.
ipcMain.handle('ai-chat', async (event, { message, prNumber, repoKey, history }) => {
  const prompt = buildChatPrompt(await getPrChatContext(prNumber, repoKey), history, message || '', getLocalRepoPath(repoKey || ''));
  // `--format stream-json` streams newline-delimited JSON events instead of the
  // boxed terminal rendering that `-q` uses. The box re-renders markdown for the
  // terminal and strips the ``` fences, so perl/html/json code reached the bubble
  // as loose paragraphs instead of code blocks; stream-json hands the raw
  // markdown over untouched (`text` deltas, finalized by the `result` event).
  // Do NOT pass -t/--toolsets here. An explicit list REPLACES the profile's
  // platform_toolsets.<surface> allow-list (gateway/session_policy.py), and the
  // composite name 'hermes-cli' expands to tools the CLI surface does not have
  // (kanban_*) - the gateway then refuses the WHOLE session with
  // "invalid_params: toolsets: not available on this surface: kanban_attach, ..."
  // and the chat bubble came back empty on every message. Omitting the flag uses
  // the profile's own cli toolset list, which is the surface-correct set.
  const args = ['chat', '-p', appConfig.hermesProfile || 'wt', '--format', 'stream-json', '-q', prompt];
  log('INFO', `[ai-chat] Sending (first 100): ${prompt.substring(0, 100)}`);
  return new Promise((resolve) => {
    const { spawn } = require('child_process');
    // IMPORTANT: No wall-clock kill timeout. The old spawn call passed a hard
    // 300-second kill timeout — SIGTERM mid-answer — that killed the agent while
    // it was still producing output (verified: hermes converts that SIGTERM into
    // a KeyboardInterrupt internally and exits with signal=SIGINT, so the old
    // SIGTERM-only check never fired and truncated answers were silently shipped
    // as complete). Hermes itself has no
    // such cap: its `agent.gateway_timeout` (default 1800s) only fires when the
    // agent is completely idle, and `agent.run_budget_seconds` (default off) is
    // unset. We rely on Hermes to finish on its own; a liveness heartbeat below
    // keeps the UI honest about long runs instead of killing them.
    const child = spawn(appConfig.aiCommand, args);
    const sender = event.sender;
    const startedAt = Date.now();
    const state = newHermesStreamState(); // answer text + activity steps from the JSON feed
    let lineBuf = ''; // partial stdout line waiting for its newline
    let stderrText = '';
    let lastEmit = 0;
    let lastChunkAt = Date.now();
    let lastHeartbeatAt = 0;
    let closed = false; // guards resolve() from firing twice

    // Liveness heartbeat: if the agent goes quiet for >120s but is still alive,
    // nudge the UI with elapsed time ("still working… 2m 13s") every 30s — purely
    // informational, never a kill. The long gaps are the model thinking between
    // tool calls, which can run minutes without emitting a single line.
    const heartbeat = setInterval(() => {
      if (closed) { clearInterval(heartbeat); return; }
      const quietFor = Date.now() - lastChunkAt;
      if (quietFor > 120000 && Date.now() - lastHeartbeatAt >= 30000) {
        lastHeartbeatAt = Date.now();
        const elapsed = Math.round((Date.now() - startedAt) / 1000);
        log('INFO', `[ai-chat] No output for ${Math.round(quietFor / 1000)}s (elapsed ${elapsed}s) — heartbeat to keep UI honest (agent still alive).`);
        try { sender.send('ai-chat-stream', { text: '', steps: [], heartbeat: true, elapsed, done: false }); } catch {}
      }
    }, 30000);

    const finish = (result) => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      resolve(result);
    };

    const emitStream = (force) => {
      // Throttle emits to ~80ms so we don't spam IPC on fast token streams.
      const now = Date.now();
      if (!force && now - lastEmit < 80) return;
      lastEmit = now;
      lastChunkAt = now;
      // Send the accumulated activity feed (steps) plus the partial answer so
      // the dialog always shows what the agent is doing right now.
      try {
        sender.send('ai-chat-stream', { text: state.answer, steps: state.steps, done: false });
      } catch {}
    };

    // One complete line of the JSON feed -> state; emit whenever it changed.
    const feedLine = (line) => {
      if (applyHermesStreamLine(line, state)) emitStream(false);
    };

    // Newline-delimited JSON: buffer until each line is complete, then hand it
    // to the parser (chunks split mid-line are the common case).
    child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString();
      let nl;
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        feedLine(lineBuf.slice(0, nl));
        lineBuf = lineBuf.slice(nl + 1);
      }
    });

    // In stream-json mode stderr carries CLI warnings only — log them instead of    // letting them leak into the reply bubble.
    child.stderr.on('data', (chunk) => {
      stderrText += chunk.toString();
      const warn = chunk.toString().trim();
      if (warn) log('WARN', `[ai-chat] stderr: ${warn.substring(0, 300)}`);
    });

    child.on('error', (err) => {
      log('ERROR', '[ai-chat] spawn error:', err.message);
      finish({ error: err.message });
    });

    child.on('close', (code, signal) => {
      // A process that ended with a nonzero exit code, a signal, or without
      // producing any output is NOT a clean completion — surface it honestly.
      // (hermes converts SIGTERM into SIGINT internally, so checking both is
      // required; previously only SIGTERM was checked and truncated answers
      // were silently shipped as complete.)
      if (lineBuf.trim()) feedLine(lineBuf); // flush a final event with no trailing newline
      const clean = state.answer;
      const truncated = code !== 0 || signal || !state.done || clean.length === 0;
      if (truncated) {
        const why = signal
          ? `process ended by ${signal}`
          : (code !== 0
            ? `process exited with code ${code}`
            : (!state.done ? 'agent never sent a result event' : 'no output produced'));
        log('WARN', `[ai-chat] Hermes result may be INCOMPLETE (${why}) — ${clean.length} chars.`);
        if (stderrText.trim()) log('WARN', `[ai-chat] stderr: ${stderrText.trim().slice(-300)}`);
        // Nothing came back AND the CLI named a reason: that is a failure to start,
        // not a truncation — saying "incomplete" there sent the reviewer off
        // re-sending a message that could never work.
        const reason = (state.error || '').trim();
        const msg = clean.length === 0 && reason
          ? `Hermes could not answer: ${reason}`
          : `Answer may be incomplete (${why}). Here's what was produced so far; re-send to continue.`;
        try { sender.send('ai-chat-stream', { text: clean, status: '', error: msg, timedOut: true, done: true }); } catch {}
        finish({ error: msg, response: clean });
        return;
      }
      log('INFO', `[ai-chat] Response received: ${clean.length} chars`);
      try { sender.send('ai-chat-stream', { text: clean, done: true }); } catch {}
      finish({ response: clean });
    });
  });
});

// --- stream-json answer feed -------------------------------------------------
// `hermes chat --format stream-json` prints one JSON object per line:
//   {"type":"text","text":"..."}      raw markdown deltas (code fences intact)
//   {"type":"tool_use","name":...}    a tool call started -> activity feed row
//   {"type":"tool_result","name":...} the tool call finished
//   {"type":"result","text":"..."}    the finished answer (authoritative)
// Everything else — system init, the session footer, blank lines — is chrome.
function newHermesStreamState() {
  return { answer: '', steps: [], seen: new Set(), done: false, error: '' };
}

// Apply one line of the feed to the state. Returns true when the payload
// changed (answer text or a new step) so the caller knows when to emit.
function applyHermesStreamLine(line, state) {
  const t = (line || '').trim();
  if (!t || t.charAt(0) !== '{') return false; // CLI chrome / session footer
  let ev;
  try { ev = JSON.parse(t); } catch (e) { return false; }
  if (!ev || typeof ev.type !== 'string') return false;
  if (ev.type === 'text') {
    state.answer += typeof ev.text === 'string' ? ev.text : '';
    return true;
  }
  if (ev.type === 'tool_use') return addHermesStep(state, formatHermesToolStep(ev));
  if (ev.type === 'result') {
    if (typeof ev.text === 'string') state.answer = ev.text; // final: replaces deltas
    // A run that could not start at all (bad args, provider/auth failure) puts the
    // reason here and exits non-zero with no text — keep it so the bubble can say
    // what actually went wrong instead of "answer may be incomplete".
    if (typeof ev.error === 'string' && ev.error.trim()) state.error = ev.error.trim();
    state.done = true;
    return true;
  }
  return false; // system/init, tool_result, anything unknown
}

// Activity-feed row for a tool call: "running terminal: ls -la…". Carrying the
// command makes the feed tell the reviewer what the agent actually did.
function formatHermesToolStep(ev) {
  const name = String((ev && ev.name) || '').trim();
  if (!name) return '';
  const input = (ev && typeof ev.input === 'object' && ev.input) || {};
  let detail = '';
  for (const key of ['command', 'query', 'pattern', 'path', 'url', 'file_path']) {
    const v = input[key];
    if (typeof v === 'string' && v.trim()) { detail = v.trim().split('\n')[0]; break; }
  }
  const step = detail ? `${name}: ${detail}` : name;
  return `running ${step.length > 120 ? step.slice(0, 117) + '\u2026' : step}\u2026`;
}

function addHermesStep(state, step) {
  if (!step || state.seen.has(step)) return false;
  state.seen.add(step);
  state.steps.push(step);
  return true;
}

function expandPath(p) {
  if (p && p.startsWith('~')) {
    return path.join(app.getPath('home'), p.slice(1));
  }
  return p;
}

// Derive local repo path from repoKey (owner/repo) or appConfig.
// The app works ONLY in its own clone under the app data directory. It must
// never fall back to the reviewer's working copies (~/Repos/..., ~/<repo>):
// this path is used for fetches, ref updates, worktree add/remove and prune,
// which would disturb the checkout the reviewer has open in their editor.
const warnedMissingClone = new Set();
const warnedForeignConfigPath = new Set();

// Every fs/git operation that WRITES to a repository goes through this. The rule
// itself (which paths count as the app's own) lives in repo-guard.js so main.js
// and the unit tests cannot drift apart.
function ownsRepoPath(repoPath) {
  return isAppOwnedRepoPath(repoPath, { appDataDir: getAppDataDir(), tmpDir: os.tmpdir() });
}

// Log-and-refuse: callers either skip the mutation or bail out early. Nothing in
// this app may mutate a checkout it does not own (see repo-guard.js).
function refuseForeignWrite(repoPath, what) {
  log('WARN', `[repo-guard] Not ${what} in ${repoPath} - that is not the app's own clone, so it is the reviewer's checkout and must keep its branch and its branches`);
  return false;
}

function getLocalRepoPath(repoKey) {
  const repoName = repoKey && repoKey.includes('/')
    ? repoKey.split('/')[1]
    : (appConfig.repoName || 'Website-Toolbox');
  const dataReposPath = path.join(getAppDataDir(), 'repos', repoName);
  if (fs.existsSync(dataReposPath)) return dataReposPath;
  // A configured repoPath OUTSIDE the app's own clones is deliberately ignored:
  // handing it out is how the reviewer's checkout got fetched into, given pr-<N>
  // branches and switched to a PR branch. The app says so once and uses its own
  // (not yet cloned) location instead.
  const defaultRepoKey = `${appConfig.repoOwner}/${appConfig.repoName}`;
  if ((!repoKey || repoKey === defaultRepoKey) && appConfig.repoPath && !ownsRepoPath(appConfig.repoPath)) {
    if (!warnedForeignConfigPath.has(appConfig.repoPath)) {
      warnedForeignConfigPath.add(appConfig.repoPath);
      log('WARN', `[repo-path] Ignoring config repoPath ${appConfig.repoPath}: it is outside the app's own clones (${path.join(getAppDataDir(), 'repos')}) and is never written to`);
    }
  }
  // Not cloned yet: return the app's own location and say so once, instead of
  // quietly reading and writing the reviewer's own checkout.
  if (!warnedMissingClone.has(repoName)) {
    warnedMissingClone.add(repoName);
    log('WARN', '[repo-path] No app clone for ' + repoName + ' at ' + dataReposPath + ' - clone it there; the app no longer falls back to ~/Repos');
  }
  return dataReposPath;
}

// Get the app's data directory for reviews, drafts, images, etc.
function getAppDataDir() {
  return app.getPath('userData');
}

function getReviewDir() {
  const configured = appConfig.reviewSaveDir;
  if (configured) {
    return expandPath(configured);
  }
  // Default to app's userData/reviews
  const dir = path.join(getAppDataDir(), 'reviews');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getDraftsDir() {
  const dir = path.join(getAppDataDir(), 'drafts');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// PR-specific draft management (persists across app restarts)
function getPrDraftDir() {
  const dir = path.join(app.getPath('home'), '.config', 'pr-reviewer', 'drafts');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getPrDraftPath(prNumber) {
  const safePr = safePrNumber(prNumber);
  if (!safePr) return null;
  return path.join(getPrDraftDir(), `pr-${safePr}.json`);
}

function savePrDraft(prNumber, data) {
  try {
    const draftPath = getPrDraftPath(prNumber);
    if (!draftPath) return null;
    const payload = {
      comments: data.comments || [],
      prNumber: safePrNumber(prNumber),
      repoKey: data.repoKey || null,
      reviewBody: data.reviewBody || '',
      timestamp: new Date().toISOString()
    };
    atomicWriteFileSync(draftPath, JSON.stringify(payload, null, 2));
    return draftPath;
  } catch (err) {
    log('ERROR', '[pr-draft] save failed:', err.message);
    return null;
  }
}

function loadPrDraft(prNumber) {
  try {
    const draftPath = getPrDraftPath(prNumber);
    if (!draftPath || !fs.existsSync(draftPath)) return null;
    const raw = fs.readFileSync(draftPath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    log('ERROR', '[pr-draft] load failed:', err.message);
    return null;
  }
}

function deletePrDraft(prNumber) {
  try {
    const draftPath = getPrDraftPath(prNumber);
    if (draftPath && fs.existsSync(draftPath)) {
      fs.unlinkSync(draftPath);
    }
  } catch (err) {
    log('ERROR', '[pr-draft] delete failed:', err.message);
  }
}

function getGeneratedDir() {
  const dir = path.join(getAppDataDir(), 'generated');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Cleanup old files based on retention policy
function cleanupOldFiles() {
  const cleanup = appConfig.cleanup || {};
  if (!cleanup.enabled) {
    log('INFO', '[cleanup] Disabled');
    return;
  }

  const retentionDays = cleanup.retentionDays || 180;
  const cutoffMs = Date.now() - (retentionDays * 24 * 60 * 60 * 1000);
  let deletedCount = 0;

  const dirsToClean = [
    { dir: getReviewDir(), label: 'reviews' },
    { dir: getDraftsDir(), label: 'drafts' },
    { dir: getGeneratedDir(), label: 'generated' },
    { dir: path.join(getReviewDir(), 'images'), label: 'images' }
  ];

  for (const { dir, label } of dirsToClean) {
    if (!fs.existsSync(dir)) continue;

    const files = fs.readdirSync(dir);
    for (const file of files) {
      const filePath = path.join(dir, file);
      try {
        const stat = fs.statSync(filePath);
        if (stat.isFile() && stat.mtimeMs < cutoffMs) {
          fs.unlinkSync(filePath);
          deletedCount++;
        }
      } catch (err) {
        log('ERROR', `[cleanup] Error processing ${filePath}:`, err.message);
      }
    }
  }

  if (deletedCount > 0) {
    log('INFO', `[cleanup] Deleted ${deletedCount} files older than ${retentionDays} days`);
  } else {
    log('INFO', `[cleanup] No files older than ${retentionDays} days to delete`);
  }
}

// Clean up auto-fix worktrees left behind by hermes or previous runs
function cleanupWorktrees() {
  const worktreesDir = path.join(app.getPath('userData'), 'worktrees');
  if (!fs.existsSync(worktreesDir)) return;

  try {
    const entries = fs.readdirSync(worktreesDir);
    let cleaned = 0;
    for (const entry of entries) {
      const worktreePath = path.join(worktreesDir, entry);
      try {
        // Check if it's a directory (worktree) that's not currently in use
        const stat = fs.statSync(worktreePath);
        if (!stat.isDirectory()) continue;

        // Try to remove the worktree via git, falling back to rm -rf
        const repoPath = getLocalRepoPath(`${appConfig.repoOwner}/${appConfig.repoName}`);
        try {
          execSync(`git worktree remove --force "${worktreePath}"`, { cwd: repoPath, timeout: 10000 });
        } catch {
          // git worktree remove failed, try direct delete
          fs.rmSync(worktreePath, { recursive: true, force: true });
        }
        cleaned++;
        log('INFO', `[cleanup] Removed worktree: ${entry}`);
      } catch (err) {
        log('ERROR', `[cleanup] Failed to remove worktree ${entry}:`, err.message);
      }
    }
    if (cleaned > 0) {
      // Prune any stale worktree references
      const repoPath = getLocalRepoPath(`${appConfig.repoOwner}/${appConfig.repoName}`);
      try { execSync('git worktree prune', { cwd: repoPath, timeout: 5000 }); } catch {}
      log('INFO', `[cleanup] Cleaned up ${cleaned} worktree(s)`);
    }
  } catch (err) {
    log('ERROR', '[cleanup] Error scanning worktrees:', err.message);
  }
}

// Draft management
function getDraftPath(diffFilePath) {
  const draftDir = getDraftsDir();
  const crypto = require('crypto');
  const hash = crypto.createHash('md5').update(diffFilePath || 'unsaved').digest('hex').slice(0, 12);
  return path.join(draftDir, `draft-${hash}.json`);
}

function saveDraft(diffFilePath, draft) {
  try {
    const draftPath = getDraftPath(diffFilePath);
    atomicWriteFileSync(draftPath, JSON.stringify(draft, null, 2));
    return draftPath;
  } catch (err) {
    log('ERROR', '[draft] save failed:', err.message);
    return null;
  }
}

function loadDraft(diffFilePath) {
  try {
    const draftPath = getDraftPath(diffFilePath);
    if (fs.existsSync(draftPath)) {
      const raw = fs.readFileSync(draftPath, 'utf8');
      return JSON.parse(raw);
    }
  } catch (err) {
    log('ERROR', '[draft] load failed:', err.message);
  }
  return null;
}

function deleteDraft(diffFilePath) {
  try {
    const draftPath = getDraftPath(diffFilePath);
    if (fs.existsSync(draftPath)) {
      fs.unlinkSync(draftPath);
    }
  } catch (err) {
    log('ERROR', '[draft] delete failed:', err.message);
  }
}

// S3 upload
function uploadImageToS3(imageDataUrl, fileName) {
  return new Promise((resolve, reject) => {
    const upload = appConfig.imageUpload || {};
    if (!upload.enabled || !upload.s3Bucket) {
      return reject(new Error('S3 image upload not configured'));
    }

    const tmpPath = path.join(getGeneratedDir(), fileName);
    const base64 = imageDataUrl.replace(/^data:image\/\w+;base64,/, '');
    fs.writeFileSync(tmpPath, Buffer.from(base64, 'base64'));

    const bucket = upload.s3Bucket;
    const prefix = upload.s3Prefix || '';
    const acl = upload.s3Acl || 'public-read';
    const profile = upload.awsProfile || 'default';
    const region = upload.awsRegion || 'us-east-1';
    const s3Key = prefix ? `${prefix}/${fileName}` : fileName;

    const cmd = `aws --profile ${profile} --region ${region} s3 cp "${tmpPath}" "s3://${bucket}/${s3Key}" --acl ${acl}`;

    exec(cmd, { timeout: 30000 }, (err) => {
      try { fs.unlinkSync(tmpPath); } catch (e) { console.warn('[s3] Failed to clean up temp file:', e.message); }

      if (err) {
        log('ERROR', '[s3] upload failed:', err.message);
        return reject(new Error(`S3 upload failed: ${err.message}`));
      }

      const urlPath = prefix ? `${prefix}/${fileName}` : fileName;
      const url = `https://${bucket}.s3.amazonaws.com/${urlPath.split('/').map(encodeURIComponent).join('/')}`;
      log('INFO', '[s3] uploaded:', url);
      resolve(url);
    });
  });
}

// Generate diff for a PR
// Helper: exec with promise
function execPromise(cmd, options = {}) {
  return new Promise((resolve, reject) => {
    exec(cmd, { maxBuffer: 10 * 1024 * 1024, ...options }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${err.message}\n${stderr || ''}`));
      else resolve(stdout.trim());
    });
  });
}

// Helper: paginate through all reviews for a PR
async function getAllReviews(owner, repo, prNumber) {
  let page = 1;
  let allReviews = [];

  while (true) {
    const stdout = await execPromise(
      `gh api "repos/${owner}/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}"`
    );
    const pageReviews = JSON.parse(stdout || '[]');
    if (pageReviews.length === 0) break;
    allReviews = allReviews.concat(pageReviews);
    if (pageReviews.length < 100) break;
    page++;
  }

  return allReviews;
}

// Helper: find last commit before a date
async function findLastCommitBefore(owner, repo, prNumber, targetDate) {
  let page = 1;
  let result = null;

  while (true) {
    const stdout = await execPromise(
      `gh api "repos/${owner}/${repo}/pulls/${prNumber}/commits?per_page=100&page=${page}"`
    );
    const commits = JSON.parse(stdout || '[]');
    if (commits.length === 0) break;

    // Find last commit with date <= targetDate
    for (const commit of commits) {
      if (commit.commit.committer.date <= targetDate) {
        result = commit.sha;
      }
    }

    // If all commits are after target date, we've gone past the boundary
    if (commits[0].commit.committer.date > targetDate) {
      break;
    }

    // If the last commit in this page is after target date, we found our boundary
    if (commits[commits.length - 1].commit.committer.date > targetDate && result) {
      return result;
    }

    if (commits.length < 100) break;
    page++;
  }

  return result;
}

// Resolve the base SHA for a PR (the commit a review's diff is measured against).
// For 'since-review' mode this is the most recent non-COMMENTED review's commit;
// otherwise (or if no review) it's the PR's base branch SHA. Runs independent of
// gh pr view / gh pr diff so it can execute in parallel with them.
async function resolveBaseSha(owner, repo, prNumber, diffMode) {
  let baseSha = null;
  let reviewInfo = null;

  if (diffMode === 'since-review') {
    // Find the most recent non-COMMENTED review
    const allReviews = await getAllReviews(owner, repo, prNumber);
    const reviews = allReviews
      .filter(r => r.user.login === owner && r.submitted_at && r.state !== 'COMMENTED')
      .sort((a, b) => new Date(b.submitted_at) - new Date(a.submitted_at));

    if (reviews.length > 0) {
      const review = reviews[0];

      if (review.state === 'DISMISSED') {
        // For dismissed reviews, use commit_id directly
        baseSha = review.commit_id;
        reviewInfo = { date: review.submitted_at, state: review.state };
      } else {
        // For non-dismissed reviews, verify commit_id is not mutated
        const commitDate = await execPromise(
          `gh api "repos/${owner}/${repo}/commits/${review.commit_id}" --jq '.commit.committer.date'`
        );

        if (commitDate > review.submitted_at) {
          // Commit date is after review date — commit_id was mutated
          const actualCommit = await findLastCommitBefore(owner, repo, prNumber, review.submitted_at);
          if (actualCommit) {
            baseSha = actualCommit;
            reviewInfo = { date: review.submitted_at, state: review.state, commitMutated: true };
          } else {
            baseSha = review.commit_id;
            reviewInfo = { date: review.submitted_at, state: review.state };
          }
        } else {
          baseSha = review.commit_id;
          reviewInfo = { date: review.submitted_at, state: review.state };
        }
      }
    }
  }

  // If no review found or mode is 'full', use base..head diff
  if (!baseSha) {
    const baseShaFromApi = await execPromise(
      `gh api repos/${owner}/${repo}/pulls/${prNumber} --jq '.base.sha'`
    );
    baseSha = baseShaFromApi;
    reviewInfo = null;
  }

  return { baseSha, reviewInfo };
}

// Run an async function over an array with a bounded concurrency limit.
// Preserves order of results. Used to parallelize independent per-commit
// git operations without spawning unbounded numbers of child processes.
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  async function worker() {
    while (true) {
      const idx = i++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Compute the net diff of ONLY the PR's own commits since the last review,
// applied on top of the review base commit. This is what GitHub shows as
// "changes since your review": intermediate placeholder states cancel out
// (added in one commit, removed in the next), while master's merged-in
// changes are excluded. A plain `git diff base..head` cannot do this because
// the PR branch absorbs master merges into the base..head range.
//
// Implementation: create a detached temp worktree at the review base, replay
// the given (non-merge, after-review) commit SHAs onto it via cherry-pick -n
// (no commit, so no author config needed), resolving any conflict by taking
// the PR commit's version (these are the PR's own changes), then diff the
// worktree against the review base. The rebased state is also written to a
// persistent ref (`sinceReviewRef`) so later per-file operations (context
// expansion) can diff against the exact same base — keeping them consistent
// with what's displayed. The worktree itself is removed in a finally.
// A branch can absorb master as a SINGLE-PARENT commit (a manual
// "Merge branch 'master' into X" committed as an ordinary commit). GitHub
// reports it with one parent, so a parents.length < 2 filter alone lets it
// through, and replaying it dumps master's whole changeset into the
// since-review diff as if the PR author had written it (PR #7377: 29 master
// files — domain, import, statistics, S3, bot — in a real 51-file diff).
// Match "Merge ... master ..." so a legitimate commit like "Merge conflict
// fix" is not dropped.
function isMasterImportCommit(commit) {
  const msg = String((commit && commit.commit && commit.commit.message) || '').split('\n')[0].trim();
  return /^merge\b/i.test(msg) && /\bmaster\b/i.test(msg);
}

async function computeSinceReviewNetDiff(repoPath, baseSha, afterReviewShas, headSha) {
  if (!repoPath || !baseSha || !afterReviewShas || afterReviewShas.length === 0) {
    return { diff: '', sinceReviewRef: null };
  }
  // Replaying PR commits needs `git worktree add` + cherry-pick in the clone; a
  // checkout the app does not own is left alone and the caller falls back to the
  // plain PR diff.
  if (!ownsRepoPath(repoPath)) {
    refuseForeignWrite(repoPath, 'replaying PR commits to build the since-review diff');
    return { diff: '', sinceReviewRef: null };
  }
  const worktreePath = path.join(os.tmpdir(), `pr-reviewer-since-review-${Date.now()}`);
  const wtQ = JSON.stringify(worktreePath); // shell-quote the (space-containing) temp path
  // Deterministic, base-scoped ref so expand/other ops can diff against the
  // same rebased state. Overwriting on repeat loads keeps it fresh.
  const sinceReviewRef = `refs/tmp/pr-reviewer-since-review/${baseSha}`;
  let created = false;
  try {
    // Remove any stale ref for this base before writing the new rebase.
    await execPromise(`git update-ref -d ${sinceReviewRef}`, { cwd: repoPath }).catch(() => {});

    await execPromise(`git worktree add --detach ${wtQ} ${baseSha}`, { cwd: repoPath, timeout: 60000 });
    created = true;

    // Replay the PR's own commits onto the review base.
    // Paths that conflict during the replay are collected here; their final
    // diff is rebuilt from the author's residue (see below), because the
    // replayed file carries master content the branch had absorbed.
    const conflictedPaths = new Set();
    // Per-file diff ranges for conflicted files, which are shown as the
    // author's residue against master rather than base..sinceReviewRef.
    // Context expansion reads this so expanding a line uses the same range.
    const residueRanges = {};
    for (const sha of afterReviewShas) {
      try {
        await execPromise(`git cherry-pick -n ${sha}`, { cwd: worktreePath, timeout: 30000 });
      } catch (err) {
        // Conflict — take the COMMIT BEING REPLAYED (--theirs), i.e. the PR
        // author's version. The old --ours (review base) rule silently
        // DELETED the author's work whenever a later commit touching the same
        // file also conflicted: PR #7692's thread.tpl conflicted in three
        // consecutive replays (81343c92, 508e143ef6, ace50b3d66), each
        // resetting it to the review base, so the author's change vanished
        // from the diff AND the sidebar with no error while GitHub listed it.
        //
        // --theirs alone is NOT the final answer for these files: the
        // replayed file is the author's whole-tree version, which carries
        // master content the branch absorbed via merges (#7359's
        // deploy_branch.cgi showed master's autoAssignOnDeploy/setDeployStatus
        // as PR work). Every path taken here is recorded so its diff can be
        // rebuilt from the AUTHOR'S RESIDUE instead — what the branch changed
        // relative to master — which excludes absorbed master content while
        // keeping the author's real edits.
        //
        // Resolve PATH BY PATH. `git checkout --theirs -- a b c` aborts the
        // WHOLE command as soon as any one path has no theirs stage (a file
        // the commit deleted has stages 1+2 only, "does not have their
        // version"), and the abort was swallowed — so a single such path left
        // the conflict markers of EVERY conflicted file in the tree, staged by
        // the `git add -A` below and rendered as a diff (PR #6967 showed
        // `<<<<<<< HEAD` / `>>>>>>> ...` blocks that GitHub has no trace of).
        const conflicted = await execPromise(
          `git diff --name-only -z --diff-filter=U`,
          { cwd: worktreePath }
        ).catch(() => '');
        const files = String(conflicted || '').split('\0').filter(Boolean);
        if (files.length === 0) {
          // No conflicted paths reported but cherry-pick still failed (e.g.
          // a commit that deletes a file we also have). Take the replayed side.
          await execPromise(`git checkout --theirs -- .`, { cwd: worktreePath }).catch(() => {});
        } else {
          const unmerged = await execPromise(`git ls-files -u -z`, { cwd: worktreePath }).catch(() => '');
          // "<mode> <sha> <stage>\0<path>\0" — stage 3 is "theirs".
          const theirsPaths = new Set();
          for (const entry of String(unmerged || '').split('\0')) {
            const m = entry.match(/^\S+ \S+ (\d)\t(.+)$/);
            if (m && m[1] === '3') theirsPaths.add(m[2]);
          }
          const kept = files.filter(f => theirsPaths.has(f));
          const absent = files.filter(f => !theirsPaths.has(f));
          if (kept.length > 0) {
            await execPromise(
              `git checkout --theirs -- ${kept.map(f => JSON.stringify(f)).join(' ')}`,
              { cwd: worktreePath }
            ).catch(() => {});
          }
          // No replayed version of this path: "theirs" there means the commit
          // DELETED the file, so drop it rather than leaving conflict markers.
          for (const file of absent) {
            await execPromise(`git rm -f -- ${JSON.stringify(file)}`, { cwd: worktreePath }).catch(() =>
              execPromise(`git update-index --force-remove -- ${JSON.stringify(file)}`, { cwd: worktreePath }).catch(() => {})
            );
          }
          log('WARN', `[since-review] replay ${String(sha).slice(0, 8)} conflicted in ${files.length} file(s), took the replayed version for ${kept.length} and dropped ${absent.length}: ${files.join(', ')}`);
        }
        for (const f of files) conflictedPaths.add(f);
        await execPromise(`git add -A`, { cwd: worktreePath }).catch(() => {});
      }
    }

    // Net diff of the worktree (review base + PR commits) vs the review base.
    let netDiff = await execPromise(`git diff ${baseSha}`, { cwd: worktreePath, timeout: 60000 }).catch(() => '');

    // REBUILD CONFLICTED FILES FROM THE AUTHOR'S RESIDUE.
    // A file taken via --theirs above is the author's whole-tree version, so
    // its diff against the review base also contains every master change the
    // branch absorbed through its merges. GitHub shows that too, but absorbed
    // master content must never appear as PR work. Replace each conflicted
    // file's diff with the residue — what the branch changed relative to
    // master — which drops the absorbed content and keeps the author's edits.
    //
    // The comparison point is the PR head's merge-base with master, i.e. the
    // last master state the branch actually absorbed. Verified on real cases:
    //   #7692 thread.tpl        -> author's 15/39 (GitHub 15/40), file kept
    //   #7359 deploy_branch.cgi -> author's 65/1  (GitHub 684/55, which was
    //                              637 lines of master's autoAssignOnDeploy/
    //                              setDeployStatus leaking in as PR work)
    if (conflictedPaths.size > 0) {
      const prHead = await execPromise(`git -C ${JSON.stringify(repoPath)} rev-parse ${JSON.stringify(headSha)}`, { cwd: worktreePath }).catch(() => '');
      const masterBase = prHead
        ? await execPromise(`git merge-base ${prHead} master`, { cwd: worktreePath }).catch(() => '')
        : '';
      if (masterBase) {
        // Fetch each conflicted file's residue, then rebuild via the pure
        // helper (unit-tested in rebuild-net-diff.js / unit.test.js): every
        // non-conflicted file keeps the replayed text verbatim, conflicted
        // files are replaced by their residue with the trailing newline
        // preserved — a trimmed residue otherwise glues the next file's
        // `diff --git` header onto its last line and diff2html renders both
        // files as one section (#6460).
        const residues = {};
        for (const file of conflictedPaths) {
          residues[file] = await execPromise(
            `git diff ${masterBase} ${prHead} -- ${JSON.stringify(file)}`,
            { cwd: worktreePath, timeout: 60000 }
          ).catch(() => '');
        }
        const { diff, replacedFiles, leftOutFiles } = rebuildNetDiff(netDiff, conflictedPaths, residues);
        for (const file of replacedFiles) {
          // Context expansion must diff this file over the SAME range the
          // display used (master merge-base -> PR head), not baseSha ->
          // sinceReviewRef, or expanding a line would re-reveal every
          // absorbed master change this residue just removed.
          residueRanges[file] = { base: masterBase, head: prHead };
        }
        for (const file of leftOutFiles) {
          log('INFO', `[since-review] ${file} conflicted but the author's residue vs master is empty — absorbed master content only, left out`);
        }
        netDiff = diff;
      } else {
        log('WARN', '[since-review] could not resolve the PR head merge-base with master; keeping the replayed (--theirs) diff for conflicted files');
      }
    }

    // Persist the rebased state as a commit so it survives worktree removal
    // and can be referenced later (context expansion). Write it to the ref
    // from the main repo so the object is shared.
    await execPromise(`git add -A`, { cwd: worktreePath }).catch(() => {});
    await execPromise(
      `git -c user.name="PR Reviewer" -c user.email="pr-reviewer@local" commit -m "tmp since-review rebase"`,
      { cwd: worktreePath }
    ).catch(() => '');
    // Ask git for the new HEAD instead of parsing its commit banner. The
    // banner prints an ABBREVIATED sha ([detached HEAD 40bdc8822b8]), so the
    // old \w{40} regex never matched, sinceReviewRef was always null, and
    // context expansion silently fell back to `base..head` — every master
    // merge the branch had absorbed (PR #7377 showed master's domain/import/
    // statistics changes when expanding a line).
    const revHead = await execPromise('git rev-parse HEAD', { cwd: worktreePath }).catch(() => '');
    const commitSha = String(revHead || '').trim() || null;
    if (commitSha) {
      await execPromise(`git update-ref ${sinceReviewRef} ${commitSha}`, { cwd: repoPath }).catch((e) => log('WARN', '[generateDiff] failed to write since-review ref:', e.message));
    }

    return { diff: netDiff, sinceReviewRef: commitSha ? sinceReviewRef : null, residueRanges };
  } catch (err) {
    log('ERROR', '[generateDiff] since-review net diff failed:', err.message);
    return { diff: '', sinceReviewRef: null };
  } finally {
    if (created) {
      try { await execPromise(`git worktree remove --force ${wtQ}`, { cwd: repoPath, timeout: 30000 }); }
      catch (e) { log('WARN', '[generateDiff] Failed to remove temp worktree:', e.message); }
    }
    try { fs.rmSync(worktreePath, { recursive: true, force: true }); } catch {}
  }
}

// Extract the unique file paths changed by a unified diff (diffOut). Used to
// derive the changed-files sidebar list from the SAME since-review net diff
// that is displayed, so the list never includes master changes the PR branch
// absorbed via merges (git log base..head would).
// Handles: a/ b/ prefixes, quoted paths (rename lines), and /dev/null.
function changedFilesFromDiff(diffText) {
  const files = [];
  const seen = new Set();
  const lines = String(diffText || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      // diff --git a/path b/path  (paths may be quoted)
      const m = line.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?\s*$/);
      const raw = m && m[2] ? m[2] : line.slice('diff --git '.length);
      const path = raw.replace(/^"|"$/g, '').replace(/\\([ "\\])/g, '$1');
      if (path && path !== '/dev/null' && !seen.has(path)) {
        seen.add(path);
        files.push(path);
      }
    }
  }
  return files;
}

// Split a unified diff into one chunk per file, each carrying its path.
// Used to rebuild the net diff per file: conflicted files are replaced by the
// author's residue while every other file keeps the replayed diff verbatim.
// (moved to rebuild-net-diff.js — kept out of main.js so it stays unit-testable)

// Changed files for a PR, computed WITHOUT the unbounded `git log base..head`
// --name-only walk. On the app's shallow clone (depth-1 master), an old review
// base sits BELOW the shallow boundary, so that walk lists the PR branch's
// ENTIRE ancestry (hundreds of commits / thousands of files, e.g. PR #7605
// produced 10.9MB of output — "stdout maxBuffer length exceeded"). Instead we
// take the PR's own commit list from the GitHub API and run per-commit
// `git diff-tree --name-only`, which is bounded by the PR's commit count and
// never touches the ancestry.
async function getChangedFilesViaCommits(owner, repo, prNumber, repoPath) {
  const commits = await execPromise(
    `gh api --paginate "repos/${owner}/${repo}/pulls/${prNumber}/commits?per_page=100"`,
    { timeout: 60000 }
  );
  const allCommits = JSON.parse(commits || '[]');
  const changed = new Set();
  await mapLimit(allCommits, 4, async (c) => {
    if (!c || !c.sha) return;
    try {
      const out = await execPromise(
        `git diff-tree --no-commit-id --name-only -r ${c.sha}`,
        { cwd: repoPath }
      );
      out.split('\n').filter(Boolean).forEach(f => changed.add(f));
    } catch {}
  });
  return { commits: allCommits, files: [...changed] };
}

// Distinct HUMAN authors of a PR's commits. The PR's `author` field can be a
// bot ("app/wt-builderbot" — the deployment bot opens PRs), which hides the
// real contributors. GitHub does not expose "contributors" on the PR object,
// so we derive them from the commits API (paginated, deduped, bots filtered).
// Returns { authors, commits }:
//   authors — logins (or names when login is absent, e.g. commits authored by
//             an email-only identity like "Irfan Ahmad")
//   commits — [{sha, key, subject, parents}] for every commit walked, so the
//             caller can tell real contributors from users who only merged
//             master in, without a second API round-trip.
async function fetchPrCommitAuthors(owner, repo, prNumber) {
  let authors = new Map(); // key -> {login, name}
  const commits = [];
  let page = 1;
  while (true) {
    const stdout = await execPromise(
      `gh api "repos/${owner}/${repo}/pulls/${prNumber}/commits?per_page=100&page=${page}" --jq '[.[] | {sha: (.sha // ""), login: (.author.login // ""), name: (.commit.author.name // ""), subject: ((.commit.message // "") | split("\\n")[0]), parents: [.parents[]?.sha]}]'`,
      { timeout: 30000 }
    );
    let batch = [];
    try { batch = JSON.parse(stdout || '[]'); } catch { break; }
    for (const c of batch) {
      if (!c || (!c.login && !c.name)) continue;
      const key = c.login || c.name;
      if (!authors.has(key)) authors.set(key, { login: c.login || '', name: c.name || '' });
      commits.push({ sha: c.sha || '', key, subject: c.subject || '', parents: c.parents || [] });
    }
    if (batch.length < 100) break;
    page++;
  }
  const isBot = (a) => /\[bot\]/.test(a.login || a.name) || (a.login || '').startsWith('app/') || (a.name || '').startsWith('bot');
  const humans = [...authors.values()].filter(a => !isBot(a));
  // Prefer login; fall back to name when login is empty (email-only identity)
  return { authors: humans.map(a => a.login || a.name), commits };
}

// Did this commit add anything of its own, or did it only drag master onto the
// branch? A merge commit (2+ parents) carries other people's work, and a
// single-parent "Merge ... master ..." commit is master's changeset replayed
// as if the PR author had written it (the PR #7377 case).
function isMergeOnlyCommit(commit) {
  if (!commit) return false;
  if (Array.isArray(commit.parents) && commit.parents.length >= 2) return true;
  return isMasterImportCommit({ commit: { message: commit.subject || '' } });
}

// Split PR contributors into people who actually committed something and
// people whose every commit on the PR was a master merge.
// Returns { kept, dropped } — both are author keys (login or name).
function dropMergeOnlyAuthors(authors, commits) {
  const list = Array.isArray(authors) ? authors : [];
  const all = Array.isArray(commits) ? commits : [];
  if (list.length === 0) return { kept: [], dropped: [] };
  // No commit metadata (API hiccup) — never hide everyone on a guess.
  if (all.length === 0) return { kept: list, dropped: [] };
  const contributed = new Set();
  for (const c of all) {
    if (c && c.key && !isMergeOnlyCommit(c)) contributed.add(c.key);
  }
  const kept = [];
  const dropped = [];
  for (const a of list) (contributed.has(a) ? kept : dropped).push(a);
  // Nobody survived: the metadata was incomplete rather than everyone being a
  // merger, so show the full list instead of an empty line.
  if (kept.length === 0) return { kept: list, dropped: [] };
  return { kept, dropped };
}

// Stage 2 check, run detached from the fast metadata response: confirm against
// the local clone that each remaining contributor's commits actually changed
// files (an empty commit contributes nothing). Commits that are not in the
// local clone yet count as contributing, so a slow fetch can never hide a real
// author. Returns the refined author list.
async function refinePrAuthors(repoPath, authors, commits) {
  const list = Array.isArray(authors) ? authors : [];
  const all = Array.isArray(commits) ? commits : [];
  if (list.length === 0) return list;
  const { kept } = dropMergeOnlyAuthors(list, all);
  const real = all.filter(c => c && !isMergeOnlyCommit(c) && /^[0-9a-f]{7,40}$/.test(c.sha || ''));
  if (!repoPath || real.length === 0) return kept;
  const withChanges = new Set();
  await mapLimit(real, 4, async (c) => {
    try {
      const out = await execPromise(
        `git diff-tree --no-commit-id --name-only -r ${c.sha}`,
        { cwd: repoPath, timeout: 15000 }
      );
      if (out.trim()) withChanges.add(c.key);
    } catch {
      // Commit not fetched locally yet — keep the author rather than hide them.
      withChanges.add(c.key);
    }
  });
  const refined = list.filter(a => withChanges.has(a));
  return refined.length > 0 ? refined : kept;
}

// Kick off stage 2 without blocking the caller: the full contributor list has
// already gone to the renderer, so the header can paint while these per-commit
// checks run. The reduced list is pushed back over the same channel.
function schedulePrAuthorsRefinement(sender, prNumber, repoKey, fullAuthors, authorInfo) {
  const commits = (authorInfo && authorInfo.commits) || [];
  if (!sender || typeof sender.send !== 'function') return;
  if (!Array.isArray(fullAuthors) || fullAuthors.length === 0) return;
  if (commits.length === 0) return;
  const repoPath = getLocalRepoPath(repoKey);
  setImmediate(() => {
    refinePrAuthors(repoPath, fullAuthors, commits)
      .then((refined) => {
        if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return;
        if (!Array.isArray(refined) || refined.length === fullAuthors.length) return;
        sender.send('pr-authors-refined', { prNumber, authors: refined });
        log('INFO', `[pr-authors] PR #${prNumber} contributors refined: ${fullAuthors.join(', ')} -> ${refined.join(', ') || '(none)'}`);
      })
      .catch((err) => log('WARN', `[pr-authors] Contributor refinement failed for PR #${prNumber}: ${err.message}`));
  });
}

// Generate diff for a PR — supports full diff or since-last-review
async function generateDiff(prNumber, repoKey) {
  const safePr = safePrNumber(prNumber);
  if (!safePr) throw new Error(`Invalid PR number: ${prNumber}`);
  prNumber = safePr;
  const repoPath = getLocalRepoPath(repoKey);
  let owner, repo;
  if (repoKey && repoKey.includes('/')) {
    [owner, repo] = repoKey.split('/');
  } else {
    owner = appConfig.repoOwner || 'webtoolbox';
    repo = appConfig.repoName || 'Website-Toolbox';
  }
  const diffMode = (appConfig.diff || {}).mode || 'since-review';

  // Run the independent API calls in parallel:
  //  - gh pr view   (HEAD SHA + PR metadata)
  //  - gh pr diff   (full unified diff — used for reverted-file filtering + fallback)
  //  - resolveBaseSha (review lookup → base SHA)
  //  - PR commit authors (distinct humans) — shown when the PR author is a
  //    bot (e.g. "app/wt-builderbot") so reviewers see who actually worked on it.
  // baseRefOid/state/reviewDecision/updatedAt ride along so every cached
  // result carries the PR facts a later freshness check compares against
  // (see prEntryStaleReason). One gh call, four extra fields.
  const prViewPromise = execPromise(
    `gh pr view ${prNumber} --repo ${owner}/${repo} --json headRefOid,baseRefOid,baseRefName,state,reviewDecision,updatedAt,title,author,assignees,body --jq '{headRefOid: .headRefOid, baseRefOid: .baseRefOid, baseRefName: (.baseRefName // ""), state: .state, reviewDecision: (.reviewDecision // ""), updatedAt: .updatedAt, title: .title, author: (.author.login // ""), assignees: [.assignees[].login], body: (.body // "")}'`
  );
  const prDiffPromise = execPromise(
    `gh pr diff ${prNumber} --repo ${owner}/${repo}`,
    { timeout: 60000 }
  ).catch((err) => {
    // gh pr diff uses the GitHub API which caps unified diffs at 20000 lines
    // (HTTP 406 "diff too large"). That's a fallback source only — the primary
    // diff comes from git locally, so log and continue rather than fail the PR.
    log('ERROR', `[generateDiff] gh pr diff failed (may be too large), will use git diff: ${err.message}`);
    return '';
  });
  const basePromise = resolveBaseSha(owner, repo, prNumber, diffMode);
  const commitAuthorsPromise = fetchPrCommitAuthors(owner, repo, prNumber).catch((err) => {
    log('WARN', `[generateDiff] Failed to fetch PR commit authors: ${err.message}`);
    return { authors: [], commits: [] };
  });

  const results = await Promise.all([prViewPromise, prDiffPromise, basePromise, commitAuthorsPromise]);
  const prJson = results[0];
  let diffOut = results[1];
  const baseResult = results[2];
  const authorInfo = results[3] || {};
  let prOtherAuthors = authorInfo.authors || [];
  // Drop users who only merged master in before this list is cached, so the
  // fast metadata path can serve the reduced list straight away. Pure CPU on
  // metadata we already hold — no extra API or git round-trips here.
  if ((authorInfo.commits || []).length > 0) {
    prOtherAuthors = dropMergeOnlyAuthors(prOtherAuthors, authorInfo.commits).kept;
  }
  // Set when a since-review net diff is produced; lets per-file operations
  // (context expansion) diff against the same rebased base as the display.
  let sinceReviewRef = null;
  // Per-file ranges for conflicted files shown as residue-vs-master, so that
  // per-file operations (context expansion) diff over the same range as the
  // display rather than re-revealing absorbed master content.
  let residueRanges = {};

  const prData = JSON.parse(prJson || '{}');
  prData.otherAuthors = prOtherAuthors;
  const headSha = prData.headRefOid;

  if (!headSha) {
    throw new Error('Could not get PR HEAD SHA');
  }

  let baseSha = baseResult.baseSha;
  const reviewInfo = baseResult.reviewInfo;
  // True when the PR head IS the commit your last review was on: the
  // since-review range is empty because nobody has pushed since. Arrow-navigation
  // back to an already-reviewed PR always lands here, so it falls back to the
  // full PR diff (base re-resolved to the PR's base branch) instead of failing.
  let sinceReviewEmpty = false;

  log('INFO', '[generateDiff] baseSha:', baseSha ? baseSha.substring(0,7) : 'null', 'headSha:', headSha ? headSha.substring(0,7) : 'null', 'reviewInfo:', reviewInfo ? JSON.stringify(reviewInfo) : 'null', 'diffMode:', diffMode);

  if (baseSha === headSha) {
    if (reviewInfo) {
      const apiBase = (await execPromise(
        `gh api repos/${owner}/${repo}/pulls/${prNumber} --jq '.base.sha'`,
        { timeout: 20000 }
      )).trim();
      if (!apiBase) throw new Error('No new commits since last review');
      log('INFO', `[generateDiff] No commits since the review of ${reviewInfo.date} — falling back to the full PR diff`);
      baseSha = apiBase;
      sinceReviewEmpty = true;
    } else {
      throw new Error('No new commits since last review');
    }
  }

  // Fetching is a WRITE: `git fetch origin pull/N/head:pr-N` creates a local
  // branch. Only the app's own clone may be written to, so a foreign checkout
  // (i.e. the reviewer's) is left untouched and the PR opens from the gh pr diff
  // instead of hard-failing.
  const canFetchInRepo = ownsRepoPath(repoPath);
  if (!canFetchInRepo) refuseForeignWrite(repoPath, 'fetching PR refs');

  // Fetch the PR branch and master in parallel (both independent network calls).
  // On a shallow clone, fetching the PR branch brings in both headSha and baseSha.
  // master is fetched fresh EVERY load (depth-1) so diffs are computed against
  // current upstream master — a stale local master (app left open for days) made
  // base..head look empty because the base commit had already been absorbed.
  log('INFO', `[generateDiff] Fetching PR ${prNumber} branch + master from origin`);
  // The PR head fetch gets a generous timeout: a cold PR head on this clone
  // can need a ~300MB pack (PR 7535 took 2m41s), which blew the old 60s cap
  // and surfaced as "Cannot fetch head commit". master is fetched WITHOUT
  // --depth=1: each depth-1 fetch re-shallowed the clone, which is exactly
  // what made every cold PR head fetch re-download hundreds of MB.
  const skippedFetch = Promise.resolve('skipped: not the app\'s own clone');
  const [prFetch, masterFetch] = await Promise.allSettled(canFetchInRepo ? [
    execPromise(`git fetch origin pull/${prNumber}/head:pr-${prNumber}`, { cwd: repoPath, timeout: 300000 }),
    execPromise('git fetch origin master:refs/remotes/origin/master --force', { cwd: repoPath, timeout: 120000 })
  ] : [skippedFetch, skippedFetch]);
  if (prFetch.status === 'fulfilled') log('INFO', '[generateDiff] Fetched PR branch successfully');
  else log('ERROR', '[generateDiff] PR branch fetch failed:', prFetch.reason && prFetch.reason.message);
  if (masterFetch.status === 'rejected') log('ERROR', '[generateDiff] master fetch failed:', masterFetch.reason && masterFetch.reason.message);

  // Check if SHAs are now available; if not, try individual fetch as last resort
  async function shaExists(sha) {
    try { await execPromise(`git cat-file -e ${sha}`, { cwd: repoPath }); return true; } catch { return false; }
  }

  // False when the local clone cannot supply the PR's commits even after
  // fetching — the gh pr diff (fetched in parallel above) is then used as the
  // diff source so the PR still opens instead of hard-failing.
  let localGitReady = true;

  if (!(await shaExists(headSha))) {
    log('INFO', `[generateDiff] Head SHA ${headSha.substring(0,7)} still not available after PR fetch — retrying once`);
    try {
      if (!canFetchInRepo) throw new Error('skipped: not the app\'s own clone');
      await execPromise(`git fetch origin pull/${prNumber}/head:pr-${prNumber}`, { cwd: repoPath, timeout: 300000 });
    } catch (retryErr) {
      log('ERROR', '[generateDiff] PR branch fetch retry failed:', retryErr.message);
    }
    if (!(await shaExists(headSha))) {
      if (diffOut && diffOut.trim()) {
        log('WARN', `[generateDiff] Head commit ${headSha.substring(0,7)} unavailable locally — falling back to the gh pr diff`);
        localGitReady = false;
      } else {
        throw new Error(`Cannot fetch head commit ${headSha.substring(0,7)}`);
      }
    }
  }
  if (localGitReady && !(await shaExists(baseSha))) {
    log('INFO', `[generateDiff] Base SHA ${baseSha.substring(0,7)} not in local repo, fetching individually`);
    try {
      if (!canFetchInRepo) throw new Error('not the app\'s own clone');
      await execPromise(`git fetch origin ${baseSha}`, { cwd: repoPath, timeout: 300000 });
    } catch (fetchErr) {
      if (!canFetchInRepo) {
        log('WARN', `[generateDiff] Base commit ${baseSha.substring(0,7)} not fetched: ${repoPath} is not the app's own clone`);
      } else {
        throw new Error(`Cannot reach base commit ${baseSha.substring(0,7)}: ${fetchErr.message}`);
      }
    }
  }

  // Get files changed by non-merge commits since the review. Prefer the
  // bounded commit-based walk (gh api commits + per-commit git diff-tree): the
  // `git log base..head --name-only` walk overflows on the app's shallow clone
  // when the review base sits below the shallow boundary (PR #7605 produced
  // 10.9MB of output → "stdout maxBuffer length exceeded"). git log is kept
  // only as a capped fallback for when the API call fails (e.g. rate limit).
  let files = '';
  let allCommits = [];
  try {
    const viaCommits = await getChangedFilesViaCommits(owner, repo, prNumber, repoPath);
    allCommits = viaCommits.commits || [];
    if (viaCommits.files.length > 0) files = viaCommits.files.join('\n');
  } catch (err) {
    log('WARN', '[generateDiff] commit-based changed-files lookup failed, falling back to git log:', err.message);
  }

  // Get all changed files (no extension filter — user controls visibility via sidebar filter)
  let changedFiles = files
    .split('\n')
    .map(f => f.trim())
    .filter(f => f)
    .filter((f, i, arr) => arr.indexOf(f) === i); // unique

  if (changedFiles.length === 0) {
    // Fallback: git log --name-only with a hard output cap. The cap bounds the
    // shallow-clone ancestry blowup above; if even that exceeds it, fall back
    // to deriving the file list from the gh pr diff already fetched.
    try {
      files = await execPromise(
        `git log pr-${prNumber} --no-merges --diff-filter=ACMRT --name-only --pretty=format:"" ${baseSha}..${headSha}`,
        { cwd: repoPath, maxBuffer: 8 * 1024 * 1024 }
      );
    } catch {
      try {
        files = await execPromise(
          `git log --no-merges --diff-filter=ACMRT --name-only --pretty=format:"" ${baseSha}..${headSha}`,
          { cwd: repoPath, maxBuffer: 8 * 1024 * 1024 }
        );
      } catch { files = ''; }
    }
    changedFiles = files
      .split('\n')
      .map(f => f.trim())
      .filter(f => f)
      .filter((f, i, arr) => arr.indexOf(f) === i); // unique
  }

  if (changedFiles.length === 0 && diffOut) {
    // Last resort: derive from the gh pr diff (already fetched in parallel).
    changedFiles = changedFilesFromDiff(diffOut);
    log('INFO', `[generateDiff] Derived changed files from gh pr diff: ${changedFiles.length} file(s)`);
  }

  if (changedFiles.length === 0) {
    // 'No files changed' + empty diff shares the same stale-master root cause
    // as the empty-diff path. Instead of hard-throwing here, the final empty
    // diffOut check (below) will force a fresh master fetch and retry the
    // local diff. If we throw now, the retry never runs. So only throw when
    // there is genuinely nothing to show AND no diff to fall back on.
    if (!diffOut || !diffOut.trim()) {
      // Defer to the empty-diff retry below by skipping this hard failure.
      // (The retry block will re-fetch master and try again.)
      log('WARN', '[generateDiff] No changed files found — deferring to empty-diff retry');
    } else {
      throw new Error('No files changed since last review');
    }
  }

  // If reviewing since last review, build the net diff from ONLY the PR's own
  // commits after the review (see computeSinceReviewNetDiff). This matches
  // GitHub's "changes since your review" — placeholder states cancel out while
  // master's merged-in changes are excluded. Skipped when the review commit
  // IS the head (no new commits): the full PR diff is being shown instead.
  if (localGitReady && reviewInfo && baseSha && headSha && !sinceReviewEmpty) {
    try {
      // Get files changed by PR commits after the review (non-merge commits only).
      // allCommits was already fetched by getChangedFilesViaCommits (with
      // --paginate so we get ALL commits, not just the first 100 — for long PRs
      // the newest commits after the review would otherwise be missed, making
      // afterReview empty and falling back to the full PR diff, e.g. PR #6460
      // showed 141 files instead of the 1 since-review file).
      const reviewDate = reviewInfo.date;
      // parents.length < 2 drops real merge commits; isMasterImportCommit also
      // drops single-parent "Merge ... master ..." commits, which would
      // otherwise replay master's changes as PR work (PR #7377).
      const afterReview = allCommits.filter(c =>
        c.commit.committer.date > reviewDate &&
        c.parents && c.parents.length < 2 &&
        !isMasterImportCommit(c));

      if (afterReview.length > 0 && afterReview.length < allCommits.length) {
        const changedSinceReview = new Set();
        // Fetch changed files per commit in parallel (bounded concurrency)
        const fileLists = await mapLimit(afterReview, 4, async (c) => {
          try {
            return await execPromise(
              `git diff-tree --no-commit-id --name-only -r ${c.sha}`,
              { cwd: repoPath }
            );
          } catch { return ''; }
        });
        for (const files of fileLists) {
          files.split('\n').filter(Boolean).forEach(f => changedSinceReview.add(f));
        }

        if (changedSinceReview.size > 0) {
          // Build the net diff of ONLY the PR's own commits since the review,
          // applied on top of the review base. This is what GitHub shows as
          // "changes since your review". A plain `git diff base..head` is wrong
          // here: the PR branch merges master repeatedly, so base..head sweeps
          // in every master merge the branch absorbed (e.g. PR 6845 had 3,328
          // merge commits inflating a 25-file diff to 5.5MB). Replaying just the
          // after-review commits onto the review base cancels intermediate
          // placeholder states (added in one commit, removed in the next) while
          // excluding master's merged-in changes.
          const afterReviewShas = afterReview.map(c => c.sha).filter(Boolean);
          const netResult = await computeSinceReviewNetDiff(repoPath, baseSha, afterReviewShas, headSha);
          const netDiff = netResult.diff;
          if (netResult.residueRanges) residueRanges = netResult.residueRanges;
          if (netDiff && netDiff.trim()) {
            diffOut = netDiff;
            sinceReviewRef = netResult.sinceReviewRef;
            // The net diff is the single source of truth for what the PR author
            // changed since the review. Derive changedFiles from THAT diff, not
            // from git log base..head — the latter sweeps in master changes the
            // branch absorbed via merges (e.g. PR #6692 lists ~2,500 files from
            // a 9-month-old merge-heavy branch). Using the same rebased diff
            // keeps the file list consistent with what's displayed.
            const netFileList = changedFilesFromDiff(netDiff);
            if (netFileList.length > 0) {
              changedFiles.length = 0;
              changedFiles.push(...netFileList);
            }
            log('INFO', `[generateDiff] Using since-review net diff (replayed ${afterReviewShas.length} PR commits) for ${changedFiles.length} file(s)`);
          }
        }
      }
    } catch (filterErr) {
      log('ERROR', '[generateDiff] Failed to filter since-review files:', filterErr.message);
      // Fall back to gh pr diff
    }
  }

  if (localGitReady && (!diffOut || !diffOut.trim())) {
    // Empty diff. Root cause seen in the wild: the local `master` ref can be
    // days old (the app was left open; PRs kept loading against a stale
    // master). A since-review diff computed against an ancient base then looks
    // empty because the review base commit was already absorbed into master.
    // Cmd+R "fixed" it only because a fresh PR load happened to refetch
    // master. Fix here: force a fresh `git fetch` of master + the PR branch,
    // then retry the local diff once before giving up.
    log('WARN', '[generateDiff] Diff empty — forcing a fresh fetch of master + PR branch and retrying once');
    await Promise.allSettled([
      execPromise(`git fetch origin pull/${prNumber}/head:pr-${prNumber} --force`, { cwd: repoPath, timeout: 300000 }),
      execPromise('git fetch origin master:refs/remotes/origin/master --force', { cwd: repoPath, timeout: 120000 })
    ]);
    for (const sha of [headSha, baseSha]) {
      if (!(await shaExists(sha))) {
        try { await execPromise(`git fetch origin ${sha}`, { cwd: repoPath, timeout: 300000 }); }
        catch { /* best-effort */ }
      }
    }
    try {
      diffOut = await execPromise(
        `git diff ${baseSha}...${headSha} --no-color`,
        { cwd: repoPath, maxBuffer: 20 * 1024 * 1024 }
      ).catch(() => execPromise(
        `git diff ${baseSha}..${headSha} --no-color`,
        { cwd: repoPath, maxBuffer: 20 * 1024 * 1024 }
      ));
      // Re-derive the changed-file list from the retried diff so the sidebar
      // matches what's displayed.
      if (diffOut && diffOut.trim()) {
        const fromRetry = changedFilesFromDiff(diffOut);
        if (fromRetry.length > 0) {
          changedFiles.length = 0;
          changedFiles.push(...fromRetry);
        }
      }
    } catch (retryErr) {
      log('ERROR', '[generateDiff] Retry diff failed:', retryErr.message);
    }
    if (!diffOut || !diffOut.trim()) {
      throw new Error('Diff is empty — no changes detected between base and head commits');
    }
  }

  // Last line of defence: the local-git retry block above is skipped when the
  // clone could not supply the PR's commits (gh pr diff fallback path), so an
  // empty diff must still fail loudly rather than write an empty file.
  if (!diffOut || !diffOut.trim()) {
    throw new Error('Diff is empty — no changes detected between base and head commits');
  }

  const tmpPath = path.join(getGeneratedDir(), `pr-${prNumber}-clean.diff`);
  fs.writeFileSync(tmpPath, diffOut);

  return { diffPath: tmpPath, baseSha, headSha, reviewInfo, filesChanged: changedFiles.length, prData, sinceReviewRef, sinceReviewEmpty, residueRanges };
}

// Clean up stale since-review temp refs (refs/tmp/pr-reviewer-since-review/*).
// These are written per review-base to keep context expansion consistent with
// the displayed diff. They're only needed while a PR is open for expansion, so
// pruning refs older than a retention window bounds growth regardless of how
// long the app stays running. Runs at startup (retentionMs = Infinity => all)
// and on a periodic interval (retentionMs = 24h).
function cleanupSinceReviewRefs(retentionMs = Infinity) {
  const repoPath = getLocalRepoPath(`${appConfig.repoOwner}/${appConfig.repoName}`);
  try {
    const refs = execSync(
      `git for-each-ref --format='%(refname) %(creatordate:unix)' 'refs/tmp/pr-reviewer-since-review/*'`,
      { cwd: repoPath, encoding: 'utf8', timeout: 5000 }
    ).trim();
    if (!refs) return;
    // retentionMs === Infinity means "prune everything" (startup); otherwise
    // prune refs older than the window.
    const pruneAll = !isFinite(retentionMs);
    const cutoffMs = Date.now() - retentionMs;
    let pruned = 0;
    for (const line of refs.split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2 || !parts[0]) continue;
      const ref = parts[0];
      const createdMs = parseInt(parts[1], 10) * 1000;
      // A ref we can't date (parse failed) is kept for the next round unless
      // we're pruning everything.
      if (pruneAll || isNaN(createdMs) || createdMs < cutoffMs) {
        try { execSync(`git update-ref -d ${ref}`, { cwd: repoPath, timeout: 5000 }); pruned++; }
        catch {}
      }
    }
    if (pruned > 0) log('INFO', `[cleanup] Pruned ${pruned} stale since-review ref(s)`);
  } catch {}
}

// Create application menu with "New Window" option
function createMenu() {
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: 'Preferences...',
          accelerator: 'CmdOrCtrl+,',
          click: () => {
            const focused = BrowserWindow.getFocusedWindow();
            if (focused) focused.webContents.send('open-preferences');
          }
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' }
      ]
    },
    {
      label: 'File',
      submenu: [
        {
          label: 'New Window',
          accelerator: 'CmdOrCtrl+N',
          click: () => createWindow()
        },
        {
          label: 'Open Diff...',
          accelerator: 'CmdOrCtrl+O',
          click: () => {
            const focused = BrowserWindow.getFocusedWindow();
            if (focused) focused.webContents.send('trigger-open-file');
          }
        },
        { type: 'separator' },
        {
          label: 'Export Review',
          submenu: [
            {
              label: 'As Markdown',
              accelerator: 'CmdOrCtrl+Shift+E',
              click: () => {
                const focused = BrowserWindow.getFocusedWindow();
                if (focused) focused.webContents.send('export-markdown');
              }
            },
            {
              label: 'As JSON',
              accelerator: 'CmdOrCtrl+Shift+J',
              click: () => {
                const focused = BrowserWindow.getFocusedWindow();
                if (focused) focused.webContents.send('export-json');
              }
            }
          ]
        },
        { type: 'separator' },
        {
          label: 'Check for Updates...',
          click: async () => {
            const focused = BrowserWindow.getFocusedWindow();
            if (!focused) return;
            focused.webContents.send('check-update-menu');
          }
        },
        { type: 'separator' },
        { role: 'close' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        {
          label: 'Find in Diff…',
          accelerator: 'CmdOrCtrl+F',
          click: () => {
            const focused = BrowserWindow.getFocusedWindow();
            if (focused) focused.webContents.send('open-find');
          }
        },
        { type: 'separator' },
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        {
          label: 'Review History',
          accelerator: 'CmdOrCtrl+Shift+H',
          click: () => {
            const focused = BrowserWindow.getFocusedWindow();
            if (focused) focused.webContents.send('open-review-history');
          }
        },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'front' },
        { type: 'separator' },
        { role: 'window' }
      ]
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Keyboard Shortcuts',
          accelerator: 'CmdOrCtrl+Shift+/',
          click: () => {
            const focused = BrowserWindow.getFocusedWindow();
            if (focused) focused.webContents.send('open-shortcuts');
          }
        }
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

// Create a new window
function createWindow(options = {}) {
  const windowId = ++windowCounter;

  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'PR Reviewer',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false  // Required for loading local diff files and temp images via file:// protocol
    }
  });

  windows.set(windowId, win);

  // Allow microphone (and camera) access so voice mode's getUserMedia works.
  // Without this, Electron denies media permission requests by default and
  // getUserMedia fails (e.g. "No microphone found").
  win.webContents.session.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(permission === 'media' || permission === 'mediaKeySystem');
  });
  win.webContents.session.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    return permission === 'media' || permission === 'mediaKeySystem';
  });

  // Set proper headers for GitHub image requests
  win.webContents.session.webRequest.onBeforeSendHeaders((details, callback) => {
    if (details.url.includes('github.com/user-attachments/') || details.url.includes('github.com/')) {
      details.requestHeaders['Referer'] = 'https://github.com/';
      details.requestHeaders['Accept'] = 'image/webp,image/apng,image/*,*/*;q=0.8';
    }
    callback({ requestHeaders: details.requestHeaders });
  });

  win.loadFile('index.html');

  win.webContents.on('did-finish-load', () => {
    // Load file from options, CLI args, or pending open-file (macOS double-click before ready)
    const filePath = options.filePath || pendingOpenFile;
    if (filePath && fs.existsSync(filePath)) {
      const diffContent = fs.readFileSync(filePath, 'utf8');
      const fileName = path.basename(filePath);
      win.webContents.send('load-diff', { content: diffContent, fileName, filePath: path.resolve(filePath) });
      if (pendingOpenFile === filePath) pendingOpenFile = null; // Clear consumed pending file
    } else if (options.diffContent) {
      win.webContents.send('load-diff', { content: options.diffContent, fileName: options.fileName || '', filePath: options.filePath || '' });
    }
  });

  win.on('closed', () => {
    windows.delete(windowId);
  });

  return win;
}

// App lifecycle
app.whenReady().then(() => {
  createMenu();

  // Run cleanup on startup if configured
  const cleanup = appConfig.cleanup || {};
  if (cleanup.runOnStartup !== false) {
    cleanupOldFiles();
    cleanupWorktrees();
    cleanupSinceReviewRefs();
  }

  // Create initial window with CLI args
  const firstWindowOptions = {};
  if (positionalArgs[0] && fs.existsSync(positionalArgs[0])) {
    firstWindowOptions.filePath = positionalArgs[0];
  }
  createWindow(firstWindowOptions);
});

// macOS: handle file open via double-click or drag onto app icon
let pendingOpenFile = null;

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (windows.size > 0) {
    const win = Array.from(windows.values())[0];
    const content = fs.readFileSync(filePath, 'utf8');
    const fileName = path.basename(filePath);
    win.webContents.send('load-diff', { content, fileName, filePath: path.resolve(filePath) });
  } else {
    pendingOpenFile = filePath;
  }
});

app.on('window-all-closed', () => {
  app.quit();
});

// IPC handlers

ipcMain.handle('renderer-log', (event, level, ...args) => {
  log(level, '[renderer]', ...args);
});

// Copy text to the system clipboard from the main process. Renderer
// navigator.clipboard fails in Electron without clipboard-write permission.
ipcMain.handle('copy-text', (event, text) => {
  try {
    clipboard.writeText(String(text == null ? '' : text));
    return true;
  } catch (err) {
    log('ERROR', '[copy-text] Failed to write clipboard:', err.message);
    return false;
  }
});

// ── Image context menu ────────────────────────────────────────────────────────
// Electron has no built-in context menu, so right-clicking an image in the PR
// description did nothing at all. These give the browser's standard image
// actions: copy the image, copy its address, save it to disk, open it outside
// the app.

async function readImageBytes(src) {
  if (typeof src !== 'string' || !src) throw new Error('No image source');
  if (src.startsWith('data:')) {
    const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(src);
    if (!match) throw new Error('Unsupported data URL');
    return match[2] ? Buffer.from(match[3], 'base64') : Buffer.from(decodeURIComponent(match[3]), 'binary');
  }
  if (src.startsWith('file://')) {
    return fs.promises.readFile(fileURLToPath(src));
  }
  if (/^https?:\/\//i.test(src)) {
    const response = await net.fetch(src);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }
  throw new Error('Unsupported image source');
}

function imageDefaultFileName(src) {
  let base = '';
  try {
    if (src.startsWith('file://')) base = path.basename(fileURLToPath(src));
    else if (/^https?:/i.test(src)) base = path.basename(new URL(src).pathname);
  } catch { base = ''; }
  try { base = decodeURIComponent(base); } catch { /* keep raw name */ }
  if (!base) base = 'image.png';
  if (!path.extname(base)) base += '.png';
  return base;
}

ipcMain.handle('show-image-context-menu', async (event, { src } = {}) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || !src) return false;

  const isDataUrl = src.startsWith('data:');
  const isRemote = /^https?:\/\//i.test(src);

  const copyImage = async () => {
    try {
      const bytes = await readImageBytes(src);
      const image = nativeImage.createFromBuffer(bytes);
      if (image.isEmpty()) throw new Error('Could not decode the image');
      clipboard.writeImage(image);
    } catch (err) {
      log('ERROR', '[image-menu] Copy image failed:', err.message);
      dialog.showErrorBox('Copy Image', `Could not copy the image: ${err.message}`);
    }
  };

  const saveImage = async () => {
    try {
      const bytes = await readImageBytes(src);
      const result = await dialog.showSaveDialog(win, {
        title: 'Save Image',
        defaultPath: path.join(app.getPath('downloads'), imageDefaultFileName(src))
      });
      if (result.canceled || !result.filePath) return;
      await fs.promises.writeFile(result.filePath, bytes);
    } catch (err) {
      log('ERROR', '[image-menu] Save image failed:', err.message);
      dialog.showErrorBox('Save Image', `Could not save the image: ${err.message}`);
    }
  };

  const openImage = () => {
    if (isRemote) shell.openExternal(src);
    else if (src.startsWith('file://')) shell.openPath(fileURLToPath(src));
  };

  const template = [
    { label: 'Copy Image', click: () => { copyImage(); } },
    isDataUrl ? null : { label: 'Copy Image Address', click: () => clipboard.writeText(src) },
    { type: 'separator' },
    { label: 'Save Image As…', click: () => { saveImage(); } },
    isDataUrl ? null : { label: isRemote ? 'Open Image in Browser' : 'Open Image', click: openImage }
  ].filter(Boolean);

  Menu.buildFromTemplate(template).popup({ window: win });
  return true;
});

ipcMain.handle('open-file', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: 'Diff Files', extensions: ['diff', 'patch'] }]
  });
  if (!result.canceled && result.filePaths[0]) {
    const content = fs.readFileSync(result.filePaths[0], 'utf8');
    const fileName = path.basename(result.filePaths[0]);
    const filePath = path.resolve(result.filePaths[0]);
    return { content, fileName, filePath };
  }
  return null;
});

ipcMain.handle('save-draft', async (event, data) => {
  if (!data || !data.draft) return null;
  return saveDraft(data.filePath, data.draft);
});
ipcMain.handle('load-draft', async (event, filePath) => {
  if (!filePath) return null;
  return loadDraft(filePath);
});
ipcMain.handle('delete-draft', async (event, filePath) => {
  if (!filePath) return false;
  deleteDraft(filePath);
  return true;
});

ipcMain.handle('save-pr-draft', async (event, data) => {
  if (!data || !data.prNumber) return null;
  return savePrDraft(data.prNumber, data);
});
ipcMain.handle('load-pr-draft', async (event, prNumber) => {
  if (!prNumber) return null;
  return loadPrDraft(prNumber);
});
ipcMain.handle('delete-pr-draft', async (event, prNumber) => {
  if (!prNumber) return false;
  deletePrDraft(prNumber);
  return true;
});

ipcMain.handle('save-image', async (event, { reviewDir, imageDataUrl, fileName }) => {
  try {
    const dir = reviewDir || getReviewDir();
    const imagesDir = path.join(dir, 'images');
    fs.mkdirSync(imagesDir, { recursive: true });
    const base64 = imageDataUrl.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(base64, 'base64');
    const filePath = path.join(imagesDir, fileName);
    fs.writeFileSync(filePath, buffer);
  } catch (err) {
    log('ERROR', '[image] local save failed:', err.message);
  }

  const upload = appConfig.imageUpload || {};
  if (upload.enabled && upload.s3Bucket) {
    try {
      const url = await uploadImageToS3(imageDataUrl, fileName);
      return { localPath: `images/${fileName}`, url };
    } catch (err) {
      log('ERROR', '[image] S3 upload failed:', err.message);
      return { localPath: `images/${fileName}`, url: null };
    }
  }

  return { localPath: `images/${fileName}`, url: null };
});

// Open PR in system browser
ipcMain.handle('open-pr-new-window', async (event, prNumber) => {
  prNumber = safePrNumber(prNumber);
  if (!prNumber) return { error: 'Invalid PR number' };
  try {
    const owner = appConfig.repoOwner || 'webtoolbox';
    const repo = appConfig.repoName || 'Website-Toolbox';
    const url = `https://github.com/${owner}/${repo}/pull/${prNumber}`;
    shell.openExternal(url);
    log('INFO', `[pr-open] Opened PR #${prNumber} in browser: ${url}`);
    return { success: true };
  } catch (err) {
    log('ERROR', '[pr-open] failed:', err.message);
    return { error: err.message };
  }
});

ipcMain.handle('load-pr', async (event, { prNumber, repo, force } = {}) => {
  try {
    const safePr = safePrNumber(prNumber);
    const cacheKey = `${safePr}:${repo || 'default'}`;

    // Cmd+R (force reload) must skip both caches and regenerate the diff
    // fresh from GitHub — otherwise the viewed-cache returns the diff as it
    // was when the PR was first opened, hiding commits pushed since.
    if (!force) {
      // Check the retained viewed cache first — instant return of the SAME diff
      // for PRs already loaded this session (e.g. navigating back to a reviewed
      // PR). cachedResultStaleReason() then compares it with the PR's live
      // facts, so a PR that got new commits and was re-sent for review
      // regenerates fresh instead of serving the old diff.
      const viewed = getViewedPr(cacheKey);
      if (viewed) {
        // Cached does not mean current: compare against the PR's live facts
        // before serving, so a pushed commit shows up immediately.
        const staleReason = await cachedResultStaleReason(cacheKey, safePr, repo, viewed);
        if (!staleReason) {
          log('INFO', '[pr] Returning viewed-cached result for PR #' + prNumber);
          return viewed;
        }
        log('INFO', '[pr] Cached diff for PR #' + prNumber + ' is stale (' + staleReason + ') - regenerating');
        invalidatePrCache(cacheKey);
      }

      // Check prefetch cache second — instant return if already fetched, and
      // only if its PR facts still match (same freshness rule as above).
      const prefetched = getPrefetchEntry(cacheKey);
      if (prefetched) {
        const staleReason = await cachedResultStaleReason(cacheKey, safePr, repo, prefetched);
        if (!staleReason) {
          delete prefetchCache[cacheKey];
          cacheViewedPr(cacheKey, prefetched);
          log('INFO', '[pr] Returning prefetched result for PR #' + prNumber);
          return prefetched;
        }
        log('INFO', '[pr] Prefetched diff for PR #' + prNumber + ' is stale (' + staleReason + ') - regenerating');
        delete prefetchCache[cacheKey];
      }
    } else {
      // Force reload: drop this PR's cached results outright so a stale copy
      // can't be served to a later non-forced load.
      invalidatePrCache(cacheKey);
    }
    
    log('INFO', '[pr] Loading PR', prNumber, 'repo:', repo || 'default');
    const result = await generateDiff(prNumber, repo);
    const content = fs.readFileSync(result.diffPath, 'utf8');
    log('INFO', '[pr] Loaded PR', prNumber, ':', content.length, 'chars,', (content.match(/diff --git/g) || []).length, 'files');
    const fileName = `pr-${prNumber}-clean.diff`;

    // Use PR metadata from generateDiff() instead of a second API call
    const prData = result.prData || {};
    const prTitle = prData.title || '';
    const prAuthor = prData.author || '';
    const prAssignees = (prData.assignees || []).filter(a => a !== prAuthor);
    const prOtherAuthors = (prData.otherAuthors || []).filter(a => a !== prAuthor);
    const prBody = prData.body || '';

    const out = {
    content,
    fileName,
    filePath: result.diffPath,
    prNumber,
    prTitle,
    prAuthor,
    prAssignees,
    prOtherAuthors,
    prBody,
    reviewInfo: result.reviewInfo,
    sinceReviewEmpty: !!result.sinceReviewEmpty,
    filesChanged: result.filesChanged,
    repoPath: getLocalRepoPath(repo),
    baseSha: result.baseSha || null,
    headSha: result.headSha || null,
    baseRefOid: prData.baseRefOid || null,
    baseRefName: prData.baseRefName || '',
    state: prData.state || 'OPEN',
    reviewDecision: prData.reviewDecision || '',
    updatedAt: prData.updatedAt || '',
    sinceReviewRef: result.sinceReviewRef || null,
    residueRanges: result.residueRanges || {}
    };
    cacheViewedPr(cacheKey, out);
    return out;
  } catch (err) {
    log('ERROR', '[pr] load failed:', err.message);
    return { error: err.message };
  }
});

// Fast PR metadata — title, author, assignees (no diff generation)
// Returns in ~1-2s vs 10-30s for full load-pr
// Fast PR metadata — title, author, assignees (no diff generation)
// Returns in ~1-2s vs 10-30s for full load-pr
ipcMain.handle('get-pr-info', async (event, { prNumber, repo } = {}) => {
  const safePr = safePrNumber(prNumber);
  if (!safePr) return { error: 'Invalid PR number' };
  const cacheKey = `${safePr}:${repo || 'default'}`;

  // 1. Fast metadata cache: a live `gh pr view` read from the last
  //    PR_META_TTL_MS. On advance this is the entry prefetch-pr-meta warmed
  //    while the previous PR was still on screen, so the header is instant.
  const meta = getPrMeta(cacheKey);
  if (meta) {
    log('INFO', '[get-pr-info] Returning live-metadata cache for PR #' + safePr);
    return meta;
  }

  // 2. Serve title/author/assignees from a cached diff result when available so
  //    the title appears instantly alongside the diff. Do NOT consume the
  //    prefetch entry here — load-pr still needs it for the diff content.
  //    Do NOT feed this back into prMetaCache: it would echo the diff cache's
  //    own facts back at the freshness check and hide real changes.
  const viewed = getViewedPr(cacheKey);
  if (viewed) {
    log('INFO', '[get-pr-info] Returning viewed-cached metadata for PR #' + safePr);
    return {
      prTitle: viewed.prTitle || '',
      prAuthor: viewed.prAuthor || '',
      prAssignees: viewed.prAssignees || [],
      prOtherAuthors: viewed.prOtherAuthors || [],
      prBody: viewed.prBody || '',
      state: '',
      filesChanged: viewed.filesChanged || 0,
      headSha: viewed.headSha || '',
      baseSha: viewed.baseSha || '',
      baseRefName: viewed.baseRefName || ''
    };
  }
  const prefetched = getPrefetchEntry(cacheKey);
  if (prefetched) {
    log('INFO', '[get-pr-info] Returning cached metadata for PR #' + safePr);
    return {
      prTitle: prefetched.prTitle || '',
      prAuthor: prefetched.prAuthor || '',
      prAssignees: prefetched.prAssignees || [],
      prOtherAuthors: prefetched.prOtherAuthors || [],
      prBody: prefetched.prBody || '',
      state: prefetched.state || '',
      filesChanged: prefetched.filesChanged || 0,
      headSha: prefetched.headSha || '',
      baseSha: prefetched.baseSha || '',
      baseRefName: prefetched.baseRefName || ''
    };
  }

  // 3. Live read — one gh pr view plus the contributor walk, both pure API
  // reads, so this stays in the fast lane (~1-2s).
  try {
    log('INFO', '[get-pr-info] Fetching metadata for PR #' + safePr);
    const { meta, authorInfo } = await fetchPrMetadata(safePr, repo);
    const fullAuthors = meta.prOtherAuthors;
    // Stage 1 done — return the FULL contributor list so the header renders
    // now. Stage 2 (merge-only checks against the local clone) runs detached
    // and pushes the reduced list back over 'pr-authors-refined'.
    schedulePrAuthorsRefinement(event.sender, safePr, repo, fullAuthors, authorInfo);
    // Keep the live read warm: next time (back-navigation, or load-pr's
    // freshness check for the same PR) no network round trip is needed.
    putPrMeta(cacheKey, meta);
    log('INFO', '[get-pr-info] Got metadata:', (meta.prTitle || '').substring(0, 50));
    return meta;
  } catch (err) {
    log('ERROR', '[get-pr-info] Failed:', err.message);
    return { error: err.message };
  }
});

// One `gh pr view` plus the contributor walk for a PR's header metadata.
// Shared by get-pr-info (first open) and prefetch-pr-meta (warming the next
// PR). Returns { meta, authorInfo } so the caller owns the refinement push.
async function fetchPrMetadata(prNumber, repo) {
  let owner, repoName;
  if (repo && repo.includes('/')) {
    [owner, repoName] = repo.split('/');
  } else {
    owner = appConfig.repoOwner || 'webtoolbox';
    repoName = appConfig.repoName || 'Website-Toolbox';
  }
  const [prJson, authorInfo] = await Promise.all([
    execPromise(
      `gh pr view ${prNumber} --repo ${owner}/${repoName} --json title,author,assignees,body,state,headRefOid,baseRefOid,baseRefName,changedFiles,reviewDecision,updatedAt --jq '{title: .title, baseRefName: (.baseRefName // ""), author: (.author.login // ""), assignees: [.assignees[].login], body: (.body // ""), state: .state, headRefOid: .headRefOid, baseRefOid: .baseRefOid, changedFiles: .changedFiles, reviewDecision: (.reviewDecision // ""), updatedAt: .updatedAt}'`,
      { timeout: 15000 }
    ),
    fetchPrCommitAuthors(owner, repoName, prNumber).catch((err) => {
      log('WARN', '[get-pr-info] Failed to fetch PR commit authors:', err.message);
      return { authors: [], commits: [] };
    })
  ]);
  const prData = JSON.parse(prJson || '{}');
  const fullAuthors = (authorInfo.authors || []).filter(a => a && a !== (prData.author || ''));
  const meta = {
    prTitle: prData.title || '',
    prAuthor: prData.author || '',
    prAssignees: (prData.assignees || []).filter(a => a !== prData.author),
    prOtherAuthors: fullAuthors,
    prBody: prData.body || '',
    state: prData.state || '',
    filesChanged: prData.changedFiles || 0,
    headSha: prData.headRefOid || '',
    baseSha: prData.baseRefOid || '',
    baseRefOid: prData.baseRefOid || '',
    reviewDecision: prData.reviewDecision || '',
    updatedAt: prData.updatedAt || '',
    baseRefName: prData.baseRefName || ''
  };
  return { meta, authorInfo };
}

// ── PR result caches ─────────────────────────────────────────────────────────
// Cached diffs are NOT dropped on a timer. A cached result stays valid while
// the PR facts it was built from still hold: head commit unchanged, base
// branch unchanged, still open, same review decision. prEntryStaleReason() is
// the single rule, load-pr applies it by comparing a cached entry against
// fresh metadata before serving it (getFreshPrInfo).
// PR_CACHE_MAX_AGE_MS is only a hoarding backstop for a long-running app, and
// lines up with the 24h since-review ref retention. It is not a freshness rule.
const PR_CACHE_MAX_AGE_MS = ttlMinutesToMs(appConfig.cache && appConfig.cache.maxAgeMinutes, 1440);
// An in-progress prefetch that never resolved (crashed gh call, etc.) must not
// block future prefetches of the same PR forever. Without this definition the
// two reads below throw a ReferenceError and load-pr reports
// "PREFETCH_STUCK_MS is not defined".
const PREFETCH_STUCK_MS = 2 * 60 * 1000;
// Live `gh pr view` metadata (title/author/description) kept warm so the next
// header paints instantly. Short-lived on purpose: a title edit should show up,
// while a stale title must never cost us 10-30s of diff regeneration.
const PR_META_TTL_MS = ttlMinutesToMs(appConfig.cache && appConfig.cache.prefetchMetaTtlMinutes, 15);
if (appConfig.cache && (appConfig.cache.viewedTtlMinutes !== undefined || appConfig.cache.prefetchTtlMinutes !== undefined)) {
  log('INFO', '[cache] cache.viewedTtlMinutes and cache.prefetchTtlMinutes are no longer used: cached diffs now expire on PR freshness checks, not on a timer');
}

function ttlMinutesToMs(value, fallbackMinutes) {
  const n = Number(value);
  if (!isFinite(n) || n < 0) return fallbackMinutes * 60000;
  return n * 60000;
}

// Retained results for recently-viewed PRs. Unlike prefetchCache (which is
// consumed once on load), this cache keeps the full diff+metadata so navigating
// back to a PR you already reviewed returns the SAME diff instantly instead of
// regenerating it (10-30s). Bounded to 50 entries and PR_CACHE_MAX_AGE_MS.
const viewedPrCache = new Map(); // cacheKey -> { result, cachedAt }
const VIEWED_PR_CACHE_MAX = 50;
function cacheViewedPr(cacheKey, result) {
  if (!result) return;
  viewedPrCache.set(cacheKey, { result, cachedAt: Date.now() });
  if (viewedPrCache.size > VIEWED_PR_CACHE_MAX) {
    const oldestKey = viewedPrCache.keys().next().value;
    viewedPrCache.delete(oldestKey);
  }
}

// Returns the cached result, or null when missing or expired. Expired entries
// are deleted here so the caller regenerates the diff fresh from GitHub.
function getViewedPr(cacheKey) {
  const entry = viewedPrCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > PR_CACHE_MAX_AGE_MS) {
    viewedPrCache.delete(cacheKey);
    log('INFO', '[cache] Viewed entry for ' + cacheKey + ' aged out (backstop), dropping');
    return null;
  }
  return entry.result;
}

// ── PR freshness ─────────────────────────────────────────────────────────────
// Pure rule: is a cached result still valid for the PR facts we just read?
// Returns '' when the entry can be served as-is, otherwise a short reason.
// Deliberately ignores title/body/label edits: those only change the header,
// which get-pr-info refreshes separately. They must not force 10-30s of git work.
function prEntryStaleReason(entry, fresh) {
  if (!entry || !fresh) return '';
  if (entry.headSha && fresh.headSha && entry.headSha !== fresh.headSha) return 'new commits';
  if (entry.baseRefOid && fresh.baseRefOid && entry.baseRefOid !== fresh.baseRefOid) return 'base branch moved';
  const entryState = entry.state || 'OPEN';
  if (fresh.state && fresh.state !== entryState) return 'PR is now ' + fresh.state;
  if ((entry.reviewDecision || '') !== (fresh.reviewDecision || '')) return 'review decision changed';
  return '';
}

// Fresh PR facts for that check. Served from the fast metadata cache (warm
// while the previous PR was on screen), otherwise one cheap gh pr view.
// Returns null when GitHub is unreachable so the caller serves what it has
// instead of failing the load.
async function getFreshPrInfo(cacheKey, prNumber, repo) {
  const cached = getPrMeta(cacheKey);
  if (cached) return cached;
  let owner, repoName;
  if (repo && repo.includes('/')) {
    [owner, repoName] = repo.split('/');
  } else {
    owner = appConfig.repoOwner || 'webtoolbox';
    repoName = appConfig.repoName || 'Website-Toolbox';
  }
  try {
    const out = await execPromise(
      `gh pr view ${prNumber} --repo ${owner}/${repoName} --json headRefOid,baseRefOid,state,reviewDecision,updatedAt --jq '{headRefOid: .headRefOid, baseRefOid: .baseRefOid, state: .state, reviewDecision: (.reviewDecision // ""), updatedAt: .updatedAt}'`,
      { timeout: 15000 }
    );
    const json = JSON.parse(out || '{}');
    return {
      headSha: json.headRefOid || '',
      baseRefOid: json.baseRefOid || '',
      state: json.state || '',
      reviewDecision: json.reviewDecision || '',
      updatedAt: json.updatedAt || ''
    };
  } catch (err) {
    log('WARN', '[cache] Freshness check failed for PR #' + prNumber + ':', err.message);
    return null;
  }
}

// Convenience wrapper for the load-pr cache reads.
async function cachedResultStaleReason(cacheKey, prNumber, repo, entry) {
  const fresh = await getFreshPrInfo(cacheKey, prNumber, repo);
  if (!fresh) return '';
  return prEntryStaleReason(entry, fresh);
}

// ── Fast PR metadata cache ───────────────────────────────────────────────────
// Populated only by live `gh pr view` reads (get-pr-info and prefetch-pr-meta).
// Copying diff-cache metadata in here would just hand stale facts back to the
// freshness check, so it would stop noticing real changes.
const prMetaCache = new Map(); // cacheKey -> { meta, cachedAt }
const PR_META_CACHE_MAX = 50;
function putPrMeta(cacheKey, meta) {
  if (!meta) return;
  prMetaCache.set(cacheKey, { meta, cachedAt: Date.now() });
  if (prMetaCache.size > PR_META_CACHE_MAX) {
    prMetaCache.delete(prMetaCache.keys().next().value);
  }
}
function getPrMeta(cacheKey) {
  const entry = prMetaCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > PR_META_TTL_MS) {
    prMetaCache.delete(cacheKey);
    return null;
  }
  return entry.meta;
}

// Prefetch PR diff in background — result cached for next load-pr call
const prefetchCache = {}; // cacheKey -> { inProgress, startedAt } or { ...result, cachedAt }

// Returns a fresh prefetched result, or null when missing, still in progress,
// or expired. Stale entries are deleted here so they can never be served later.
function getPrefetchEntry(cacheKey) {
  const entry = prefetchCache[cacheKey];
  if (!entry) return null;
  if (entry.inProgress) {
    if (Date.now() - entry.startedAt > PREFETCH_STUCK_MS) {
      delete prefetchCache[cacheKey];
      log('WARN', '[cache] Dropping stuck prefetch for ' + cacheKey);
    }
    return null;
  }
  if (Date.now() - entry.cachedAt > PR_CACHE_MAX_AGE_MS) {
    delete prefetchCache[cacheKey];
    log('INFO', '[cache] Prefetch entry for ' + cacheKey + ' aged out (backstop), dropping');
    return null;
  }
  return entry;
}

// Drop every cached result for a PR. Used after a review is submitted (a
// processed PR must be re-fetched — new commits may already be pushed) and on
// force reload.
function invalidatePrCache(cacheKey) {
  prMetaCache.delete(cacheKey);
  const hadViewed = viewedPrCache.delete(cacheKey);
  const hadPrefetch = !!prefetchCache[cacheKey];
  delete prefetchCache[cacheKey];
  if (hadViewed || hadPrefetch) {
    log('INFO', '[cache] Invalidated cached results for ' + cacheKey);
  }
}

// Warm header metadata for a PR the reviewer has not opened yet: one cheap
// gh pr view plus the contributor walk, no git work. Fired while the current
// PR is on screen, so get-pr-info (and load-pr's freshness check) read it from
// prMetaCache instead of the network when the reviewer advances.
ipcMain.handle('prefetch-pr-meta', async (event, { prNumber, repo } = {}) => {
  const safePr = safePrNumber(prNumber);
  if (!safePr) return { error: 'Invalid PR number' };
  const cacheKey = `${safePr}:${repo || 'default'}`;
  if (getPrMeta(cacheKey)) {
    log('INFO', '[prefetch-pr-meta] PR #' + safePr + ' metadata already warm');
    return { status: 'cached' };
  }
  try {
    const fetched = await fetchPrMetadata(safePr, repo);
    putPrMeta(cacheKey, fetched.meta);
    if (event && event.sender) {
      schedulePrAuthorsRefinement(event.sender, safePr, repo, fetched.meta.prOtherAuthors, fetched.authorInfo);
    }
    log('INFO', '[prefetch-pr-meta] Warmed metadata for PR #' + safePr + ':', (fetched.meta.prTitle || '').substring(0, 50));
    return { status: 'done' };
  } catch (err) {
    log('WARN', '[prefetch-pr-meta] Failed for PR #' + safePr + ':', err.message);
    return { error: err.message };
  }
});

ipcMain.handle('prefetch-pr', async (event, { prNumber, repo } = {}) => {
  const safePr = safePrNumber(prNumber);
  if (!safePr) return { error: 'Invalid PR number' };
  const cacheKey = `${safePr}:${repo || 'default'}`;
  // Don't re-prefetch if already cached or running. Expired entries were just
  // dropped by getPrefetchEntry, so a stale PR restarts its fetch cleanly.
  if (getPrefetchEntry(cacheKey)) {
    log('INFO', '[prefetch-pr] PR #' + safePr + ' already prefetched');
    return { status: 'cached' };
  }
  const existing = prefetchCache[cacheKey];
  if (existing && existing.inProgress) {
    log('INFO', '[prefetch-pr] PR #' + safePr + ' fetch already in progress');
    return { status: 'cached' };
  }
  prefetchCache[cacheKey] = { inProgress: true, startedAt: Date.now() };
  log('INFO', '[prefetch-pr] Starting background fetch for PR #' + safePr);
  try {
    const result = await generateDiff(safePr, repo);
    const content = fs.readFileSync(result.diffPath, 'utf8');
    const prData = result.prData || {};
    prefetchCache[cacheKey] = {
      content,
      fileName: `pr-${safePr}-clean.diff`,
      filePath: result.diffPath,
      prNumber: safePr,
      prTitle: prData.title || '',
      prAuthor: prData.author || '',
      prAssignees: (prData.assignees || []).filter(a => a !== prData.author),
      prOtherAuthors: (prData.otherAuthors || []).filter(a => a !== prData.author),
      prBody: prData.body || '',
      reviewInfo: result.reviewInfo,
      sinceReviewEmpty: !!result.sinceReviewEmpty,
      filesChanged: result.filesChanged,
      repoPath: getLocalRepoPath(repo),
      baseSha: result.baseSha || null,
      headSha: result.headSha || null,
      baseRefOid: prData.baseRefOid || null,
      baseRefName: prData.baseRefName || '',
      state: prData.state || 'OPEN',
      reviewDecision: prData.reviewDecision || '',
      updatedAt: prData.updatedAt || '',
      sinceReviewRef: result.sinceReviewRef || null,
      residueRanges: result.residueRanges || {},
      cachedAt: Date.now()
    };
    log('INFO', '[prefetch-pr] Cached PR #' + safePr + ':', content.length, 'chars');
    return { status: 'done' };
  } catch (err) {
    log('ERROR', '[prefetch-pr] Failed for PR #' + safePr + ':', err.message);
    delete prefetchCache[cacheKey];
    return { error: err.message };
  }
});

// Get prefetched PR result (consumed by load-pr flow)
ipcMain.handle('get-prefetched-pr', (event, { prNumber, repo } = {}) => {
  const safePr = safePrNumber(prNumber);
  if (!safePr) return null;
  const cacheKey = `${safePr}:${repo || 'default'}`;
  const cached = getPrefetchEntry(cacheKey);
  if (cached) {
    delete prefetchCache[cacheKey]; // Consume once
    log('INFO', '[get-prefetched-pr] Returning cached result for PR #' + safePr);
    return cached;
  }
  return null;
});

// Periodic sweep: drop expired prefetch entries, stuck in-progress fetches and
// expired viewed entries so a long-running app doesn't hoard stale diffs.
setInterval(() => {
  const now = Date.now();
  for (const key of Object.keys(prefetchCache)) {
    const entry = prefetchCache[key];
    if (entry.inProgress) {
      if (now - entry.startedAt > PREFETCH_STUCK_MS) delete prefetchCache[key];
    } else if (now - entry.cachedAt > PR_CACHE_MAX_AGE_MS) {
      delete prefetchCache[key];
    }
  }
  for (const [key, entry] of viewedPrCache) {
    if (now - entry.cachedAt > PR_CACHE_MAX_AGE_MS) viewedPrCache.delete(key);
  }
  for (const [key, entry] of prMetaCache) {
    if (now - entry.cachedAt > PR_META_TTL_MS) prMetaCache.delete(key);
  }
}, 60000);

// Prune stale since-review refs on a schedule so refs don't accumulate while
// the app stays open across many reviewed PRs. 24h retention is far beyond how
// long a PR stays open for expansion, so this bounds growth tightly.
setInterval(() => {
  try { cleanupSinceReviewRefs(24 * 60 * 60 * 1000); } catch {}
}, 3600000);

ipcMain.handle('list-prs', async () => {
  const owner = appConfig.repoOwner;
  const repo = appConfig.repoName;
  if (!owner || !repo) {
    return { prs: [], error: 'Set repoOwner and repoName in config' };
  }

  const filter = appConfig.prFilter || {};

  return new Promise((resolve) => {
    const fetchPage = (page) => {
      const args = `api 'repos/${owner}/${repo}/pulls?state=open&per_page=100&page=${page}' --jq '[.[] | {number, title, author: .user.login, created: .created_at, reviewers: [.requested_reviewers[].login], draft}]'`;
      return execGh(args, { timeout: 30000 });
    };

    const fetchAll = async () => {
      let allPrs = [];
      let page = 1;
      while (true) {
        const stdout = await fetchPage(page);
        let batch = [];
        try { batch = JSON.parse(stdout); } catch { break; }
        allPrs = allPrs.concat(batch);
        if (batch.length < 100) break;
        page++;
      }
      return allPrs;
    };

    fetchAll()
      .then(prs => {
        if (filter.reviewRequested) {
          prs = prs.filter(pr => pr.reviewers && pr.reviewers.includes(owner));
        }
        if (filter.excludeTitleStartsWith && filter.excludeTitleStartsWith.length) {
          const prefixes = filter.excludeTitleStartsWith.map(p => p.toLowerCase());
          prs = prs.filter(pr => {
            const title = (pr.title || '').toLowerCase();
            return !prefixes.some(p => title.startsWith(p));
          });
        }
        if (filter.titleContains) {
          const needle = filter.titleContains.toLowerCase();
          prs = prs.filter(pr => (pr.title || '').toLowerCase().includes(needle));
        }

        prs.sort((a, b) => new Date(b.created) - new Date(a.created));
        resolve({ prs });
      })
      .catch(err => {
        log('ERROR', '[list-prs] failed:', err.message);
        resolve({ prs: [], error: err.message });
      });
  });
});

// ===================== MULTI-REPO HANDLERS =====================

let reposConfigCache = null;
let reposConfigCacheTime = 0;
const REPOS_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

async function loadReposConfig() {
  // Return cached result if fresh
  if (reposConfigCache && (Date.now() - reposConfigCacheTime) < REPOS_CACHE_TTL) {
    return reposConfigCache;
  }

  // Load checked state from private config
  const privateConfigPath = path.join(app.getPath('home'), '.config', 'pr-reviewer', 'config.json');
  let checkedState = {};
  try {
    const raw = fs.readFileSync(privateConfigPath, 'utf8');
    const parsed = JSON.parse(raw);
    for (const r of (parsed.repos || [])) {
      checkedState[`${r.owner}/${r.name}`] = r.checked;
    }
  } catch (err) { console.warn('[loadReposConfig] Could not read private config for checked state:', err.message); }

  // Load default owner from config
  const defaultOwner = appConfig.repoOwner || 'webtoolbox';

  // Fetch all repos from gh for the default owner
  let ghRepos = [];
  try {
    const stdout = await execPromise(
      `gh repo list ${defaultOwner} --limit 100 --json name,isPrivate --jq '[.[] | {owner: "${defaultOwner}", name: .name}]'`,
      { timeout: 15000 }
    );
    ghRepos = JSON.parse(stdout || '[]');
  } catch (err) {
    log('ERROR', '[repos] gh repo list failed:', err.message);
  }

  // Merge: apply checked state from config
  const repos = ghRepos.map(r => ({
    ...r,
    checked: checkedState[`${r.owner}/${r.name}`] === true
  }));

  // Sort: checked first, then alphabetical by owner/name
  repos.sort((a, b) => {
    if (a.checked && !b.checked) return -1;
    if (!a.checked && b.checked) return 1;
    return `${a.owner}/${a.name}`.localeCompare(`${b.owner}/${b.name}`);
  });

  // Cache the result
  reposConfigCache = repos;
  reposConfigCacheTime = Date.now();

  return repos;
}

ipcMain.handle('list-repos', async () => {
  try {
    return { repos: await loadReposConfig() };
  } catch (err) {
    log('ERROR', '[list-repos] failed:', err.message);
    return { repos: [], error: err.message };
  }
});

ipcMain.handle('save-repos', async (event, repos) => {
  try {
    const privateDir = path.join(app.getPath('home'), '.config', 'pr-reviewer');
    const privateConfigPath = path.join(privateDir, 'config.json');
    fs.mkdirSync(privateDir, { recursive: true });

    // Read existing private config
    let existing = {};
    try {
      const raw = fs.readFileSync(privateConfigPath, 'utf8');
      existing = JSON.parse(raw);
    } catch (err) { console.warn('[saveReposConfig] Could not read existing private config (may be first save):', err.message); }

    // Update repos
    existing.repos = repos;
    atomicWriteFileSync(privateConfigPath, JSON.stringify(existing, null, 2));

    // Update in-memory appConfig too
    appConfig.repos = repos;

    // Invalidate repos cache so next loadReposConfig() re-fetches
    reposConfigCache = null;
    reposConfigCacheTime = 0;

    return { success: true };
  } catch (err) {
    log('ERROR', '[save-repos] failed:', err.message);
    return { error: err.message };
  }
});

ipcMain.handle('list-all-prs', async (event, { repos, filter }) => {
  log('INFO', `[list-all-prs] Called with ${repos ? repos.length : 0} repos, filter:`, JSON.stringify(filter));
  try {
    const filterConfig = filter || appConfig.prFilter || {};
    const errors = [];
    const allPrs = [];

    if (!repos || !Array.isArray(repos)) {
      log('ERROR', '[list-all-prs] repos is not an array:', repos);
      return { prs: [], errors: [{ repo: '(unknown)', error: 'repos parameter is not an array' }] };
    }

    for (const repo of repos) {
      const { owner, name } = repo;
      if (!owner || !name) {
        log('WARN', '[list-all-prs] Skipping repo with empty owner/name:', JSON.stringify(repo));
        continue;
      }

      try {
        let page = 1;
        let repoPrs = [];
        while (true) {
          const stdout = await execGh(
            `api 'repos/${owner}/${name}/pulls?state=open&per_page=100&page=${page}' --jq '[.[] | {number, title, author: .user.login, created: .created_at, base: .base.ref, reviewers: [.requested_reviewers[].login], assignees: [.assignees[].login], draft}]'`,
            { timeout: 30000 }
          );
          let batch = [];
          try { batch = JSON.parse(stdout); } catch { break; }
          repoPrs = repoPrs.concat(batch);
          if (batch.length < 100) break;
          page++;
        }

        log('INFO', `[list-all-prs] ${owner}/${name}: fetched ${repoPrs.length} PRs`);

        // Apply filters
        if (filterConfig.reviewRequested) {
          repoPrs = repoPrs.filter(pr => pr.reviewers && pr.reviewers.includes(owner));
        }
        if (filterConfig.excludeTitleStartsWith && filterConfig.excludeTitleStartsWith.length) {
          const prefixes = filterConfig.excludeTitleStartsWith.map(p => p.toLowerCase());
          repoPrs = repoPrs.filter(pr => {
            const title = (pr.title || '').toLowerCase();
            return !prefixes.some(p => title.startsWith(p));
          });
        }
        if (filterConfig.titleContains) {
          const needle = filterConfig.titleContains.toLowerCase();
          repoPrs = repoPrs.filter(pr => (pr.title || '').toLowerCase().includes(needle));
        }

        // Add repo field to each PR
        for (const pr of repoPrs) {
          pr.repo = `${owner}/${name}`;
        }

        allPrs.push(...repoPrs);
      } catch (err) {
        log('ERROR', `[list-all-prs] failed for ${owner}/${name}:`, err.message);
        errors.push({ repo: `${owner}/${name}`, error: err.message });
      }
    }

    // Sort all PRs by created date descending
    allPrs.sort((a, b) => new Date(b.created) - new Date(a.created));

    log('INFO', `[list-all-prs] Returning ${allPrs.length} PRs, ${errors.length} errors`);
    return { prs: allPrs, errors };
  } catch (err) {
    log('ERROR', '[list-all-prs] Top-level error:', err);
    return { prs: [], errors: [{ repo: '(unknown)', error: err.message || String(err) }] };
  }
});

ipcMain.handle('save-review', async (event, review) => {
  const aiTag = (appConfig.aiTagPrefix || '@Hermes').toLowerCase();
  const askTag = '@ask';
  const aiComments = [];
  const askComments = [];
  const prComments = [];
  for (const c of review.comments || []) {
    const textLower = c.text.toLowerCase();
    if (textLower.startsWith(askTag)) {
      askComments.push(c);
    } else if (textLower.startsWith(aiTag)) {
      aiComments.push(c);
    } else {
      prComments.push(c);
    }
  }

  // Fire-and-forget to Hermes
  for (const c of aiComments) {
    const level = c.level || 'line';
    let msg = '';
    if (level === 'file') {
      msg = `[File comment: ${c.file}]\n${c.text.slice(aiTag.length).trim()}`;
    } else {
      const side = c.side || 'RIGHT';
      const codeContext = c.codeContext || '';
      msg = `[${c.file} line ${c.line} (${side})]${codeContext ? '\n```' + codeContext + '```' : ''}\n${c.text.slice(aiTag.length).trim()}`;
    }
    sendAiMessage(msg, review.prNumber || cliPrNumber);
  }

  // @ask: wait for response
  const askResponses = [];
  for (const c of askComments) {
    const level = c.level || 'line';
    let msg = '';
    if (level === 'file') {
      msg = `[File comment: ${c.file}]\n${c.text.slice(askTag.length).trim()}`;
    } else {
      const side = c.side || 'RIGHT';
      const codeContext = c.codeContext || '';
      msg = `[${c.file} line ${c.line} (${side})]${codeContext ? '\n```' + codeContext + '```' : ''}\n${c.text.slice(askTag.length).trim()}`;
    }
    const result = await askAiQuestion(msg, review.prNumber || cliPrNumber);
    askResponses.push({ file: c.file, line: c.line, question: c.text.slice(askTag.length).trim(), ...result });
  }

  const reviewToSave = { ...review, comments: prComments };
  const reviewDir = getReviewDir();
  fs.mkdirSync(reviewDir, { recursive: true });
  const filename = `review-${Date.now()}.json`;
  const outputPath = path.join(reviewDir, filename);
  fs.writeFileSync(outputPath, JSON.stringify(reviewToSave, null, 2));

  if (review.filePath) deleteDraft(review.filePath);

  const prNum = review.prNumber || cliPrNumber;
  const prCount = prComments.length;
  const aiCount = aiComments.length;
  const askCount = askComments.length;
  let summary = `Review submitted for PR #${prNum || '?'}: ${review.type}`;
  if (prCount > 0) summary += ` with ${prCount} line comment${prCount !== 1 ? 's' : ''}`;
  if (aiCount > 0) summary += ` (${aiCount} sent to AI)`;
  if (askCount > 0) summary += ` (${askCount} AI responses received)`;
  sendAiMessage(summary, prNum);

  return { outputPath, askResponses };
});

// Close a pull request via gh CLI
ipcMain.handle('close-pr', async (event, { prNumber, comment, repo: repoKey }) => {
  prNumber = safePrNumber(prNumber);
  if (!prNumber) return { error: 'Valid PR number is required' };
  let owner, repo;
  if (repoKey && repoKey.includes('/')) {
    [owner, repo] = repoKey.split('/');
  } else {
    owner = appConfig.repoOwner;
    repo = appConfig.repoName;
  }
  if (!owner || !repo) {
    return { error: 'repoOwner and repoName must be configured in config.json' };
  }

  try {
    // Post comment first if provided
    if (comment && comment.trim()) {
      const tmpPath = path.join(getGeneratedDir(), `close-comment-${Date.now()}.txt`);
      fs.writeFileSync(tmpPath, comment.trim());
      try {
        await execPromise(
          `gh pr comment ${prNumber} --repo ${owner}/${repo} --body-file "${tmpPath}"`
        );
      } finally {
        try { fs.unlinkSync(tmpPath); } catch (e) { console.warn('[close-pr] Failed to clean up temp comment file:', e.message); }
      }
    }

    // Close the PR
    await execPromise(
      `gh pr close ${prNumber} --repo ${owner}/${repo}`
    );

    console.log(`[close-pr] PR #${prNumber} closed on ${owner}/${repo}`);
    return { success: true };
  } catch (err) {
    console.error('[close-pr] failed:', err.message);
    return { error: err.message };
  }
});

// Submit review directly to GitHub via gh CLI
// Compute diff positions from a unified diff (for GitHub review API)
function computePositionsFromDiff(diffContent) {
  const map = {};
  let currentFile = null;
  let position = 0;
  let leftLine = 0;
  let rightLine = 0;
  const lines = diffContent.split('\n');
  let inHeaders = false;

  for (const line of lines) {
    if (line.startsWith('diff --git')) {
      const match = line.match(/diff --git a\/(.+?) b\/(.+)$/);
      if (match) {
        currentFile = match[2];
        inHeaders = true;
        position = 0;
        leftLine = 0;
        rightLine = 0;
      }
    } else if (inHeaders && (line.startsWith('---') || line.startsWith('+++') || line.startsWith('index'))) {
      continue;
    } else if (line.startsWith('@@')) {
      inHeaders = false;
      const match = line.match(/@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (match) {
        leftLine = parseInt(match[1], 10);
        rightLine = parseInt(match[3], 10);
      }
    } else if (currentFile && !inHeaders) {
      if (line.startsWith('-')) {
        position++;
        map[`${currentFile}:${leftLine}:LEFT`] = position;
        leftLine++;
      } else if (line.startsWith('+')) {
        position++;
        map[`${currentFile}:${rightLine}:RIGHT`] = position;
        rightLine++;
      } else if (line.startsWith('\\')) {
        position++;
      } else if (line.startsWith(' ')) {
        position++;
        map[`${currentFile}:${leftLine}:LEFT`] = position;
        map[`${currentFile}:${rightLine}:RIGHT`] = position;
        leftLine++;
        rightLine++;
      }
    }
  }
  return map;
}

// `gh pr diff` reads GitHub's PullRequest.diff, which refuses PRs with more
// than 300 changed files (HTTP 406, "diff exceeded the maximum number of
// files"). GitHub's own suggestion is the list-files API: every file still
// carries its unified `patch`, which is enough to know exactly which lines a
// review comment may target.
async function fetchPullFileLines(owner, repo, prNumber) {
  const stdout = await execPromise(
    `gh api --paginate --slurp "repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100"`,
    { timeout: 60000 }
  );
  const pages = JSON.parse(stdout || '[]');
  const files = Array.isArray(pages) && Array.isArray(pages[0])
    ? [].concat(...pages)
    : (Array.isArray(pages) ? pages : []);
  const byFile = new Map();
  for (const f of files) {
    if (!f || !f.filename || typeof f.patch !== 'string') continue;
    byFile.set(f.filename, linesInPatch(f.patch));
  }
  return byFile;
}

// Every line a review comment may legally target in one file's unified patch,
// keyed "<line>:<side>". Context lines count for both sides.
function linesInPatch(patch) {
  const lines = new Set();
  let left = 0;
  let right = 0;
  for (const line of String(patch).split('\n')) {
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      left = parseInt(hunk[1], 10);
      right = parseInt(hunk[2], 10);
      continue;
    }
    if (line.startsWith('+')) {
      lines.add(`${right}:RIGHT`);
      right++;
    } else if (line.startsWith('-')) {
      lines.add(`${left}:LEFT`);
      left++;
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file" — not a line of the file
    } else if (line.startsWith(' ')) {
      lines.add(`${left}:LEFT`);
      lines.add(`${right}:RIGHT`);
      left++;
      right++;
    }
  }
  return lines;
}

// Which side of the diff the comment can live on: its own side first, then
// the alternate (a context line exists on both sides). null = not in the diff.
function sideForLine(lines, rawLine, rawSide) {
  const line = Number(rawLine);
  if (!Number.isFinite(line)) return null;
  const side = rawSide === 'LEFT' ? 'LEFT' : 'RIGHT';
  if (lines.has(`${line}:${side}`)) return { line, side };
  const alt = side === 'RIGHT' ? 'LEFT' : 'RIGHT';
  if (lines.has(`${line}:${alt}`)) return { line, side: alt };
  return null;
}

// First line of a gh error that says something useful (skip the
// "Command failed: gh ..." wrapper), for toasts.
function ghErrorSummary(text) {
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
  const useful = lines.find(l => !l.startsWith('Command failed:')) || lines[0] || 'unknown error';
  return useful.slice(0, 300);
}

// Comments on lines GitHub's diff does not contain cannot be posted inline.
// Fold them into the review body so the feedback still reaches GitHub —
// otherwise a review holding only such comments is rejected as empty and
// everything the reviewer wrote is silently lost.
function foldUnplaceableComments(body, comments) {
  if (!comments || comments.length === 0) return body || '';
  const folded = comments
    .map(c => `**${c.file}:${c.line}**\n\n> ${String(c.text || '').split('\n').join('\n> ')}`)
    .join('\n\n');
  const section = `### Could not attach these as inline comments\n\n${folded}`;
  return body ? `${body}\n\n${section}` : section;
}

ipcMain.handle('submit-github-review', async (event, { prNumber, body, eventType, comments, repo: repoKey }) => {
  prNumber = safePrNumber(prNumber);
  if (!prNumber) return { error: 'Valid PR number is required' };
  let owner, repo;
  if (repoKey && repoKey.includes('/')) {
    [owner, repo] = repoKey.split('/');
  } else {
    owner = appConfig.repoOwner;
    repo = appConfig.repoName;
  }
  if (!owner || !repo) {
    return { error: 'repoOwner and repoName must be configured in config.json' };
  }

  // Map event types to GitHub API values
  const eventMap = {
    'approve': 'APPROVE',
    'request_changes': 'REQUEST_CHANGES',
    'comment': 'COMMENT'
  };
  const ghEvent = eventMap[eventType] || 'COMMENT';

  // Build inline comments array — recompute positions from gh pr diff
  // (renderer positions may be from per-commit diffs which don't match GitHub's unified diff)
  let ghComments = [];
  let skippedCommentsInfo = [];
  let fileCommentsPosted = 0;
  // Inline comments GitHub's unified diff cannot place: either the whole file
  // has no net change, or the line is outside every hunk (it changed since the
  // last review but matches the PR base now). They get folded into the review
  // body instead of being dropped — see foldUnplaceableComments().
  const notInDiffComments = [];
  const unmappedComments = [];
  const reviewNotes = [];
  // Why the PR diff could not be fetched, if it could not — reported to the
  // reviewer instead of the misleading "empty review" line.
  let diffFetchError = '';
  if (comments && comments.length > 0) {
    // Separate file-level comments (no line/position needed) from inline comments
    const fileComments = comments.filter(c => c.file && c.text && c.level === 'file');
    const inlineComments = comments.filter(c => c.file && c.text && c.level !== 'file' && c.line);

    // File-level comments: submit via gh pr comment (GitHub review API doesn't support them)
    for (const c of fileComments) {
      try {
        const tmpPath = path.join(getGeneratedDir(), `file-comment-${Date.now()}.txt`);
        fs.writeFileSync(tmpPath, c.text);
        try {
          await execPromise(
            `gh pr comment ${prNumber} --repo ${owner}/${repo} --body-file "${tmpPath}"`,
            { timeout: 15000 }
          );
          fileCommentsPosted++;
          log('INFO', `[github-review] File-level comment posted on ${c.file}`);
        } finally {
          try { fs.unlinkSync(tmpPath); } catch {}
        }
      } catch (commentErr) {
        log('ERROR', `[github-review] Failed to post file-level comment on ${c.file}:`, commentErr.message);
      }
    }

    // Get the PR's unified diff to compute correct positions for inline comments
    if (inlineComments.length > 0) {
      log('INFO', `[github-review] Mapping ${inlineComments.length} inline comments to positions`);
      log('INFO', `[github-review] Comment files: ${[...new Set(inlineComments.map(c => c.file))].join(', ')}`);

      let prDiff = '';
      try {
        prDiff = await execPromise(`gh pr diff ${prNumber} --repo ${owner}/${repo}`, { timeout: 30000 });
      } catch (diffErr) {
        diffFetchError = ghErrorSummary(diffErr.message);
        log('ERROR', '[github-review] Failed to fetch PR diff for position mapping:', diffErr.message);
      }

      if (prDiff) {
        log('INFO', `[github-review] PR diff: ${prDiff.length} chars, ${((prDiff.match(/diff --git/g) || []).length)} files`);
        const positionMap = computePositionsFromDiff(prDiff);
        log('INFO', `[github-review] Position map: ${Object.keys(positionMap).length} entries`);

        // Build set of files in the unified diff
        const diffFiles = new Set();
        for (const key of Object.keys(positionMap)) {
          diffFiles.add(key.split(':').slice(0, -2).join(':'));
        }
        log('INFO', `[github-review] Diff files: ${[...diffFiles].join(', ')}`);

        // Filter out comments on files NOT in the unified diff
        // (e.g. files that were modified then reverted — net change is zero)
        const skippedFiles = [];
        const validComments = [];
        for (const c of inlineComments) {
          if (!diffFiles.has(c.file)) {
            skippedFiles.push(c.file);
            notInDiffComments.push(c);
            log('WARN', `[github-review] Skipping comment on ${c.file} — file not in unified diff (likely reverted)`);
          } else {
            validComments.push(c);
          }
        }

        if (skippedFiles.length > 0) {
          const uniqueSkipped = [...new Set(skippedFiles)];
          log('WARN', `[github-review] ${uniqueSkipped.length} file(s) not in unified diff: ${uniqueSkipped.join(', ')}`);
        }

        const mapped = [];
        const unmapped = [];
        for (const c of validComments) {
          const key = `${c.file}:${c.line}:${c.side || 'RIGHT'}`;
          const position = positionMap[key];
          if (position) {
            mapped.push({ path: c.file, position, body: c.text });
          } else {
            unmapped.push(key);
            // Try alternate side (LEFT for context lines)
            const altKey = `${c.file}:${c.line}:${c.side === 'RIGHT' ? 'LEFT' : 'RIGHT'}`;
            const altPosition = positionMap[altKey];
            if (altPosition) {
              log('INFO', `[github-review] Found position via alternate side for ${key} -> ${altKey}`);
              mapped.push({ path: c.file, position: altPosition, body: c.text });
            } else {
              unmappedComments.push(c);
            }
          }
        }

        if (unmapped.length > 0) {
          log('WARN', `[github-review] ${unmapped.length} comments could not be mapped: ${unmapped.join('; ')}`);
          // Log sample of available keys near the first unmapped comment for debugging
          const firstUnmapped = unmapped[0];
          const [unmappedFile] = firstUnmapped.split(':');
          const nearbyKeys = Object.keys(positionMap)
            .filter(k => k.startsWith(unmappedFile + ':'))
            .slice(0, 10);
          log('WARN', `[github-review] Available positions for ${unmappedFile}: ${nearbyKeys.join(', ')}`);
        }

        ghComments.push(...mapped);

        // If some comments were skipped (file not in unified diff), store info for the user
        if (skippedFiles.length > 0) {
          skippedCommentsInfo = [...new Set(skippedFiles)].map(f => ({
            file: f,
            reason: 'File was modified then reverted — no net changes in PR'
          }));
        }
      } else {
        // The full diff is unavailable (large PR, network, timeout). Fall back
        // to the list-files API and place comments by line/side — GitHub
        // accepts those without a position, so the review is not blocked.
        log('ERROR', '[github-review] PR diff unavailable — falling back to line/side placement:', diffFetchError);
        let fileLines = new Map();
        try {
          fileLines = await fetchPullFileLines(owner, repo, prNumber);
          log('INFO', `[github-review] Fallback patches for ${fileLines.size} file(s) from the list-files API`);
        } catch (filesErr) {
          if (!diffFetchError) diffFetchError = ghErrorSummary(filesErr.message);
          log('ERROR', '[github-review] List-files fallback failed:', filesErr.message);
        }

        for (const c of inlineComments) {
          const lines = fileLines.get(c.file);
          const target = lines ? sideForLine(lines, c.line, c.side) : null;
          if (target) {
            ghComments.push({ path: c.file, line: target.line, side: target.side, body: c.text });
            log('INFO', `[github-review] Placed ${c.file}:${target.line} (${target.side}) without a position`);
          } else {
            // Nothing to attach to — fold into the review body instead of
            // dropping it, so the reviewer's text always reaches GitHub.
            notInDiffComments.push(c);
            log('WARN', `[github-review] Cannot place ${c.file}:${c.line} — folding it into the review body`);
          }
        }
      }
    }
  }

  const payload = { body: body || '', event: ghEvent };
  if (ghComments.length > 0) {
    payload.comments = ghComments;
  }

  // Comments that could not be placed inline go into the review body. This has
  // to happen BEFORE the empty-review validation below, otherwise a review
  // containing only such comments is rejected with "empty review".
  const unplaceable = [...notInDiffComments, ...unmappedComments];
  if (unplaceable.length > 0) {
    payload.body = foldUnplaceableComments(payload.body, unplaceable);
    log('WARN', `[github-review] ${unplaceable.length} comment(s) outside GitHub's diff — folded into the review body`);
    reviewNotes.push(`${unplaceable.length} comment${unplaceable.length > 1 ? 's' : ''} could not be attached inline and ${unplaceable.length > 1 ? 'were' : 'was'} included in the review summary`);
  }

  // Validate: REQUEST_CHANGES and COMMENT require something meaningful
  if ((ghEvent === 'REQUEST_CHANGES' || ghEvent === 'COMMENT') && !payload.body && ghComments.length === 0 && fileCommentsPosted === 0) {
    // The reviewer had comments but none could be posted — report the real
    // cause instead of blaming an "empty" review they never wrote.
    if (comments && comments.length > 0) {
      const why = diffFetchError
        ? `GitHub's PR diff could not be fetched (${diffFetchError})`
        : 'the comments had no file or line to attach to';
      return { error: `None of your ${comments.length} comment(s) could be posted — ${why}. Nothing was submitted.` };
    }
    return { error: 'Cannot submit an empty review. Write a review body or add inline comments.' };
  }

  // Ensure body is non-empty for REQUEST_CHANGES and COMMENT (GitHub rejects empty body)
  if (!payload.body && (ghEvent === 'REQUEST_CHANGES' || ghEvent === 'COMMENT')) {
    if (ghComments.length > 0) {
      payload.body = `Review with ${ghComments.length} comment${ghComments.length > 1 ? 's' : ''}`;
    } else if (fileCommentsPosted > 0) {
      payload.body = `Review with ${fileCommentsPosted} file comment${fileCommentsPosted > 1 ? 's' : ''}`;
    }
  }

  // Delete any existing pending review (GitHub only allows one at a time)
  try {
    const existingReviews = await execPromise(
      `gh api "repos/${owner}/${repo}/pulls/${prNumber}/reviews?per_page=100"`,
      { timeout: 15000 }
    );
    const reviews = JSON.parse(existingReviews || '[]');
    const currentUser = await execPromise('gh api user --jq .login', { timeout: 10000 });
    const pending = reviews.filter(r => r.state === 'PENDING' && r.user.login === currentUser.trim());
    for (const p of pending) {
      await execPromise(
        `gh api "repos/${owner}/${repo}/pulls/${prNumber}/reviews/${p.id}" --method DELETE`,
        { timeout: 10000 }
      );
      log('INFO', `[github-review] Deleted pending review ${p.id}`);
    }
  } catch (delErr) {
    log('WARN', '[github-review] Failed to check/delete pending reviews:', delErr.message);
  }

  // Write payload to temp file for gh api --input
  const tmpPath = path.join(getGeneratedDir(), `review-payload-${Date.now()}.json`);
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2));

  log('INFO', '[github-review] submitting review:', JSON.stringify({ event: payload.event, bodyLen: (payload.body || '').length, commentCount: (payload.comments || []).length }));
  if (payload.comments && payload.comments.length > 0) {
    log('INFO', '[github-review] comments:', JSON.stringify(payload.comments.map(c => ({ path: c.path, pos: c.position, body: c.body?.substring(0, 50) }))));
  }

  try {
    const stdout = await execPromise(
      `gh api "repos/${owner}/${repo}/pulls/${prNumber}/reviews" --method POST --input "${tmpPath}"`
    );
    const result = JSON.parse(stdout || '{}');
    log('INFO', '[github-review] submitted successfully:', result.id);
    // The PR is now processed: drop its cached diff/metadata so a later load
    // (e.g. after new commits push it back for review) regenerates fresh.
    invalidatePrCache(`${prNumber}:${repoKey || 'default'}`);
    const response = { success: true, reviewId: result.id, htmlUrl: result.html_url };
    if (skippedCommentsInfo.length > 0) {
      response.skippedComments = skippedCommentsInfo;
    }
    if (reviewNotes.length > 0) {
      response.notes = reviewNotes;
    }
    return response;
  } catch (err) {
    const is422 = err.message && err.message.includes('422');
    log('ERROR', '[github-review] submission failed:', err.message);
    if (is422) {
      log('ERROR', '[github-review] HTTP 422 payload dump:', JSON.stringify(payload, null, 2));
      // Also persist the payload for post-mortem debugging
      try {
        const debugPath = path.join(getGeneratedDir(), `review-422-debug-${Date.now()}.json`);
        fs.writeFileSync(debugPath, JSON.stringify({ payload, error: err.message, repo: `${owner}/${repo}`, prNumber }, null, 2));
        log('ERROR', '[github-review] 422 debug payload saved to:', debugPath);
      } catch (dumpErr) { log('ERROR', '[github-review] Failed to save 422 debug payload:', dumpErr.message); }
    }
    return { error: err.message };
  } finally {
    try { fs.unlinkSync(tmpPath); } catch (e) { console.warn('[github-review] Failed to clean up temp review file:', e.message); }
  }
});

// Auto-fix with AI: send review comments to Hermes agent to create a fix PR
let currentUserLogin = null; // Cache for the session

ipcMain.handle('auto-fix-with-ai', async (event, { prNumber, comments, reviewBody, repo: repoKey }) => {
  prNumber = safePrNumber(prNumber);
  if (!prNumber) return { error: 'Valid PR number is required' };
  let owner, repo;
  if (repoKey && repoKey.includes('/')) {
    [owner, repo] = repoKey.split('/');
  } else {
    owner = appConfig.repoOwner;
    repo = appConfig.repoName;
  }
  if (!owner || !repo) {
    return { error: 'repoOwner and repoName must be configured in config.json' };
  }

  try {
    // Get PR details
    const prJson = await execPromise(
      `gh api "repos/${owner}/${repo}/pulls/${prNumber}"`
    );
    const pr = JSON.parse(prJson);
    const prAuthor = pr.user.login;
    const headBranch = pr.head.ref;
    const baseBranch = pr.base.ref;
    const assignees = (pr.assignees || []).map(a => a.login);
    const requestedReviewers = (pr.requested_reviewers || []).map(r => r.login);

    // Get current user (the reviewer) to exclude from notifications
    if (!currentUserLogin) {
      currentUserLogin = await execPromise('gh api user --jq .login');
    }

    // Collect owner + assignees (not requested reviewers — they were just asked to review)
    const allParticipants = new Set([prAuthor, ...assignees]);
    allParticipants.delete(currentUserLogin);
    const participants = [...allParticipants];

    // Build comment summary for the prompt
    const commentLines = (comments || [])
      .filter(c => c.text && c.file)
      .map((c, i) => `${i + 1}. **${c.file}${c.line ? ':' + c.line : ''}**: ${c.text}`);
    const commentSummary = commentLines.length > 0
      ? commentLines.join('\n')
      : '(No inline comments)';

    const bodySummary = reviewBody ? `\n\nReview body:\n${reviewBody}` : '';

    // Worktree path in app data directory (avoids polluting main repo)
    const worktreePath = path.join(app.getPath('userData'), 'worktrees', `pr-${prNumber}`);
    const repoPath = getLocalRepoPath(repoKey);

    // Build the prompt for Hermes
    const prompt = `You are an AI code reviewer and fixer. A code review was submitted for PR #${prNumber} in ${owner}/${repo} requesting changes. Your job is to create a PR with fixes.

**Repository**: ${owner}/${repo}
**Original PR**: #${prNumber}
**PR Author**: ${prAuthor}
**Head Branch**: ${headBranch}
**Base Branch**: ${baseBranch}

**Checkout**: ${repoPath}
${repoWritePolicyLines(repoPath).map(l => '\n' + l).join('')}

**Review Comments**:
${commentSummary}${bodySummary}

**Instructions**:
1. Fetch the repository: \`cd <repo-path> && git fetch origin\`
2. Create a worktree for your changes: \`git worktree add ../auto-fix/pr-${prNumber} origin/${headBranch}\`
3. Change into the worktree: \`cd ../auto-fix/pr-${prNumber}\`
4. Read each file mentioned in the review comments and make the necessary code changes to address each comment
5. When searching or locating files/code, ALWAYS prefer \`fd\` over \`find\` and \`rg\` over \`grep\` — they are installed and far faster.
6. If an AGENTS.md file exists in the repo, follow its guidelines for code changes
7. Commit your changes with a clear message like "fix: address review comments for PR #${prNumber}"
8. Push the branch: \`git push origin HEAD:auto-fix/pr-${prNumber}\`
9. Create a PR targeting the original branch: \`gh pr create --base ${headBranch} --title "Auto-fix: Review comments for PR #${prNumber}" --body "Addresses review comments from PR #${prNumber}.\\\\n\\\\nReview comments addressed:\\\\n${commentSummary.replace(/\"/g, '\\\\\"')}"\`
10. Add reviewers and assignees: \`gh pr edit --add-reviewer ${participants.join(',')} --add-assignee ${participants.join(',')}\`
11. After creating the PR, add a comment on the original PR #${prNumber} mentioning the fix PR: \`gh pr comment ${prNumber} --body "🤖 I've created an auto-fix PR addressing the review comments: <link to new PR>"\`
12. Clean up the worktree when done: \`cd <repo-path> && git worktree remove ../auto-fix/pr-${prNumber}\`

IMPORTANT: Return ONLY the new PR URL as the last line of your output, in the format: PR_URL: https://github.com/${owner}/${repo}/pull/<number>`;

    log('INFO', '[auto-fix] Starting auto-fix for PR #' + prNumber + ' in ' + owner + '/' + repo);

    // Run hermes chat with the prompt using execFile to avoid shell escaping issues
    const { execFile } = require('child_process');
    const stdout = await new Promise((resolve, reject) => {
      execFile(appConfig.aiCommand, ['chat', '-p', appConfig.hermesProfile || 'wt', '--yolo', '-q', prompt], { timeout: 600000 }, (err, out) => {
        if (err) reject(err); else resolve(out);
      });
    });

    log('INFO', '[auto-fix] Hermes response:', stdout.substring(0, 200));

    // Extract PR URL from response
    const prUrlMatch = stdout.match(/PR_URL:\s*(https:\/\/[^\s]+)/i);
    const prUrl = prUrlMatch ? prUrlMatch[1] : null;

    // Try to extract PR number from URL
    const prNumMatch = prUrl ? prUrl.match(/\/pull\/(\d+)/) : null;
    const newPrNumber = prNumMatch ? prNumMatch[1] : null;

    if (prUrl) {
      log('INFO', '[auto-fix] Success! Fix PR created:', prUrl, 'PR#', newPrNumber);
      return { success: true, prUrl, prNumber: newPrNumber };
    }

    // If no PR_URL found, try to find any GitHub PR URL in output
    const anyPrUrl = stdout.match(/https:\/\/github\.com\/[^\s]+\/pull\/\d+/);
    if (anyPrUrl) {
      const num = anyPrUrl[0].match(/\/pull\/(\d+)/);
      return { success: true, prUrl: anyPrUrl[0], prNumber: num ? num[1] : null };
    }

    log('ERROR', '[auto-fix] Agent did not return a PR URL. Output:', stdout.substring(0, 500));
    return { success: false, error: 'Agent did not return a PR URL. Output: ' + stdout.substring(0, 500) };
  } catch (err) {
    log('ERROR', '[auto-fix] Failed:', err.message);
    return { error: err.message };
  } finally {
    // Always clean up the worktree, even if hermes failed
    if (worktreePath) {
      try {
        fs.rmSync(worktreePath, { recursive: true, force: true });
        log('INFO', '[auto-fix] Cleaned up worktree:', worktreePath);
      } catch (cleanErr) {
        log('ERROR', '[auto-fix] Failed to clean up worktree:', cleanErr.message);
      }
    }
  }
});

// ===================== VOICE COMMAND HANDLER =====================

// Find Hermes venv Python
function findHermesPython() {
  const hermesHome = path.join(app.getPath('home'), '.hermes', 'hermes-agent', 'venv', 'bin', 'python');
  if (fs.existsSync(hermesHome)) return hermesHome;
  // Fallback: system python3
  return 'python3';
}

const sttScriptPath = path.join(__dirname, 'stt-transcribe.py');

ipcMain.handle('process-voice-command', async (event, { audioBase64, context }) => {
  const { prNumber, files, comments, reviewBody } = context || {};

  let audioPath = null;
  try {
    // Step 1: Save audio to temp file
    const audioBuffer = Buffer.from(audioBase64, 'base64');
    const ext = '.webm';
    audioPath = path.join(app.getPath('temp'), `voice-recording-${Date.now()}${ext}`);
    fs.writeFileSync(audioPath, audioBuffer);
    console.log('[voice] Audio saved:', audioPath, `(${audioBuffer.length} bytes)`);

    // Step 2: Transcribe using Hermes venv's faster-whisper
    const pythonBin = findHermesPython();
    console.log('[voice] Using Python:', pythonBin);

    const transcript = await execPromise(
      `${pythonBin} ${sttScriptPath} ${audioPath}`,
      { maxBuffer: 10 * 1024 * 1024, timeout: 30000 }
    );

    const trimmedTranscript = transcript.trim();
    if (!trimmedTranscript) {
      return { error: 'No speech detected in audio' };
    }
    console.log('[voice] Transcript:', trimmedTranscript);

    // Step 3: Send transcription to Hermes for interpretation
    const fileList = (files || []).map(f => `  - ${f.name} (${f.lines || '?'} lines)`).join('\n');
    const commentList = (comments || []).map((c, i) =>
      `  ${i + 1}. [${c.level || 'line'}] ${c.file}${c.line ? ':' + c.line : ''} — "${c.text}"`
    ).join('\n');

    const prompt = `You are a voice-controlled code review assistant. The user is reviewing a pull request and speaking commands naturally. Interpret their spoken instruction and return JSON actions.

**Current Context:**
- PR Number: ${prNumber || 'none loaded'}
- Files in diff:
${fileList || '  (no files loaded)'}
- Existing comments:
${commentList || '  (no comments yet)'}
- Review body so far: "${reviewBody || ''}"

**User said:** "${trimmedTranscript}"

**Available actions (return ONE or MORE as a JSON array):**

1. Add a line-level comment:
   {"action":"line_comment","file":"path/to/file","line":42,"side":"RIGHT","text":"comment text"}

2. Add a file-level comment:
   {"action":"file_comment","file":"path/to/file","text":"comment text"}

3. Add/update the PR-level review body:
   {"action":"review_body","text":"review summary text"}

4. Approve the PR:
   {"action":"approve"}

5. Request changes:
   {"action":"request_changes"}

6. Submit review as comment only:
   {"action":"submit_comment"}

7. Ask the developer a question (tagged @ask):
   {"action":"ask","file":"path/to/file","line":42,"text":"question about the code"}

8. Just a message to show the user (no UI action):
   {"action":"message","text":"your response message"}

9. Open the before/after image comparison slideshow for the current PR:
   {"action":"open_compare"}

**Rules:**
- The user may give MULTIPLE commands in one sentence. Return ALL actions as a JSON array.
- Example: "approve this PR and add a comment on line 10 of main.js saying looks good" should return TWO actions.
- If the user mentions a specific file, use the closest matching filename from the file list.
- If the user mentions a line number, use that exact line number.
- If the user says "approve" or "looks good", use {"action":"approve"}.
- If the user says "request changes" or "needs changes", use {"action":"request_changes"}.
- If the user asks "why" or "how" about code, use the "ask" action.
- If the user dictates a comment, use "line_comment" or "file_comment".
- If the user says "set review body to..." or "my review is...", use "review_body".
- If the user says "submit" or "submit as comment", use "submit_comment".
- If the user says "show before and after" or "compare images" or "open the comparison", use "open_compare".
- For anything else, use "message" to respond.

Return a JSON array of actions. If only one action, still return it as an array: [{"action":"approve"}].
Do not wrap in markdown code fences. Return ONLY the JSON.`;

    console.log('[voice] Sending to Hermes for interpretation...');
    const stdout = await execPromise(
      `hermes chat -p ${appConfig.hermesProfile || 'wt'} ${JSON.stringify(prompt)} --model anthropic/claude-sonnet-4 -Q`,
      { maxBuffer: 10 * 1024 * 1024, timeout: 60000 }
    );

    const response = stdout.trim();
    console.log('[voice] Response:', response.substring(0, 300));

    // Step 4: Parse JSON response — expect array of actions
    try {
      const cleaned = response.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      const parsed = JSON.parse(cleaned);
      // Normalize: if single object, wrap in array
      const actions = Array.isArray(parsed) ? parsed : [parsed];
      return { success: true, actions };
    } catch (parseErr) {
      // Not JSON — treat as a message
      return { success: true, actions: [{ action: 'message', text: response }] };
    }
  } catch (err) {
    console.error('[voice] Failed:', err.message);
    return { error: err.message };
  } finally {
    // Always clean up temp audio file
    if (audioPath) {
      try { fs.unlinkSync(audioPath); } catch (e) { console.warn('[voice] Failed to clean up temp audio file:', e.message); }
    }
  }
});

ipcMain.handle('export-markdown', async (event, { markdown, defaultName }) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showSaveDialog(win, {
    title: 'Export Review as Markdown',
    defaultPath: defaultName || 'review.md',
    filters: [{ name: 'Markdown', extensions: ['md'] }]
  });
  if (!result.canceled && result.filePath) {
    fs.writeFileSync(result.filePath, markdown);
    return result.filePath;
  }
  return null;
});

ipcMain.handle('export-json', async (event, { json, defaultName }) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showSaveDialog(win, {
    title: 'Export Review as JSON',
    defaultPath: defaultName || 'review.json',
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (!result.canceled && result.filePath) {
    fs.writeFileSync(result.filePath, json);
    return result.filePath;
  }
  return null;
});

// Download GitHub-attached images to local temp files (for authenticated access)
ipcMain.handle('download-github-images', async (event, { prBody }) => {
  if (!prBody) return { prBody: '' };
  
  // Find all github.com/user-attachments/assets URLs
  const urlRegex = /https:\/\/github\.com\/user-attachments\/assets\/[a-f0-9-]+/g;
  const urls = [...new Set(prBody.match(urlRegex) || [])];
  
  if (urls.length === 0) return { prBody };
  
  let modifiedBody = prBody;
  
  const downloadedPaths = [];
  for (const url of urls) {
    let localPath = null;
    try {
      const ext = '.png';
      localPath = path.join(app.getPath('temp'), `pr-img-${Date.now()}${ext}`);
      
      // Download using gh api with authentication
      const token = await execPromise('gh auth token');
      const response = await fetch(url, {
        headers: { 'Authorization': `token ${token}` }
      });
      
      if (response.ok) {
        const buffer = Buffer.from(await response.arrayBuffer());
        fs.writeFileSync(localPath, buffer);
        downloadedPaths.push(localPath);
        // Replace URL with local file path
        modifiedBody = modifiedBody.split(url).join(`file://${localPath}`);
        localPath = null; // Don't cleanup - it's referenced in the body
      }
    } catch (err) {
      console.error('[image-download] Failed:', url, err.message);
    } finally {
      // Cleanup temp file if download failed and file was created
      if (localPath) {
        try { fs.unlinkSync(localPath); } catch (e) { console.warn('[image-download] Failed to clean up temp file:', e.message); }
      }
    }
  }
  
  return { prBody: modifiedBody };
});

// Get commits for a PR
ipcMain.handle('get-pr-commits', async (event, prNumber, baseSha) => {
  prNumber = safePrNumber(prNumber);
  if (!prNumber) return { commits: [], error: 'Invalid PR number' };
  const owner = appConfig.repoOwner || 'webtoolbox';
  const repo = appConfig.repoName || 'Website-Toolbox';
  try {
    const stdout = await execPromise(
      `gh api "repos/${owner}/${repo}/pulls/${prNumber}/commits?per_page=100"`
    );
    let commits = JSON.parse(stdout || '[]');

    // Filter to only show commits since last review (after baseSha)
    if (baseSha) {
      const baseIdx = commits.findIndex(c => c.sha.startsWith(baseSha));
      if (baseIdx >= 0) {
        commits = commits.slice(baseIdx + 1);
        log('INFO', `[get-pr-commits] Filtered to ${commits.length} commits since ${baseSha.substring(0,7)}`);
      }
    }

    return {
      commits: commits.map(c => ({
        sha: c.sha.substring(0, 7),
        fullSha: c.sha,
        message: c.commit.message.split('\n')[0],
        fullMessage: c.commit.message,
        author: c.commit.author.name,
        date: c.commit.author.date,
        url: c.html_url
      })),
      prUrl: `https://github.com/${owner}/${repo}/pull/${prNumber}`
    };
  } catch (err) {
    console.error('[commits] failed:', err.message);
    return { commits: [], error: err.message };
  }
});

// Get inline review comments for a PR
ipcMain.handle('get-review-comments', async (event, { prNumber, repo }) => {
  prNumber = safePrNumber(prNumber);
  if (!prNumber) return { comments: [], error: 'Invalid PR number' };
  let owner, repoName;
  if (repo && repo.includes('/')) {
    [owner, repoName] = repo.split('/');
  } else {
    owner = appConfig.repoOwner || 'webtoolbox';
    repoName = appConfig.repoName || 'Website-Toolbox';
  }

  try {
    let allComments = [];
    let page = 1;
    while (true) {
      const stdout = await execPromise(
        `gh api "repos/${owner}/${repoName}/pulls/${prNumber}/comments?per_page=100&page=${page}"`
      );
      const batch = JSON.parse(stdout || '[]');
      allComments = allComments.concat(batch);
      if (batch.length < 100) break;
      page++;
    }

    // Map to our format
    const comments = allComments.map(c => ({
      id: c.id,
      path: c.path,
      line: c.line,
      side: c.side, // LEFT or RIGHT
      body: c.body,
      author: c.user.login,
      authorAvatar: c.user.avatar_url,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
      diffHunk: c.diff_hunk,
      resolved: c.resolved || false,
      inReplyToId: c.in_reply_to_id,
      position: c.position,
      originalLine: c.original_line,
      originalPosition: c.original_position
    }));

    return { comments };
  } catch (err) {
    console.error('[review-comments] failed:', err.message);
    return { comments: [], error: err.message };
  }
});

// Get blame/annotation for a file to map lines to commits
ipcMain.handle('get-file-blame', async (event, { prNumber, filePath, repo }) => {
  prNumber = safePrNumber(prNumber);
  if (!prNumber) return { error: 'Invalid PR number' };
  const repoPath = getLocalRepoPath(repo);
  // Validate filePath: reject shell metacharacters (including double-quote)
  if (!filePath || /[;&|`$(){}!<>"\n]/.test(filePath)) {
    return { error: 'Invalid file path' };
  }
  try {
    const owner = (repo && repo.includes('/')) ? repo.split('/')[0] : (appConfig.repoOwner || 'webtoolbox');
    const repoName = (repo && repo.includes('/')) ? repo.split('/')[1] : (appConfig.repoName || 'Website-Toolbox');
    const headSha = await execPromise(
      `gh pr view ${prNumber} --repo ${owner}/${repoName} --json headRefOid --jq '.headRefOid'`
    );
    const stdout = await execPromise(
      `git blame --porcelain ${headSha} -- "${filePath}"`,
      { cwd: repoPath }
    );
    // Parse porcelain blame output
    const blameMap = {};
    const lines = stdout.split('\n');
    let currentSha = null;
    let lineNum = 0;
    for (const line of lines) {
      if (/^[0-9a-f]{40}/.test(line)) {
        currentSha = line.substring(0, 7);
      }
      if (line.startsWith('\t')) {
        lineNum++;
        blameMap[lineNum] = currentSha;
      }
    }
    return blameMap;
  } catch (err) {
    console.error('[blame] failed:', err.message);
    return {};
  }
});

// Collaborators cache (session-level, per-repo)
let collaboratorsCache = {};

// Fetch the body of a named Perl subroutine or JS function from the repo at a
// given SHA, for the hover-preview popover in the diff view.
// ── Cross-codebase function/sub preview resolution ─────────────────────────────
// git grep / git show results are cached so repeated hovers over the same symbol
// (or over symbols in the same file) resolve instantly without re-running git.

const gitGrepCache = new Map();      // `${repoPath}|${tree}|${pattern}|F/E` -> string[] (file paths)
const fileContentCache = new Map();  // `${repoPath}|${tree}|${file}` -> content string | null

function runGitCapture(repoPath, args) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: repoPath, timeout: 30000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      resolve({ ok: !err, stdout: stdout || '' });
    });
  });
}

// `git grep -l <tree>` prefixes each line with `<tree>:`; strip it to get the path.
function stripTreePrefix(line, tree) {
  if (tree && line.startsWith(tree + ':')) return line.slice(tree.length + 1);
  const m = line.match(/^[0-9a-f]{7,40}:(.*)$/);
  return m ? m[1] : line;
}

function isSourceFile(p) {
  return /\.(pm|pl|cgi|t|psgi|plx|fcgi|js|jsx|ts|tsx|mjs|cjs)$/i.test(p);
}

async function grepFilePaths(repoPath, tree, pattern, fixed = false) {
  const key = `${repoPath}|${tree}|${pattern}|${fixed ? 'F' : 'E'}`;
  if (gitGrepCache.has(key)) return gitGrepCache.get(key);
  const args = ['grep', '-l', '--no-color'];
  if (fixed) args.push('-F', '-e', pattern);
  else args.push('-E', '-e', pattern);
  args.push(tree, '--');
  const r = await runGitCapture(repoPath, args);
  let paths = [];
  if (r.ok) {
    paths = r.stdout.split('\n').map(s => s.trim()).filter(Boolean)
      .map(s => stripTreePrefix(s, tree))
      .filter(isSourceFile);
  }
  gitGrepCache.set(key, paths);
  return paths;
}

async function readFileAtTree(repoPath, tree, file) {
  const key = `${repoPath}|${tree}|${file}`;
  if (fileContentCache.has(key)) return fileContentCache.get(key);
  const args = ['show', `${tree}:${file}`];
  const r = await runGitCapture(repoPath, args);
  const content = r.ok && r.stdout ? r.stdout : null;
  fileContentCache.set(key, content);
  return content;
}

function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// A grep pattern that only matches DEFINITION lines (so call sites like
// `Module::sub(...)` don't match). JS pattern keeps to the common declaration
// forms (function decl, assignment, arrow, and object/class method shorthand);
// extractFunctionBody confirms and does the real extraction.
//
// IMPORTANT: git grep -E uses POSIX extended regex, which has NO `\s` or `\b`
// shorthand and NO non-capturing `(?:...)`. Using those makes `git grep` fail
// with "Invalid preceding regular expression" and the search silently returns
// nothing (which breaks preview for functions added in the PR, among others).
// So these patterns use POSIX-only constructs: `[[:space:]]` for whitespace and
// explicit word-boundary alternatives `(^|[^[:alnum:]_])` / `([^[:alnum:]_]|$)`.
function defGrepPattern(lang, funcName) {
  const n = escapeRegex(funcName);
  if (lang === 'perl') return `^[[:space:]]*sub[[:space:]]+${n}([^[:alnum:]_]|$)`;
  return `function[[:space:]]+${n}([^[:alnum:]_]|$)|(^|[^[:alnum:]_])${n}[[:space:]]*[:=][[:space:]]*(async[[:space:]]*)?(function|\\([^)]*\\)[[:space:]]*=>)|(^|[^[:alnum:]_])${n}[[:space:]]*\\([^)]*\\)[[:space:]]*\\{`;
}

// Extract parent class/module names a package inherits from, by reading its
// `our @ISA = qw(...)`, `use base qw(...)`, or `extends '...'` declarations.
function getParentPackages(content) {
  if (!content) return [];
  const parents = [];
  const addMatches = (re) => {
    let m;
    while ((m = re.exec(content)) !== null) {
      const s = m[1] || '';
      for (const p of s.matchAll(/[A-Za-z_]\w*(?:::\w+)+/g)) parents.push(p[0]);
    }
  };
  addMatches(/our\s+@ISA\s*=\s*\(?\s*qw\s*\(([^)]*)\)/g);
  addMatches(/use\s+base\s+\(?\s*qw\s*\(([^)]*)\)/g);
  addMatches(/\bextends\s+['"]([A-Za-z_]\w*(?:::\w+)+)['"]/g);
  return parents;
}

// Search a class's own package file(s) for funcName, walking the inheritance
// chain (parents via @ISA / use base / extends). Returns { code, file } or null.
async function findInClass(repoPath, tree, module, funcName, seen) {
  if (seen.has(module)) return null;
  seen.add(module);
  const pkgFiles = await grepFilePaths(repoPath, tree, `package ${module};`, true);
  for (const f of pkgFiles) {
    const content = await readFileAtTree(repoPath, tree, f);
    if (!content) continue;
    const body = extractFunctionBody(content, funcName);
    if (body) return { code: body, file: f };
    // Not defined here; search the parents this class inherits from.
    for (const parent of getParentPackages(content)) {
      const found = await findInClass(repoPath, tree, parent, funcName, seen);
      if (found) return found;
    }
  }
  return null;
}

// Resolve the definition of funcName across the repo. Tries each tree in order
// (PR head first, then master as a fallback). For a qualified Perl call the
// module's package file is searched first (following inheritance), so the
// correct sub wins; otherwise it greps the whole codebase and prefers the
// caller's own file. Returns { code, file, tree } or null.
async function resolveFunctionPreview(repoPath, trees, filePath, funcName, lang, module) {
  for (const tree of trees) {
    // 1) Qualified Perl call: locate the package file, look for the sub there.
    if (module) {
      const found = await findInClass(repoPath, tree, module, funcName, new Set());
      if (found) return { code: found.code, file: found.file, tree };
    }
    // 2) Codebase-wide search; prefer the caller's own file, then first match.
    const candidates = await grepFilePaths(repoPath, tree, defGrepPattern(lang, funcName));
    const ordered = candidates.slice().sort(
      (a, b) => (a === filePath ? -1 : 0) - (b === filePath ? -1 : 0)
    );
    for (const f of ordered) {
      const content = await readFileAtTree(repoPath, tree, f);
      const body = content ? extractFunctionBody(content, funcName) : null;
      if (body) return { code: body, file: f, tree };
    }
  }
  return null;
}

ipcMain.handle('get-function-preview', async (event, { filePath, funcName, module, lang, sha, repo }) => {
  if (!filePath || !funcName) return { error: 'Missing filePath or funcName' };
  // Validate filePath: reject shell metacharacters (including double-quote)
  if (/[;&|`$(){}!<>"\n]/.test(filePath)) return { error: 'Invalid file path' };
  const repoPath = getLocalRepoPath(repo);
  const cleanSha = String(sha || '').replace(/[^0-9a-f]/gi, '');
  // funcName must be a valid identifier to prevent regex injection into git grep.
  if (!/^[A-Za-z_][\w$]*$/.test(String(funcName))) return { error: 'Invalid function name' };
  const cleanLang = lang === 'perl' ? 'perl' : 'js';
  const cleanModule = String(module || '').replace(/[^A-Za-z0-9_:]/g, '');
  const trees = cleanSha ? [cleanSha, 'master'] : ['master'];
  try {
    const found = await resolveFunctionPreview(repoPath, trees, filePath, funcName, cleanLang, cleanModule);
    if (found) return { code: found.code, file: found.file };
    return { error: `Could not find ${funcName}` };
  } catch (err) {
    return { error: err.message };
  }
});

// Extract the source of a named Perl sub or JS function from file content.
// Returns the full definition including its signature and body (brace-balanced),
// or null if not found.
function extractFunctionBody(content, funcName) {
  if (!content) return null;
  const lines = content.split('\n');
  const nameRe = new RegExp(`\\bsub\\s+${funcName}\\b`);
  const jsFnRe = new RegExp(`(?:function\\s+|^\\s*${funcName}\\s*=\\s*(?:async\\s*)?function|\\b${funcName}\\s*(?::\\s*function|\\s*=\\s*\\([^)]*\\)\\s*=>|\\s*\\([^)]*\\)\\s*\\{))`);
  const isPerl = nameRe.test(content) || /\.(pm|pl|cgi|t|psgi)$/i.test(lines[0] || '') ? true : false;

  // Find the definition line
  let startLine = -1;
  const perlMatch = new RegExp(`^(\\s*sub\\s+${funcName}\\b)`);
  const jsMatch = new RegExp(`^(\\s*(?:async\\s+)?function\\s+${funcName}\\b)`);
  const jsAssignMatch = new RegExp(`^(\\s*${funcName}\\s*=\\s*(?:async\\s*)?(?:function|\\())`);
  const jsArrowMatch = new RegExp(`^(\\s*(?:const|let|var)\\s+${funcName}\\s*=\\s*(?:async\\s*)?\\([^)]*\\)\\s*=>)`);
  const jsMethodMatch = new RegExp(`^(\\s*${funcName}\\s*\\([^)]*\\)\\s*\\{)`);
  // Object-method definition: `name: function() {` / `name: async function() {`.
  const jsObjMethodMatch = new RegExp(`^(\\s*${funcName}\\s*:\\s*(?:async\\s*)?function\\s*\\()`);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (perlMatch.test(line) || jsMatch.test(line) || jsAssignMatch.test(line) ||
        jsArrowMatch.test(line) || jsMethodMatch.test(line) || jsObjMethodMatch.test(line)) {
      startLine = i;
      break;
    }
  }
  if (startLine === -1) return null;

  // Determine the opening brace position on the start line
  let braceIdx = -1;
  const open = lines[startLine].indexOf('{');
  if (open !== -1) {
    braceIdx = open;
  } else {
    // Arrow function may not have a brace on the same line; find the next brace
    for (let j = startLine; j < lines.length; j++) {
      const o = lines[j].indexOf('{');
      if (o !== -1) { braceIdx = o; break; }
    }
  }
  if (braceIdx === -1) return null;

  // Collect from the start line, counting braces to find the matching close
  let depth = 0;
  const result = [];
  let inSingle = false, inDouble = false, inLineComment = false;
  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i];
    let out = '';
    // Brace-balance, skipping braces inside strings/comments
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (inLineComment) { out += ch; continue; }
      if (inSingle) { out += ch; if (ch === "'") { inSingle = false; if (line[c-1] !== '\\') { /* escape handled below */ } } continue; }
      if (inDouble) { out += ch; if (ch === '"' && line[c-1] !== '\\') inDouble = false; continue; }
      if (ch === "'") { inSingle = true; out += ch; continue; }
      if (ch === '"') { inDouble = true; out += ch; continue; }
      if (ch === '#') { inLineComment = true; out += ch; continue; }
      if (ch === '{') { depth++; out += ch; continue; }
      if (ch === '}') { depth--; out += ch; if (depth === 0) { result.push(out); return result.join('\n'); } continue; }
      out += ch;
    }
    result.push(out);
    inLineComment = false;
  }
  return result.join('\n');
}

ipcMain.handle('get-collaborators', async (event, repoKey) => {
  const cacheKey = repoKey || 'default';
  if (collaboratorsCache[cacheKey]) return collaboratorsCache[cacheKey];

  let owner, repo;
  if (repoKey && repoKey.includes('/')) {
    [owner, repo] = repoKey.split('/');
  } else {
    owner = appConfig.repoOwner;
    repo = appConfig.repoName;
  }
  if (!owner || !repo) return [];

  try {
    const stdout = await execPromise(
      `gh api "repos/${owner}/${repo}/collaborators?per_page=100"`
    );
    const collabs = JSON.parse(stdout || '[]');
    collaboratorsCache[cacheKey] = collabs.map(c => ({
      login: c.login,
      avatar_url: c.avatar_url
    }));
    return collaboratorsCache[cacheKey];
  } catch (err) {
    console.error('[collaborators] fetch failed:', err.message);
    return [];
  }
});

ipcMain.handle('get-config', async () => ({
  chatId: aiChatId,
  prNumber: cliPrNumber,
  aiTagPrefix: appConfig.aiTagPrefix || '@Hermes',
  aiCommand: appConfig.aiCommand,
  hermesProfile: appConfig.hermesProfile || 'wt',
  prFilter: appConfig.prFilter || {},
  repoOwner: appConfig.repoOwner || '',
  repoName: appConfig.repoName || '',
  repoPath: appConfig.repoPath || '',
  editorCommand: appConfig.editorCommand || 'code',
  contextLines: appConfig.contextLines || 5,
  imageUploadEnabled: (appConfig.imageUpload || {}).enabled || false,
  imageUpload: appConfig.imageUpload || {},
  diff: appConfig.diff || {},
  cleanup: appConfig.cleanup || {},
  rules: appConfig.rules || { enabled: false },
  autoFix: appConfig.autoFix || { enabled: false }
}));

ipcMain.handle('open-external', async (event, url) => {
  try {
    if (url && (url.startsWith('https://') || url.startsWith('http://'))) {
      await shell.openExternal(url);
      return { success: true };
    }
    return { error: 'Invalid URL' };
  } catch (err) {
    log('ERROR', '[open-external] failed:', err.message);
    return { error: err.message };
  }
});

ipcMain.handle('save-preferences', async (event, prefs) => {
  try {
    // Deep merge into appConfig
    if (prefs.repoOwner !== undefined) appConfig.repoOwner = prefs.repoOwner;
    if (prefs.repoName !== undefined) appConfig.repoName = prefs.repoName;
    if (prefs.repoPath !== undefined) appConfig.repoPath = prefs.repoPath;
    if (prefs.aiCommand !== undefined) appConfig.aiCommand = prefs.aiCommand;
    if (prefs.aiTagPrefix !== undefined) appConfig.aiTagPrefix = prefs.aiTagPrefix;
    if (prefs.hermesProfile !== undefined) appConfig.hermesProfile = prefs.hermesProfile;
    if (prefs.editorCommand !== undefined) appConfig.editorCommand = prefs.editorCommand;
    if (prefs.contextLines !== undefined) appConfig.contextLines = prefs.contextLines;
    if (prefs.diff !== undefined) appConfig.diff = { ...(appConfig.diff || {}), ...prefs.diff };
    if (prefs.imageUpload !== undefined) appConfig.imageUpload = { ...(appConfig.imageUpload || {}), ...prefs.imageUpload };
    if (prefs.cleanup !== undefined) appConfig.cleanup = { ...(appConfig.cleanup || {}), ...prefs.cleanup };
    if (prefs.rules !== undefined) appConfig.rules = { ...(appConfig.rules || {}), ...prefs.rules };
    if (prefs.prFilter !== undefined) appConfig.prFilter = { ...(appConfig.prFilter || {}), ...prefs.prFilter };

    // Save to private config file
    const privateDir = path.join(app.getPath('home'), '.config', 'pr-reviewer');
    const privateConfigPath = path.join(privateDir, 'config.json');
    fs.mkdirSync(privateDir, { recursive: true });
    atomicWriteFileSync(privateConfigPath, JSON.stringify(appConfig, null, 2));
    return { success: true };
  } catch (err) {
    console.error('[preferences] save failed:', err.message);
    return { error: err.message };
  }
});

// ===================== BINARY CHECKS =====================

// Check if a command is available on PATH
function checkCommand(cmd) {
  return new Promise((resolve) => {
    const which = process.platform === 'win32' ? 'where' : 'which';
    exec(`${which} ${cmd}`, { timeout: 5000 }, (err) => {
      resolve(!err);
    });
  });
}

// Check gh and AI agent availability
ipcMain.handle('check-binaries', async () => {
  const ghAvailable = await checkCommand('gh');

  // Popular AI agents to check
  const aiAgents = [
    { id: 'hermes', name: 'Hermes', command: 'hermes', tagPrefix: '@Hermes' },
    { id: 'claude', name: 'Claude Code', command: 'claude', tagPrefix: '@Claude' },
    { id: 'cursor', name: 'Cursor', command: 'cursor', tagPrefix: '@Cursor' },
    { id: 'copilot', name: 'GitHub Copilot CLI', command: 'copilot', tagPrefix: '@Copilot' },
    { id: 'aider', name: 'Aider', command: 'aider', tagPrefix: '@Aider' },
    { id: 'codex', name: 'Codex CLI', command: 'codex', tagPrefix: '@Codex' },
  ];

  const availableAgents = [];
  for (const agent of aiAgents) {
    const available = await checkCommand(agent.command);
    if (available) {
      availableAgents.push({ ...agent, available: true });
    }
  }

  return { ghAvailable, availableAgents };
});

// Auto-detect and set AI agent if not configured yet
ipcMain.handle('auto-detect-agent', async () => {
  // If agent is already configured, skip
  if (appConfig.aiCommand && appConfig.aiCommand.trim()) {
    return { detected: false, agent: appConfig.aiCommand };
  }

  const aiAgents = [
    { command: 'hermes', tagPrefix: '@Hermes' },
    { command: 'claude', tagPrefix: '@Claude' },
    { command: 'cursor', tagPrefix: '@Cursor' },
    { command: 'copilot', tagPrefix: '@Copilot' },
    { command: 'aider', tagPrefix: '@Aider' },
    { command: 'codex', tagPrefix: '@Codex' },
  ];

  for (const agent of aiAgents) {
    const available = await checkCommand(agent.command);
    if (available) {
      appConfig.aiCommand = agent.command;
      if (!appConfig.aiTagPrefix || appConfig.aiTagPrefix === '@Hermes') {
        appConfig.aiTagPrefix = agent.tagPrefix;
      }
      // Save config
      try {
        const privateDir = path.join(app.getPath('home'), '.config', 'pr-reviewer');
        const privateConfigPath = path.join(privateDir, 'config.json');
        fs.mkdirSync(privateDir, { recursive: true });
        atomicWriteFileSync(privateConfigPath, JSON.stringify(appConfig, null, 2));
      } catch (err) { console.error('[autoDetectAgent] Failed to save detected agent config:', err.message); }
      return { detected: true, agent: agent.command };
    }
  }

  return { detected: false, agent: null };
});

// ===================== AUTO-UPDATE =====================

let autoUpdateInterval = null;
let lastUpdateCheck = 0;
let pendingUpdate = false;
let appFocused = true;

// Track app focus state
app.on('browser-window-focus', () => { appFocused = true; });
app.on('browser-window-blur', () => {
  // Only set unfocused if no windows are focused
  setTimeout(() => {
    const allWindows = BrowserWindow.getAllWindows();
    appFocused = allWindows.some(w => w.isFocused());
  }, 500);
});

// Apply pending update when app loses focus
function applyPendingUpdate() {
  if (!pendingUpdate || appFocused) return;
  pendingUpdate = false;
  console.log('[auto-update] App is idle, applying update...');
  const repoDir = app.getAppPath();
  exec('git pull origin main', { cwd: repoDir, timeout: 30000 }, (pullErr) => {
    if (pullErr) { console.error('[auto-update] pull failed:', pullErr.message); return; }
    exec('npm install', { cwd: repoDir, timeout: 120000 }, (installErr) => {
      if (installErr) { console.error('[auto-update] npm install failed:', installErr.message); return; }
      exec('npm run build', { cwd: repoDir, timeout: 300000 }, (buildErr) => {
        if (buildErr) { console.error('[auto-update] build failed:', buildErr.message); return; }
        console.log('[auto-update] Update complete! Restarting...');
        updateLastCheckTime();
        app.relaunch();
        app.exit(0);
      });
    });
  });
}

// Check for updates (fetch + compare, but don't install yet)
async function checkForUpdates() {
  try {
    const repoDir = app.getAppPath();
    const privateConfigPath = path.join(app.getPath('home'), '.config', 'pr-reviewer', 'config.json');

    // Check if auto-update is enabled
    let autoUpdateEnabled = true;
    try {
      const raw = fs.readFileSync(privateConfigPath, 'utf8');
      const parsed = JSON.parse(raw);
      autoUpdateEnabled = parsed.autoUpdate !== false;
    } catch (err) { console.warn('[checkForUpdates] Could not read auto-update setting (using default):', err.message); }

    if (!autoUpdateEnabled) return;

    // Check if more than 1 day since last check
    const ONE_DAY = 24 * 60 * 60 * 1000;
    try {
      const raw = fs.readFileSync(privateConfigPath, 'utf8');
      const parsed = JSON.parse(raw);
      lastUpdateCheck = parsed.lastUpdateCheck || 0;
    } catch (err) { console.warn('[checkForUpdates] Could not read last update check time:', err.message); }

    if (lastUpdateCheck && (Date.now() - lastUpdateCheck) < ONE_DAY) {
      return;
    }

    console.log('[auto-update] Checking for updates...');

    exec('git fetch origin main', { cwd: repoDir, timeout: 30000 }, (fetchErr) => {
      if (fetchErr) { console.error('[auto-update] fetch failed:', fetchErr.message); return; }

      exec('git rev-parse HEAD', { cwd: repoDir, encoding: 'utf8' }, (localErr, localSha) => {
        if (localErr) return;
        exec('git rev-parse origin/main', { cwd: repoDir, encoding: 'utf8' }, (remoteErr, remoteSha) => {
          if (remoteErr) return;
          updateLastCheckTime();

          if (localSha.trim() === remoteSha.trim()) {
            console.log('[auto-update] Already up to date');
            return;
          }

          console.log('[auto-update] Update available, waiting for idle...');
          pendingUpdate = true;
          applyPendingUpdate();
        });
      });
    });
  } catch (err) {
    console.error('[auto-update] error:', err.message);
  }
}

function updateLastCheckTime() {
  lastUpdateCheck = Date.now();
  try {
    const privateDir = path.join(app.getPath('home'), '.config', 'pr-reviewer');
    const privateConfigPath = path.join(privateDir, 'config.json');
    let config = {};
    try {
      const raw = fs.readFileSync(privateConfigPath, 'utf8');
      config = JSON.parse(raw);
    } catch (err) { console.warn('[updateLastCheckTime] Could not read existing config (may be first run):', err.message); }
    config.lastUpdateCheck = lastUpdateCheck;
    fs.mkdirSync(privateDir, { recursive: true });
    atomicWriteFileSync(privateConfigPath, JSON.stringify(config, null, 2));
  } catch (err) { console.error('[updateLastCheckTime] Failed to save last update check time:', err.message); }
}

// Start auto-update check interval (every 6 hours)
function startAutoUpdate() {
  if (autoUpdateInterval) clearInterval(autoUpdateInterval);
  // Check immediately on startup
  checkForUpdates();
  // Then every 6 hours
  autoUpdateInterval = setInterval(checkForUpdates, 6 * 60 * 60 * 1000);
}

// Apply pending updates when app loses focus
app.on('browser-window-blur', () => {
  setTimeout(() => {
    if (!appFocused) applyPendingUpdate();
  }, 1000);
});

// IPC: manual update check
ipcMain.handle('check-update', async () => {
  try {
    const repoDir = app.getAppPath();
    const { stdout: localSha } = await new Promise((resolve, reject) => {
      exec('git rev-parse HEAD', { cwd: repoDir, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) reject(err); else resolve({ stdout, stderr });
      });
    });

    await new Promise((resolve, reject) => {
      exec('git fetch origin main', { cwd: repoDir, timeout: 30000 }, (err) => {
        if (err) reject(err); else resolve();
      });
    });

    const { stdout: remoteSha } = await new Promise((resolve, reject) => {
      exec('git rev-parse origin/main', { cwd: repoDir, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) reject(err); else resolve({ stdout, stderr });
      });
    });

    if (localSha.trim() === remoteSha.trim()) {
      return { upToDate: true };
    }

    // Get commit log between local and remote
    const { stdout: logOutput } = await new Promise((resolve, reject) => {
      exec(`git log HEAD..origin/main --oneline`, { cwd: repoDir, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) reject(err); else resolve({ stdout, stderr });
      });
    });

    return { upToDate: false, commits: logOutput.trim() };
  } catch (err) {
    return { error: err.message };
  }
});

// IPC: apply update
ipcMain.handle('apply-update', async () => {
  try {
    const repoDir = app.getAppPath();

    await new Promise((resolve, reject) => {
      exec('git pull origin main', { cwd: repoDir, timeout: 30000 }, (err) => {
        if (err) reject(err); else resolve();
      });
    });

    await new Promise((resolve, reject) => {
      exec('npm install', { cwd: repoDir, timeout: 120000 }, (err) => {
        if (err) reject(err); else resolve();
      });
    });

    await new Promise((resolve, reject) => {
      exec('npm run build', { cwd: repoDir, timeout: 300000 }, (err) => {
        if (err) reject(err); else resolve();
      });
    });

    updateLastCheckTime();

    // Restart the app
    app.relaunch();
    app.exit(0);
    // Note: code after app.exit() is unreachable
  } catch (err) {
    return { error: err.message };
  }
});

// IPC: toggle auto-update
ipcMain.handle('set-auto-update', async (event, enabled) => {
  try {
    const privateDir = path.join(app.getPath('home'), '.config', 'pr-reviewer');
    const privateConfigPath = path.join(privateDir, 'config.json');
    let config = {};
    try {
      const raw = fs.readFileSync(privateConfigPath, 'utf8');
      config = JSON.parse(raw);
    } catch (err) { console.warn('[set-auto-update] Could not read existing config (may be first run):', err.message); }
    config.autoUpdate = enabled;
    fs.mkdirSync(privateDir, { recursive: true });
    atomicWriteFileSync(privateConfigPath, JSON.stringify(config, null, 2));

    if (enabled) {
      startAutoUpdate();
    } else if (autoUpdateInterval) {
      clearInterval(autoUpdateInterval);
      autoUpdateInterval = null;
    }

    return { success: true };
  } catch (err) {
    return { error: err.message };
  }
});

// Start auto-update when app is ready
app.whenReady().then(() => {
  startAutoUpdate();
});

// Open file in editor at specific line
ipcMain.handle('open-file-in-editor', async (event, { filePath, line }) => {
  const editor = appConfig.editorCommand || 'code';
  const repoPath = appConfig.repoPath || '';
  const fullPath = repoPath ? path.join(repoPath, filePath) : filePath;

  console.log(`[editor] Opening ${fullPath} at line ${line} with ${editor}`);

  try {
    // VS Code: code -g file:line
    // Sublime: subl file:line
    // Most editors support file:line format
    const args = line ? ['-g', `${fullPath}:${line}`] : [fullPath];
    require('child_process').execFile(editor, args, (err) => {
      if (err) console.error('Failed to open editor:', err.message);
    });
    return { success: true };
  } catch (err) {
    return { error: err.message };
  }
});

// ===================== AGENT RULES PROPOSAL =====================

// Which repo's AGENTS.md / instructions the rule system reads and writes: the
// repo of the PR on screen, never the configured default repo. Reading
// Website-Toolbox rules while reviewing a wordpress-plugin PR proposed Perl
// rules from .github/instructions/perl.instructions.md for a PHP PR. The
// renderer passes { repo, repoPath }; without them we fall back to the
// configured repo (older callers, nothing loaded yet).
function resolveRulesRepo(repoKey) {
  const key = String(repoKey || '').trim().replace(/^\/+|\/+$/g, '');
  const parts = key.split('/');
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { owner: parts[0], name: parts[1], key: `${parts[0]}/${parts[1]}` };
  }
  if (appConfig.repoOwner && appConfig.repoName) {
    return {
      owner: appConfig.repoOwner,
      name: appConfig.repoName,
      key: `${appConfig.repoOwner}/${appConfig.repoName}`
    };
  }
  return null;
}

// Get AGENTS.md and referenced rules files for the PR's repo
ipcMain.handle('get-agent-rules', async (event, data = {}) => {
  const target = resolveRulesRepo(data && data.repo);
  if (!target) return { error: 'No repo configured' };
  const owner = target.owner;
  const repo = target.name;
  log('INFO', `[get-agent-rules] Rules repo: ${target.key}`);

  const repoPath = (data && data.repoPath) || getLocalRepoPath(target.key);
  if (!repoPath) return { error: 'No local repo path found' };

  try {
    // Read the rules files from GitHub — the SAME source save-agent-rules
    // writes to. The app's local repo copy can be stale or carry uncommitted
    // edits, and rule text that only exists locally made the AI propose
    // "modify" targets that don't exist upstream (the save then had nothing
    // to replace and used to append a duplicate instead). Local files are
    // only a fallback when GitHub is unreachable.
    const fetchGitHub = async (file) => {
      try {
        return await execPromise(
          `gh api repos/${owner}/${repo}/contents/${file} --jq .content | base64 -d`
        );
      } catch (err) {
        log('WARN', `[get-agent-rules] ${file} unreadable from GitHub:`, err.message);
        return null;
      }
    };
    const readLocal = (file) => {
      try { return fs.readFileSync(path.join(repoPath, file), 'utf8'); } catch { return null; }
    };

    let agentsMd = await fetchGitHub('AGENTS.md');
    if (agentsMd === null) agentsMd = readLocal('AGENTS.md');
    if (!agentsMd) log('WARN', '[get-agent-rules] AGENTS.md not found on GitHub or locally');

    // Find and read referenced rules files (.github/instructions/*.md, etc.)
    const referencedFiles = [];
    let instructionNames = [];
    try {
      const listing = await execPromise(
        `gh api repos/${owner}/${repo}/contents/.github/instructions --jq '.[].name'`
      );
      instructionNames = listing.split('\n').map(s => s.trim()).filter(Boolean);
      log('INFO', `[get-agent-rules] Found ${instructionNames.length} instruction files on GitHub`);
    } catch (err) {
      log('WARN', `[get-agent-rules] Could not list .github/instructions on GitHub: ${err.message}`);
      try {
        instructionNames = fs.readdirSync(path.join(repoPath, '.github', 'instructions'));
        log('INFO', `[get-agent-rules] Fell back to local copy: ${instructionNames.length} files`);
      } catch {
        log('INFO', '[get-agent-rules] No .github/instructions/ directory available');
      }
    }
    for (const name of instructionNames) {
      if (!name.endsWith('.md')) continue;
      const file = `.github/instructions/${name}`;
      const content = (await fetchGitHub(file)) ?? readLocal(file);
      if (content !== null && content !== undefined) referencedFiles.push({ path: file, content });
    }

    // Also check AGENTS.md for explicit references to other files
    // (agentsMd stays null when the repo has no rules file at all - e.g. reviewing
    // a PR in a repo that has never carried AGENTS.md; don't throw on that)
    const fileRefs = (agentsMd || '').match(/(?:\.github\/instructions\/[\w.-]+\.md|\.github\/[\w.-]+\.md)/g) || [];
    const uniqueRefs = [...new Set(fileRefs)];
    for (const ref of uniqueRefs) {
      if (referencedFiles.some(f => f.path === ref)) continue; // Already loaded
      const content = (await fetchGitHub(ref)) ?? readLocal(ref);
      if (content) referencedFiles.push({ path: ref, content });
    }

    // noRulesFiles tells the dialog to say so instead of implying the repo has
    // rules this feedback was checked against
    return { agentsMd, referencedFiles, repo: target.key, noRulesFiles: !agentsMd && referencedFiles.length === 0 };
  } catch (err) {
    return { error: err.message };
  }
});

// Analyze review feedback against existing rules and propose new ones
ipcMain.handle('propose-rules', async (event, data = {}) => {
  const { feedback, agentsMd, referencedFiles } = data || {};
  const rulesConfig = appConfig.rules || {};
  if (!rulesConfig.enabled) return { proposals: [], disabled: true };
  
  const aiCmd = rulesConfig.aiCommand || appConfig.aiCommand || 'hermes';
  const target = resolveRulesRepo(data && data.repo);
  if (!target) return { proposals: [], availableFiles: ['AGENTS.md'], error: 'No repo configured' };
  const owner = target.owner;
  const repo = target.name;
  log('INFO', `[propose-rules] Rules repo: ${target.key}`);
  
  // Each item may carry the code it was made on (`code`, a snippet of that
  // file's change). The analysis used to get the comment text alone — a sentence
  // and a file:line — and proposed vague rules from it, so the change itself is
  // handed over too. An item with no file is a comment on the whole pull
  // request: there is no code to show, so it is labelled as such instead of
  // printing "null" where a file name belongs.
  const feedbackText = feedback.map(f => {
    const where = f.file ? `[${f.file}${f.line ? ` line ${f.line}` : ''}]` : '[overall PR comment]';
    const head = `- ${where} ${f.text}`;
    if (!f.code) return head;
    const code = String(f.code).split('\n').map(l => '    ' + l).join('\n');
    return `${head}\n  Code under review (unified diff around that line; "+" added, "-" removed, leading space unchanged):\n${code}`;
  }).join('\n\n');
  
  // Build the referenced files section
  let referencedFilesText = '';
  const availableFiles = ['AGENTS.md'];
  if (referencedFiles && referencedFiles.length > 0) {
    referencedFilesText = '\nReferenced rules files:\n';
    for (const file of referencedFiles) {
      referencedFilesText += `\n--- ${file.path} ---\n${file.content}\n`;
      availableFiles.push(file.path);
    }
  }

  const prompt = `You are analyzing code review feedback to propose new agent rules for the ${owner}/${repo} repository.

Answer from the text in THIS message alone. Do NOT run tools, commands or searches, and do not read or open any files — AGENTS.md and every rules file it references are reproduced below in full, so everything the analysis needs is already here. Reply with the JSON object immediately.

AGENTS.md content:
${agentsMd}
${referencedFilesText}
REVIEW FEEDBACK:
${feedbackText}

Analyze the feedback. For each piece of feedback:
1. Determine whether an existing rule ALREADY explicitly and unambiguously prevents this exact issue.
   - If NO existing rule covers it, propose a NEW brief, generalized rule.
   - If an existing rule is too vague, too narrow, or only partially covers it, propose a MODIFICATION of that rule (type: "modify") that strengthens/generalizes it enough to prevent the feedback. A rule you can interpret either way is NOT sufficient coverage.
2. Recommend which file it belongs in (AGENTS.md for general rules, or the appropriate referenced file for language-specific rules).
3. Write every rule the way THIS repository writes rules. AGENTS.md says it outright: "Rules added to AGENTS.md or instruction files must be brief one-liners stating a general principle that applies to any feature."
   - GENERALIZED: it must prevent the whole class of issue, not just this PR. No file names, function names, line numbers, or single scenarios.
   Same rule, written wrong and written right (the right column is the house style):
     WRONG: "Memoize a subroutine's result when it is called repeatedly with the same inputs and recomputing it is expensive — cache the result instead of recomputing it on each call; a subroutine that reads request-scoped state from the database (the session, settings, the logged-in member) loads it once and serves every later caller in the same request from that cached value."
     RIGHT: "Cache a value the first time it is computed and reuse it for the rest of the request."
     WRONG: "When you are touching a query, first check whether the field can be null or not and make sure the code handles that case properly instead of assuming a value is always present."
     RIGHT: "Check whether a field can be null before using it in a query."
4. Ground every rule in the code shown with the feedback. That snippet is the change the reviewer objected to, and it is the evidence for what the rule must prevent — read it before deciding that no existing rule covers the issue. A rule that only restates the comment without naming the practice the code should have followed is not good enough. An item labelled \`[overall PR comment]\` carries no snippet because it is the reviewer's comment on the whole pull request — base its rule on the practice that comment asks for.

IMPORTANT: Your entire response MUST be ONLY a valid JSON object. No markdown, no explanation, no text before or after. Just the raw JSON object:
{"proposedRules": [{"rule": "...", "file": "path/to/file.md", "reason": "brief reason", "type": "new", "existingRule": ""}], "availableFiles": ["AGENTS.md", ".github/instructions/perl.instructions.md", ...]}

- \`type\` is "new" for a brand-new rule, or "modify" to change an existing rule. For "modify", \`existingRule\` must contain the EXACT current text of the rule being replaced, and \`rule\` must be the replacement text.
- If all feedback is already fully covered by explicit rules, return: {"proposedRules": [], "availableFiles": [...]}
`;

  return new Promise((resolve) => {
    // -Q (quiet) suppresses hermes' banner and box-drawing UI so the response is
    // the raw JSON the prompt asks for — no border pipes or chrome to strip.
    const args = ['chat', '-p', rulesConfig.aiProfile || appConfig.hermesProfile || 'wt', '-q', prompt, '-Q'];
    // Fast and bounded on purpose. This used to be a full agent run with the
    // PR's checkout as its cwd: the agent re-read the rules files, searched the
    // repo and took minutes (a 505s run was reported), burning tokens on work
    // the prompt already carries. Everything the analysis needs — AGENTS.md,
    // every referenced rules file and the feedback — is in the prompt, so the
    // call must be a SINGLE model turn (`--max-turns 1`: no tool loop to wander
    // off into), with minimal reasoning (nothing here is a reasoning problem)
    // and a 60s wall-clock ceiling (`--run-budget`) so a stalled run cannot hold
    // the review queue. No cwd is handed over either: with no tools to run there
    // is nothing to search, and the agent can no longer pick a checkout of its
    // own to write into. Measured: ~11s per analysis, against minutes before.
    args.push('--max-turns', '1', '--run-budget', '60', '--reasoning', 'minimal');
    const aiOpts = {};
    const proc = require('child_process').execFile(aiCmd, args, aiOpts, (err, stdout) => {
      if (err) { log('ERROR', '[propose-rules] AI command failed:', err.message); resolve({ proposals: [], availableFiles, error: err.message }); return; }
      log('INFO', '[propose-rules] AI response received, length:', stdout.length, 'chars');
      log('INFO', '[propose-rules] Raw response (first 500):', stdout.substring(0, 500));
      try {
        // The response should be a single JSON object. Clean any hermes
        // chrome (warning banners, box-drawing UI) first, then parse directly.
        const source = cleanHermesResponse(stdout) || stdout;
        let parsed = null;

        // Strategy 1: the whole cleaned response is the JSON object.
        try { parsed = JSON.parse(source); } catch {}

        // Strategy 2 (defensive): if extra text wrapped the JSON, extract the
        // first {...} object by brace matching and parse it.
        if (!parsed) {
          const start = source.indexOf('{');
          if (start !== -1) {
            let depth = 0;
            for (let i = start; i < source.length; i++) {
              if (source[i] === '{') depth++;
              else if (source[i] === '}') { depth--; if (depth === 0) {
                const candidate = source.substring(start, i + 1);
                try { parsed = JSON.parse(candidate); } catch {}
                break;
              }}
            }
          }
        }

        if (parsed) {
          log('INFO', '[propose-rules] AI returned', (parsed.proposedRules || []).length, 'proposals');
          resolve({ proposals: parsed.proposedRules || [], availableFiles: parsed.availableFiles || availableFiles });
        } else {
          log('ERROR', '[propose-rules] Failed to parse AI response. Raw output:', stdout.substring(0, 500));
          resolve({ proposals: [], availableFiles, error: 'Failed to parse AI response' });
        }
      } catch (e) {
        log('ERROR', '[propose-rules] Parse error:', e.message, 'Raw output:', stdout.substring(0, 500));
        resolve({ proposals: [], availableFiles, error: 'Failed to parse AI response' });
      }
    });
  });
});

// ── Rule application helpers ──────────────────────────────────────────────────
// Normalize a rule's text so a copy taken with different wrapping, spacing, or
// a missing "- " bullet still matches the text on disk.
function normalizeRuleText(text) {
  return String(text || '').replace(/\s+/g, ' ').replace(/^\s*[-*+]\s+/, '').trim();
}

// Locate an existing rule inside rules-file content: exact text first, then a
// normalized, bullet- and wrapping-tolerant search over consecutive lines.
// Returns { start, end } offsets into content, or null when not found.
function findExistingRuleRange(content, existingRule) {
  const exact = content.indexOf(existingRule);
  if (exact !== -1) return { start: exact, end: exact + existingRule.length };

  const target = normalizeRuleText(existingRule);
  if (!target) return null;

  const lines = content.split('\n');
  const offsets = [];
  let offset = 0;
  for (const line of lines) { offsets.push(offset); offset += line.length + 1; }

  for (let i = 0; i < lines.length; i++) {
    let acc = '';
    for (let j = i; j < lines.length; j++) {
      acc = normalizeRuleText(acc ? `${acc} ${lines[j]}` : lines[j]);
      if (acc === target) return { start: offsets[i], end: offsets[j] + lines[j].length };
      if (acc.length >= target.length) break;
    }
  }
  return null;
}

// Build the text that replaces content[start..end] so the original line's
// indentation and bullet survive, and the replacement never ends up doubled
// (e.g. "- - new rule") when either side carries its own bullet.
function buildRuleInsertion(content, start, replacement) {
  const text = String(replacement || '');
  const lineStart = content.lastIndexOf('\n', start - 1) + 1;
  const before = content.slice(lineStart, start);
  const structural = before.match(/^(\s*)([-*+]\s+)?$/);
  if (!structural) return text; // matched mid-line: keep surrounding context as-is
  if (structural[2]) return text.replace(/^\s*[-*+]\s+/, ''); // bullet sits before the match
  const bulletInside = content.slice(start).match(/^([-*+]\s+)/);
  if (bulletInside) return bulletInside[1] + text.replace(/^\s*[-*+]\s+/, ''); // bullet is inside the matched region
  return text;
}

// Apply proposed rules to rules-file content.
// Returns { updated, applied, failures }. A "modify" proposal is NEVER
// silently appended: if its target text can't be found in the file, it comes
// back in failures so the caller can report it instead of duplicating a rule.
function applyRulesToContent(content, rules) {
  let updated = content;
  const additions = [];
  const failures = [];
  let applied = 0;

  for (const r of rules) {
    if (r.type === 'modify' && r.existingRule) {
      const range = findExistingRuleRange(updated, r.existingRule);
      if (!range) {
        failures.push({
          rule: r.rule,
          file: r.file,
          existingRule: r.existingRule,
          error: 'existing rule text not found'
        });
        continue;
      }
      const insertion = buildRuleInsertion(updated, range.start, r.rule);
      updated = updated.slice(0, range.start) + insertion + updated.slice(range.end);
      applied++;
    } else {
      additions.push(r.rule);
    }
  }

  if (additions.length > 0) {
    const sep = updated.length && !updated.endsWith('\n') ? '\n' : '';
    updated = updated.trimEnd() + sep + additions.map(a => `- ${a}`).join('\n') + '\n';
    applied += additions.length;
  }
  return { updated, applied, failures };
}

// Save proposed rules to files
ipcMain.handle('save-agent-rules', async (event, data = {}) => {
  const { rules } = data || {};
  const target = resolveRulesRepo(data && data.repo);
  if (!target) return { error: 'No repo configured' };
  const owner = target.owner;
  const repo = target.name;
  // The rules being saved belong to the PR that was reviewed, which may already
  // be off screen (auto-advance is not blocked by the rules dialog).
  log('INFO', `[save-agent-rules] Rules repo: ${target.key}`);
  const rulesRepoPath = (data && data.repoPath) || getLocalRepoPath(target.key);
  
  const results = [];
  // Group rules by file
  const byFile = {};
  for (const r of rules) {
    if (!byFile[r.file]) byFile[r.file] = [];
    byFile[r.file].push(r);
  }
  
  for (const [file, newRules] of Object.entries(byFile)) {
    try {
      // Fetch current content
      let current = '';
      try {
        current = await execPromise(
          `gh api repos/${owner}/${repo}/contents/${file} --jq .content | base64 -d`
        );
      } catch (err) { console.warn(`[propose-rules] Existing rules file ${file} not found or unreadable:`, err.message); }
      
      // Apply rules: "modify" replaces its target in place; "new" appends.
      // A modify whose target text can't be found is reported as a failure —
      // it is never silently appended (that's how a "Modify" suggestion used
      // to duplicate a rule instead of changing it).
      const { updated, applied, failures } = applyRulesToContent(current, newRules);
      for (const f of failures) {
        log('WARN', `[propose-rules] ${file}: modify target NOT found, rule skipped. existingRule="${String(f.existingRule || '').slice(0, 300)}" rule="${String(f.rule || '').slice(0, 300)}"`);
      }
      if (applied === 0) {
        results.push({
          file,
          success: false,
          count: 0,
          failures,
          error: failures.length
            ? `existing rule text not found in ${file} (${failures.length} rule(s) skipped, nothing appended)`
            : 'no rules to save'
        });
        continue;
      }
      
      // Get SHA for update
      let sha = '';
      try {
        sha = await execPromise(
          `gh api repos/${owner}/${repo}/contents/${file} --jq .sha`
        );
      } catch (err) { console.warn(`[propose-rules] Could not get SHA for ${file} (may be new file):`, err.message); }
      
      const payload = JSON.stringify({
        message: `Add review-derived rules to ${file}`,
        content: Buffer.from(updated).toString('base64'),
        ...(sha ? { sha } : {})
      });
      
      const rulesTmpPath = path.join(getGeneratedDir(), `rules-payload-${Date.now()}.json`);
      fs.writeFileSync(rulesTmpPath, payload);
      try {
        await execPromise(
          `gh api repos/${owner}/${repo}/contents/${file} --method PUT --input "${rulesTmpPath}"`
        );
      } finally {
        try { fs.unlinkSync(rulesTmpPath); } catch (e) { console.warn('[propose-rules] Failed to clean up temp rules file:', e.message); }
      }

      // Best-effort sync: update the local working copy of this file from origin
      // so the change is visible in the user's checkout, not just on GitHub.
      // Only do this if the local repo is ON master (never a feature branch) and
      // the local file is clean (no uncommitted edits), so we never clobber
      // in-progress work or inject master changes into another branch.
      try {
        const localRepo = rulesRepoPath;
        if (localRepo && !ownsRepoPath(localRepo)) {
          log('INFO', `[propose-rules] Skipped local sync for ${file}: ${localRepo} is not the app's own clone`);
        } else if (localRepo && fs.existsSync(localRepo)) {
          const branch = await execPromise(`git -C "${localRepo}" rev-parse --abbrev-ref HEAD`).catch(() => '');
          const isMaster = branch.trim() === 'master' || branch.trim() === 'main';
          if (!isMaster) {
            log('INFO', `[propose-rules] Skipped local sync for ${file} (repo on branch ${branch.trim() || 'unknown'}, not master)`);
          } else {
            const status = await execPromise(`git -C "${localRepo}" status --porcelain -- "${file}"`).catch(() => '');
            if (!status.trim()) {
              await execPromise(`git -C "${localRepo}" fetch origin master --quiet`).catch(() => {});
              const updatedContent = await execPromise(`git -C "${localRepo}" show "origin/master:${file}"`).catch(() => '');
              if (updatedContent) {
                const abs = path.join(localRepo, file);
                fs.writeFileSync(abs, updatedContent);
                log('INFO', `[propose-rules] Updated local file ${file} in ${localRepo}`);
              }
            } else {
              log('INFO', `[propose-rules] Skipped local sync for ${file} (has uncommitted changes)`);
            }
          }
        }
      } catch (localErr) {
        log('WARN', '[propose-rules] Local file sync failed:', localErr.message);
      }

      results.push({ file, success: true, count: applied, failures });
    } catch (err) {
      results.push({ file, success: false, error: err.message });
    }
  }
  
  return { results };
});

// Delete PR temp files
ipcMain.handle('delete-pr-files', async (event, prNumber) => {
  const generatedDir = getGeneratedDir();
  let deleted = 0;
  try {
    const files = fs.readdirSync(generatedDir);
    for (const f of files) {
      // Use boundary-aware matching to avoid PR #1 matching PR #10, #100, etc.
      if (f.includes(`-${prNumber}-`) || f === `pr-${prNumber}-clean.diff` || f.startsWith(`pr-${prNumber}-`)) {
        fs.unlinkSync(path.join(generatedDir, f));
        deleted++;
      }
    }
  } catch (err) { console.warn('[cleanup-pr-files] Failed to clean generated files:', err.message); }
  
  // Also delete drafts for this PR
  const draftsDir = getDraftsDir();
  try {
    const files = fs.readdirSync(draftsDir);
    for (const f of files) {
      try {
        const draft = JSON.parse(fs.readFileSync(path.join(draftsDir, f), 'utf8'));
        if (draft.prNumber == prNumber) {
          fs.unlinkSync(path.join(draftsDir, f));
          deleted++;
        }
      } catch (e) { console.warn('[cleanup-pr-files] Failed to read/parse draft file:', f, e.message); }
    }
  } catch (err) { console.warn('[cleanup-pr-files] Failed to read drafts directory:', err.message); }
  
  return { deleted };
});

// Get next PR to review from the list
ipcMain.handle('get-next-pr', async (event, { prNumber: currentPrNumber, repo: repoKey } = {}) => {
  try {
    const safeCurrentPr = safePrNumber(currentPrNumber);
    let owner, repo;
    if (repoKey && repoKey.includes('/')) {
      [owner, repo] = repoKey.split('/');
    } else {
      owner = appConfig.repoOwner;
      repo = appConfig.repoName;
    }
    if (!owner || !repo) {
      return { error: 'repoOwner and repoName must be configured' };
    }
    const filter = appConfig.prFilter || {};
    
    let cmd = `gh pr list --repo ${owner}/${repo} --state open --json number,title,author,createdAt,headRefName,isDraft`;
    
    const output = await execPromise(cmd);
    let prs = JSON.parse(output);
    
    if (filter.reviewRequested) {
      // Use gh search to filter server-side (single API call instead of N+1)
      const viewer = await execPromise('gh api user --jq .login');
      try {
        const searchCmd = `gh search prs --repo ${owner}/${repo} --state open --review-requested ${viewer.trim()} --json number --limit 100`;
        const searchOutput = await execPromise(searchCmd, { timeout: 15000 });
        const reviewPrNumbers = new Set(JSON.parse(searchOutput || '[]').map(r => r.number));
        prs = prs.filter(pr => reviewPrNumbers.has(pr.number));
      } catch {
        // If search fails, fall back to showing all PRs
        log('WARN', '[get-next-pr] review-requested search failed, showing all PRs');
      }
    }
    
    if (filter.excludeTitleStartsWith && filter.excludeTitleStartsWith.length) {
      const prefixes = filter.excludeTitleStartsWith.map(p => p.toLowerCase());
      prs = prs.filter(pr => {
        const title = (pr.title || '').toLowerCase();
        return !prefixes.some(p => title.startsWith(p));
      });
    }
    if (filter.titleContains) {
      const needle = filter.titleContains.toLowerCase();
      prs = prs.filter(pr => (pr.title || '').toLowerCase().includes(needle));
    }
    
    // Find next PR after current
    const currentIdx = prs.findIndex(pr => String(pr.number) === safeCurrentPr);
    if (currentIdx >= 0 && currentIdx < prs.length - 1) {
      return { pr: prs[currentIdx + 1] };
    } else if (prs.length > 0 && String(prs[0].number) !== safeCurrentPr) {
      return { pr: prs[0] };
    }
    
    return { pr: null };
  } catch (err) {
    return { error: err.message };
  }
});

// Expand diff context for a single file
ipcMain.handle('expand-diff-context', async (event, { repoPath, filePath, contextLines, baseSha, headSha, sinceReviewRef, residueRanges } = {}) => {
  try {
    // Validate inputs to prevent shell injection
    const ctxLines = parseInt(contextLines, 10);
    if (isNaN(ctxLines) || ctxLines < 0 || ctxLines > 9999) {
      return { error: 'Invalid contextLines value', content: '' };
    }
    if (!filePath || /[;&|`$(){}!<>"]/.test(filePath)) {
      return { error: 'Invalid file path', content: '' };
    }
    // Use the same range as the displayed since-review diff when available.
    // A since-review diff is computed by replaying only the PR's own commits
    // onto the review base (see computeSinceReviewNetDiff); expanding a file
    // must diff against that same rebased base, otherwise the extra lines come
    // from a different range (e.g. master merges) and don't match what's on
    // screen. When no since-review ref exists, fall back to the historical
    // 3-dot (merge-base) then 2-dot ranges.
    let diffOut = '';
    // Conflicted files are displayed as the author's residue (master
    // merge-base -> PR head), never as base..sinceReviewRef, so expansion must
    // use that same range or the extra context would re-reveal absorbed master
    // content that the display deliberately excluded.
    const residueRange = residueRanges && residueRanges[filePath];
    if (residueRange && residueRange.base && residueRange.head) {
      const cmdResidue = `git diff ${residueRange.base} ${residueRange.head} -U${ctxLines} -- "${filePath}"`;
      log('INFO', '[expand-diff-context] Using author-residue range:', cmdResidue);
      try {
        diffOut = await execPromise(cmdResidue, { cwd: repoPath, timeout: 15000 });
      } catch (e) {
        log('WARN', '[expand-diff-context] author-residue range failed:', e.message);
      }
    }
    if (!diffOut && sinceReviewRef && baseSha) {
      const cmdSince = `git diff ${baseSha} ${sinceReviewRef} -U${ctxLines} -- "${filePath}"`;
      log('INFO', '[expand-diff-context] Using since-review range:', cmdSince);
      try {
        diffOut = await execPromise(cmdSince, { cwd: repoPath, timeout: 15000 });
      } catch (e) {
        log('WARN', '[expand-diff-context] since-review range failed:', e.message);
      }
    }
    if (!diffOut && headSha) {
      try {
        const cmd3 = `git diff origin/master...${headSha} -U${ctxLines} -- "${filePath}"`;
        log('INFO', '[expand-diff-context] Trying 3-dot:', cmd3);
        diffOut = await execPromise(cmd3, { cwd: repoPath, timeout: 15000 });
        log('INFO', '[expand-diff-context] 3-dot got', diffOut.length, 'chars');
      } catch (e) {
        log('INFO', '[expand-diff-context] 3-dot failed, falling back to 2-dot:', e.message);
      }
    }
    if (!diffOut) {
      const range = (baseSha && headSha) ? `${baseSha}..${headSha} ` : '';
      const cmd2 = `git diff ${range}-U${ctxLines} -- "${filePath}"`;
      log('INFO', '[expand-diff-context] Trying 2-dot:', cmd2);
      diffOut = await execPromise(cmd2, { cwd: repoPath, timeout: 15000 });
      log('INFO', '[expand-diff-context] 2-dot got', diffOut.length, 'chars');
    }
    return { content: diffOut };
  } catch (err) {
    log('ERROR', '[expand-diff-context] failed:', err.message);
    return { error: err.message, content: '' };
  }
});


// ===================== READ FULL FILE (file viewer dialog) =====================

// Reads one file's entire content at a given ref so the renderer can open it
// in a dialog. Kept as a standalone function (instead of inline in the IPC
// handler) so unit tests can run it with an injected exec — main.js can't be
// required directly because it boots Electron (see Pitfall 139).
async function readFileAtRef(repoPath, filePath, ref, execFn) {
  const run = execFn || execPromise;
  if (!repoPath || !filePath) return { error: 'Missing repo path or file path' };
  // Same guard as expand-diff-context: the path goes into a shell command.
  if (/[;&|`$(){}!<>"]/.test(filePath)) return { error: 'Invalid file path' };
  // The ref is interpolated too — only accept a sha or a plain ref name.
  const safeRef = /^[0-9a-zA-Z._\/-]{1,200}$/.test(String(ref || '')) ? String(ref) : 'HEAD';
  const spec = JSON.stringify(safeRef + ':' + filePath); // shell-quoted "ref:path"
  const opts = { cwd: repoPath, timeout: 30000, maxBuffer: 64 * 1024 * 1024 };
  log('INFO', '[read-file] Reading', filePath, 'at', safeRef);
  try {
    const content = await run(`git show ${spec}`, opts);
    log('INFO', '[read-file] Got', (content || '').length, 'chars for', filePath);
    return { content: content || '', ref: safeRef };
  } catch (err) {
    log('WARN', '[read-file] Failed at', safeRef + ':', err.message.split('\n')[0]);
    // The file may not exist at that ref (new file after the review base, or
    // deleted at head) — fall back to whatever HEAD has before giving up.
    if (safeRef !== 'HEAD') {
      try {
        const content = await run(`git show ${JSON.stringify('HEAD:' + filePath)}`, opts);
        log('INFO', '[read-file] Fallback to HEAD got', (content || '').length, 'chars');
        return {
          content: content || '',
          ref: 'HEAD',
          note: 'Not present at ' + safeRef + ' — showing HEAD.'
        };
      } catch (err2) {
        log('WARN', '[read-file] HEAD fallback failed:', err2.message.split('\n')[0]);
      }
    }
    return { error: 'Could not read ' + filePath + ': ' + (err.message || '').split('\n')[0] };
  }
}

ipcMain.handle('read-file-content', async (event, { repoPath, filePath, ref } = {}) => {
  try {
    return await readFileAtRef(repoPath, filePath, ref);
  } catch (err) {
    log('ERROR', '[read-file] handler error:', err.message);
    return { error: err.message };
  }
});
