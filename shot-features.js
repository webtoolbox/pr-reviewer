// Throwaway demo/screenshot script for the four UI changes (not committed).
const { app, BrowserWindow, ipcMain } = require('electron');
const p = require('path');
const fs = require('fs');

const SHOTS = '/tmp/prrev-shots';
fs.mkdirSync(SHOTS, { recursive: true });

// A demo diff: enough files that the sidebar filter is obvious.
function fileDiff(path, ext, body) {
  return `diff --git a/${path} b/${path}\nindex 111..222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,4 +1,6 @@\n context one\n context two\n-${body}\n+${body} updated\n+added line for ${ext}\n context three\n`;
}
const demoDiff = [
  fileDiff('lib/Cache/Sub.pm', 'pm', 'sub cache_key {'),
  fileDiff('lib/Members/Profile.pm', 'pm', 'sub profile_url {'),
  fileDiff('app/js/review.js', 'js', 'function review() {'),
  fileDiff('app/css/banner.css', 'css', '.banner { color: red; }'),
  fileDiff('app/css/theme.css', 'css', '.theme { color: blue; }'),
  fileDiff('templates/menu.tpl', 'tpl', '<div class="menu">'),
  fileDiff('config/app.json', 'json', '{ "app": true }'),
  fileDiff('docs/README.md', 'md', '# Docs')
].join('');

['open-file', 'save-review', 'save-draft', 'load-draft', 'delete-draft', 'load-pr',
 'open-pr-new-window', 'save-image', 'open-file-in-editor', 'save-preferences',
 'export-markdown', 'get-collaborators', 'save-repos',
 'expand-diff-context', 'submit-github-review', 'get-agent-rules', 'propose-rules',
 'save-agent-rules', 'delete-agent-rules', 'delete-pr-files', 'get-next-pr',
 'download-github-images', 'auto-fix-with-ai', 'check-update', 'apply-update',
 'set-auto-update', 'close-pr', 'ai-chat', 'renderer-log',
 'ask-ai-question', 'send-ai-message', 'get-log', 'open-external'].forEach(h => {
  try { ipcMain.handle(h, async () => null); } catch (e) { /* already registered */ }
});

const reg = (h, fn) => { try { ipcMain.handle(h, fn); } catch (e) {} };
reg('list-prs', async () => ({ prs: [] }));
reg('list-all-prs', async () => ({ prs: [], errors: [] }));
reg('list-repos', async () => ({ repos: [{ key: 'webtoolbox/Website-Toolbox', name: 'Website-Toolbox', checked: true }] }));
reg('get-pr-commits', async () => ({ commits: [], prUrl: '#' }));
reg('get-file-blame', async () => ({}));
reg('get-config', async () => ({
  aiTagPrefix: '@Hermes', repoOwner: 'webtoolbox', repoName: 'Website-Toolbox',
  editorCommand: 'code', contextLines: 5, diff: { excludeMerges: true, viewMode: 'unified' },
  imageUpload: { enabled: false }, cleanup: { enabled: true, retentionDays: 180 },
  rules: { enabled: false }, autoFix: { enabled: false }, hermesProfile: 'wt'
}));
reg('get-review-comments', async () => ({ comments: [] }));
reg('check-binaries', async () => ({ ghAvailable: true, availableAgents: [{ id: 'hermes', name: 'Hermes', command: 'hermes', tagPrefix: '@Hermes' }] }));
reg('auto-detect-agent', async () => ({ detected: true, agent: { id: 'hermes', name: 'Hermes', command: 'hermes', tagPrefix: '@Hermes' } }));

const PR_BODY = [
  '## What this PR does',
  '',
  'Adds a per-instance cache key helper so the profile page stops rebuilding the',
  'same key on every request.',
  '',
  '### Reviewer notes',
  '',
  '- The helper is **not** memoised yet — see the open question below.',
  '- `profile_url` now takes the instance prefix as its second argument.',
  '',
  '> The prefix comes from the request context, so a background job must pass it',
  '> explicitly.',
  '',
  'Please check the naming before this merges.'
].join('\n');

