// Forward renderer console to main process log file
(() => {
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const level of ['log', 'warn', 'error', 'info']) {
    console[level] = (...args) => {
      orig[level](...args);
      try {
        const msg = args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
        window.electronAPI?.rendererLog(level.toUpperCase(), msg);
      } catch {}
    };
  }
})();

// State
let appConfig = {}; // Config from main process (repoOwner, repoName, etc.)
let currentDiff = '';
let currentFileName = '';
let currentFilePath = '';
let comments = []; // { _uid, file, line, side, text, isAiTagged, level, codeContext, imageDataUrl }
let commentTarget = null; // { file, line, side, element, level, codeContext }
let parsedDiff = null;
let aiTagPrefix = '@Hermes';
// Helper to strip AI tag prefix from comment text (handles both @ask and @Hermes)
function stripAiTag(text) {
  const lower = text.toLowerCase();
  if (lower.startsWith('@ask')) return text.slice(4).trim();
  if (lower.startsWith(aiTagPrefix.toLowerCase())) return text.slice(aiTagPrefix.length).trim();
  return text;
}
function getAiTagLabel(text) {
  const lower = text.toLowerCase();
  if (lower.startsWith('@ask')) return '<span class="ai-tag">@ask</span> ';
  if (lower.startsWith(aiTagPrefix.toLowerCase())) return `<span class="ai-tag">${escapeHtml(aiTagPrefix)}</span> `;
  return '';
}
let fileCommentCounts = {};
let currentCommentIndex = -1; // For batch navigation
let commentUidCounter = 0; // Unique ID counter for stable comment references

// Allocate the next available unique comment uid, avoiding any collision with
// existing comments (defensive: restored comments carry uids from a previous
// session, so the counter alone can't be trusted).
function nextCommentUid() {
  const used = new Set(comments.map(c => c._uid).filter(Boolean));
  while (used.has(commentUidCounter)) commentUidCounter++;
  return ++commentUidCounter;
}
let collaborators = []; // GitHub collaborators for @mentions

// DOM elements
const diffContainer = document.getElementById('diff-container');
const emptyState = document.getElementById('empty-state');
const prInfo = document.getElementById('pr-info');
const reviewBodyContainer = document.getElementById('review-body-container');
const reviewBody = document.getElementById('review-body');
const btnApprove = document.getElementById('btn-approve');
const btnRequestChanges = document.getElementById('btn-request-changes');
const btnOpen = document.getElementById('btn-open');
const commentNav = document.getElementById('comment-nav');
const commentNavLabel = document.getElementById('comment-nav-label');
const btnPrevComment = document.getElementById('btn-prev-comment');
const btnNextComment = document.getElementById('btn-next-comment');
const prNumberInput = document.getElementById('pr-number');
const prNumberWrapper = document.getElementById('pr-number-wrapper');
const btnCopyPr = document.getElementById('btn-copy-pr');
const fileSidebar = document.getElementById('file-sidebar');
const fileSidebarList = document.getElementById('file-sidebar-list');
const btnToggleSidebar = document.getElementById('btn-toggle-sidebar');
const contentDiv = document.getElementById('content');

// ===================== SESSION REVIEW TIMER =====================
// Tracks total time spent reviewing PRs in the current session and shows it in
// the top bar. The clock advances in whole minutes only (one tick per minute —
// never per second), and a session ends after SESSION_IDLE_TIMEOUT_MS without
// review activity: the next activity then starts a fresh session at 0 min.

const SESSION_IDLE_TIMEOUT_MS = 15 * 60 * 1000; // inactivity that ends a session
const SESSION_TICK_MS = 60 * 1000;              // update the clock once a minute
const SESSION_TOUCH_THROTTLE_MS = 5000;         // collapse bursts of input events
const SESSION_STORAGE_KEY = 'pr-reviewer.session-timer';

const sessionTimerEl = document.getElementById('session-timer');
let sessionStart = null;      // epoch ms the current session began (null = no session)
let sessionLastActive = null; // epoch ms of the last review activity
let sessionLastTouch = 0;
let sessionRenderedMinute = -1;

function reviewSessionMinutes(now = Date.now()) {
  if (sessionStart === null) return 0;
  return Math.max(0, Math.floor((now - sessionStart) / (60 * 1000))); // whole minutes only
}

function persistReviewSession() {
  try {
    if (sessionStart === null) {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    } else {
      localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ start: sessionStart, lastActive: sessionLastActive }));
    }
  } catch (err) {
    // Storage unavailable — the timer just won't survive an app restart.
  }
}

function renderReviewSessionTimer() {
  if (!sessionTimerEl) return;
  const minutes = reviewSessionMinutes();
  if (minutes !== sessionRenderedMinute) {
    sessionRenderedMinute = minutes;
    sessionTimerEl.textContent = `⏱ ${minutes} min`;
  }
}

function startReviewSession(now) {
  sessionStart = now;
  sessionLastActive = now;
  persistReviewSession();
  renderReviewSessionTimer();
}

function endReviewSession() {
  sessionStart = null;
  sessionLastActive = null;
  sessionRenderedMinute = -1;
  persistReviewSession();
  renderReviewSessionTimer();
}

// Called on review activity (loading a diff, clicks, typing, scrolling).
// Starts a session when none is running or the previous one timed out.
function touchReviewSession(force = false) {
  const now = Date.now();
  if (!force && now - sessionLastTouch < SESSION_TOUCH_THROTTLE_MS) return;
  sessionLastTouch = now;
  if (sessionStart === null || now - sessionLastActive >= SESSION_IDLE_TIMEOUT_MS) {
    startReviewSession(now);
  } else {
    sessionLastActive = now;
    persistReviewSession();
    renderReviewSessionTimer();
  }
}

// Resume a session that was still within the idle timeout (e.g. app restart)
function restoreReviewSession() {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    const stillRunning = saved
      && typeof saved.start === 'number'
      && typeof saved.lastActive === 'number'
      && Date.now() - saved.lastActive < SESSION_IDLE_TIMEOUT_MS;
    if (stillRunning) {
      sessionStart = saved.start;
      sessionLastActive = saved.lastActive;
    } else {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    }
  } catch (err) {
    // Corrupt state — start fresh.
  }
}

function reviewSessionTick() {
  if (sessionStart !== null && Date.now() - sessionLastActive >= SESSION_IDLE_TIMEOUT_MS) {
    endReviewSession();
  }
  renderReviewSessionTimer();
}

function initReviewSessionTimer() {
  restoreReviewSession();
  renderReviewSessionTimer();
  setInterval(reviewSessionTick, SESSION_TICK_MS);
  ['pointerdown', 'wheel', 'keydown', 'scroll'].forEach((evt) => {
    document.addEventListener(evt, () => touchReviewSession(), { capture: true, passive: true });
  });
}

// Clicking the timer restarts it: the label drops back to 0 min and the clock
// counts from the click. A reset is a deliberate "start over" — it must not be
// mistaken for the idle-timeout path (which also lands on 0 min), so it starts a
// session immediately instead of clearing to "no session".
function resetReviewSession() {
  const now = Date.now();
  sessionLastTouch = now;
  startReviewSession(now);
}

if (sessionTimerEl) {
  sessionTimerEl.addEventListener('click', () => {
    resetReviewSession();
    showToast('Review timer reset', 'info', 2000);
  });
}

initReviewSessionTimer();

// ===================== FILE SIDEBAR =====================

function populateFileSidebar() {
  if (!diffContainer || !fileSidebarList) return;
  fileSidebarList.innerHTML = '';

  const fileWrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
  if (fileWrappers.length === 0) return;

  // Parse diff content to determine file status from --git headers
  const fileStatusMap = {}; // fileName -> { status, additions, deletions }
  if (currentDiff) {
    const diffLines = currentDiff.split('\n');
    for (const line of diffLines) {
      if (!line.startsWith('diff --git ')) continue;
      // Parse: diff --git a/path/to/file b/path/to/file
      const gitMatch = line.match(/diff --git (.+?) (.+)/);
      if (!gitMatch) continue;
      const aPath = gitMatch[1];
      const bPath = gitMatch[2];
      // Strip a/ and b/ prefixes
      const aName = aPath.startsWith('a/') ? aPath.slice(2) : aPath;
      const bName = bPath.startsWith('b/') ? bPath.slice(2) : bPath;
      const hasA = aPath.startsWith('a/') && aPath !== 'a/dev/null';
      const hasB = bPath.startsWith('b/') && bPath !== 'b/dev/null';

      let status = 'modified';
      if (hasA && !hasB) {
        status = 'removed';
      } else if (!hasA && hasB) {
        status = 'added';
      } else if (aName !== bName) {
        status = 'renamed';
      }
      fileStatusMap[bName] = { status };
    }
  }

  // Collect file info from wrappers
  const files = [];
  fileWrappers.forEach((wrapper, index) => {
    const nameEl = wrapper.querySelector('.d2h-file-name');
    if (!nameEl) return;
    const fileName = nameEl.textContent.trim();
    // Filtered-out files get no row here: the left panel maps what is on screen,
    // so a file the extension filter (or diff.hiddenPaths) took out of the diff
    // is not listed either. `index` stays the wrapper's position in the FULL
    // list — it is a fallback for scrolling, not a row number.
    if (isFileFilteredOut(fileName)) return;
    // The toolbar's name filter takes files out of the left panel as well, so a
    // re-render (extension toggle, file swap) cannot resurrect them.
    if (currentNameFilter && !fileName.toLowerCase().includes(currentNameFilter)) return;

    // Extract +/- counts
    const header = wrapper.querySelector('.d2h-file-header');
    let additions = 0, deletions = 0;
    if (header) {
      const addedEl = header.querySelector('.d2h-tag.d2h-added-tag, .d2h-added-tag');
      const deletedEl = header.querySelector('.d2h-tag.d2h-deleted-tag, .d2h-deleted-tag');
      const changedEl = header.querySelector('.d2h-tag.d2h-changed-tag, .d2h-changed-tag');
      if (addedEl) additions = parseInt(addedEl.textContent.replace(/[^0-9]/g, ''), 10) || 0;
      if (deletedEl) deletions = parseInt(deletedEl.textContent.replace(/[^0-9]/g, ''), 10) || 0;
      if (changedEl) {
        const changed = parseInt(changedEl.textContent.replace(/[^0-9]/g, ''), 10) || 0;
        additions += changed;
      }
    }

    const statusInfo = fileStatusMap[fileName] || { status: 'modified' };

    files.push({
      name: fileName,
      index,
      status: statusInfo.status,
      additions,
      deletions,
      wrapper
    });
  });

  // Build folder tree from flat file list
  const tree = {}; // { folderName: { _files: [], _children: {} } }
  for (const file of files) {
    const parts = file.name.split('/');
    const fileName = parts.pop();
    let target = tree;

    // Navigate/create folder hierarchy, then add file to the deepest folder node
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!target[part]) target[part] = { _files: [], _children: {} };
      // Navigate to _children for intermediate folders, stay on folder node for the last
      target = (i < parts.length - 1) ? target[part]._children : target[part];
    }
    target._files = target._files || [];
    target._files.push({ ...file, displayName: fileName });
  }

  // Build tree recursively and render
  function renderTree(node, container, depth) {
    // Render root-level files first (files with no folder path live in node._files).
    if (node._files && node._files.length > 0) {
      for (const file of node._files) {
        container.appendChild(createFileRow(file, depth));
      }
    }
    const entries = Object.keys(node).sort();
    for (const key of entries) {
      const group = node[key];
      if (key === '_files') continue;

      const folderEl = document.createElement('div');
      folderEl.className = 'sidebar-folder-group';

      const allFiles = collectFiles(group);
      const folderRow = document.createElement('div');
      folderRow.className = 'sidebar-folder-row';
      folderRow.style.paddingLeft = (8 + depth * 12) + 'px';

      const toggle = document.createElement('span');
      toggle.className = 'sidebar-folder-toggle';
      toggle.textContent = '▾';

      const folderIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      folderIcon.setAttribute('class', 'sidebar-folder-icon');
      folderIcon.setAttribute('viewBox', '0 0 16 16');
      folderIcon.innerHTML = '<path d="M1.75 1A1.75 1.75 0 0 0 0 2.75v10.5C0 14.216.784 15 1.75 15h12.5A1.75 1.75 0 0 0 16 13.25v-8.5A1.75 1.75 0 0 0 14.25 3H7.5a.25.25 0 0 1-.2-.1l-.9-1.2C6.07 1.26 5.55 1 5 1H1.75Z"/>';

      const folderName = document.createElement('span');
      folderName.className = 'sidebar-folder-name';
      folderName.textContent = key;

      const fileCount = document.createElement('span');
      fileCount.className = 'sidebar-folder-count';
      fileCount.textContent = allFiles.length;

      folderRow.appendChild(toggle);
      folderRow.appendChild(folderIcon);
      folderRow.appendChild(folderName);
      folderRow.appendChild(fileCount);

      const filesContainer = document.createElement('div');
      filesContainer.className = 'sidebar-folder-files';

      // Render files in this folder
      if (group._files) {
        for (const file of group._files) {
          filesContainer.appendChild(createFileRow(file, depth + 1));
        }
      }

      // Recursively render sub-folders
      if (Object.keys(group._children || {}).length > 0) {
        renderTree(group._children, filesContainer, depth + 1);
      }

      // Toggle expand/collapse
      let expanded = true;
      folderRow.addEventListener('click', () => {
        expanded = !expanded;
        toggle.textContent = expanded ? '▾' : '▸';
        toggle.classList.toggle('collapsed', !expanded);
        filesContainer.style.display = expanded ? 'block' : 'none';
      });

      folderEl.appendChild(folderRow);
      folderEl.appendChild(filesContainer);
      container.appendChild(folderEl);
    }
  }

  function createFileRow(file, depth) {
    const row = document.createElement('div');
    row.className = 'sidebar-file-row';
    row.dataset.fileIndex = file.index;
    row.title = file.name;
    row.style.paddingLeft = (8 + depth * 12) + 'px';

    // Status icon
    const statusIcon = document.createElement('span');
    statusIcon.className = 'file-status-icon ' + file.status;
    switch (file.status) {
      case 'added': statusIcon.textContent = '+'; break;
      case 'removed': statusIcon.textContent = '−'; break;
      case 'modified': statusIcon.textContent = '■'; break;
      case 'renamed': statusIcon.textContent = '±'; break;
      default: statusIcon.textContent = '■'; break;
    }

    // File name
    const nameSpan = document.createElement('span');
    nameSpan.className = 'file-name';
    nameSpan.textContent = file.displayName;

    row.appendChild(statusIcon);
    row.appendChild(nameSpan);

    // Counts
    if (file.additions > 0 || file.deletions > 0) {
      const countsSpan = document.createElement('span');
      countsSpan.className = 'file-counts';
      if (file.additions > 0) {
        const addSpan = document.createElement('span');
        addSpan.className = 'additions';
        addSpan.textContent = '+' + file.additions;
        countsSpan.appendChild(addSpan);
      }
      if (file.deletions > 0) {
        const delSpan = document.createElement('span');
        delSpan.className = 'deletions';
        delSpan.textContent = '−' + file.deletions;
        countsSpan.appendChild(delSpan);
      }
      row.appendChild(countsSpan);
    }

    // Click handler - scroll to file
    row.addEventListener('click', () => {
      // Find wrapper by matching file name (more reliable than index after filtering)
      const allWrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
      let wrapper = null;
      for (const w of allWrappers) {
        const nameEl = w.querySelector('.d2h-file-name');
        if (nameEl && nameEl.textContent.trim() === file.name.trim()) {
          wrapper = w;
          break;
        }
      }
      if (!wrapper) {
        // Fallback: use index
        wrapper = allWrappers[file.index];
      }
      if (!wrapper) return;
      const hdr = wrapper.querySelector('.d2h-file-header');
      const target = hdr || wrapper;
      // Use scrollIntoView which works regardless of which ancestor is the scroll container
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      // Highlight active
      fileSidebarList.querySelectorAll('.sidebar-file-row, .sidebar-file-item').forEach(el => el.classList.remove('active'));
      row.classList.add('active');
    });

    return row;
  }

  function collectFiles(node) {
    const result = [];
    if (node._files) result.push(...node._files);
    for (const key of Object.keys(node._children || {})) {
      result.push(...collectFiles(node._children[key]));
    }
    return result;
  }

  renderTree(tree, fileSidebarList, 0);

  // Remove the original file list from diff container
  const fileListWrapper = diffContainer.querySelector('.d2h-file-list-wrapper');
  if (fileListWrapper) fileListWrapper.remove();

  // Show sidebar
  fileSidebar.style.display = 'block';
  contentDiv.classList.add('diff-loaded');

  // Set up filter input (only once — use a flag to avoid duplicate listeners)
  const filterInput = document.getElementById('file-sidebar-filter');
  if (filterInput && !filterInput._sidebarFilterBound) {
    filterInput.value = '';
    filterInput._sidebarFilterBound = true;
    filterInput.addEventListener('input', applySidebarRowFilter);
  }

  // The rows were just rebuilt, so the search box and the toolbar's name filter
  // have to be applied to them again — a re-render used to drop the search box's
  // own query and list every file again.
  applySidebarRowFilter();
}

// The left panel lists the files that are actually on screen, so a row has to
// survive BOTH filters: the sidebar's own search box and the toolbar's "Filter
// files by name..." box. Both are live — typing in either one hides and re-shows
// rows in place, without a re-render.
function applySidebarRowFilter() {
  if (!fileSidebarList) return;
  const searchInput = document.getElementById('file-sidebar-filter');
  const query = searchInput ? searchInput.value.toLowerCase().trim() : '';
  const nameFilter = currentNameFilter || '';
  const allFileRows = fileSidebarList.querySelectorAll('.sidebar-file-row');
  const allFolderGroups = fileSidebarList.querySelectorAll('.sidebar-folder-group');

  if (!query && !nameFilter) {
    // Show everything
    allFileRows.forEach(row => row.style.display = '');
    allFolderGroups.forEach(g => {
      g.style.display = '';
      const filesContainer = g.querySelector('.sidebar-folder-files');
      if (filesContainer) filesContainer.style.display = '';
    });
    return;
  }

  // Hide all folders first
  allFolderGroups.forEach(g => g.style.display = 'none');

  // Show files matching both queries and their parent folders
  allFileRows.forEach(row => {
    const fileName = (row.title || '').toLowerCase();
    const matches = (!query || fileName.includes(query)) && (!nameFilter || fileName.includes(nameFilter));
    if (matches) {
      row.style.display = '';
      // Show parent folder
      let parent = row.parentElement;
      while (parent && parent !== fileSidebarList) {
        if (parent.classList && parent.classList.contains('sidebar-folder-group')) {
          parent.style.display = '';
          const filesContainer = parent.querySelector('.sidebar-folder-files');
          if (filesContainer) filesContainer.style.display = '';
        }
        parent = parent.parentElement;
      }
    } else {
      row.style.display = 'none';
    }
  });
}

function hideFileSidebar() {
  if (fileSidebar) fileSidebar.style.display = 'none';
  contentDiv.classList.remove('diff-loaded');
}

// Sidebar toggle handler
if (btnToggleSidebar && fileSidebar) {
  btnToggleSidebar.addEventListener('click', () => {
    const collapsed = fileSidebar.classList.contains('collapsed');
    if (collapsed) {
      fileSidebar.classList.remove('collapsed');
      btnToggleSidebar.textContent = '◀';
    } else {
      fileSidebar.classList.add('collapsed');
      btnToggleSidebar.textContent = '▶';
    }
  });
}

// ===================== AUTO-SAVE =====================

let saveTimeout = null;
// Persist unsent comments to localStorage
function saveCommentsToStorage() {
  try {
    const prKey = currentPrNumber ? `pr-reviewer-comments-${currentPrNumber}` : null;
    if (!prKey) return;
    // Strip non-serializable fields (DOM elements, imageDataUrl can be large)
    const serializable = comments.map(c => ({
      _uid: c._uid, file: c.file, line: c.line, side: c.side,
      text: c.text, isAiTagged: c.isAiTagged, level: c.level,
      codeContext: c.codeContext, imageDataUrl: c.imageDataUrl
    }));
    localStorage.setItem(prKey, JSON.stringify(serializable));
  } catch {}
}

// Restore unsent comments from localStorage
function loadCommentsFromStorage() {
  try {
    const prKey = currentPrNumber ? `pr-reviewer-comments-${currentPrNumber}` : null;
    if (!prKey) return [];
    const stored = localStorage.getItem(prKey);
    return stored ? JSON.parse(stored) : [];
  } catch { return []; }
}

// Clear persisted comments (after successful submission)
function clearCommentsFromStorage() {
  try {
    const prKey = currentPrNumber ? `pr-reviewer-comments-${currentPrNumber}` : null;
    if (prKey) localStorage.removeItem(prKey);
  } catch {}
}

function autoSaveDraft() {
  if (!currentFilePath) return;
  clearTimeout(saveTimeout);
  saveTimeout = setTimeout(() => {
    const draft = {
      filePath: currentFilePath,
      fileName: currentFileName,
      prNumber: prNumberInput.value.trim(),
      reviewBody: reviewBody.value.trim(),
      comments: comments,
      timestamp: new Date().toISOString()
    };
    window.electronAPI.saveDraft({ filePath: currentFilePath, draft }).catch((err) => { console.warn('[autosave] Failed to save draft:', err.message); });

    // Also save PR-specific draft (persists across app restarts)
    if (currentPrNumber) {
      window.electronAPI.savePrDraft({
        prNumber: currentPrNumber,
        repoKey: currentRepoKey,
        reviewBody: reviewBody.value.trim(),
        comments: comments
      }).catch((err) => { console.warn('[autosave] Failed to save PR draft:', err.message); });
    }
  }, 500); // Debounce 500ms
}

async function loadSavedDraft(filePath) {
  try {
    const draft = await window.electronAPI.loadDraft(filePath);
    if (draft && draft.comments && draft.comments.length > 0) {
      return draft;
    }
  } catch (err) { console.warn('[loadDraft] No saved draft or failed to load:', err.message); }
  return null;
}

// ===================== DIFF PARSING =====================

function parseDiffLineNumbers(diffContent) {
  const files = {};
  let currentFile = null;
  let leftLine = 0;
  let rightLine = 0;
  let leftIndex = 0;
  let rightIndex = 0;

  const lines = diffContent.split('\n');
  let inHeaders = false;
  for (const line of lines) {
    if (line.startsWith('diff --git')) {
      const match = line.match(/b\/(.+)$/);
      if (match) {
        currentFile = match[1];
        files[currentFile] = { left: [], right: [] };
        leftIndex = 0;
        rightIndex = 0;
        inHeaders = true;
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
    } else if (currentFile && files[currentFile] && !inHeaders) {
      if (line.startsWith('-')) {
        files[currentFile].left.push({ lineNum: leftLine, index: leftIndex });
        leftLine++;
        leftIndex++;
      } else if (line.startsWith('+')) {
        files[currentFile].right.push({ lineNum: rightLine, index: rightIndex });
        rightLine++;
        rightIndex++;
      } else if (line.startsWith(' ')) {
        files[currentFile].left.push({ lineNum: leftLine, index: leftIndex });
        files[currentFile].right.push({ lineNum: rightLine, index: rightIndex });
        leftLine++;
        rightLine++;
        leftIndex++;
        rightIndex++;
      } else if (line.startsWith('\\')) {
        // "No newline at end of file" - skip
      }
    }
  }
  return files;
}

function getFileName(lineElement) {
  const fileWrapper = lineElement.closest('.d2h-file-wrapper');
  if (!fileWrapper) return 'unknown';
  const fileNameEl = fileWrapper.querySelector('.d2h-file-name');
  return fileNameEl ? fileNameEl.textContent.trim() : 'unknown';
}

function getLineNumber(lineElement, isRight) {
  // Unified mode: try reading directly from DOM first (most reliable)
  const row = lineElement.closest('tr');
  if (row) {
    const linenumEl = row.querySelector('.d2h-code-linenumber');
    if (linenumEl) {
      // .line-num1 = old (left), .line-num2 = new (right)
      const numEl = isRight
        ? linenumEl.querySelector('.line-num2') || linenumEl.querySelector('.line-num1')
        : linenumEl.querySelector('.line-num1') || linenumEl.querySelector('.line-num2');
      if (numEl) {
        const num = numEl.textContent.trim();
        if (num) return num;
      }
    }
  }

  // Side-by-side mode: derive from parsedDiff structure
  if (!parsedDiff) return '';
  const fileName = getFileName(lineElement);
  const fileData = parsedDiff[fileName];
  if (!fileData) return '';

  const sideDiff = lineElement.closest('.d2h-file-side-diff');
  if (sideDiff) {
    const allLines = sideDiff.querySelectorAll('.d2h-code-side-line:not(.d2h-code-side-emptyplaceholder)');
    const lineIndex = Array.from(allLines).indexOf(lineElement);
    if (lineIndex < 0) return '';
    const sideData = isRight ? fileData.right : fileData.left;
    const entry = sideData[lineIndex];
    return entry ? String(entry.lineNum) : '';
  }

  return '';
}

// ===================== LOAD DIFF =====================

// GitHub shows a change as a block of removed lines followed by a block of
// added lines. diff2html pairs them row by row (-, +, -, +), which reads like a
// line-by-line comparison and hides the shape of the change. This re-groups
// every contiguous run of changed rows so it reads the way GitHub does. Line
// numbers, word highlights and comment buttons all travel with their own row,
// so reordering keeps them intact. The split view is left alone: it already
// shows the two sides side by side.
function regroupChangedRows(scope) {
  if (currentDiffViewMode === 'split') return;
  const root = scope || diffContainer;
  for (const tbody of root.querySelectorAll('tbody')) {
    const rows = Array.from(tbody.rows);
    let i = 0;
    while (i < rows.length) {
      if (!changedRowKind(rows[i])) { i++; continue; }
      let j = i;
      while (j < rows.length && changedRowKind(rows[j])) j++;
      const run = rows.slice(i, j);
      const removed = run.filter(r => changedRowKind(r) === 'del');
      const added = run.filter(r => changedRowKind(r) === 'ins');
      if (removed.length && added.length) {
        const after = rows[j] || null;
        run.forEach(r => tbody.removeChild(r));
        removed.concat(added).forEach(r => tbody.insertBefore(r, after));
      }
      i = j;
    }
  }
}

// A row's kind lives on its line-number cell: d2h-del (removed), d2h-ins
// (added). Context rows (d2h-cntx), hunk headers (d2h-info) and rows we add
// ourselves (comment markers, comment form) return null and act as boundaries.
function changedRowKind(row) {
  const cell = row.cells && row.cells[0];
  if (!cell) return null;
  if (cell.classList.contains('d2h-del')) return 'del';
  if (cell.classList.contains('d2h-ins')) return 'ins';
  return null;
}

function loadDiff(content, filePath) {
  console.log('[loadDiff] Called with', content ? content.length : 0, 'chars, filePath:', filePath);
  hideDiffLoading(); // The new diff has arrived — remove the loading indicator
  updatePrArrowStates(); // Recompute prev/next availability now that a PR is loaded
  if (!content || !content.trim()) {
    prInfo.textContent = 'Error: Empty diff file';
    resetButtons();
    return;
  }
  if (!content.includes('diff --git') && !content.includes('@@') && !content.includes('---')) {
    prInfo.textContent = 'Error: File does not appear to be a valid diff';
    resetButtons();
    return;
  }

  // A diff on screen means reviewing is under way — count it as session activity
  touchReviewSession(true);

  // Sort files by extension, then by name — filtered-out extensions go last
  const allExtsForSort = extractExtensionsFromDiff(content);
  const excludedForSort = allExtsForSort.filter(e => hiddenExtensions.includes(e));
  content = sortDiffByExtension(content, excludedForSort);

  currentDiff = content;
  currentDiffContent = content;
  currentDiffFilePath = filePath;
  allExtensionsInDiff = extractExtensionsFromDiff(content);
  if (filePath) currentFilePath = filePath;
  comments = [];
  expandedFiles.clear(); // manual expansions belong to the diff being replaced
  fileCommentCounts = {};
  parsedDiff = parseDiffLineNumbers(content);

  emptyState.style.display = 'none';
  diffContainer.style.display = 'block';
  if (reviewBodyContainer) reviewBodyContainer.style.display = 'block';
  contentDiv.classList.add('diff-loaded');
  console.log('[loadDiff] contentDiv:', contentDiv, 'classes right after add:', contentDiv.className);

  // If a diff is being loaded, the celebratory "All caught up!" screen must be
  // hidden — it would otherwise stay on top while a PR loads (e.g. when the user
  // presses the down arrow on the all-done screen).
  const allDoneEl = document.getElementById('all-done-state');
  if (allDoneEl) allDoneEl.style.display = 'none';

  resetButtons();

  // Use Diff2HtmlUI.draw() which handles hljs internally and preserves word-level del/ins tags
  const diff2htmlUi = new Diff2HtmlUI(diffContainer, content, {
    drawFileList: true,
    matching: 'words',
    outputFormat: currentDiffViewMode === 'split' ? 'side-by-side' : 'line-by-line',
    colorScheme: 'dark'
  }, typeof window.hljs !== 'undefined' ? window.hljs : undefined);
  diff2htmlUi.draw();
  diff2htmlUi.fileListToggle(false);
  regroupChangedRows(diffContainer);
  highlightUnrecognizedFiles();

  const fileCount = (content.match(/diff --git/g) || []).length;
  prInfo.innerHTML = `<strong>${fileCount} file${fileCount !== 1 ? 's' : ''}</strong> changed`;
  prNumberWrapper.style.display = 'inline-flex';
  prNumberWrapper.style.alignItems = 'center';
  prNumberWrapper.style.gap = '4px';

  const prMatch = currentFileName?.match(/pr[-_]?(\d+)/i) || currentFileName?.match(/(\d+)/);
  if (prMatch) {
    prNumberInput.value = prMatch[1];
  }

  addCommentButtons();
  addFileCommentButtons();
  addCopyFileNameButtons();
  populateFileSidebar();
  addContextButtons();
  addFileCollapseToggles();
  showReviewButtons();



  // Scroll to top when loading a new PR
  window.scrollTo(0, 0);

  // The description pane belongs to the PR that was on screen: close it. Its
  // scroll offset is reset when it next OPENS (openPrDescDropdown) — a write
  // here would be ignored, the element is display:none.
  const descDropdown = document.getElementById('pr-desc-dropdown');
  if (descDropdown) descDropdown.classList.remove('open');

  // Apply extension filter to diff view on initial load
  // Extensions in hiddenExtensions are collapsed on load
  const allExts = extractExtensionsFromDiff(currentDiffContent);
  const excludedExts = allExts.filter(e => hiddenExtensions.includes(e));
  collapseFilteredFiles(excludedExts);
  reorderCollapsedFilesLast();
  addFunctionPreviewHandlers();
  // Try to load saved draft
  if (currentFilePath) {
    loadSavedDraft(currentFilePath).then(draft => {
      if (draft) {
        restoreDraft(draft);
      }
    });
  }
}

// ===================== RESTORE DRAFT =====================

function restoreDraft(draft) {
  if (draft.prNumber) prNumberInput.value = draft.prNumber;
  if (draft.reviewBody) reviewBody.value = draft.reviewBody;

  const draftComments = draft.comments || [];
  console.log('[restoreDraft] Restoring', draftComments.length, 'comments');
  for (const c of draftComments) {
    if (!c._uid) c._uid = ++commentUidCounter;
    else commentUidCounter = Math.max(commentUidCounter, c._uid);

    // Both draft systems (file-based and PR-based) restore the same PR on a
    // single load. Keep only one copy so the two restores don't duplicate.
    const alreadyRestored = comments.some(x =>
      x.file === c.file && String(x.line) === String(c.line) && x.side === c.side &&
      x.level === c.level && x.text === c.text);
    if (alreadyRestored) continue;

    // ALWAYS keep the comment, even when its target line can't be found in the
    // rendered diff. Skipping it here used to be permanent: autoSaveDraft()
    // below overwrote the draft with the trimmed list, so the comment was gone
    // for good. renderLineCommentMarker() just leaves the marker out until the
    // line is visible again (e.g. after expanding context); the All Comments
    // panel keeps listing it in the meantime, and submit skips (and reports)
    // comments whose line is not in the PR diff.
    comments.push(c);
    if (c.level === 'file') {
      // Restore file-level comment marker
      renderFileCommentMarker(c);
    } else {
      // Restore line-level comment marker
      renderLineCommentMarker(c);
    }
  }
  // A restored comment must be visible: expand any collapsed file that holds one.
  for (const c of comments) expandFileForComment(c.file);
  updateCommentCount();
  updateCommentNav();
  autoSaveDraft(); // Save immediately to confirm draft is valid
}

// ===================== INLINE REVIEW COMMENTS =====================

// Track which comments are from the current user (to avoid re-posting)
let inlineReviewComments = [];
let currentInlineCommentIds = new Set();

async function fetchAndDisplayReviewComments(prNumber, repoKey) {
  try {
    const { comments, error } = await window.electronAPI.getReviewComments({ prNumber, repo: repoKey });
    if (error || !comments || comments.length === 0) return;

    // Guard: if user loaded a different PR while we were fetching, discard results
    if (currentPrNumber !== prNumber) return;

    // Group comments by file and line
    const commentsByFileLine = {};
    for (const comment of comments) {
      // Skip reply comments (they'll be shown as threads)
      if (comment.inReplyToId) continue;

      const key = `${comment.path}:${comment.line || comment.originalLine}`;
      if (!commentsByFileLine[key]) commentsByFileLine[key] = [];
      commentsByFileLine[key].push(comment);
    }

    // Also collect replies and attach to parent comments
    const repliesByParentId = {};
    for (const comment of comments) {
      if (comment.inReplyToId) {
        if (!repliesByParentId[comment.inReplyToId]) repliesByParentId[comment.inReplyToId] = [];
        repliesByParentId[comment.inReplyToId].push(comment);
      }
    }

    // Store all comment IDs to prevent re-posting
    inlineReviewComments = comments;
    currentInlineCommentIds = new Set(comments.map(c => c.id));

    // Insert comments into the diff
    insertInlineComments(commentsByFileLine, repliesByParentId);
  } catch (err) {
    console.error('[review-comments] fetch failed:', err);
  }
}

function insertInlineComments(commentsByFileLine, repliesByParentId) {
  if (!parsedDiff) return;

  const fileWrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');

  for (const wrapper of fileWrappers) {
    const fileNameEl = wrapper.querySelector('.d2h-file-name');
    const fileName = fileNameEl ? fileNameEl.textContent.trim() : '';

    // Get parsed diff data for this file
    const fileData = parsedDiff[fileName];
    if (!fileData) continue;

    // Process each side (LEFT=index 0, RIGHT=index 1)
    const sideDiffs = wrapper.querySelectorAll('.d2h-file-side-diff');
    sideDiffs.forEach((sideDiff, sideIndex) => {
      const isRight = sideIndex === 1;
      const sideData = isRight ? fileData.right : fileData.left;
      const side = isRight ? 'RIGHT' : 'LEFT';

      const codeLines = sideDiff.querySelectorAll('.d2h-code-side-line:not(.d2h-code-side-emptyplaceholder)');

      codeLines.forEach((lineEl, lineIndex) => {
        // Get the actual line number from parsedDiff
        const entry = sideData[lineIndex];
        if (!entry) return;
        const lineNum = entry.lineNum;

        // Check if there are comments for this file/line/side
        const key = `${fileName}:${lineNum}`;
        const lineComments = commentsByFileLine[key] || [];
        const relevantComments = lineComments.filter(c => {
          if (c.side === 'RIGHT' && !isRight) return false;
          if (c.side === 'LEFT' && isRight) return false;
          return true;
        });

        if (relevantComments.length === 0) return;

        // Create comment container
        const commentContainer = document.createElement('div');
        commentContainer.className = 'inline-review-comments';
        commentContainer.dataset.line = lineNum;
        commentContainer.dataset.file = fileName;
        commentContainer.dataset.side = side;

        for (const comment of relevantComments) {
          // Unresolved threads expand by default, resolved collapse
          const defaultExpanded = comment.resolved === false;
          const commentEl = createReviewCommentElement(comment, repliesByParentId, defaultExpanded);
          commentContainer.appendChild(commentEl);
        }

        // Insert after the line
        lineEl.parentNode.insertBefore(commentContainer, lineEl.nextSibling);
      });
    });
  }
}

// Build the grouped maps insertInlineComments* expects from the cached GitHub
// inline review comments. Same grouping fetchAndDisplayReviewComments uses, so
// re-insertion after a re-render shows exactly what the initial render showed.
function groupInlineReviewComments() {
  const commentsByFileLine = {};
  const repliesByParentId = {};
  for (const comment of inlineReviewComments || []) {
    if (comment.inReplyToId) {
      if (!repliesByParentId[comment.inReplyToId]) repliesByParentId[comment.inReplyToId] = [];
      repliesByParentId[comment.inReplyToId].push(comment);
    } else {
      const key = `${comment.path}:${comment.line || comment.originalLine}`;
      if (!commentsByFileLine[key]) commentsByFileLine[key] = [];
      commentsByFileLine[key].push(comment);
    }
  }
  return { commentsByFileLine, repliesByParentId };
}

// Re-insert this file's comment markers after its wrapper is re-rendered in
// place (e.g. by "Show more lines" / context expand). Replacing the wrapper
// destroys every marker that lived inside it, so we must re-render both the
// user's local draft comments (the `comments` array) and any GitHub inline
// review comments for this file.
function reinsertCommentsForFile(fileName) {
  // Local draft comments (the user's own)
  for (const c of comments) {
    if (c.file !== fileName) continue;
    if (c.level === 'file') {
      renderFileCommentMarker(c);
    } else {
      renderLineCommentMarker(c);
    }
  }

  // GitHub inline review comments for this file.
  if (!inlineReviewComments || inlineReviewComments.length === 0) return;
  const { commentsByFileLine, repliesByParentId } = groupInlineReviewComments();
  insertInlineCommentsForFile(fileName, commentsByFileLine, repliesByParentId);
}

// Re-insert EVERY comment marker after a full diff re-render
// (renderFilteredDiff). A full redraw throws away the whole diff DOM, which
// took every pending-comment marker and every GitHub inline comment with it —
// the data was still in `comments` / `inlineReviewComments`, but nothing put
// it back on screen, so comments looked deleted. Local markers are re-rendered
// from `comments`; GitHub inline comments are re-inserted per file by LINE
// NUMBER (insertInlineCommentsForFile), which stays correct after context
// expansion adds rows that parsedDiff doesn't know about.
function reinsertAllComments() {
  for (const c of comments) {
    if (c.level === 'file') {
      renderFileCommentMarker(c);
    } else {
      renderLineCommentMarker(c);
    }
  }

  if (!inlineReviewComments || inlineReviewComments.length === 0) return;
  const { commentsByFileLine, repliesByParentId } = groupInlineReviewComments();
  for (const wrapper of diffContainer.querySelectorAll('.d2h-file-wrapper')) {
    const nameEl = wrapper.querySelector('.d2h-file-name');
    if (!nameEl) continue;
    insertInlineCommentsForFile(nameEl.textContent.trim(), commentsByFileLine, repliesByParentId);
  }
}

// Insert inline review comments for a single named file only (used after a
// single file's wrapper is re-rendered in place). Looks up rows by LINE NUMBER
// (not array index) because context expansion adds rows the original parsedDiff
// doesn't know about.
function insertInlineCommentsForFile(fileName, commentsByFileLine, repliesByParentId) {
  const wrapper = Array.from(diffContainer.querySelectorAll('.d2h-file-wrapper')).find(w => {
    const nameEl = w.querySelector('.d2h-file-name');
    return nameEl && nameEl.textContent.trim() === fileName;
  });
  if (!wrapper) return;

  for (const [key, lineComments] of Object.entries(commentsByFileLine)) {
    const filePart = key.substring(0, key.lastIndexOf(':'));
    if (filePart !== fileName) continue;
    const lineNum = parseInt(key.substring(key.lastIndexOf(':') + 1), 10);
    if (!lineNum) continue;
    // Pick the side from the first comment; fall back to RIGHT.
    const side = lineComments[0].side === 'LEFT' ? 'LEFT' : 'RIGHT';

    const row = findDiffLineRow(fileName, lineNum, side);
    if (!row) continue;
    const lineEl = side === 'LEFT'
      ? row.querySelector('.d2h-code-line, .d2h-code-side-line.d2h-del, .d2h-code-side-line')
      : row.querySelector('.d2h-code-line, .d2h-code-side-line.d2h-ins, .d2h-code-side-line');
    if (!lineEl) continue;

    const commentContainer = document.createElement('div');
    commentContainer.className = 'inline-review-comments';
    commentContainer.dataset.line = lineNum;
    commentContainer.dataset.file = fileName;
    commentContainer.dataset.side = side;
    for (const comment of lineComments) {
      const defaultExpanded = comment.resolved === false;
      commentContainer.appendChild(createReviewCommentElement(comment, repliesByParentId, defaultExpanded));
    }
    lineEl.parentNode.insertBefore(commentContainer, lineEl.nextSibling);
  }
}

function createReviewCommentElement(comment, repliesByParentId, defaultExpanded = false) {
  const el = document.createElement('div');
  el.className = 'inline-review-comment' + (defaultExpanded ? '' : ' resolved-collapsed');
  el.dataset.commentId = comment.id;

  // Format the comment body (basic markdown)
  const bodyHtml = formatCommentBody(comment.body);

  // Get replies
  const replies = repliesByParentId[comment.id] || [];

  // Determine initial display state based on resolved status
  const repliesDisplay = replies.length > 0 ? (defaultExpanded ? 'block' : 'none') : 'none';
  const bodyDisplay = defaultExpanded ? 'block' : 'none';
  const toggleExpandedClass = defaultExpanded ? ' expanded' : '';

  el.innerHTML = `
    <div class="review-comment-header">
      <img class="review-comment-avatar" src="${escapeHtml(comment.authorAvatar)}" alt="${escapeHtml(comment.author)}">
      <span class="review-comment-author">${escapeHtml(comment.author)}</span>
      <span class="review-comment-date">${formatRelativeTime(comment.createdAt)}</span>
      ${replies.length > 0 || !defaultExpanded ? `
      <button class="review-comment-toggle${toggleExpandedClass}" title="${defaultExpanded ? 'Collapse thread' : 'Expand thread'}">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor">
          <path d="M4.427 7.427l3.396 3.396a.25.25 0 00.354 0l3.396-3.396A.25.25 0 0011.396 7H4.604a.25.25 0 00-.177.427z"/>
        </svg>
        ${replies.length > 0 ? `<span class="reply-count">${replies.length}</span>` : ''}
      </button>` : ''}
    </div>
    <div class="review-comment-body" style="display:${bodyDisplay}">${bodyHtml}</div>
    <div class="review-comment-replies" style="display:${repliesDisplay}">
      ${replies.map(reply => `
        <div class="inline-review-comment reply">
          <div class="review-comment-header">
            <img class="review-comment-avatar" src="${escapeHtml(reply.authorAvatar)}" alt="${escapeHtml(reply.author)}">
            <span class="review-comment-author">${escapeHtml(reply.author)}</span>
            <span class="review-comment-date">${formatRelativeTime(reply.createdAt)}</span>
          </div>
          <div class="review-comment-body">${formatCommentBody(reply.body)}</div>
        </div>
      `).join('')}
    </div>
  `;

  // Add toggle handler
  const toggleBtn = el.querySelector('.review-comment-toggle');
  const repliesContainer = el.querySelector('.review-comment-replies');
  const bodyContainer = el.querySelector('.review-comment-body');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      const isCurrentlyCollapsed = !toggleBtn.classList.contains('expanded');
      // Toggle body and replies together
      if (bodyContainer) bodyContainer.style.display = isCurrentlyCollapsed ? 'block' : 'none';
      if (repliesContainer) repliesContainer.style.display = isCurrentlyCollapsed ? 'block' : 'none';
      toggleBtn.classList.toggle('expanded', isCurrentlyCollapsed);
      el.classList.toggle('resolved-collapsed', !isCurrentlyCollapsed);
    });
  }

  return el;
}

function formatCommentBody(body) {
  if (!body) return '';
  // Basic markdown: bold, italic, code, links
  let html = escapeHtml(body);
  html = html.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*(.*?)\*/g, '<em>$1</em>');
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  // Markdown links: [text](url). The URL was escaped above, so un-escape it
  // and re-escape the parts that matter inside an href attribute.
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, url) => {
    const cleanUrl = url.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    if (!/^(https?):\/\//i.test(cleanUrl)) return m; // only http(s) links
    const safeUrl = escapeHtml(cleanUrl);
    return `<a href="${safeUrl}" class="external-link">${text}</a>`;
  });
  html = html.replace(/\n/g, '<br>');
  return html;
}

function formatRelativeTime(dateStr) {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now - date;
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays < 30) return `${diffDays}d ago`;
  return date.toLocaleDateString();
}

// Check if a comment ID is from a fetched review comment (to prevent re-posting)
function isReviewComment(commentId) {
  return currentInlineCommentIds.has(commentId);
}

// ===================== LINE COMMENT BUTTONS =====================

function addCommentButtons() {
  const fileWrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
  fileWrappers.forEach(wrapper => {
    const sideDiffs = wrapper.querySelectorAll('.d2h-file-side-diff');
    if (sideDiffs.length > 0) {
      // Side-by-side mode
      sideDiffs.forEach((sideDiff, index) => {
        const isRight = index % 2 === 1;
        const lines = sideDiff.querySelectorAll('.d2h-code-side-line:not(.d2h-code-side-emptyplaceholder)');
        lines.forEach(line => {
          // Navigate up to the <tr> to find the sibling line number cell
          // (diff2html puts .d2h-code-side-linenumber in a <td> sibling, not inside the <div class="d2h-code-side-line">)
          const row = line.closest('tr');
          if (!row) return;
          const lineNumEl = row.querySelector('.d2h-code-side-linenumber');
          if (!lineNumEl) return;
          const numText = lineNumEl.textContent.trim();
          if (!numText || !/^\d+$/.test(numText)) return;

          // Skip if this line already has a comment button
          if (lineNumEl.querySelector('.line-comment-btn')) return;

          const btn = document.createElement('button');
          btn.className = 'line-comment-btn';
          btn.textContent = '+';
          btn.title = 'Add comment (Cmd+Enter to submit)';
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            openCommentDialog(line, btn, isRight, e);
          });
          lineNumEl.appendChild(btn);
        });
      });
    } else {
      // Unified (line-by-line) mode
      const lines = wrapper.querySelectorAll('.d2h-code-line');
      lines.forEach(line => {
        // Only add comment button if line has a valid line number
        const row = line.closest('tr');
        if (!row) return;
        const linenumEl = row.querySelector('.d2h-code-linenumber');
        if (!linenumEl) return;
        const numText = linenumEl.textContent.trim();
        if (!numText || !/^\d+$/.test(numText)) return;

        // Skip if this line already has a comment button
        if (linenumEl.querySelector('.line-comment-btn')) return;

        const btn = document.createElement('button');
        btn.className = 'line-comment-btn';
        btn.textContent = '+';
        btn.title = 'Add comment (Cmd+Enter to submit)';
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          e.preventDefault();
          // Determine side from parent td class: d2h-del=LEFT, d2h-ins=RIGHT
          const td = line.closest('td');
          const isRight = td ? td.classList.contains('d2h-ins') : (row ? row.querySelector('.d2h-code-linenumber.d2h-ins') !== null : false);
          openCommentDialog(line, btn, isRight, e);
        });
        linenumEl.appendChild(btn);
      });
    }
  });
}

// ===================== FILE-LEVEL COMMENT BUTTONS =====================

function addFileCommentButtons() {
  const fileWrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
  fileWrappers.forEach(wrapper => {
    const header = wrapper.querySelector('.d2h-file-header');
    if (!header) return;
    const fileNameEl = header.querySelector('.d2h-file-name');
    const fileName = fileNameEl ? fileNameEl.textContent.trim() : 'unknown';
    addFileCommentButtonsForWrapper(wrapper, fileName);
  });
}

function addFileCommentButtonsForWrapper(wrapper, fileName) {
  const header = wrapper.querySelector('.d2h-file-header');
  if (!header) return;

  // Make file name clickable to open in editor
  const fileNameEl = header.querySelector('.d2h-file-name');
  if (fileNameEl) {
    fileNameEl.style.cursor = 'pointer';
    fileNameEl.title = 'Click to open in editor';
    fileNameEl.addEventListener('click', (e) => {
      e.stopPropagation();
      // Get the first line number shown in this file's diff
      const firstLine = wrapper.querySelector('.d2h-code-linenumber, .d2h-code-side-linenumber');
      let line = 1;
      if (firstLine) {
        // Get the actual line number from parsedDiff if available
        const num = parseInt(firstLine.textContent.trim());
        if (!isNaN(num) && num > 0) line = num;
      }
      console.log(`[editor] Opening ${fileName} at line ${line}`);
      window.electronAPI.openFileInEditor({ filePath: fileName, line });
    });
  }

  const btn = document.createElement('button');
  btn.className = 'file-comment-btn';
  btn.dataset.fileName = fileName;
  btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/></svg> <span class="comment-count" style="display:none">0</span>';
  btn.title = 'Add file-level comment (Cmd+Enter to submit)';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    openFileCommentDialog(wrapper, fileName);
  });
  header.appendChild(btn);
}

// ===================== COPY FILE NAME BUTTONS =====================

function addCopyFileNameButtons() {
  const fileHeaders = document.querySelectorAll('.d2h-file-header');
  fileHeaders.forEach(header => {
    addCopyFileNameButtonForHeader(header);
    addOpenFileButtonForHeader(header);
  });
}

function addCopyFileNameButtonForHeader(header) {
  // Skip if already has a copy button
  if (header.querySelector('.copy-file-name-btn')) return;

  const fileNameEl = header.querySelector('.d2h-file-name');
  if (!fileNameEl) return;

  const copyBtn = document.createElement('button');
  copyBtn.className = 'copy-file-name-btn';
  copyBtn.title = 'Copy file path';
  copyBtn.innerHTML = '<svg viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg><span class="copy-feedback">Copied!</span>';

  copyBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    const filePath = fileNameEl.textContent.trim();
    // Use the main-process clipboard via IPC — navigator.clipboard in Electron
    // renderers fails without clipboard-write permission (shows 'Failed to copy').
    window.electronAPI.copyText(filePath).then((ok) => {
      if (ok) {
        showToast('Copied: ' + filePath, 'info', 2000);
      } else {
        showToast('Failed to copy file path', 'error', 3000);
      }
    }).catch(err => {
      console.error('Failed to copy file path:', err);
      showToast('Failed to copy file path', 'error', 3000);
    });
  });

  // Insert right after the file name (before stats)
  fileNameEl.after(copyBtn);
}

// ===================== OPEN FULL FILE (viewer dialog) =====================
// Header button that opens a file's ENTIRE content in a dialog. The diff only
// shows hunks around the changes; reviewers often need to read the whole file.
// Comes with syntax highlighting and its own Cmd+F find bar (page-level find
// would also count matches in the diff behind the dialog).

// Only languages bundled in hljs-bundle.js (see that file's registerLanguage
// list) — asking hljs for an unregistered language throws.
const FILE_VIEWER_LANG = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript', json: 'json',
  css: 'css', less: 'css', scss: 'css', sass: 'css',
  html: 'html', htm: 'html', xhtml: 'html', tpl: 'html', twig: 'html',
  xml: 'xml', svg: 'xml', vue: 'xml', xsl: 'xml',
  md: 'markdown', markdown: 'markdown', yml: 'yaml', yaml: 'yaml',
  py: 'python', rb: 'ruby', php: 'php',
  sh: 'bash', zsh: 'bash', bash: 'bash', fish: 'bash',
  sql: 'sql', pl: 'perl', pm: 'perl', cgi: 'perl', t: 'perl', pod: 'perl',
  go: 'go', rs: 'rust', java: 'java', c: 'c', h: 'c',
  cpp: 'cpp', cc: 'cpp', hpp: 'cpp', hxx: 'cpp',
  ini: 'ini', conf: 'ini', cfg: 'ini', env: 'ini', toml: 'ini',
  mk: 'makefile'
};
const FILE_VIEWER_MAX_CHARS = 1500000;
const FILE_VIEWER_MAX_LINES = 20000;

// Find state for the dialog's own find bar.
let fvState = { fileName: null, matches: [], index: -1 };

function addOpenFileButtonForHeader(header) {
  if (header.querySelector('.open-file-btn')) return;
  const fileNameEl = header.querySelector('.d2h-file-name');
  if (!fileNameEl) return;

  const btn = document.createElement('button');
  btn.className = 'open-file-btn';
  btn.title = 'Open full file (Cmd+F to search)';
  btn.innerHTML = '<svg viewBox="0 0 24 24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>' +
    '<path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/></svg>';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    openFullFileViewer(fileNameEl.textContent.trim());
  });
  // Sits right after the copy-path button (same anchor logic as that button).
  const anchor = header.querySelector('.copy-file-name-btn') || fileNameEl;
  anchor.after(btn);
}

function isFileViewerOpen() {
  const overlay = document.getElementById('file-viewer-overlay');
  return !!(overlay && overlay.style.display !== 'none');
}

function closeFullFileViewer() {
  fvState = { fileName: null, matches: [], index: -1 };
  // Drop custom highlights so they don't paint over the diff behind us.
  if (window.CSS && CSS.highlights) {
    CSS.highlights.delete('fv-find');
    CSS.highlights.delete('fv-find-active');
  }
  const overlay = document.getElementById('file-viewer-overlay');
  if (overlay) overlay.remove();
}

function openFullFileViewer(fileName) {
  if (!fileName) return;
  if (!currentRepoPath) {
    showToast('No repository available', 'error', 3000);
    return;
  }
  closeFullFileViewer();

  const overlay = document.createElement('div');
  overlay.className = 'file-viewer-overlay';
  overlay.id = 'file-viewer-overlay';
  overlay.style.display = 'flex';
  overlay.innerHTML = `
    <div class="fv-dialog" role="dialog" aria-label="Full file viewer">
      <div class="fv-header">
        <span class="fv-file-icon">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>
        </span>
        <span class="fv-title" title="Full file"></span>
        <span class="fv-ref" id="fv-ref-label"></span>
        <div class="fv-find" id="fv-find-bar" style="display:none">
          <input id="fv-find-input" type="text" placeholder="Find in file" spellcheck="false" autocomplete="off">
          <span class="fv-find-count" id="fv-find-count">0/0</span>
          <button class="fv-find-btn" id="fv-find-prev" title="Previous match (Shift+Cmd+G)">▲</button>
          <button class="fv-find-btn" id="fv-find-next" title="Next match (Cmd+G)">▼</button>
          <button class="fv-find-btn" id="fv-find-close" title="Close find (Esc)">✕</button>
        </div>
        <span class="fv-spacer"></span>
        <button class="fv-icon-btn" id="fv-find-open" title="Find in file (Cmd+F)">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/></svg>
        </button>
        <button class="fv-icon-btn" id="fv-close" title="Close (Esc)">✕</button>
      </div>
      <div class="fv-body" id="fv-body"><div class="fv-loading">Loading…</div></div>
    </div>`;
  document.body.appendChild(overlay);

  overlay.querySelector('#fv-close').addEventListener('click', closeFullFileViewer);
  overlay.querySelector('#fv-find-open').addEventListener('click', fileViewerFindOpen);
  overlay.querySelector('#fv-find-close').addEventListener('click', fileViewerCloseFind);
  overlay.querySelector('#fv-find-prev').addEventListener('click', () => fvGo(-1));
  overlay.querySelector('#fv-find-next').addEventListener('click', () => fvGo(1));
  // Click on the backdrop (outside the dialog) closes it.
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) closeFullFileViewer();
  });

  const findInput = overlay.querySelector('#fv-find-input');
  let fvDebounce = null;
  findInput.addEventListener('input', () => {
    clearTimeout(fvDebounce);
    fvDebounce = setTimeout(fileViewerRunFind, 120);
  });
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); fvGo(e.shiftKey ? -1 : 1); return; }
    if (e.key === 'Escape') { e.preventDefault(); fileViewerCloseFind(); return; }
    const isMeta = e.metaKey || e.ctrlKey;
    if (isMeta && (e.key === 'g' || e.key === 'G')) { e.preventDefault(); fvGo(e.shiftKey ? -1 : 1); }
  });

  const titleEl = overlay.querySelector('.fv-title');
  titleEl.textContent = fileName;
  titleEl.title = fileName;

  const ref = currentHeadSha || 'HEAD';
  const body = document.getElementById('fv-body');
  body.innerHTML = '<div class="fv-loading">Loading ' + escapeHtml(fileName) + '…</div>';

  window.electronAPI.readFileContent(currentRepoPath, fileName, ref).then((result) => {
    if (!isFileViewerOpen()) return; // dialog was closed while loading
    renderFileViewerContent(fileName, result || {});
  }).catch((err) => {
    console.error('[file-viewer] readFileContent failed:', err);
    if (!isFileViewerOpen()) return;
    const b = document.getElementById('fv-body');
    if (b) b.innerHTML = '<div class="fv-loading fv-error">' + escapeHtml('Failed to load file: ' + (err && err.message ? err.message : err)) + '</div>';
  });
}

// Split hljs HTML on newlines, re-opening any still-open tags at the start of
// each line so every line can live in its own element.
function splitHighlightedLines(html) {
  const lines = [];
  let current = '';
  const openTags = [];
  const tagRe = /<[^>]+>/g;
  let lastIndex = 0;
  let m;
  const pushText = (text) => {
    const parts = text.split('\n');
    for (let i = 0; i < parts.length; i++) {
      current += parts[i];
      if (i < parts.length - 1) {
        lines.push(current);
        current = openTags.join('');
      }
    }
  };
  while ((m = tagRe.exec(html)) !== null) {
    pushText(html.slice(lastIndex, m.index));
    const tag = m[0];
    if (tag.startsWith('</')) openTags.pop();
    else if (/^<[a-zA-Z]/.test(tag) && !tag.endsWith('/>')) openTags.push(tag);
    current += tag;
    lastIndex = tagRe.lastIndex;
  }
  pushText(html.slice(lastIndex));
  lines.push(current);
  return lines;
}

function detectFileLanguage(fileName, content) {
  if (!window.hljs) return null;
  const pick = (name) => (window.hljs.getLanguage(name) ? name : null);
  const base = String(fileName || '').split('/').pop() || '';
  if (/^makefile$/i.test(base)) return pick('makefile');
  if (/^dockerfile$/i.test(base)) return pick('dockerfile');
  const ext = base.includes('.') ? base.split('.').pop().toLowerCase() : '';
  if (FILE_VIEWER_LANG[ext]) {
    const lang = pick(FILE_VIEWER_LANG[ext]);
    if (lang) return lang;
  }
  const head = String(content || '').split('\n').slice(0, 40).join('\n');
  // Extensionless Perl CGI scripts (Pitfall 62): check the shebang/imports.
  if (/^#!.*\bperl\b/m.test(head) || /^\s*use\s+(strict|warnings)\b/m.test(head)) {
    const perl = pick('perl');
    if (perl) return perl;
  }
  try {
    // Let hljs guess for everything else (Pitfall 73).
    const guess = window.hljs.highlightAuto(head.slice(0, 4000));
    if (guess.language && guess.relevance > 5) return pick(guess.language);
  } catch (err) { /* fall through to plain text */ }
  return null;
}

function renderFileViewerContent(fileName, result) {
  const body = document.getElementById('fv-body');
  if (!body) return;
  body.innerHTML = '';
  fvState = { fileName, matches: [], index: -1 };

  const refLabel = document.getElementById('fv-ref-label');
  if (refLabel) refLabel.textContent = result.ref ? (result.ref.length > 12 ? result.ref.slice(0, 12) : result.ref) : '';

  if (result.error) {
    body.innerHTML = '<div class="fv-loading fv-error">' + escapeHtml(result.error) + '</div>';
    return;
  }

  let text = String(result.content || '');
  if (text.endsWith('\n')) text = text.slice(0, -1); // no phantom last line
  const rawLines = text.split('\n');

  // Highlight the whole file once, then split it per line. Very large files
  // are shown as plain text instead — hljs on a megabyte of minified JS takes
  // seconds and would freeze the dialog.
  const canHighlight = !!window.hljs && text.length <= FILE_VIEWER_MAX_CHARS &&
                       rawLines.length <= FILE_VIEWER_MAX_LINES;
  let htmlLines = null;
  let lang = null;
  if (canHighlight) {
    lang = detectFileLanguage(fileName, text);
    if (lang) {
      try {
        htmlLines = splitHighlightedLines(window.hljs.highlight(text, { language: lang, ignoreIllegals: true }).value);
      } catch (err) {
        console.warn('[file-viewer] highlight failed:', err.message);
        htmlLines = null;
        lang = null;
      }
    }
  }

  const frag = document.createDocumentFragment();
  for (let i = 0; i < rawLines.length; i++) {
    const row = document.createElement('div');
    row.className = 'fv-line';
    const num = document.createElement('span');
    num.className = 'fv-num';
    num.textContent = String(i + 1);
    const code = document.createElement('span');
    code.className = 'fv-code hljs';
    if (htmlLines && htmlLines[i] !== undefined) code.innerHTML = htmlLines[i];
    else code.textContent = rawLines[i];
    row.appendChild(num);
    row.appendChild(code);
    frag.appendChild(row);
  }
  body.appendChild(frag);

  const status = document.createElement('div');
  status.className = 'fv-status';
  const bits = [rawLines.length + ' lines'];
  if (lang) bits.push(lang); else bits.push('plain text');
  if (result.note) bits.push(result.note);
  if (!canHighlight && rawLines.length > 0) bits.push('large file shown without highlighting');
  status.textContent = bits.join('  ·  ');
  body.appendChild(status);

  body.scrollTop = 0;
}

// ---- find bar inside the viewer ----

function fileViewerFindOpen() {
  const bar = document.getElementById('fv-find-bar');
  if (!bar) return;
  const wasHidden = bar.style.display === 'none';
  bar.style.display = 'flex';
  if (!wasHidden) return; // already open — don't steal the caret (Cmd+F can fire twice)
  const input = document.getElementById('fv-find-input');
  input.focus();
  input.select();
  if (input.value) fileViewerRunFind();
}

// Returns true if a find bar was actually open (and got closed).
function fileViewerCloseFind() {
  const bar = document.getElementById('fv-find-bar');
  if (!bar || bar.style.display === 'none') return false;
  bar.style.display = 'none';
  const input = document.getElementById('fv-find-input');
  if (input) input.value = '';
  fvState.matches = [];
  fvState.index = -1;
  fvPaint();
  fvUpdateCount();
  return true;
}

function fileViewerRunFind() {
  const input = document.getElementById('fv-find-input');
  const body = document.getElementById('fv-body');
  const query = input ? input.value : '';
  fvState.matches = [];
  fvState.index = -1;
  if (query && body) fvState.matches = fvCollectMatches(body, query);
  if (fvState.matches.length) fvState.index = 0;
  fvPaint();
  fvUpdateCount();
  fvScrollToActive();
}

// Every match must sit inside a single text node, so a match never spans two
// lines. Line-number gutters are excluded — only .fv-code is searched.
function fvCollectMatches(root, query) {
  const ranges = [];
  const needle = query.toLowerCase();
  const nodes = root.querySelectorAll('.fv-code');
  for (const node of nodes) {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, null);
    let textNode;
    while ((textNode = walker.nextNode())) {
      const text = textNode.nodeValue || '';
      if (!text) continue;
      const lower = text.toLowerCase();
      let idx = lower.indexOf(needle);
      while (idx !== -1) {
        const r = document.createRange();
        r.setStart(textNode, idx);
        r.setEnd(textNode, idx + needle.length);
        ranges.push(r);
        if (ranges.length >= 5000) return ranges;
        idx = lower.indexOf(needle, idx + Math.max(1, needle.length));
      }
    }
  }
  return ranges;
}

function fvPaint() {
  const active = fvState.matches[fvState.index];
  if (!(window.CSS && CSS.highlights)) {
    // Older Chromium: at least select the active match.
    if (active && window.getSelection) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(active);
    }
    return;
  }
  CSS.highlights.delete('fv-find');
  CSS.highlights.delete('fv-find-active');
  if (fvState.matches.length) CSS.highlights.set('fv-find', new Highlight(...fvState.matches));
  if (active) CSS.highlights.set('fv-find-active', new Highlight(active));
}

function fvUpdateCount() {
  const count = document.getElementById('fv-find-count');
  if (!count) return;
  count.textContent = fvState.matches.length
    ? (fvState.index + 1) + '/' + fvState.matches.length
    : '0/0';
  count.classList.toggle('no-match',
    document.getElementById('fv-find-input') && document.getElementById('fv-find-input').value !== ''
      && fvState.matches.length === 0);
}

function fvGo(delta) {
  const n = fvState.matches.length;
  if (!n) return;
  fvState.index = ((fvState.index + delta) % n + n) % n;
  fvPaint();
  fvUpdateCount();
  fvScrollToActive();
}

function fvScrollToActive() {
  const body = document.getElementById('fv-body');
  const r = fvState.matches[fvState.index];
  if (!body || !r) return;
  const rect = r.getBoundingClientRect();
  const box = body.getBoundingClientRect();
  if (rect.top < box.top + 8 || rect.bottom > box.bottom - 8) {
    body.scrollTop += (rect.top - box.top) - (box.height / 3);
  }
}

// Wrapper-specific versions for targeted DOM updates (context expand)
function addCommentButtonsForWrapper(wrapper, fileName) {
  const sideDiffs = wrapper.querySelectorAll('.d2h-file-side-diff');
  if (sideDiffs.length > 0) {
    sideDiffs.forEach((sideDiff, index) => {
      const isRight = index % 2 === 1;
      const lines = sideDiff.querySelectorAll('.d2h-code-side-line:not(.d2h-code-side-emptyplaceholder)');
      lines.forEach(line => {
        const row = line.closest('tr');
        if (!row) return;
        const lineNumEl = row.querySelector('.d2h-code-side-linenumber');
        if (!lineNumEl || lineNumEl.querySelector('.line-comment-btn')) return;
        const btn = document.createElement('button');
        btn.className = 'line-comment-btn';
        btn.title = 'Add comment (Cmd+Enter to submit)';
        btn.textContent = '+';
        btn.addEventListener('click', (e) => {
        	e.stopPropagation();
        	e.preventDefault();
        	openCommentDialog(line, btn, isRight, e);
        });
        lineNumEl.appendChild(btn);
        });
    });
  } else {
    const lines = wrapper.querySelectorAll('.d2h-code-line:not(.d2h-code-line-emptyplaceholder)');
    lines.forEach(line => {
      const row = line.closest('tr');
      if (!row) return;
      const lineNumEl = row.querySelector('.d2h-code-linenumber');
      if (!lineNumEl || lineNumEl.querySelector('.line-comment-btn')) return;
      const btn = document.createElement('button');
      btn.className = 'line-comment-btn';
      btn.title = 'Add comment (Cmd+Enter to submit)';
      btn.textContent = '+';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        // Determine side from parent td class: d2h-del=LEFT, d2h-ins=RIGHT
        const td = line.closest('td');
        const isRight = td ? td.classList.contains('d2h-ins') : (row ? row.querySelector('.d2h-code-linenumber.d2h-ins') !== null : false);
        openCommentDialog(line, btn, isRight, e);
      });
      lineNumEl.appendChild(btn);
    });
  }
}

function addContextButtonsForWrapper(wrapper, fileName) {
  if (!fileContextLevels.has(fileName)) {
    fileContextLevels.set(fileName, CONTEXT_INITIAL);
  }
  const header = wrapper.querySelector('.d2h-file-header');
  const btnUp = document.createElement('button');
  btnUp.className = 'context-expand-btn';
  btnUp.dataset.fileName = fileName;
  btnUp.dataset.direction = 'up';
  btnUp.innerHTML = `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M3.22 9.78a.75.75 0 010-1.06l4.25-4.25a.75.75 0 011.06 0l4.25 4.25a.75.75 0 01-1.06 1.06L8 6.06 4.28 9.78a.75.75 0 01-1.06 0z"/></svg> Show more lines above`;
  btnUp.addEventListener('click', () => handleContextExpand(fileName, wrapper));
  const btnDown = document.createElement('button');
  btnDown.className = 'context-expand-btn';
  btnDown.dataset.fileName = fileName;
  btnDown.dataset.direction = 'down';
  btnDown.innerHTML = `Show more lines below <svg viewBox="0 0 16 16" fill="currentColor"><path d="M12.78 5.22a.75.75 0 010 1.06l-4.25 4.25a.75.75 0 01-1.06 0L3.22 6.28a.75.75 0 111.06-1.06L8 8.94l3.72-3.72a.75.75 0 011.06 0z"/></svg>`;
  btnDown.addEventListener('click', () => handleContextExpand(fileName, wrapper));
  if (header && header.nextSibling) {
    wrapper.insertBefore(btnUp, header.nextSibling);
  } else if (header) {
    header.after(btnUp);
  }
  wrapper.appendChild(btnDown);
  addInterHunkExpandButtons(fileName, wrapper);
  updateContextButtonStates(fileName, wrapper);
}

// ===================== CONTEXT EXPAND BUTTONS =====================

const CONTEXT_INCREMENT = 6;
const CONTEXT_INITIAL = 3;
const CONTEXT_MAX = 60;

function addContextButtons() {
  // Remove all existing context expand buttons first to prevent accumulation
  diffContainer.querySelectorAll('.context-expand-btn').forEach(b => b.remove());

  const fileWrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');

  fileWrappers.forEach(wrapper => {
    const fileNameEl = wrapper.querySelector('.d2h-file-name');
    const fileName = fileNameEl ? fileNameEl.textContent.trim() : 'unknown';

    // Initialize context level if not set
    if (!fileContextLevels.has(fileName)) {
      fileContextLevels.set(fileName, CONTEXT_INITIAL);
    }

    // Get the diff content area (everything after the header)
    const header = wrapper.querySelector('.d2h-file-header');
    const diffContent = wrapper.querySelector('.d2h-files-diff') || wrapper.querySelector('.d2h-file-diff');

    // Create "Show more above" button (up chevron)
    const btnUp = document.createElement('button');
    btnUp.className = 'context-expand-btn';
    btnUp.dataset.fileName = fileName;
    btnUp.dataset.direction = 'up';
    btnUp.innerHTML = `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M3.22 9.78a.75.75 0 010-1.06l4.25-4.25a.75.75 0 011.06 0l4.25 4.25a.75.75 0 01-1.06 1.06L8 6.06 4.28 9.78a.75.75 0 01-1.06 0z"/></svg> Show more lines above`;
    btnUp.addEventListener('click', () => handleContextExpand(fileName, wrapper));

    // Create "Show more below" button (down chevron)
    const btnDown = document.createElement('button');
    btnDown.className = 'context-expand-btn';
    btnDown.dataset.fileName = fileName;
    btnDown.dataset.direction = 'down';
    btnDown.innerHTML = `Show more lines below <svg viewBox="0 0 16 16" fill="currentColor"><path d="M12.78 5.22a.75.75 0 010 1.06l-4.25 4.25a.75.75 0 01-1.06 0L3.22 6.28a.75.75 0 111.06-1.06L8 8.94l3.72-3.72a.75.75 0 011.06 0z"/></svg>`;
    btnDown.addEventListener('click', () => handleContextExpand(fileName, wrapper));

    // Insert "Expand up" after the file header (not above it)
    if (header && header.nextSibling) {
      wrapper.insertBefore(btnUp, header.nextSibling);
    } else if (header) {
      header.after(btnUp);
    } else {
      wrapper.insertBefore(btnUp, wrapper.firstChild);
    }

    // Insert "Expand down" as the last child of the wrapper
    wrapper.appendChild(btnDown);

    // Add expand buttons between hunk gaps (rows with empty line numbers on both sides)
    addInterHunkExpandButtons(fileName, wrapper);

    // Update disabled state
    updateContextButtonStates(fileName, wrapper);
  });
}

function addInterHunkExpandButtons(fileName, wrapper) {
  // Hunk boundaries are d2h-info rows containing @@ headers.
  // Select ONLY the @@ code cell (td.d2h-info:not(.d2h-code-linenumber)) — one
  // per hunk. Using 'tr .d2h-info' matches TWO cells per hunk (the line-number
  // cell ALSO carries d2h-info), which made hunkIndex double-count and placed
  // an expand button on the FIRST hunk too — duplicating the "Show more lines
  // above" button. Replace the @@ header text with an expand button (skip the
  // first hunk header since the file already has top/bottom expand buttons).
  const infoRows = wrapper.querySelectorAll('td.d2h-info:not(.d2h-code-linenumber)');
  let hunkIndex = 0;
  for (const codeCell of infoRows) {
    const row = codeCell.closest('tr');
    if (!row) continue;
    hunkIndex++;
    // Skip the first @@ header — expand buttons at file top/bottom cover that
    if (hunkIndex <= 1) continue;

    // Replace the @@ text with a compact expand button
    if (!codeCell) continue;
    const origText = codeCell.textContent.trim();
    codeCell.innerHTML = '';
    const btn = document.createElement('button');
    btn.className = 'context-expand-btn context-expand-inter';
    btn.dataset.fileName = fileName;
    btn.title = origText;
    btn.innerHTML = `<svg viewBox="0 0 16 16" fill="currentColor" width="12" height="12"><path d="M8 2a.75.75 0 01.75.75v4.5h4.5a.75.75 0 010 1.5h-4.5v4.5a.75.75 0 01-1.5 0v-4.5h-4.5a.75.75 0 010-1.5h4.5v-4.5A.75.75 0 018 2z"/></svg> Expand context`;
    btn.addEventListener('click', () => handleContextExpand(fileName, wrapper));
    codeCell.appendChild(btn);
    codeCell.style.textAlign = 'center';
    codeCell.style.padding = '2px 0';
  }
}

function updateContextButtonStates(fileName, wrapper) {
  const ctxLevel = fileContextLevels.get(fileName) || CONTEXT_INITIAL;
  const maxReached = ctxLevel >= CONTEXT_MAX;

  const btnUp = wrapper.querySelector('.context-expand-btn[data-direction="up"]');
  const btnDown = wrapper.querySelector('.context-expand-btn[data-direction="down"]');

  // Parse hunk headers to check if we're already at file boundaries
  const hunkHeaders = wrapper.querySelectorAll('.d2h-code-line-ins');
  const hunkLines = [];
  wrapper.querySelectorAll('.d2h-code-linenumber .line-num1, .d2h-code-linenumber .line-num2').forEach(el => {
    const num = parseInt(el.textContent.trim(), 10);
    if (!isNaN(num)) hunkLines.push(num);
  });

  // Check if first hunk starts near line 1 (no more above to show)
  const firstHunkHeaders = wrapper.querySelectorAll('.d2h-code-line-ins');
  let startsAtTop = false;
  let endsAtBottom = false;

  // Parse @@ headers to find the range of the diff
  const diffTable = wrapper.querySelector('.d2h-diff-table');
  let firstOldStart = Infinity, lastOldEnd = 0;
  if (diffTable) {
    const allRows = diffTable.querySelectorAll('tbody tr');
    for (const row of allRows) {
      const insCell = row.querySelector('.d2h-ins');
      if (insCell) {
        const match = insCell.textContent.match(/@@ -(\d+),?(\d*) \+(\d+),?(\d*) @@/);
        if (match) {
          const oldStart = parseInt(match[1], 10);
          const oldCount = parseInt(match[2] || '1', 10);
          const newStart = parseInt(match[3], 10);
          const newCount = parseInt(match[4] || '1', 10);
          if (oldStart < firstOldStart) firstOldStart = oldStart;
          const oldEnd = oldStart + oldCount;
          const newEnd = newStart + newCount;
          if (oldEnd > lastOldEnd) lastOldEnd = oldEnd;
          if (newEnd > lastOldEnd) lastOldEnd = newEnd;
          if (oldStart <= 1 || newStart <= 1) startsAtTop = true;
        }
      }
    }
  }

  // Check last line number in the diff table
  if (diffTable) {
    const lineNums = diffTable.querySelectorAll('.line-num1, .line-num2');
    let maxLine = 0;
    lineNums.forEach(el => {
      const num = parseInt(el.textContent.trim(), 10);
      if (!isNaN(num) && num > maxLine) maxLine = num;
    });
    // If max visible line is close to the last hunk end, we're at the bottom
    if (maxLine > 0 && lastOldEnd > 0 && maxLine >= lastOldEnd - 1) {
      endsAtBottom = true;
    }
  }

  // If max context reached, also consider it at boundaries (nothing more to fetch)
  if (maxReached) {
    startsAtTop = true;
    endsAtBottom = true;
  }

  if (btnUp) {
    if (startsAtTop) {
      btnUp.style.display = 'none';
    } else {
      btnUp.style.display = '';
      btnUp.disabled = maxReached;
    }
  }

  if (btnDown) {
    if (endsAtBottom) {
      btnDown.style.display = 'none';
    } else {
      btnDown.style.display = '';
      btnDown.disabled = maxReached;
    }
  }
}

async function handleContextExpand(fileName) {
  // Increase context for this file
  const current = fileContextLevels.get(fileName) || CONTEXT_INITIAL;
  if (current >= CONTEXT_MAX) return;

  const newContext = Math.min(current + CONTEXT_INCREMENT, CONTEXT_MAX);
  fileContextLevels.set(fileName, newContext);

  // If no repo path available, we can't fetch from git — just re-render with default
  if (!currentRepoPath) {
    console.warn('[context-expand] No repoPath available, cannot fetch expanded diff');
    return;
  }

  // Fetch expanded diff for this file from git
  try {
    const result = await window.electronAPI.expandDiffContext({
      repoPath: currentRepoPath,
      filePath: fileName,
      contextLines: newContext,
      baseSha: currentBaseSha,
      headSha: currentHeadSha,
      sinceReviewRef: currentSinceReviewRef,
      residueRanges: currentResidueRanges
    });

    if (result.error) {
      console.error('[context-expand] Failed:', result.error);
      return;
    }

    // Replace this file's section in currentDiffContent
    if (result.content && currentDiffContent) {
      currentDiffContent = replaceFileInDiff(currentDiffContent, fileName, result.content);

      // Re-render ONLY this file's wrapper in place. Rendering the whole diff
      // (renderFilteredDiff) destroys all DOM and causes the view to jump, even
      // with scroll-anchor compensation. Swapping a single file's wrapper keeps
      // every other file and the scroll position untouched.
      renderSingleFileInPlace(fileName, result.content);
    }
  } catch (err) {
    console.error('[context-expand] Error:', err);
  }
}

// Re-render a single file's diff section in place, replacing only that file's
// .d2h-file-wrapper node in the DOM. Everything else — including scroll position
// and all other file wrappers — is left alone, so expanding context no longer
// makes the view jump.
function renderSingleFileInPlace(fileName, fileDiff) {
  const container = document.getElementById('diff-container');
  if (!container) return;

  // Find the existing wrapper for this file
  const oldWrapper = Array.from(container.querySelectorAll('.d2h-file-wrapper')).find(w => {
    const nameEl = w.querySelector('.d2h-file-name');
    return nameEl && nameEl.textContent.trim() === fileName;
  });
  if (!oldWrapper) {
    // File not currently rendered (e.g. filtered out) — fall back to full re-render
    renderFilteredDiff();
    return;
  }

  // Preserve an open, unposted comment draft in this file across the swap
  const openDraft = captureOpenCommentDraft();
  // Close the form as well: reinsertCommentsForFile() renders markers into
  // rows, and renderLineCommentMarker() reuses an open form row by REPLACING
  // it — that would drop a marker onto whatever line the form sat on (often in
  // a different file) and destroy the unposted draft. restoreCommentDraft()
  // reopens it after the swap.
  if (openDraft) closeCommentDialog();

  // Render just this file to an HTML string with the same config used elsewhere
  const html = Diff2Html.html(fileDiff, {
    drawFileList: true,
    matching: 'words',
    outputFormat: currentDiffViewMode === 'split' ? 'side-by-side' : 'line-by-line',
    colorScheme: 'dark'
  });

  // Parse the generated HTML into a fresh wrapper node
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  const newWrapper = tmp.querySelector('.d2h-file-wrapper');
  if (!newWrapper) {
    renderFilteredDiff();
    return;
  }

  // Swap in the new wrapper (keeps the same position in the container)
  oldWrapper.replaceWith(newWrapper);
  // Same GitHub-style grouping as the full render (see regroupChangedRows)
  regroupChangedRows(newWrapper);

  // Re-apply post-processing to the new wrapper only
  newWrapper.querySelectorAll('.context-expand-btn').forEach(b => b.remove());
  newWrapper.querySelectorAll('.file-collapse-toggle').forEach(b => b.remove());
  addCommentButtonsForWrapper(newWrapper, fileName);
  addFileCommentButtonsForWrapper(newWrapper, fileName);
  const header = newWrapper.querySelector('.d2h-file-header');
  if (header) addCopyFileNameButtonForHeader(header);
  addContextButtonsForWrapper(newWrapper, fileName);
  updateContextButtonStates(fileName, newWrapper);

  // Apply syntax highlighting (Diff2Html.html() outputs raw HTML, no hljs)
  applySyntaxHighlightingForWrapper(newWrapper);

  // Re-highlight unrecognized languages for this wrapper
  highlightUnrecognizedFilesForWrapper(newWrapper);

  // Preserve collapsed state for filtered-out files (hidden extension or hidden
  // path) and for hunk-less (binary) blocks, which always render collapsed
  const ext = fileFilterExtension(fileName);
  const excludedExts = extractExtensionsFromDiff(currentDiffContent).filter(e => hiddenExtensions.includes(e));
  if (excludedExts.includes(ext) || extractFileNamesWithoutHunks(currentDiffContent).has(fileName) || isFileHiddenByPath(fileName)) {
    collapseFileWrapper(newWrapper, fileName);
  }

  // Add the expand/collapse toggle last so it reflects the final collapsed state
  addFileCollapseToggleForWrapper(newWrapper, fileName);
  // Attach hover handlers to the freshly-rendered wrapper's function/sub lines
  addFunctionPreviewHandlers();
  // Re-insert this file's comment markers — swapping the wrapper destroyed them
  reinsertCommentsForFile(fileName);

  // Restore the open unposted comment draft (text + pasted image) if there was one
  restoreCommentDraft(openDraft);

  // Sidebar indices stay valid (same wrapper order), so no need to repopulate.
  // But if file order can change, keep the sidebar in sync defensively:
  populateFileSidebar();
}

function replaceFileInDiff(fullDiff, targetFile, newFileDiff) {
  // Split the full diff into per-file sections
  const sections = fullDiff.split(/(?=^diff --git )/m);
  const result = [];

  for (const section of sections) {
    if (!section.trim()) continue;

    // Check if this section is for the target file
    const match = section.match(/^diff --git a\/(.+?) b\/(.+?)\s*$/m);
    if (match) {
      const bPath = match[2];
      if (bPath === targetFile) {
        // Replace with the new expanded diff
        if (newFileDiff.trim()) {
          // Ensure trailing newline so the next section's diff --git header
          // starts on its own line (prevents sortDiffByExtension corruption)
          let replacement = newFileDiff;
          if (!replacement.endsWith('\n')) replacement += '\n';
          result.push(replacement);
        } else {
          // New diff is empty — keep the original section rather than dropping it
          result.push(section);
        }
        continue;
      }
    }
    result.push(section);
  }

  return result.join('');
}

function openFileCommentDialog(wrapper, fileName) {
  closeCommentDialog();

  commentTarget = {
    file: fileName,
    line: null,
    side: null,
    element: wrapper,
    level: 'file'
  };

  // Insert form after the file header
  const header = wrapper.querySelector('.d2h-file-header');
  const formDiv = document.createElement('div');
  formDiv.className = 'comment-form-row';
  formDiv.id = 'active-comment-form';
  formDiv.innerHTML = `
    <div class="comment-form">
      <div class="comment-label">💬 ${escapeHtml(fileName)} — file-level comment</div>
      <textarea id="comment-text" placeholder="Write a comment about this file... (${escapeHtml(aiTagPrefix)} to message AI, @ask for inline response)" autofocus></textarea>
      <div class="actions">
        <button class="btn-cancel" id="comment-cancel">Cancel</button>
        <button class="btn-submit" id="comment-submit">Add Comment</button>
      </div>
    </div>
  `;
  header.parentNode.insertBefore(formDiv, header.nextSibling);

  const ta = formDiv.querySelector('textarea');
  if (ta) { ta.focus(); setupMentionHandling(ta); }

  formDiv.querySelector('#comment-cancel').addEventListener('click', closeCommentDialog);
  formDiv.querySelector('#comment-submit').addEventListener('click', submitComment);
}

function renderFileCommentMarker(comment) {
  const wrapper = diffContainer.querySelector(`.d2h-file-wrapper:has(.d2h-file-name)`);
  // Find the correct wrapper by file name
  const wrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
  let targetWrapper = null;
  for (const w of wrappers) {
    const nameEl = w.querySelector('.d2h-file-name');
    if (nameEl && nameEl.textContent.trim() === comment.file) {
      targetWrapper = w;
      break;
    }
  }
  if (!targetWrapper) return;

  const marker = document.createElement('div');
  marker.className = 'file-comment-marker' + (comment.isAiTagged ? ' ai-tagged' : '');
  marker.dataset.commentUid = comment._uid || (comment._uid = nextCommentUid());

  const displayText = comment.isAiTagged ? stripAiTag(comment.text) : comment.text;
  const tagLabel = comment.isAiTagged ? getAiTagLabel(comment.text) : '';
  marker.innerHTML = `<strong>You</strong>: ${tagLabel}<span class="comment-text">${escapeHtml(displayText)}</span>
    <div class="comment-actions">
      <button class="btn-edit" title="Edit">Edit</button>
      <button class="btn-delete" title="Delete">Delete</button>
    </div>`;

  // Insert after the file header
  const header = targetWrapper.querySelector('.d2h-file-header');
  header.parentNode.insertBefore(marker, header.nextSibling);

  // Remove the comment form (it should have been replaced, not left open)
  const existingForm = document.getElementById('active-comment-form');
  if (existingForm) existingForm.remove();
  commentTarget = null;

  marker.querySelector('.btn-edit').addEventListener('click', () => editComment(marker));
  marker.querySelector('.btn-delete').addEventListener('click', () => deleteComment(marker));
  updateFileCommentCount(comment.file);
}

// ===================== COMMENT DIALOG (LINE-LEVEL) =====================

function openCommentDialog(lineElement, btnElement, isRight, event) {
  const fileName = getFileName(lineElement);
  const lineNum = getLineNumber(lineElement, isRight);

  // Capture the actual code content of this line
  const codeContent = lineElement.querySelector('.d2h-code-line-ctn, .d2h-code-side-linenumber');
  const codeText = lineElement.textContent.replace(/^\s*\d+/, '').trim(); // strip line number prefix

  closeCommentDialog();

  commentTarget = {
    file: fileName,
    line: lineNum,
    side: isRight ? 'RIGHT' : 'LEFT',
    element: lineElement,
    level: 'line',
    codeContext: codeText
  };

  const formRow = document.createElement('tr');
  formRow.className = 'comment-form-row';
  formRow.id = 'active-comment-form';
  const formCell = document.createElement('td');
  formCell.setAttribute('colspan', '2');

  const side = isRight ? 'right' : 'left';
  const lineLabel = lineNum ? `line ${escapeHtml(String(lineNum))}` : '';
  formCell.innerHTML = `
    <div class="comment-form">
      <div class="comment-label">${escapeHtml(fileName)} ${lineLabel}</div>
      <textarea id="comment-text" placeholder="Write a comment... (${escapeHtml(aiTagPrefix)} to message AI, @ask for inline response)" autofocus></textarea>
      <div class="image-paste-hint">💡 Paste (Cmd+V) or drag & drop an image to attach</div>
      <div class="actions">
        <button class="btn-cancel" id="comment-cancel">Cancel</button>
        <button class="btn-submit" id="comment-submit">Add Comment</button>
      </div>
    </div>
  `;
  formRow.appendChild(formCell);

  const row = lineElement.closest('tr');
  if (row) {
    row.parentNode.insertBefore(formRow, row.nextSibling);
  }

  // Focus and add image paste support
  const ta = formRow.querySelector('textarea');
  if (ta) {
    ta.focus();
    setupImagePaste(ta);
    setupMentionHandling(ta);
  }

  formRow.querySelector('#comment-cancel').addEventListener('click', closeCommentDialog);
  formRow.querySelector('#comment-submit').addEventListener('click', submitComment);
}

function closeCommentDialog() {
  const existing = document.getElementById('active-comment-form');
  if (existing) existing.remove();
  commentTarget = null;
}

// Capture the open (unposted) comment draft so it can survive a re-render of
// its file. Returns null when no dialog is open. The dialog is a single
// global one (#active-comment-form), and commentTarget holds its line/side.
function captureOpenCommentDraft() {
  if (!commentTarget || !commentTarget.element) return null;
  const form = document.getElementById('active-comment-form');
  if (!form) return null;
  const ta = form.querySelector('#comment-text');
  if (!ta) return null;
  const imageEl = form.querySelector('.pasted-image');
  return {
    file: commentTarget.file,
    line: commentTarget.line,
    side: commentTarget.side,
    level: commentTarget.level,
    codeContext: commentTarget.codeContext,
    text: ta.value,
    imageDataUrl: imageEl ? imageEl.src : null
  };
}

// Re-open the comment dialog at the same line with the captured draft text.
// After a file wrapper swap the old line element is gone; look the line up
// again via findDiffLineRow, then simulate the button click that normally
// opens the editor, and restore the textarea value + attached image.
function restoreCommentDraft(draft) {
  if (!draft) return;
  // The comment buttons are attached to the line-number cell (a <td> sibling
  // of the code line); click it so openCommentDialog re-inserts the form row.
  const row = findDiffLineRow(draft.file, draft.line, draft.side);
  if (!row) return;
  let lineEl = null;
  let btn = null;
  const numCells = row.querySelectorAll('.d2h-code-side-linenumber');
  if (draft.side === 'RIGHT') {
    lineEl = row.querySelector('.d2h-code-line, .d2h-code-side-line.d2h-ins, .d2h-code-side-line');
    // The right cell in side-by-side mode is the second line-number cell.
    btn = (numCells.length > 1 ? numCells[1] : numCells[0])?.querySelector('.line-comment-btn') || null;
  } else {
    lineEl = row.querySelector('.d2h-code-line, .d2h-code-side-line.d2h-del, .d2h-code-side-line');
    btn = numCells[0]?.querySelector('.line-comment-btn') || null;
  }
  if (!btn) {
    // Unified mode: the code line is .d2h-code-line and the number cell is
    // .d2h-code-linenumber.
    lineEl = lineEl || row.querySelector('.d2h-code-line');
    const numCell = row.querySelector('.d2h-code-linenumber');
    btn = numCell?.querySelector('.line-comment-btn') || null;
  }
  if (!lineEl || !btn) return;

  openCommentDialog(lineEl, btn, draft.side === 'RIGHT', {});
  const ta = document.getElementById('comment-text');
  if (ta) {
    ta.value = draft.text || '';
    if (draft.imageDataUrl && setupImagePaste) {
      // Re-attach the pasted image the same way submitComment reads it
      const formCell = document.getElementById('active-comment-form');
      if (formCell) {
        const img = document.createElement('img');
        img.src = draft.imageDataUrl;
        img.className = 'pasted-image';
        img.alt = 'pasted';
        formCell.querySelector('.comment-form')?.appendChild(img);
      }
    }
    // Keep focus in the editor if the user was typing
    const end = ta.value.length;
    try { ta.setSelectionRange(end, end); } catch (e) {}
    ta.focus();
  }
}

// ===================== SUBMIT COMMENT =====================

function submitComment() {
  const ta = document.getElementById('comment-text');
  const text = ta ? ta.value.trim() : '';
  if (!text || !commentTarget) return;

  // Check for pasted image
  const imageEl = document.querySelector('#active-comment-form .pasted-image');
  const imageDataUrl = imageEl ? imageEl.src : null;

  const isAiTagged = text.toLowerCase().startsWith(aiTagPrefix.toLowerCase()) || text.toLowerCase().startsWith('@ask');
  const level = commentTarget.level || 'line';

  const comment = {
    _uid: nextCommentUid(),
    file: commentTarget.file,
    line: commentTarget.line,
    side: commentTarget.side,
    text: text,
    isAiTagged: isAiTagged,
    level: level,
    codeContext: commentTarget.codeContext || null,
    imageDataUrl: imageDataUrl || null
  };
  comments.push(comment);
  console.log('[comments] Added comment, total now:', comments.length, 'file:', comment.file, 'line:', comment.line);

  if (level === 'file') {
    renderFileCommentMarker(comment);
  } else {
    renderLineCommentMarker(comment);
  }
  // A comment posted into a file that is collapsed (a filtered-out file the
  // reviewer collapsed again while the form was open) must still be visible.
  expandFileForComment(comment.file);

  commentTarget = null;
  updateCommentCount();
  updateCommentNav();
  autoSaveDraft();
}

function renderLineCommentMarker(comment) {
  const marker = document.createElement('tr');
  marker.className = 'line-comment-marker' + (comment.isAiTagged ? ' ai-tagged' : '');
  marker.dataset.commentUid = comment._uid || (comment._uid = nextCommentUid());
  const markerCell = document.createElement('td');
  markerCell.setAttribute('colspan', '2');

  const displayText = comment.isAiTagged ? stripAiTag(comment.text) : comment.text;
  const tagLabel = comment.isAiTagged ? getAiTagLabel(comment.text) : '';
  markerCell.innerHTML = `<strong>You (line ${comment.line})</strong>: ${tagLabel}<span class="comment-text">${escapeHtml(displayText)}</span>
    <div class="comment-actions">
      <button class="btn-edit" title="Edit">Edit</button>
      <button class="btn-delete" title="Delete">Delete</button>
    </div>`;
  marker.appendChild(markerCell);

  const formRow = document.getElementById('active-comment-form');
  if (formRow) {
    formRow.parentNode.replaceChild(marker, formRow);
  } else {
    // Find the correct diff line and insert the marker after it
    const lineRow = findDiffLineRow(comment.file, comment.line, comment.side);
    if (lineRow) {
      lineRow.parentNode.insertBefore(marker, lineRow.nextSibling);
    } else {
      // Line not in the current diff. The comment itself stays in `comments`
      // (and in the saved draft) — only the marker is left out until the line
      // is visible again, e.g. after expanding context.
      console.warn('[markers] Line not in current diff, comment kept without a marker:', comment.file, comment.line, comment.side);
      marker.remove();
      return;
    }
  }

  marker.querySelector('.btn-edit').addEventListener('click', () => editComment(marker));
  marker.querySelector('.btn-delete').addEventListener('click', () => deleteComment(marker));
}

function findDiffLineRow(fileName, lineNum, side) {
  if (!diffContainer || !fileName || !lineNum) return null;
  const targetLine = parseInt(lineNum, 10);
  if (isNaN(targetLine)) return null;
  // Side-by-side renders two stacked side diffs (left = old file, right = new
  // file); unknown sides are treated as RIGHT to match the rest of the app.
  const wantRight = side !== 'LEFT';
  const fileWrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
  for (const wrapper of fileWrappers) {
    const nameEl = wrapper.querySelector('.d2h-file-name');
    if (!nameEl || nameEl.textContent.trim() !== fileName) continue;
    const rows = wrapper.querySelectorAll('tr');
    for (const row of rows) {
      // In unified mode, each row has a single line number cell with
      // .line-num1 (left/old) and .line-num2 (right/new) divs inside
      const lineCell = row.querySelector('.d2h-code-linenumber');
      if (!lineCell) continue;

      const num1El = lineCell.querySelector('.line-num1');
      const num2El = lineCell.querySelector('.line-num2');

      if (side === 'RIGHT' && num2El) {
        const num = parseInt(num2El.textContent.trim(), 10);
        if (num === targetLine) return row;
      } else if (side === 'LEFT' && num1El) {
        const num = parseInt(num1El.textContent.trim(), 10);
        if (num === targetLine) return row;
      } else {
        // Fallback: check both line numbers
        const num1 = num1El ? parseInt(num1El.textContent.trim(), 10) : NaN;
        const num2 = num2El ? parseInt(num2El.textContent.trim(), 10) : NaN;
        if (num1 === targetLine || num2 === targetLine) return row;
      }
    }

    // Side-by-side (split) mode: no .d2h-code-linenumber and no
    // .line-num1/.line-num2 divs — the number is plain text inside
    // .d2h-code-side-linenumber, one side per row. Without this branch every
    // row lookup failed in split view, so markers could never be re-placed
    // after a re-render (they vanished and the draft got re-saved without them).
    const sideDiffs = wrapper.querySelectorAll('.d2h-file-side-diff');
    if (sideDiffs.length > 0) {
      const sideDiff = sideDiffs.length > 1 ? sideDiffs[wantRight ? 1 : 0] : sideDiffs[0];
      for (const row of sideDiff.querySelectorAll('tr')) {
        const cell = row.querySelector('.d2h-code-side-linenumber');
        if (!cell || cell.classList.contains('d2h-code-side-emptyplaceholder')) continue;
        const num = parseInt(cell.textContent.trim(), 10);
        if (num === targetLine) return row;
      }
    }
  }
  return null;
}

// ===================== EDIT / DELETE =====================

function editComment(marker) {
  const uid = parseInt(marker.dataset.commentUid, 10);
  const idx = comments.findIndex(c => c._uid === uid);
  if (idx < 0 || !comments[idx]) return;

  const comment = comments[idx];
  closeCommentDialog();

  commentTarget = { file: comment.file, line: comment.line, side: comment.side, element: marker, level: comment.level || 'line' };

  if (comment.level === 'file') {
    // File-level edit: replace marker with form
    const formDiv = document.createElement('div');
    formDiv.className = 'comment-form-row';
    formDiv.id = 'active-comment-form';
    formDiv.innerHTML = `
      <div class="comment-form">
        <div class="comment-label">💬 ${escapeHtml(comment.file)} — file-level comment</div>
        <textarea id="comment-text" placeholder="Write a comment about this file...">${escapeHtml(comment.text)}</textarea>
        <div class="actions">
          <button class="btn-cancel" id="comment-cancel">Cancel</button>
          <button class="btn-submit" id="comment-submit">Save</button>
        </div>
      </div>`;
    marker.parentNode.replaceChild(formDiv, marker);

    const ta = formDiv.querySelector('textarea');
    if (ta) { ta.focus(); ta.selectionStart = ta.value.length; setupMentionHandling(ta); }

    formDiv.querySelector('#comment-cancel').addEventListener('click', () => {
      formDiv.parentNode.replaceChild(marker, formDiv);
      commentTarget = null;
    });
    formDiv.querySelector('#comment-submit').addEventListener('click', () => {
      const newTa = document.getElementById('comment-text');
      const newText = newTa ? newTa.value.trim() : '';
      if (!newText) return;
      comments[idx].text = newText;
      comments[idx].isAiTagged = newText.toLowerCase().startsWith(aiTagPrefix.toLowerCase()) || newText.toLowerCase().startsWith('@ask');
      // Rebuild marker
      const isAi = comments[idx].isAiTagged;
      marker.className = 'file-comment-marker' + (isAi ? ' ai-tagged' : '');
      const displayText = isAi ? stripAiTag(newText) : newText;
      const tagLabel = isAi ? getAiTagLabel(newText) : '';
      marker.innerHTML = `<strong>You</strong>: ${tagLabel}<span class="comment-text">${escapeHtml(displayText)}</span>
        <div class="comment-actions">
          <button class="btn-edit" title="Edit">Edit</button>
          <button class="btn-delete" title="Delete">Delete</button>
        </div>`;
      marker.querySelector('.btn-edit').addEventListener('click', () => editComment(marker));
      marker.querySelector('.btn-delete').addEventListener('click', () => deleteComment(marker));
      formDiv.parentNode.replaceChild(marker, formDiv);
      commentTarget = null;
      autoSaveDraft();
    });
  } else {
    // Line-level edit
    const formRow = document.createElement('tr');
    formRow.className = 'comment-form-row';
    formRow.id = 'active-comment-form';
    const formCell = document.createElement('td');
    formCell.setAttribute('colspan', '2');
    const side = comment.side === 'RIGHT' ? 'right' : 'left';
    const editLineLabel = comment.line ? `line ${escapeHtml(String(comment.line))}` : '';
    formCell.innerHTML = `
      <div class="comment-form">
        <div class="comment-label">${escapeHtml(comment.file)} ${editLineLabel}</div>
        <textarea id="comment-text" placeholder="Write a comment...">${escapeHtml(comment.text)}</textarea>
        <div class="actions">
          <button class="btn-cancel" id="comment-cancel">Cancel</button>
          <button class="btn-submit" id="comment-submit">Save</button>
        </div>
      </div>`;
    formRow.appendChild(formCell);
    marker.parentNode.replaceChild(formRow, marker);

    const ta = formRow.querySelector('textarea');
    if (ta) { ta.focus(); ta.selectionStart = ta.value.length; setupMentionHandling(ta); }

    formRow.querySelector('#comment-cancel').addEventListener('click', () => {
      formRow.parentNode.replaceChild(marker, formRow);
      commentTarget = null;
    });
    formRow.querySelector('#comment-submit').addEventListener('click', () => {
      const newTa = document.getElementById('comment-text');
      const newText = newTa ? newTa.value.trim() : '';
      if (!newText) return;
      comments[idx].text = newText;
      comments[idx].isAiTagged = newText.toLowerCase().startsWith(aiTagPrefix.toLowerCase()) || newText.toLowerCase().startsWith('@ask');
      const isAi = comments[idx].isAiTagged;
      marker.className = 'line-comment-marker' + (isAi ? ' ai-tagged' : '');
      const displayText = isAi ? stripAiTag(newText) : newText;
      const tagLabel = isAi ? getAiTagLabel(newText) : '';
      marker.querySelector('td').innerHTML = `<strong>You (line ${comment.line})</strong>: ${tagLabel}<span class="comment-text">${escapeHtml(displayText)}</span>
        <div class="comment-actions">
          <button class="btn-edit" title="Edit">Edit</button>
          <button class="btn-delete" title="Delete">Delete</button>
        </div>`;
      marker.querySelector('.btn-edit').addEventListener('click', () => editComment(marker));
      marker.querySelector('.btn-delete').addEventListener('click', () => deleteComment(marker));
      formRow.parentNode.replaceChild(marker, formRow);
      commentTarget = null;
      autoSaveDraft();
    });
  }
}

function deleteComment(marker) {
  const uid = parseInt(marker.dataset.commentUid, 10);
  const idx = comments.findIndex(c => c._uid === uid);
  if (idx < 0) return;
  const deletedComment = comments[idx];
  comments.splice(idx, 1);
  // No need to reindex — markers use stable _uid, not array indices
  marker.remove();
  if (deletedComment && deletedComment.file) {
    updateFileCommentCount(deletedComment.file);
  }
  updateCommentCount();
  updateCommentNav();
  autoSaveDraft();
}

// ===================== UTILITIES =====================

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// Toast notification system
function showToast(message, type = 'info', duration = 8000) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.innerHTML = message;
  container.appendChild(toast);
  // duration 0 (or less) = persistent: the caller decides when it goes away.
  // Used for work whose progress matters (the rules analysis can run minutes),
  // where a self-dismissing toast left the user with no sign anything was running.
  let timer = null;
  if (duration > 0) {
    timer = setTimeout(() => {
      toast.classList.add('toast-out');
      setTimeout(() => toast.remove(), 300);
    }, duration);
  }
  // Return a dismiss handle so callers can remove the toast early
  toast._dismiss = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    toast.classList.add('toast-out');
    setTimeout(() => toast.remove(), 300);
  };
  return toast;
}

// XSS-safe toast: escapes HTML in message (use for user-controlled content)
function showSafeToast(message, type = 'info', duration = 8000) {
  return showToast(escapeHtml(message), type, duration);
}

function resetButtons() {
  btnApprove.disabled = false;
  btnRequestChanges.disabled = false;
  btnApprove.style.opacity = '1';
  btnRequestChanges.style.opacity = '1';
  btnApprove.textContent = 'Approve';
  btnRequestChanges.textContent = 'Request Changes';
}

function updateCommentCount() {
  // Only count comments that will be sent to GitHub (exclude AI-tagged)
  const count = comments.filter(c => !c.isAiTagged).length;
  if (count > 0) {
    btnRequestChanges.innerHTML = `Request Changes <span class="badge">${count}</span>`;
  } else {
    btnRequestChanges.textContent = 'Request Changes';
  }
}

function updateFileCommentCount(fileName) {
  const count = comments.filter(c => c.file === fileName && c.level === 'file').length;
  const btns = diffContainer.querySelectorAll(`.file-comment-btn[data-file-name="${CSS.escape(fileName)}"]`);
  btns.forEach(btn => {
    const countEl = btn.querySelector('.comment-count');
    if (countEl) {
      countEl.textContent = count;
      countEl.style.display = count > 0 ? 'inline' : 'none';
    }
  });
}

// ===================== RULES-ANALYSIS CODE CONTEXT =====================
// The rules analysis is hand-fed text: the reviewer's comment plus the code it
// was made on. Comment text alone (a sentence and a file:line) produced vague
// rules, so every comment carries the change it is about.

// The diff on screen only holds the app's default context lines, so each
// commented file is re-diffed with more before the snippet is taken.
const FEEDBACK_CONTEXT_LINES = 25;
const FEEDBACK_SNIPPET_CAP = 80; // lines handed over per comment

// The section of a multi-file unified diff that belongs to `file`.
function fileDiffSection(diffText, file) {
  if (!diffText || !file) return '';
  const out = [];
  let inFile = false;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git')) {
      const m = line.match(/ b\/(.+)$/);
      const path = m ? m[1] : '';
      inFile = !!path && (path === file || path.endsWith('/' + file) || file.endsWith('/' + path));
      if (inFile) out.push(line);
      continue;
    }
    if (inFile) out.push(line);
  }
  return out.join('\n');
}

// Slice the change around `line` out of a unified diff: the hunk holding it,
// capped at FEEDBACK_SNIPPET_CAP lines centred on the target. When there is no
// usable line (a file-level comment, or a line this diff does not show) the head
// of the diff is handed over instead — still the file's change, not nothing.
function snippetAroundLine(diffText, line, side) {
  if (!diffText) return '';
  const lines = diffText.split('\n');
  const wantLeft = side === 'LEFT';
  const isMeta = (l) => l.startsWith('diff --git') || l.startsWith('index ') ||
    l.startsWith('--- ') || l.startsWith('+++ ') || l.startsWith('old mode') ||
    l.startsWith('new mode') || l.startsWith('similarity index') ||
    l.startsWith('rename from') || l.startsWith('rename to');
  const hunks = [];
  let cur = null;
  let left = 0, right = 0;
  // A line the row actually added/removed wins over the same number appearing as
  // unchanged context, and the first match wins over any later one, so a later
  // hunk cannot hijack the snippet with a context line.
  let exact = -1, context = -1;

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('@@')) {
      const m = l.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      cur = { start: i, end: i, header: l };
      hunks.push(cur);
      if (m) { left = parseInt(m[1], 10); right = parseInt(m[2], 10); }
      continue;
    }
    if (isMeta(l)) { cur = null; continue; }
    if (!cur) continue;
    if (l.startsWith('-')) {
      if (wantLeft && line === left && exact === -1) exact = i;
      left++;
    } else if (l.startsWith('+')) {
      if (!wantLeft && line === right && exact === -1) exact = i;
      right++;
    } else if (l.startsWith('\\')) {
      // "\ No newline at end of file" — counts for neither side
    } else {
      if (line === left && line === right && context === -1) context = i;
      left++; right++;
    }
    cur.end = i;
  }
  const target = exact !== -1 ? exact : context;

  if (target === -1) {
    return lines.length <= FEEDBACK_SNIPPET_CAP
      ? diffText.trim()
      : lines.slice(0, FEEDBACK_SNIPPET_CAP).join('\n') + '\n... (rest of the diff omitted)';
  }
  const hunk = hunks.find(h => target >= h.start && target <= h.end);
  if (!hunk) return '';
  if ((hunk.end - hunk.start + 1) <= FEEDBACK_SNIPPET_CAP) {
    return lines.slice(hunk.start, hunk.end + 1).join('\n');
  }
  const body = FEEDBACK_SNIPPET_CAP - 3; // room for the hunk header and both cut markers
  const half = Math.floor(body / 2);
  let from = Math.max(hunk.start + 1, target - half);
  let to = Math.min(hunk.end, from + body - 1);
  from = Math.max(hunk.start + 1, to - body + 1);
  const out = [hunk.header];
  if (from > hunk.start + 1) out.push('... (earlier lines of this hunk omitted)');
  for (let i = from; i <= to; i++) out.push(lines[i]);
  if (to < hunk.end) out.push('... (later lines of this hunk omitted)');
  return out.join('\n');
}

// Fetch each commented file's change with more context lines than the on-screen
// diff carries, then slice it around the commented line. Fire-and-forget from
// submitReview: one failed fetch falls back to the diff already on screen and
// never blocks the others. `snap` must be captured synchronously by the caller —
// auto-advance moves the PR globals while this runs.
async function attachFeedbackCodeContext(items, snap) {
  const files = [...new Set(items.map(i => i.file).filter(Boolean))];
  const perFile = new Map();
  await Promise.all(files.map(async (file) => {
    let text = null;
    if (snap.repoPath && window.electronAPI.expandDiffContext) {
      try {
        const res = await window.electronAPI.expandDiffContext({
          repoPath: snap.repoPath,
          filePath: file,
          contextLines: FEEDBACK_CONTEXT_LINES,
          baseSha: snap.baseSha,
          headSha: snap.headSha,
          sinceReviewRef: snap.sinceReviewRef,
          residueRanges: snap.residueRanges
        });
        if (res && !res.error && res.content) text = res.content;
      } catch (err) {
        console.warn('[rules] Could not fetch more context for', file, err.message);
      }
    }
    perFile.set(file, text || fileDiffSection(snap.diffContent || '', file));
  }));
  // A PR-level comment carries no file or line, so there is no code to attach:
  // it is about the pull request as a whole.
  return items.map(i => (i.file
    ? { ...i, code: snippetAroundLine(perFile.get(i.file) || '', i.line, i.side) }
    : { ...i, code: '' }));
}

// ===================== SUBMIT REVIEW

// Compute diff line positions for GitHub review comments.
// Returns a map of "file:line:side" -> diff position (1-indexed).
function computeDiffPositions() {
  if (!currentDiff) return {};
  const map = {};
  let currentFile = null;
  let position = 0;
  let leftLine = 0;
  let rightLine = 0;
  const lines = currentDiff.split('\n');
  let inHeaders = false;

  for (const line of lines) {
    if (line.startsWith('diff --git')) {
      const match = line.match(/b\/(.+)$/);
      if (match) {
        currentFile = match[1];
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
        // \ No newline at end of file — counts for position but not line numbers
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

// Where auto-advance goes after a PR leaves the pending list. Used by both
// submitReview and closePullRequest so the two can never disagree.
// indexBeforeRemoval is the slot the PR occupied BEFORE it was filtered out:
// once it is gone the PR that followed it sits at that same index, so picking
// that slot moves FORWARD. Picking list[0] instead (the old close-PR rule)
// snapped back to the top of the list, re-opening PRs the reviewer had already
// skipped with the right arrow.
function pickNextPendingPr(indexBeforeRemoval) {
  if (!cachedPrList || cachedPrList.length === 0) return null;
  if (indexBeforeRemoval >= 0 && indexBeforeRemoval < cachedPrList.length) {
    return cachedPrList[indexBeforeRemoval];
  }
  if (indexBeforeRemoval >= cachedPrList.length) {
    return null; // the PR was the last one — nothing after it
  }
  return cachedPrList[0] || null; // not in the pending list (opened from search)
}

async function submitReview(eventType) {
  const prNumber = prNumberInput.value.trim();
  const review = {
    type: eventType,
    prNumber: prNumber ? parseInt(prNumber, 10) : null,
    body: reviewBody.value.trim(),
    comments: comments,
    filePath: currentFilePath,
    timestamp: new Date().toISOString()
  };

  try {
    const result = await window.electronAPI.saveReview(review);
    const savedPath = result.outputPath || result;
    const askResponses = result.askResponses || [];
    const prCount = comments.filter(c => { const t = c.text.toLowerCase(); return !t.startsWith('@hermes') && !t.startsWith('@ask'); }).length;
    const aiCount = comments.filter(c => c.text.toLowerCase().startsWith('@hermes')).length;
    const askCount = comments.filter(c => c.text.toLowerCase().startsWith('@ask')).length;
    let msg = '✓ Review saved';
    if (aiCount > 0) msg += ` (${aiCount} sent to AI)`;
    if (askCount > 0) msg += ` (${askCount} AI responses received)`;
    showToast(msg, 'success', 6000);

    // Toast for AI messages sent
    if (aiCount > 0) {
      showToast(`✓ ${aiCount} comment${aiCount > 1 ? 's' : ''} sent to AI agent`, 'info', 6000);
    }

    // Show @ask responses inline
    if (askResponses.length > 0) {
      let askErrors = 0;
      for (const resp of askResponses) {
        const label = resp.error ? `<span style="color:#f85149">Error: ${escapeHtml(resp.error)}</span>` : `<div style="white-space:pre-wrap;color:#c9d1d9;font-size:13px;">${escapeHtml(resp.response)}</div>`;
        prInfo.innerHTML += `<div style="margin-top:8px;padding:8px;background:#161b22;border:1px solid #30363d;border-radius:6px;">
          <span style="color:#8b949e;font-size:11px;">@ask ${escapeHtml(resp.file)}:${resp.line}</span>
          ${label}
        </div>`;
        if (resp.error) askErrors++;
      }
      const askOk = askResponses.length - askErrors;
      if (askOk > 0) showToast(`✓ ${askOk} AI response${askOk > 1 ? 's' : ''} received`, 'success', 6000);
      if (askErrors > 0) showToast(`⚠ ${askErrors} AI response${askErrors > 1 ? 's' : ''} failed`, 'error', 8000);
    }

    btnApprove.disabled = true;
    btnRequestChanges.disabled = true;
    btnApprove.style.opacity = '0.5';
    btnRequestChanges.style.opacity = '0.5';

    // Submit directly to GitHub if PR number is available
    if (review.prNumber && window.electronAPI.submitGitHubReview) {
      showToast('Submitting to GitHub…', 'progress', 30000);

      // Compute diff positions for inline comments
      const positionMap = computeDiffPositions();
      console.log('[submit] comments array:', comments.length, 'positionMap keys:', Object.keys(positionMap).length);
      comments.forEach((c, i) => console.log(`[submit] comment ${i}:`, JSON.stringify({ file: c.file, line: c.line, side: c.side, isAiTagged: c.isAiTagged, level: c.level, text: c.text?.substring(0, 50) })));
      // Send line, side, and renderer-computed position to backend
      // Backend recomputes positions from gh pr diff, but falls back to renderer positions if mapping fails
      const githubComments = comments
        .filter(c => !c.isAiTagged && c.text)
        .map(c => {
          // File-level comments: send without line/side (backend handles them separately)
          if (c.level === 'file' || !c.line) {
            return { file: c.file, line: null, side: null, text: c.text, level: 'file', rendererPosition: 0 };
          }
          const posKey = `${c.file}:${c.line}:${c.side}`;
          const rendererPosition = positionMap[posKey] || 0;
          return { file: c.file, line: c.line, side: c.side, text: c.text, level: c.level, rendererPosition };
        });

      const result = await window.electronAPI.submitGitHubReview({
        prNumber: review.prNumber,
        body: review.body,
        eventType: eventType,
        comments: githubComments,
        repo: currentRepoKey
      });

      if (result.error) {
        showToast(`⚠ GitHub submission failed: ${escapeHtml(result.error)}`, 'error', 10000);
        resetButtons();
      } else {
        const ghMsg = eventType === 'approve' ? '✓ Review approved on GitHub' :
                      eventType === 'request_changes' ? '✓ Changes requested on GitHub' :
                      '✓ Comment submitted to GitHub';
        showToast(ghMsg, 'success', 8000);

        // Record this action in the review history (only actions, not mere loads)
        recordReviewAction(review.prNumber, eventType, prTitleForHistory(), githubComments.length);

        // Warn about skipped comments (files not in unified diff — e.g. reverted changes)
        if (result.skippedComments && result.skippedComments.length > 0) {
          const skippedFiles = result.skippedComments.map(c => c.file).join(', ');
          showToast(`⚠ ${result.skippedComments.length} comment(s) skipped — file(s) not in PR diff: ${skippedFiles}`, 'warning', 15000);
        }

        // Surface what happened to comments GitHub could not take inline
        if (result.notes && result.notes.length > 0) {
          for (const note of result.notes) showToast(`⚠ ${note}`, 'warning', 15000);
        }

        // Clear persisted comments after successful submission

        // Delete PR draft after successful GitHub submission
        if (review.prNumber) {
          window.electronAPI.deletePrDraft(review.prNumber).catch((err) => {
            console.warn('[submit] Failed to delete PR draft:', err.message);
          });
        }

        // Auto-remove this PR from the cached list. Capture the index it was at
        // BEFORE removal so auto-advance can pick the next PR after it.
        let reviewedPrIndex = -1;
        if (review.prNumber && cachedPrList) {
          reviewedPrIndex = cachedPrList.findIndex(pr => String(pr.number) === String(review.prNumber));
          cachedPrList = cachedPrList.filter(pr => pr.number !== review.prNumber);
        }

        // Re-render dropdown if open to reflect removal
        if (prDropdownOpen) {
          const searchInput = document.getElementById('pr-search');
          renderPrList(cachedPrList, searchInput ? searchInput.value : '');
        }

        // Collect feedback for rules analysis. The overall PR comment (the
        // review body) is feedback too: a reviewer who writes only that has
        // still pointed at something the rules did not cover, so the analysis
        // must run for it. It used to be skipped — only line comments fed this
        // list, so a PR-comment-only review proposed nothing.
        const feedback = [];
        for (const c of comments) {
          const t = c.text.toLowerCase();
          if (!t.startsWith('@hermes') && !t.startsWith('@ask')) {
            feedback.push({ file: c.file, line: c.line, text: c.text, side: c.side });
          }
        }
        const prCommentText = (review.body || '').trim();
        const prCommentLower = prCommentText.toLowerCase();
        // Same rule as a line comment: a box addressed to the AI is a question
        // to the agent, not review feedback.
        if (prCommentText && !prCommentLower.startsWith('@hermes') && !prCommentLower.startsWith('@ask')) {
          // No file/line: this one is about the pull request as a whole.
          feedback.push({ file: null, line: null, side: null, level: 'pr', text: prCommentText });
        }
        // Run rules analysis in background — don't block auto-advance. The rules
        // must come from the repo of the PR being reviewed (this one), not the
        // default repo and not whichever PR auto-advance loads next. Both the
        // target and the code-context snapshot are taken SYNCHRONOUSLY here,
        // before any await: auto-advance is already loading the next PR, which
        // moves currentRepoKey/currentRepoPath/currentDiffContent under us.
        if (feedback.length > 0) {
          const rulesTarget = { repo: currentRepoKey, repoPath: currentRepoPath };
          const contextSnap = {
            repoPath: currentRepoPath,
            baseSha: currentBaseSha,
            headSha: currentHeadSha,
            sinceReviewRef: currentSinceReviewRef,
            residueRanges: currentResidueRanges,
            diffContent: currentDiffContent
          };
          attachFeedbackCodeContext(feedback, contextSnap)
            .then(items => showRulesDialog(items, rulesTarget))
            .catch(err => {
              console.warn('[rules] Background rules analysis error:', err.message);
          });
        }

        // Auto-fix with AI: trigger Hermes agent to create a fix PR (only for request_changes)
        // Fire-and-forget — don't block auto-advance
        if (eventType === 'request_changes' && window.electronAPI.autoFixWithAi) {
          (async () => {
            try {
              const autoFixConfig = await window.electronAPI.getConfig();
              const autoFixEnabled = autoFixConfig.autoFix && autoFixConfig.autoFix.enabled === true;
              if (autoFixEnabled) {
                showToast('🤖 Auto-fixing with AI...', 'progress', 30000);
                const autoFixComments = comments
                  .filter(c => !c.isAiTagged && c.text && c.file)
                  .map(c => ({ file: c.file, line: c.line, text: c.text }));
                const autoFixResult = await window.electronAPI.autoFixWithAi({
                  prNumber: review.prNumber,
                  comments: autoFixComments,
                  reviewBody: review.body,
                  repo: currentRepoKey
                });
                if (autoFixResult.error) {
                  showSafeToast(`⚠ Auto-fix failed: ${autoFixResult.error}`, 'error', 10000);
                } else if (autoFixResult.success && autoFixResult.prUrl) {
                  const prLink = autoFixResult.prUrl;
                  const prNum = autoFixResult.prNumber || '';
                  showToast(`✓ Auto-fix PR #${escapeHtml(prNum)} created — <a href="${escapeHtml(prLink)}" style="color:#58a6ff" class="pr-url-link">View PR</a>`, 'success', 10000);
                }
              }
            } catch (autoFixErr) {
              showSafeToast(`⚠ Auto-fix error: ${autoFixErr.message}`, 'error', 10000);
            }
          })();
        }

        // Auto-advance to next PR after successful review.
        // reviewedPrIndex is the index the reviewed PR was at BEFORE removal
        // (captured above); after removal the next PR sits in that slot.
        const advanceNext = pickNextPendingPr(reviewedPrIndex);

        if (advanceNext) {
          console.log('[auto-advance] Moving to PR #' + advanceNext.number, 'repo:', advanceNext.repo || 'default', 'list size:', cachedPrList.length);
          showToast('Loading next PR #' + advanceNext.number + '...', 'progress');
          // Clear previous review state before loading next PR
          reviewBody.value = '';
          try {
            await loadPrByNumber(advanceNext.number, advanceNext.repo);
          } catch (advanceErr) {
            console.error('[auto-advance] Failed to load next PR:', advanceErr);
            prInfo.innerHTML = `<strong style="color:#f85149">Error loading next PR:</strong> ${escapeHtml(advanceErr.message)}`;
            resetButtons();
          }
        } else {
          // No more PRs after the one just reviewed — show the all-done screen
          // (the celebratory "All caught up!" state).
          if (review.prNumber) {
            console.log('[auto-advance] No more PRs after #' + review.prNumber + ' — showing all-done screen');
          }
          showAllDoneState();
          // Do NOT switch repo back to master/main here — the user may still
          // be reviewing; leave the repo on the PR branch.
        }
      }
    }
  } catch (err) {
    prInfo.innerHTML = `<strong style="color:#f85149">Error:</strong> ${escapeHtml(err.message)}`;
    resetButtons();
  }
}

// ===================== EVENT LISTENERS =====================

if (btnOpen) btnOpen.addEventListener('click', async () => {
  const result = await window.electronAPI.openFile();
  if (result && result.content) {
    currentFileName = result.fileName || '';
    loadDiff(result.content, result.filePath);
  }
});

btnApprove.addEventListener('click', () => submitReview('approve'));

btnRequestChanges.addEventListener('click', () => submitReview('request_changes'));
// Submitting a review as "commented" now lives in the All Comments panel
// (there is no toolbar comment icon and no Comment row in the ⋮ menu any more).

// Auto-save on review body change + keep the All Comments panel in sync while a
// comment on the whole PR is being written in the dialog
reviewBody.addEventListener('input', () => {
  autoSaveDraft();
  if (commentsPanelOpen) renderCommentsList();
});

// Keyboard shortcuts
document.addEventListener('keydown', (e) => {
  const isMeta = e.metaKey || e.ctrlKey;
  // Normalize single-char keys to uppercase for comparison.
  // On macOS, Cmd+letter reports e.key as lowercase even with Shift held,
  // so we must normalize to avoid case-sensitive mismatches.
  const key = e.key.length === 1 ? e.key.toUpperCase() : e.key;

  // Escape — close comment form (or the find bar if open)
  if (e.key === 'Escape') {
    // The rules proposal dialog is a modal over everything else: Esc closes it
    // first, exactly like its Cancel button (the proposals were never saved).
    const rulesOverlayEl = document.getElementById('rules-overlay');
    if (rulesOverlayEl && rulesOverlayEl.style.display !== 'none' && rulesOverlayEl.style.display !== '') {
      e.preventDefault();
      closeRulesDialog();
      return;
    }
    // Full-file viewer is a modal: Esc closes its find bar first, then it.
    if (isFileViewerOpen()) {
      e.preventDefault();
      if (!fileViewerCloseFind()) closeFullFileViewer();
      return;
    }
    const findBar = document.getElementById('find-bar');
    if (findBar && findBar.style.display !== 'none') {
      e.preventDefault();
      closeFindBar();
      return;
    }
    closeCommentDialog();
    return;
  }

  // Cmd+F — find. Inside the full-file viewer it searches only that file
  // (page-level find would also match the diff behind the dialog).
  if (key === 'F' && isMeta && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    if (isFileViewerOpen()) fileViewerFindOpen();
    else openFindBar();
    return;
  }

  // Cmd+G / Cmd+Shift+G — next / previous match in the open file viewer
  if (key === 'G' && isMeta && !e.altKey && isFileViewerOpen()) {
    e.preventDefault();
    fvGo(e.shiftKey ? -1 : 1);
    return;
  }

  // Cmd+D — show/hide the PR description dropdown (same as clicking the
  // title or the ▾ chevron)
  if (key === 'D' && isMeta && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    if (currentPrNumber) togglePrDescDropdown();
    return;
  }

  // Cmd+Enter — submit the open comment form. Click the form's own Save
  // button instead of calling submitComment() directly: during an EDIT the
  // form's handler saves in place, while submitComment() would push a brand-new
  // comment and leave the old one behind (duplicate rows in the All Comments
  // panel).
  if (e.key === 'Enter' && isMeta && !e.shiftKey) {
    // Add PR Comment dialog is a modal — Cmd+Enter submits it ("Add Comment").
    // Check it before the inline form so the dialog always wins while open.
    if (prCommentPanel && prCommentPanel.classList.contains('open')) {
      e.preventDefault();
      if (prCommentAdd && !prCommentAdd.disabled) prCommentAdd.click();
      return;
    }
    const form = document.getElementById('active-comment-form');
    if (form) {
      e.preventDefault();
      const submitBtn = form.querySelector('#comment-submit');
      if (submitBtn) submitBtn.click();
      else submitComment();
      return;
    }
  }

  // Cmd+Shift+R — Reload current PR diff. If no PR is loaded (e.g. the "All
  // caught up!" screen), re-check for new pending pull requests instead.
  // force:true bypasses the session viewed-PR cache so the diff is regenerated
  // fresh — new commits pushed to the PR appear even if it was loaded before.
  if (key === 'R' && isMeta && e.shiftKey) {
    e.preventDefault();
    if (currentPrNumber) {
      showToast('Reloading PR…');
      loadPrByNumber(currentPrNumber, currentRepoKey, true);
    } else {
      recheckForNewPrs();
    }
    return;
  }

  // Cmd+A — Approve. Skipped while typing (select-all must keep working in a
  // comment box) and while text is selected, so reading the diff never posts
  // a review by accident.
  if (key === 'A' && isMeta && !e.shiftKey && !isEditableTarget(e.target) && !selectedText()) {
    if (!btnApprove.disabled) {
      e.preventDefault();
      btnApprove.click();
    }
    return;
  }

  // Cmd+R — Request Changes. Never while typing: Cmd+R inside a comment box
  // must stay a plain keystroke, not a submitted review.
  if (key === 'R' && isMeta && !e.shiftKey && !isEditableTarget(e.target)) {
    if (!btnRequestChanges.disabled) {
      e.preventDefault();
      btnRequestChanges.click();
    }
    return;
  }

  // Cmd+C — Add PR comment: opens the whole-PR comment dialog, exactly like the
  // "+" in the All Comments panel. Copy wins inside a text field or while text
  // is selected, so the usual copy gesture is never stolen.
  if (key === 'C' && isMeta && !e.shiftKey && !e.altKey && !isEditableTarget(e.target) && !selectedText()) {
    e.preventDefault();
    if (currentPrNumber) openPrCommentDialog();
    else showToast('No PR loaded', 'info', 2000);
    return;
  }

  // Cmd+Shift+C — Submit review as comment (the review action, not a line
  // comment). Skipped while typing or while text is selected, so reading the
  // diff never posts a review by accident.
  if (key === 'C' && isMeta && e.shiftKey && !e.altKey && !isEditableTarget(e.target) && !selectedText()) {
    if (!btnApprove.disabled) {
      e.preventDefault();
      submitReview('comment');
    }
    return;
  }

  // Cmd+Shift+Enter — Submit review as comment (unless a line comment form is open)
  if (e.key === 'Enter' && isMeta && e.shiftKey) {
    e.preventDefault();
    const form = document.getElementById('active-comment-form');
    if (!form) {
      // No line comment open — submit review as comment
      if (!btnApprove.disabled) submitReview('comment');
    }
    return;
  }

  // Cmd+] — Next comment
  if (key === ']' && isMeta && !e.shiftKey) {
    e.preventDefault();
    navigateToComment('next');
    return;
  }

  // Cmd+[ — Previous comment
  if (key === '[' && isMeta && !e.shiftKey) {
    e.preventDefault();
    navigateToComment('prev');
    return;
  }

  // Shift+? — show keyboard shortcuts dialog (with the meta modifier absent).
  // Skip when typing in an editable field so '?' works normally in comments.
  if (key === '?' && !isMeta && !isEditableTarget(e.target)) {
    e.preventDefault();
    toggleShortcutsDialog();
    return;
  }
});

// True when the keydown target is an editable element (input, textarea, or
// contenteditable) — used to keep plain-character shortcuts from firing while
// the user is typing.
function isEditableTarget(target) {
  if (!target) return false;
  if (target.closest) {
    const t = target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]');
    if (t) return true;
  }
  return target.isContentEditable === true;
}

// Non-empty text selected in the page. The single-letter review shortcuts
// (Cmd+A/Cmd+C) stand down while a selection exists, so copying what you just
// highlighted keeps working.
function selectedText() {
  try {
    const sel = window.getSelection();
    return sel ? String(sel).trim() : '';
  } catch (err) {
    return '';
  }
}

// ===================== FIND IN THE DIFF (Cmd+F) =====================
// The matches are found and highlighted here rather than with Electron's
// findInPage. The built-in engine counts the text sitting in the find box itself
// as a match (8 matches on a page with 8, 9 with the box holding the query) and
// stops stepping to the next match as soon as the box is emptied for a search —
// which is what the box had to do to hide that phantom match. Owning the match
// list makes the count, the ordering and the scrolling exact instead. The file
// viewer's find bar works the same way.

let findMatchCase = false;
let lastFindQuery = '';
// True once a search has actually run for the current query. Typing resets it,
// so an Enter that arrives before the typing pause has elapsed starts a fresh
// search from the top, while an Enter after a search has run advances to the
// next/previous match.
let findStarted = false;
// Ranges of the matches for the query in the box, in document order, and the
// index of the active one. A re-render detaches the text nodes they point at,
// so rerunActiveFind collects them again after the diff is redrawn.
let findMatches = [];
let findIndex = -1;

// A diff can be long; stop collecting at some point rather than building a
// hundred-thousand-entry range list for a one-letter query.
const FIND_MATCH_LIMIT = 5000;

// Only the code cells are searched: the line-number gutters, the comment
// buttons, the file headers and the app's own chrome are not diff text. The
// class is the code cell in both unified and split mode, and split renders one
// per side — so a line that changed can match twice, exactly as it reads on
// screen.
function findSearchRoots() {
  return document.querySelectorAll('#diff-container span.d2h-code-line-ctn');
}

function collectFindMatches(query) {
  const ranges = [];
  if (!query) return ranges;
  const needle = findMatchCase ? query : query.toLowerCase();
  for (const root of findSearchRoots()) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let node;
    while ((node = walker.nextNode())) {
      const text = node.nodeValue || '';
      if (!text) continue;
      const haystack = findMatchCase ? text : text.toLowerCase();
      let at = haystack.indexOf(needle);
      while (at !== -1) {
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        ranges.push(range);
        if (ranges.length >= FIND_MATCH_LIMIT) return ranges;
        at = haystack.indexOf(needle, at + Math.max(1, needle.length));
      }
    }
  }
  return ranges;
}

// Painted with the browser's own highlight API: the marks follow the text while
// scrolling and disappear the moment they are unregistered.
function paintFindMatches() {
  if (!(window.CSS && CSS.highlights)) return;
  CSS.highlights.delete('diff-find');
  CSS.highlights.delete('diff-find-active');
  if (findMatches.length) CSS.highlights.set('diff-find', new Highlight(...findMatches));
  const active = findMatches[findIndex];
  if (active) CSS.highlights.set('diff-find-active', new Highlight(active));
}

function clearFindMatches() {
  findMatches = [];
  findIndex = -1;
  paintFindMatches();
}

function updateFindCount() {
  const count = document.getElementById('find-count');
  const input = document.getElementById('find-input');
  const query = input ? input.value : '';
  const total = findMatches.length;
  if (count) {
    count.textContent = total ? `${findIndex + 1}/${total}` : '0/0';
    // "No matches" is only a finding once a query is in the box.
    count.classList.toggle('no-match', !!query && total === 0);
  }
  if (input) input.classList.toggle('no-match', !!query && total === 0);
  const caseBtn = document.getElementById('find-case');
  if (caseBtn) caseBtn.classList.toggle('active', findMatchCase);
}

// Bring the active match into view. The diff usually scrolls in the window, but
// a scrollable ancestor wins when the layout puts it in one (#diff-container
// with the file sidebar open).
function scrollToActiveFindMatch() {
  const range = findMatches[findIndex];
  if (!range || !range.startContainer) return;
  const rect = range.getBoundingClientRect();
  const barHeight = 52 + 46; // fixed review bar + the find bar under it
  let node = range.startContainer.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 4) {
      const box = node.getBoundingClientRect();
      if (rect.top < box.top + 8 || rect.bottom > box.bottom - 8) {
        node.scrollTop += rect.top - box.top - 80;
      }
      return;
    }
    node = node.parentElement;
  }
  if (rect.top >= barHeight + 8 && rect.bottom <= window.innerHeight - 8) return;
  window.scrollBy({ top: rect.top - barHeight - 60, behavior: 'smooth' });
}

function openFindBar() {
  const bar = document.getElementById('find-bar');
  const input = document.getElementById('find-input');
  if (!bar || !input) return;
  const wasHidden = bar.style.display === 'none';
  bar.style.display = 'block';
  if (!wasHidden) {
    // The bar is already open — this is a second Cmd+F (on macOS the menu
    // accelerator AND the page keydown handler can both fire). Do NOT clear or
    // re-run the search: doing so resets the caret and swallows what the user is
    // typing. Only take the caret back when it is somewhere else (the reviewer
    // clicked into the diff), so Cmd+F always leaves the box typeable.
    if (document.activeElement !== input) {
      try { input.focus(); } catch (e) { /* focus is best-effort */ }
    }
    return;
  }
  input.focus();
  if (lastFindQuery) {
    input.value = lastFindQuery;
    input.setSelectionRange(lastFindQuery.length, lastFindQuery.length);
    runFind('restart');
  }
}

function closeFindBar() {
  const bar = document.getElementById('find-bar');
  const input = document.getElementById('find-input');
  const count = document.getElementById('find-count');
  // A search waiting on the typing pause must not fire into a closed bar.
  cancelScheduledFind();
  if (input) {
    lastFindQuery = input.value;
    input.classList.remove('no-match');
  }
  if (count) { count.textContent = '0/0'; count.classList.remove('no-match'); }
  if (bar) bar.style.display = 'none';
  findStarted = false;
  clearFindMatches();
}

// direction: 'restart' (from the top), 'next' (Enter/▼), 'prev' (Shift+Enter/▲)
function runFind(direction) {
  const input = document.getElementById('find-input');
  if (!input) return;
  const query = input.value;
  lastFindQuery = query;
  if (!query) {
    // Nothing to look for: drop the marks and the counter.
    findStarted = false;
    clearFindMatches();
    updateFindCount();
    return;
  }
  // 'restart' collects from the top. next/prev step through what is already
  // collected; an empty list means the query changed under us, so collect.
  if (direction === 'restart' || !findMatches.length) {
    findMatches = collectFindMatches(query);
    findIndex = findMatches.length ? 0 : -1;
  } else if (direction === 'next') {
    findIndex = (findIndex + 1) % findMatches.length;
  } else {
    findIndex = (findIndex - 1 + findMatches.length) % findMatches.length;
  }
  findStarted = true;
  paintFindMatches();
  updateFindCount();
  scrollToActiveFindMatch();
}

// Re-collect after the diff is re-rendered: the old ranges point at text nodes
// that are no longer in the document, so the marks would just vanish.
function rerunActiveFind() {
  const bar = document.getElementById('find-bar');
  const input = document.getElementById('find-input');
  if (!bar || bar.style.display === 'none' || !input || !input.value) return;
  const previous = findIndex;
  findMatches = collectFindMatches(input.value);
  findIndex = findMatches.length ? Math.min(Math.max(previous, 0), findMatches.length - 1) : -1;
  findStarted = findMatches.length > 0;
  paintFindMatches();
  updateFindCount();
}

// Typing debounce: the search runs once the reviewer stops typing. 250ms covers
// a normal typing burst (100-200ms per key) in one search, and the results come
// back fast enough (~15ms on a 25-file diff) that the matches are already there
// when they stop. The file viewer's own find bar debounces the same way (120ms,
// over plain text instead of the rendered page).
const FIND_TYPING_DELAY = 250;
let findTypingTimer = null;

function cancelScheduledFind() {
  if (findTypingTimer) clearTimeout(findTypingTimer);
  findTypingTimer = null;
}

function scheduleFindFromTyping() {
  cancelScheduledFind();
  findTypingTimer = setTimeout(() => {
    findTypingTimer = null;
    const bar = document.getElementById('find-bar');
    const input = document.getElementById('find-input');
    // The bar can be closed or the box emptied while the timer is pending —
    // then there is nothing left to search.
    if (!bar || !input || bar.style.display === 'none') return;
    if (!input.value) return;
    runFind('restart');
  }, FIND_TYPING_DELAY);
}

function setupFindBar() {
  const input = document.getElementById('find-input');
  const nextBtn = document.getElementById('find-next');
  const prevBtn = document.getElementById('find-prev');
  const caseBtn = document.getElementById('find-case');
  const closeBtn = document.getElementById('find-close');
  if (input) {
    // Typing searches after a short pause. Per-keystroke searching was tried
    // before and reverted (the diff can be ~1MB and every key started a search,
    // leaving stale highlights) — the debounce means ONE search per burst of
    // typing. The collected matches and the counter are dropped at once so the
    // box never shows a count for text the reviewer has already replaced.
    input.addEventListener('input', () => {
      findStarted = false;
      clearFindMatches();
      updateFindCount();
      input.classList.remove('no-match');
      scheduleFindFromTyping();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        // A search waiting on the typing pause must not fire after this Enter —
        // it would restart the search and jump back to the first match.
        cancelScheduledFind();
        // Enter before the pause has elapsed starts the search from the top;
        // once a search has run, Enter advances to the next/previous match.
        if (!findStarted) runFind('restart');
        else runFind(e.shiftKey ? 'prev' : 'next');
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeFindBar();
      }
    });
  }
  if (nextBtn) nextBtn.addEventListener('click', () => runFind('next'));
  if (prevBtn) prevBtn.addEventListener('click', () => runFind('prev'));
  if (caseBtn) caseBtn.addEventListener('click', () => {
    findMatchCase = !findMatchCase;
    findStarted = false; // a different match-case is a new search from the top
    cancelScheduledFind();
    runFind('restart');
  });
  if (closeBtn) closeBtn.addEventListener('click', closeFindBar);
  if (window.electronAPI && window.electronAPI.onOpenFind) {
    window.electronAPI.onOpenFind(() => {
      // Same routing as the page-level Cmd+F handler.
      if (isFileViewerOpen()) fileViewerFindOpen();
      else openFindBar();
    });
  }
}
setupFindBar();


// Drag and drop
document.addEventListener('dragover', (e) => {
  e.preventDefault();
  e.stopPropagation();
});

document.addEventListener('drop', (e) => {
  e.preventDefault();
  e.stopPropagation();
  const file = e.dataTransfer.files[0];
  if (file) {
    currentFileName = file.name;
    const reader = new FileReader();
    reader.onload = (ev) => loadDiff(ev.target.result);
    reader.readAsText(file);
  }
});

// Load diff from main process (when opened with file argument)
window.electronAPI.onLoadDiff((data) => {
  if (data && data.content) {
    currentFileName = data.fileName || '';
    loadDiff(data.content, data.filePath);
  }
});

// ===================== BINARY CHECKS =====================

let ghMissing = false;
let noAgentFound = false;

function getPlatformInstructions() {
  const platform = navigator.platform.toLowerCase();
  if (platform.includes('mac')) {
    return {
      gh: 'brew install gh',
      agents: {
        hermes: 'npm install -g @nousresearch/hermes-agent',
        claude: 'npm install -g @anthropic-ai/claude-code',
        cursor: 'brew install --cask cursor',
        copilot: 'npm install -g @githubnext/copilot-cli',
        aider: 'pip install aider-chat',
        codex: 'npm install -g @openai/codex',
      }
    };
  } else if (platform.includes('win')) {
    return {
      gh: 'winget install GitHub.cli',
      agents: {
        hermes: 'npm install -g @nousresearch/hermes-agent',
        claude: 'npm install -g @anthropic-ai/claude-code',
        cursor: 'winget install Cursor.Cursor',
        copilot: 'npm install -g @githubnext/copilot-cli',
        aider: 'pip install aider-chat',
        codex: 'npm install -g @openai/codex',
      }
    };
  } else {
    return {
      gh: 'sudo apt install gh  # or: sudo dnf install gh',
      agents: {
        hermes: 'npm install -g @nousresearch/hermes-agent',
        claude: 'npm install -g @anthropic-ai/claude-code',
        cursor: 'wget -q https://www.cursor.com/download -O cursor.deb && sudo dpkg -i cursor.deb',
        copilot: 'npm install -g @githubnext/copilot-cli',
        aider: 'pip install aider-chat',
        codex: 'npm install -g @openai/codex',
      }
    };
  }
}

function showErrorScreen(errors) {
  const screen = document.getElementById('error-screen');
  const content = document.getElementById('error-content');
  const retryBtn = document.getElementById('error-retry');

  let html = '';
  for (const err of errors) {
    html += `<div class="error-section">
      <h3>${err.title}</h3>
      <div class="error-msg">${err.message}</div>
      <div class="error-cmd">${err.cmd}</div>
    </div>`;
  }
  content.innerHTML = html;
  retryBtn.style.display = 'inline-block';
  screen.classList.add('visible');
}

function hideErrorScreen() {
  const screen = document.getElementById('error-screen');
  screen.classList.remove('visible');
}

async function checkBinariesAndMaybeShowError() {
  try {
    const { ghAvailable, availableAgents } = await window.electronAPI.checkBinaries();
    const platform = getPlatformInstructions();
    const errors = [];

    if (!ghAvailable) {
      ghMissing = true;
      errors.push({
        title: 'GitHub CLI (gh) is not installed',
        message: 'PR Reviewer requires the GitHub CLI to fetch pull requests. Install it with:',
        cmd: platform.gh
      });
    } else {
      ghMissing = false;
    }

    if (availableAgents.length === 0) {
      noAgentFound = true;
      errors.push({
        title: 'No AI agent found',
        message: 'PR Reviewer requires at least one AI agent for auto-fix and review features. Install one of:',
        cmd: Object.values(platform.agents).join('\n    ')
      });
    } else {
      noAgentFound = false;
    }

    if (errors.length > 0) {
      showErrorScreen(errors);
    } else {
      hideErrorScreen();
    }
  } catch (err) { console.error('[checkBinaries] Error checking binaries:', err.message); }
}

async function autoDetectAgent() {
  try {
    const result = await window.electronAPI.autoDetectAgent();
    if (result.detected) {
      // Update the select dropdown if it exists
      const select = document.getElementById('pref-ai-command');
      if (select) select.value = result.agent;
    }
  } catch (err) { console.warn('[autoDetectAgent] Agent auto-detection failed:', err.message); }
}

// Re-check on focus if previously missing
window.addEventListener('focus', async () => {
  if (ghMissing || noAgentFound) {
    await checkBinariesAndMaybeShowError();
  }
});

// Fetch config from main process
window.electronAPI.getConfig().then(async (config) => {
  appConfig = config; // Store for use in openPrDropdown(), refreshPrList(), etc.
  if (config.prNumber) prNumberInput.value = config.prNumber;
  if (config.aiTagPrefix) aiTagPrefix = config.aiTagPrefix;
  if (config.diff && config.diff.viewMode) currentDiffViewMode = config.diff.viewMode;
  // Paths never shown expanded (internal option, diff.hiddenPaths)
  hiddenPathPatterns = normalizeHiddenPathPatterns(config.diff && config.diff.hiddenPaths);
  // Note: fetchCollaborators() is called in loadPrByNumber() with the correct repoKey

  // Check binaries on startup
  await checkBinariesAndMaybeShowError();

  // Auto-detect AI agent if not configured
  await autoDetectAgent();

  // Load repos and pre-fetch PRs on startup
  try {
    const loadingToast = showToast('Loading pull requests…', 'progress', 30000);
    const { repos } = await window.electronAPI.listRepos();
    checkedRepos = (repos || []).filter(r => r.checked);
    console.log('[Startup] Checked repos:', checkedRepos.map(r => r.name).join(', ') || '(none)');
    {
      const reposToFetch = checkedRepos.length > 0
        ? checkedRepos.map(r => ({ owner: r.owner, name: r.name }))
        : [{ owner: appConfig.repoOwner || '', name: appConfig.repoName || '' }];
      const { prs, errors } = await window.electronAPI.listAllPrs({ repos: reposToFetch });
      if (errors && errors.length > 0) console.warn('[Startup] Repo errors:', errors.map(e => `${e.repo}: ${e.error}`).join('; '));
      console.log('[Startup] Fetched', prs ? prs.length : 0, 'PRs on startup');
      if (loadingToast && loadingToast._dismiss) loadingToast._dismiss();
      if (prs && prs.length > 0) {
        cachedPrList = prs;
        cachedPrListTime = Date.now();
        // Auto-load first PR if none is loaded
        if (!currentPrNumber && prs.length > 0) {
          await loadPrByNumber(prs[0].number, prs[0].repo);
        }
      } else {
        showToast('No pull requests found', 'info', 5000);
      }
    }
  } catch (startupErr) {
    console.error('[Startup] Error:', startupErr);
    showToast(`Startup error: ${startupErr.message}`, 'error', 10000);
  }
}).catch((configErr) => {
  console.error('[Config] Error:', configErr);
});

// ===================== IMAGE PASTE =====================

function setupImagePaste(textarea) {
  const form = textarea.closest('.comment-form');

  function handleImageFile(file) {
    if (!file || !file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const dataUrl = ev.target.result;
      const existing = form.querySelector('.pasted-image');
      if (existing) existing.remove();
      const img = document.createElement('img');
      img.className = 'pasted-image';
      img.src = dataUrl;
      img.style.cssText = 'max-width:100%;max-height:200px;border-radius:4px;border:1px solid #30363d;margin-top:4px;display:block;cursor:pointer;';
      img.title = 'Click to remove';
      img.addEventListener('click', () => img.remove());
      const actions = form.querySelector('.actions');
      form.insertBefore(img, actions);
    };
    reader.readAsDataURL(file);
  }

  // Paste support
  textarea.addEventListener('paste', (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault();
        handleImageFile(item.getAsFile());
        return;
      }
    }
  });

  // Drag-and-drop support on the textarea
  textarea.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    textarea.style.borderColor = '#58a6ff';
  });

  textarea.addEventListener('dragleave', (e) => {
    e.preventDefault();
    textarea.style.borderColor = '#30363d';
  });

  textarea.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    textarea.style.borderColor = '#30363d';
    const files = e.dataTransfer.files;
    if (files.length > 0) {
      handleImageFile(files[0]);
    }
  });
}

// ===================== @MENTION / COLLABORATOR TAGGING =====================

const mentionState = {
  active: false,
  textarea: null,
  query: '',
  startIndex: -1,
  selectedIndex: 0,
  filtered: [],
  dropdown: null
};

async function fetchCollaborators(repoKey) {
  try {
    collaborators = await window.electronAPI.getCollaborators(repoKey);
  } catch (e) {
    collaborators = [];
  }
}

function setupMentionHandling(textarea) {
  textarea.addEventListener('input', onMentionInput);
  textarea.addEventListener('keydown', onMentionKeydown);
  textarea.addEventListener('blur', () => {
    setTimeout(() => hideMentionDropdown(), 200);
  });
}

function onMentionInput(e) {
  const textarea = e.target;
  const value = textarea.value;
  const cursorPos = textarea.selectionStart;

  // Find @ before cursor, bounded by space/newline/start
  let atIndex = -1;
  for (let i = cursorPos - 1; i >= 0; i--) {
    if (value[i] === '@') {
      atIndex = i;
      break;
    }
    if (value[i] === ' ' || value[i] === '\n') break;
  }

  if (atIndex === -1) {
    hideMentionDropdown();
    return;
  }

  const query = value.substring(atIndex + 1, cursorPos);
  if (query.includes(' ') || query.includes('\n')) {
    hideMentionDropdown();
    return;
  }

  mentionState.query = query;
  mentionState.startIndex = atIndex;
  mentionState.textarea = textarea;

  const filtered = collaborators.filter(c =>
    c.login.toLowerCase().includes(query.toLowerCase())
  ).slice(0, 10);

  if (filtered.length === 0) {
    hideMentionDropdown();
    return;
  }

  mentionState.filtered = filtered;
  mentionState.selectedIndex = 0;
  mentionState.active = true;

  showMentionDropdown(textarea, filtered);
}

function showMentionDropdown(textarea, items) {
  if (!mentionState.dropdown) {
    mentionState.dropdown = document.createElement('div');
    mentionState.dropdown.id = 'mention-dropdown';
    document.body.appendChild(mentionState.dropdown);
  }

  const rect = textarea.getBoundingClientRect();
  const dropdown = mentionState.dropdown;

  dropdown.style.top = (rect.bottom + 4) + 'px';
  dropdown.style.left = rect.left + 'px';
  dropdown.style.minWidth = Math.min(rect.width, 300) + 'px';

  dropdown.innerHTML = items.map((item, i) => `
    <div class="mention-item${i === 0 ? ' active' : ''}" data-index="${i}" data-login="${escapeHtml(item.login)}">
      <img class="mention-avatar" src="${item.avatar_url}" alt="">
      <span class="mention-username">${escapeHtml(item.login)}</span>
    </div>
  `).join('');

  dropdown.style.display = 'block';

  // Add click handlers
  dropdown.querySelectorAll('.mention-item').forEach(el => {
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      selectMention(el.dataset.login);
    });
  });
}

function hideMentionDropdown() {
  mentionState.active = false;
  if (mentionState.dropdown) {
    mentionState.dropdown.style.display = 'none';
  }
}

function onMentionKeydown(e) {
  if (!mentionState.active) return;

  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation(); // Don't close the comment dialog
    hideMentionDropdown();
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    mentionState.selectedIndex = Math.min(mentionState.selectedIndex + 1, mentionState.filtered.length - 1);
    updateMentionHighlight();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    mentionState.selectedIndex = Math.max(mentionState.selectedIndex - 1, 0);
    updateMentionHighlight();
  } else if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault();
    selectMention(mentionState.filtered[mentionState.selectedIndex].login);
  }
}

function updateMentionHighlight() {
  if (!mentionState.dropdown) return;
  mentionState.dropdown.querySelectorAll('.mention-item').forEach((el, i) => {
    el.classList.toggle('active', i === mentionState.selectedIndex);
  });
  const activeEl = mentionState.dropdown.querySelector('.mention-item.active');
  if (activeEl) activeEl.scrollIntoView({ block: 'nearest' });
}

function selectMention(login) {
  const textarea = mentionState.textarea;
  const value = textarea.value;
  const before = value.substring(0, mentionState.startIndex);
  const after = value.substring(textarea.selectionStart);

  textarea.value = before + '@' + login + ' ' + after;
  textarea.selectionStart = textarea.selectionEnd = (before + '@' + login + ' ').length;

  hideMentionDropdown();
  textarea.focus();
}

// ===================== COMMENT NAVIGATION =====================

function updateCommentNav() {
  const count = comments.length;
  if (count === 0) {
    commentNav.style.display = 'none';
    currentCommentIndex = -1;
    return;
  }
  commentNav.style.display = 'inline-flex';
  commentNav.style.alignItems = 'center';
  if (currentCommentIndex >= count) currentCommentIndex = count - 1;
  if (currentCommentIndex < 0) currentCommentIndex = 0;
  commentNavLabel.textContent = `${currentCommentIndex + 1} / ${count}`;
}

function navigateToComment(direction) {
  const count = comments.length;
  if (count === 0) return;

  if (direction === 'next') {
    currentCommentIndex = (currentCommentIndex + 1) % count;
  } else {
    currentCommentIndex = (currentCommentIndex - 1 + count) % count;
  }

  updateCommentNav();

  // Find and scroll to the marker
  const currentComment = comments[currentCommentIndex];
  if (!currentComment) return;
  // The marker lives in its file's diff body: expand the file first, or jumping to
  // a comment inside a collapsed file scrolls to a hidden row and nothing happens.
  expandFileForComment(currentComment.file);
  const markers = document.querySelectorAll('[data-comment-uid]');
  for (const m of markers) {
    if (parseInt(m.dataset.commentUid, 10) === currentComment._uid) {
      m.scrollIntoView({ behavior: 'instant', block: 'center' });
      // Brief highlight
      m.style.outline = '2px solid #58a6ff';
      setTimeout(() => { m.style.outline = ''; }, 1500);
      return;
    }
  }
}

btnPrevComment.addEventListener('click', () => navigateToComment('prev'));
btnNextComment.addEventListener('click', () => navigateToComment('next'));

// ===================== EXPORT AS MARKDOWN =====================

async function exportAsMarkdown() {
  const prNumber = prNumberInput.value.trim();
  const prNum = prNumber || 'unknown';
  const reviewBodyText = reviewBody.value.trim();
  const type = 'comment'; // Default type for export

  let md = `# PR #${prNum} Review\n\n`;
  md += `**Date:** ${new Date().toISOString()}\n`;
  md += `**Files changed:** ${(currentDiff.match(/diff --git/g) || []).length}\n\n`;

  if (reviewBodyText) {
    md += `## Review Summary\n\n${reviewBodyText}\n\n`;
  }

  // Group comments by file
  const byFile = {};
  for (const c of comments) {
    if (!byFile[c.file]) byFile[c.file] = [];
    byFile[c.file].push(c);
  }

  const prComments = comments.filter(c => !c.isAiTagged);
  const aiComments = comments.filter(c => c.isAiTagged);

  if (prComments.length > 0) {
    md += `## Line & File Comments (${prComments.length})\n\n`;
    for (const [file, fileComments] of Object.entries(byFile)) {
      const prFileComments = fileComments.filter(c => !c.isAiTagged);
      if (prFileComments.length === 0) continue;
      md += `### ${file}\n\n`;
      for (const c of prFileComments) {
        if (c.level === 'file') {
          md += `**File-level comment:**\n> ${c.text}\n\n`;
        } else {
          md += `**Line ${c.line}** (${c.side}):\n`;
          if (c.codeContext) {
            md += `\`\`\`\n${c.codeContext}\n\`\`\`\n`;
          }
          md += `> ${c.text}\n\n`;
          if (c.imageDataUrl) {
            const imgName = `comment-${comments.indexOf(c)}-${Date.now()}.png`;
            const imgResult = await window.electronAPI.saveImage({
              reviewDir: null, imageDataUrl: c.imageDataUrl, fileName: imgName
            });
            // Prefer S3 URL (works in GitHub markdown), fall back to local path
            const imgRef = (imgResult && imgResult.url) || (imgResult && imgResult.localPath) || null;
            if (imgRef) {
              md += `![comment image](${imgRef})\n\n`;
            } else {
              md += `*(image could not be saved)*\n\n`;
            }
          }
        }
      }
    }
  }

  if (aiComments.length > 0) {
    md += `## AI-Tagged Comments (${aiComments.length})\n\n`;
    for (const c of aiComments) {
      if (c.level === 'file') {
        md += `**${c.file}** — ${c.text}\n\n`;
      } else {
        md += `**${c.file}:${c.line}** (${c.side}) — ${c.text}\n\n`;
      }
    }
  }

  const defaultName = `pr-${prNum}-review.md`;
  const savedPath = await window.electronAPI.exportMarkdown({ markdown: md, defaultName });
  if (savedPath) {
    prInfo.innerHTML = `<strong style="color:#3fb950">✓ Exported to ${savedPath.split('/').pop()}</strong>`;
  }
}

// ===================== SHOW/HIDE BUTTONS =====================

function showReviewButtons() {
  btnApprove.style.display = 'inline-block';
  btnRequestChanges.style.display = 'inline-block';
}

// ===================== PR LOADING =====================

const NEXT_PR_EDGE_PX = 60; // distance from screen edge (px) that reveals an arrow

// Current position within cachedPrList, used to resolve prev/next.
let currentPrIndex = -1;
// Navigation history — records recently viewed/reviewed PRs so the back arrow
// can return to a PR even after it was removed from the pending list (e.g. the
// one just reviewed). Most recent is at the end. prNavIndex points at current.
let prNavHistory = [];
let prNavIndex = -1;
// Declared here (before the arrow functions reference them) to avoid a
// temporal-dead-zone error when loadDiff/updatePrArrowStates run early.
let cachedPrList = null;
let currentPrNumber = null;

// Record a PR visit in navigation history. Slices off any forward entries if we
// had navigated back, then appends (or moves) this PR to the end.
function recordNavVisit(number, repo) {
  const key = String(number) + ':' + (repo || '');
  if (prNavHistory.length === 0) {
    prNavHistory.push({ number, repo });
    prNavIndex = 0;
    return;
  }
  // If we navigated back, drop forward history.
  prNavHistory = prNavHistory.slice(0, prNavIndex + 1);
  const last = prNavHistory[prNavHistory.length - 1];
  if (last && String(last.number) === String(number) && (last.repo || '') === (repo || '')) {
    prNavIndex = prNavHistory.length - 1;
    return;
  }
  prNavHistory.push({ number, repo });
  prNavIndex = prNavHistory.length - 1;
  if (prNavHistory.length > 100) {
    prNavHistory = prNavHistory.slice(prNavHistory.length - 100);
    prNavIndex = prNavHistory.length - 1;
  }
}

// ===== Diff loading indicator =====
function showDiffLoading(text) {
  const el = document.getElementById('diff-loading');
  if (!el) return;
  const t = document.getElementById('diff-loading-text');
  if (t) t.textContent = text || 'Loading diff…';
  el.classList.add('show');
  const dc = document.getElementById('diff-container');
  if (dc) dc.style.display = 'none';
  // Hide the empty and all-done states so the loading indicator is the only
  // visible element in the main content area (otherwise they keep occupying the
  // flex space and push the spinner to the bottom / off-screen).
  const es = document.getElementById('empty-state');
  if (es) es.style.display = 'none';
  const ad = document.getElementById('all-done-state');
  if (ad) ad.style.display = 'none';
}
function hideDiffLoading() {
  const el = document.getElementById('diff-loading');
  if (el) el.classList.remove('show');
  const dc = document.getElementById('diff-container');
  if (dc) dc.style.display = '';
}

// Show an error in the BODY (main content area) without touching the PR title
// bar, so the user always knows which PR they were trying to view.
function showBodyError(message) {
  const bodyError = document.getElementById('body-error');
  if (bodyError) {
    bodyError.innerHTML = `<div class="be-title">Error loading this PR</div><div>${escapeHtml(message)}</div>`;
    bodyError.style.display = 'block';
  }
  hideDiffLoading();
  const dc = document.getElementById('diff-container');
  if (dc) dc.style.display = 'none';
  const emptyState = document.getElementById('empty-state');
  if (emptyState) emptyState.style.display = 'none';
  const allDone = document.getElementById('all-done-state');
  if (allDone) allDone.style.display = 'none';
  resetButtons();
}

function clearBodyError() {
  const bodyError = document.getElementById('body-error');
  if (bodyError) { bodyError.style.display = 'none'; bodyError.innerHTML = ''; }
}

// Celebratory screen shown when every PR has been reviewed. Clears the diff and
// hides all the stale UI, then shows a green checkmark + "All caught up!".
function showAllDoneState() {
  currentPrNumber = null;
  currentPrTitle = '';
  const ad = document.getElementById('all-done-state');
  const es = document.getElementById('empty-state');
  const dc = document.getElementById('diff-container');
  const loading = document.getElementById('diff-loading');
  // Clear the previous PR's content
  if (dc) { dc.innerHTML = ''; dc.style.display = 'none'; }
  if (loading) loading.classList.remove('show');
  if (es) es.style.display = 'none';
  if (ad) ad.style.display = 'flex';
  if (fileSidebarList) fileSidebarList.innerHTML = '';
  // No more PRs → hide the files-changed sidebar entirely (nothing to list)
  if (fileSidebar) fileSidebar.style.display = 'none';
  // Hide the review buttons — there's no PR to act on
  if (btnApprove) btnApprove.style.display = 'none';
  if (btnRequestChanges) btnRequestChanges.style.display = 'none';
  prInfo.innerHTML = '<strong style="color:#3fb950">All caught up!</strong>';
  resetButtons();
  closeReviewHistoryDropdown();
  updatePrArrowStates();
}

// Re-check for new pull requests pending review, shown on the "All caught up!"
// screen. Refreshes the pending PR list; if anything new arrives, loads the
// first one (which hides the all-done screen). If still nothing, stays put.
async function recheckForNewPrs() {
  const toast = showToast('Checking for new pull requests…', 'progress', 30000);
  try {
    const prs = await refreshPrList();
    if (toast && toast._dismiss) toast._dismiss();
    if (!prs || prs.length === 0) {
      showToast('Still all caught up — no new pull requests', 'info');
      return;
    }
    showToast(`Found ${prs.length} PR${prs.length > 1 ? 's' : ''} to review`, 'success');
    await loadPrByNumber(prs[0].number, prs[0].repo);
  } catch (err) {
    if (toast && toast._dismiss) toast._dismiss();
    showSafeToast(`⚠ Failed to re-check for new PRs: ${err.message}`, 'error', 10000);
  }
}

// Re-check button on the "All caught up!" screen
const btnRecheckPrs = document.getElementById('btn-recheck-prs');
if (btnRecheckPrs) btnRecheckPrs.addEventListener('click', () => { recheckForNewPrs(); });

// ===== Edge arrows: next (right) / prev (left) =====
const prevPrArrow = document.getElementById('prev-pr-arrow');
const nextPrArrow = document.getElementById('next-pr-arrow');

function currentIndexInList() {
  if (!cachedPrList || currentPrNumber == null) return -1;
  return cachedPrList.findIndex(pr => String(pr.number) === String(currentPrNumber));
}

// The PR the reviewer lands on next: the one AFTER `prNumber` in the pending
// list. When `prNumber` is not in the list (opened from search or the PR number
// box) the first pending PR is next; when it is the last pending PR there is
// nothing after it. Shared by the next arrow and the background prefetches so
// they can never disagree: the prefetch used to take "the first PR that isn't
// this one", which warmed an unrelated PR whenever the reviewer was not on the
// top of the list, so the real next PR still had to be built from scratch
// (10-30s of git work) the moment they advanced.
function nextPendingPrFor(prNumber) {
  if (!cachedPrList || cachedPrList.length === 0) return null;
  const idx = cachedPrList.findIndex(pr => String(pr.number) === String(prNumber));
  if (idx < 0) return cachedPrList[0] || null; // not in the pending list
  if (idx < cachedPrList.length - 1) return cachedPrList[idx + 1];
  return null; // last pending PR — nothing after it
}

// Enable/disable arrows based on whether a prev/next PR actually exists.
// Arrows still reveal on edge hover, but appear disabled when at the ends.
// Consults BOTH navigation history (so back/forward work even after a PR was
// removed from the pending list, e.g. the one just reviewed) AND the cached
// pending list (so arrows work before any history exists).
function updatePrArrowStates() {
  const idx = currentIndexInList();
  const listLen = cachedPrList ? cachedPrList.length : 0;
  const hasListPrev = idx > 0;
  const hasListNext = idx >= 0 && idx < listLen - 1;
  const anyListNext = listLen > 0 && idx < 0;
  const hasHistPrev = prNavIndex > 0;
  const hasHistNext = prNavIndex >= 0 && prNavIndex < prNavHistory.length - 1;
  const hasPrev = hasHistPrev || hasListPrev;
  const hasNext = hasHistNext || hasListNext || anyListNext;
  if (prevPrArrow) prevPrArrow.classList.toggle('disabled', !hasPrev);
  if (nextPrArrow) nextPrArrow.classList.toggle('disabled', !hasNext);
}

function gotoNextPr() {
  if (prNavIndex >= 0 && prNavIndex < prNavHistory.length - 1) {
    prNavIndex++;
    const nextPr = prNavHistory[prNavIndex];
    showDiffLoading('Loading next PR #' + nextPr.number + '…');
    loadPrByNumber(nextPr.number, nextPr.repo)
      .catch(advanceErr => {
        console.error('[next-pr] Failed to load next PR:', advanceErr);
        hideDiffLoading();
        prInfo.innerHTML = `<strong style="color:#f85149">Error loading next PR:</strong> ${escapeHtml(advanceErr.message)}`;
        resetButtons();
      });
    return;
  }
  // Fallback: no forward history entry — try the cached pending list.
  // Advance FORWARD from the current PR: the next PR after it in the pending
  // list. If the current PR is not in the list (e.g. chosen from a recent/
  // search entry), take the first pending PR. When the current PR is the LAST
  // one in the list, stay on it (do NOT wrap to the start, do NOT go to the
  // very first pending — the user asked to advance forward, and once there are
  // no more PRs after the current one, keep showing the last awaiting one).
  if (!cachedPrList || cachedPrList.length === 0) { showToast('No next PR', 'info'); return; }
  const nextPr = nextPendingPrFor(currentPrNumber);
  // If we're at the last PR in the list, there is no PR after it — keep the
  // current one on screen and don't wrap around.
  if (!nextPr) { showToast('No next PR — you are on the last one', 'info'); return; }
  showDiffLoading('Loading next PR #' + nextPr.number + '…');
  loadPrByNumber(nextPr.number, nextPr.repo)
    .catch(advanceErr => {
      console.error('[next-pr] Failed to load next PR:', advanceErr);
      hideDiffLoading();
      prInfo.innerHTML = `<strong style="color:#f85149">Error loading next PR:</strong> ${escapeHtml(advanceErr.message)}`;
      resetButtons();
    });
}

function gotoPrevPr() {
  if (prNavIndex > 0) {
    prNavIndex--;
    const prevPr = prNavHistory[prNavIndex];
    showDiffLoading('Loading previous PR #' + prevPr.number + '…');
    loadPrByNumber(prevPr.number, prevPr.repo)
      .catch(advanceErr => {
        console.error('[prev-pr] Failed to load previous PR:', advanceErr);
        hideDiffLoading();
        prInfo.innerHTML = `<strong style="color:#f85149">Error loading previous PR:</strong> ${escapeHtml(advanceErr.message)}`;
        resetButtons();
      });
    return;
  }
  // Fallback: no history — try the cached pending list
  if (!cachedPrList || cachedPrList.length === 0) { showToast('No previous PR', 'info'); return; }
  const idx = currentIndexInList();
  if (idx <= 0) { showToast('No previous PR', 'info'); return; }
  const prevPr = cachedPrList[idx - 1];
  showDiffLoading('Loading previous PR #' + prevPr.number + '…');
  loadPrByNumber(prevPr.number, prevPr.repo)
    .catch(advanceErr => {
      console.error('[prev-pr] Failed to load previous PR:', advanceErr);
      hideDiffLoading();
      prInfo.innerHTML = `<strong style="color:#f85149">Error loading previous PR:</strong> ${escapeHtml(advanceErr.message)}`;
      resetButtons();
    });
}

if (prevPrArrow) prevPrArrow.addEventListener('click', gotoPrevPr);
if (nextPrArrow) nextPrArrow.addEventListener('click', gotoNextPr);

document.addEventListener('mousemove', (e) => {
  // Only reveal arrows when the cursor is in the main content area, i.e. BELOW
  // the top review bar. Moving the mouse to an edge inside the header shouldn't
  // show the prev/next arrows.
  const barH = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--review-bar-height')) || 52;
  const inContent = e.clientY > barH;
  const nearRight = e.clientX >= (window.innerWidth - NEXT_PR_EDGE_PX);
  const nearLeft = e.clientX <= NEXT_PR_EDGE_PX;
  if (nextPrArrow) nextPrArrow.classList.toggle('visible', inContent && nearRight);
  if (prevPrArrow) prevPrArrow.classList.toggle('visible', inContent && nearLeft);
});
// Hide both again once the cursor leaves the window
document.addEventListener('mouseleave', () => {
  if (nextPrArrow) nextPrArrow.classList.remove('visible');
  if (prevPrArrow) prevPrArrow.classList.remove('visible');
});
updatePrArrowStates();

const btnPrList = document.getElementById('btn-pr-list');
const prDropdown = document.getElementById('pr-dropdown');
let prDropdownOpen = false;

// Enter in PR number input loads that PR
prNumberInput.addEventListener('keydown', async (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const num = parseInt(prNumberInput.value.trim(), 10);
    if (num > 0) {
      await loadPrByNumber(num);
    }
  }
});

// Copy PR number — the PR # box holds the number of the PR on screen, so the
// icon beside it just lifts that number onto the clipboard (for a ticket, a
// commit message, a chat). Copies the digits only, never a leading '#'.
if (btnCopyPr) {
  btnCopyPr.addEventListener('click', (e) => {
    e.stopPropagation();
    const prNumber = String(currentPrNumber != null ? currentPrNumber : prNumberInput.value).replace(/^#/, '').trim();
    if (!prNumber) {
      showToast('No PR loaded', 'info', 2000);
      return;
    }
    // Clipboard goes through the main process: navigator.clipboard has no
    // clipboard-write permission in the renderer.
    window.electronAPI.copyText(prNumber).then((ok) => {
      if (ok) showToast('Copied PR #' + prNumber, 'info', 2000);
      else showToast('Failed to copy PR number', 'error', 3000);
    }).catch((err) => {
      console.error('Failed to copy PR number:', err);
      showToast('Failed to copy PR number', 'error', 3000);
    });
  });
}

async function loadPrByNumber(prNumber, repoKey, force = false) {
  console.log('[loadPr] Loading PR #' + prNumber, 'repo:', repoKey || 'default');
  // Stage-2 contributor state belongs to the PR it was computed for — drop it
  // when a different PR is opened so a stale reduced list can never win.
  if (String(prNumber) !== String(currentPrNumber)) {
    prAuthorsRefined = null;
    prInfoState = null;
  }
  clearAiChat(); // Reset AI chat for the new PR — stale branch/PR context shouldn't linger
  // Drop the previous PR's error before anything else: showBodyError() is only
  // ever cleared here, so a failed PR's message otherwise stays on screen while
  // the next PR loads (and even after it loads successfully).
  clearBodyError();
  // Show the loading indicator immediately so the previous PR's diff doesn't
  // linger while the next one loads (the title bar changes before the diff).
  showDiffLoading('Loading PR #' + prNumber + '…');
  const loadingToast = showToast('Loading PR…', 'progress', 30000);

  try {
    // Phase 0: Show title/author/assignees instantly from the in-memory pending
    // list (cachedPrList) when available — zero IPC, zero GitHub call. This makes
    // the title appear the instant a PR is selected on every navigation path,
    // even before the prefetch cache or metadata fetch resolves.
    const pendingPr = (cachedPrList || []).find(pr => String(pr.number) === String(prNumber) && (!repoKey || (pr.repo || '') === repoKey));
    if (pendingPr) {
      currentPrTitle = pendingPr.title || '';
      currentPrNumber = prNumber;
      currentRepoKey = repoKey || null;
      document.title = currentPrTitle ? `${currentPrTitle} — PR Reviewer` : `PR Reviewer — PR #${prNumber}`;
      prNumberInput.value = prNumber;
      updatePrInfoBar(prNumber, currentPrTitle, {
        prAuthor: pendingPr.author,
        prAssignees: (pendingPr.assignees || []).filter(a => a !== pendingPr.author),
        filesChanged: 0,
        reviewInfo: null,
        baseRefName: pendingPr.base || ''
      });
      console.log('[loadPr] Title shown instantly from pending list for PR #' + prNumber + ':', currentPrTitle);
    }

    // Phase 0b: warm the NEXT PR's header metadata while this one loads. One
    // cheap gh pr view, no git work, so it finishes long before the reviewer
    // advances and the next header does not have to wait on the diff prefetch.
    prefetchNextPrMeta(prNumber, repoKey);

    // Phase 1: Fetch metadata first (~1-2s) — title, author, assignees
    // This shows the user key info immediately while the diff loads
    let prMeta = null;
    if (window.electronAPI.getPrInfo) {
      try {
        prMeta = await window.electronAPI.getPrInfo({ prNumber, repo: repoKey });
        if (prMeta && !prMeta.error) {
          // Update UI immediately with metadata
          currentPrTitle = prMeta.prTitle || '';
          currentPrNumber = prNumber;
          currentRepoKey = repoKey || null;
          recordNavVisit(prNumber, repoKey);
          currentPrBody = prMeta.prBody || '';
          document.title = currentPrTitle ? `${currentPrTitle} — PR Reviewer` : `PR Reviewer — PR #${prNumber}`;
          prNumberInput.value = prNumber;
          // Show title/author immediately — diff count will update when diff arrives
          updatePrInfoBar(prNumber, currentPrTitle, {
            prAuthor: prMeta.prAuthor,
            prAssignees: prMeta.prAssignees,
            prOtherAuthors: prMeta.prOtherAuthors || [],
            filesChanged: prMeta.filesChanged,
            reviewInfo: null // Will be set when diff loads
          });
          // Start review comments fetch early (doesn't depend on diff)
          fetchAndDisplayReviewComments(prNumber, repoKey).catch((err) => { console.warn('[loadPr] Failed to fetch review comments:', err.message); });
          // Load commits early
          loadPrCommits(prNumber);
          // Fetch collaborators early
          if (repoKey) fetchCollaborators(repoKey);
          console.log('[loadPr] Metadata loaded for PR #' + prNumber + ':', currentPrTitle);
        }
      } catch (metaErr) {
        console.warn('[loadPr] Fast metadata fetch failed, will get from diff:', metaErr.message);
      }
    }

    // Phase 2: Load the diff (may be instant from prefetch cache, or 10-30s).
    // force reloads must bypass the viewed-PR cache so Cmd+R shows fresh diffs.
    const result = await window.electronAPI.loadPr({ prNumber, repo: repoKey, force });
    if (result.error) {
      showBodyError(result.error);
      if (loadingToast && loadingToast._dismiss) loadingToast._dismiss();
      return;
    }
    currentFileName = result.fileName || `pr-${prNumber}.diff`;
    currentDiffContent = result.content;
    currentDiffFilePath = result.filePath;
    currentRepoPath = result.repoPath || null;
    currentBaseSha = result.baseSha || null;
    currentHeadSha = result.headSha || null;
    currentSinceReviewRef = result.sinceReviewRef || null;
    currentResidueRanges = result.residueRanges || {};
    allExtensionsInDiff = extractExtensionsFromDiff(result.content);
    loadDiff(result.content, result.filePath);

    // Store PR metadata (from diff result, in case fast metadata wasn't available)
    if (!currentPrTitle) currentPrTitle = result.prTitle || '';
    if (!currentPrNumber) currentPrNumber = prNumber;
    if (!currentRepoKey) currentRepoKey = repoKey || null;
    recordNavVisit(prNumber, repoKey);
    if (!currentPrBody) currentPrBody = result.prBody || '';

    // Check for saved PR draft (persists across app restarts)
    try {
      const prDraft = await window.electronAPI.loadPrDraft(prNumber);
      if (prDraft && prDraft.comments && prDraft.comments.length > 0) {
        // Clear any comments restored from file-based draft
        comments = [];
        diffContainer.querySelectorAll('.line-comment-marker, .file-comment-marker').forEach(el => el.remove());
        if (prDraft.reviewBody) reviewBody.value = prDraft.reviewBody;
        restoreDraft({ comments: prDraft.comments });
      }
    } catch (err) {
      console.warn('[loadPr] No PR draft or failed to load:', err.message);
    }

    // Download GitHub-attached images to local files (they need auth to access)
    if (currentPrBody.includes('github.com/user-attachments/')) {
      try {
        const dlResult = await window.electronAPI.downloadGithubImages({ prBody: currentPrBody });
        if (dlResult.prBody) currentPrBody = dlResult.prBody;
      } catch (err) {
        console.warn('[pr] Image download failed:', err.message);
      }
    }

    // Detect before/after image pairs in PR body
    beforeAfterPairs = detectBeforeAfterPairs(currentPrBody);

    // Update title bar (may already be set from fast metadata, now we have full info)
    document.title = currentPrTitle ? `${currentPrTitle} — PR Reviewer` : `PR Reviewer — PR #${prNumber}`;
    prNumberInput.value = prNumber;

    // Build info bar with full data (including review info from diff)
    updatePrInfoBar(prNumber, currentPrTitle, result);

    // A different PR is now on screen — show its description without waiting for
    // a click. The body is final at this point (GitHub images already rewritten
    // to local files), so the pane never opens on a half-downloaded body.
    autoShowPrDescForNewPr(prNumber);

    // Fetch collaborators and review comments if not already started
    if (!prMeta || prMeta.error) {
      if (repoKey) fetchCollaborators(repoKey);
      fetchAndDisplayReviewComments(prNumber, repoKey).catch((err) => { console.warn('[loadPr] Failed to fetch review comments:', err.message); });
      loadPrCommits(prNumber);
    }

    if (loadingToast && loadingToast._dismiss) loadingToast._dismiss();

    // Phase 3: Prefetch the next PR in the list
    prefetchNextPr(prNumber, repoKey);
  } catch (err) {
    showBodyError(err.message);
    if (loadingToast && loadingToast._dismiss) loadingToast._dismiss();
  }
}

// Prefetch the next PR in the cached list so it loads instantly when advancing
// "next" must mean the SAME PR the next arrow and auto-advance go to — see
// nextPendingPrFor. Warming any other PR (the old "first PR that isn't this
// one" rule) left the real next PR unbuilt, so advancing waited 10-30s.
function prefetchNextPr(currentPrNumber, currentRepoKey) {
  const nextPr = nextPendingPrFor(currentPrNumber);
  if (!nextPr) return;
  if (!window.electronAPI.prefetchPr) return;
  console.log('[prefetch] Starting background fetch for next PR #' + nextPr.number);
  window.electronAPI.prefetchPr({ prNumber: nextPr.number, repo: nextPr.repo || currentRepoKey })
    .then(result => {
      if (result.error) {
        console.warn('[prefetch] Failed for PR #' + nextPr.number + ':', result.error);
      } else {
        console.log('[prefetch] PR #' + nextPr.number + ' ready:', result.status);
      }
    })
    .catch(err => console.warn('[prefetch] Error:', err.message));
}

// Prefetch only the header metadata of the next PR (title, author, description,
// file count). Independent of prefetchNextPr: that one does 10-30s of git work
// and may still be running when the reviewer advances, while this finishes in
// about half a second. Fire and forget.
function prefetchNextPrMeta(currentPrNumber, currentRepoKey) {
  const nextPr = nextPendingPrFor(currentPrNumber);
  if (!nextPr) return;
  if (!window.electronAPI.prefetchPrMeta) return;
  console.log('[prefetch] Warming metadata for next PR #' + nextPr.number);
  window.electronAPI.prefetchPrMeta({ prNumber: nextPr.number, repo: nextPr.repo || currentRepoKey })
    .then(result => {
      if (result && result.error) console.warn('[prefetch] Metadata failed for PR #' + nextPr.number + ':', result.error);
    })
    .catch(err => console.warn('[prefetch] Metadata error:', err.message));
}

// PR dropdown toggle
btnPrList.addEventListener('click', async (e) => {
  e.stopPropagation();
  closeRepoDropdown(); // Close repo dropdown when opening PR dropdown
  if (prDropdownOpen) {
    closePrDropdown();
  } else {
    await openPrDropdown();
  }
});

function closePrDropdown() {
  prDropdown.classList.remove('open');
  prDropdownOpen = false;
}

async function openPrDropdown() {
  closePrDescDropdown();
  // Position dropdown directly under the ▾ button
  const btnRect = btnPrList.getBoundingClientRect();
  prDropdown.style.top = (btnRect.bottom + 4) + 'px';
  prDropdown.style.right = (window.innerWidth - btnRect.right) + 'px';
  prDropdown.style.left = 'auto';

  prDropdown.classList.add('open');
  prDropdownOpen = true;

  // Clear search when opening
  const searchInput = document.getElementById('pr-search');
  if (searchInput) searchInput.value = '';

  // Show cached results immediately, then fetch fresh data in background
  if (cachedPrList) {
    renderPrList(cachedPrList);
  }

  // Always fetch fresh data in background and update
  try {
    const reposToFetch = checkedRepos.length > 0
      ? checkedRepos.map(r => ({ owner: r.owner, name: r.name }))
      : [{ owner: appConfig.repoOwner || '', name: appConfig.repoName || '' }];
    const { prs, errors } = await window.electronAPI.listAllPrs({ repos: reposToFetch });
    if (errors && errors.length > 0) {
      console.warn('[PR dropdown] Repo errors:', errors.map(e => `${e.repo}: ${e.error}`).join('; '));
    }
    if (prs && prs.length > 0) {
      cachedPrList = prs;
      cachedPrListTime = Date.now();
    } else if (prs && prs.length === 0) {
      cachedPrList = [];
      cachedPrListTime = Date.now();
    }
    // Re-render with fresh data if dropdown is still open
    if (prDropdownOpen) {
      const currentSearch = document.getElementById('pr-search')?.value || '';
      renderPrList(cachedPrList, currentSearch);
    }
  } catch (err) {
    console.error('[PR dropdown] Fetch error:', err);
  }
}

// Refresh PR list in background (update cache and re-render if dropdown is open)
async function refreshPrList() {
  try {
    const reposToFetch = checkedRepos.length > 0
      ? checkedRepos.map(r => ({ owner: r.owner, name: r.name }))
      : [{ owner: appConfig.repoOwner || '', name: appConfig.repoName || '' }];
    const { prs, errors } = await window.electronAPI.listAllPrs({ repos: reposToFetch });
    if (errors && errors.length > 0) console.warn('[refreshPrList] Repo errors:', errors.map(e => `${e.repo}: ${e.error}`).join('; '));
    if (!prs) return null;
    cachedPrList = prs;
    cachedPrListTime = Date.now();
    if (prDropdownOpen) {
      const searchInput = document.getElementById('pr-search');
      renderPrList(prs, searchInput ? searchInput.value : '');
    }
    return prs;
  } catch { return null; }
}

// Reload button for the PR dropdown (the circular-arrow icon in the search
// row). It sits inside the sticky search row so it stays reachable while the
// list scrolls. Every renderPrList() recreates it, so the handler is wired
// fresh each time.
function prReloadButtonHtml() {
  return `<button class="pr-reload-btn" id="pr-reload" title="Reload PR list" aria-label="Reload PR list">
        <svg viewBox="0 0 24 24"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10"/><path d="M20.49 15a9 9 0 0 1-14.85 3.36L1 14"/></svg>
      </button>`;
}

function wirePrReloadButton() {
  const btn = document.getElementById('pr-reload');
  if (!btn) return;
  btn.addEventListener('click', async (e) => {
    e.stopPropagation(); // never let the click close the dropdown
    if (btn.disabled) return;
    btn.disabled = true;
    btn.classList.add('spinning');
    const loadingToast = typeof showToast === 'function' ? showToast('Reloading PR list…', 'progress', 20000) : null;
    const clearLoading = () => { if (loadingToast && loadingToast._dismiss) loadingToast._dismiss(); };
    try {
      const prs = await refreshPrList();
      clearLoading();
      if (!prs) showToast('Could not reload the PR list', 'error', 6000);
      else if (prs.length === 0) {
        // Nothing pending any more: the empty list is not the whole story — the
        // main screen has nothing left to review either, so switch it to the
        // "All caught up!" state (the same screen the last review lands on).
        closePrDropdown();
        showToast('PR list reloaded — nothing pending', 'success', 3000);
        showAllDoneState();
      }
      else showToast(`PR list reloaded — ${prs.length} pending`, 'success', 3000);
    } catch (err) {
      clearLoading();
      showToast('Could not reload the PR list', 'error', 6000);
    } finally {
      // refreshPrList re-renders the dropdown, which replaces this element.
      if (btn.isConnected) {
        btn.disabled = false;
        btn.classList.remove('spinning');
      }
    }
  });
}

// Render PR list into the dropdown
function renderPrList(prs, filterText) {
  const searchValue = (filterText || '').toLowerCase().trim();

  // Filter PRs by search text (title, author, number, repo, assignees)
  let filtered = prs || [];
  if (searchValue) {
    filtered = prs.filter(pr => {
      const title = (pr.title || '').toLowerCase();
      const author = (pr.author || '').toLowerCase();
      const num = String(pr.number);
      const repo = (pr.repo || '').toLowerCase();
      const assignees = (pr.assignees || []).join(' ').toLowerCase();
      return title.includes(searchValue) || author.includes(searchValue) || num.includes(searchValue) || repo.includes(searchValue) || assignees.includes(searchValue);
    });
  }

  if (!prs || prs.length === 0) {
    // With no filter and no PRs at all, "no PRs match your filter" would be a
    // lie — say what actually happened.
    const emptyMsg = searchValue
      ? `No PRs match "${escapeHtml(searchValue)}"`
      : 'No pull requests pending review';
    prDropdown.innerHTML = `
      <div class="pr-search-wrapper">
        <span class="search-icon"><svg viewBox="0 0 24 24" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg></span>
        <input type="text" id="pr-search" placeholder="Search PRs by title, author, or number...">
        ${prReloadButtonHtml()}
      </div>
      <div class="pr-dropdown-header">Pull Requests Pending Review</div>
      <div class="pr-empty">${emptyMsg}</div>`;
    wirePrReloadButton();
    return;
  }

  const hasMultipleRepos = checkedRepos.length > 1;
  let html = `
    <div class="pr-search-wrapper">
      <span class="search-icon"><svg viewBox="0 0 24 24" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg></span>
      <input type="text" id="pr-search" placeholder="Search PRs by title, author, or number..." value="${escapeHtml(searchValue)}">
      ${prReloadButtonHtml()}
    </div>
    <div class="pr-dropdown-header">Pull Requests Pending Review (${filtered.length}${searchValue ? ' of ' + prs.length : ''})</div>`;
  for (const pr of filtered) {
    const date = new Date(pr.created).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const draft = pr.draft ? '<span class="pr-draft">DRAFT</span>' : '';
    const repoLabel = hasMultipleRepos && pr.repo ? `<span class="pr-repo-label"> ${escapeHtml(pr.repo)}</span>` : '';
    const assignees = (pr.assignees || []).filter(a => a !== pr.author);
    const assigneeLabel = assignees.length > 0 ? `<span class="pr-assignees"> → ${assignees.map(a => escapeHtml(a)).join(', ')}</span>` : '';
    html += `
      <div class="pr-item" data-pr="${pr.number}" data-repo="${pr.repo || ''}">
        <div class="pr-item-content">
          <div class="pr-title">${escapeHtml(pr.title)}${draft}</div>
          <div class="pr-meta">
            <span class="pr-number">#${pr.number}</span>
            <span class="pr-author"> by ${escapeHtml(pr.author)}</span>${assigneeLabel}${repoLabel}
            <span> · ${date}</span>
          </div>
        </div>
        <button class="pr-new-window-btn" data-pr="${pr.number}" title="Open in new window">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6M15 3h6v6M10 14L21 3"/>
          </svg>
        </button>
      </div>`;
  }
  if (filtered.length === 0 && searchValue) {
    html += `<div class="pr-empty">No PRs match "${escapeHtml(searchValue)}"</div>`;
  }
  prDropdown.innerHTML = html;
  wirePrReloadButton();

  // Wire up search input
  const searchInput = document.getElementById('pr-search');
  if (searchInput) {
    searchInput.focus();
    let searchDebounce = null;
    searchInput.addEventListener('input', () => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => {
        renderPrList(cachedPrList, searchInput.value);
      }, 200);
    });
    // Prevent clicks inside search from closing dropdown
    searchInput.addEventListener('click', (e) => e.stopPropagation());
    // Restore cursor position after re-render
    if (searchValue) {
      searchInput.setSelectionRange(searchValue.length, searchValue.length);
    }
  }

  // Wire up click handlers
  prDropdown.querySelectorAll('.pr-item-content').forEach(content => {
    content.addEventListener('click', async () => {
      const prItem = content.closest('.pr-item');
      const num = parseInt(prItem.dataset.pr, 10);
      const repo = prItem.dataset.repo || '';
      closePrDropdown();
      await loadPrByNumber(num, repo);
    });
  });

  // Wire up new window buttons
  prDropdown.querySelectorAll('.pr-new-window-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const num = parseInt(btn.dataset.pr, 10);
      closePrDropdown();
      // Opening in a browser switches to the new page immediately, so no toast
      // is needed — the user sees the PR open. Don't touch prInfo (the top-left
      // title/author bar) either; the browser opening is self-evident.
      const result = await window.electronAPI.openPrNewWindow(num);
      if (result.error) {
        showToast(`Error opening PR #${num}: ${result.error}`, 'error', 8000);
      }
    });
  });
}

// Close dropdown when clicking outside
document.addEventListener('click', (e) => {
  if (prDropdownOpen && !prDropdown.contains(e.target) && e.target !== btnPrList) {
    closePrDropdown();
  }
});

// Handle menu "Open Diff" trigger
window.electronAPI.onTriggerOpenFile(async () => {
  const result = await window.electronAPI.openFile();
  if (result && result.content) {
    currentFileName = result.fileName || '';
    loadDiff(result.content, result.filePath);
  }
});

// ===================== FILE EXTENSION FILTER =====================

const btnFileFilter = document.getElementById('btn-file-filter');
const fileFilterDropdown = document.getElementById('file-filter-dropdown');
const filterList = document.getElementById('filter-list');
const filterSelectAll = document.getElementById('filter-select-all');
const filterSelectNone = document.getElementById('filter-select-none');

let fileFilterOpen = false;
// Persist hidden (unchecked) extensions across PR loads via localStorage.
// Blacklist model: hiddenExtensions = extensions the user has unchecked.
// Toggling one checkbox only ever changes that one extension — it never
// resets or re-derives the state of any other extension, even when the
// current PR's diff doesn't contain them.
let hiddenExtensions = (() => {
  try {
    const stored = localStorage.getItem('pr-reviewer-hidden-extensions');
    if (!stored) return [];
    const parsed = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
})();
let allExtensionsInDiff = [];
// Update filter button on startup in case extensions were persisted
setTimeout(() => { if (typeof updateFilterButtonState === 'function') updateFilterButtonState(); }, 0);

// ── Hidden file paths (internal config option) ──
// diff.hiddenPaths in config.json / ~/.config/pr-reviewer/config.json holds glob
// patterns for paths the reviewer never wants expanded, e.g. ["/tests/**"]. Same
// mechanism as a hidden extension: the file collapses into the group at the end
// of the diff and stays one click away. The matching itself lives in
// hidden-paths.js — loaded as a script before this file, required by unit.test.js.
let hiddenPathPatterns = [];

// Config may hold an array or one comma-separated string; blank entries are
// dropped so a stray value can never hide every file.
function normalizeHiddenPathPatterns(value) {
  if (typeof HiddenPaths === 'undefined') return [];
  return HiddenPaths.normalizeHiddenPaths(value);
}

// True when the file's repo-root-relative path matches a configured hidden path.
function isFileHiddenByPath(fileName) {
  if (!fileName || hiddenPathPatterns.length === 0) return false;
  if (typeof HiddenPaths === 'undefined') return false;
  return HiddenPaths.isHiddenPath(fileName, hiddenPathPatterns);
}

// The extension a file is filtered by — '.pm', '.css', and '' for a path with no
// dot in it. extractExtensionsFromDiff builds the same string for the funnel's
// checkbox list, so this is the one notion of "extension" for the extension
// filter, the diff collapse and the file sidebar.
function fileFilterExtension(fileName) {
  return (fileName && fileName.includes('.')) ? '.' + fileName.split('.').pop() : '';
}

// True when the filters take this file out of the review: its extension is
// unchecked in the funnel, or its path matches a configured diff.hiddenPaths
// glob. The sidebar lists no row for such a file and the diff collapses it.
function isFileFilteredOut(fileName) {
  if (!fileName) return false;
  if (isFileHiddenByPath(fileName)) return true;
  return hiddenExtensions.includes(fileFilterExtension(fileName));
}

function saveHiddenExtensions() {
  try {
    localStorage.setItem('pr-reviewer-hidden-extensions', JSON.stringify(hiddenExtensions));
  } catch { /* ignore quota errors */ }
}

// Extract extensions from diff content
function extractExtensionsFromDiff(diffContent) {
  const extensions = new Set();
  const lines = diffContent.split('\n');
  for (const line of lines) {
    if (line.startsWith('+++ b/') || line.startsWith('--- a/')) {
      const filePath = line.substring(6);
      const ext = filePath.includes('.') ? '.' + filePath.split('.').pop() : '(no ext)';
      extensions.add(ext);
    }
  }
  return Array.from(extensions).sort();
}

// Open/close file filter dropdown
btnFileFilter.addEventListener('click', (e) => {
  e.stopPropagation();
  if (fileFilterOpen) {
    closeFileFilterDropdown();
  } else {
    openFileFilterDropdown();
  }
});

function closeFileFilterDropdown() {
  fileFilterDropdown.classList.remove('open');
  fileFilterOpen = false;
}

function openFileFilterDropdown() {
  closePrDescDropdown();
  // Position dropdown under the button
  const btnRect = btnFileFilter.getBoundingClientRect();
  fileFilterDropdown.style.top = (btnRect.bottom + 4) + 'px';
  fileFilterDropdown.style.right = (window.innerWidth - btnRect.right) + 'px';
  fileFilterDropdown.style.left = 'auto';

  fileFilterDropdown.classList.add('open');
  fileFilterOpen = true;

  // Only show extensions that exist in the current diff
  const extensionsToShow = allExtensionsInDiff.length > 0 ? allExtensionsInDiff : [];

  let html = '';
  for (const ext of extensionsToShow) {
    // A checkbox is checked unless that extension is in the hidden (blacklist) set
    const checked = !hiddenExtensions.includes(ext) ? 'checked' : '';
    html += `
      <div class="filter-item">
        <input type="checkbox" id="ext-${ext}" value="${ext}" ${checked}>
        <label for="ext-${ext}">${ext}</label>
      </div>`;
  }
  filterList.innerHTML = html;

  // Toggle only the specific extension that changed — never re-derive or reset
  // the state of other extensions from the current diff.
  filterList.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', (e) => {
      const ext = e.target.value;
      if (e.target.checked) {
        hiddenExtensions = hiddenExtensions.filter(h => h !== ext);
      } else if (!hiddenExtensions.includes(ext)) {
        hiddenExtensions.push(ext);
      }
      saveHiddenExtensions();
      updateFilterButtonState();
      if (currentDiffContent) applyExtensionFilterInPlace();
    });
  });

  // Update button state
  updateFilterButtonState();
}

// Update filter button appearance
function updateFilterButtonState() {
  // Filtered whenever at least one extension is hidden
  const isFiltered = hiddenExtensions.length > 0;
  btnFileFilter.classList.toggle('active', isFiltered);
}

// Apply the extension filter WITHOUT re-rendering the diff. Toggling an
// extension checkbox used to call renderFilteredDiff(), which re-ran diff2html
// (with matching:'words' and syntax highlighting) over the whole diff on every
// change — very slow on large diffs. Instead we collapse/expand the already
// rendered file wrappers in place, which is O(files) and instant.
function applyExtensionFilterInPlace() {
  if (!currentDiffContent) return;
  const allExts = extractExtensionsFromDiff(currentDiffContent);
  const excludedExts = allExts.filter(e => hiddenExtensions.includes(e));

  // Collapse excluded files, expand non-excluded (updates collapsedFiles too).
  collapseFilteredFiles(excludedExts);
  // Sync the header chevron toggles with the new collapse state.
  addFileCollapseToggles();
  // Collapsed sections belong at the end of the diff. Without this they stay
  // wherever they rendered, so filtered-out files sit in the middle of the page.
  reorderCollapsedFilesLast();
  // Keep the name filter consistent with the current collapse state.
  if (currentNameFilter) applyFileNameFilter();
  // Reflect the changed visibility in the file sidebar.
  populateFileSidebar();
}

// Select all
filterSelectAll.addEventListener('click', () => {
  filterList.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    cb.checked = true;
  });
  // Reveal every extension
  hiddenExtensions = [];
  saveHiddenExtensions();
  updateFilterButtonState();
  if (currentDiffContent) applyExtensionFilterInPlace();
});

// Select none
filterSelectNone.addEventListener('click', () => {
  filterList.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    cb.checked = false;
  });
  // Hide every extension present in the current diff
  const toHide = new Set(hiddenExtensions);
  allExtensionsInDiff.forEach(ext => toHide.add(ext));
  hiddenExtensions = Array.from(toHide);
  saveHiddenExtensions();
  updateFilterButtonState();
  if (currentDiffContent) applyExtensionFilterInPlace();
});

// Close dropdown when clicking outside
document.addEventListener('click', (e) => {
  if (fileFilterOpen && !fileFilterDropdown.contains(e.target) && e.target !== btnFileFilter && e.target !== document.getElementById('file-name-filter')) {
    closeFileFilterDropdown();
  }
});

// ===================== FILE NAME FILTER =====================

const fileNameFilterInput = document.getElementById('file-name-filter');
let fileNameFilterDebounceTimer = null;
let currentNameFilter = '';

// Debounced input handler (200ms)
fileNameFilterInput.addEventListener('input', () => {
  clearTimeout(fileNameFilterDebounceTimer);
  fileNameFilterDebounceTimer = setTimeout(() => {
    currentNameFilter = fileNameFilterInput.value.trim().toLowerCase();
    applyFileNameFilter();
  }, 200);
});

// Prevent dropdown from closing when clicking inside the input
fileNameFilterInput.addEventListener('click', (e) => {
  e.stopPropagation();
});

// Apply the combined name + extension filter
function applyFileNameFilter() {
  const fileWrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
  const fileListLinks = document.querySelectorAll('.d2h-file-list .d2h-file-link');

  // Compute excluded extensions for combined filtering
  const excludedExts = (allExtensionsInDiff || []).filter(e => hiddenExtensions.includes(e));

  fileWrappers.forEach(wrapper => {
    const fileNameEl = wrapper.querySelector('.d2h-file-name');
    if (!fileNameEl) return;
    const fileName = fileNameEl.textContent.trim();
    const fileNameLower = fileName.toLowerCase();
    const matchesName = !currentNameFilter || fileNameLower.includes(currentNameFilter);
    // Also check extension filter
    let matchesExt = true;
    if (excludedExts.length > 0) {
      const ext = fileFilterExtension(fileName);
      if (ext && excludedExts.includes(ext)) matchesExt = false;
    }
    // Files hidden by path follow the same rule as a hidden extension: an active
    // name filter leaves them out of the list entirely.
    const matchesPath = !isFileHiddenByPath(fileName);
    wrapper.style.display = (matchesName && matchesExt && matchesPath) ? '' : 'none';
  });

  // Also hide/show corresponding file list entries
  fileListLinks.forEach(link => {
    const linkName = link.textContent.trim().toLowerCase();
    const matchesName = !currentNameFilter || linkName.includes(currentNameFilter);
    const listItem = link.closest('li') || link.parentElement;
    if (listItem) {
      listItem.style.display = matchesName ? '' : 'none';
    }
  });

  // The left panel follows the same filter: a file hidden in the diff gets no
  // row there either.
  applySidebarRowFilter();
}

// Store current diff content for re-rendering
let currentDiffContent = null;
let currentDiffFilePath = null;
let currentDiffViewMode = 'unified';
let currentPrTitle = '';
let cachedPrListTime = 0;
// PR cache never expires — only invalidated by repo changes or manual refresh
let currentRepoKey = null;
let currentPrBody = '';
let currentRepoPath = null;
let currentBaseSha = null;
let currentHeadSha = null;
let currentSinceReviewRef = null;
let currentResidueRanges = {}; // file -> {base, head} for conflicted files shown as residue
const fileContextLevels = new Map(); // filename -> current context lines count
const collapsedFiles = new Set(); // filenames the user has collapsed via the header toggle
// Filenames the reviewer expanded BY HAND while the file was filtered out (hidden
// extension, hidden path, or no hunks). collapseFilteredFiles() honours these, so a
// filter re-application or a re-render cannot silently undo the expansion — which
// used to hide the file body, and with it every comment marker the reviewer had put
// on its lines, while the comment stayed listed in the All Comments panel. Cleared
// when a new diff is loaded.
const expandedFiles = new Set();

// ===================== MULTI-REPO STATE =====================

let allRepos = []; // All repos from config
let checkedRepos = []; // Currently checked repos
let repoDropdownOpen = false;

const btnRepos = document.getElementById('btn-repos');
const repoDropdown = document.getElementById('repo-dropdown');
const repoListEl = document.getElementById('repo-list');
const repoAddToggle = null;
const repoAddForm = null;

async function loadRepos() {
  try {
    const { repos } = await window.electronAPI.listRepos();
    allRepos = repos || [];
    checkedRepos = allRepos.filter(r => r.checked);
  } catch {
    allRepos = [];
    checkedRepos = [];
  }
}

function renderRepoDropdown(filterText) {
  const searchValue = (filterText || '').toLowerCase().trim();
  let filtered = allRepos;
  if (searchValue) {
    filtered = allRepos.filter(r => {
      const key = `${r.owner}/${r.name}`.toLowerCase();
      return key.includes(searchValue);
    });
  }

  let html = '';
  for (const repo of filtered) {
    const key = `${repo.owner}/${repo.name}`;
    const checked = repo.checked ? 'checked' : '';
    html += `
      <div class="repo-item" data-repo-key="${key}">
        <input type="checkbox" id="repo-cb-${key}" ${checked} data-owner="${repo.owner}" data-name="${repo.name}">
        <label for="repo-cb-${key}" class="repo-name">${repo.owner}/${repo.name}</label>
      </div>`;
  }
  if (filtered.length === 0 && searchValue) {
    html = `<div class="pr-empty" style="padding:12px">No repos match "${escapeHtml(searchValue)}"</div>`;
  }
  repoListEl.innerHTML = html;

  // Wire up checkbox handlers (auto-apply)
  repoListEl.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', async () => {
      const owner = cb.dataset.owner;
      const name = cb.dataset.name;
      const repo = allRepos.find(r => r.owner === owner && r.name === name);
      if (repo) {
        repo.checked = cb.checked;
      }
      checkedRepos = allRepos.filter(r => r.checked);
      await window.electronAPI.saveRepos(allRepos);
      // Invalidate PR cache and re-fetch
      cachedPrList = null;
      cachedPrListTime = 0;
      if (prDropdownOpen) {
        await openPrDropdown();
      }
    });
  });

  // Wire up search input
  const searchInput = document.getElementById('repo-search');
  if (searchInput) {
    searchInput.focus();
    let searchDebounce = null;
    searchInput.addEventListener('input', () => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => {
        renderRepoDropdown(searchInput.value);
      }, 200);
    });
    searchInput.addEventListener('click', (e) => e.stopPropagation());
    if (searchValue) {
      searchInput.setSelectionRange(searchValue.length, searchValue.length);
    }
  }
}

function toggleRepoDropdown() {
  if (repoDropdownOpen) {
    closeRepoDropdown();
  } else {
    closePrDropdown(); // Close PR dropdown when opening repo dropdown
    openRepoDropdown();
  }
}

function openRepoDropdown() {
  closePrDescDropdown();
  const btnRect = btnRepos.getBoundingClientRect();
  repoDropdown.style.top = (btnRect.bottom + 4) + 'px';
  repoDropdown.style.right = (window.innerWidth - btnRect.right) + 'px';
  repoDropdown.style.left = 'auto';
  repoDropdown.classList.add('open');
  repoDropdownOpen = true;
  renderRepoDropdown();
}

function closeRepoDropdown() {
  repoDropdown.classList.remove('open');
  repoDropdownOpen = false;
}

// Refresh PRs when app regains focus after 30+ minutes
window.addEventListener('focus', async () => {
  const THIRTY_MIN = 30 * 60 * 1000;
  if (cachedPrListTime && (Date.now() - cachedPrListTime) > THIRTY_MIN) {
    const prs = await refreshPrList();
    // Auto-load first PR if none is loaded and PRs are available
    if (!currentPrNumber && prs && prs.length > 0) {
      await loadPrByNumber(prs[0].number, prs[0].repo);
    }
  }
});

// Close dropdown when clicking outside
btnRepos.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleRepoDropdown();
});

// Close repo dropdown when clicking outside
document.addEventListener('click', (e) => {
  if (repoDropdownOpen && !repoDropdown.contains(e.target) && e.target !== btnRepos) {
    closeRepoDropdown();
  }
});

// Initialize repos on load
loadRepos();

// Override loadDiff to store content and apply filter
const originalLoadDiff = typeof loadDiff !== 'undefined' ? loadDiff : null;

// This function will be called to re-render with current filter
function renderFilteredDiff() {
  if (!currentDiffContent) return;

  // draw() replaces the whole diff DOM: every comment marker goes with it, and
  // so does an open (unposted) comment form. Capture the draft up front, then
  // re-insert all markers and reopen the draft once the redraw is done.
  const openDraft = captureOpenCommentDraft();
  if (openDraft) closeCommentDialog();

  // Determine which extensions are excluded (before sorting so filtered files
  // are pushed to the bottom)
  const allExts = extractExtensionsFromDiff(currentDiffContent);
  const excludedExts = allExts.filter(e => hiddenExtensions.includes(e));

  // Always render ALL files — sorted by extension, filtered-out extensions last
  const sortedDiff = sortDiffByExtension(currentDiffContent, excludedExts);

  // Use diff2html to render everything — pass window.hljs for syntax highlighting
  const diff2htmlUi = new Diff2HtmlUI(document.getElementById('diff-container'), sortedDiff, {
    drawFileList: true,
    matching: 'words',
    outputFormat: currentDiffViewMode === 'split' ? 'side-by-side' : 'line-by-line',
    colorScheme: 'dark'
  }, typeof window.hljs !== 'undefined' ? window.hljs : undefined);
  diff2htmlUi.draw();
  diff2htmlUi.fileListToggle(false);
  regroupChangedRows(document.getElementById('diff-container'));

  // Post-process: highlight Perl files that diff2html didn't recognize
  // (.cgi is mapped already, but extensionless Perl scripts need detection)
  highlightUnrecognizedFiles();

  // Remove old context buttons before re-adding
  diffContainer.querySelectorAll('.context-expand-btn').forEach(b => b.remove());

  // Re-add comment buttons
  addCommentButtons();
  addFileCommentButtons();
  addCopyFileNameButtons();
  populateFileSidebar();
  addContextButtons();

  // Collapse filtered-out file wrappers (collapsed by default, expandable each)
  collapseFilteredFiles(excludedExts);
  // Add expand/collapse toggle to every file header (after collapse so state syncs)
  addFileCollapseToggles();
  // All collapsed files (filtered-out + user-collapsed) appear at the end
  reorderCollapsedFilesLast();
  addFunctionPreviewHandlers();
  // Re-run an active find so highlights stay in sync with the fresh DOM
  rerunActiveFind();

  // The redraw destroyed every comment marker in the diff — put them all back,
  // then reopen the comment form that was open before the redraw.
  reinsertAllComments();
  restoreCommentDraft(openDraft);
}

/**
 * Apply syntax highlighting to all code blocks in the diff container.
 * Used by loadDiff() which renders via Diff2Html.html() (raw HTML, no highlighting).
 */
function applySyntaxHighlighting() {
  if (typeof window.hljs === 'undefined') { console.warn('[hljs] highlight.js not loaded'); return; }

  const wrappers = document.querySelectorAll('.d2h-file-wrapper');
  console.log('[hljs] Applying syntax highlighting to', wrappers.length, 'file wrappers');
  wrappers.forEach(wrapper => {
    applySyntaxHighlightingForWrapper(wrapper);
  });
}

function applySyntaxHighlightingForWrapper(wrapper) {
  if (typeof window.hljs === 'undefined') { return; }
  const lang = wrapper.getAttribute('data-lang') || '';
  const hljsLanguage = lang && lang !== 'plaintext' && window.hljs.getLanguage(lang) ? lang : 'plaintext';
  const codeLines = wrapper.querySelectorAll('.d2h-code-line-ctn');
  codeLines.forEach(line => {
    try {
      const text = line.textContent;
      if (text === null) return;
      const result = window.hljs.highlight(text, {
        language: hljsLanguage,
        ignoreIllegals: true,
      });
      line.classList.add('hljs');
      if (result.language) {
        line.classList.add(result.language);
      }
      line.innerHTML = result.value;
    } catch (e) {
      // Ignore highlight errors for individual lines
    }
  });
}

/**
 * Post-process diff to highlight files that diff2html didn't recognize.
 * diff2html maps extensions → languages, but files with no extension
 * get data-lang="" and fall to plaintext.
 * This function uses hljs.highlightAuto() to detect the language from code content.
 */
function highlightUnrecognizedFiles() {
  if (typeof window.hljs === 'undefined' || !window.hljs.highlightAuto) return;

  const wrappers = document.querySelectorAll('.d2h-file-wrapper');
  wrappers.forEach(wrapper => {
    highlightUnrecognizedFilesForWrapper(wrapper);
  });
}

function highlightUnrecognizedFilesForWrapper(wrapper) {
  if (typeof window.hljs === 'undefined' || !window.hljs.highlightAuto) return;
  const lang = wrapper.getAttribute('data-lang');
  // Only process files with no recognized extension
  if (lang && lang !== '' && lang !== 'plaintext') return;

  // Gather all code content for auto-detection
  const codeLines = wrapper.querySelectorAll('.d2h-code-line-ctn');
  if (codeLines.length === 0) return;

  // Sample up to 20 lines for language detection (enough for reliable detection)
  const sampleLines = Array.from(codeLines).slice(0, 20).map(l => l.textContent).join('\n');
  if (!sampleLines.trim()) return;

  // Use highlightAuto to detect language from code content
  let detectedLang = null;
  try {
    const autoResult = window.hljs.highlightAuto(sampleLines);
    if (autoResult.language && autoResult.relevance > 5) {
      detectedLang = autoResult.language;
    }
  } catch (e) {
    // Auto-detection failed, fall through to Perl-specific check
  }

  // Fallback: check filename for Perl extensions
  if (!detectedLang) {
    const fileName = wrapper.querySelector('.d2h-file-name');
    const name = fileName ? fileName.textContent.trim() : '';
    if (/\.(cgi|pl|pm|t|psgi|plx|fcgi)$/i.test(name)) {
      detectedLang = 'perl';
    }
  }

  if (!detectedLang) return;

  // Re-highlight all code lines in this file with the detected language
  codeLines.forEach(line => {
    const text = line.textContent;
    if (!text) return;

    try {
      const result = window.hljs.highlight(text, { language: detectedLang, ignoreIllegals: true });
      line.classList.add('hljs', detectedLang);
      line.innerHTML = result.value;
    } catch (e) {
      // Ignore highlight errors for individual lines
    }
  });
}

// Apply name filter after extension filter renders
const origRenderFilteredDiff = typeof renderFilteredDiff === 'function' ? renderFilteredDiff : null;
if (origRenderFilteredDiff) {
  const _origRenderFilteredDiff = renderFilteredDiff;
  renderFilteredDiff = function() {
    _origRenderFilteredDiff.call(this);
    // Re-apply name filter after re-render
    if (currentNameFilter) {
      applyFileNameFilter();
    }
  };
}

// True when the reviewer has a pending comment (line or file level) on this file.
// The GitHub inline comments are rendered separately and are NOT in `comments`, so
// this is exactly the reviewer's own unsent work.
function fileHasReviewerComments(fileName) {
  return comments.some(c => c.file === fileName);
}

// Expand the file that holds a comment. A filtered-out file renders collapsed (its
// diff body hidden), which hides every marker inside it — so a comment restored from
// a draft, or posted into a file that got collapsed in the meantime, would sit
// invisible in the diff while still being listed in the All Comments panel. Called
// when a comment is created or restored; it never reorders the diff (moving files
// under the reviewer is worse than a file sitting where it is).
function expandFileForComment(fileName) {
  if (!fileName) return;
  const wrapper = Array.from(diffContainer.querySelectorAll('.d2h-file-wrapper')).find(w => {
    const nameEl = w.querySelector('.d2h-file-name');
    return nameEl && nameEl.textContent.trim() === fileName;
  });
  if (!wrapper || !wrapper.classList.contains('filtered-collapsed')) return;
  wrapper.classList.remove('filtered-collapsed');
  collapsedFiles.delete(fileName);
  expandedFiles.add(fileName);
  const toggle = wrapper.querySelector('.file-collapse-toggle');
  if (toggle) {
    toggle.classList.remove('collapsed');
    toggle.title = 'Collapse file';
  }
}

// Collapse files matching excluded extensions plus hunk-less (binary) blocks —
// same diff2html rendering, just hidden by default with a toggle icon on the
// header. Both kinds render collapsed, so both are grouped at the end by
// reorderCollapsedFilesLast(). A file the reviewer expanded by hand, or one that
// holds their own comments, is left expanded.
function collapseFilteredFiles(excludedExts) {
  const fileWrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
  const noHunkFiles = extractFileNamesWithoutHunks(currentDiffContent);
  for (const wrapper of fileWrappers) {
    const fileNameEl = wrapper.querySelector('.d2h-file-name');
    if (!fileNameEl) continue;
    const fileName = fileNameEl.textContent.trim();
    const ext = fileFilterExtension(fileName);
    const shouldBeCollapsed = excludedExts.includes(ext) || noHunkFiles.has(fileName) || isFileHiddenByPath(fileName);

    // Never auto-collapse a file the reviewer expanded by hand, or one that holds
    // their own pending comments. Collapsing hides the diff body, so the comment
    // markers inside it disappear from view while the comments stay listed in the
    // All Comments panel — the reviewer reads that as a lost comment.
    if (shouldBeCollapsed && (expandedFiles.has(fileName) || fileHasReviewerComments(fileName))) {
      wrapper.classList.remove('filtered-collapsed');
      collapsedFiles.delete(fileName);
      continue;
    }

    // Expanded files: ensure they're expanded and don't have a stale toggle.
    if (!shouldBeCollapsed) {
      wrapper.classList.remove('filtered-collapsed');
      collapsedFiles.delete(fileName);
      continue;
    }

    collapseFileWrapper(wrapper, fileName);
  }
}

// Add an expand/collapse toggle to EVERY file header so the user can collapse
// (or expand) any single file's diff section by clicking the chevron in its
// header. The collapsed state is tracked in `collapsedFiles` so it survives
// re-renders (renderFilteredDiff). Filtered-out files stay collapsed because
// collapseFilteredFiles() adds them to collapsedFiles before this runs.
function addFileCollapseToggles() {
  // Remove stale toggles first to avoid duplicates on re-render
  diffContainer.querySelectorAll('.file-collapse-toggle').forEach(b => b.remove());

  const fileWrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
  fileWrappers.forEach(wrapper => {
    const fileNameEl = wrapper.querySelector('.d2h-file-name');
    const fileName = fileNameEl ? fileNameEl.textContent.trim() : 'unknown';
    addFileCollapseToggleForWrapper(wrapper, fileName);
  });
}

// Add a single expand/collapse toggle to one file wrapper's header.
function addFileCollapseToggleForWrapper(wrapper, fileName) {
  const header = wrapper.querySelector('.d2h-file-header');
  if (!header) return;

  // Honor existing filtered-collapsed state
  if (wrapper.classList.contains('filtered-collapsed')) collapsedFiles.add(fileName);

  const toggle = document.createElement('button');
  toggle.className = 'file-collapse-toggle' + (collapsedFiles.has(fileName) ? ' collapsed' : '');
  toggle.title = collapsedFiles.has(fileName) ? 'Expand file' : 'Collapse file';
  toggle.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M4.5 6.25a.75.75 0 011.06 0L8 8.69l2.44-2.44a.75.75 0 111.06 1.06L8 10.81 4.5 7.31a.75.75 0 010-1.06z"/></svg>';

  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    const collapsed = wrapper.classList.toggle('filtered-collapsed');
    if (collapsed) {
      collapsedFiles.add(fileName);
      expandedFiles.delete(fileName);
    } else {
      collapsedFiles.delete(fileName);
      // Remember a manual expansion of a filtered-out file: without this the next
      // filter re-application or re-render collapses the file again and the
      // reviewer's comments on its lines vanish from the diff.
      expandedFiles.add(fileName);
    }
    toggle.classList.toggle('collapsed', collapsed);
    toggle.title = collapsed ? 'Expand file' : 'Collapse file';
    // NO reorderCollapsedFilesLast() here, on purpose. Regrouping moved the very
    // file the reviewer just toggled: expanding a collapsed file shot it up into
    // the expanded group at the top of the diff, and collapsing one sent it to
    // the bottom. The file now stays exactly where it is on screen. The
    // collapsed-at-the-end order is established only when a diff is rendered.
  });

  // Place toggle at the far left of the header (before the file name)
  header.insertBefore(toggle, header.firstChild);
}

// Collapse a single file wrapper: hide the diff body, keep the header. The
// expand/collapse toggle on the header (added by addFileCollapseToggles) lets
// the user expand this file back.
function collapseFileWrapper(wrapper, fileName) {
  wrapper.classList.add('filtered-collapsed');
  collapsedFiles.add(fileName);
}

// Move every collapsed file wrapper to the END of the diff, after all expanded
// files, preserving their relative order. This makes the expanded files appear
// first so the reviewer can scan them without scrolling past collapsed sections.
// Re-run after any render (loadDiff, renderFilteredDiff) and after the user
// toggles a single file collapsed.
//
// CRITICAL: the file wrappers are rendered inside a container div that carries
// the `.d2h-dark-color-scheme` class (`.d2h-wrapper`). We must reorder the
// wrappers WITHIN that themed parent — appending them to #diff-container would
// hoist them out of the dark-scheme ancestor and break the diff's dark styling.
function reorderCollapsedFilesLast() {
  const container = document.getElementById('diff-container');
  if (!container) return;
  const wrappers = Array.from(container.querySelectorAll('.d2h-file-wrapper'));
  if (wrappers.length === 0) return;
  // The parent that all wrappers share — the themed .d2h-wrapper (or #diff-container
  // as a fallback). Reorder inside this parent so dark-theme styling is preserved.
  const parent = wrappers[0].parentElement || container;
  // Safety: if a previous bug hoisted wrappers out of the dark-scheme ancestor,
  // move them back under the ancestor that has .d2h-dark-color-scheme.
  let themedParent = null;
  for (let n = parent; n; n = n.parentElement) {
    if (n.classList && n.classList.contains('d2h-dark-color-scheme')) { themedParent = n; break; }
  }
  const target = themedParent || parent;

  const expanded = wrappers.filter(w => !w.classList.contains('filtered-collapsed'));
  const collapsed = wrappers.filter(w => w.classList.contains('filtered-collapsed'));
  if (collapsed.length === 0 || expanded.length === 0) return; // nothing to reorder

  // Re-append expanded wrappers first (preserving order), then collapsed ones,
  // so all collapsed files land at the end. Use a fragment to avoid extra reflows.
  const frag = document.createDocumentFragment();
  expanded.forEach(w => frag.appendChild(w));
  collapsed.forEach(w => frag.appendChild(w));
  target.appendChild(frag);
}

// ===================== FUNCTION PREVIEW POPOVER =====================

// Regexes that detect a function/subroutine definition in a code line and
// capture its name. Perl subs and the common JS forms (declarations,
// assignments, arrows, method shorthand).
const FUNC_DEF_PATTERNS = [
  { lang: 'perl', re: /\bsub\s+([A-Za-z_]\w*)\b/ },
  { lang: 'js', re: /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/ },
  { lang: 'js', re: /\b([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?function\b/ },
  { lang: 'js', re: /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/ },
  // Object-method definition: `name: function() {` / `name: async function() {`.
  // This must come before the generic `name(...) {` shorthand so the real
  // method name is captured instead of the `function` keyword.
  { lang: 'js', re: /\b([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?function\b/ },
  // Shorthand method / regular definition `name(args) {`.
  { lang: 'js', re: /\b([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/ }
];

// Patterns that match a CALL to a sub/function (not its definition), so hovering
// a call site also previews the target. Perl: qualified (`Module::sub(...)`) or
// bare (`sub(...)`) calls. JS: `obj.method(...)` / `name(...)` calls.
const FUNC_CALL_PATTERNS = [
  // Perl fully-qualified: capture both the module prefix and the sub name.
  { lang: 'perl', re: /\b([A-Za-z_]\w*(?:::\w+)+)\s*\(/, qualified: true },
  // Perl arrow-method call: `->method(...)` / `$obj->method(...)`. The class
  // isn't known from the call, so resolve the method name codebase-wide.
  { lang: 'perl', re: /->\s*([a-z_]\w*)\s*\(/, method: true },
  // Perl bare call: capture the trailing identifier, but ignore control keywords.
  { lang: 'perl', re: /\b([a-z_]\w*)\s*\(/, bare: true },
  // JS method/function call.
  { lang: 'js', re: /\b([A-Za-z_$][\w$]*)\s*\(/, bare: true },
  // JS arrow-method call: `obj.method(...)` — handled by bare since the method
  // name is the captured identifier, but also catch `->method(` (e.g. Perl-ish).
  { lang: 'js', re: /\.\s*([A-Za-z_$][\w$]*)\s*\(/, method: true }
];

// Control keywords / built-ins that must not be treated as a bare call target.
const CALL_KEYWORDS = new Set([
  // Perl
  'if', 'elsif', 'unless', 'while', 'until', 'for', 'foreach', 'return',
  'my', 'our', 'local', 'sub', 'use', 'require', 'print', 'printf',
  'defined', 'exists', 'delete', 'grep', 'map', 'sort', 'keys', 'values',
  'shift', 'unshift', 'push', 'pop', 'sprintf', 'join', 'split', 'length',
  'substr', 'ref', 'bless', 'die', 'warn', 'new', 'do', 'eval', 'chomp',
  'scalar', 'wantarray', 'caller', 'goto', 'not', 'and', 'or', 'eq', 'ne',
  'gt', 'lt', 'ge', 'le', 'cmp', 'chr', 'ord', 'int', 'abs', 'sqrt',
  // JS
  'if', 'for', 'while', 'switch', 'return', 'function', 'typeof', 'new',
  'var', 'let', 'const', 'do', 'else', 'case', 'catch', 'throw', 'try',
  'delete', 'void', 'in', 'of', 'this', 'await', 'yield', 'async', 'import',
  'export', 'class', 'extends', 'super'
]);

// Simple cache so we don't re-fetch the same function body repeatedly.
const funcPreviewCache = new Map(); // `${lang}|${module}|${name}` -> { code, file } | { error }

let funcPreviewPopover = null; // lazily-created popover element
let funcPreviewTimer = null;   // hover-delay timer
let funcPreviewAnchor = null;  // the line element the pending preview is for
let funcPreviewHideTimer = null; // grace-period timer before hiding

function getFuncPreviewPopover() {
  if (!funcPreviewPopover) {
    funcPreviewPopover = document.createElement('div');
    funcPreviewPopover.className = 'func-preview-popover';
    // Allow the cursor to enter the popover without it disappearing, so the
    // user can scroll long lines. When the cursor enters, cancel any pending
    // hide; when it leaves the popover, hide after a short grace period.
    funcPreviewPopover.addEventListener('mouseenter', () => {
      if (funcPreviewHideTimer) { clearTimeout(funcPreviewHideTimer); funcPreviewHideTimer = null; }
    });
    funcPreviewPopover.addEventListener('mouseleave', () => scheduleHideFuncPreview());
    document.body.appendChild(funcPreviewPopover);
  }
  return funcPreviewPopover;
}

function hideFuncPreview() {
  if (funcPreviewTimer) { clearTimeout(funcPreviewTimer); funcPreviewTimer = null; }
  if (funcPreviewHideTimer) { clearTimeout(funcPreviewHideTimer); funcPreviewHideTimer = null; }
  if (funcPreviewPopover) funcPreviewPopover.style.display = 'none';
}

// Hide the popover after a short delay so the cursor has a moment to travel
// from the anchor line into the popover (needed to scroll it). Cancelled if
// the cursor reaches the popover first.
function scheduleHideFuncPreview() {
  if (funcPreviewTimer) { clearTimeout(funcPreviewTimer); funcPreviewTimer = null; }
  if (funcPreviewHideTimer) clearTimeout(funcPreviewHideTimer);
  funcPreviewHideTimer = setTimeout(() => {
    if (funcPreviewPopover) funcPreviewPopover.style.display = 'none';
  }, 300);
}

// Show the popover for a sub/function. For a call site, `module` is the Perl
// package prefix (e.g. "Custom::MB::Undelete") or '' for bare/JS calls.
function showFuncPreview(fileName, name, module, lang, anchorEl, mouseX, mouseY) {
  const popover = getFuncPreviewPopover();
  const title = document.createElement('span');
  title.className = 'func-preview-title';
  title.textContent = `${lang === 'perl' ? 'sub' : 'function'} ${name}`;
  popover.innerHTML = '';
  popover.appendChild(title);
  const fileLabel = document.createElement('div');
  fileLabel.className = 'func-preview-file';
  fileLabel.textContent = module ? `${module}::${name}` : '';
  popover.appendChild(fileLabel);
  const bodyEl = document.createElement('div');
  bodyEl.className = 'func-preview-body';
  popover.appendChild(bodyEl);
  popover.style.display = 'block';
  positionFuncPreview(popover, mouseX, mouseY);

  bodyEl.textContent = 'Loading…';

  const key = `${lang}|${module || ''}|${name}`;
  if (funcPreviewCache.has(key)) {
    renderFuncPreviewBody(bodyEl, funcPreviewCache.get(key));
    if (fileLabel) fileLabel.textContent = module ? `${module}::${name}` : '';
    positionFuncPreview(popover, mouseX, mouseY);
    return;
  }

  window.electronAPI.getFunctionPreview({
    filePath: fileName,
    funcName: name,
    module: module || '',
    lang: lang,
    sha: currentHeadSha,
    repo: currentRepoKey
  }).then(result => {
    if (!funcPreviewCache.has(key)) funcPreviewCache.set(key, result || { error: 'No response' });
    // Only update if this popover is still showing for the same target
    if (popover.style.display === 'block' && bodyEl.parentNode === popover) {
      renderFuncPreviewBody(bodyEl, result);
      // Show which file the body came from when we resolved across the codebase.
      if (result && result.file && fileLabel) {
        fileLabel.textContent = (module ? `${module}::${name}` : name) + '  (' + result.file + ')';
      }
      positionFuncPreview(popover, mouseX, mouseY);
    }
  }).catch(err => {
    const r = { error: err.message };
    funcPreviewCache.set(key, r);
    if (popover.style.display === 'block' && bodyEl.parentNode === popover) renderFuncPreviewBody(bodyEl, r);
  });
}

// Resolve which target a code line references. Prefers a definition (hover a
// `sub foo {` directly) but also handles call sites (`Module::foo(...)`,
// `foo(...)`, `obj.method(...)`), returning { name, module, isDef } or null.
function resolvePreviewTarget(text, lang) {
  if (!text) return null;
  // Definitions first: a definition line should preview its own body.
  for (const p of FUNC_DEF_PATTERNS) {
    if (p.lang !== lang) continue;
    const m = text.match(p.re);
    // Skip keyword captures (e.g. the generic `name(...) {` shorthand would
    // otherwise match `function() {` and report the literal word "function").
    if (m && m[1] && !CALL_KEYWORDS.has(m[1])) return { name: m[1], module: '', isDef: true };
  }
  // Calls. Collect every call-like token on the line, then prefer the first one
  // that is a real function/method (not a keyword). This handles chains like
  // `Custom::OO::OAuthConnection->new(...)->load()` where `new` is a keyword but
  // `load` is a genuine method call.
  const targets = [];
  // For Perl arrow-method calls (`->method(`), infer the class from the nearest
  // `Module::Class->` earlier in the same chain so we can resolve the method in
  // the right class rather than codebase-wide.
  const classQualifiedArrow = lang === 'perl'
    ? Array.from(text.matchAll(/([A-Za-z_]\w*(?:::\w+)+)\s*->/g))
        .map(mm => ({ idx: mm.index, cls: mm[1] }))
    : [];
  for (const p of FUNC_CALL_PATTERNS) {
    if (p.lang !== lang) continue;
    const re = new RegExp(p.re.source, 'g');
    let m;
    while ((m = re.exec(text)) !== null) {
      const raw = m[1];
      if (!raw) continue;
      if (p.qualified) {
        const parts = raw.split('::');
        targets.push({ name: parts[parts.length - 1], module: parts.slice(0, -1).join('::'), isDef: false });
      } else if (p.bare) {
        if (CALL_KEYWORDS.has(raw)) continue;
        targets.push({ name: raw, module: '', isDef: false });
      } else if (p.method) {
        // `->method(...)`. If a `Module::Class->` appears earlier in this chain,
        // use it as the class; otherwise resolve codebase-wide.
        if (CALL_KEYWORDS.has(raw)) continue;
        let module = '';
        for (const c of classQualifiedArrow) {
          if (c.idx < m.index) module = c.cls;
          else break;
        }
        targets.push({ name: raw, module, isDef: false });
      }
    }
  }
  // Prefer a qualified target (most specific) over a bare one, then the first.
  const qualified = targets.find(t => t.module);
  if (qualified) return qualified;
  return targets.length ? targets[0] : null;
}

function renderFuncPreviewBody(bodyEl, result) {
  if (result && result.code) {
    bodyEl.className = '';
    bodyEl.textContent = result.code;
  } else {
    bodyEl.className = 'func-preview-error';
    bodyEl.textContent = (result && result.error) ? `Could not preview: ${result.error}` : 'Could not preview function';
  }
}

// Place the popover near the cursor, flipping to the left/above if it would
// overflow the viewport.
function positionFuncPreview(popover, mouseX, mouseY) {
  popover.style.left = '0px';
  popover.style.top = '0px';
  const rect = popover.getBoundingClientRect();
  let left = mouseX + 16;
  let top = mouseY + 16;
  if (left + rect.width > window.innerWidth - 8) left = Math.max(8, mouseX - rect.width - 16);
  if (top + rect.height > window.innerHeight - 8) top = Math.max(8, mouseY - rect.height - 16);
  popover.style.left = left + 'px';
  popover.style.top = top + 'px';
}

// How long (ms) the cursor must rest on a line before the preview shows, so a
// quick pass-over doesn't flicker the popover.
const FUNC_PREVIEW_DELAY = 400;

// Attach hover handlers to code lines that define OR call a Perl sub / JS
// function. Called after every diff render (loadDiff, renderFilteredDiff,
// in-place swaps).
function addFunctionPreviewHandlers() {
  if (!window.electronAPI || !window.electronAPI.getFunctionPreview) return;
  const wrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
  wrappers.forEach(wrapper => {
    const fileNameEl = wrapper.querySelector('.d2h-file-name');
    const fileName = fileNameEl ? fileNameEl.textContent.trim() : '';
    if (!fileName) return;

    // Only Perl and JS files are relevant. Perl scripts also live in
    // extensionless paths (cgi-bin/board/oauth, tool/*, data/cgi/*), so treat
    // those as Perl too. JS is detected by its extensions.
    const isPerlByExt = /\.(pm|pl|cgi|t|psgi|plx|fcgi)$/i.test(fileName);
    const isPerlPath = /\/(cgi-bin|board|tool|members|data\/cgi|command_line)\//i.test(fileName)
      || fileName.startsWith('cgi-bin/') || fileName.startsWith('tool/')
      || fileName.startsWith('data/cgi/') || fileName.startsWith('board/');
    const lang = isPerlByExt || isPerlPath ? 'perl'
      : /\.(js|jsx|ts|tsx|mjs|cjs)$/i.test(fileName) ? 'js' : null;
    if (!lang) return;

    const codeLines = wrapper.querySelectorAll('.d2h-code-line-ctn, .d2h-code-side-line .d2h-code-line-ctn');
    codeLines.forEach(lineEl => {
      if (lineEl.dataset.funcPreviewBound === '1') return;
      const text = lineEl.textContent || '';
      const target = resolvePreviewTarget(text, lang);
      if (!target) return;
      lineEl.dataset.funcPreviewBound = '1';
      lineEl.classList.add('func-hover-target');
      const fileNameForLine = fileName;
      lineEl.addEventListener('mousemove', (e) => {
        // Restart the delay timer on every move so the popover only appears once
        // the cursor has rested on the line briefly.
        if (funcPreviewTimer) clearTimeout(funcPreviewTimer);
        funcPreviewAnchor = lineEl;
        const x = e.clientX, y = e.clientY;
        funcPreviewTimer = setTimeout(() => {
          if (funcPreviewAnchor === lineEl) {
            showFuncPreview(fileNameForLine, target.name, target.module, lang, lineEl, x, y);
          }
        }, FUNC_PREVIEW_DELAY);
      });
      lineEl.addEventListener('mouseleave', () => {
        // Don't hide instantly — give the cursor a moment to move into the
        // popover so it can scroll long lines. hideFuncPreview() (instant) is
        // still used where an immediate dismissal is correct.
        scheduleHideFuncPreview();
      });
    });
  });
}

// Extract file extension from diff file block
function getExt(fileBlock) {
  const match = fileBlock.split('\n')[0].match(/a\/(.+?) b\//);
  if (!match) return '';
  const name = match[1];
  return name.includes('.') ? '.' + name.split('.').pop() : '';
}

// Extract file name from diff file block
function getName(fileBlock) {
  const match = fileBlock.split('\n')[0].match(/a\/(.+?) b\//);
  return match ? match[1] : '';
}

// File blocks with no @@ hunk — binary content ("Binary files ... differ" /
// "GIT binary patch"), mode-only or rename-only changes — render as a file
// header plus one stub row, which reads as a collapsed section. Binary files
// also have no +++ b/ line, so extractExtensionsFromDiff never sees their
// extension: without this they stay expanded in the middle of the diff.
function extractFileNamesWithoutHunks(diffContent) {
  const names = new Set();
  if (!diffContent || !diffContent.includes('diff --git')) return names;
  for (const block of diffContent.split(/^diff --git /m)) {
    if (!block.trim()) continue;
    // A hunk header starts at column 0; +/-/space prefixed lines never match.
    if (/(^|\n)@@ -/.test(block)) continue;
    const name = getName(block);
    if (name) names.add(name);
  }
  return names;
}

// Sort diff content by file extension, then by name. Files that render
// collapsed — excluded extensions, hidden paths and hunk-less (binary) blocks —
// are pushed to the END (still sorted by extension then name within each group)
// so every collapsed section appears last.
function sortDiffByExtension(diffContent, excludedExts) {
  if (!diffContent || !diffContent.includes('diff --git')) return diffContent;
  const files = diffContent.split(/^diff --git /m);
  const validFiles = files.filter(f => f.trim());
  const excluded = Array.isArray(excludedExts) ? excludedExts : [];
  const noHunkFiles = extractFileNamesWithoutHunks(diffContent);

  const groupOf = (f) => (excluded.includes(getExt(f)) || noHunkFiles.has(getName(f)) || isFileHiddenByPath(getName(f))) ? 1 : 0;
  validFiles.sort((a, b) => {
    const ga = groupOf(a), gb = groupOf(b);
    if (ga !== gb) return ga - gb; // excluded last
    const extA = getExt(a);
    const extB = getExt(b);
    if (extA !== extB) return extA.localeCompare(extB);
    return getName(a).localeCompare(getName(b));
  });

  // Ensure each section ends with a newline before joining
  return validFiles.map(f => {
    const trimmed = f.trimEnd();
    return 'diff --git ' + trimmed + '\n';
  }).join('');
}

// Update the loadDiff function to store content
if (typeof window !== 'undefined') {
  // Intercept the loadDiff call to store the content
  const origLoadDiff = window.loadDiff;
  if (origLoadDiff) {
    window.loadDiff = function(content, filePath) {
      currentDiffContent = content;
      currentDiffFilePath = filePath;
      allExtensionsInDiff = extractExtensionsFromDiff(content);
      origLoadDiff.call(this, content, filePath);
    };
  }
}

// ===================== COMMITS PANEL & PR URL =====================

const btnCommits = document.getElementById('btn-commits');
const commitsPanel = document.getElementById('commits-panel');
const commitsCount = document.getElementById('commits-count');
let commitsPanelOpen = false;
let prCommits = [];
let prUrl = '';
let blameCache = {};  // { filePath: { lineNum: sha } }
let commitMap = {};   // { sha: commitObj }

// Toggle commits panel
// Open PR in new window (inline button in title line)
document.addEventListener('click', async (e) => {
  const newWindowBtn = e.target.closest('.pr-new-window-inline');
  if (!newWindowBtn) return;
  e.stopPropagation();
  const prNumber = prNumberInput.value.trim();
  if (!prNumber) return;
  try {
    const result = await window.electronAPI.openPrNewWindow(parseInt(prNumber, 10));
    if (result && result.error) {
      prInfo.innerHTML = `<strong style="color:#f85149">Error:</strong> ${escapeHtml(result.error)}`;
    }
  } catch (err) {
    prInfo.innerHTML = `<strong style="color:#f85149">Error:</strong> ${escapeHtml(err.message)}`;
  }
});

if (btnCommits) btnCommits.addEventListener('click', (e) => {
  e.stopPropagation();
  if (commitsPanelOpen) {
    closeCommitsPanel();
  } else {
    // Mutual exclusion: opening commits closes comments panel
    if (commentsPanelOpen && typeof closeCommentsPanel === 'function') closeCommentsPanel();
    openCommitsPanel();
  }
});

function closeCommitsPanel() {
  commitsPanel.classList.remove('open');
  commitsPanelOpen = false;
}

function openCommitsPanel() {
  closePrDescDropdown();
  const btnRect = btnCommits.getBoundingClientRect();
  commitsPanel.style.top = (btnRect.bottom + 4) + 'px';
  commitsPanel.style.right = (window.innerWidth - btnRect.right) + 'px';
  commitsPanel.style.left = 'auto';

  commitsPanel.classList.add('open');
  commitsPanelOpen = true;

  if (prCommits.length > 0) {
    renderCommitsList();
  }
}

// ===================== ALL-COMMENTS PANEL =====================
// Shows every comment on the PR: GitHub-submitted inline review comments
// (fetched via get-review-comments) plus the user's own LOCAL pending comments
// (the `comments` array — NOT yet submitted to GitHub). Pending comments get a
// "pending" badge so the reviewer can see what will be sent on submit.

const btnComments = document.getElementById('btn-comments');
const commentsPanel = document.getElementById('comments-panel');
let commentsPanelOpen = false;

if (btnComments) btnComments.addEventListener('click', (e) => {
  e.stopPropagation();
  if (commentsPanelOpen) {
    closeCommentsPanel();
  } else {
    // Mutual exclusion: opening comments closes commits panel
    if (commitsPanelOpen && typeof closeCommitsPanel === 'function') closeCommitsPanel();
    openCommentsPanel();
  }
});

function closeCommentsPanel() {
  if (commentsPanel) commentsPanel.classList.remove('open');
  commentsPanelOpen = false;
}

function openCommentsPanel() {
  if (!btnComments || !commentsPanel) return;
  closePrDescDropdown();
  const btnRect = btnComments.getBoundingClientRect();
  commentsPanel.style.top = (btnRect.bottom + 4) + 'px';
  commentsPanel.style.right = (window.innerWidth - btnRect.right) + 'px';
  commentsPanel.style.left = 'auto';

  commentsPanel.classList.add('open');
  commentsPanelOpen = true;
  renderCommentsList();
}

// Build the combined list: PR-level comment + submitted (inlineReviewComments)
// + pending (comments).
function getCombinedCommentList() {
  const items = [];

  // Comment on the entire pull request (the review body — written in the
  // "Add PR Comment" dialog). Shown first because it applies to the whole PR.
  const prText = reviewBody ? reviewBody.value.trim() : '';
  if (prText) {
    items.push({
      kind: 'pr-pending',
      author: 'me',
      location: 'PR',
      text: prText,
      uid: null,
      pr: true
    });
  }

  // Local pending comments (not yet submitted) — FIRST, newest first. These
  // are the ones the reviewer still has to act on, and a freshly written one
  // must land at the top of the panel instead of being buried under every
  // comment that was already sent to GitHub.
  const local = comments || [];
  for (let i = local.length - 1; i >= 0; i--) {
    const c = local[i];
    const isAi = !!c.isAiTagged;
    items.push({
      kind: isAi ? 'ai' : 'pending',
      author: isAi ? 'AI' : 'me',
      location: c.file ? `${c.file}${c.line ? ':' + c.line : ''}` : (c.level === 'file' ? 'file-level' : ''),
      text: stripAiTag(c.text || ''),
      uid: c._uid || null,
      target: { file: c.file, line: c.line || null, side: c.side || 'RIGHT', level: c.level }
    });
  }

  // Submitted GitHub inline review comments — LAST. Already on GitHub, so they
  // are reference material rather than outstanding work.
  for (const c of inlineReviewComments || []) {
    items.push({
      kind: 'submitted',
      author: c.author || 'unknown',
      location: c.path ? `${c.path}${c.line ? ':' + c.line : ''}` : '',
      text: c.body || '',
      target: { file: c.path, line: c.line || c.originalLine || null, side: c.side || 'RIGHT' }
    });
  }

  return items;
}

// How many comments are waiting to go to GitHub: local pending comments that
// aren't AI-tagged, plus a comment on the whole PR if one was written.
function countPendingComments() {
  const local = (comments || []).filter(c => !c.isAiTagged).length;
  const prLevel = reviewBody && reviewBody.value.trim() ? 1 : 0;
  return local + prLevel;
}

// Header: title + count, with the "+" that opens the Add PR Comment dialog.
// The right-hand span wraps both so `.comments-panel-header span:last-child`
// (used by tests) keeps pointing at the count group.
function commentsPanelHeader(countText) {
  return `<div class="comments-panel-header">
      <span>All Comments</span>
      <span class="c-header-right">
        <span style="font-size:11px;color:#8b949e">${countText}</span>
        <button class="c-add-pr" title="Add a comment to the entire pull request (⌘C)" aria-label="Add PR comment">+</button>
      </span>
    </div>`;
}

// Footer of the panel: Close Pull Request is always offered (the same action
// the ⋮ menu has), Submit sits next to it only while something is pending.
function commentsPanelFooter() {
  const submit = countPendingComments() > 0
    ? `<button class="c-submit-review" title="Post your pending comments to GitHub as a review comment">Submit Comment</button>`
    : '';
  return `<div class="comments-panel-footer">
      <button class="c-close-pr" title="Close this pull request">Close Pull Request</button>
      ${submit}
    </div>`;
}

function renderCommentsList() {
  if (!commentsPanel) return;
  const items = getCombinedCommentList();
  const countText = `${items.length} comment${items.length !== 1 ? 's' : ''}`;

  if (items.length === 0) {
    commentsPanel.innerHTML = commentsPanelHeader(countText)
      + `<div class="comments-empty">No comments yet.</div>` + commentsPanelFooter();
    wireCommentsPanel();
    return;
  }

  let html = commentsPanelHeader(countText);
  for (const item of items) {
    const badge = (item.kind === 'pending' || item.kind === 'pr-pending') ? '<span class="c-badge pending">pending</span>'
      : item.kind === 'ai' ? '<span class="c-badge pending ai">AI</span>'
      : '';
    const loc = item.location ? `<span class="c-location">${escapeHtml(item.location)}</span>` : '';
    // Delete button: the user's own (local) line/file comments carry a uid; the
    // whole-PR comment added with the panel's "+" has no uid (its text is the
    // review body), so it is marked as the PR row instead. Rows for comments
    // already submitted to GitHub stay read-only — there is nothing local to
    // delete and the app must not touch another reviewer's comment.
    const canDelete = item.uid !== null && item.uid !== undefined && item.uid !== '';
    const canDeletePr = item.pr === true;
    const deleteBtn = (canDelete || canDeletePr) ? `<button class="c-delete" title="Delete comment" aria-label="Delete comment">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M2.5 4.5h11M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4 4.5l.7 8.2a1.5 1.5 0 0 0 1.5 1.3h3.6a1.5 1.5 0 0 0 1.5-1.3l.7-8.2M6.5 7v4M9.5 7v4"/></svg>
      </button>` : '';
    html += `
      <div class="comment-list-item" data-comment-loc="${escapeHtml(item.location || '')}" data-comment-uid="${item.uid !== null && item.uid !== undefined ? item.uid : ''}"${item.pr ? ' data-comment-pr="1" title="Click to edit"' : ''}>
        <div class="c-main">
          <span class="c-author">${escapeHtml(item.author)}</span>${loc}${badge}
          <div class="c-text">${escapeHtml(item.text)}</div>
        </div>
        ${deleteBtn}
      </div>`;
  }

  html += commentsPanelFooter();

  commentsPanel.innerHTML = html;
  wireCommentsPanel();
}

// Click handlers for the freshly rendered panel contents.
function wireCommentsPanel() {
  // "+" — open the dialog that adds a comment on the entire PR
  commentsPanel.querySelectorAll('.c-add-pr').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openPrCommentDialog();
    });
  });

  // Close Pull Request — same action as the ⋮ menu, offered right where the
  // reviewer decides what to do with the PR.
  commentsPanel.querySelectorAll('.c-close-pr').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      closeCommentsPanel();
      await closePullRequest();
    });
  });

  // Submit — posts the review as commented
  commentsPanel.querySelectorAll('.c-submit-review').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeCommentsPanel();
      submitReview('comment');
    });
  });

  // Click a comment to scroll to its line in the diff (the PR-level row
  // reopens the dialog so the comment can be edited)
  commentsPanel.querySelectorAll('.comment-list-item').forEach(el => {
    el.addEventListener('click', () => {
      if (el.dataset.commentPr === '1') {
        openPrCommentDialog();
        return;
      }
      const loc = el.dataset.commentLoc || '';
      // Find the matching marker (pending local comment marker or inline comment)
      const filePart = loc.split(':')[0];
      const linePart = loc.includes(':') ? parseInt(loc.split(':')[1], 10) : null;
      const uidRaw = el.dataset.commentUid || '';
      const uid = uidRaw !== '' ? parseInt(uidRaw, 10) : null;
      scrollToCommentLocation(filePart, linePart, uid);
    });
  });

  // Click the trash icon to delete a local comment (row click must not fire).
  // The whole-PR row deletes the PR comment instead — its text lives in the
  // review body, not in the `comments` array, so it has its own path.
  commentsPanel.querySelectorAll('.c-delete').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const row = btn.closest('.comment-list-item');
      if (!row) return;
      if (row.dataset.commentPr === '1') {
        deletePrComment();
        return;
      }
      const uidRaw = row.dataset.commentUid || '';
      if (uidRaw === '') return;
      deleteCommentFromPanel(parseInt(uidRaw, 10));
    });
  });
}

// Delete a local comment straight from the All Comments panel. Reuses
// deleteComment() when the comment still has a marker in the diff (it handles
// the splice, the marker removal and the counts); falls back to splicing by
// uid when the marker is not on screen (line hidden by a filter, comment
// restored without a marker, etc.).
function deleteCommentFromPanel(uid) {
  if (uid === null || uid === undefined || isNaN(uid)) return;
  const marker = Array.from(document.querySelectorAll('.line-comment-marker, .file-comment-marker'))
    .find(el => parseInt(el.dataset.commentUid, 10) === uid);
  if (marker) {
    deleteComment(marker);
  } else {
    const idx = comments.findIndex(c => c._uid === uid);
    if (idx < 0) return;
    const deleted = comments.splice(idx, 1)[0];
    if (deleted && deleted.file) updateFileCommentCount(deleted.file);
    updateCommentCount();
    updateCommentNav();
    autoSaveDraft();
  }
  renderCommentsList();
}

// Delete the comment on the whole PR from the All Comments panel. Its text is
// the review body (#review-body) — the box the "+" dialog writes into and
// submitReview() sends as the review body — so deleting it clears that box
// rather than splicing the `comments` array.
function deletePrComment() {
  if (!reviewBody) return;
  reviewBody.value = '';
  // Dispatching the same event a keystroke produces keeps everything downstream
  // in step: the draft autosave, the panel re-render and the dialog's
  // "Add Comment" disabled state all listen for input on this box.
  reviewBody.dispatchEvent(new Event('input', { bubbles: true }));
  renderCommentsList();
  showToast('PR comment removed', 'info', 3000);
}

function scrollToCommentLocation(filePath, lineNum, commentUid) {
  if (!filePath) return;
  // Expand the file first: a collapsed file hides its diff body, so the marker we
  // are about to scroll to would be invisible.
  expandFileForComment(filePath);
  // If we have a local comment uid, jump straight to its marker in the diff.
  if (commentUid !== undefined && commentUid !== null) {
    const markers = document.querySelectorAll('[data-comment-uid]');
    for (const m of markers) {
      if (parseInt(m.dataset.commentUid, 10) === commentUid) {
        m.scrollIntoView({ behavior: 'instant', block: 'center' });
        m.style.outline = '2px solid #58a6ff';
        setTimeout(() => { m.style.outline = ''; }, 1500);
        return;
      }
    }
  }
  // Fallback: scroll to the file's diff header
  const wrapper = findFileWrapper(filePath);
  if (wrapper) {
    const hdr = wrapper.querySelector('.d2h-file-header') || wrapper;
    const toolbarHeight = 52;
    const rect = hdr.getBoundingClientRect();
    window.scrollTo({ top: window.pageYOffset + rect.top - toolbarHeight - 8, behavior: 'smooth' });
    wrapper.style.outline = '2px solid #58a6ff';
    setTimeout(() => { wrapper.style.outline = ''; }, 1500);
  }
}

function findFileWrapper(filePath) {
  if (!filePath) return null;
  const wrappers = diffContainer ? diffContainer.querySelectorAll('.d2h-file-wrapper') : [];
  for (const w of wrappers) {
    const nameEl = w.querySelector('.d2h-file-name');
    if (nameEl && (nameEl.textContent.trim() === filePath || nameEl.textContent.trim().endsWith('/' + filePath))) {
      return w;
    }
  }
  return null;
}

// Close comments panel on outside click
document.addEventListener('click', (e) => {
  if (!commentsPanelOpen || !commentsPanel) return;
  if (commentsPanel.contains(e.target) || e.target === btnComments) return;
  // The click that dismisses the Add PR Comment dialog must not also close the
  // dropdown the dialog hands the user back to (its buttons live outside the panel).
  const dialog = document.getElementById('pr-comment-panel');
  const backdrop = document.getElementById('pr-comment-backdrop');
  if (dialog && (dialog.contains(e.target) || (backdrop && e.target === backdrop))) return;
  closeCommentsPanel();
});

function renderCommitsList() {
  commitsCount.textContent = `${prCommits.length} commit${prCommits.length !== 1 ? 's' : ''}`;

  let html = `<div class="commits-header"><span>Commits</span><span style="font-size:11px;color:#8b949e">${prCommits.length} commits</span></div>`;
  for (const commit of prCommits) {
    const date = new Date(commit.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    html += `
      <div class="commit-item" data-sha="${commit.sha}" title="${escapeHtml(commit.fullMessage)}">
        <div style="display:flex;align-items:center;gap:8px">
          <span class="commit-sha">${commit.sha}</span>
          <span style="font-size:11px;color:#8b949e">${escapeHtml(commit.author)} · ${date}</span>
        </div>
        <div class="commit-message">${escapeHtml(commit.message)}</div>
      </div>`;
  }
  commitsPanel.innerHTML = html;

  // Click a commit to open it in browser
  commitsPanel.querySelectorAll('.commit-item').forEach(item => {
    item.addEventListener('click', () => {
      const sha = item.dataset.sha;
      const commit = commitMap[sha];
      if (commit && commit.url) {
        window.electronAPI.openExternal(commit.url);
      }
    });
  });
}

// Close commits panel on outside click
document.addEventListener('click', (e) => {
  if (commitsPanelOpen && !commitsPanel.contains(e.target) && e.target !== btnCommits) {
    closeCommitsPanel();
  }
});

// Load commits when a PR is loaded
async function loadPrCommits(prNumber) {
  try {
    const result = await window.electronAPI.getPrCommits(prNumber, currentBaseSha);
    if (result.error) {
      console.error('[commits] error:', result.error);
      return;
    }
    prCommits = result.commits || [];
    prUrl = result.prUrl || '';

    // Build commit map
    commitMap = {};
    for (const commit of prCommits) {
      commitMap[commit.sha] = commit;
      // Also map full SHA prefix variations
      for (let len = 7; len <= 12; len++) {
        commitMap[commit.fullSha.substring(0, len)] = commit;
      }
    }

    // Show commits button and new window button
    btnCommits.style.display = 'flex';
    if (btnComments) btnComments.style.display = 'flex';
    const newWindowInline = document.querySelector('.pr-new-window-inline');
    if (newWindowInline) newWindowInline.style.display = 'inline-flex';

    // Load blame data for files in the diff
    loadBlameData(prNumber);
  } catch (err) {
    console.error('[commits] load failed:', err.message);
  }
}

// ── Contributor line: full list first, refined list later ──
// get-pr-info hands back the full contributor list (stage 1) so the header
// paints without waiting for anything; per-commit checks then run detached in
// the main process and push the reduced list (stage 2) over
// 'pr-authors-refined'. The refined list wins whenever it has arrived for the
// PR on screen, whichever order the two land in.
let prInfoState = null;      // { prNumber, prTitle, result } — for re-rendering
let prAuthorsRefined = null; // { prNumber, authors } — stage-2 result

function otherAuthorsForPr(prNumber, fallback) {
  if (prAuthorsRefined && String(prAuthorsRefined.prNumber) === String(prNumber)) {
    return prAuthorsRefined.authors;
  }
  return Array.isArray(fallback) ? fallback : [];
}

function applyRefinedPrAuthors(data) {
  if (!data || !Array.isArray(data.authors)) return;
  if (String(data.prNumber) !== String(currentPrNumber)) return;
  prAuthorsRefined = { prNumber: data.prNumber, authors: data.authors };
  if (prInfoState && String(prInfoState.prNumber) === String(data.prNumber)) {
    updatePrInfoBar(prInfoState.prNumber, prInfoState.prTitle, prInfoState.result);
  }
}

// Update PR info bar — just the title, subtitle removed (PR# is in the text box)
// The merge target only matters when it is NOT the default branch: PRs into
// master/main are the everyday case, anything else is a release/hotfix branch
// the reviewer needs to notice. Returns '' (no pill) for the default case.
const DEFAULT_BASE_BRANCHES = ['master', 'main'];
function baseBranchBadge(result) {
  const base = ((result && result.baseRefName) || '').trim();
  if (!base || DEFAULT_BASE_BRANCHES.includes(base.toLowerCase())) return '';
  return `<span class="pr-base-branch" title="This PR merges into ${escapeHtml(base)}">into <strong>${escapeHtml(base)}</strong></span>`;
}

function updatePrInfoBar(prNumber, prTitle, result) {
  prInfoState = { prNumber, prTitle, result };
  // Title line + author/assignees line
  let html = '';
  if (prTitle) {
    let compareIcon = '';
    if (beforeAfterPairs && beforeAfterPairs.length > 0) {
      compareIcon = '<span class="pr-compare-toggle" title="View before/after screenshots"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="18" rx="2"/><path d="M2 17l5-5 3 3 4-5 8 7"/><circle cx="8" cy="9" r="1.5" fill="currentColor"/></svg></span>';
    }
    html += `<div class="pr-title-line"><span class="pr-title-text" title="Click to show PR description">${escapeHtml(prTitle)}</span>${baseBranchBadge(result)}<span class="pr-desc-toggle" title="Show PR description"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6"/></svg></span><span class="pr-new-window-inline" title="Open PR in new window"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6M15 3h6v6M10 14L21 3"/></svg></span>${compareIcon}</div>`;
  }
  // Second line: author (+ contributing authors when the PR author is a bot) + assignees
  if (result) {
    const parts = [];
    if (result.prAuthor) parts.push(`by <strong>${escapeHtml(result.prAuthor)}</strong>`);
    const otherAuthors = otherAuthorsForPr(prNumber, result.prOtherAuthors)
      .filter(a => a && a !== result.prAuthor);
    if (otherAuthors.length > 0) {
      parts.push(`· ${otherAuthors.map(a => `<strong>${escapeHtml(a)}</strong>`).join(', ')}`);
    }
    if (result.prAssignees && result.prAssignees.length > 0) {
      parts.push(`→ ${result.prAssignees.map(a => escapeHtml(a)).join(', ')}`);
    }
    if (parts.length > 0) {
      html += `<div class="pr-author-line">${parts.join(' ')}</div>`;
    }
  }
  prInfo.innerHTML = html;

  // Add ▾ toggle handler (both title and chevron)
  const toggleBtn = document.querySelector('.pr-desc-toggle');
  const titleText = document.querySelector('.pr-title-text');
  if (toggleBtn) toggleBtn.addEventListener('click', (e) => { e.stopPropagation(); togglePrDescDropdown(); });
  if (titleText) titleText.addEventListener('click', (e) => { e.stopPropagation(); togglePrDescDropdown(); });

  // Add compare toggle handler
  const compareBtn = document.querySelector('.pr-compare-toggle');
  if (compareBtn) compareBtn.addEventListener('click', (e) => { e.stopPropagation(); openCompareSlideshow(0); });

  // Inject review info into the diff2html file list area (right-aligned, same row as files changed)
  if (result) {
    let reviewInfoText = '';
    if (result.sinceReviewEmpty) {
      // No commits since the last review: main.js fell back to the full PR
      // diff, so "Changes since <date>" would be a lie.
      const rdate = result.reviewInfo && result.reviewInfo.date
        ? new Date(result.reviewInfo.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
        : '';
      reviewInfoText = rdate ? `Full diff · no changes since ${rdate}` : 'Full diff';
    } else if (result.reviewInfo) {
      const date = new Date(result.reviewInfo.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      const state = result.reviewInfo.state.toLowerCase().replace('_', ' ');
      reviewInfoText = `Changes since ${date} (${state})`;
      if (result.reviewInfo.commitMutated) reviewInfoText += ' *';
    } else {
      reviewInfoText = 'Full diff';
    }

    // Find the file list header and add the review info on the same row
    const fileListWrapper = document.querySelector('.d2h-file-list-wrapper');
    if (fileListWrapper) {
      const existing = fileListWrapper.querySelector('.d2h-review-info');
      if (existing) existing.remove();

      // Find the file list header that shows "X files changed"
      const fileListHeader = fileListWrapper.querySelector('.d2h-file-list-header');
      if (fileListHeader) {
        // Add review info as a right-aligned span inside the header
        const reviewSpan = document.createElement('span');
        reviewSpan.className = 'd2h-review-info';
        reviewSpan.textContent = reviewInfoText;
        fileListHeader.appendChild(reviewSpan);
      }
    }
  }
}

// ===================== PR DESCRIPTION DROPDOWN =====================

// Parse markdown into sanitized HTML: raw HTML is filtered (dangerous elements
// removed, on* handlers and javascript: URLs stripped) and image URLs are
// restricted to http/https/file. Shared by the PR description dropdown and the
// AI chat so everything renders markdown the same way.
function renderMarkdownHtml(text) {
  if (!text) return '';
  try {
    // Configure marked to strip dangerous HTML
    const cleanRenderer = new marked.Renderer();
    // Override HTML rendering: sanitize dangerous elements/attributes, allow safe HTML through
    cleanRenderer.html = (token) => {
      const raw = typeof token === 'string' ? token : (token.text || token.raw || '');
      try {
        const tmp = document.createElement('div');
        tmp.innerHTML = raw;
        // Remove dangerous elements
        tmp.querySelectorAll('script, iframe, object, embed, form, input, textarea, button, select, style, link, meta, base').forEach(el => el.remove());
        // Remove dangerous attributes (on* events, javascript: URLs)
        tmp.querySelectorAll('*').forEach(el => {
          [...el.attributes].forEach(attr => {
            if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
            if (/^(href|src|action)$/i.test(attr.name) && /^javascript:/i.test(attr.value)) el.removeAttribute(attr.name);
          });
        });
        return tmp.innerHTML;
      } catch {
        return escapeHtml(raw);
      }
    };
    // Disable image URLs that aren't http/https/file
    const origImage = cleanRenderer.image;
    cleanRenderer.image = (token) => {
      const href = typeof token === 'string' ? token : (token.href || '');
      if (href && !/^https?:\/\//i.test(href) && !/^file:\/\//i.test(href)) {
        return '';
      }
      return origImage.call(cleanRenderer, token);
    };
    // marked does not sanitize link targets — drop script-capable URLs and
    // keep the label as plain text instead of an anchor.
    const origLink = cleanRenderer.link;
    cleanRenderer.link = (token) => {
      const href = typeof token === 'string' ? token : (token.href || '');
      if (/^\s*(javascript|data|vbscript):/i.test(href)) {
        const label = typeof token === 'string' ? '' : (token.text || '');
        return escapeHtml(label);
      }
      return origLink.call(cleanRenderer, token);
    };
    return marked.parse(text, { renderer: cleanRenderer });
  } catch {
    return `<p>${escapeHtml(text)}</p>`;
  }
}

// Which PR the pane currently belongs to. Drives two things: the pane is shown
// automatically when a DIFFERENT PR appears on screen (autoShowPrDescForNewPr),
// and the FIRST show of a PR always starts at the top.
let prDescShownFor = null;

// Open the PR description pane. Kept separate from togglePrDescDropdown so
// loadPrByNumber can show it for a new PR without the close half of a toggle.
function openPrDescDropdown() {
  closeToolbarPanesForPrDesc();

  let dropdown = document.getElementById('pr-desc-dropdown');
  if (!dropdown) {
    dropdown = document.createElement('div');
    dropdown.id = 'pr-desc-dropdown';
    document.body.appendChild(dropdown);
    // Scrolling moves the text out from under the quote button, whose position
    // is fixed to the viewport — a stale position would leave it floating over
    // unrelated text. Bound once here: the element outlives its content.
    dropdown.addEventListener('scroll', hideDescQuoteButton);
    // Right-click on an image: hand it to the native menu so the reviewer can
    // copy, save or open it. Electron has no default context menu, so without
    // this a right-click did nothing.
    dropdown.addEventListener('contextmenu', (e) => {
      const img = e.target && e.target.tagName === 'IMG' ? e.target : null;
      if (!img) return;
      e.preventDefault();
      const src = img.currentSrc || img.src;
      if (!src) return;
      window.electronAPI.showImageContextMenu({ src, alt: img.alt || '' });
    });
  }
  // The content is about to be replaced, so any selection it held and the
  // button that went with it are gone
  hideDescQuoteButton();

  // Render markdown with sanitization (strip raw HTML from PR body to prevent XSS)
  const body = currentPrBody || '';
  const rendered = body
    ? renderMarkdownHtml(body)
    : '<p style="color:#484f58;font-style:italic;">No description provided.</p>';

  dropdown.innerHTML = `<div class="pr-desc-content md-body">${rendered}</div>`;

  // Position below the review bar, left-aligned under the title
  const reviewBar = document.getElementById('review-bar');
  const barRect = reviewBar.getBoundingClientRect();
  const prInfo = document.getElementById('pr-info');
  const infoRect = prInfo.getBoundingClientRect();
  dropdown.style.top = `${barRect.bottom + 4}px`;
  dropdown.style.left = `${infoRect.left}px`;
  dropdown.style.transform = 'none';

  // Size the pane for screenshots. The pane is 600px wide by default, so a
  // typical attachment is squeezed to a third of its size; a pane holding a
  // large image is widened to 95vw and its images made responsive. The check
  // must be load-aware: an image that has not finished loading reports
  // naturalWidth 0, and the old fixed 50ms timer therefore looked at an
  // auto-opened description BEFORE its screenshot had arrived, decided there
  // was nothing large in it and left every image small. Re-check on each
  // image's load instead (see sizePrDescPaneForImages).
  sizePrDescPaneForImages(dropdown);

  dropdown.classList.add('open');

  // Comes AFTER the class flip on purpose. A display:none element silently
  // ignores scrollTop writes, and Chromium restores the old offset when it is
  // shown again — resetting while the pane was hidden is why a new PR's
  // description could open scrolled into the middle. Only the first show of a
  // PR resets; re-opening the same PR keeps the reviewer's position.
  if (String(prDescShownFor) !== String(currentPrNumber)) {
    dropdown.scrollTop = 0;
  }
  prDescShownFor = currentPrNumber;

  // Rotate ▾ arrow
  const toggleBtn = document.querySelector('.pr-desc-toggle');
  if (toggleBtn) toggleBtn.classList.add('open');
}

function togglePrDescDropdown() {
  const dropdown = document.getElementById('pr-desc-dropdown');
  if (dropdown && dropdown.classList.contains('open')) {
    closePrDescDropdown();
    return;
  }
  openPrDescDropdown();
}

// A description image is "large" from 600x400 up — bigger than the default
// 600px pane can show without shrinking it.
const PR_DESC_LARGE_IMAGE = { width: 600, height: 400 };

// Widen the description pane for a large image, and re-check when an image
// reports its size. `naturalWidth`/`naturalHeight` are 0 until the image has
// loaded, and PR attachments are downloaded just before the pane auto-opens, so
// the size is often unknown at open time. A one-shot timer here decided the
// layout while the screenshots were still loading, which is why the description
// of a freshly shown PR displayed its images at the 600px default.
function sizePrDescPaneForImages(dropdown) {
  if (!dropdown) return;
  const imgs = Array.from(dropdown.querySelectorAll('img'));

  const widenIfLarge = () => {
    if (!imgs.some(img => img.naturalWidth > PR_DESC_LARGE_IMAGE.width || img.naturalHeight > PR_DESC_LARGE_IMAGE.height)) return;
    dropdown.style.width = '95vw';
    dropdown.style.maxWidth = '95vw';
    dropdown.style.maxHeight = '85vh';
    dropdown.style.overflow = 'auto';
    // Make the images responsive within the wider pane
    imgs.forEach(img => {
      img.style.maxWidth = '100%';
      img.style.height = 'auto';
    });
  };

  widenIfLarge();

  for (const img of imgs) {
    // Already loaded — the check above saw it.
    if (img.complete && img.naturalWidth) continue;
    // No removal: widenIfLarge is idempotent, and the elements (with their
    // listeners) are dropped when the next open replaces the pane's content.
    // Listening for error too keeps a re-requested image able to widen later.
    img.addEventListener('load', widenIfLarge);
    img.addEventListener('error', widenIfLarge);
  }
}

// Show the description when a new PR appears on screen, without a click. Never
// re-shows for the PR already displayed, so reloading a PR (Cmd+R) or
// re-selecting it leaves the pane as the reviewer left it.
function autoShowPrDescForNewPr(prNumber) {
  if (!prNumber) return;
  if (String(prDescShownFor) === String(prNumber)) return;
  openPrDescDropdown();
}

// One pane at a time. The description is a floating pane over the diff and sits
// on the SAME layer (z-index 1001) as the toolbar dropdowns, so the two stacked
// on top of each other when both were open. Two halves: every other pane opener
// calls closePrDescDropdown() before showing itself, and opening the description
// closes those panes back (closeToolbarPanesForPrDesc).
function closePrDescDropdown() {
  const dropdown = document.getElementById('pr-desc-dropdown');
  if (dropdown) {
    dropdown.classList.remove('open');
    // Undo the wide layout too, so a window that a large image widened hands
    // the plain 600px pane back to the next PR that has none.
    dropdown.style.width = '';
    dropdown.style.maxWidth = '';
    dropdown.style.maxHeight = '';
    dropdown.style.overflow = '';
  }
  // The quote button belongs to the pane: nothing to select once it is closed
  hideDescQuoteButton();
  const toggleBtn = document.querySelector('.pr-desc-toggle');
  if (toggleBtn) toggleBtn.classList.remove('open');
}
// The toolbar panes step aside when the description opens (the other half of the
// one-pane-at-a-time rule above). Overlays are not listed: they paint above the
// description (z-index 1099+) and cannot be reached while it is open.
function closeToolbarPanesForPrDesc() {
  if (typeof closePrDropdown === 'function') closePrDropdown();
  if (typeof closeRepoDropdown === 'function') closeRepoDropdown();
  if (typeof closeFileFilterDropdown === 'function') closeFileFilterDropdown();
  if (typeof closeCommitsPanel === 'function') closeCommitsPanel();
  if (typeof closeCommentsPanel === 'function') closeCommentsPanel();
}

// ===================== COMMENT ON TEXT SELECTED IN THE DESCRIPTION =====================
// Select a passage in the description pane and an icon appears over it. Click it
// and the Add PR Comment dialog opens with the passage already quoted, so the
// reviewer only types what they have to say about it. The quote lands in
// #review-body — the box submitReview() sends as the review body, and which the
// All Comments panel already shows as the pending PR comment.

// The passage the last selection produced. Kept so a click that collapses the
// selection still quotes the text the button was shown for.
let descQuoteText = '';

// The passage selected inside the OPEN description pane, with the rect to hang
// the button off; null when there is nothing to quote. A selection anywhere else
// (the diff, a comment box) is none of this feature's business.
function descQuoteSelection() {
  try {
    const dropdown = document.getElementById('pr-desc-dropdown');
    if (!dropdown || !dropdown.classList.contains('open')) return null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    // commonAncestorContainer can be a text node; contains() takes any node
    if (!dropdown.contains(range.commonAncestorContainer)) return null;
    const text = String(sel.toString()).trim();
    if (!text) return null;
    // A multi-line selection has one rect per line: the LAST is the end of the
    // selection, which is where the button belongs.
    const rects = range.getClientRects();
    const rect = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return null;
    return { text, rect };
  } catch (err) {
    return null;
  }
}

function hideDescQuoteButton() {
  descQuoteText = '';
  const btn = document.getElementById('desc-quote-btn');
  if (btn) btn.classList.remove('visible');
}

// Show and position the button for the current selection, or hide it when there
// is nothing quotable. Driven by selectionchange, so a mouse drag and
// shift+arrows both work.
function updateDescQuoteButton() {
  const btn = document.getElementById('desc-quote-btn');
  if (!btn) return;
  // The Add PR Comment dialog owns the screen while it is open (and sits under
  // this button), so no selection counts while it is up.
  const panel = document.getElementById('pr-comment-panel');
  if (panel && panel.classList.contains('open')) { hideDescQuoteButton(); return; }
  const sel = descQuoteSelection();
  if (!sel) { hideDescQuoteButton(); return; }
  descQuoteText = sel.text;
  btn.classList.add('visible');
  const size = 28;
  const gap = 6;
  // Just after the end of the selection; when that runs off the right edge, sit
  // before its start instead. Either way the result stays inside the window, so
  // a passage selected at an edge keeps its button reachable.
  let left = sel.rect.right + gap;
  if (left + size > window.innerWidth - gap) left = sel.rect.left - gap - size;
  left = Math.max(gap, Math.min(left, window.innerWidth - size - gap));
  let top = sel.rect.bottom + gap;
  if (top + size > window.innerHeight - gap) top = Math.max(gap, sel.rect.top - size - gap);
  btn.style.left = `${Math.round(left)}px`;
  btn.style.top = `${Math.round(top)}px`;
}

// The passage as markdown quote lines. Every line gets its own "> " so a
// multi-line passage stays one quote. Empty input yields no quote at all.
function formatQuoteBlock(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  return trimmed.split('\n')
    .map(line => '> ' + line.replace(/\s+$/, '')).join('\n');
}

// Add a quoted passage to the BOTTOM of the review body — the comments then read
// in the order they were written, so a second quote does not push the first one
// down — and let the app know the box changed. Dispatching the same event a
// keystroke produces is what keeps the draft autosave, the All Comments panel
// and the dialog's Add button in step. The quote ends with a blank line, which
// is where the caret goes, so the reviewer types under the passage.
function appendQuoteToReviewBody(text) {
  if (!reviewBody) return '';
  const quote = formatQuoteBlock(text);
  if (!quote) return '';
  const existing = reviewBody.value.replace(/\s+$/, '');
  reviewBody.value = existing ? `${existing}\n\n${quote}\n\n` : `${quote}\n\n`;
  reviewBody.dispatchEvent(new Event('input', { bubbles: true }));
  return reviewBody.value;
}

// A quote sitting in the dialog's box that has not been added yet: the review
// body as it was before it, so Cancel can put that back.
let descQuoteStaged = null;

// Comment on the selected passage: open the Add PR Comment dialog with the
// passage already quoted in the box. Nothing is added until the reviewer presses
// Add Comment — Cancel, Escape, the ✕ and the backdrop all put the box back as
// it was, so a cancelled dialog leaves no pending comment in the list.
function quoteSelectionIntoPrComment() {
  const sel = descQuoteSelection();
  const text = (sel ? sel.text : descQuoteText).trim();
  hideDescQuoteButton();
  if (!text || !reviewBody) return;
  descQuoteStaged = reviewBody.value;
  appendQuoteToReviewBody(text);
  openPrCommentDialog();
  // Caret on the blank line under the quote, so typing continues below it
  setTimeout(() => {
    if (!reviewBody) return;
    reviewBody.focus();
    const end = reviewBody.value.length;
    try { reviewBody.setSelectionRange(end, end); } catch (err) { /* ignore */ }
  }, 0);
}

// Out of the dialog by anything but Add Comment: the staged quote was never
// added, so the box goes back to what it held before it.
function unstageDescQuote() {
  if (descQuoteStaged === null) return;
  const before = descQuoteStaged;
  descQuoteStaged = null;
  if (reviewBody && reviewBody.value !== before) {
    reviewBody.value = before;
    reviewBody.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

// Add Comment: keep the box as it stands, staged quote and all.
function addPrCommentFromDialog() {
  descQuoteStaged = null;
  closePrCommentDialog();
}

if (document.getElementById('desc-quote-btn')) {
  const descQuoteBtn = document.getElementById('desc-quote-btn');
  // mousedown would move the caret and drop the selection before click fires
  descQuoteBtn.addEventListener('mousedown', (e) => e.preventDefault());
  descQuoteBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    quoteSelectionIntoPrComment();
  });
  document.addEventListener('selectionchange', updateDescQuoteButton);
  // The button is positioned in viewport coordinates, so a resize would leave
  // it pointing at nothing
  window.addEventListener('resize', hideDescQuoteButton);
}

// ===================== BEFORE/AFTER IMAGE COMPARISON =====================

let beforeAfterPairs = [];
let compareOverlayIndex = 0;
let compareZoomedSide = null; // null | 'before' | 'after'

// detectBeforeAfterPairs() lives in detect-before-after.js — the single
// source, loaded as a <script> before this file and required by unit.test.js.

// Open before/after comparison slideshow
function openCompareSlideshow(index) {
  if (!beforeAfterPairs || beforeAfterPairs.length === 0) return;
  closePrDescDropdown();
  compareOverlayIndex = index || 0;
  compareZoomedSide = null;

  // Remove any existing overlay
  closeCompareSlideshow();

  const overlay = document.createElement('div');
  overlay.className = 'compare-overlay';
  overlay.id = 'compare-overlay';

  // Build a linear list of side-by-side views. For each pair, enumerate every
  // (before, after) combination so that if one side has multiple images, the
  // main ◀/▶ arrows cycle through that side while the other side stays fixed.
  //   pair with 1 before + 2 afters -> (b0,a0), (b0,a1)
  //   pair with 2 before + 1 after -> (b0,a0), (b1,a0)
  //   pair with 2 before + 2 afters -> (b0,a0), (b0,a1), (b1,a0), (b1,a1)
  window._compareViews = [];
  for (const p of beforeAfterPairs) {
    const bArr = Array.isArray(p.before) ? p.before : [p.before];
    const aArr = Array.isArray(p.after) ? p.after : [p.after];
    for (const bSrc of bArr) {
      for (const aSrc of aArr) {
        window._compareViews.push({
          beforeSrc: bSrc,
          afterSrc: aSrc
        });
      }
    }
  }
  const viewCount = window._compareViews.length;

  overlay.innerHTML = `
    <div class="compare-header">
      <span class="compare-counter">${compareOverlayIndex + 1} of ${viewCount}</span>
      <button class="compare-close" title="Close (Esc)">✕</button>
    </div>
    <div class="compare-body compare-split-view">
      <button class="compare-nav-btn prev" title="Previous (←)">◀</button>
      <div class="compare-side" id="compare-before-side" title="Click to zoom">
        <div class="compare-label">Before</div>
        <img id="compare-before-img" src="" alt="Before">
      </div>
      <div class="compare-divider"></div>
      <div class="compare-side" id="compare-after-side" title="Click to zoom">
        <div class="compare-label">After</div>
        <img id="compare-after-img" src="" alt="After">
      </div>
      <button class="compare-nav-btn next" title="Next (→)">▶</button>
    </div>
    <div class="compare-hint">← → Navigate images &nbsp;|&nbsp; Click image to zoom &nbsp;|&nbsp; Esc Close</div>
  `;

  document.body.appendChild(overlay);

  // Event handlers
  overlay.querySelector('.compare-close').addEventListener('click', closeCompareSlideshow);
  overlay.querySelector('.compare-nav-btn.prev').addEventListener('click', () => navigateCompare('prev'));
  overlay.querySelector('.compare-nav-btn.next').addEventListener('click', () => navigateCompare('next'));
  overlay.querySelector('#compare-before-side').addEventListener('click', (e) => {
    if (e.target.tagName !== 'IMG') toggleCompareZoom('before');
  });
  overlay.querySelector('#compare-after-side').addEventListener('click', (e) => {
    if (e.target.tagName !== 'IMG') toggleCompareZoom('after');
  });
  overlay.querySelector('#compare-before-img').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleCompareZoom('before');
  });
  overlay.querySelector('#compare-after-img').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleCompareZoom('after');
  });

  renderCompareView();
}

// Render the current compareOverlayIndex view (side-by-side Before | After)
function renderCompareView() {
  const overlay = document.getElementById('compare-overlay');
  const views = window._compareViews || [];
  if (!overlay || views.length === 0) return;
  const view = views[compareOverlayIndex] || views[0];
  if (!view) return;

  overlay.querySelector('.compare-counter').textContent = `${compareOverlayIndex + 1} of ${views.length}`;
  const beforeImg = overlay.querySelector('#compare-before-img');
  const afterImg = overlay.querySelector('#compare-after-img');
  if (beforeImg) beforeImg.src = view.beforeSrc;
  if (afterImg) afterImg.src = view.afterSrc;

  // Reset zoom state
  compareZoomedSide = null;
  const beforeSide = overlay.querySelector('#compare-before-side');
  const afterSide = overlay.querySelector('#compare-after-side');
  if (beforeSide) beforeSide.classList.remove('zoomed', 'zoomed-active');
  if (afterSide) afterSide.classList.remove('zoomed', 'zoomed-active');

  updateCompareNavButtons();
}

function closeCompareSlideshow() {
  const overlay = document.getElementById('compare-overlay');
  if (overlay) overlay.remove();
  compareZoomedSide = null;
}

function navigateCompare(direction) {
  const views = window._compareViews || [];
  if (views.length === 0) return;
  if (direction === 'prev' && compareOverlayIndex > 0) {
    compareOverlayIndex--;
  } else if (direction === 'next' && compareOverlayIndex < views.length - 1) {
    compareOverlayIndex++;
  } else {
    return;
  }
  renderCompareView();
}

function updateCompareNavButtons() {
  const overlay = document.getElementById('compare-overlay');
  const views = window._compareViews || [];
  if (!overlay) return;
  const prevBtn = overlay.querySelector('.compare-nav-btn.prev');
  const nextBtn = overlay.querySelector('.compare-nav-btn.next');
  if (prevBtn) prevBtn.disabled = compareOverlayIndex <= 0;
  if (nextBtn) nextBtn.disabled = compareOverlayIndex >= views.length - 1;
}

function toggleCompareZoom(side) {
  const overlay = document.getElementById('compare-overlay');
  if (!overlay) return;

  const beforeSide = overlay.querySelector('#compare-before-side');
  const afterSide = overlay.querySelector('#compare-after-side');

  if (compareZoomedSide === side) {
    // Unzoom
    compareZoomedSide = null;
    beforeSide.classList.remove('zoomed', 'zoomed-active');
    afterSide.classList.remove('zoomed', 'zoomed-active');
  } else {
    // Zoom the clicked side
    compareZoomedSide = side;
    if (side === 'before') {
      beforeSide.classList.add('zoomed-active');
      beforeSide.classList.remove('zoomed');
      afterSide.classList.add('zoomed');
      afterSide.classList.remove('zoomed-active');
    } else {
      afterSide.classList.add('zoomed-active');
      afterSide.classList.remove('zoomed');
      beforeSide.classList.add('zoomed');
      beforeSide.classList.remove('zoomed-active');
    }
  }
}

// Keyboard handler for compare overlay. The overlay element only exists while
// the slideshow is on screen, so its absence is what keeps this from firing
// when no slideshow is open.
document.addEventListener('keydown', (e) => {
  const overlay = document.getElementById('compare-overlay');
  if (!overlay) return;

  if (e.key === 'Escape') {
    e.preventDefault();
    closeCompareSlideshow();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    navigateCompare('prev');
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    navigateCompare('next');
  }
});

// Arrow keys navigate between PRs — the keyboard equivalent of the edge
// arrows, going through the exact same prev/next functions so history and
// list order behave identically. Skipped while typing in a field (arrows must
// keep moving the caret) and while the compare slideshow is on screen (the
// overlay element only exists while open, and it owns the arrows).
document.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const target = e.target;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
  if (document.getElementById('compare-overlay')) return;
  e.preventDefault();
  if (e.key === 'ArrowLeft') {
    gotoPrevPr();
  } else {
    gotoNextPr();
  }
});

// Close PR desc dropdown on click outside. A click inside the Add PR Comment
// dialog counts as inside: that dialog is opened FROM the pane (a quoted
// passage), and the reviewer has to land back on the pane when it closes — the
// Cancel button and the backdrop are outside the pane in the DOM, so without
// this the dialog dismissing itself took the description away with it.
document.addEventListener('click', (e) => {
  const dropdown = document.getElementById('pr-desc-dropdown');
  if (dropdown && dropdown.classList.contains('open')) {
    // A rules proposal dialog over an open description: working in the dialog
    // must not count as clicking outside the pane and close it.
    const rulesOverlayEl = document.getElementById('rules-overlay');
    if (rulesOverlayEl && rulesOverlayEl.style.display !== 'none' &&
        (rulesOverlayEl === e.target || rulesOverlayEl.contains(e.target))) return;
    const dialog = document.getElementById('pr-comment-panel');
    const backdrop = document.getElementById('pr-comment-backdrop');
    if (dialog && (dialog.contains(e.target) || (backdrop && e.target === backdrop))) return;
    if (!dropdown.contains(e.target) && !e.target.classList.contains('pr-desc-toggle') && !e.target.closest('.pr-title-text') && !e.target.closest('#desc-quote-btn')) {
      closePrDescDropdown();
    }
  }
});

// Open external links (http/https) in the system default browser instead of
// navigating the Electron window away from the app. Covers every <a> in the
// UI — PR description, review comments, AI chat, toasts, PR URL links.
document.addEventListener('click', (e) => {
  const link = e.target.closest('a[href]');
  if (!link) return;
  const href = link.getAttribute('href') || '';
  if (/^https?:\/\//i.test(href)) {
    e.preventDefault();
    window.electronAPI.openExternal(href);
  }
});

// Load blame data for files in the diff
async function loadBlameData(prNumber) {
  if (!currentDiffContent) return;

  // Extract file paths from diff
  const files = [];
  const lines = currentDiffContent.split('\n');
  for (const line of lines) {
    if (line.startsWith('+++ b/')) {
      files.push(line.substring(6));
    }
  }

  // Load blame for each file (in parallel, limit to avoid overwhelming)
  const blamePromises = files.slice(0, 20).map(async (filePath) => {
    try {
      const blame = await window.electronAPI.getFileBlame({ prNumber, filePath });
      blameCache[filePath] = blame;
    } catch (err) {
      // Ignore blame errors
    }
  });

  await Promise.all(blamePromises);

  // Add tooltips to line numbers
  addCommitTooltipsToLineNumbers();
}

// Add hover tooltips to line numbers showing commit info
function addCommitTooltipsToLineNumbers() {
  // Remove existing listeners to prevent duplicates
  document.querySelectorAll('.d2h-code-side-linenumber').forEach(el => {
    el.removeEventListener('mouseenter', handleLineNumberHover);
    el.removeEventListener('mouseleave', handleLineNumberLeave);
    el.addEventListener('mouseenter', handleLineNumberHover);
    el.addEventListener('mouseleave', handleLineNumberLeave);
  });
}

let activeTooltip = null;
let tooltipTimer = null;

function handleLineNumberHover(e) {
  // Clear any pending tooltip
  if (tooltipTimer) { clearTimeout(tooltipTimer); tooltipTimer = null; }

  const td = e.target;
  const lineText = td.textContent.trim();
  const lineNum = parseInt(lineText, 10);
  if (isNaN(lineNum)) return;

  // Find the file this line belongs to
  const fileWrapper = td.closest('.d2h-file-wrapper');
  if (!fileWrapper) return;
  const fileNameEl = fileWrapper.querySelector('.d2h-file-name');
  if (!fileNameEl) return;
  const fileName = fileNameEl.textContent.trim();

  // Look up blame
  const blame = blameCache[fileName];
  if (!blame || !blame[lineNum]) return;

  const sha = blame[lineNum];
  const commit = commitMap[sha];
  if (!commit) return;

  // Delay 400ms before showing tooltip
  tooltipTimer = setTimeout(() => {
    // Show tooltip with full multi-line description
    const tooltip = document.createElement('div');
    tooltip.className = 'commit-tooltip';
    const fullMsg = escapeHtml(commit.fullMessage || commit.message).replace(/\n/g, '<br>');
    tooltip.innerHTML = `
      <div class="tt-sha">${commit.sha}</div>
      <div class="tt-message">${fullMsg}</div>
      <div class="tt-author">${commit.author} · ${new Date(commit.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</div>
    `;

    const rect = td.getBoundingClientRect();
    tooltip.style.left = (rect.right + 8) + 'px';
    tooltip.style.top = rect.top + 'px';

    document.body.appendChild(tooltip);
    activeTooltip = tooltip;
  }, 400);
}

function handleLineNumberLeave() {
  if (tooltipTimer) { clearTimeout(tooltipTimer); tooltipTimer = null; }
  if (activeTooltip) {
    activeTooltip.remove();
    activeTooltip = null;
  }
}

// ===================== RULES PROPOSAL =====================

const rulesOverlay = document.getElementById('rules-overlay');
const rulesBody = document.getElementById('rules-body');
const btnRulesSave = document.getElementById('btn-rules-save');
const btnRulesCancel = document.getElementById('btn-rules-cancel');

let currentRuleProposals = [];
let rulesAvailableFiles = [];
// The repo whose rules this dialog is working on. Snapshotted when the dialog is
// requested so the analysis and the later Save both target the PR that was
// REVIEWED, not whichever PR auto-advance has moved on to in the meantime.
let rulesTargetRepo = null;
let rulesTargetRepoPath = null;

async function showRulesDialog(reviewFeedback, reviewTarget) {
  const config = await window.electronAPI.getConfig();
  if (!config.rules || !config.rules.enabled) return false;

  rulesTargetRepo = (reviewTarget && reviewTarget.repo) || currentRepoKey || null;
  // Never hand the main process a checkout belonging to a DIFFERENT repo: the
  // on-screen PR's path is only a valid fallback when the on-screen PR IS the
  // repo we are reading rules for.
  rulesTargetRepoPath = (reviewTarget && reviewTarget.repoPath)
    || ((!rulesTargetRepo || rulesTargetRepo === currentRepoKey) ? currentRepoPath : null);

  // The analysis reads the repo's rules and searches the code before answering,
  // so it runs for minutes: the progress toast must stay up for the whole run
  // (the old 8s default vanished long before the answer arrived).
  return withProgressToast('Analyzing feedback against existing rules...', () => runRulesAnalysis(reviewFeedback));
}

// Run `work()` under a toast that stays on screen until the work finishes,
// showing elapsed seconds so a slow run never looks like it died. duration 0
// means only this function takes the toast down.
async function withProgressToast(message, work) {
  const startedAt = Date.now();
  const toast = showToast(`${message} 0s`, 'progress', 0);
  const tick = setInterval(() => {
    if (!toast || !toast.isConnected) return;
    toast.textContent = `${message} ${Math.round((Date.now() - startedAt) / 1000)}s`;
  }, 1000);
  try {
    return await work();
  } finally {
    clearInterval(tick);
    if (toast && toast._dismiss) toast._dismiss();
  }
}

// Load the rules, ask the AI for proposals and open the dialog; returns true when
// the dialog was opened. Outcome toasts fire while the progress toast is still
// up, so a result is never signalled only by a toast that disappeared.
async function runRulesAnalysis(reviewFeedback) {
  // Run analysis in background — don't show overlay until we have proposals
  try {
    const rulesData = await window.electronAPI.getAgentRules({
      repo: rulesTargetRepo,
      repoPath: rulesTargetRepoPath
    });
    if (rulesData.error) {
      console.error('[rules] Failed to load agent rules:', rulesData.error);
      showToast('Rules analysis failed', 'error');
      return false;
    }
    
    const result = await window.electronAPI.proposeRules({
      feedback: reviewFeedback,
      agentsMd: rulesData.agentsMd || '',
      referencedFiles: rulesData.referencedFiles || [],
      repo: rulesData.repo || rulesTargetRepo,
      repoPath: rulesTargetRepoPath
    });
    
    if (result.error) {
      console.error('[rules] Propose rules failed:', result.error);
      showToast('Rules analysis failed', 'error');
      return false;
    }
    
    if (result.disabled || !result.proposals || result.proposals.length === 0) {
      showToast('No new rules needed', 'info', 4000);
      return false;
    }
    
    // We have proposals — now show the overlay
    currentRuleProposals = result.proposals || [];
    rulesAvailableFiles = result.availableFiles || ['AGENTS.md'];
    
    // The PR description stays open under the dialog: the reviewer keeps
    // reading the description the proposal was written from, and closing the
    // dialog puts them back on it. The overlay paints above the pane.
    rulesOverlay.style.display = 'flex';
    btnRulesSave.disabled = false;
    const repoLine = document.getElementById('rules-repo');
    if (repoLine) {
      const rulesRepo = rulesData.repo || rulesTargetRepo;
      // Say which repo the rules came from, and when that repo has none yet -
      // otherwise an empty rules base reads as "your feedback is already covered"
      const noRulesYet = rulesData.noRulesFiles ? ' (no rules file yet)' : '';
      repoLine.textContent = rulesRepo ? `Rules from ${rulesRepo}${noRulesYet}` : '';
    }
    let html = '';
    currentRuleProposals.forEach((proposal, i) => {
      html += `<div class="rule-item" data-index="${i}">
        <div class="rule-item-header">
          <input type="checkbox" id="rule-check-${i}" checked>
          ${proposal.type === 'modify' ? '<span class="rule-type-badge rule-type-modify">Modify</span>' : ''}
          <span class="rule-reason">${escapeHtml(proposal.reason || '')}</span>
          <select id="rule-file-${i}">
            ${rulesAvailableFiles.map(f => `<option value="${f}" ${f === proposal.file ? 'selected' : ''}>${f}</option>`).join('')}
          </select>
        </div>
        <textarea id="rule-text-${i}">${escapeHtml(proposal.rule)}</textarea>
        ${proposal.type === 'modify' && proposal.existingRule ? `<div class="rule-existing"><span class="rule-existing-label">Replaces existing rule:</span><div class="rule-existing-text">${escapeHtml(proposal.existingRule)}</div></div>` : ''}
      </div>`;
    });
    rulesBody.innerHTML = html;
    return true;
  } catch (err) {
    console.error('[rules] Analysis failed:', err);
    showToast('Rules analysis failed', 'error');
    return false;
  }
}

btnRulesSave.addEventListener('click', async () => {
  const rulesToSave = [];
  currentRuleProposals.forEach((proposal, i) => {
    const checkbox = document.getElementById(`rule-check-${i}`);
    if (checkbox && checkbox.checked) {
      rulesToSave.push({
        rule: document.getElementById(`rule-text-${i}`).value,
        file: document.getElementById(`rule-file-${i}`).value,
        type: proposal.type === 'modify' ? 'modify' : 'new',
        existingRule: proposal.existingRule || ''
      });
    }
  });
  
  if (rulesToSave.length > 0) {
    btnRulesSave.disabled = true;
    btnRulesSave.textContent = 'Saving...';
    const result = await window.electronAPI.saveAgentRules({
      rules: rulesToSave,
      repo: rulesTargetRepo,
      repoPath: rulesTargetRepoPath
    });
    if (result && result.error) {
      showToast(`⚠ Could not save rules: ${escapeHtml(result.error)}`, 'error', 10000);
    } else if (result && result.results) {
      const ok = result.results.filter(r => r.success);
      const failed = result.results.filter(r => !r.success);
      const skipped = result.results.reduce((n, r) => n + ((r.failures || []).length), 0);
      if (failed.length > 0) {
        showToast(`⚠ Saved ${ok.length} file(s), ${failed.length} failed: ${escapeHtml(failed.map(f => f.error).join('; '))}`, 'error', 12000);
      } else if (skipped > 0) {
        const names = result.results.flatMap(r => (r.failures || []).map(f => f.file));
        showToast(`⚠ Saved ${ok.reduce((n, r) => n + (r.count || 0), 0)} rule(s), but skipped ${skipped}: the existing rule text to modify was not found in ${escapeHtml([...new Set(names)].join(', '))}. Nothing was appended.`, 'error', 14000);
      } else {
        showToast(`✓ Saved ${ok.reduce((n, r) => n + (r.count || 0), 0)} rule(s) to ${ok.map(r => r.file).join(', ')}`, 'success', 8000);
      }
    }
  }
  
  rulesOverlay.style.display = 'none';
  btnRulesSave.textContent = 'Save Rules';
  await cleanupAndLoadNext();
});

// Cancel and Escape both land here: the proposals were never saved, so nothing
// is applied and the next PR loads.
function closeRulesDialog() {
  if (rulesOverlay) rulesOverlay.style.display = 'none';
  return cleanupAndLoadNext();
}

btnRulesCancel.addEventListener('click', closeRulesDialog);

async function cleanupAndLoadNext() {
  const prNum = currentPrNumber;
  if (!prNum) return;
  
  // Delete temp files
  await window.electronAPI.deletePrFiles(prNum);
  
  // Rules analysis now runs in background (non-blocking), so auto-advance
  // already happened. Just close the dialog — don't load next PR again.
}

// ===================== PREFERENCES DIALOG =====================

const prefsOverlay = document.getElementById('prefs-overlay');
const btnPrefsClose = document.getElementById('btn-prefs-close');
const btnPrefsCancel = document.getElementById('btn-prefs-cancel');
const btnPrefsSave = document.getElementById('btn-prefs-save');
const prefsSaved = document.getElementById('prefs-saved');
const prefsSidebar = document.getElementById('prefs-sidebar');

function switchPrefsSection(sectionName) {
  if (!prefsSidebar) return;
  // Update sidebar active state
  prefsSidebar.querySelectorAll('.prefs-sidebar-item').forEach(item => {
    item.classList.toggle('active', item.dataset.section === sectionName);
  });
  // Show/hide panels
  document.querySelectorAll('.prefs-panel').forEach(panel => {
    panel.classList.toggle('active', panel.dataset.section === sectionName);
  });
}

// Sidebar click handler (event delegation)
if (prefsSidebar) {
  prefsSidebar.addEventListener('click', (e) => {
    const item = e.target.closest('.prefs-sidebar-item');
    if (item && item.dataset.section) {
      switchPrefsSection(item.dataset.section);
    }
  });
}

// Preference field IDs and their config paths
const prefFields = [
  { id: 'pref-ai-command', key: 'aiCommand', type: 'text' },
  { id: 'pref-ai-tag', key: 'aiTagPrefix', type: 'text' },
  { id: 'pref-hermes-profile', key: 'hermesProfile', type: 'text' },
  { id: 'pref-editor-cmd', key: 'editorCommand', type: 'text' },
  { id: 'pref-context-lines', key: 'contextLines', type: 'number' },
  { id: 'pref-diff-mode', key: 'diff.mode', type: 'select' },
  { id: 'pref-diff-view-mode', key: 'diff.viewMode', type: 'select' },
  { id: 'pref-title-contains', key: 'prFilter.titleContains', type: 'text', placeholder: 'e.g. for review (blank to show all)' },
  { id: 'pref-title-excludes', key: 'prFilter.excludeTitleStartsWith', type: 'csv', placeholder: 'comma-separated, e.g. For Merge' },
  { id: 'pref-review-requested', key: 'prFilter.reviewRequested', type: 'checkbox' },
  { id: 'pref-autofix-enabled', key: 'autoFix.enabled', type: 'checkbox' },
  { id: 'pref-rules-enabled', key: 'rules.enabled', type: 'checkbox' },
  { id: 'pref-auto-update', key: 'autoUpdate', type: 'checkbox' },
  { id: 'pref-img-enabled', key: 'imageUpload.enabled', type: 'checkbox' },
  { id: 'pref-s3-bucket', key: 'imageUpload.s3Bucket', type: 'text' },
  { id: 'pref-s3-prefix', key: 'imageUpload.s3Prefix', type: 'text' },
  { id: 'pref-aws-profile', key: 'imageUpload.awsProfile', type: 'text' },
  { id: 'pref-aws-region', key: 'imageUpload.awsRegion', type: 'text' }
];

function getNestedValue(obj, path) {
  return path.split('.').reduce((o, k) => (o && o[k] !== undefined) ? o[k] : '', obj);
}

function setNestedValue(obj, path, value) {
  const keys = path.split('.');
  let current = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!current[keys[i]] || typeof current[keys[i]] !== 'object') {
      current[keys[i]] = {};
    }
    current = current[keys[i]];
  }
  current[keys[keys.length - 1]] = value;
}

async function openPreferences() {
  closePrDescDropdown();
  try {
    const config = await window.electronAPI.getConfig();

    for (const field of prefFields) {
      const el = document.getElementById(field.id);
      if (!el) continue;
      const value = getNestedValue(config, field.key);
      if (field.type === 'checkbox') {
        el.checked = !!value;
      } else if (field.type === 'csv') {
        el.value = Array.isArray(value) ? value.join(', ') : (value || '');
      } else {
        el.value = value !== undefined && value !== null ? value : '';
      }
    }

    // Reset to first section
    switchPrefsSection('review');

    prefsOverlay.style.display = 'flex';
  } catch (err) {
    console.error('[prefs] load failed:', err);
  }
}

function closePreferences() {
  prefsOverlay.style.display = 'none';
}

async function savePreferences() {
  const prefs = {};

  for (const field of prefFields) {
    const el = document.getElementById(field.id);
    if (!el) continue;
    let value;
    if (field.type === 'checkbox') {
      value = el.checked;
    } else if (field.type === 'number') {
      value = parseInt(el.value, 10);
      if (isNaN(value)) continue;
    } else if (field.type === 'csv') {
      value = el.value.split(',').map(s => s.trim()).filter(Boolean);
    } else {
      value = el.value.trim();
    }
    setNestedValue(prefs, field.key, value);
  }

  const result = await window.electronAPI.savePreferences(prefs);
  if (result && result.success) {
    // Sync in-memory view mode from saved prefs
    if (prefs.diff && prefs.diff.viewMode) currentDiffViewMode = prefs.diff.viewMode;
    // Re-render diff with new view mode
    if (currentDiffContent && typeof Diff2HtmlUI !== 'undefined') renderFilteredDiff();
    // Show brief "Saved" confirmation
    prefsSaved.classList.add('show');
    setTimeout(() => {
      prefsSaved.classList.remove('show');
      closePreferences();
    }, 1200);
  }
}

btnPrefsClose.addEventListener('click', closePreferences);
btnPrefsCancel.addEventListener('click', closePreferences);
btnPrefsSave.addEventListener('click', savePreferences);

// Close on overlay click (outside dialog)
prefsOverlay.addEventListener('click', (e) => {
  if (e.target === prefsOverlay) closePreferences();
});

// Close on Escape
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && prefsOverlay.style.display === 'flex') {
    closePreferences();
  }
  if (e.key === 'Escape' && shortcutsOverlay.style.display === 'flex') {
    closeShortcutsDialog();
  }
});

// ===================== REVIEW HISTORY =====================
// Persistent list of PRs the user took action on (approved / requested changes /
// commented) this session AND across restarts. Stored in localStorage (max 50).
// Only actions are recorded — merely loading a PR is not.

const REVIEW_HISTORY_KEY = 'pr-reviewer-review-history';
const REVIEW_HISTORY_MAX = 50;

function loadReviewHistory() {
  try {
    const raw = localStorage.getItem(REVIEW_HISTORY_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

function saveReviewHistory(arr) {
  try {
    localStorage.setItem(REVIEW_HISTORY_KEY, JSON.stringify(arr.slice(0, REVIEW_HISTORY_MAX)));
  } catch (e) { /* ignore quota errors */ }
}

let reviewHistory = loadReviewHistory();

function prTitleForHistory() {
  return currentPrTitle || '';
}

// Record a review action. Dedupes: if the same PR number+repo already has an
// entry, move it to the top and update its action/label/count. Keeps newest first.
function recordReviewAction(prNumber, eventType, title, commentCount) {
  if (!prNumber) return;
  const action = eventType === 'approve' ? 'approved' :
                 eventType === 'request_changes' ? 'requested changes' : 'commented';
  const entry = {
    prNumber: parseInt(prNumber, 10),
    repo: currentRepoKey || 'default',
    title: title || `PR #${prNumber}`,
    action,
    commentCount: commentCount || 0,
    timestamp: Date.now()
  };
  reviewHistory = reviewHistory.filter(h => !(h.prNumber === entry.prNumber && h.repo === entry.repo));
  reviewHistory.unshift(entry);
  reviewHistory = reviewHistory.slice(0, REVIEW_HISTORY_MAX);
  saveReviewHistory(reviewHistory);
  renderReviewHistoryDropdown();
  console.log('[history] recorded action', JSON.stringify(entry));
}

function renderReviewHistoryDropdown() {
  const listEl = document.getElementById('review-history-list');
  if (!listEl) return;
  const empty = reviewHistory.length === 0;
  listEl.innerHTML = empty
    ? '<div class="rh-empty">No review actions yet this session</div>'
    : reviewHistory.map(h => {
        const d = new Date(h.timestamp);
        const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
        const badge = h.commentCount > 0
          ? `<span class="rh-comment-badge" title="${h.commentCount} comment${h.commentCount !== 1 ? 's' : ''}">${h.commentCount} ${h.commentCount !== 1 ? 'comments' : 'comment'}</span>`
          : '';
        return `<div class="rh-item" data-pr="${h.prNumber}" data-repo="${h.repo}" title="Click to load PR #${h.prNumber}">
          <div class="rh-main"><span class="rh-number">#${h.prNumber}</span> <span class="rh-action rh-action-${h.action.replace(/\s+/g,'-')}">${h.action}</span> <span class="rh-title">${escapeHtml(h.title)}</span></div>
          <div class="rh-sub">${time} ${badge}</div>
        </div>`;
      }).join('');
  // Wire clicks
  listEl.querySelectorAll('.rh-item').forEach(item => {
    item.addEventListener('click', () => {
      const prNum = item.dataset.pr;
      const repo = item.dataset.repo;
      closeReviewHistoryDropdown();
      loadPrByNumber(prNum, repo);
    });
  });
}

function toggleReviewHistoryDropdown() {
  const ov = document.getElementById('review-history-overlay');
  if (!ov) return;
  if (ov.style.display === 'flex') {
    closeReviewHistoryDropdown();
  } else {
    openReviewHistoryDropdown();
  }
}

function closeReviewHistoryDropdown() {
  const ov = document.getElementById('review-history-overlay');
  if (ov) ov.style.display = 'none';
}

// Open the history dialog (used by the View menu / Cmd+Shift+H). It's a centered
// modal overlay like the preferences dialog, not a positioned dropdown.
const reviewHistoryOverlay = document.getElementById('review-history-overlay');
const btnReviewHistoryClose = document.getElementById('btn-review-history-close');

function openReviewHistoryDropdown() {
  if (!reviewHistoryOverlay) return;
  closePrDropdown();
  closeRepoDropdown();
  closePrDescDropdown();
  renderReviewHistoryDropdown();
  reviewHistoryOverlay.style.display = 'flex';
}

// Close button + Escape + click outside the dialog
if (btnReviewHistoryClose) btnReviewHistoryClose.addEventListener('click', closeReviewHistoryDropdown);
if (reviewHistoryOverlay) reviewHistoryOverlay.addEventListener('click', (e) => {
  if (e.target === reviewHistoryOverlay) closeReviewHistoryDropdown();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeReviewHistoryDropdown();
});

// ===================== KEYBOARD SHORTCUTS DIALOG =====================

const shortcutsOverlay = document.getElementById('shortcuts-overlay');
const btnShortcutsClose = document.getElementById('btn-shortcuts-close');

function openShortcutsDialog() {
  if (!shortcutsOverlay) return;
  // Close prefs if open so the shortcut dialog sits on top cleanly
  if (prefsOverlay && prefsOverlay.style.display === 'flex') closePreferences();
  closePrDescDropdown();
  shortcutsOverlay.style.display = 'flex';
}
function closeShortcutsDialog() {
  if (shortcutsOverlay) shortcutsOverlay.style.display = 'none';
}
function toggleShortcutsDialog() {
  if (shortcutsOverlay.style.display === 'flex') closeShortcutsDialog();
  else openShortcutsDialog();
}

if (btnShortcutsClose) btnShortcutsClose.addEventListener('click', closeShortcutsDialog);
// Click outside the dialog closes it
if (shortcutsOverlay) shortcutsOverlay.addEventListener('click', (e) => {
  if (e.target === shortcutsOverlay) closeShortcutsDialog();
});

// Listen for menu triggers
window.electronAPI.onOpenPreferences(() => openPreferences());
window.electronAPI.onOpenShortcuts(() => openShortcutsDialog());
window.electronAPI.onOpenReviewHistory(() => toggleReviewHistoryDropdown());
// Stage 2 of the contributor line: the main process finished checking commits
// and sent the reduced list (merge-only contributors removed).
if (window.electronAPI.onPrAuthorsRefined) {
  window.electronAPI.onPrAuthorsRefined(applyRefinedPrAuthors);
}

// Menu: File > Check for Updates (immediate, no idle wait)
window.electronAPI.onCheckUpdateMenu(async () => {
  try {
    showToast('Checking for updates...', 'info');
    const result = await window.electronAPI.checkUpdate();
    if (result.upToDate) {
      showToast('Up to date', 'success');
    } else if (result.error) {
      showToast(`Update check failed: ${result.error}`, 'error');
    } else {
      showToast('Update found! Installing...', 'info');
      await window.electronAPI.applyUpdate();
    }
  } catch (err) {
    showToast(`Update failed: ${err.message}`, 'error');
  }
});

// ===================== AUTO-UPDATE UI =====================

// Auto-update checkbox handler
const prefAutoUpdate = document.getElementById('pref-auto-update');
if (prefAutoUpdate) {
  prefAutoUpdate.addEventListener('change', async () => {
    try {
      await window.electronAPI.setAutoUpdate(prefAutoUpdate.checked);
    } catch (err) {
      console.error('[auto-update] toggle failed:', err);
    }
  });
}

// Check for updates button
const btnCheckUpdate = document.getElementById('btn-check-update');
const updateStatus = document.getElementById('update-status');
if (btnCheckUpdate) {
  btnCheckUpdate.addEventListener('click', async () => {
    btnCheckUpdate.disabled = true;
    btnCheckUpdate.textContent = 'Checking...';
    updateStatus.textContent = '';

    try {
      const result = await window.electronAPI.checkUpdate();
      if (result.upToDate) {
        updateStatus.textContent = '✓ Up to date';
        updateStatus.style.color = '#3fb950';
      } else if (result.error) {
        updateStatus.textContent = `Error: ${result.error}`;
        updateStatus.style.color = '#f85149';
      } else {
        updateStatus.innerHTML = `Update available:<br><pre style="margin:8px 0;padding:8px;background:#161b22;border:1px solid #30363d;border-radius:6px;font-size:12px;max-height:150px;overflow-y:auto">${escapeHtml(result.commits)}</pre>`;
        updateStatus.style.color = '#d29922';

        // Add apply button
        const applyBtn = document.createElement('button');
        applyBtn.textContent = 'Install Update';
        applyBtn.style.cssText = 'background:#238636;color:#fff;border:none;border-radius:8px;padding:8px 16px;font-size:13px;cursor:pointer;margin-top:8px';
        applyBtn.addEventListener('click', async () => {
          applyBtn.disabled = true;
          applyBtn.textContent = 'Installing...';
          updateStatus.textContent = 'Pulling changes, building, and restarting...';
          updateStatus.style.color = '#58a6ff';
          try {
            await window.electronAPI.applyUpdate();
          } catch (err) {
            updateStatus.textContent = `Error: ${err.message}`;
            updateStatus.style.color = '#f85149';
          }
        });
        updateStatus.appendChild(applyBtn);
      }
    } catch (err) {
      updateStatus.textContent = `Error: ${err.message}`;
      updateStatus.style.color = '#f85149';
    }

    btnCheckUpdate.disabled = false;
    btnCheckUpdate.textContent = 'Check for Updates';
  });
}

// Menu: File > Export Review > As Markdown
window.electronAPI.onExportMarkdown(() => exportAsMarkdown());

// Menu: File > Export Review > As JSON
window.electronAPI.onExportJson(() => exportAsJson());

function exportAsJson() {
  const prNum = prNumberInput.value.trim() || '0';
  const review = {
    prNumber: prNum ? parseInt(prNum, 10) : null,
    body: reviewBody.value.trim(),
    comments: comments,
    filePath: currentFilePath,
    fileName: currentFileName,
    timestamp: new Date().toISOString()
  };
  const json = JSON.stringify(review, null, 2);
  const defaultName = `pr-${prNum}-review.json`;
  window.electronAPI.exportJson({ json, defaultName }).then(savedPath => {
    if (savedPath) {
      prInfo.innerHTML = `<strong style="color:#3fb950">✓ Exported to ${savedPath.split('/').pop()}</strong>`;
    }
  });
}

// ===================== VOICE MODE =====================

const btnVoice = document.getElementById('btn-voice');
const voiceTranscript = document.getElementById('voice-transcript');
const voiceTranscriptLabel = voiceTranscript ? voiceTranscript.querySelector('.transcript-label') : null;
const voiceTranscriptText = voiceTranscript ? voiceTranscript.querySelector('.transcript-text') : null;

let voiceActive = false;
let voiceRecorder = null;
let voiceStream = null;
let voiceAudioCtx = null;
let voiceAnalyser = null;
let voiceAnimFrame = null;
let voiceSilenceTimer = null;
let voiceHeardSpeech = false;
let voiceStartTime = 0;
let voiceAudioChunks = [];

// Silence detection params (matching Hermes desktop app)
const VOICE_SILENCE_RMS_THRESHOLD = 0.075;
const VOICE_SILENCE_MS = 1500;
const VOICE_IDLE_SILENCE_MS = 12000;
const VOICE_MAX_RECORDING_MS = 60000;

// Get list of files currently visible in the diff
function getDiffFiles() {
  const files = [];
  const wrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
  wrappers.forEach(wrapper => {
    const nameEl = wrapper.querySelector('.d2h-file-name');
    if (nameEl) {
      const name = nameEl.textContent.trim();
      const lines = wrapper.querySelectorAll('.d2h-code-linenumber:not(.d2h-code-side-emptyplaceholder), .d2h-code-side-linenumber:not(.d2h-code-side-emptyplaceholder)');
      files.push({ name, lines: lines.length || '?' });
    }
  });
  return files;
}

// Build context for the voice command
function buildVoiceContext() {
  return {
    prNumber: prNumberInput.value.trim() || null,
    files: getDiffFiles(),
    comments: comments.map(c => ({ file: c.file, line: c.line, side: c.side, text: c.text, level: c.level })),
    reviewBody: reviewBody.value.trim()
  };
}

// Execute a single voice command action on the UI
function executeSingleVoiceAction(action) {
  switch (action.action) {
    case 'line_comment': {
      const wrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
      let targetWrapper = null;
      for (const w of wrappers) {
        const nameEl = w.querySelector('.d2h-file-name');
        if (nameEl && nameEl.textContent.trim() === action.file) {
          targetWrapper = w;
          break;
        }
      }
      if (!targetWrapper) {
        showSafeToast(`⚠ File "${action.file}" not found in diff`, 'error', 5000);
        return;
      }

      const sideDiffs = targetWrapper.querySelectorAll('.d2h-file-side-diff');
      const isRight = action.side === 'RIGHT';
      const sideDiff = sideDiffs[isRight ? 1 : 0] || sideDiffs[0];
      if (!sideDiff) {
        addVoiceFileComment(action.file, action.text);
        return;
      }

      const lines = sideDiff.querySelectorAll('.d2h-code-side-line:not(.d2h-code-side-emptyplaceholder)');
      let targetLine = null;
      for (const line of lines) {
        const lineNumEl = line.querySelector('.d2h-code-side-linenumber');
        if (lineNumEl && parseInt(lineNumEl.textContent.trim()) === action.line) {
          targetLine = line;
          break;
        }
      }
      if (!targetLine) {
        addVoiceFileComment(action.file, action.text);
        return;
      }

      // Add comment directly without opening dialog (voice mode = silent execution)
      comments.push({
        file: action.file,
        line: action.line,
        side: action.side || 'RIGHT',
        text: action.text,
        isAiTagged: false,
        level: 'line',
        codeContext: null,
        imageDataUrl: null
      });
      renderLineCommentMarker(comments[comments.length - 1]);
      updateCommentCount();
      updateCommentNav();
      autoSaveDraft();
      break;
    }

    case 'file_comment': {
      addVoiceFileComment(action.file, action.text);
      break;
    }

    case 'review_body': {
      if (reviewBody.value.trim()) {
        reviewBody.value = reviewBody.value.trim() + '\n\n' + action.text;
      } else {
        reviewBody.value = action.text;
      }
      autoSaveDraft();
      break;
    }

    case 'approve': {
      if (!btnApprove.disabled) btnApprove.click();
      break;
    }

    case 'request_changes': {
      if (!btnRequestChanges.disabled) btnRequestChanges.click();
      break;
    }

    case 'submit_comment': {
      if (!btnApprove.disabled) submitReview('comment');
      break;
    }

    case 'ask': {
      const askText = `@ask ${action.text}`;
      if (action.file && action.line) {
        comments.push({
          file: action.file, line: action.line, side: 'RIGHT',
          text: askText, isAiTagged: true, level: 'line',
          codeContext: null, imageDataUrl: null
        });
        renderLineCommentMarker(comments[comments.length - 1]);
      } else if (action.file) {
        comments.push({
          file: action.file, line: null, side: null,
          text: askText, isAiTagged: true, level: 'file',
          codeContext: null, imageDataUrl: null
        });
        renderFileCommentMarker(comments[comments.length - 1]);
      } else {
        if (reviewBody.value.trim()) {
          reviewBody.value = reviewBody.value.trim() + '\n\n' + askText;
        } else {
          reviewBody.value = askText;
        }
      }
      updateCommentCount();
      updateCommentNav();
      autoSaveDraft();
      break;
    }

    case 'open_pr': {
      if (action.pr_number || action.prNumber) {
        const prNum = action.pr_number || action.prNumber;
        prNumberInput.value = prNum;
        prNumberInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      }
      break;
    }

    case 'close_pr': {
      closePullRequest();
      break;
    }

    case 'go_to_file': {
      const targetFileName = (action.file || action.fileName || '').toLowerCase();
      if (!targetFileName) break;
      const fileWrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
      for (const wrapper of fileWrappers) {
        const nameEl = wrapper.querySelector('.d2h-file-name');
        if (nameEl && nameEl.textContent.trim().toLowerCase().includes(targetFileName)) {
          const header = wrapper.querySelector('.d2h-file-header');
          const target = header || wrapper;
          const toolbarHeight = 52;
          const rect = target.getBoundingClientRect();
          const scrollTop = window.pageYOffset + rect.top - toolbarHeight - 8;
          window.scrollTo({ top: scrollTop, behavior: 'smooth' });
          // Highlight the file briefly
          wrapper.style.outline = '2px solid #58a6ff';
          setTimeout(() => { wrapper.style.outline = ''; }, 2000);
          showToast(`Navigating to ${nameEl.textContent.trim()}`, 'info', 3000);
          break;
        }
      }
      break;
    }

    case 'open_compare':
    case 'compare':
    case 'show_compare': {
      if (typeof openCompareSlideshow === 'function' && beforeAfterPairs && beforeAfterPairs.length > 0) {
        openCompareSlideshow(0);
        showToast('Opening before/after comparison', 'info', 3000);
      } else {
        showSafeToast('No before/after image comparison available for this PR', 'error', 5000);
      }
      break;
    }

    case 'message':
    default: {
      if (action.text) {
        showToast(action.text, 'info', 8000);
      }
      break;
    }
  }
}

function addVoiceFileComment(fileName, text) {
  const wrappers = diffContainer.querySelectorAll('.d2h-file-wrapper');
  let targetWrapper = null;
  for (const w of wrappers) {
    const nameEl = w.querySelector('.d2h-file-name');
    if (nameEl && nameEl.textContent.trim() === fileName) {
      targetWrapper = w;
      break;
    }
  }
  if (!targetWrapper) {
    showSafeToast(`⚠ File "${fileName}" not found in diff`, 'error', 5000);
    return;
  }

  comments.push({
    file: fileName, line: null, side: null,
    text: text, isAiTagged: false, level: 'file',
    codeContext: null, imageDataUrl: null
  });
  renderFileCommentMarker(comments[comments.length - 1]);
  updateCommentCount();
  updateCommentNav();
  autoSaveDraft();
}

// Process voice results — handles array of actions from Hermes
async function processVoiceResults(result) {
  if (result.error) {
    showToast(`⚠ Voice error: ${result.error}`, 'error', 8000);
    return;
  }

  const actions = result.actions || (result.action ? [result.action] : []);
  if (actions.length === 0) {
    showToast('No actions returned from voice command', 'info', 4000);
    return;
  }

  let successCount = 0;
  for (const action of actions) {
    try {
      executeSingleVoiceAction(action);
      successCount++;
    } catch (err) {
      console.error('[voice] Action execution error:', err);
    }
  }

  if (successCount > 0) {
    showToast(`✓ ${successCount} action${successCount > 1 ? 's' : ''} executed`, 'success', 4000);
  }
}

// Process audio blob: send to main process for STT + Hermes interpretation
async function processVoiceAudio(audioBlob) {
  btnVoice.classList.remove('listening');
  btnVoice.classList.add('processing');
  voiceTranscriptLabel.textContent = 'Processing...';
  voiceTranscriptText.textContent = 'Transcribing and interpreting...';
  voiceTranscriptText.classList.remove('interim');

  try {
    // Convert blob to base64
    const arrayBuffer = await audioBlob.arrayBuffer();
    const uint8Array = new Uint8Array(arrayBuffer);
    let binary = '';
    for (let i = 0; i < uint8Array.length; i++) {
      binary += String.fromCharCode(uint8Array[i]);
    }
    const base64 = btoa(binary);

    const context = buildVoiceContext();
    const result = await window.electronAPI.processVoiceCommand({ audioBase64: base64, context });
    await processVoiceResults(result);
  } catch (err) {
    console.error('[voice] Process error:', err);
    showToast(`⚠ Voice processing failed: ${err.message}`, 'error', 8000);
  } finally {
    btnVoice.classList.remove('processing');
    voiceTranscript.classList.remove('show');
  }
}

// Start microphone recording with silence detection (matching Hermes desktop app)
async function startVoice() {
  if (voiceActive) return;

  try {
    voiceStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true }
    });
  } catch (err) {
    const name = err instanceof DOMException ? err.name : '';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      showToast('⚠ Microphone access denied. Enable it in System Preferences.', 'error', 8000);
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      showToast('⚠ No microphone found.', 'error', 5000);
    } else {
      showToast(`⚠ Microphone error: ${err.message}`, 'error', 5000);
    }
    return;
  }

  // Set up AudioContext + AnalyserNode for silence detection
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  voiceAudioCtx = new AudioCtx();
  voiceAnalyser = voiceAudioCtx.createAnalyser();
  voiceAnalyser.fftSize = 256;
  const source = voiceAudioCtx.createMediaStreamSource(voiceStream);
  source.connect(voiceAnalyser);

  // Set up MediaRecorder
  const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/wav']
    .find(t => MediaRecorder.isTypeSupported(t)) || '';
  voiceRecorder = new MediaRecorder(voiceStream, mimeType ? { mimeType } : undefined);
  voiceAudioChunks = [];

  voiceRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) voiceAudioChunks.push(e.data);
  };

  voiceRecorder.onstop = () => {
    cleanupVoiceStream();
    if (voiceAudioChunks.length === 0) {
      showToast('No audio recorded', 'info', 3000);
      btnVoice.classList.remove('listening');
      voiceTranscript.classList.remove('show');
      return;
    }
    const blob = new Blob(voiceAudioChunks, { type: voiceRecorder.mimeType || 'audio/webm' });
    voiceAudioChunks = [];
    processVoiceAudio(blob);
  };

  voiceActive = true;
  voiceHeardSpeech = false;
  voiceStartTime = Date.now();
  btnVoice.classList.add('listening');
  voiceTranscriptLabel.textContent = 'Listening...';
  voiceTranscriptText.textContent = '';
  voiceTranscript.classList.add('show');

  voiceRecorder.start();

  // Start silence detection loop (matching Hermes desktop: RMS threshold 0.075)
  const dataArray = new Uint8Array(voiceAnalyser.fftSize);
  let lastSpeechTime = Date.now();

  function checkAudioLevel() {
    if (!voiceActive) return;
    voiceAnalyser.getByteTimeDomainData(dataArray);
    let sum = 0;
    for (let i = 0; i < dataArray.length; i++) {
      const val = dataArray[i] - 128;
      sum += val * val;
    }
    const rms = Math.sqrt(sum / dataArray.length);
    const normalizedLevel = Math.min(1, rms / 42);

    // Update level indicator in transcript bar
    if (voiceTranscriptText && !voiceTranscriptText.textContent) {
      const bars = Math.round(normalizedLevel * 20);
      voiceTranscriptText.textContent = '█'.repeat(bars) + '░'.repeat(20 - bars);
      voiceTranscriptText.classList.add('interim');
    }

    const elapsed = Date.now() - voiceStartTime;

    if (normalizedLevel >= VOICE_SILENCE_RMS_THRESHOLD) {
      // Speech detected
      voiceHeardSpeech = true;
      lastSpeechTime = Date.now();
    } else if (voiceHeardSpeech && (Date.now() - lastSpeechTime) >= VOICE_SILENCE_MS) {
      // Silence after speech — auto-stop
      console.log('[voice] Silence detected, stopping');
      stopVoiceRecording();
      return;
    } else if (!voiceHeardSpeech && elapsed >= VOICE_IDLE_SILENCE_MS) {
      // Idle timeout — no speech at all
      console.log('[voice] Idle timeout, stopping');
      stopVoiceRecording();
      return;
    }

    if (elapsed >= VOICE_MAX_RECORDING_MS) {
      console.log('[voice] Max recording time reached');
      stopVoiceRecording();
      return;
    }

    voiceAnimFrame = requestAnimationFrame(checkAudioLevel);
  }

  voiceAnimFrame = requestAnimationFrame(checkAudioLevel);
}

function stopVoiceRecording() {
  if (voiceRecorder && voiceRecorder.state === 'recording') {
    voiceRecorder.stop();
  } else {
    cleanupVoiceStream();
  }
}

function cleanupVoiceStream() {
  voiceActive = false;
  if (voiceAnimFrame) { cancelAnimationFrame(voiceAnimFrame); voiceAnimFrame = null; }
  if (voiceSilenceTimer) { clearTimeout(voiceSilenceTimer); voiceSilenceTimer = null; }
  if (voiceStream) { voiceStream.getTracks().forEach(t => t.stop()); voiceStream = null; }
  if (voiceAudioCtx) { voiceAudioCtx.close().catch((err) => { console.warn('[voice] Failed to close AudioContext:', err.message); }); voiceAudioCtx = null; }
  voiceAnalyser = null;
  voiceRecorder = null;
  btnVoice.classList.remove('listening');
}

function stopVoice() {
  cleanupVoiceStream();
  voiceTranscript.classList.remove('show');
}

function toggleVoice() {
  if (voiceActive) {
    stopVoice();
  } else {
    startVoice();
  }
}

// Mic button click
btnVoice.addEventListener('click', (e) => {
  e.preventDefault();
  e.stopPropagation();
  toggleVoice();
});

// Ctrl+B keyboard shortcut (standalone, not Cmd/Ctrl+Shift)
document.addEventListener('keydown', (e) => {
  if (e.key === 'b' && e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    toggleVoice();
  }
});

// ===================== AI CHAT PANEL =====================

const btnAiChat = document.getElementById('btn-ai-chat');
const aiChatPanel = document.getElementById('ai-chat-panel');
const aiChatMessages = document.getElementById('ai-chat-messages');
const aiChatInput = document.getElementById('ai-chat-input');
const aiChatSend = document.getElementById('ai-chat-send');
const aiChatClear = document.getElementById('ai-chat-clear');

let aiChatHistory = [];
let aiChatBusy = false;
let aiChatEpoch = 0; // bumped on clear; lets stale in-flight stream events be ignored

// Live activity feed for the CURRENT in-flight assistant message. Holds the
// agent's steps (skill loading, tool runs) and renders them above the answer.
let seenSteps = [];
function renderSteps(targetEl) {
  if (!targetEl || !seenSteps || seenSteps.length === 0) return;
  targetEl.innerHTML = '';
  for (const s of seenSteps) {
    const row = document.createElement('div');
    row.className = 'ai-chat-step';
    row.textContent = s;
    targetEl.appendChild(row);
  }
}

// Clear the AI chat conversation (history + messages panel). Called when a new
// PR loads or auto-advance moves to the next PR, so stale PR context doesn't linger.
// Create (once) the answer container inside a live bubble and drop the
// "Thinking…" placeholder, which otherwise stays as plain text above the reply.
function ensureAiAnswer(live) {
  let answer = live.querySelector('.ai-chat-answer');
  if (!answer) {
    answer = document.createElement('div');
    answer.className = 'ai-chat-answer';
    live.appendChild(answer);
  }
  [...live.childNodes].forEach((n) => {
    if (n.nodeType === Node.TEXT_NODE && n.textContent.trim() === 'Thinking\u2026') n.remove();
  });
  return answer;
}

function clearAiChat() {
  aiChatEpoch++;
  aiChatHistory = [];
  seenSteps = []; // the activity feed belongs to one request, not the session
  if (aiChatMessages) aiChatMessages.innerHTML = '';
  if (aiChatBusy) {
    // An in-flight request belongs to the old PR — mark busy so its late response
    // is ignored instead of polluting the cleared chat. (See sendAiChat guard.)
    aiChatBusy = false;
  }
}

function positionAiChatPanel() {
  if (!btnAiChat || !aiChatPanel) return;
  const rect = btnAiChat.getBoundingClientRect();
  aiChatPanel.style.right = (window.innerWidth - rect.right) + 'px';
  aiChatPanel.style.top = (rect.bottom + 4) + 'px';
}

// Render an agent reply as markdown inside a chat bubble. The .ai-md wrapper
// resets the bubble's pre-wrap whitespace so block markup lays out normally.
function renderAiMarkdown(el, text) {
  if (!el) return;
  el.innerHTML = '<div class="ai-md md-body">' + renderMarkdownHtml(text || '') + '</div>';
  highlightMarkdownCode(el);
}

// Color the fenced code blocks in an agent reply. hljs is already loaded for
// the diff view; only languages it actually knows are highlighted (asking for
// an unregistered language throws), anything else stays plain monospace.
function highlightMarkdownCode(root) {
  if (!window.hljs) return;
  const blocks = root.querySelectorAll('pre code');
  for (const block of blocks) {
    if (block.dataset.highlighted) continue;
    const lang = ((block.className.match(/language-([\w+#.-]+)/) || [])[1] || '').toLowerCase();
    if (!lang || !window.hljs.getLanguage(lang)) continue;
    try { window.hljs.highlightElement(block); } catch (e) { /* leave it plain */ }
  }
}

function appendAiChatMsg(role, text) {
  if (!aiChatMessages) return null;
  const el = document.createElement('div');
  el.className = 'ai-chat-msg ' + role;
  if (role === 'assistant') renderAiMarkdown(el, text);
  else el.textContent = text;
  aiChatMessages.appendChild(el);
  aiChatMessages.scrollTop = aiChatMessages.scrollHeight;
  return el;
}

// Drop the "Still working…" heartbeat row once a reply or an error lands so it
// never lingers under the final answer.
function clearAiChatStatus(root) {
  if (!root) return;
  root.querySelectorAll('.ai-chat-status').forEach((node) => node.remove());
}

async function sendAiChat() {
  if (!aiChatInput || aiChatBusy) return;
  const text = aiChatInput.value.trim();
  if (!text) return;
  aiChatInput.value = '';
  appendAiChatMsg('user', text);
  aiChatBusy = true;
  aiChatSend.disabled = true;
  const myEpoch = aiChatEpoch;
  // The activity feed is per request: reusing the previous request's rows would
  // make the dedup think they were already rendered in THIS bubble, so the
  // "Thinking…" placeholder never got replaced by the step rows.
  seenSteps = [];

  // Live streaming message: created now, updated as chunks arrive via IPC.
  const live = document.createElement('div');
  live.className = 'ai-chat-msg assistant';
  live.textContent = 'Thinking…';
  if (aiChatMessages) aiChatMessages.appendChild(live);
  aiChatMessages.scrollTop = aiChatMessages.scrollHeight;

  const handleStream = (data) => {
    if (!data) return;
    // If the chat was cleared mid-flight (e.g. auto-advanced to a new PR), drop
    // this stale stream — the message element is gone and history was reset.
    if (myEpoch !== aiChatEpoch) return;
    if (data.heartbeat) {
      // Agent is alive but quiet (main's liveness heartbeat). Show how long it
      // has been working instead of leaving a frozen bubble: the untouched
      // placeholder is replaced outright, and once step rows or the streamed
      // answer are on screen a status row is appended. Already-rendered content
      // is never flattened — markdown must not collapse back to textContent.
      const secs = data.elapsed || 0;
      const label = secs >= 60
        ? `Still working… ${Math.floor(secs / 60)}m ${secs % 60}s`
        : `Still working… ${secs}s`;
      if (live.children.length === 0) {
        live.textContent = label;
      } else {
        let status = live.querySelector('.ai-chat-status');
        if (!status) {
          status = document.createElement('div');
          status.className = 'ai-chat-step ai-chat-status';
          live.appendChild(status);
        }
        status.textContent = label;
        if (aiChatMessages) aiChatMessages.scrollTop = aiChatMessages.scrollHeight;
      }
      return;
    }
    if (data.error) {
      // Surface the error AND the partial text produced before interruption,
      // so a truncated answer is never silently presented as complete.
      clearAiChatStatus(live);
      live.classList.remove('assistant');
      live.classList.add('error');
      if (data.steps && data.steps.length > 0) renderSteps(live);
      if (data.text && data.text.length > 0) {
        const answer = ensureAiAnswer(live);
        renderAiMarkdown(answer, data.text);
        const note = document.createElement('div');
        note.className = 'ai-chat-error-note';
        note.textContent = data.error;
        live.appendChild(note);
      } else {
        live.textContent = 'Error: ' + data.error;
      }
      aiChatHistory.push({ role: 'user', content: text });
      if (data.text) aiChatHistory.push({ role: 'assistant', content: data.text });
      return;
    }
    if (data.steps && data.steps.length > 0 && !data.text) {
      // Agent is still working before the answer box opens — render the full
      // activity feed (skill loading, tool runs) so every step is visible.
      if (JSON.stringify(data.steps) !== JSON.stringify(seenSteps)) {
        seenSteps = data.steps;
        renderSteps(live);
      }
      if (aiChatMessages) aiChatMessages.scrollTop = aiChatMessages.scrollHeight;
      return;
    }
    if (data.done) {
      // Final reply — stop streaming, keep the full cleaned text. Because the
      // text streams in live, the user reads it as it appears; no need to jump
      // to the top. Just push it into history so follow-ups have context.
      // If steps were shown, keep them above the final answer for context.
      clearAiChatStatus(live);
      if (seenSteps && seenSteps.length > 0) {
        renderAiMarkdown(ensureAiAnswer(live), data.text || '(no response)');
      } else {
        renderAiMarkdown(live, data.text || '(no response)');
      }
      aiChatHistory.push({ role: 'user', content: text });
      if (data.text) aiChatHistory.push({ role: 'assistant', content: data.text });
    } else if (data.text) {
      // The answer box has opened — show the streamed reply. If activity steps
      // are still arriving, keep them above the answer as context.
      if (data.steps && data.steps.length > 0) {
        // Only rebuild the step DOM when the feed actually changed, to avoid
        // churning nodes every 80ms tick.
        const stepsChanged = JSON.stringify(data.steps) !== JSON.stringify(seenSteps);
        seenSteps = data.steps;
        if (stepsChanged) renderSteps(live);
        renderAiMarkdown(ensureAiAnswer(live), data.text);
      } else {
        renderAiMarkdown(live, data.text);
      }
      // Keep the panel scrolled so the growing reply stays in view.
      if (aiChatMessages) aiChatMessages.scrollTop = aiChatMessages.scrollHeight;
    }
  };
  const streamListener = window.electronAPI.onAiChatStream(handleStream);

  try {
    const result = await window.electronAPI.aiChat({
      message: text,
      prNumber: prNumberInput.value.trim(),
      repoKey: currentRepoKey,
      history: aiChatHistory
    });
    // The 'ai-chat-stream' done event already finalized the message; this is a
    // safety net in case the stream event listener missed the final chunk.
    if (result && result.response && live.textContent === 'Thinking…') {
      renderAiMarkdown(live, result.response);
      aiChatHistory.push({ role: 'user', content: text });
      aiChatHistory.push({ role: 'assistant', content: result.response });
    } else if (result && result.error && !live.textContent.startsWith('Error')) {
      live.classList.remove('assistant');
      live.classList.add('error');
      live.textContent = 'Error: ' + result.error;
    }
  } catch (err) {
    live.classList.remove('assistant');
    live.classList.add('error');
    live.textContent = 'Error: ' + (err.message || err);
    aiChatHistory.push({ role: 'user', content: text });
  } finally {
    window.electronAPI.removeAiChatStreamListener(streamListener);
    aiChatBusy = false;
    aiChatSend.disabled = false;
    aiChatInput.focus();
  }
}

if (btnAiChat && aiChatPanel) {
  btnAiChat.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = aiChatPanel.classList.contains('open');
    if (!isOpen) {
      closePrDescDropdown();
      positionAiChatPanel();
    }
    aiChatPanel.classList.toggle('open');
    if (!isOpen && aiChatInput) aiChatInput.focus();
  });
  document.addEventListener('click', (e) => {
    if (aiChatPanel.classList.contains('open') &&
        !aiChatPanel.contains(e.target) && e.target !== btnAiChat) {
      aiChatPanel.classList.remove('open');
    }
  });
}

if (aiChatSend) aiChatSend.addEventListener('click', sendAiChat);
if (aiChatInput) {
  aiChatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendAiChat(); }
  });
}
if (aiChatClear) {
  aiChatClear.addEventListener('click', () => {
    aiChatHistory = [];
    if (aiChatMessages) aiChatMessages.innerHTML = '';
    aiChatInput.focus();
  });
}

// ===================== ADD PR COMMENT DIALOG =====================
// A comment on the whole pull request is written in a dialog opened from the
// "+" in the All Comments panel — there is no toolbar comment icon any more.
// The text lives in #review-body, which submitReview() sends as the review body.

const prCommentPanel = document.getElementById('pr-comment-panel');
const prCommentBackdrop = document.getElementById('pr-comment-backdrop');
const prCommentAdd = document.getElementById('pr-comment-add');
const prCommentCancel = document.getElementById('pr-comment-cancel');
const prCommentClose = document.getElementById('pr-comment-close');

// Where the reviewer was when the dialog opened, so closing it lands them back
// there: the description pane when they quoted a passage out of it, otherwise
// the comments list whose "+" opened the dialog.
let prCommentReturnTo = 'comments';

function openPrCommentDialog() {
  if (!prCommentPanel) return;
  const desc = document.getElementById('pr-desc-dropdown');
  prCommentReturnTo = (desc && desc.classList.contains('open')) ? 'desc' : 'comments';
  // The comments list reopens when the dialog closes, so the user lands back
  // on the dropdown they pressed "+" in. A description pane is left open: the
  // reviewer keeps the passage they just commented on in front of them.
  closeCommentsPanel();
  if (prCommentReturnTo !== 'desc') closePrDescDropdown();
  // Every open starts centred, even when a drag left the dialog elsewhere
  resetPrCommentDialogPosition();
  // The pane the dialog was opened from is lifted above the backdrop and the
  // dialog above the pane, so the passage being commented on stays undimmed,
  // readable and scrollable while the comment is written — and the dialog can be
  // dragged clear of it (see the title-bar drag below).
  if (prCommentReturnTo === 'desc' && desc) {
    desc.classList.add('above-backdrop');
    prCommentPanel.classList.add('above-desc-pane');
  }
  if (prCommentBackdrop) prCommentBackdrop.classList.add('open');
  prCommentPanel.classList.add('open');
  if (reviewBody) setTimeout(() => reviewBody.focus(), 0);
}

function closePrCommentDialog() {
  // Leaving without pressing Add Comment drops a quote that was only staged
  unstageDescQuote();
  if (prCommentPanel) {
    prCommentPanel.classList.remove('open');
    prCommentPanel.classList.remove('above-desc-pane');
  }
  // Back to its own layer: the pane outlived the dialog, it is not part of it
  const desc = document.getElementById('pr-desc-dropdown');
  if (desc) desc.classList.remove('above-backdrop');
  if (prCommentBackdrop) prCommentBackdrop.classList.remove('open');
  // Back to the comments dropdown (re-renders, so a just-added PR comment
  // shows up as a pending row right away). The description pane was never
  // closed, so there is nothing to put back for it.
  if (prCommentReturnTo === 'comments' && btnComments && btnComments.style.display !== 'none') openCommentsPanel();
}

// Put the dialog back where the CSS centres it (left/top cleared, transform
// restored), so a dialog dragged somewhere else still opens in the middle.
function resetPrCommentDialogPosition() {
  if (!prCommentPanel) return;
  prCommentPanel.style.transform = '';
  prCommentPanel.style.left = '';
  prCommentPanel.style.top = '';
}

// The title bar is the drag handle: move the dialog off the diff or off the
// description pane being read. The dialog is centred with a translate(), so the
// drag first freezes where it actually is as left/top and drops the transform,
// then follows the pointer from there. It is kept fully inside the window — a
// dialog dragged off the edge could not be reached again.
function makePrCommentDialogDraggable() {
  const header = prCommentPanel.querySelector('.pr-comment-header');
  if (!header) return;

  header.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    // The ✕ in the header is a button, not part of the handle
    if (e.target.closest('button')) return;
    e.preventDefault();

    const rect = prCommentPanel.getBoundingClientRect();
    const width = prCommentPanel.offsetWidth;
    const height = prCommentPanel.offsetHeight;
    const startX = e.clientX;
    const startY = e.clientY;

    prCommentPanel.style.transform = 'none';
    prCommentPanel.style.left = `${rect.left}px`;
    prCommentPanel.style.top = `${rect.top}px`;

    const onMove = (ev) => {
      const maxLeft = Math.max(0, window.innerWidth - width);
      const maxTop = Math.max(0, window.innerHeight - height);
      const left = Math.min(Math.max(0, rect.left + ev.clientX - startX), maxLeft);
      const top = Math.min(Math.max(0, rect.top + ev.clientY - startY), maxTop);
      prCommentPanel.style.left = `${left}px`;
      prCommentPanel.style.top = `${top}px`;
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

if (prCommentPanel) {
  // Enable @mention dropdown in the PR comment box (same as line/file comments)
  if (reviewBody) setupMentionHandling(reviewBody);

  // The dialog can be dragged by its title bar
  makePrCommentDialogDraggable();

  if (prCommentCancel) prCommentCancel.addEventListener('click', closePrCommentDialog);
  if (prCommentClose) prCommentClose.addEventListener('click', closePrCommentDialog);
  if (prCommentBackdrop) prCommentBackdrop.addEventListener('click', closePrCommentDialog);
  if (prCommentAdd) prCommentAdd.addEventListener('click', addPrCommentFromDialog);

  // "Add Comment" stays disabled until there is something to add
  const syncAddDisabled = () => {
    if (prCommentAdd) prCommentAdd.disabled = !reviewBody.value.trim();
  };
  if (reviewBody) reviewBody.addEventListener('input', syncAddDisabled);
  syncAddDisabled();

  // Escape closes the dialog (the global handler only knows about the
  // inline comment form)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && prCommentPanel.classList.contains('open')) {
      closePrCommentDialog();
    }
  });
}

// Close Pull Request lives in the All Comments panel footer (Close Pull
// Request sits beside Submit Comment); the ⋮ menu was removed with its last
// remaining item.

async function closePullRequest() {
  const prNumber = prNumberInput.value.trim();
  if (!prNumber) {
    showToast('No PR number loaded', 'error');
    return;
  }

  const reviewBodyText = reviewBody.value.trim();
  if (!confirm(`Close PR #${prNumber}?${reviewBodyText ? '\n\nYour review comment will be posted as a comment.' : ''}`)) {
    return;
  }

  showToast('Closing pull request...', 'progress', 10000);

  try {
    const result = await window.electronAPI.closePr({ prNumber, comment: reviewBodyText, repo: currentRepoKey });
    if (result.error) {
      showToast(`Failed to close PR: ${result.error}`, 'error', 8000);
    } else {
      showToast(`✓ PR #${prNumber} closed${reviewBodyText ? ' with comment' : ''}`, 'success', 6000);
      prInfo.innerHTML = `<strong style="color:#f85149">PR #${prNumber} closed</strong>`;

      // Remove closed PR from cached list and re-render dropdown if open
      const prNum = parseInt(prNumber, 10);
      let closedPrIndex = -1;
      if (cachedPrList) {
        // Index BEFORE removal — after removal the next PR sits in this slot,
        // so closing continues FORWARD through the list instead of jumping
        // back to list[0] (a PR the reviewer may already have skipped).
        closedPrIndex = cachedPrList.findIndex(pr => pr.number === prNum);
        cachedPrList = cachedPrList.filter(pr => pr.number !== prNum);
      }
      if (prDropdownOpen) {
        const searchInput = document.getElementById('pr-search');
        renderPrList(cachedPrList, searchInput ? searchInput.value : '');
      }

      // Auto-load the PR after the closed one (same rule as submit review)
      const nextPr = pickNextPendingPr(closedPrIndex);
      if (nextPr) {
        reviewBody.value = '';
        try {
          await loadPrByNumber(nextPr.number, nextPr.repo);
        } catch (advanceErr) {
          console.error('[auto-advance] Failed to load next PR:', advanceErr);
          prInfo.innerHTML = `<strong style="color:#f85149">Error loading next PR:</strong> ${escapeHtml(advanceErr.message)}`;
          resetButtons();
        }
      } else {
        // No more PRs to review
        prInfo.innerHTML = '<strong style="color:#8b949e">No more PRs to review</strong>';
        resetButtons();
      }
    }
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error', 8000);
  }
}