app.whenReady().then(async () => {
  const w = new BrowserWindow({
    width: 1400, height: 900, show: true,
    webPreferences: { preload: p.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  w.loadFile('index.html');
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const shot = async (name) => {
    const img = await w.capturePage();
    fs.writeFileSync(p.join(SHOTS, name), img.toPNG());
    return p.join(SHOTS, name);
  };
  const js = (code) => w.webContents.executeJavaScript(code);

  w.webContents.on('did-finish-load', async () => {
    const report = {};
    try {
      await js('loadDiff(' + JSON.stringify(demoDiff) + ')');
      await sleep(2500);

      // ---- A: the left panel with the funnel filter applied ----
      report.sidebarBefore = await js(`
        [...document.querySelectorAll('#file-sidebar-list .sidebar-file-row')].map(r => r.title)
      `);
      report.sidebarAfterFilter = await js(`
        (() => {
          hiddenExtensions = ['.css', '.json'];
          saveHiddenExtensions();
          updateFilterButtonState();
          applyExtensionFilterInPlace();
          return [...document.querySelectorAll('#file-sidebar-list .sidebar-file-row')].map(r => r.title);
        })()
      `);
      const sideRect = await js(`
        (() => { const r = document.getElementById('file-sidebar').getBoundingClientRect();
                 return { x: Math.round(r.x) - 6, y: Math.round(r.y) - 6, width: Math.round(r.width) + 12, height: Math.round(r.height) + 12 }; })()
      `);
      let img = await w.capturePage();
      fs.writeFileSync(p.join(SHOTS, 'sidebar-full.png'), img.toPNG());
      const scale = img.getSize().width / 1400;
      img = img.crop({
        x: Math.round(Math.max(0, sideRect.x * scale)),
        y: Math.round(Math.max(0, sideRect.y * scale)),
        width: Math.round(sideRect.width * scale),
        height: Math.round(Math.min(img.getSize().height - sideRect.y * scale, sideRect.height * scale))
      });
      fs.writeFileSync(p.join(SHOTS, 'sidebar-filtered.png'), img.toPNG());

      // Name filter on top of the extension filter
      report.sidebarAfterNameFilter = await js(`
        (() => {
          const input = document.getElementById('file-name-filter');
          input.value = 'lib';
          currentNameFilter = 'lib';
          applyFileNameFilter();
          return [...document.querySelectorAll('#file-sidebar-list .sidebar-file-row')]
            .filter(r => r.style.display !== 'none').map(r => r.title);
        })()
      `);
      await shot('sidebar-name-filtered.png');
      await js(`
        (() => {
          const input = document.getElementById('file-name-filter');
          input.value = ''; currentNameFilter = ''; applyFileNameFilter();
          hiddenExtensions = []; saveHiddenExtensions(); updateFilterButtonState();
          applyExtensionFilterInPlace();
        })()
      `);

      // ---- B: description pane stays visible while the comment dialog is open ----
      report.dialog = await js(`
        (() => {
          currentPrNumber = 4321;
          currentPrBody = ${JSON.stringify(PR_BODY)};
          openPrDescDropdown();
          const dd = document.getElementById('pr-desc-dropdown');
          // Select the passage the reviewer wants to comment on
          const content = dd.querySelector('.pr-desc-content');
          const target = content.querySelector('li');
          const range = document.createRange();
          range.selectNodeContents(target);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          document.dispatchEvent(new Event('selectionchange'));
          const btn = document.getElementById('desc-quote-btn');
          const btnVisible = btn.classList.contains('visible');
          btn.click();
          const panel = document.getElementById('pr-comment-panel');
          const r = dd.getBoundingClientRect();
          const pr = panel.getBoundingClientRect();
          const hit = document.elementFromPoint(Math.round(r.left + 20), Math.round(r.top + 12));
          return {
            quoteButtonAppeared: btnVisible,
            paneOpen: dd.classList.contains('open'),
            dialogOpen: panel.classList.contains('open'),
            quotedText: document.getElementById('review-body').value.split('\\n')[0],
            paneAboveBackdrop: parseInt(getComputedStyle(dd).zIndex, 10) > parseInt(getComputedStyle(document.getElementById('pr-comment-backdrop')).zIndex, 10),
            dialogAbovePane: parseInt(getComputedStyle(panel).zIndex, 10) > parseInt(getComputedStyle(dd).zIndex, 10),
            paneClickable: !!(hit && hit.closest('#pr-desc-dropdown')),
            paneRect: { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
            dialogRect: { l: Math.round(pr.left), t: Math.round(pr.top), w: Math.round(pr.width), h: Math.round(pr.height) }
          };
        })()
      `);
      await sleep(400);
      report.shotBothOpen = await shot('pane-and-dialog.png');

      // ---- C: drag the dialog by its title bar ----
      report.drag = await js(`
        (() => {
          const panel = document.getElementById('pr-comment-panel');
          const header = panel.querySelector('.pr-comment-header');
          const before = panel.getBoundingClientRect();
          header.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: before.left + 80, clientY: before.top + 12 }));
          document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: before.left + 80 + 210, clientY: before.top + 12 + 190 }));
          document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
          const after = panel.getBoundingClientRect();
          return {
            movedBy: { dx: Math.round(after.left - before.left), dy: Math.round(after.top - before.top) },
            paneStillOpen: document.getElementById('pr-desc-dropdown').classList.contains('open'),
            cursor: getComputedStyle(header).cursor
          };
        })()
      `);
      await sleep(300);
      report.shotDragged = await shot('dialog-dragged.png');

      // Reopen centred again
      report.recentred = await js(`
        (() => {
          closePrCommentDialog();
          openPrCommentDialog();
          const panel = document.getElementById('pr-comment-panel');
          const r = panel.getBoundingClientRect();
          const centred = Math.round((window.innerWidth - r.width) / 2);
          const res = { left: Math.round(r.left), centred: centred, ok: Math.abs(Math.round(r.left) - centred) <= 1,
                        paneStillOpen: document.getElementById('pr-desc-dropdown').classList.contains('open') };
          closePrCommentDialog();
          closePrDescDropdown();
          return res;
        })()
      `);

      // ---- D: rules dialog + Escape ----
      report.rules = await js(`
        (() => {
          const overlay = document.getElementById('rules-overlay');
          overlay.style.display = 'flex';
          document.getElementById('rules-repo').textContent = 'webtoolbox/Website-Toolbox';
          document.getElementById('rules-body').innerHTML =
            '<div class="rule-item"><div class="rule-item-header"><input type="checkbox" checked>' +
            '<span class="rule-reason">Mentioned in 3 review comments</span>' +
            '<span class="rule-type-badge rule-type-modify">Modify</span></div>' +
            '<textarea>Ask for a unit test whenever a cache key helper changes.</textarea></div>';
          return { open: overlay.style.display };
        })()
      `);
      await sleep(300);
      report.shotRules = await shot('rules-dialog.png');
      report.rulesEscape = await js(`
        (() => {
          const overlay = document.getElementById('rules-overlay');
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          return { displayAfterEscape: overlay.style.display };
        })()
      `);

      // ---- E: Cmd+Shift+M opens the Add PR Comment dialog, and the shortcut
      //         list advertises it ----
      report.shortcut = await js(`
        (() => {
          currentPrNumber = 4321;
          const panel = document.getElementById('pr-comment-panel');
          closePrCommentDialog();
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
          const openedByShortcut = panel.classList.contains('open');
          closePrCommentDialog();
          openShortcutsDialog();
          const overlay = document.getElementById('shortcuts-overlay');
          const row = [...overlay.querySelectorAll('.shortcut-row')].find(r => r.textContent.indexOf('Add PR comment') !== -1);
          const rr = row.getBoundingClientRect();
          const dlg = document.querySelector('.shortcuts-dialog').getBoundingClientRect();
          return {
            openedByShortcut: openedByShortcut,
            shortcutRow: row ? row.textContent.trim() : null,
            rowVisible: rr.width > 0 && rr.height > 0,
            dialogRect: { x: Math.round(dlg.left) - 10, y: Math.round(dlg.top) - 10, w: Math.round(dlg.width) + 20, h: Math.round(dlg.height) + 20 }
          };
        })()
      `);
      await sleep(300);
      let sc = await w.capturePage();
      fs.writeFileSync(p.join(SHOTS, 'shortcuts-full.png'), sc.toPNG());
      const scScale = sc.getSize().width / 1400;
      const sr = report.shortcut.dialogRect;
      sc = sc.crop({
        x: Math.round(Math.max(0, sr.x * scScale)),
        y: Math.round(Math.max(0, sr.y * scScale)),
        width: Math.round(Math.min(sc.getSize().width - Math.max(0, sr.x * scScale), sr.w * scScale)),
        height: Math.round(Math.min(sc.getSize().height - Math.max(0, sr.y * scScale), sr.h * scScale))
      });
      fs.writeFileSync(p.join(SHOTS, 'shortcuts-dialog.png'), sc.toPNG());
      report.shortcutsClosed = await js(`
        (() => { closeShortcutsDialog(); return document.getElementById('shortcuts-overlay').style.display; })()
      `);
    } catch (err) {
      report.error = err && err.message;
    }
    console.log('REPORT ' + JSON.stringify(report, null, 2));
    app.exit(0);
  });
});

app.on('window-all-closed', () => app.quit());
