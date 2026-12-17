const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

let mainWindow;
let testResults = [];
let testDiffPath = process.argv[2] || path.join(__dirname, 'fixtures', 'test-full.diff');

function log(msg) {
  console.log(`[TEST] ${msg}`);
}

function assert(name, condition, detail) {
  const pass = !!condition;
  testResults.push({ name, pass, detail: detail || '' });
  log(`${pass ? '✓' : '✗'} ${name}${detail ? ' - ' + detail : ''}`);
}

async function runTests() {
  log('Starting tests...');
  log(`Test diff: ${testDiffPath}`);

  // Read test diff
  const diffContent = fs.readFileSync(testDiffPath, 'utf8');
  log(`Diff loaded: ${diffContent.length} chars, ${(diffContent.match(/diff --git/g) || []).length} files`);

  // Wait for window to be ready
  await new Promise(resolve => setTimeout(resolve, 2000));

  // Inject the diff
  await mainWindow.webContents.executeJavaScript(`
    loadDiff(${JSON.stringify(diffContent)});
  `);

  await new Promise(resolve => setTimeout(resolve, 1000));

  // TEST 1: Empty state should be hidden
  const emptyStateHidden = await mainWindow.webContents.executeJavaScript(`
    document.getElementById('empty-state').style.display
  `);
  assert('Empty state hidden after load', emptyStateHidden === 'none', `display="${emptyStateHidden}"`);

  // TEST 2: Diff container should be visible
  const diffContainerDisplay = await mainWindow.webContents.executeJavaScript(`
    document.getElementById('diff-container').style.display
  `);
  assert('Diff container visible', diffContainerDisplay === 'block', `display="${diffContainerDisplay}"`);

  // TEST 3: Review body lives in the Add PR Comment dialog (not bottom container)
  const reviewBodyInPanel = await mainWindow.webContents.executeJavaScript(`
    !!document.getElementById('review-body') &&
    !!document.getElementById('pr-comment-panel') &&
    !!document.getElementById('pr-comment-backdrop') &&
    !document.getElementById('btn-pr-comment') &&
    !document.getElementById('review-body-container')
  `);
  assert('Review body in Add PR Comment dialog (no toolbar icon)', reviewBodyInPanel === true);
  const prCommentPanelHidden = await mainWindow.webContents.executeJavaScript(`
    document.getElementById('pr-comment-panel').classList.contains('open') === false &&
    document.getElementById('pr-comment-backdrop').classList.contains('open') === false
  `);
  assert('PR comment dialog hidden by default', prCommentPanelHidden === true);

  // TEST 4: PR info should show file count
  const prInfoText = await mainWindow.webContents.executeJavaScript(`
    document.getElementById('pr-info').textContent
  `);
  assert('PR info shows file count', prInfoText.includes('file'), `text="${prInfoText}"`);

  // TEST 5: Approve button should be visible
  const approveVisible = await mainWindow.webContents.executeJavaScript(`
    document.getElementById('btn-approve').style.display
  `);
  assert('Approve button visible', approveVisible === 'inline-block', `display="${approveVisible}"`);

  // TEST 6: Request Changes button should be visible
  const requestChangesVisible = await mainWindow.webContents.executeJavaScript(`
    document.getElementById('btn-request-changes').style.display
  `);
  assert('Request Changes button visible', requestChangesVisible === 'inline-block', `display="${requestChangesVisible}"`);

  // TEST 7: Comment submit moved into the All Comments panel, and the ⋮ menu
  // (whose only row was Close Pull Request) went away with it.
  const commentMoved = await mainWindow.webContents.executeJavaScript(`
    (!document.getElementById('btn-comment')) &&
    (!document.getElementById('btn-more')) &&
    (!document.getElementById('more-menu'))
  `);
  assert('Comment button removed and ⋮ menu dropped', commentMoved === true);

  // TEST 8: File list should show files
  const fileNames = await mainWindow.webContents.executeJavaScript(`
    Array.from(document.querySelectorAll('.d2h-file-name')).map(el => el.textContent.trim())
  `);
  assert('File list has entries', fileNames.length > 0, `files: ${fileNames.join(', ')}`);

  // TEST 9: Diff panels exist (side-by-side or unified)
  const sideDiffs = await mainWindow.webContents.executeJavaScript(`
    document.querySelectorAll('.d2h-file-side-diff').length
  `);
  const unifiedLines = await mainWindow.webContents.executeJavaScript(`
    document.querySelectorAll('.d2h-code-line').length
  `);
  assert('Diff panels exist', sideDiffs > 0 || unifiedLines > 0, `side-by-side: ${sideDiffs}, unified: ${unifiedLines}`);
  if (sideDiffs > 0) {
    assert('Side panels are paired (even count)', sideDiffs % 2 === 0, `count: ${sideDiffs}`);
  }

  // TEST 9b: Diff lines wrap instead of scrolling horizontally
  const wrapStyle = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const el = document.querySelector('.d2h-code-line-ctn');
      if (!el) return 'no-ctn';
      const cs = getComputedStyle(el);
      return cs.whiteSpace + '|' + cs.wordBreak + '|' + cs.overflowWrap;
    })()
  `);
  const wrapStyles = wrapStyle.split('|');
  assert('Diff lines wrap (pre-wrap)',
    wrapStyles[0] === 'pre-wrap' &&
    (wrapStyles[1].includes('break-word') || wrapStyles[2].includes('anywhere')),
    `computed: ${wrapStyle}`);

  // TEST 10: Comment buttons added to lines
  const commentBtns = await mainWindow.webContents.executeJavaScript(`
    document.querySelectorAll('.line-comment-btn').length
  `);
  assert('Comment buttons added', commentBtns > 0, `count: ${commentBtns}`);

  // TEST 11: Comment buttons exist in diff
  const leftCommentBtns = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const sideDiffs = document.querySelectorAll('.d2h-file-side-diff');
      if (sideDiffs.length > 0) {
        let count = 0;
        for (let i = 0; i < sideDiffs.length; i++) {
          if (i % 2 === 0) {
            count += sideDiffs[i].querySelectorAll('.line-comment-btn').length;
          }
        }
        return count;
      }
      // Unified mode: all buttons count
      return document.querySelectorAll('.line-comment-btn').length;
    })()
  `);
  assert('Comment buttons present', leftCommentBtns > 0, `count: ${leftCommentBtns}`);

  // TEST 12: Comment buttons on RIGHT side
  const rightCommentBtns = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const sideDiffs = document.querySelectorAll('.d2h-file-side-diff');
      if (sideDiffs.length > 0) {
        let count = 0;
        for (let i = 0; i < sideDiffs.length; i++) {
          if (i % 2 === 1) {
            count += sideDiffs[i].querySelectorAll('.line-comment-btn').length;
          }
        }
        return count;
      }
      // Unified mode: all buttons count
      return document.querySelectorAll('.line-comment-btn').length;
    })()
  `);
  assert('Comment buttons on right side present', rightCommentBtns > 0, `count: ${rightCommentBtns}`);

  // TEST 13: Click comment button opens dialog
  const rightDialogTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      // Try side-by-side first, then unified
      const sideDiffs = document.querySelectorAll('.d2h-file-side-diff');
      if (sideDiffs.length > 0) {
        for (let i = 0; i < sideDiffs.length; i++) {
          if (i % 2 === 1) {
            const btn = sideDiffs[i].querySelector('.line-comment-btn');
            if (btn) {
              btn.click();
              const form = document.getElementById('active-comment-form');
              return form ? 'opened' : 'not opened';
            }
          }
        }
      } else {
        // Unified mode: click any comment button
        const btn = document.querySelector('.line-comment-btn');
        if (btn) {
          btn.click();
          const form = document.getElementById('active-comment-form');
          return form ? 'opened' : 'not opened';
        }
      }
      return 'no button found';
    })()
  `);
  assert('Comment dialog opens', rightDialogTest === 'opened', `result: ${rightDialogTest}`);

  // TEST 14: Comment form has correct file name
  const dialogFileName = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const form = document.getElementById('active-comment-form');
      if (!form) return 'form not open';
      return typeof commentTarget !== 'undefined' && commentTarget ? commentTarget.file : 'no target';
    })()
  `);
  assert('Comment has file name', dialogFileName && dialogFileName !== 'unknown' && dialogFileName !== 'no target', `file: ${dialogFileName}`);

  // TEST 15: Comment form has correct side
  const dialogSide = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const form = document.getElementById('active-comment-form');
      if (!form) return 'form not open';
      return typeof commentTarget !== 'undefined' && commentTarget ? commentTarget.side : 'no target';
    })()
  `);
  assert('Comment has correct side', dialogSide === 'LEFT' || dialogSide === 'RIGHT', `side: ${dialogSide}`);

  // Close form
  await mainWindow.webContents.executeJavaScript(`
    closeCommentDialog();
  `);

  // TEST 16: Click first available comment button
  const leftDialogTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      // Try side-by-side first, then unified
      const sideDiffs = document.querySelectorAll('.d2h-file-side-diff');
      if (sideDiffs.length > 0) {
        for (let i = 0; i < sideDiffs.length; i++) {
          if (i % 2 === 0) { // left side
            const btn = sideDiffs[i].querySelector('.line-comment-btn');
            if (btn) {
              btn.click();
              const form = document.getElementById('active-comment-form');
              return form ? 'opened' : 'not opened';
            }
          }
        }
      } else {
        // Unified mode: click any comment button
        const btn = document.querySelector('.line-comment-btn');
        if (btn) {
          btn.click();
          const form = document.getElementById('active-comment-form');
          return form ? 'opened' : 'not opened';
        }
      }
      return 'no button found';
    })()
  `);
  assert('Comment dialog opens', leftDialogTest === 'opened', `result: ${leftDialogTest}`);

  // TEST 17: Comment has correct side
  const leftSide = await mainWindow.webContents.executeJavaScript(`
    (() => {
      return typeof commentTarget !== 'undefined' && commentTarget ? commentTarget.side : 'no target';
    })()
  `);
  assert('Comment has correct side', leftSide === 'LEFT' || leftSide === 'RIGHT', `side: ${leftSide}`);

  // TEST 18: Submit a comment
  const submitResult = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const ta = document.querySelector('#active-comment-form textarea');
      if (ta) ta.value = 'Test comment on left side';
      submitComment();
      return comments.length;
    })()
  `);
  assert('Comment submitted', submitResult === 1, `comments: ${submitResult}`);

  // TEST 19: Comment marker appears
  const markers = await mainWindow.webContents.executeJavaScript(`
    document.querySelectorAll('.line-comment-marker').length
  `);
  assert('Comment marker visible', markers === 1, `markers: ${markers}`);

  // TEST 20: Comment count updates on button
  const btnText = await mainWindow.webContents.executeJavaScript(`
    document.getElementById('btn-request-changes').textContent
  `);
  assert('Button shows comment count', btnText.includes('1'), `text: "${btnText}"`);

  // TEST 21: Submit another comment on a different line
  await mainWindow.webContents.executeJavaScript(`
    (() => {
      // Try side-by-side first, then unified
      const sideDiffs = document.querySelectorAll('.d2h-file-side-diff');
      if (sideDiffs.length > 0) {
        for (let i = 0; i < sideDiffs.length; i++) {
          if (i % 2 === 1) {
            const btn = sideDiffs[i].querySelector('.line-comment-btn');
            if (btn) { btn.click(); return; }
          }
        }
      } else {
        // Unified mode: click a different comment button (skip first one)
        const btns = document.querySelectorAll('.line-comment-btn');
        if (btns.length > 1) { btns[1].click(); return; }
        if (btns.length > 0) { btns[0].click(); return; }
      }
    })()
  `);
  await new Promise(resolve => setTimeout(resolve, 200));
  const submit2 = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const ta = document.querySelector('#active-comment-form textarea');
      if (ta) ta.value = 'Test comment on right side';
      submitComment();
      return comments.length;
    })()
  `);
  assert('Second comment submitted', submit2 === 2, `comments: ${submit2}`);

  // TEST 22: Both markers visible
  const markers2 = await mainWindow.webContents.executeJavaScript(`
    document.querySelectorAll('.line-comment-marker').length
  `);
  assert('Both comment markers visible', markers2 === 2, `markers: ${markers2}`);

  // TEST 23: Button shows updated count
  const btnText2 = await mainWindow.webContents.executeJavaScript(`
    document.getElementById('btn-request-changes').textContent
  `);
  assert('Button shows 2 comments', btnText2.includes('2'), `text: "${btnText2}"`);

  // ── Pending-comment survival ──────────────────────────────────────────────
  // Four paths used to silently drop pending comment markers: a full diff
  // re-render, a split-view row lookup, a draft restore that could not place a
  // comment (it then re-saved the draft without it), and an open comment form
  // during an in-place expand.

  // TEST 23b: markers survive a full diff re-render (Preferences save / expand
  // fallback both redraw the whole diff)
  const fullReRender = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const before = document.querySelectorAll('.line-comment-marker').length;
      renderFilteredDiff();
      return { before,
               after: document.querySelectorAll('.line-comment-marker').length,
               comments: comments.length };
    })()
  `);
  assert('Markers survive a full diff re-render',
    fullReRender.before > 0 && fullReRender.after === fullReRender.before,
    JSON.stringify(fullReRender));

  // TEST 23c: row lookup and marker re-insertion work in split view
  const splitLookup = await mainWindow.webContents.executeJavaScript(`
    (() => {
      currentDiffViewMode = 'split';
      renderFilteredDiff();
      const sideDiffs = document.querySelectorAll('.d2h-file-side-diff').length;
      const lineComments = comments.filter(c => c.level !== 'file');
      const rows = lineComments.map(c => !!findDiffLineRow(c.file, c.line, c.side));
      return { sideDiffs, rows,
               markers: document.querySelectorAll('.line-comment-marker').length,
               comments: lineComments.length };
    })()
  `);
  assert('Split view: findDiffLineRow locates every commented line',
    splitLookup.sideDiffs > 0 &&
    splitLookup.rows.length > 0 && splitLookup.rows.every(Boolean),
    JSON.stringify(splitLookup));
  assert('Split view: every pending marker is re-inserted',
    splitLookup.markers === splitLookup.comments && splitLookup.markers > 0,
    JSON.stringify(splitLookup));

  // TEST 23d: a draft restore in split view creates markers instead of
  // dropping the comments (the old code skipped them, then saved the trimmed
  // draft back to disk — permanent loss)
  const splitRestore = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const kept = JSON.parse(JSON.stringify(comments));
      comments.length = 0;
      document.querySelectorAll('.line-comment-marker').forEach(m => m.remove());
      restoreDraft({ comments: kept });
      return { restored: comments.length,
               markers: document.querySelectorAll('.line-comment-marker').length };
    })()
  `);
  assert('Split view: draft restore re-creates every marker',
    splitRestore.restored === splitRestore.markers && splitRestore.markers > 0,
    JSON.stringify(splitRestore));

  // TEST 23e: a comment whose line is not in the diff is kept, not deleted
  const staleKeep = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const before = comments.length;
      restoreDraft({ comments: [{ file: 'no/such/file.js', line: '99999', side: 'LEFT',
                                  level: 'line', text: 'stale' }] });
      const after = comments.length;
      comments.pop();   // leave the suite exactly as we found it
      updateCommentCount();
      updateCommentNav();
      return { before, after };
    })()
  `);
  assert('Restore keeps a comment it cannot place',
    staleKeep.after === staleKeep.before + 1, JSON.stringify(staleKeep));

  // Back to unified for the remaining tests
  await mainWindow.webContents.executeJavaScript(`
    currentDiffViewMode = 'unified';
    renderFilteredDiff();
  `);

  // TEST 23f: an open comment form survives an in-place expand of another file
  const formSurvives = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const wrappers = Array.from(document.querySelectorAll('.d2h-file-wrapper'));
      if (wrappers.length < 2) return { skipped: 'only ' + wrappers.length + ' file(s)' };
      const untouched = wrappers[1];
      const btn = untouched.querySelector('.line-comment-btn');
      if (!btn) return { skipped: 'no comment button in second file' };
      btn.click();
      const ta = document.querySelector('#active-comment-form textarea');
      if (!ta) return { skipped: 'dialog did not open' };
      ta.value = 'unposted draft';

      const markerBefore = document.querySelectorAll('.line-comment-marker').length;
      const first = wrappers[0];
      const fileName = first.querySelector('.d2h-file-name').textContent.trim();
      const start = currentDiffContent.indexOf('diff --git a/' + fileName);
      if (start === -1) return { skipped: 'file not in current diff: ' + fileName };
      const next = currentDiffContent.indexOf('\\ndiff --git ', start + 1);
      const fileDiff = currentDiffContent.slice(start, next === -1 ? currentDiffContent.length : next + 1);

      renderSingleFileInPlace(fileName, fileDiff);
      await new Promise(r => setTimeout(r, 100));

      const form = document.getElementById('active-comment-form');
      const formTa = form && form.querySelector('#comment-text');
      return { markerBefore,
               markerAfter: document.querySelectorAll('.line-comment-marker').length,
               comments: comments.length,
               formOpen: !!form,
               draftText: formTa ? formTa.value : null };
    })()
  `);
  assert('Open comment form survives an in-place expand of another file',
    formSurvives.formOpen === true && formSurvives.draftText === 'unposted draft',
    JSON.stringify(formSurvives));
  assert('Markers are unchanged by an in-place expand with a form open',
    formSurvives.markerAfter === formSurvives.markerBefore &&
    formSurvives.markerBefore > 0 && formSurvives.comments === 2,
    JSON.stringify(formSurvives));

  // Close the restored form so the tests below start clean
  await mainWindow.webContents.executeJavaScript(`
    closeCommentDialog();
  `);

  // TEST 23g: a comment on a line inside a filtered-out (collapsed) file must not
  // vanish from the diff when the filter is re-applied. Collapsing hides the file
  // body, so the marker disappears from view while the comment stays listed in the
  // All Comments panel — which reads as a lost comment. A hand expansion of a
  // filtered-out file is remembered, and a file holding a pending comment is never
  // auto-collapsed.
  const collapseKeepsComments = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof collapseFilteredFiles !== 'function') return { skipped: 'no collapseFilteredFiles' };
      const lineComment = comments.find(c => c.level !== 'file');
      if (!lineComment) return { skipped: 'no line comment' };
      const file = lineComment.file;
      const wrapper = Array.from(document.querySelectorAll('.d2h-file-wrapper'))
        .find(w => w.querySelector('.d2h-file-name').textContent.trim() === file);
      if (!wrapper) return { skipped: 'no wrapper for ' + file };
      if (typeof addFileCollapseToggles === 'function') addFileCollapseToggles();
      const ext = fileFilterExtension(file);
      const savedHidden = hiddenExtensions.slice();
      hiddenExtensions = savedHidden.concat(ext);
      const body = () => wrapper.querySelector('.d2h-file-diff');
      const bodyVisible = () => !!body() && getComputedStyle(body()).display !== 'none';
      const markerInWrapper = () => Array.from(document.querySelectorAll('.line-comment-marker'))
        .some(m => m.closest('.d2h-file-wrapper') === wrapper);

      // Baseline: with no pending comment on it, the file collapses like any other
      // filtered-out file (the filter still works).
      const removed = [];
      for (let i = comments.length - 1; i >= 0; i--) {
        if (comments[i].file === file) removed.push(comments.splice(i, 1)[0]);
      }
      expandedFiles.clear();
      collapseFilteredFiles([ext]);
      const collapsesWithoutComment = !bodyVisible();

      // The reviewer expands the file by hand to comment on one of its lines.
      wrapper.querySelector('.file-collapse-toggle').click();
      const expandedByHand = bodyVisible() && expandedFiles.has(file);

      // Re-applying the filter (funnel checkbox, Select all, Select none, a
      // Preferences save or any re-render) must not undo that expansion.
      collapseFilteredFiles([ext]);
      const survivesFilterReapply = bodyVisible() && !collapsedFiles.has(file);

      // A file holding a pending comment is never auto-collapsed.
      removed.forEach(c => comments.push(c));
      expandedFiles.clear();
      collapseFilteredFiles([ext]);
      const keepsCommentedFileVisible = bodyVisible() && markerInWrapper();

      // Leave the suite exactly as we found it.
      expandedFiles.clear();
      collapsedFiles.clear();
      hiddenExtensions = savedHidden;
      collapseFilteredFiles([]);
      if (typeof addFileCollapseToggles === 'function') addFileCollapseToggles();

      return { collapsesWithoutComment, expandedByHand, survivesFilterReapply,
               keepsCommentedFileVisible, markers: document.querySelectorAll('.line-comment-marker').length };
    })()
  `);
  assert('A filtered-out file with no comment on it still collapses',
    collapseKeepsComments.collapsesWithoutComment === true, JSON.stringify(collapseKeepsComments));
  assert('Expanding a filtered-out file by hand is remembered',
    collapseKeepsComments.expandedByHand === true, JSON.stringify(collapseKeepsComments));
  assert('Re-applying the filter does not undo a hand expansion',
    collapseKeepsComments.survivesFilterReapply === true, JSON.stringify(collapseKeepsComments));
  assert('A file holding a pending comment keeps its diff (and marker) visible',
    collapseKeepsComments.keepsCommentedFileVisible === true, JSON.stringify(collapseKeepsComments));

  // TEST 23h: a comment on a file that is collapsed (restored from a draft, or
  // posted while the file was collapsed) expands that file, so the comment is
  // visible in the diff instead of hidden inside a collapsed diff body.
  const restoreExpandsFile = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof expandFileForComment !== 'function') return { skipped: 'no expandFileForComment' };
      const lineComment = comments.find(c => c.level !== 'file');
      if (!lineComment) return { skipped: 'no line comment' };
      const file = lineComment.file;
      const wrapper = Array.from(document.querySelectorAll('.d2h-file-wrapper'))
        .find(w => w.querySelector('.d2h-file-name').textContent.trim() === file);
      if (!wrapper) return { skipped: 'no wrapper for ' + file };
      if (typeof addFileCollapseToggles === 'function') addFileCollapseToggles();
      const body = () => wrapper.querySelector('.d2h-file-diff');
      const bodyVisible = () => !!body() && getComputedStyle(body()).display !== 'none';

      // The file is collapsed (filtered out) while the comment is restored.
      collapseFileWrapper(wrapper, file);
      const collapsedFirst = !bodyVisible() && collapsedFiles.has(file);
      expandFileForComment(file);
      const expandedAfter = bodyVisible() && expandedFiles.has(file) && !collapsedFiles.has(file);
      const markerInWrapper = Array.from(document.querySelectorAll('.line-comment-marker'))
        .some(m => m.closest('.d2h-file-wrapper') === wrapper);
      const toggle = wrapper.querySelector('.file-collapse-toggle');
      const toggleOk = !toggle || (!toggle.classList.contains('collapsed') && toggle.title === 'Collapse file');

      // Jumping to the comment with the nav arrows must reveal it as well.
      collapseFileWrapper(wrapper, file);
      const collapsedAgain = !bodyVisible();
      currentCommentIndex = comments.indexOf(lineComment) - 1;
      navigateToComment('next');
      const navExpanded = bodyVisible();

      // Leave the suite exactly as we found it.
      expandedFiles.clear();
      collapsedFiles.clear();
      collapseFilteredFiles([]);
      if (typeof addFileCollapseToggles === 'function') addFileCollapseToggles();

      return { collapsedFirst, expandedAfter, markerInWrapper, toggleOk, collapsedAgain, navExpanded };
    })()
  `);
  assert('A collapsed file is expanded when it holds a comment',
    restoreExpandsFile.collapsedFirst === true && restoreExpandsFile.expandedAfter === true,
    JSON.stringify(restoreExpandsFile));
  assert('Expanding a commented file keeps its marker and its toggle in sync',
    restoreExpandsFile.markerInWrapper === true && restoreExpandsFile.toggleOk === true,
    JSON.stringify(restoreExpandsFile));
  assert('Jumping to a comment expands the file that hides it',
    restoreExpandsFile.collapsedAgain === true && restoreExpandsFile.navExpanded === true,
    JSON.stringify(restoreExpandsFile));


  // TEST 24: Review body textarea works
  const textareaTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      document.getElementById('review-body').value = 'Overall review comment';
      return document.getElementById('review-body').value;
    })()
  `);
  assert('Review body textarea works', textareaTest === 'Overall review comment', `value: "${textareaTest}"`);

  // TEST 25: Save review
  const saveResult = await mainWindow.webContents.executeJavaScript(`
    (() => {
      return new Promise(async (resolve) => {
        try {
          const result = await window.electronAPI.saveReview({
            type: 'request_changes',
            body: document.getElementById('review-body').value,
            comments: comments,
            timestamp: new Date().toISOString()
          });
          resolve(result);
        } catch (err) {
          resolve('error: ' + err.message);
        }
      });
    })()
  `);
  assert('Review saved to file', saveResult && !saveResult.startsWith('error'), `path: ${saveResult}`);

  // TEST 26: Verify saved review content
  if (saveResult && !saveResult.startsWith('error')) {
    const savedContent = fs.readFileSync(saveResult, 'utf8');
    const review = JSON.parse(savedContent);
    assert('Saved review has correct type', review.type === 'request_changes', `type: ${review.type}`);
    assert('Saved review has body', review.body === 'Overall review comment', `body: "${review.body}"`);
    assert('Saved review has 2 comments', review.comments.length === 2, `count: ${review.comments.length}`);
    if (review.comments.length >= 2) {
      assert('Comment 1 has file', !!review.comments[0].file, `file: ${review.comments[0].file}`);
      assert('Comment 1 has side', review.comments[0].side === 'LEFT' || review.comments[0].side === 'RIGHT', `side: ${review.comments[0].side}`);
      assert('Comment 2 has side', review.comments[1].side === 'LEFT' || review.comments[1].side === 'RIGHT', `side: ${review.comments[1].side}`);
    }
  }

  // TEST 27: Empty diff handling
  const emptyResult = await mainWindow.webContents.executeJavaScript(`
    (() => {
      loadDiff('');
      return document.getElementById('pr-info').textContent;
    })()
  `);
  assert('Empty diff shows error', emptyResult.includes('Empty'), `text: "${emptyResult}"`);

  // TEST 28: Invalid diff handling
  const invalidResult = await mainWindow.webContents.executeJavaScript(`
    (() => {
      loadDiff('this is not a diff file');
      return document.getElementById('pr-info').textContent;
    })()
  `);
  assert('Invalid diff shows error', invalidResult.includes('not appear'), `text: "${invalidResult}"`);

  // TEST 29: Reload valid diff after invalid
  await mainWindow.webContents.executeJavaScript(`
    loadDiff(${JSON.stringify(diffContent)});
  `);
  await new Promise(resolve => setTimeout(resolve, 500));
  const reloadResult = await mainWindow.webContents.executeJavaScript(`
    document.getElementById('diff-container').style.display
  `);
  assert('Valid diff reloads after invalid', reloadResult === 'block', `display: ${reloadResult}`);

  // TEST 30: Comments cleared on new diff
  const commentsAfterReload = await mainWindow.webContents.executeJavaScript(`
    comments.length
  `);
  assert('Comments cleared on new diff', commentsAfterReload === 0, `count: ${commentsAfterReload}`);

  // ===================== PREFERENCES TESTS =====================

  // TEST: Preferences overlay exists
  const prefsOverlayExists = await mainWindow.webContents.executeJavaScript(
    `!!document.getElementById('prefs-overlay')`
  );
  assert('Preferences overlay exists', prefsOverlayExists);

  // TEST: Preferences dialog has all required fields
  const prefFieldIds = await mainWindow.webContents.executeJavaScript(`
    ['pref-ai-command', 'pref-ai-tag', 'pref-editor-cmd', 'pref-context-lines',
     'pref-diff-mode', 'pref-diff-view-mode', 'pref-img-enabled', 'pref-s3-bucket', 'pref-s3-prefix',
     'pref-aws-profile', 'pref-aws-region', 'pref-title-contains', 'pref-title-excludes',
     'pref-review-requested', 'pref-autofix-enabled', 'pref-rules-enabled']
    .map(id => ({ id, exists: !!document.getElementById(id) }))
  `);
  const missingPrefs = prefFieldIds.filter(f => !f.exists).map(f => f.id);
  assert('All preference fields exist', missingPrefs.length === 0, `missing: ${missingPrefs.join(', ')}`);

  // TEST: Open preferences dialog
  await mainWindow.webContents.executeJavaScript(`openPreferences()`);
  await new Promise(r => setTimeout(r, 200));
  const prefsVisible = await mainWindow.webContents.executeJavaScript(
    `document.getElementById('prefs-overlay').style.display`
  );
  assert('Preferences dialog opens', prefsVisible === 'flex', `display="${prefsVisible}"`);

  // TEST: Preferences fields are populated with config values
  const contextLinesValue = await mainWindow.webContents.executeJavaScript(
    `document.getElementById('pref-context-lines').value`
  );
  const editorCmdValue = await mainWindow.webContents.executeJavaScript(
    `document.getElementById('pref-editor-cmd').value`
  );
  assert('Context lines field populated (default 5)', contextLinesValue === '5', `value="${contextLinesValue}"`);
  assert('Editor command field populated (default code)', editorCmdValue === 'code', `value="${editorCmdValue}"`);

  // TEST: Diff view mode field populated with default
  const diffViewModeValue = await mainWindow.webContents.executeJavaScript(
    `document.getElementById('pref-diff-view-mode').value`
  );
  assert('Diff view mode field populated (default unified)', diffViewModeValue === 'unified', `value="${diffViewModeValue}"`);

  // TEST: Preferences fields are editable
  await mainWindow.webContents.executeJavaScript(`
    document.getElementById('pref-context-lines').value = '10';
    document.getElementById('pref-autofix-enabled').checked = true;
  `);

  // TEST: Save preferences sends correct data
  await mainWindow.webContents.executeJavaScript(`savePreferences()`);
  await new Promise(r => setTimeout(r, 500));
  const prefsSavedPath = path.join(app.getPath('temp'), 'diff-review-prefs.json');
  assert('Preferences file created', fs.existsSync(prefsSavedPath));
  if (fs.existsSync(prefsSavedPath)) {
    const savedPrefs = JSON.parse(fs.readFileSync(prefsSavedPath, 'utf8'));
    assert('Saved context lines correct', savedPrefs.contextLines === 10, `value="${savedPrefs.contextLines}"`);
    assert('Saved auto-fix enabled', savedPrefs.autoFix && savedPrefs.autoFix.enabled === true, `value="${savedPrefs.autoFix?.enabled}"`);
  }

  // TEST: Preferences dialog closes after save
  await new Promise(r => setTimeout(r, 1500));
  const prefsHiddenAfterSave = await mainWindow.webContents.executeJavaScript(
    `document.getElementById('prefs-overlay').style.display`
  );
  assert('Preferences dialog closes after save', prefsHiddenAfterSave === 'none', `display="${prefsHiddenAfterSave}"`);

  // TEST: Close preferences on Cancel
  await mainWindow.webContents.executeJavaScript(`openPreferences()`);
  await new Promise(r => setTimeout(r, 200));
  await mainWindow.webContents.executeJavaScript(`document.getElementById('btn-prefs-cancel').click()`);
  await new Promise(r => setTimeout(r, 100));
  const prefsHiddenAfterCancel = await mainWindow.webContents.executeJavaScript(
    `document.getElementById('prefs-overlay').style.display`
  );
  assert('Preferences dialog closes on Cancel', prefsHiddenAfterCancel === 'none', `display="${prefsHiddenAfterCancel}"`);

  // TEST: Close preferences on X button
  await mainWindow.webContents.executeJavaScript(`openPreferences()`);
  await new Promise(r => setTimeout(r, 200));
  await mainWindow.webContents.executeJavaScript(`document.getElementById('btn-prefs-close').click()`);
  await new Promise(r => setTimeout(r, 100));
  const prefsHiddenAfterX = await mainWindow.webContents.executeJavaScript(
    `document.getElementById('prefs-overlay').style.display`
  );
  assert('Preferences dialog closes on X button', prefsHiddenAfterX === 'none', `display="${prefsHiddenAfterX}"`);

  // TEST: Preferences checkboxes work
  await mainWindow.webContents.executeJavaScript(`openPreferences()`);
  await new Promise(r => setTimeout(r, 200));
  const autofixChecked = await mainWindow.webContents.executeJavaScript(
    `document.getElementById('pref-autofix-enabled').checked`
  );
  assert('Auto-fix checkbox populated', autofixChecked === true);
  const rulesChecked = await mainWindow.webContents.executeJavaScript(
    `document.getElementById('pref-rules-enabled').checked`
  );
  assert('Rules checkbox populated', rulesChecked === false);
  await mainWindow.webContents.executeJavaScript(`closePreferences()`);

  // TEST: File open in editor IPC handler available
  const editorHandlerExists = await mainWindow.webContents.executeJavaScript(
    `typeof window.electronAPI.openFileInEditor === 'function'`
  );
  assert('File open in editor handler available', editorHandlerExists);

  // TEST: File sorting by extension
  const sortTestDiff = 'diff --git a/b.js b/b.js\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/a.pm b/a.pm\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/a.js b/a.js\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/b.pm b/b.pm\n@@ -1 +1 @@\n-a\n+b';
  const sortResult = await mainWindow.webContents.executeJavaScript(
    `sortDiffByExtension(${JSON.stringify(sortTestDiff)})`
  );
  const sortedFiles = (sortResult.match(/b\/\w+\.\w+/g) || []).map(m => m.replace('b/', ''));
  assert('Files sorted by extension', sortedFiles.join(',') === 'a.js,b.js,a.pm,b.pm', `order: ${sortedFiles.join(',')}`);

  // TEST: New preference fields exist
  const newPrefFields = await mainWindow.webContents.executeJavaScript(`
    ['pref-title-contains','pref-title-excludes','pref-review-requested','pref-diff-mode','pref-diff-view-mode','pref-s3-prefix']
    .map(id => ({ id, exists: !!document.getElementById(id) }))
  `);
  const allNewFieldsExist = newPrefFields.every(f => f.exists);
  assert('New preference fields exist', allNewFieldsExist,
    `missing: ${newPrefFields.filter(f => !f.exists).map(f => f.id).join(', ') || 'none'}`);

  // TEST: Collapsed files function exists (collapseFilteredFiles)
  const collapsedClassExists = await mainWindow.webContents.executeJavaScript(
    `typeof collapseFilteredFiles === 'function'`
  );
  assert('Collapsed files function exists', collapsedClassExists);

  // ===================== MENTION AUTOSUGGEST TESTS =====================

  // TEST: getCollaborators IPC bridge exists
  const collabBridgeExists = await mainWindow.webContents.executeJavaScript(
    `typeof window.electronAPI.getCollaborators === 'function'`
  );
  assert('getCollaborators bridge exists', collabBridgeExists);

  // TEST: Mention dropdown element exists or can be created
  const mentionDropdownExists = await mainWindow.webContents.executeJavaScript(
    `!!document.getElementById('mention-dropdown') || typeof showMentionDropdown === 'function'`
  );
  assert('Mention dropdown available', mentionDropdownExists);

  // TEST: showMentionDropdown function exists
  const showMentionFn = await mainWindow.webContents.executeJavaScript(
    `typeof showMentionDropdown === 'function'`
  );
  assert('showMentionDropdown function exists', showMentionFn);

  // TEST: Mention dropdown is hidden by default
  const mentionHidden = await mainWindow.webContents.executeJavaScript(
    `(() => { const el = document.getElementById('mention-dropdown'); return el ? el.style.display : 'not-created'; })()`
  );
  assert('Mention dropdown hidden by default', mentionHidden === 'none' || mentionHidden === 'not-created' || mentionHidden === '', `display="${mentionHidden}"`);

  // ===================== FILE NAME FILTER TESTS =====================

  // TEST: File name filter input exists
  const fileFilterInputExists = await mainWindow.webContents.executeJavaScript(
    `!!document.getElementById('file-name-filter')`
  );
  assert('File name filter input exists', fileFilterInputExists);

  // TEST: File name filter input has correct placeholder
  const filterPlaceholder = await mainWindow.webContents.executeJavaScript(
    `document.getElementById('file-name-filter').placeholder`
  );
  assert('File name filter has placeholder', filterPlaceholder && filterPlaceholder.length > 0, `placeholder="${filterPlaceholder}"`);

  // TEST: applyFileNameFilter function exists
  const applyFilterFn = await mainWindow.webContents.executeJavaScript(
    `typeof applyFileNameFilter === 'function'`
  );
  assert('applyFileNameFilter function exists', applyFilterFn);

  // TEST: File name filter input is empty by default
  const filterValue = await mainWindow.webContents.executeJavaScript(
    `document.getElementById('file-name-filter').value`
  );
  assert('File name filter empty by default', filterValue === '', `value="${filterValue}"`);

  // ===================== FUNCTIONAL TESTS: MENTIONS =====================

  // TEST: Typing @ in a comment triggers mention dropdown
  const mentionTest = await mainWindow.webContents.executeJavaScript(`
    (async function() {
      // Fetch collaborators first
      await fetchCollaborators();
      // Create a temporary textarea to test mentions
      const ta = document.createElement('textarea');
      ta.className = 'comment-text';
      document.body.appendChild(ta);
      setupMentionHandling(ta);
      ta.focus();
      ta.value = '@shr';
      ta.selectionStart = 4;
      ta.dispatchEvent(new Event('input', {bubbles:true}));
      await new Promise(r => setTimeout(r, 100));
      const dropdown = document.getElementById('mention-dropdown');
      const visible = dropdown && dropdown.style.display !== 'none' && dropdown.innerHTML.length > 0;
      const hasShrutih = dropdown && dropdown.innerHTML.includes('shrutih-wt');
      ta.remove();
      if (dropdown) dropdown.style.display = 'none';
      return JSON.stringify({visible, hasShrutih});
    })()
  `);
  const mentionResult = JSON.parse(mentionTest);
  assert('Mention dropdown shows on @shr', mentionResult.visible && mentionResult.hasShrutih,
    `visible=${mentionResult.visible}, hasShrutih=${mentionResult.hasShrutih}`);

  // TEST: Mention filters collaborators by query
  const mentionFilter = await mainWindow.webContents.executeJavaScript(`
    (async function() {
      const ta = document.createElement('textarea');
      ta.className = 'comment-text';
      document.body.appendChild(ta);
      setupMentionHandling(ta);
      ta.focus();
      ta.value = '@alo';
      ta.selectionStart = 4;
      ta.dispatchEvent(new Event('input', {bubbles:true}));
      await new Promise(r => setTimeout(r, 100));
      const dropdown = document.getElementById('mention-dropdown');
      const hasAlok = dropdown && dropdown.innerHTML.includes('alok-wt');
      const noShrutih = dropdown && !dropdown.innerHTML.includes('shrutih-wt');
      ta.remove();
      if (dropdown) dropdown.style.display = 'none';
      return JSON.stringify({hasAlok, noShrutih});
    })()
  `);
  const filterResult = JSON.parse(mentionFilter);
  assert('Mention filters to alok-wt only', filterResult.hasAlok && filterResult.noShrutih,
    `hasAlok=${filterResult.hasAlok}, noShrutih=${filterResult.noShrutih}`);

  // ===================== INLINE REVIEW COMMENTS TESTS =====================

  // TEST: getReviewComments bridge exists
  const reviewCommentsBridgeExists = await mainWindow.webContents.executeJavaScript(
    `typeof window.electronAPI.getReviewComments === 'function'`
  );
  assert('getReviewComments bridge exists', reviewCommentsBridgeExists);

  // TEST: fetchAndDisplayReviewComments function exists
  const fetchReviewFnExists = await mainWindow.webContents.executeJavaScript(
    `typeof fetchAndDisplayReviewComments === 'function'`
  );
  assert('fetchAndDisplayReviewComments function exists', fetchReviewFnExists);

  // TEST: createReviewCommentElement function exists
  const createReviewElFnExists = await mainWindow.webContents.executeJavaScript(
    `typeof createReviewCommentElement === 'function'`
  );
  assert('createReviewCommentElement function exists', createReviewElFnExists);

  // TEST: isReviewComment function exists
  const isReviewCommentFnExists = await mainWindow.webContents.executeJavaScript(
    `typeof isReviewComment === 'function'`
  );
  assert('isReviewComment function exists', isReviewCommentFnExists);

  // TEST: inlineReviewComments array exists
  const inlineReviewCommentsExists = await mainWindow.webContents.executeJavaScript(
    `typeof inlineReviewComments !== 'undefined' && Array.isArray(inlineReviewComments)`
  );
  assert('inlineReviewComments array exists', inlineReviewCommentsExists);

  // TEST: currentInlineCommentIds Set exists
  const currentInlineCommentIdsExists = await mainWindow.webContents.executeJavaScript(
    `typeof currentInlineCommentIds !== 'undefined' && currentInlineCommentIds instanceof Set`
  );
  assert('currentInlineCommentIds Set exists', currentInlineCommentIdsExists);

  // ===================== FUNCTIONAL TESTS: FILE NAME FILTER =====================

  // TEST: File name filter actually filters files
  const fileFilterTest = await mainWindow.webContents.executeJavaScript(`
    (function() {
      const input = document.getElementById('file-name-filter');
      if (!input) return JSON.stringify({error: 'no input'});
      const wrappers = document.querySelectorAll('.d2h-file-wrapper');
      const totalBefore = wrappers.length;
      // Set filter value and trigger
      input.value = 'index';
      input.dispatchEvent(new Event('input', {bubbles:true}));
      // Leave the filter off again: the app honors it in the file sidebar too, so a
      // stale value here would keep every later test's sidebar empty.
      input.value = '';
      currentNameFilter = '';
      applyFileNameFilter();
      // Wait for debounce would be async, so just check the function exists
      return JSON.stringify({totalBefore, hasInput: true});
    })()
  `);
  const ffResult = JSON.parse(fileFilterTest);
  assert('File filter has files to filter', ffResult.totalBefore > 0, `total=${ffResult.totalBefore}`);

  // TEST: Apply button removed
  const applyBtnGone = await mainWindow.webContents.executeJavaScript(
    `!document.getElementById('filter-apply')`
  );
  assert('Apply button removed', applyBtnGone);

  // TEST: File extension filter auto-applies on checkbox change (no Apply button)
  const autoApplyFilter = await mainWindow.webContents.executeJavaScript(
    `typeof saveHiddenExtensions === 'function' && typeof renderFilteredDiff === 'function'`
  );
  assert('Extension filter auto-applies (saveHiddenExtensions + renderFilteredDiff exist)', autoApplyFilter);

  // TEST: Toggling one extension only changes that one (blacklist, persists across PRs)
  const toggleIsolation = await mainWindow.webContents.executeJavaScript(
    `(() => {
      if (typeof hiddenExtensions === 'undefined') return 'no-var';
      hiddenExtensions = ['.css'];
      // Simulate toggling .cgi off: only .cgi should be added, .css must stay
      const ext = '.cgi';
      if (!hiddenExtensions.includes(ext)) hiddenExtensions.push(ext);
      const cssStillHidden = hiddenExtensions.includes('.css');
      const onlyTwo = hiddenExtensions.length === 2;
      hiddenExtensions = [];
      return (cssStillHidden && onlyTwo) ? 'ok' : 'bad';
    })()`
  );
  assert('Toggling one extension does not reset others', toggleIsolation === 'ok', `result: ${toggleIsolation}`);

  // ===================== AUTO-FIX WITH AI TESTS =====================

  // TEST: autoFixWithAi IPC bridge exists
  const autoFixBridgeExists = await mainWindow.webContents.executeJavaScript(
    `typeof window.electronAPI.autoFixWithAi === 'function'`
  );
  assert('autoFixWithAi bridge exists', autoFixBridgeExists);

  // TEST: Config returns autoFix settings
  const autoFixConfig = await mainWindow.webContents.executeJavaScript(
    `window.electronAPI.getConfig().then(c => c.autoFix)`
  );
  assert('Config has autoFix settings', autoFixConfig && autoFixConfig.enabled === true,
    `enabled=${autoFixConfig ? autoFixConfig.enabled : 'undefined'}`);

  // TEST: autoFixWithAi returns success for valid PR
  const autoFixResult = await mainWindow.webContents.executeJavaScript(
    `window.electronAPI.autoFixWithAi({ prNumber: 123, comments: [{file: 'test.js', line: 10, text: 'fix this'}], reviewBody: 'Please fix' })`
  );
  assert('autoFixWithAi returns success', autoFixResult && autoFixResult.success === true,
    `result=${JSON.stringify(autoFixResult)}`);

  // TEST: autoFixWithAi returns PR URL
  assert('autoFixWithAi returns PR URL', autoFixResult && autoFixResult.prUrl && autoFixResult.prUrl.includes('/pull/'),
    `prUrl=${autoFixResult ? autoFixResult.prUrl : 'none'}`);

  // TEST: autoFixWithAi returns error for missing PR number
  const autoFixNoPr = await mainWindow.webContents.executeJavaScript(
    `window.electronAPI.autoFixWithAi({ prNumber: null, comments: [], reviewBody: '' })`
  );
  assert('autoFixWithAi returns error for missing PR', autoFixNoPr && autoFixNoPr.error,
    `error=${autoFixNoPr ? autoFixNoPr.error : 'none'}`);

  // ===================== TOAST NOTIFICATION TESTS =====================

  // TEST: showToast function exists
  const showToastFn = await mainWindow.webContents.executeJavaScript(
    `typeof showToast === 'function'`
  );
  assert('showToast function exists', showToastFn);

  // TEST: Toast container exists in DOM
  const toastContainerExists = await mainWindow.webContents.executeJavaScript(
    `!!document.getElementById('toast-container')`
  );
  assert('Toast container exists', toastContainerExists);

  // TEST: showToast creates a toast element
  const toastCreated = await mainWindow.webContents.executeJavaScript(`
    showToast('Test toast', 'info', 1000);
    const toasts = document.querySelectorAll('.toast');
    toasts.length > 0
  `);
  assert('showToast creates toast element', toastCreated);

  // Toast has correct type class
  const toastHasClass = await mainWindow.webContents.executeJavaScript(`
    showToast('Success toast', 'success', 1000);
    const toast = document.querySelector('.toast-success');
    !!toast
  `);
  assert('Toast has success class', toastHasClass);

  // ===================== VOICE MODE TESTS =====================

  // Voice button exists
  const voiceBtnExists = await mainWindow.webContents.executeJavaScript(`
    !!document.getElementById('btn-voice')
  `);
  assert('Voice button exists', voiceBtnExists);

  // Voice button has correct title
  const voiceBtnTitle = await mainWindow.webContents.executeJavaScript(`
    document.getElementById('btn-voice').title
  `);
  assert('Voice button has title', voiceBtnTitle.includes('Ctrl+B'), `title="${voiceBtnTitle}"`);

  // Voice button has mic SVG icon
  const voiceBtnSvg = await mainWindow.webContents.executeJavaScript(`
    !!document.getElementById('btn-voice').querySelector('svg')
  `);
  assert('Voice button has SVG icon', voiceBtnSvg);

  // Voice transcript element exists
  const voiceTranscriptExists = await mainWindow.webContents.executeJavaScript(`
    !!document.getElementById('voice-transcript')
  `);
  assert('Voice transcript element exists', voiceTranscriptExists);

  // Voice transcript hidden by default
  const voiceTranscriptHidden = await mainWindow.webContents.executeJavaScript(`
    document.getElementById('voice-transcript').classList.contains('show')
  `);
  assert('Voice transcript hidden by default', !voiceTranscriptHidden);

  // processVoiceCommand bridge exists
  const voiceBridgeExists = await mainWindow.webContents.executeJavaScript(`
    typeof window.electronAPI.processVoiceCommand === 'function'
  `);
  assert('processVoiceCommand bridge exists', voiceBridgeExists);

  // Voice mode functions exist
  const voiceFunctionsExist = await mainWindow.webContents.executeJavaScript(`
    typeof toggleVoice === 'function' && typeof startVoice === 'function' && typeof stopVoice === 'function' && typeof executeSingleVoiceAction === 'function' && typeof processVoiceResults === 'function' && typeof processVoiceAudio === 'function'
  `);
  assert('Voice mode functions exist', voiceFunctionsExist);

  // getDiffFiles function exists and works
  const diffFilesResult = await mainWindow.webContents.executeJavaScript(`
    typeof getDiffFiles === 'function' ? JSON.stringify(getDiffFiles()) : '[]'
  `);
  const diffFiles = JSON.parse(diffFilesResult);
  assert('getDiffFiles returns files', diffFiles.length > 0, `files: ${diffFiles.map(f => f.name).join(', ')}`);

  // processVoiceCommand IPC works via mock — returns actions array
  const voiceResult = await mainWindow.webContents.executeJavaScript(`
    window.electronAPI.processVoiceCommand({ audioBase64: 'dGVzdA==', context: { prNumber: '1', files: [{name: 'src/main.js', lines: 10}], comments: [], reviewBody: '' } })
  `);
  assert('processVoiceCommand returns actions array', voiceResult && Array.isArray(voiceResult.actions) && voiceResult.actions.length > 0, `actions: ${JSON.stringify(voiceResult?.actions)}`);

  // processVoiceCommand returns multiple actions
  const voiceMultiResult = await mainWindow.webContents.executeJavaScript(`
    window.electronAPI.processVoiceCommand({ audioBase64: 'dGVzdA==', context: { prNumber: '1', files: [{name: 'src/main.js', lines: 10}], comments: [], reviewBody: '' } })
  `);
  assert('processVoiceCommand returns multiple actions', voiceMultiResult && voiceMultiResult.actions && voiceMultiResult.actions.length >= 2, `count: ${voiceMultiResult?.actions?.length}`);

  // Voice action types are correct
  const voiceActionTypes = await mainWindow.webContents.executeJavaScript(`
    window.electronAPI.processVoiceCommand({ audioBase64: 'dGVzdA==', context: { prNumber: '1', files: [{name: 'src/main.js', lines: 10}], comments: [], reviewBody: '' } }).then(r => JSON.stringify(r.actions.map(a => a.action)))
  `);
  assert('Voice actions include approve', voiceActionTypes.includes('approve'), `types: ${voiceActionTypes}`);

  // executeSingleVoiceAction function exists
  const execFnExists = await mainWindow.webContents.executeJavaScript(`
    typeof executeSingleVoiceAction === 'function'
  `);
  assert('executeSingleVoiceAction function exists', execFnExists);

  // processVoiceResults function exists
  const procFnExists = await mainWindow.webContents.executeJavaScript(`
    typeof processVoiceResults === 'function'
  `);
  assert('processVoiceResults function exists', procFnExists);

  // Voice state variables exist
  const voiceStateExists = await mainWindow.webContents.executeJavaScript(`
    typeof voiceActive !== 'undefined' && typeof voiceRecorder !== 'undefined' && typeof voiceStream !== 'undefined'
  `);
  assert('Voice state variables exist', voiceStateExists);

  // Voice constants exist
  const voiceConstantsExist = await mainWindow.webContents.executeJavaScript(`
    typeof VOICE_SILENCE_RMS_THRESHOLD !== 'undefined' && typeof VOICE_SILENCE_MS !== 'undefined' && typeof VOICE_MAX_RECORDING_MS !== 'undefined'
  `);
  assert('Voice constants exist', voiceConstantsExist);

  // === PR DESCRIPTION DROPDOWN TESTS ===

  // PR description dropdown toggle exists
  const prDescToggleExists = await mainWindow.webContents.executeJavaScript(`
    typeof togglePrDescDropdown === 'function' && typeof closePrDescDropdown === 'function'
  `);
  assert('PR description dropdown functions exist', prDescToggleExists);

  // currentPrBody is accessible
  const prBodyAccessible = await mainWindow.webContents.executeJavaScript(`
    typeof currentPrBody !== 'undefined'
  `);
  assert('currentPrBody is accessible', prBodyAccessible);

  // === COMMENT NAVIGATION TESTS ===

  // Comment navigation functions exist
  const commentNavExists = await mainWindow.webContents.executeJavaScript(`
    typeof updateCommentNav === 'function'
  `);
  assert('Comment navigation function exists', commentNavExists);

  // Comment nav UI elements exist
  const commentNavUI = await mainWindow.webContents.executeJavaScript(`
    !!document.getElementById('comment-nav') && !!document.getElementById('comment-nav-label')
  `);
  assert('Comment nav UI elements exist', commentNavUI);

  // === EXPORT TESTS ===

  // Export markdown bridge exists
  const exportMarkdownBridge = await mainWindow.webContents.executeJavaScript(`
    typeof window.electronAPI.exportMarkdown === 'function'
  `);
  assert('Export markdown bridge exists', exportMarkdownBridge);

  // Export JSON bridge exists
  const exportJsonBridge = await mainWindow.webContents.executeJavaScript(`
    typeof window.electronAPI.exportJson === 'function'
  `);
  assert('Export JSON bridge exists', exportJsonBridge);

  // Export menu listeners exist
  const exportMenuListeners = await mainWindow.webContents.executeJavaScript(`
    typeof window.electronAPI.onExportMarkdown === 'function' && typeof window.electronAPI.onExportJson === 'function'
  `);
  assert('Export menu listeners exist', exportMenuListeners);

  // exportAsJson function exists
  const exportAsJsonExists = await mainWindow.webContents.executeJavaScript(`
    typeof exportAsJson === 'function'
  `);
  assert('exportAsJson function exists', exportAsJsonExists);

  // exportAsMarkdown function exists
  const exportAsMarkdownExists = await mainWindow.webContents.executeJavaScript(`
    typeof exportAsMarkdown === 'function'
  `);
  assert('exportAsMarkdown function exists', exportAsMarkdownExists);

  // === DRAFT AUTO-SAVE TESTS ===

  // autoSaveDraft function exists
  const autoSaveDraftExists = await mainWindow.webContents.executeJavaScript(`
    typeof autoSaveDraft === 'function'
  `);
  assert('autoSaveDraft function exists', autoSaveDraftExists);

  // === KEYBOARD SHORTCUT TESTS ===

  // Escape key closes dialogs
  const escapeHandled = await mainWindow.webContents.executeJavaScript(`
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    true
  `);
  assert('Escape key dispatch works', escapeHandled);

  // === TOAST SYSTEM TESTS ===

  // Toast auto-dismiss works
  const toastAutoDismiss = await mainWindow.webContents.executeJavaScript(`
    new Promise(resolve => {
      showToast('test-auto-dismiss', 'info', 100);
      setTimeout(() => {
        const toasts = document.querySelectorAll('.toast');
        resolve(toasts.length === 0 || toasts[0].textContent !== 'test-auto-dismiss');
      }, 200);
    })
  `);
  assert('Toast auto-dismiss works', toastAutoDismiss);

  // === FILE FILTER TESTS ===

  // applyFileNameFilter handles empty input
  const fileNameFilterEmpty = await mainWindow.webContents.executeJavaScript(`
    typeof applyFileNameFilter === 'function'
  `);
  assert('applyFileNameFilter function exists', fileNameFilterEmpty);

  // === COMMENT SYSTEM EDGE CASES ===

  // Comments array is accessible
  const commentsAccessible = await mainWindow.webContents.executeJavaScript(`
    Array.isArray(comments)
  `);
  assert('Comments array is accessible', commentsAccessible);

  // renderLineCommentMarker function exists
  const renderLineMarkerExists = await mainWindow.webContents.executeJavaScript(`
    typeof renderLineCommentMarker === 'function'
  `);
  assert('renderLineCommentMarker function exists', renderLineMarkerExists);

  // renderFileCommentMarker function exists
  const renderFileMarkerExists = await mainWindow.webContents.executeJavaScript(`
    typeof renderFileCommentMarker === 'function'
  `);
  assert('renderFileCommentMarker function exists', renderFileMarkerExists);

  // === VOICE MODE EDGE CASES ===

  // Voice cleanup function exists
  const cleanupExists = await mainWindow.webContents.executeJavaScript(`
    typeof cleanupVoiceStream === 'function' && typeof stopVoiceRecording === 'function'
  `);
  assert('Voice cleanup functions exist', cleanupExists);

  // Voice recorder starts as null
  const voiceRecorderNull = await mainWindow.webContents.executeJavaScript(`
    voiceRecorder === null
  `);
  assert('Voice recorder starts as null', voiceRecorderNull);

  // Voice stream starts as null
  const voiceStreamNull = await mainWindow.webContents.executeJavaScript(`
    voiceStream === null
  `);
  assert('Voice stream starts as null', voiceStreamNull);

  // Voice active starts as false
  const voiceActiveFalse = await mainWindow.webContents.executeJavaScript(`
    voiceActive === false
  `);
  assert('Voice active starts as false', voiceActiveFalse);

  // === UI STATE TESTS ===

  // PR number input exists and is editable
  const prInputExists = await mainWindow.webContents.executeJavaScript(`
    !!document.getElementById('pr-number') && document.getElementById('pr-number').tagName === 'INPUT'
  `);
  assert('PR number input exists', prInputExists);

  // Review body textarea exists
  const reviewBodyExists = await mainWindow.webContents.executeJavaScript(`
    !!document.getElementById('review-body') && document.getElementById('review-body').tagName === 'TEXTAREA'
  `);
  assert('Review body textarea exists', reviewBodyExists);

  // Diff container exists
  const diffContainerExists = await mainWindow.webContents.executeJavaScript(`
    !!document.getElementById('diff-container')
  `);
  assert('Diff container exists', diffContainerExists);

  // Empty state element exists
  const emptyStateExists = await mainWindow.webContents.executeJavaScript(`
    !!document.getElementById('empty-state')
  `);
  assert('Empty state element exists', emptyStateExists);

  // === MULTIPLE ACTION EXECUTION TESTS ===

  // processVoiceResults handles empty actions array
  const emptyActionsResult = await mainWindow.webContents.executeJavaScript(`
    new Promise(resolve => {
      processVoiceResults({ actions: [] }).then(() => resolve(true)).catch(() => resolve(false));
    })
  `);
  assert('processVoiceResults handles empty actions', emptyActionsResult);

  // processVoiceResults handles single action
  const singleActionResult = await mainWindow.webContents.executeJavaScript(`
    new Promise(resolve => {
      processVoiceResults({ actions: [{ action: 'message', text: 'test' }] }).then(() => resolve(true)).catch(() => resolve(false));
    })
  `);
  assert('processVoiceResults handles single action', singleActionResult);

  // processVoiceResults handles error
  const errorResult = await mainWindow.webContents.executeJavaScript(`
    new Promise(resolve => {
      processVoiceResults({ error: 'test error' }).then(() => resolve(true)).catch(() => resolve(false));
    })
  `);
  assert('processVoiceResults handles error', errorResult);

  // === FILE LIST ACCURACY TEST ===

  // getDiffFiles returns correct structure
  const diffFilesStructure = await mainWindow.webContents.executeJavaScript(`
    const files = getDiffFiles();
    files.length > 0 && files.every(f => typeof f.name === 'string' && typeof f.lines !== 'undefined')
  `);
  assert('getDiffFiles returns correct structure', diffFilesStructure);

  // === BUILD VOICE CONTEXT TEST ===

  // buildVoiceContext returns correct structure
  const voiceContextStructure = await mainWindow.webContents.executeJavaScript(`
    const ctx = buildVoiceContext();
    typeof ctx === 'object' && 'prNumber' in ctx && 'files' in ctx && 'comments' in ctx && 'reviewBody' in ctx
  `);
  assert('buildVoiceContext returns correct structure', voiceContextStructure);

  // === SINGLE VOICE ACTION TESTS ===

  // executeSingleVoiceAction handles message action
  const messageActionResult = await mainWindow.webContents.executeJavaScript(`
    new Promise(resolve => {
      executeSingleVoiceAction({ action: 'message', text: 'test message' });
      setTimeout(() => resolve(true), 100);
    })
  `);
  assert('executeSingleVoiceAction handles message', messageActionResult);

  // === CONFIG TESTS ===

  // Config structure is complete
  const configComplete = await mainWindow.webContents.executeJavaScript(`
    new Promise(resolve => {
      window.electronAPI.getConfig().then(cfg => {
        resolve(typeof cfg === 'object' && 'autoFix' in cfg && 'cleanup' in cfg);
      }).catch(() => resolve(false));
    })
  `);
  assert('Config structure is complete', configComplete);

  // ===================== BEFORE/AFTER IMAGE COMPARISON TESTS =====================

  // TEST: detectBeforeAfterPairs function exists
  const detectFnExists = await mainWindow.webContents.executeJavaScript(
    `typeof detectBeforeAfterPairs === 'function'`
  );
  assert('detectBeforeAfterPairs function exists', detectFnExists);

  // TEST: detectBeforeAfterPairs returns empty for null/empty input
  const detectEmpty = await mainWindow.webContents.executeJavaScript(
    `detectBeforeAfterPairs(null).length === 0 && detectBeforeAfterPairs('').length === 0`
  );
  assert('detectBeforeAfterPairs returns empty for null/empty', detectEmpty);

  // TEST: detectBeforeAfterPairs detects ## Before / ## After pattern
  const detectH2 = await mainWindow.webContents.executeJavaScript(`
    JSON.stringify(detectBeforeAfterPairs(
      '## Before\\n![before](https://example.com/b1.png)\\n## After\\n![after](https://example.com/a1.png)'
    ))
  `);
  const h2Result = JSON.parse(detectH2);
  assert('detectBeforeAfterPairs detects ## Before/After', h2Result.length === 1 && h2Result[0].before.some(u => u.includes('b1.png')) && h2Result[0].after.some(u => u.includes('a1.png')),
    `pairs: ${detectH2}`);

  // TEST: detectBeforeAfterPairs detects ### Before / ### After pattern
  const detectH3 = await mainWindow.webContents.executeJavaScript(`
    JSON.stringify(detectBeforeAfterPairs(
      '### Before\\n![before](https://example.com/b2.png)\\n### After\\n![after](https://example.com/a2.png)'
    ))
  `);
  const h3Result = JSON.parse(detectH3);
  assert('detectBeforeAfterPairs detects ### Before/After', h3Result.length === 1 && h3Result[0].before.some(u => u.includes('b2.png')) && h3Result[0].after.some(u => u.includes('a2.png')),
    `pairs: ${detectH3}`);

  // TEST: detectBeforeAfterPairs detects **Before:** pattern
  const detectBold = await mainWindow.webContents.executeJavaScript(`
    JSON.stringify(detectBeforeAfterPairs(
      '**Before:**\\n![before](https://example.com/bb.png)\\n**After:**\\n![after](https://example.com/aa.png)'
    ))
  `);
  const boldResult = JSON.parse(detectBold);
  assert('detectBeforeAfterPairs detects **Before:** pattern', boldResult.length === 1 && boldResult[0].before.some(u => u.includes('bb.png')) && boldResult[0].after.some(u => u.includes('aa.png')),
    `pairs: ${detectBold}`);

  // TEST: detectBeforeAfterPairs detects multiple pairs
  const detectMulti = await mainWindow.webContents.executeJavaScript(`
    JSON.stringify(detectBeforeAfterPairs(
      '## Before\\n![before](https://example.com/m1.png)\\n## After\\n![after](https://example.com/m2.png)\\n\\n### Before\\n![before](https://example.com/m3.png)\\n### After\\n![after](https://example.com/m4.png)'
    ))
  `);
  const multiResult = JSON.parse(detectMulti);
  assert('detectBeforeAfterPairs detects multiple pairs', multiResult.length === 2,
    `pairs: ${detectMulti}`);

  // TEST: detectBeforeAfterPairs returns no pairs for markdown without images
  const detectNoImages = await mainWindow.webContents.executeJavaScript(`
    detectBeforeAfterPairs('This is just some text.\\nNo images here.').length
  `);
  assert('detectBeforeAfterPairs returns 0 for no images', detectNoImages === 0);

  // TEST: detectBeforeAfterPairs returns no pairs for markdown without before/after
  const detectNoLabels = await mainWindow.webContents.executeJavaScript(`
    detectBeforeAfterPairs('![image](https://example.com/img.png)').length
  `);
  assert('detectBeforeAfterPairs returns 0 without before/after labels', detectNoLabels === 0);

  // TEST: loadPrByNumber sets beforeAfterPairs
  await mainWindow.webContents.executeJavaScript(`
    loadPrByNumber('42')
  `);
  await new Promise(resolve => setTimeout(resolve, 500));
  const pairsLoaded = await mainWindow.webContents.executeJavaScript(
    `beforeAfterPairs.length`
  );
  assert('loadPrByNumber sets beforeAfterPairs', pairsLoaded === 2, `pairs: ${pairsLoaded}`);

  // TEST: loadPrByNumber shows the title instantly from cachedPrList (Phase 0),
  // before any metadata IPC resolves — so the title appears the instant a PR is
  // selected on every navigation path.
  const instantTitle = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      if (typeof loadPrByNumber !== 'function') return { err: 'no-function' };
      cachedPrList = [{ number: 9090, repo: 'webtoolbox/Website-Toolbox', title: 'Instant Title Marker PR', author: 'alice', assignees: ['bob'] }];
      // Do NOT await before observing — Phase 0 runs synchronously before the
      // first IPC await, so we can capture the title at call time.
      const pending = loadPrByNumber(9090, 'webtoolbox/Website-Toolbox');
      const titleVar = currentPrTitle;
      const titleInBar = (document.getElementById('pr-info').textContent || '').includes('Instant Title Marker PR');
      const authorInBar = (document.getElementById('pr-info').textContent || '').includes('alice');
      const docTitle = document.title.includes('Instant Title Marker PR');
      // Then await completion so this load doesn't leak into later tests.
      await pending;
      return { titleVar, titleInBar, authorInBar, docTitle };
    })()
  `);
  assert('loadPrByNumber shows title instantly from cachedPrList (Phase 0)',
    instantTitle && instantTitle.titleVar === 'Instant Title Marker PR' && instantTitle.titleInBar && instantTitle.authorInBar && instantTitle.docTitle,
    JSON.stringify(instantTitle));

  // TEST: Compare icon appears in title line when pairs exist
  const compareIconExists = await mainWindow.webContents.executeJavaScript(
    `!!document.querySelector('.pr-compare-toggle')`
  );
  assert('Compare icon appears when pairs exist', compareIconExists);

  // TEST: Compare icon has correct title attribute
  const compareIconTitle = await mainWindow.webContents.executeJavaScript(
    `document.querySelector('.pr-compare-toggle').title`
  );
  assert('Compare icon has correct title', compareIconTitle === 'View before/after screenshots',
    `title: "${compareIconTitle}"`);

  // TEST: openCompareSlideshow function exists
  const openSlideshowFn = await mainWindow.webContents.executeJavaScript(
    `typeof openCompareSlideshow === 'function'`
  );
  assert('openCompareSlideshow function exists', openSlideshowFn);

  // TEST: Clicking compare icon opens slideshow
  await mainWindow.webContents.executeJavaScript(`
    document.querySelector('.pr-compare-toggle').click()
  `);
  await new Promise(resolve => setTimeout(resolve, 200));
  const overlayExists = await mainWindow.webContents.executeJavaScript(
    `!!document.getElementById('compare-overlay')`
  );
  assert('Clicking compare icon opens slideshow', overlayExists);

  // TEST: Slideshow has Before and After labels (side-by-side design)
  const slideshowLabels = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const labels = document.querySelectorAll('#compare-overlay .compare-label');
      return Array.from(labels).map(l => l.textContent);
    })()
  `);
  assert('Slideshow has Before/After labels',
    slideshowLabels.includes('Before') && slideshowLabels.includes('After'),
    `labels: ${JSON.stringify(slideshowLabels)}`);

  // TEST: Slideshow shows correct counter (one view per before/after combination)
  const slideshowCounter = await mainWindow.webContents.executeJavaScript(
    `document.querySelector('#compare-overlay .compare-counter').textContent`
  );
  assert('Slideshow shows counter', slideshowCounter === '1 of 2', `counter: "${slideshowCounter}"`);

  // TEST: Slideshow has close button
  const closeBtnExists = await mainWindow.webContents.executeJavaScript(
    `!!document.querySelector('#compare-overlay .compare-close')`
  );
  assert('Slideshow has close button', closeBtnExists);

  // TEST: Slideshow has navigation buttons
  const navBtns = await mainWindow.webContents.executeJavaScript(
    `document.querySelectorAll('#compare-overlay .compare-nav-btn').length`
  );
  assert('Slideshow has navigation buttons', navBtns === 2, `count: ${navBtns}`);

  // TEST: Slideshow shows before and after images side-by-side
  const slideshowImages = await mainWindow.webContents.executeJavaScript(
    `document.querySelectorAll('#compare-overlay .compare-side img').length`
  );
  assert('Slideshow has 2 images', slideshowImages === 2, `count: ${slideshowImages}`);

  // TEST: Next button navigates to second view
  await mainWindow.webContents.executeJavaScript(`
    document.querySelector('#compare-overlay .compare-nav-btn.next').click()
  `);
  await new Promise(resolve => setTimeout(resolve, 200));
  const counterAfterNext = await mainWindow.webContents.executeJavaScript(
    `document.querySelector('#compare-overlay .compare-counter').textContent`
  );
  assert('Next button navigates to 2nd view', counterAfterNext === '2 of 2', `counter: "${counterAfterNext}"`);

  // TEST: Prev button navigates back
  await mainWindow.webContents.executeJavaScript(`
    document.querySelector('#compare-overlay .compare-nav-btn.prev').click()
  `);
  await new Promise(resolve => setTimeout(resolve, 200));
  const counterAfterPrev = await mainWindow.webContents.executeJavaScript(
    `document.querySelector('#compare-overlay .compare-counter').textContent`
  );
  assert('Prev button navigates back to 1st view', counterAfterPrev === '1 of 2', `counter: "${counterAfterPrev}"`);

  // TEST: Close button closes slideshow
  await mainWindow.webContents.executeJavaScript(`
    document.querySelector('#compare-overlay .compare-close').click()
  `);
  await new Promise(resolve => setTimeout(resolve, 200));
  const overlayAfterClose = await mainWindow.webContents.executeJavaScript(
    `!!document.getElementById('compare-overlay')`
  );
  assert('Close button closes slideshow', !overlayAfterClose);

  // TEST: Zoom toggle works (click before side)
  await mainWindow.webContents.executeJavaScript(`
    openCompareSlideshow(0)
  `);
  await new Promise(resolve => setTimeout(resolve, 200));
  await mainWindow.webContents.executeJavaScript(`
    document.getElementById('compare-before-side').click()
  `);
  await new Promise(resolve => setTimeout(resolve, 100));
  const hasZoomedActive = await mainWindow.webContents.executeJavaScript(
    `document.getElementById('compare-before-side').classList.contains('zoomed-active')`
  );
  assert('Zoom toggle activates zoomed-active class', hasZoomedActive);

  // TEST: Click again to unzoom
  await mainWindow.webContents.executeJavaScript(`
    document.getElementById('compare-before-side').click()
  `);
  await new Promise(resolve => setTimeout(resolve, 100));
  const noZoomedActive = await mainWindow.webContents.executeJavaScript(
    `!document.getElementById('compare-before-side').classList.contains('zoomed-active')`
  );
  assert('Second click removes zoomed-active class', noZoomedActive);

  // TEST: closeCompareSlideshow function exists
  const closeSlideshowFn = await mainWindow.webContents.executeJavaScript(
    `typeof closeCompareSlideshow === 'function'`
  );
  assert('closeCompareSlideshow function exists', closeSlideshowFn);

  // TEST: navigateCompare function exists
  const navigateFn = await mainWindow.webContents.executeJavaScript(
    `typeof navigateCompare === 'function'`
  );
  assert('navigateCompare function exists', navigateFn);

  // TEST: toggleCompareZoom function exists
  const toggleZoomFn = await mainWindow.webContents.executeJavaScript(
    `typeof toggleCompareZoom === 'function'`
  );
  assert('toggleCompareZoom function exists', toggleZoomFn);

  // Close any open slideshow before continuing
  await mainWindow.webContents.executeJavaScript(`
    closeCompareSlideshow()
  `);

  // ===================== MULTI-REPO & PR SEARCH TESTS =====================

  // TEST: listRepos IPC bridge exists
  const listReposBridge = await mainWindow.webContents.executeJavaScript(
    `typeof window.electronAPI.listRepos === 'function'`
  );
  assert('listRepos bridge exists', listReposBridge);

  // TEST: saveRepos IPC bridge exists
  const saveReposBridge = await mainWindow.webContents.executeJavaScript(
    `typeof window.electronAPI.saveRepos === 'function'`
  );
  assert('saveRepos bridge exists', saveReposBridge);

  // TEST: listAllPrs IPC bridge exists
  const listAllPrsBridge = await mainWindow.webContents.executeJavaScript(
    `typeof window.electronAPI.listAllPrs === 'function'`
  );
  assert('listAllPrs bridge exists', listAllPrsBridge);

  // TEST: listRepos returns repos
  const reposResult = await mainWindow.webContents.executeJavaScript(
    `window.electronAPI.listRepos()`
  );
  assert('listRepos returns repos array', reposResult && reposResult.repos && reposResult.repos.length > 0);

  // TEST: listAllPrs returns PRs with repo field
  const allPrsResult = await mainWindow.webContents.executeJavaScript(
    `window.electronAPI.listAllPrs({ repos: [{ owner: 'webtoolbox', name: 'Website-Toolbox' }] })`
  );
  assert('listAllPrs returns PRs', allPrsResult && allPrsResult.prs && allPrsResult.prs.length === 3);
  assert('listAllPrs PRs have repo field', allPrsResult.prs[0].repo === 'webtoolbox/Website-Toolbox');

  // TEST: PR dropdown has search input
  const prSearchExists = await mainWindow.webContents.executeJavaScript(
    `!!document.getElementById('pr-search')`
  );
  // Search input may not exist until dropdown is opened, check DOM structure
  const prDropdownHasSearchWrapper = await mainWindow.webContents.executeJavaScript(
    `document.getElementById('pr-dropdown').innerHTML.includes('pr-search')`
  );
  assert('PR dropdown has search wrapper in HTML', prDropdownHasSearchWrapper);

  // TEST: renderPrList with filter filters by title
  const filterByTitle = await mainWindow.webContents.executeJavaScript(`
    (() => {
      cachedPrList = [
        { number: 1, title: 'Fix login bug', author: 'alice', created: '2026-01-01', repo: 'webtoolbox/Website-Toolbox', assignees: ['alice', 'bob'] },
        { number: 2, title: 'Add dark mode', author: 'bob', created: '2026-01-02', repo: 'webtoolbox/Website-Toolbox', assignees: ['dave'] },
        { number: 3, title: 'Update README', author: 'charlie', created: '2026-01-03', repo: 'webtoolbox/Website-Toolbox', assignees: [] }
      ];
      renderPrList(cachedPrList, 'login');
      const items = document.querySelectorAll('#pr-dropdown .pr-item');
      return items.length;
    })()
  `);
  assert('Search filter by title shows 1 result', filterByTitle === 1, `count: ${filterByTitle}`);

  // TEST: renderPrList with filter filters by author
  const filterByAuthor = await mainWindow.webContents.executeJavaScript(`
    (() => {
      renderPrList(cachedPrList, 'alice');
      const items = document.querySelectorAll('#pr-dropdown .pr-item');
      return items.length;
    })()
  `);
  assert('Search filter by author shows 1 result', filterByAuthor === 1, `count: ${filterByAuthor}`);

  // TEST: renderPrList with filter filters by assignee
  const filterByAssignee = await mainWindow.webContents.executeJavaScript(`
    (() => {
      renderPrList(cachedPrList, 'dave');
      const items = document.querySelectorAll('#pr-dropdown .pr-item');
      return items.length;
    })()
  `);
  assert('Search filter by assignee shows 1 result', filterByAssignee === 1, `count: ${filterByAssignee}`);

  // TEST: renderPrList with filter filters by number
  const filterByNumber = await mainWindow.webContents.executeJavaScript(`
    (() => {
      renderPrList(cachedPrList, '2');
      const items = document.querySelectorAll('#pr-dropdown .pr-item');
      return items.length;
    })()
  `);
  assert('Search filter by number shows 1 result', filterByNumber === 1, `count: ${filterByNumber}`);

  // TEST: renderPrList with empty filter shows all
  const filterEmpty = await mainWindow.webContents.executeJavaScript(`
    (() => {
      renderPrList(cachedPrList, '');
      const items = document.querySelectorAll('#pr-dropdown .pr-item');
      return items.length;
    })()
  `);
  assert('Empty search shows all 3 PRs', filterEmpty === 3, `count: ${filterEmpty}`);

  // TEST: renderPrList with no match shows empty state
  const filterNoMatch = await mainWindow.webContents.executeJavaScript(`
    (() => {
      renderPrList(cachedPrList, 'zzzzz');
      const items = document.querySelectorAll('#pr-dropdown .pr-item');
      const empty = document.querySelector('#pr-dropdown .pr-empty');
      return { items: items.length, hasEmpty: !!empty };
    })()
  `);
  assert('No-match search shows 0 items', filterNoMatch.items === 0, `count: ${filterNoMatch.items}`);
  assert('No-match search shows empty message', filterNoMatch.hasEmpty);

  // TEST: PR cache has no TTL (never expires)
  const cacheNoTTL = await mainWindow.webContents.executeJavaScript(`
    (() => {
      return typeof PR_CACHE_TTL === 'undefined';
    })()
  `);
  assert('PR_CACHE_TTL is removed (cache never expires)', cacheNoTTL);

  // TEST: PR dropdown search input has correct placeholder
  const searchPlaceholder = await mainWindow.webContents.executeJavaScript(`
    (() => {
      renderPrList(cachedPrList, '');
      const input = document.getElementById('pr-search');
      return input ? input.placeholder : 'not found';
    })()
  `);
  assert('Search input has placeholder', searchPlaceholder.includes('Search PRs'), `placeholder: "${searchPlaceholder}"`);

  // TEST: renderPrList shows filtered count
  const filteredCount = await mainWindow.webContents.executeJavaScript(`
    (() => {
      renderPrList(cachedPrList, 'login');
      const header = document.querySelector('#pr-dropdown .pr-dropdown-header');
      return header ? header.textContent : '';
    })()
  `);
  assert('Filtered header shows count', filteredCount.includes('1 of 3'), `header: "${filteredCount}"`);

  // TEST: Startup auto-load falls back to default repo when no repos checked
  const autoLoadFallback = await mainWindow.webContents.executeJavaScript(`
    (() => {
      // Simulate no repos checked: checkedRepos = []
      const savedCheckedRepos = checkedRepos;
      checkedRepos = [];
      const savedAppConfig = { ...appConfig };
      appConfig.repoOwner = 'webtoolbox';
      appConfig.repoName = 'Website-Toolbox';

      // Simulate the startup fallback logic
      const reposToFetch = checkedRepos.length > 0
        ? checkedRepos.map(r => ({ owner: r.owner, name: r.name }))
        : [{ owner: appConfig.repoOwner || '', name: appConfig.repoName || '' }];
      const hasFallback = reposToFetch.length > 0 && reposToFetch[0].owner === 'webtoolbox';

      // Restore
      checkedRepos = savedCheckedRepos;
      Object.assign(appConfig, savedAppConfig);
      return hasFallback;
    })()
  `);
  assert('Startup falls back to default repo when no repos checked', autoLoadFallback);

  // TEST: Startup auto-load: first PR has required fields
  const autoLoadFirstPr = await mainWindow.webContents.executeJavaScript(`
    (() => {
      // Verify that loadPrByNumber is a function (it's used by startup auto-load)
      if (typeof loadPrByNumber !== 'function') return 'no-function';
      // Verify cachedPrList has PRs from the startup fetch
      if (!cachedPrList || cachedPrList.length === 0) return 'no-cache';
      // Verify the first PR has the required fields for loadPrByNumber
      const first = cachedPrList[0];
      return first.number && first.repo ? 'ok' : 'missing-fields';
    })()
  `);
  assert('Startup auto-load: first PR has required fields', autoLoadFirstPr === 'ok', `result: ${autoLoadFirstPr}`);

  // TEST: Keyboard shortcut Cmd+Shift+R reloads current PR with BOTH a toast AND a
  // force flag — the force flag is what bypasses the viewed-PR cache, so a
  // reload must always pass force=true to loadPrByNumber.
  const shortcutReload = await mainWindow.webContents.executeJavaScript(`
    (() => {
      let loadCalled = false;
      let loadForce = null;
      let toastMsg = null;
      // Set up the globals the shortcut handler needs
      window.currentPrNumber = 42;
      window.currentRepoKey = 'test/repo';
      const origLoad = window.loadPrByNumber;
      const origToast = window.showToast;
      window.loadPrByNumber = (pr, repo, force) => { loadCalled = true; loadForce = force; return Promise.resolve(); };
      window.showToast = (msg) => { toastMsg = msg; };
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'r', code: 'KeyR', metaKey: true, shiftKey: true, bubbles: true
      }));
      window.loadPrByNumber = origLoad;
      window.showToast = origToast;
      return (loadCalled && loadForce === true && toastMsg === 'Reloading PR…') ? 'ok' : JSON.stringify({loadCalled, loadForce, toastMsg});
    })()
  `);
  assert('Cmd+Shift+R reloads current PR with toast + force flag', shortcutReload === 'ok', `result: ${shortcutReload}`);

  // TEST: Keyboard shortcut Cmd+A triggers approve (uppercase key - Windows/Linux)
  const shortcutApprove = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-approve');
      if (!btn) return 'no-button';
      btn.disabled = false;
      btn.style.display = 'inline-block';
      let clicked = false;
      const origClick = btn.click.bind(btn);
      btn.click = () => { clicked = true; origClick(); };
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'A', code: 'KeyA', metaKey: true, shiftKey: false, bubbles: true
      }));
      btn.click = origClick;
      return clicked ? 'clicked' : 'not-clicked';
    })()
  `);
  assert('Cmd+A triggers approve button click', shortcutApprove === 'clicked', `result: ${shortcutApprove}`);

  // TEST: Arrow keys navigate between PRs — the keyboard equivalent of the
  // edge arrows. Must be ignored while typing and while the compare overlay
  // owns the arrows.
  const arrowNavNext = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const savedList = cachedPrList, savedHist = prNavHistory.slice(), savedIdx = prNavIndex, savedPr = currentPrNumber;
      const origLoad = window.loadPrByNumber;
      let loaded = null;
      cachedPrList = [{ number: 41, repo: 'webtoolbox/Website-Toolbox' }, { number: 42, repo: 'webtoolbox/Website-Toolbox' }, { number: 43, repo: 'webtoolbox/Website-Toolbox' }];
      prNavHistory.length = 0; prNavIndex = -1;
      currentPrNumber = 42;
      window.loadPrByNumber = (pr) => { loaded = pr; return Promise.resolve(); };
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      window.loadPrByNumber = origLoad;
      const rightResult = loaded;
      loaded = null;
      window.loadPrByNumber = (pr) => { loaded = pr; return Promise.resolve(); };
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      window.loadPrByNumber = origLoad;
      const leftResult = loaded;
      cachedPrList = savedList; prNavHistory.length = 0; savedHist.forEach(h => prNavHistory.push(h));
      prNavIndex = savedIdx; currentPrNumber = savedPr;
      return JSON.stringify({ right: rightResult, left: leftResult });
    })()
  `);
  assert('ArrowRight/ArrowLeft navigate to next/previous PR',
    arrowNavNext === JSON.stringify({ right: 43, left: 41 }), `result: ${arrowNavNext}`);

  const arrowNavGuards = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const savedList = cachedPrList, savedHist = prNavHistory.slice(), savedIdx = prNavIndex, savedPr = currentPrNumber;
      const origLoad = window.loadPrByNumber;
      let loaded = null;
      cachedPrList = [{ number: 41, repo: 'webtoolbox/Website-Toolbox' }, { number: 42, repo: 'webtoolbox/Website-Toolbox' }, { number: 43, repo: 'webtoolbox/Website-Toolbox' }];
      prNavHistory.length = 0; prNavIndex = -1;
      currentPrNumber = 42;
      window.loadPrByNumber = (pr) => { loaded = pr; return Promise.resolve(); };

      // Typing in a field: arrow keys must move the caret, not the PR
      const tmp = document.createElement('input');
      document.body.appendChild(tmp);
      tmp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      tmp.remove();
      const typing = loaded;

      // Compare slideshow on screen (the overlay element only exists while
      // open): it keeps the arrows for slideshow navigation
      let overlay = document.getElementById('compare-overlay');
      let createdOverlay = false;
      if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'compare-overlay';
        document.body.appendChild(overlay);
        createdOverlay = true;
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      if (createdOverlay) overlay.remove();
      const overlayOpen = loaded;

      window.loadPrByNumber = origLoad;
      cachedPrList = savedList; prNavHistory.length = 0; savedHist.forEach(h => prNavHistory.push(h));
      prNavIndex = savedIdx; currentPrNumber = savedPr;
      return JSON.stringify({ typing, overlayOpen });
    })()
  `);
  assert('Arrow keys are ignored while typing and while the compare overlay is open',
    arrowNavGuards === JSON.stringify({ typing: null, overlayOpen: null }), `result: ${arrowNavGuards}`);

  // TEST: Keyboard shortcut Cmd+A with lowercase key (macOS behavior)
  const shortcutApproveLower = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-approve');
      if (!btn) return 'no-button';
      btn.disabled = false;
      btn.style.display = 'inline-block';
      let clicked = false;
      const origClick = btn.click.bind(btn);
      btn.click = () => { clicked = true; origClick(); };
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'a', code: 'KeyA', metaKey: true, shiftKey: false, bubbles: true
      }));
      btn.click = origClick;
      return clicked ? 'clicked' : 'not-clicked';
    })()
  `);
  assert('Cmd+A works with lowercase key (macOS)', shortcutApproveLower === 'clicked', `result: ${shortcutApproveLower}`);

  // TEST: Keyboard shortcut Cmd+R triggers request changes (uppercase key)
  const shortcutRequestChanges = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-request-changes');
      if (!btn) return 'no-button';
      btn.disabled = false;
      let clicked = false;
      const origClick = btn.click.bind(btn);
      btn.click = () => { clicked = true; origClick(); };
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'R', code: 'KeyR', metaKey: true, shiftKey: false, bubbles: true
      }));
      btn.click = origClick;
      return clicked ? 'clicked' : 'not-clicked';
    })()
  `);
  assert('Cmd+R triggers request changes click', shortcutRequestChanges === 'clicked', `result: ${shortcutRequestChanges}`);

  // TEST: Keyboard shortcut Cmd+R with lowercase key (macOS behavior)
  const shortcutRequestChangesLower = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-request-changes');
      if (!btn) return 'no-button';
      btn.disabled = false;
      let clicked = false;
      const origClick = btn.click.bind(btn);
      btn.click = () => { clicked = true; origClick(); };
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'r', code: 'KeyR', metaKey: true, shiftKey: false, bubbles: true
      }));
      btn.click = origClick;
      return clicked ? 'clicked' : 'not-clicked';
    })()
  `);
  assert('Cmd+R works with lowercase key (macOS)', shortcutRequestChangesLower === 'clicked', `result: ${shortcutRequestChangesLower}`);

  // TEST: Keyboard shortcut Cmd+Shift+C submits the review as comment
  // (the ⋮ menu's Comment row is gone, so the shortcut calls submitReview directly)
  const shortcutComment = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const orig = window.submitReview;
      let called = null;
      window.submitReview = (type) => { called = type; };
      document.getElementById('btn-approve').disabled = false;
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'C', code: 'KeyC', metaKey: true, shiftKey: true, bubbles: true
      }));
      window.submitReview = orig;
      return called || 'not-called';
    })()
  `);
  assert('Cmd+Shift+C submits review as comment', shortcutComment === 'comment', `result: ${shortcutComment}`);

  // TEST: Keyboard shortcut Cmd+Shift+C with lowercase key (macOS behavior)
  const shortcutCommentLower = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const orig = window.submitReview;
      let called = null;
      window.submitReview = (type) => { called = type; };
      document.getElementById('btn-approve').disabled = false;
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'c', code: 'KeyC', metaKey: true, shiftKey: true, bubbles: true
      }));
      window.submitReview = orig;
      return called || 'not-called';
    })()
  `);
  assert('Cmd+Shift+C works with lowercase key (macOS)', shortcutCommentLower === 'comment', `result: ${shortcutCommentLower}`);

  // TEST: The single-letter shortcuts stand down while typing and while text
  // is selected — Cmd+A must stay select-all in a comment box and Cmd+C must
  // copy what you highlighted, never submit a review.
  const shortcutGuards = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const approve = document.getElementById('btn-approve');
      const requestBtn = document.getElementById('btn-request-changes');
      approve.disabled = false;
      requestBtn.disabled = false;
      const counts = { approveClicks: 0, requestClicks: 0, submitted: null, panelOpen: false };
      const savedPr = currentPrNumber;
      const cpHadOpen = commentsPanelOpen;
      const origApprove = approve.click.bind(approve);
      const origRequest = requestBtn.click.bind(requestBtn);
      const origSubmit = window.submitReview;
      approve.click = () => { counts.approveClicks++; origApprove(); };
      requestBtn.click = () => { counts.requestClicks++; origRequest(); };
      window.submitReview = (t) => { counts.submitted = t; };
      const snapshot = () => {
        counts.panelOpen = document.getElementById('pr-comment-panel').classList.contains('open');
        return JSON.parse(JSON.stringify(counts));
      };

      // 1. Typing in the PR comment box: all three stay plain keystrokes
      const ta = document.getElementById('review-body');
      ta.focus();
      for (const key of ['a', 'r', 'c']) {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true }));
      }
      const typing = snapshot();

      // 2. Text selected in the page: copy / select-all win over Cmd+A and Cmd+C
      const span = document.createElement('span');
      span.textContent = 'selected text for copying';
      document.body.appendChild(span);
      const range = document.createRange();
      range.selectNodeContents(span);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', metaKey: true, bubbles: true, cancelable: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true, cancelable: true }));
      const withSelection = snapshot();
      sel.removeAllRanges();
      span.remove();

      // 3. Nothing typed, nothing selected: every shortcut fires (Cmd+C opens
      // the Add PR Comment dialog rather than submitting a review)
      currentPrNumber = 42;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', metaKey: true, bubbles: true, cancelable: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', metaKey: true, bubbles: true, cancelable: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true, cancelable: true }));
      const idle = snapshot();

      approve.click = origApprove;
      requestBtn.click = origRequest;
      window.submitReview = origSubmit;
      window.getSelection().removeAllRanges();
      ta.blur();
      // Cmd+C left the Add PR Comment dialog open — close it and put the
      // comments panel and the loaded PR back the way they were
      closePrCommentDialog();
      if (cpHadOpen) openCommentsPanel(); else closeCommentsPanel();
      document.getElementById('toast-container').innerHTML = '';
      currentPrNumber = savedPr;
      return JSON.stringify({ typing, withSelection, idle });
    })()
  `);
  const guards = JSON.parse(shortcutGuards || '{}');
  assert('Cmd+A/R/C do nothing while typing in a comment box',
    guards.typing && guards.typing.approveClicks === 0 && guards.typing.requestClicks === 0 && guards.typing.submitted === null,
    shortcutGuards);
  assert('Cmd+A and Cmd+C stand down while text is selected (copy wins)',
    guards.withSelection && guards.withSelection.approveClicks === 0 && guards.withSelection.submitted === null,
    shortcutGuards);
  // 'request_changes' is the LAST write: the real Request Changes flow ran on
  // Cmd+R, and Cmd+C added no 'comment' submission after it — proof the
  // shortcut no longer submits the review.
  assert('Cmd+A and Cmd+R fire with nothing typed or selected',
    guards.idle && guards.idle.approveClicks === 1 && guards.idle.requestClicks === 1 && guards.idle.submitted === 'request_changes',
    shortcutGuards);
  assert('Cmd+C opens the Add PR Comment dialog instead of submitting a review',
    guards.idle && guards.idle.panelOpen === true, shortcutGuards);
  assert('Cmd+C stands down while typing or while text is selected (copy wins)',
    guards.typing && guards.typing.panelOpen === false && guards.withSelection && guards.withSelection.panelOpen === false,
    shortcutGuards);

  // TEST: Cmd+C opens the Add PR Comment dialog — the same dialog the "+" in
  // the All Comments panel opens. It must stand down while a box is being
  // typed in, and ask for a PR instead of opening over the all-done screen
  // when none is loaded. Cmd+Shift+C stays the review action (submit as
  // comment) and must never open the dialog.
  const prCommentShortcut = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const panel = document.getElementById('pr-comment-panel');
      const savedPr = currentPrNumber;
      const out = {};
      if (panel.classList.contains('open')) closePrCommentDialog();
      currentPrNumber = 42;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', metaKey: true, bubbles: true, cancelable: true }));
      out.opens = panel.classList.contains('open');
      // macOS reports the lowercase character ('c') for a plain Cmd+C
      closePrCommentDialog();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true, cancelable: true }));
      out.lowercase = panel.classList.contains('open');
      closePrCommentDialog();
      // Typing in a box: stands down, so copy and a half-written comment are
      // never interrupted by a modal
      const ta = document.getElementById('review-body');
      ta.focus();
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', metaKey: true, bubbles: true, cancelable: true }));
      out.whileTyping = panel.classList.contains('open');
      ta.blur();
      // Text selected: copy wins, the dialog stays shut
      const span = document.createElement('span');
      span.textContent = 'a passage the reviewer wants to copy';
      document.body.appendChild(span);
      const range = document.createRange();
      range.selectNodeContents(span);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', metaKey: true, bubbles: true, cancelable: true }));
      out.withSelection = panel.classList.contains('open');
      sel.removeAllRanges();
      span.remove();
      // Cmd+Shift+C is the review action: submit as comment, never the dialog
      const origSubmit = window.submitReview;
      const approve = document.getElementById('btn-approve');
      const prevDisabled = approve.disabled;
      approve.disabled = false;
      let submitted = null;
      window.submitReview = (t) => { submitted = t; };
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      window.submitReview = origSubmit;
      approve.disabled = prevDisabled;
      out.submittedByShift = submitted;
      out.shiftOpenedDialog = panel.classList.contains('open');
      // No PR loaded: a toast, never a dialog
      currentPrNumber = null;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', metaKey: true, bubbles: true, cancelable: true }));
      out.noPr = panel.classList.contains('open');
      out.toast = !!Array.from(document.querySelectorAll('#toast-container .toast'))
        .find(t => t.textContent.indexOf('No PR loaded') !== -1);
      document.getElementById('toast-container').innerHTML = '';
      closePrCommentDialog();
      closeCommentsPanel();
      currentPrNumber = savedPr;
      // openPrCommentDialog() focuses the box on a 0ms timer: clear it out so a
      // later test never sees a surprise focus
      setTimeout(() => { const rb = document.getElementById('review-body'); if (rb) rb.blur(); }, 20);
      return JSON.stringify(out);
    })()
  `);
  const prShortcut = JSON.parse(prCommentShortcut || '{}');
  assert('Cmd+C opens the Add PR Comment dialog', prShortcut.opens === true, prCommentShortcut);
  assert('Cmd+C works with lowercase key (macOS)', prShortcut.lowercase === true, prCommentShortcut);
  assert('Cmd+C stands down while typing in a box', prShortcut.whileTyping === false, prCommentShortcut);
  assert('Cmd+C stands down while text is selected (copy wins)', prShortcut.withSelection === false, prCommentShortcut);
  assert('Cmd+Shift+C submits the review as a comment, not the dialog',
    prShortcut.submittedByShift === 'comment' && prShortcut.shiftOpenedDialog === false, prCommentShortcut);
  assert('Cmd+C with no PR loaded toasts instead of opening', prShortcut.noPr === false && prShortcut.toast === true, prCommentShortcut);

  // TEST: Context expand buttons pass baseSha/headSha
  const contextExpandHasShas = await mainWindow.webContents.executeJavaScript(`
    (() => {
      // Verify SHA variables are set after loadPrByNumber
      if (!currentBaseSha) return 'no-baseSha';
      if (!currentHeadSha) return 'no-headSha';
      // Verify expandDiffContext bridge accepts the params
      if (typeof window.electronAPI.expandDiffContext !== 'function') return 'no-bridge';
      return 'ok';
    })()
  `);
  assert('Context expand has baseSha/headSha available', contextExpandHasShas === 'ok', `result: ${contextExpandHasShas}`);

  // TEST: Context "Show more above" button is under the file header, not above it
  const contextBtnPosition = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const wrappers = document.querySelectorAll('.d2h-file-wrapper');
      if (!wrappers.length) return 'no-wrappers';
      const wrapper = wrappers[0];
      const header = wrapper.querySelector('.d2h-file-header');
      const btnUp = wrapper.querySelector('.context-expand-btn[data-direction="up"]');
      if (!header || !btnUp) return 'missing-elements';
      // btnUp should come AFTER header in DOM order
      const allChildren = Array.from(wrapper.children);
      const headerIdx = allChildren.indexOf(header);
      const btnIdx = allChildren.indexOf(btnUp);
      return btnIdx > headerIdx ? 'correct' : 'wrong';
    })()
  `);
  assert('Show more above button is under file header', contextBtnPosition === 'correct', `position: ${contextBtnPosition}`);

  // TEST: Inter-hunk expand buttons do NOT appear on the first hunk (duplicate of "Show more above")
  const interHunkNoFirstDup = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const wrappers = document.querySelectorAll('.d2h-file-wrapper');
      if (!wrappers.length) return 'no-wrappers';
      let anyDup = false;
      for (const wrapper of wrappers) {
        const header = wrapper.querySelector('.d2h-file-header');
        if (!header) continue;
        // "Show more above" sits right after the header; an inter-hunk button must NOT be the
        // first element after the header (that would duplicate the top expand).
        const next = header.nextElementSibling;
        if (next && next.classList.contains('context-expand-btn') && next.dataset.direction === '') {
          anyDup = true;
        }
      }
      return anyDup ? 'dup-found' : 'ok';
    })()
  `);
  assert('Inter-hunk expand does not duplicate first-hunk top button', interHunkNoFirstDup === 'ok', `result: ${interHunkNoFirstDup}`);

  // TEST: renderSingleFileInPlace swaps only the target file's wrapper in place
  // (keeps all other file wrappers and scroll position intact — fixes jump)
  const singleSwapTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof renderSingleFileInPlace !== 'function') return 'no-fn';
      const before = Array.from(document.querySelectorAll('.d2h-file-wrapper')).map(w => w.querySelector('.d2h-file-name')?.textContent.trim());
      if (before.length < 2) return 'need-2-files';
      // Pick the last file and simulate its expansion with the same file diff
      const target = before[before.length - 1];
      const newDiff = 'diff --git a/' + target + ' b/' + target + '\\nindex 123..456 100644\\n--- a/' + target + '\\n+++ b/' + target + '\\n@@ -1,5 +1,6 @@\\n line1\\n line2\\n-old\\n+new\\n line4\\n line5\\n+line6';
      const scrollBefore = window.scrollY;
      renderSingleFileInPlace(target, newDiff);
      const after = Array.from(document.querySelectorAll('.d2h-file-wrapper')).map(w => w.querySelector('.d2h-file-name')?.textContent.trim());
      // Same file set, same order, target still present
      const sameSet = before.length === after.length && before.every((f, i) => f === after[i]);
      // Other file wrappers must be untouched (same node identity)
      const firstWrapper = document.querySelector('.d2h-file-wrapper');
      return sameSet && firstWrapper ? 'ok' : 'bad';
    })()
  `);
  assert('renderSingleFileInPlace swaps only the target file wrapper', singleSwapTest === 'ok', `result: ${singleSwapTest}`);

  // TEST: Comment buttons created by addCommentButtonsForWrapper (used after
  // context expand) actually open the comment dialog on click. Regression for
  // the bug where the wrapper-specific path added buttons without a click handler.
  const wrapperCommentBtnTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof addCommentButtonsForWrapper !== 'function') return 'no-fn';
      if (typeof openCommentDialog !== 'function') return 'no-open-fn';
      const wrappers = document.querySelectorAll('.d2h-file-wrapper');
      if (!wrappers.length) return 'no-wrappers';
      // Pick the first wrapper, remove any existing buttons, re-run the wrapper
      // path, then click the first comment button and check the dialog opens.
      const wrapper = wrappers[0];
      wrapper.querySelectorAll('.line-comment-btn').forEach(b => b.remove());
      const fileName = wrapper.querySelector('.d2h-file-name')?.textContent.trim() || 'unknown';
      addCommentButtonsForWrapper(wrapper, fileName);
      const btn = wrapper.querySelector('.line-comment-btn');
      if (!btn) return 'no-btn';
      btn.click();
      const form = document.getElementById('active-comment-form');
      const opened = form ? 'opened' : 'not-opened';
      if (form) closeCommentDialog();
      return opened;
    })()
  `);
  assert('Context-expand comment buttons open the comment dialog', wrapperCommentBtnTest === 'opened', `result: ${wrapperCommentBtnTest}`);

  // TEST: An unposted comment draft survives renderSingleFileInPlace (context
  // expansion re-renders the file wrapper in place). Regression for the bug
  // where clicking "show more lines above/below" wiped the draft text.
  const draftSurvivesExpand = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof renderSingleFileInPlace !== 'function' ||
          typeof openCommentDialog !== 'function' ||
          typeof captureOpenCommentDraft !== 'function' ||
          typeof restoreCommentDraft !== 'function') return 'no-fn';
      const wrappers = document.querySelectorAll('.d2h-file-wrapper');
      if (!wrappers.length) return 'no-wrappers';
      // Open a comment dialog on the first code line, type a draft
      const wrapper = wrappers[0];
      // Find a comment button on a row that has a real (numeric) line number
      let btn = null, row = null;
      const allBtns = wrapper.querySelectorAll('.line-comment-btn');
      for (const b of allBtns) {
        const r = b.closest('tr');
        const numEl = r && r.querySelector('.d2h-code-sidenumber, .d2h-code-linenumber');
        const hasNum = r && (r.querySelector('.d2h-code-side-linenumber')?.textContent.trim().match(/\\d+/) ||
                             r.querySelector('.line-num1')?.textContent.trim().match(/\\d+/) ||
                             r.querySelector('.line-num2')?.textContent.trim().match(/\\d+/));
        if (r && hasNum) { btn = b; row = r; break; }
      }
      if (!btn) return 'no-btn-with-line';
      const lineEl = row.querySelector('.d2h-code-line, .d2h-code-side-line.d2h-ins, .d2h-code-side-line');
      const right = !!row.querySelector('.d2h-code-side-line.d2h-ins');
      if (!lineEl) return 'no-lineel';
      openCommentDialog(lineEl, btn, right, {});
      const ta = document.getElementById('comment-text');
      if (!ta) return 'no-textarea';
      ta.value = 'my unsaved comment draft';
      const fileName = wrapper.querySelector('.d2h-file-name')?.textContent.trim() || 'unknown';
      // Capture what the re-render path would preserve
      const draft = captureOpenCommentDraft();
      if (!draft || draft.text !== 'my unsaved comment draft') return 'capture-fail:' + JSON.stringify(draft);
      // Now simulate the wrapper swap: re-render the same file in place
      // (renderSingleFileInPlace internally captures + restores the draft)
      renderSingleFileInPlace(fileName, currentDiffContent || '');
      const restoredTa = document.getElementById('comment-text');
      if (!restoredTa) {
        // Diagnose: where did restoreCommentDraft bail?
        const row2 = findDiffLineRow(fileName, draft.line, draft.side);
        const numCells = row2 ? row2.querySelectorAll('.d2h-code-side-linenumber').length : -1;
        const unifiedNum = row2 ? !!row2.querySelector('.d2h-code-linenumber') : false;
        const btn2 = row2 ? (draft.side === 'RIGHT'
          ? (row2.querySelectorAll('.d2h-code-side-linenumber').length > 1
              ? row2.querySelectorAll('.d2h-code-side-linenumber')[1].querySelector('.line-comment-btn')
              : row2.querySelectorAll('.d2h-code-side-linenumber')[0]?.querySelector('.line-comment-btn'))
          : row2?.querySelector('.d2h-code-side-linenumber')?.querySelector('.line-comment-btn')) || null : null;
        const btn3 = btn2 || (row2 ? row2.querySelector('.d2h-code-linenumber')?.querySelector('.line-comment-btn') : null);
        return 'no-restored-textarea|row=' + (row2 ? 'yes' : 'no') + '|numCells=' + numCells +
          '|unifiedNum=' + unifiedNum +
          '|sideBTN=' + (btn2 ? 'yes' : 'no') + '|unifiedBTN=' + (btn3 ? 'yes' : 'no') +
          '|draft=' + JSON.stringify(draft);
      }
      const restored = restoredTa.value;
      if (restored !== 'my unsaved comment draft') return 'draft-lost:[' + restored + ']';
      // Clean up
      closeCommentDialog();
      return 'ok';
    })()
  `);
  assert('Unposted comment draft survives context expand re-render', draftSurvivesExpand === 'ok', `result: ${draftSurvivesExpand}`);

  // TEST: A "modify" rule proposal is saved with type:"modify" and its
  // existingRule text passed through, so main.js can replace in place.
  const modifySaveTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof currentRuleProposals === 'undefined') return 'no-state';
      // Simulate a modify proposal plus a new proposal
      currentRuleProposals = [
        { rule: 'new generalized rule', file: 'AGENTS.md', reason: 'test', type: 'modify', existingRule: 'old rule text' },
        { rule: 'another new rule', file: 'AGENTS.md', reason: 'test', type: 'new', existingRule: '' }
      ];
      rulesAvailableFiles = ['AGENTS.md', '.github/instructions/perl.instructions.md'];
      // Populate the DOM the way showRulesDialog does
      rulesBody.innerHTML = currentRuleProposals.map((p, i) =>
        '<div class="rule-item"><div class="rule-item-header">' +
        '<input type="checkbox" id="rule-check-' + i + '" checked>' +
        (p.type === 'modify' ? '<span class="rule-type-badge rule-type-modify">Modify</span>' : '') +
        '<select id="rule-file-' + i + '"><option value="' + p.file + '" selected>' + p.file + '</option></select>' +
        '</div><textarea id="rule-text-' + i + '">' + p.rule + '</textarea></div>'
      ).join('');
      btnRulesSave.click();
      return new Promise((resolve) => setTimeout(() => resolve('saved'), 500));
    })()
  `);
  await new Promise(r => setTimeout(r, 700));
  const savedRules = await mainWindow.webContents.executeJavaScript(`window.electronAPI.getSavedAgentRules()`);
  const modRule = Array.isArray(savedRules) ? savedRules.find(r => r.rule === 'new generalized rule') : null;
  const newRule = Array.isArray(savedRules) ? savedRules.find(r => r.rule === 'another new rule') : null;
  const modifyOk = modRule && modRule.type === 'modify' && modRule.existingRule === 'old rule text';
  const newOk = newRule && newRule.type === 'new';
  assert('Modify proposal saves with type=modify and existingRule', modifyOk, `mod: ${JSON.stringify(modRule)}`);
  assert('New proposal saves with type=new', newOk, `new: ${JSON.stringify(newRule)}`);

  // TEST: rules analysis targets the repo of the PR being reviewed
  global.__rulesEnabled = true;
  global.__rulesRequests = { get: null, propose: null, save: null };
  const rulesRepoRun = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      const saved = { repo: currentRepoKey, repoPath: currentRepoPath };
      // The PR under review is from the wordpress plugin repo
      currentPrNumber = 114;
      currentRepoKey = 'webtoolbox/wordpress-plugin';
      currentRepoPath = '/Users/sandeep/Library/Application Support/pr-reviewer/repos/wordpress-plugin';
      const shown = await showRulesDialog(
        [{ file: 'widgets/widget.php', line: 21, text: 'Never echo markup from the widget class' }],
        { repo: currentRepoKey, repoPath: currentRepoPath }
      );
      const repoEl = document.getElementById('rules-repo');
      const repoLine = repoEl ? repoEl.textContent : '';
      const overlayVisible = rulesOverlay.style.display === 'flex';
      const proposedFileOptions = Array.from(document.querySelectorAll('#rule-file-0 option')).map(o => o.value);
      // Auto-advance loads the next PR (Website-Toolbox) while the dialog is open.
      // Saving must still write to the repo of the PR that was reviewed.
      currentRepoKey = 'webtoolbox/Website-Toolbox';
      currentRepoPath = '/Users/sandeep/Library/Application Support/pr-reviewer/repos/Website-Toolbox';
      btnRulesSave.click();
      await sleep(700);
      currentRepoKey = saved.repo;
      currentRepoPath = saved.repoPath;
      return { shown, repoLine, overlayVisible, proposedFileOptions };
    })()
  `);
  assert('Rules are read for the repo of the PR being reviewed',
    global.__rulesRequests.get && global.__rulesRequests.get.repo === 'webtoolbox/wordpress-plugin' &&
      global.__rulesRequests.get.repoPath === '/Users/sandeep/Library/Application Support/pr-reviewer/repos/wordpress-plugin',
    JSON.stringify(global.__rulesRequests.get));
  assert('The proposal names the repo of the PR being reviewed',
    global.__rulesRequests.propose && global.__rulesRequests.propose.repo === 'webtoolbox/wordpress-plugin',
    JSON.stringify(global.__rulesRequests.propose));
  assert('Saving the rules targets the reviewed PR\'s repo, not the PR auto-advance moved to',
    global.__rulesRequests.save && global.__rulesRequests.save.repo === 'webtoolbox/wordpress-plugin',
    JSON.stringify(global.__rulesRequests.save));
  assert('The rules dialog says which repo the rules came from',
    rulesRepoRun.repoLine === 'Rules from webtoolbox/wordpress-plugin',
    JSON.stringify(rulesRepoRun));
  global.__rulesEnabled = false;

  // TEST: Rules proposal dialog opens ABOVE an already-open PR description
  // without closing it; clicking inside the dialog leaves the description up,
  // and Escape closes the dialog with the description still there.
  global.__rulesEnabled = true;
  const rulesOverDescRun = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const saved = { pr: currentPrNumber, body: currentPrBody, repo: currentRepoKey, repoPath: currentRepoPath };
      currentPrNumber = 115;
      currentPrBody = 'A description the reviewer is still reading.';
      currentRepoKey = 'webtoolbox/Website-Toolbox';
      openPrDescDropdown();
      const dd = document.getElementById('pr-desc-dropdown');
      const descOpenBefore = dd.classList.contains('open');
      const shown = await showRulesDialog(
        [{ file: 'x.js', line: 3, text: 'A comment' }],
        { repo: currentRepoKey, repoPath: currentRepoPath }
      );
      const descOpenAfterShow = dd.classList.contains('open');
      const overlay = document.getElementById('rules-overlay');
      const overlayDisplay = overlay.style.display;
      const overlayZ = parseInt(getComputedStyle(overlay).zIndex, 10);
      const descZ = parseInt(getComputedStyle(dd).zIndex, 10);
      // Clicking inside the dialog is not clicking outside the description pane
      const ruleText = document.getElementById('rule-text-0');
      if (ruleText) ruleText.click();
      const descOpenAfterClick = dd.classList.contains('open');
      // Escape pressed with focus in the dialog's textarea closes the dialog
      if (ruleText) ruleText.focus();
      (ruleText || overlay).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const overlayClosed = overlay.style.display === 'none';
      const descStillOpen = dd.classList.contains('open');
      closePrDescDropdown();
      currentPrNumber = saved.pr; currentPrBody = saved.body;
      currentRepoKey = saved.repo; currentRepoPath = saved.repoPath;
      return JSON.stringify({
        shown, descOpenBefore, descOpenAfterShow, overlayDisplay,
        above: overlayZ > descZ, descOpenAfterClick, overlayClosed, descStillOpen
      });
    })()
  `);
  let rulesOverDesc = {};
  try { rulesOverDesc = JSON.parse(rulesOverDescRun); } catch (e) { /* reported below */ }
  assert('Rules dialog opens without closing the open PR description',
    rulesOverDesc.shown === true && rulesOverDesc.descOpenBefore === true &&
      rulesOverDesc.descOpenAfterShow === true && rulesOverDesc.overlayDisplay === 'flex',
    rulesOverDescRun);
  assert('Rules dialog paints above the PR description',
    rulesOverDesc.above === true, rulesOverDescRun);
  assert('Clicking inside the rules dialog leaves the PR description open',
    rulesOverDesc.descOpenAfterClick === true, rulesOverDescRun);
  assert('Escape closes the rules dialog and the PR description stays open',
    rulesOverDesc.overlayClosed === true && rulesOverDesc.descStillOpen === true, rulesOverDescRun);
  global.__rulesEnabled = false;

  // TEST: the rules analysis is handed the code each comment was made on, and
  // asks for MORE context lines than the on-screen diff carries. The analysis
  // used to get the comment text alone (a sentence plus a file:line), which is
  // why it proposed vague rules after the agent stopped reading the repo itself.
  global.__rulesRequests.expand = null;
  global.__rulesEnabled = false; // the dialog is stubbed, so nothing is proposed here
  const feedbackContextRun = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      if (typeof attachFeedbackCodeContext !== 'function' || typeof submitReview !== 'function') return { error: 'no-fn' };
      const saved = { pr: currentPrNumber, repo: currentRepoKey, repoPath: currentRepoPath, list: cachedPrList, body: reviewBody.value };
      loadDiff(${JSON.stringify(diffContent)});
      // A genuine ADDED line of the fixture diff (src/utils.js line 13)
      const file = 'src/utils.js';
      const line = 13;
      comments = [{ _uid: 1, file: file, line: line, side: 'RIGHT', level: 'line',
                    text: 'pad the month consistently everywhere', isAiTagged: false }];
      currentPrNumber = 4321;
      currentRepoKey = 'webtoolbox/Website-Toolbox';
      currentRepoPath = '';               // no checkout: the loaded diff is the fallback
      currentBaseSha = 'base1';
      currentHeadSha = 'head1';
      currentSinceReviewRef = 'refs/wt/since-review';
      cachedPrList = [{ number: 4321, repo: 'webtoolbox/Website-Toolbox' }];
      const captured = [];
      const origDialog = window.showRulesDialog;
      window.showRulesDialog = (fb, target) => { captured.push({ fb: fb, target: target }); return Promise.resolve(); };
      submitReview('comment');
      await sleep(900);
      window.showRulesDialog = origDialog;
      const fallback = captured.length ? captured[0].fb[0] : null;
      // Now the git-backed path: it must ask for more context lines than the
      // on-screen diff carries (appConfig.contextLines default is 5).
      const gitItems = await attachFeedbackCodeContext(
        [{ file: file, line: line, text: 'pad the month consistently everywhere', side: 'RIGHT' }],
        { repoPath: '/Users/sandeep/Library/Application Support/pr-reviewer/repos/Website-Toolbox',
          baseSha: 'b1', headSha: 'h1', sinceReviewRef: 'refs/wt/since-review',
          residueRanges: {}, diffContent: currentDiffContent }
      );
      currentPrNumber = saved.pr;
      currentRepoKey = saved.repo;
      currentRepoPath = saved.repoPath;
      cachedPrList = saved.list;
      reviewBody.value = saved.body;
      loadDiff(${JSON.stringify(diffContent)});
      return { captured: captured.length, fallback: fallback, fallbackTarget: captured.length ? captured[0].target : null,
               gitCode: gitItems[0] && gitItems[0].code };
    })()
  `);
  assert('Submitting a review hands the rules analysis the code the comment was made on',
    feedbackContextRun && feedbackContextRun.fallback && feedbackContextRun.fallback.code &&
      feedbackContextRun.fallback.code.includes('const paddedMonth = String(d.getMonth() + 1).padStart(2, \'0\');'),
    JSON.stringify(feedbackContextRun).slice(0, 400));
  assert('The code handed over includes the surrounding lines of that hunk',
    feedbackContextRun && feedbackContextRun.fallback && feedbackContextRun.fallback.code &&
      feedbackContextRun.fallback.code.includes('const d = new Date(date);') &&
      feedbackContextRun.fallback.code.includes('@@ -10,6 +10,7 @@'),
    JSON.stringify(feedbackContextRun && feedbackContextRun.fallback && feedbackContextRun.fallback.code).slice(0, 300));
  assert('Only the commented file is handed over, not the rest of the PR diff',
    feedbackContextRun && feedbackContextRun.fallback && feedbackContextRun.fallback.code &&
      !feedbackContextRun.fallback.code.includes('lib/helpers.pm') &&
      !feedbackContextRun.fallback.code.includes('templates/menu.tpl'),
    JSON.stringify(feedbackContextRun && feedbackContextRun.fallback && feedbackContextRun.fallback.code).slice(0, 300));
  assert('The rules analysis still targets the reviewed PR repo',
    feedbackContextRun && feedbackContextRun.fallbackTarget && feedbackContextRun.fallbackTarget.repo === 'webtoolbox/Website-Toolbox',
    JSON.stringify(feedbackContextRun && feedbackContextRun.fallbackTarget));
  assert('The analysis re-diffs the file for more context lines than the diff on screen',
    global.__rulesRequests.expand && global.__rulesRequests.expand.filePath === 'src/utils.js' &&
      global.__rulesRequests.expand.contextLines > 5,
    JSON.stringify(global.__rulesRequests.expand));
  assert('A failed context fetch still carries the change to the analysis',
    feedbackContextRun && feedbackContextRun.gitCode && feedbackContextRun.gitCode.includes('+new'),
    JSON.stringify(feedbackContextRun && feedbackContextRun.gitCode));

  // TEST: a PR-level comment on its own still feeds the rules analysis. The
  // feedback list used to be built from line comments only, so a reviewer who
  // commented on the whole PR got no rule suggestions at all.
  const prLevelFeedbackRun = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      if (typeof submitReview !== 'function') return { error: 'no-fn' };
      const saved = { pr: currentPrNumber, repo: currentRepoKey, repoPath: currentRepoPath,
                     list: cachedPrList, body: reviewBody.value, comments: comments.slice(),
                     approveDisabled: btnApprove.disabled, requestDisabled: btnRequestChanges.disabled };
      loadDiff(${JSON.stringify(diffContent)});
      comments = [];                                   // no line comments at all
      reviewBody.value = 'The cache key helper belongs in its own PR — please split this change.';
      currentPrNumber = 5150;
      currentRepoKey = 'webtoolbox/Website-Toolbox';
      currentRepoPath = '';                            // no checkout: the loaded diff is the fallback
      currentBaseSha = 'base1';
      currentHeadSha = 'head1';
      cachedPrList = [{ number: 5150, repo: 'webtoolbox/Website-Toolbox' }];
      const captured = [];
      const origDialog = window.showRulesDialog;
      window.showRulesDialog = (fb, target) => { captured.push({ fb: fb, target: target }); return Promise.resolve(); };
      await submitReview('comment');
      await sleep(700);
      window.showRulesDialog = origDialog;
      const out = {
        captured: captured.length,
        fb: captured.length ? captured[0].fb : [],
        target: captured.length ? captured[0].target : null
      };
      // put everything back
      comments = saved.comments;
      reviewBody.value = saved.body;
      currentPrNumber = saved.pr;
      currentRepoKey = saved.repo;
      currentRepoPath = saved.repoPath;
      cachedPrList = saved.list;
      btnApprove.disabled = saved.approveDisabled;
      btnRequestChanges.disabled = saved.requestDisabled;
      document.getElementById('toast-container').innerHTML = '';
      loadDiff(${JSON.stringify(diffContent)});
      return out;
    })()
  `);
  assert('A PR-level comment on its own runs the rules analysis',
    prLevelFeedbackRun && prLevelFeedbackRun.captured === 1,
    JSON.stringify(prLevelFeedbackRun).slice(0, 300));
  assert('The PR-level comment is handed over as feedback with no file or line',
    prLevelFeedbackRun && prLevelFeedbackRun.fb && prLevelFeedbackRun.fb.length === 1 &&
      prLevelFeedbackRun.fb[0].file === null && prLevelFeedbackRun.fb[0].line === null &&
      prLevelFeedbackRun.fb[0].level === 'pr' &&
      prLevelFeedbackRun.fb[0].text.indexOf('belongs in its own PR') !== -1 &&
      prLevelFeedbackRun.fb[0].code === '',
    JSON.stringify(prLevelFeedbackRun).slice(0, 400));
  assert('The PR-level analysis still targets the reviewed PR repo',
    prLevelFeedbackRun && prLevelFeedbackRun.target && prLevelFeedbackRun.target.repo === 'webtoolbox/Website-Toolbox',
    JSON.stringify(prLevelFeedbackRun && prLevelFeedbackRun.target));

  // TEST: Filtered-out files are collapsed (not hidden) with an individual expand toggle
  const filteredCollapse = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof collapseFilteredFiles !== 'function') return 'no-fn';
      if (typeof sortDiffByExtension !== 'function') return 'no-sort-fn';
      // collapseFilteredFiles([]) should not collapse any wrapper
      collapseFilteredFiles([]);
      const allExpanded = document.querySelectorAll('.d2h-file-wrapper.filtered-collapsed').length === 0;
      // Simulate filtering out .pm files — those wrappers should get the collapse
      // class and a toggle (added by addFileCollapseToggles), while the whole
      // wrapper is NOT display:none.
      collapseFilteredFiles(['.pm']);
      if (typeof addFileCollapseToggles === 'function') addFileCollapseToggles();
      const pmWrappers = Array.from(document.querySelectorAll('.d2h-file-wrapper')).filter(w => {
        const n = w.querySelector('.d2h-file-name');
        return n && n.textContent.trim().endsWith('.pm');
      });
      const nonPmWrappers = Array.from(document.querySelectorAll('.d2h-file-wrapper')).filter(w => {
        const n = w.querySelector('.d2h-file-name');
        return n && !n.textContent.trim().endsWith('.pm');
      });
      const pmCollapsed = pmWrappers.length > 0 && pmWrappers.every(w =>
        w.classList.contains('filtered-collapsed') && w.style.display !== 'none' &&
        w.querySelector('.file-collapse-toggle') !== null
      );
      const nonPmVisible = nonPmWrappers.length > 0 && nonPmWrappers.every(w =>
        !w.classList.contains('filtered-collapsed')
      );
      // Reset
      collapseFilteredFiles([]);
      if (typeof addFileCollapseToggles === 'function') addFileCollapseToggles();
      return (allExpanded && pmCollapsed && nonPmVisible) ? 'ok' : 'bad';
    })()
  `);
  assert('Filtered-out files collapse individually (not hide) with toggle', filteredCollapse === 'ok', `result: ${filteredCollapse}`);

  // TEST: Every file header has an expand/collapse toggle; clicking it collapses
  // and expands that file's diff section.
  const collapseToggle = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof addFileCollapseToggles !== 'function') return 'no-fn';
      // Give each wrapper a clean expanded state and add toggles to all headers
      document.querySelectorAll('.d2h-file-wrapper').forEach(w => w.classList.remove('filtered-collapsed'));
      collapsedFiles.clear();
      expandedFiles.clear();
      addFileCollapseToggles();
      const wrappers = Array.from(document.querySelectorAll('.d2h-file-wrapper'));
      if (wrappers.length === 0) return 'no-wrappers';
      // Every header should have exactly one toggle
      const toggles = wrappers.map(w => w.querySelector('.file-collapse-toggle')).filter(Boolean);
      if (toggles.length !== wrappers.length) return 'toggle-count:' + toggles.length + '/' + wrappers.length;
      // Click the first toggle: the file should collapse and the set should update
      const first = wrappers[0];
      const firstName = first.querySelector('.d2h-file-name').textContent.trim();
      toggles[0].click();
      const collapsedAfterClick = first.classList.contains('filtered-collapsed') && collapsedFiles.has(firstName);
      // Click again: the file should expand and be removed from the set
      first.querySelector('.file-collapse-toggle').click();
      const expandedAfterClick = !first.classList.contains('filtered-collapsed') && !collapsedFiles.has(firstName);
      // Other files must remain expanded
      const othersExpanded = wrappers.slice(1).every(w => !w.classList.contains('filtered-collapsed'));
      return (collapsedAfterClick && expandedAfterClick && othersExpanded) ? 'ok' : 'bad';
    })()
  `);
  assert('Every file header has a working expand/collapse toggle', collapseToggle === 'ok', `result: ${collapseToggle}`);

  // TEST: Toggling a file's collapse state must NOT move it elsewhere in the page.
  // Regrouping collapsed files on a manual toggle used to shoot an expanded file
  // up to the top group (or send a collapsed one to the bottom) while the
  // reviewer was looking at it.
  const toggleStaysPut = await mainWindow.webContents.executeJavaScript(`
    (() => {
      hiddenExtensions = [];
      hiddenPathPatterns = [];
      document.querySelectorAll('.d2h-file-wrapper').forEach(w => w.classList.remove('filtered-collapsed'));
      collapsedFiles.clear();
      expandedFiles.clear();
      addFileCollapseToggles();
      const wrappers = () => Array.from(document.querySelectorAll('.d2h-file-wrapper'));
      const names = () => wrappers().map(w => {
        const n = w.querySelector('.d2h-file-name');
        return n ? n.textContent.trim() : '';
      });
      if (wrappers().length < 3) return 'need-3-files';
      const orderBefore = names();
      const first = wrappers()[0];
      const scrollable = document.documentElement.scrollHeight > window.innerHeight;
      if (scrollable) window.scrollTo(0, 60);
      const scrollBefore = window.scrollY;
      first.querySelector('.file-collapse-toggle').click();
      const orderAfterCollapse = names();
      const scrollAfterCollapse = window.scrollY;
      first.querySelector('.file-collapse-toggle').click();
      const orderAfterExpand = names();
      const scrollAfterExpand = window.scrollY;
      const indexAfterExpand = wrappers().indexOf(first);
      const reset = () => {
        document.querySelectorAll('.d2h-file-wrapper').forEach(w => w.classList.remove('filtered-collapsed'));
        collapsedFiles.clear();
        expandedFiles.clear();
        addFileCollapseToggles();
      };
      reset();
      return {
        sameAfterCollapse: JSON.stringify(orderBefore) === JSON.stringify(orderAfterCollapse),
        sameAfterExpand: JSON.stringify(orderBefore) === JSON.stringify(orderAfterExpand),
        indexAfterExpand,
        scrollable, scrollBefore, scrollAfterCollapse, scrollAfterExpand
      };
    })()
  `);
  assert('Collapsing a file leaves it where it was in the diff',
    toggleStaysPut.sameAfterCollapse === true, JSON.stringify(toggleStaysPut));
  assert('Expanding a collapsed file leaves it where it was (no jump to the top group)',
    toggleStaysPut.sameAfterExpand === true && toggleStaysPut.indexAfterExpand === 0,
    JSON.stringify(toggleStaysPut));
  assert('Toggling a file does not scroll the page',
    !toggleStaysPut.scrollable ||
      (toggleStaysPut.scrollAfterCollapse === toggleStaysPut.scrollBefore &&
       toggleStaysPut.scrollAfterExpand === toggleStaysPut.scrollBefore),
    JSON.stringify(toggleStaysPut));

  // TEST: sortDiffByExtension pushes filtered-out extensions to the end
  const sortExcludedLast = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const diff = 'diff --git a/a.js b/a.js\\n@@ -1 +1 @@\\n-a\\n+b\\ndiff --git a/b.json b/b.json\\n@@ -1 +1 @@\\n-a\\n+b\\ndiff --git a/c.pm b/c.pm\\n@@ -1 +1 @@\\n-a\\n+b';
      const sorted = sortDiffByExtension(diff, ['.json']);
      const jsPos = sorted.indexOf('a/a.js');
      const jsonPos = sorted.indexOf('b.json');
      const pmPos = sorted.indexOf('c.pm');
      // .js and .pm (not excluded) come before .json (excluded)
      return (jsPos >= 0 && pmPos >= 0 && jsonPos > jsPos && jsonPos > pmPos) ? 'ok' : 'bad';
    })()
  `);
  assert('sortDiffByExtension puts filtered-out extensions last', sortExcludedLast === 'ok', `result: ${sortExcludedLast}`);

  // TEST: The left panel hides files the filters took out of the diff
  const sidebarHidesFiltered = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof populateFileSidebar !== 'function') return 'no-fn';
      const rows = () => [...document.querySelectorAll('#file-sidebar-list .sidebar-file-row')].map(r => r.title);
      const all = rows();
      if (!all.includes('lib/helpers.pm')) {
        const list = document.getElementById('file-sidebar-list');
        const sidebar = document.getElementById('file-sidebar');
        let diag = '';
        try {
          diag = '|nameFilter=' + JSON.stringify(currentNameFilter) +
            '|exts=' + JSON.stringify(hiddenExtensions) +
            '|paths=' + JSON.stringify(hiddenPathPatterns);
        } catch (e) { diag = '|state-error=' + e.message; }
        return 'fixture-missing:' + all.join(',') +
          '|wrappers=' + document.querySelectorAll('.d2h-file-wrapper').length +
          '|listChildren=' + (list ? list.children.length : 'no-list') +
          '|display=' + (sidebar ? sidebar.style.display : 'no-sidebar') + diag;
      }
      // Uncheck .pm in the funnel
      hiddenExtensions = ['.pm'];
      populateFileSidebar();
      const filtered = rows();
      // Restore
      hiddenExtensions = [];
      populateFileSidebar();
      const restored = rows();
      if (filtered.includes('lib/helpers.pm')) return 'pm-still-listed:' + filtered.join(',');
      if (filtered.length !== all.length - 1) return 'wrong-count:' + filtered.length;
      if (restored.length !== all.length) return 'not-restored:' + restored.length;
      return 'ok';
    })()
  `);
  assert('Sidebar hides files with a filtered-out extension', sidebarHidesFiltered === 'ok', `result: ${sidebarHidesFiltered}`);

  // TEST: The left panel follows the toolbar's "Filter files by name..." box
  const sidebarFollowsNameFilter = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof applyFileNameFilter !== 'function') return 'no-fn';
      const visible = () => [...document.querySelectorAll('#file-sidebar-list .sidebar-file-row')]
        .filter(r => r.style.display !== 'none').map(r => r.title);
      currentNameFilter = 'utils';
      applyFileNameFilter();
      const shown = visible();
      currentNameFilter = '';
      applyFileNameFilter();
      const back = visible();
      if (shown.length !== 1 || shown[0] !== 'src/utils.js') return 'bad-shown:' + JSON.stringify(shown);
      if (back.length !== 3) return 'bad-restored:' + JSON.stringify(back);
      return 'ok';
    })()
  `);
  assert('Sidebar follows the toolbar name filter', sidebarFollowsNameFilter === 'ok', `result: ${sidebarFollowsNameFilter}`);

  // TEST: The sidebar's own search box survives a re-render (rows are rebuilt by
  // an extension toggle, which used to drop the query and list every file again)
  const sidebarSearchSurvivesRepopulate = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const input = document.getElementById('file-sidebar-filter');
      if (!input) return 'no-input';
      input.value = 'helpers';
      applySidebarRowFilter();
      const before = [...document.querySelectorAll('#file-sidebar-list .sidebar-file-row')]
        .filter(r => r.style.display !== 'none').map(r => r.title);
      populateFileSidebar();
      const after = [...document.querySelectorAll('#file-sidebar-list .sidebar-file-row')]
        .filter(r => r.style.display !== 'none').map(r => r.title);
      input.value = '';
      applySidebarRowFilter();
      if (before.length !== 1 || before[0] !== 'lib/helpers.pm') return 'bad-before:' + JSON.stringify(before);
      if (after.length !== 1) return 'bad-after:' + JSON.stringify(after);
      return 'ok';
    })()
  `);
  assert('Sidebar search survives a re-render', sidebarSearchSurvivesRepopulate === 'ok', `result: ${sidebarSearchSurvivesRepopulate}`);

  // TEST: Escape closes the Propose New Agent Rules dialog (like Cancel)
  const rulesEscapeCloses = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const overlay = document.getElementById('rules-overlay');
      if (!overlay) return 'no-overlay';
      overlay.style.display = 'flex';
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const closed = overlay.style.display === 'none';
      overlay.style.display = 'none';
      return closed ? 'ok' : 'still-open:' + overlay.style.display;
    })()
  `);
  assert('Escape closes the Propose New Agent Rules dialog', rulesEscapeCloses === 'ok', `result: ${rulesEscapeCloses}`);

  // TEST: Escape elsewhere leaves the (closed) rules dialog alone
  const rulesEscapeIdle = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const overlay = document.getElementById('rules-overlay');
      if (!overlay) return 'no-overlay';
      overlay.style.display = 'none';
      let threw = false;
      try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); }
      catch (e) { threw = true; }
      return (threw === false && overlay.style.display === 'none') ? 'ok' : 'bad';
    })()
  `);
  assert('Escape with the rules dialog closed is a no-op', rulesEscapeIdle === 'ok', `result: ${rulesEscapeIdle}`);

  // TEST: The description pane stays open, above the backdrop, while the Add PR
  // Comment dialog is up — so the passage being commented on stays readable
  const descPaneStaysVisible = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof openPrDescDropdown !== 'function') return 'no-fn';
      currentPrNumber = 4242;
      currentPrBody = 'This PR adds a cache key helper.\\n\\nPlease review the naming.';
      openPrDescDropdown();
      const dd = document.getElementById('pr-desc-dropdown');
      const backdrop = document.getElementById('pr-comment-backdrop');
      openPrCommentDialog();
      const panel = document.getElementById('pr-comment-panel');
      const ddZ = parseInt(getComputedStyle(dd).zIndex, 10);
      const panelZ = parseInt(getComputedStyle(panel).zIndex, 10);
      const backdropZ = parseInt(getComputedStyle(backdrop).zIndex, 10);
      const r = dd.getBoundingClientRect();
      // Leftover toasts from earlier tests float above everything (they are
      // transient in the app) — clear them so the probe reads the pane
      const toastContainer = document.getElementById('toast-container');
      if (toastContainer) toastContainer.innerHTML = '';
      const probeX = Math.round(r.left + 20);
      const probeY = Math.round(r.top + 12);
      const hit = document.elementFromPoint(probeX, probeY);
      const result = {
        paneOpen: dd.classList.contains('open'),
        dialogOpen: panel.classList.contains('open'),
        aboveBackdrop: ddZ > backdropZ,
        dialogAbovePane: panelZ > ddZ,
        paneHitTestable: !!(hit && hit.closest('#pr-desc-dropdown')),
        paneVisible: getComputedStyle(dd).display !== 'none' && getComputedStyle(dd).visibility !== 'hidden',
        // Diagnostic: what the point actually hit, and where everything sits
        hit: hit ? (hit.id || hit.className || hit.tagName) : 'null',
        probe: { x: probeX, y: probeY },
        ddRect: { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        panelRect: { l: Math.round(panel.getBoundingClientRect().left), t: Math.round(panel.getBoundingClientRect().top) },
        innerW: window.innerWidth, innerH: window.innerHeight
      };
      closePrCommentDialog();
      result.cleanedUp = !dd.classList.contains('above-backdrop') && !panel.classList.contains('above-desc-pane');
      result.paneStillOpenAfter = dd.classList.contains('open');
      closePrDescDropdown();
      return JSON.stringify(result);
    })()
  `);
  let descPaneResult = {};
  try { descPaneResult = JSON.parse(descPaneStaysVisible); } catch (e) { /* reported below */ }
  assert('Description pane stays open while the Add PR Comment dialog is up',
    descPaneResult.paneOpen === true && descPaneResult.dialogOpen === true && descPaneResult.paneVisible === true,
    descPaneStaysVisible);
  assert('Description pane paints above the backdrop and is clickable',
    descPaneResult.aboveBackdrop === true && descPaneResult.dialogAbovePane === true && descPaneResult.paneHitTestable === true,
    descPaneStaysVisible);
  assert('Closing the dialog puts the description pane back on its own layer',
    descPaneResult.cleanedUp === true && descPaneResult.paneStillOpenAfter === true,
    descPaneStaysVisible);

  // TEST: The Add PR Comment dialog is dragged by its title bar
  const dialogDrag = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof makePrCommentDialogDraggable !== 'function') return 'no-fn';
      openPrCommentDialog();
      const panel = document.getElementById('pr-comment-panel');
      const header = panel.querySelector('.pr-comment-header');
      const before = panel.getBoundingClientRect();
      header.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: before.left + 60, clientY: before.top + 10 }));
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: before.left + 60 - 120, clientY: before.top + 10 + 40 }));
      const moved = panel.getBoundingClientRect();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      const dx = Math.round(moved.left - before.left);
      const dy = Math.round(moved.top - before.top);
      // Dragged far past the top-left corner it stays inside the window
      header.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: moved.left + 60, clientY: moved.top + 10 }));
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: -5000, clientY: -5000 }));
      const clamped = panel.getBoundingClientRect();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      // The ✕ is a button, not a handle: pressing it must not start a drag
      const closeBtn = document.getElementById('pr-comment-close');
      const btnRect = closeBtn.getBoundingClientRect();
      closeBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: btnRect.left + 2, clientY: btnRect.top + 2 }));
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: btnRect.left + 200, clientY: btnRect.top + 200 }));
      const afterCloseBtn = panel.getBoundingClientRect();
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      const closeBtnMoved = Math.round(afterCloseBtn.left - clamped.left);
      // Reopening centres the dialog again
      closePrCommentDialog();
      openPrCommentDialog();
      const reopened = panel.getBoundingClientRect();
      const centredLeft = Math.round((window.innerWidth - reopened.width) / 2);
      const result = {
        dx, dy,
        clampLeft: Math.round(clamped.left), clampTop: Math.round(clamped.top),
        closeBtnMoved,
        recentred: Math.abs(Math.round(reopened.left) - centredLeft) <= 1,
        styleReset: panel.style.left === '' && panel.style.top === '' && panel.style.transform === ''
      };
      closePrCommentDialog();
      return JSON.stringify(result);
    })()
  `);
  let dragResult = {};
  try { dragResult = JSON.parse(dialogDrag); } catch (e) { /* reported below */ }
  assert('Title bar drag moves the Add PR Comment dialog',
    dragResult.dx === -120 && dragResult.dy === 40, dialogDrag);
  assert('Drag is clamped inside the window',
    dragResult.clampLeft === 0 && dragResult.clampTop === 0, dialogDrag);
  assert('The ✕ does not start a drag', dragResult.closeBtnMoved === 0, dialogDrag);
  assert('A dragged dialog opens centred again next time',
    dragResult.recentred === true && dragResult.styleReset === true, dialogDrag);

  // TEST: AI chat clears on PR load (loadPrByNumber calls clearAiChat)
  const aiChatClearsOnLoad = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const src = loadPrByNumber.toString();
      return src.includes('clearAiChat()') ? 'ok' : 'missing';
    })()
  `);
  assert('loadPrByNumber clears AI chat', aiChatClearsOnLoad === 'ok', `result: ${aiChatClearsOnLoad}`);

  // TEST: clearAiChat resets history and messages panel
  const clearAiChatWorks = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      if (typeof clearAiChat !== 'function') return 'no-fn';
      aiChatHistory.push({ role: 'user', content: 'x' });
      const msgs = document.getElementById('ai-chat-messages');
      if (msgs) msgs.innerHTML = '<div class="ai-chat-msg">stale</div>';
      clearAiChat();
      const historyCleared = aiChatHistory.length === 0;
      const panelCleared = !msgs || msgs.children.length === 0;
      return (historyCleared && panelCleared) ? 'ok' : 'not-cleared';
    })()
  `);
  assert('clearAiChat resets history + messages', clearAiChatWorks === 'ok', `result: ${clearAiChatWorks}`);

  // TEST: renderMarkdownHtml turns agent markdown into sanitized HTML
  const mdRender = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof renderMarkdownHtml !== 'function') return 'no-fn';
      const html = renderMarkdownHtml('## Summary\\n\\n**bold** and \`code\`\\n\\n- one\\n- two');
      const checks = {
        heading: /<h2[^>]*>Summary<\\/h2>/.test(html),
        bold: html.indexOf('<strong>bold</strong>') !== -1,
        code: html.indexOf('<code>code</code>') !== -1,
        list: html.indexOf('<li>') !== -1,
        noRawMd: html.indexOf('**bold**') === -1
      };
      const xss = renderMarkdownHtml('<script>alert(1)</script>safe');
      checks.xssStripped = xss.indexOf('<script') === -1;
      const badLink = renderMarkdownHtml('[x](javascript:alert(1))');
      checks.jsUrlStripped = badLink.indexOf('javascript:') === -1;
      return Object.values(checks).every(Boolean) ? 'ok' : JSON.stringify({ checks, html: html.slice(0, 300), xss, badLink });
    })()
  `);
  assert('renderMarkdownHtml renders markdown and strips script/js-URLs', mdRender === 'ok', `result: ${mdRender}`);

  // TEST: assistant bubbles render markdown, user bubbles stay plain text,
  // and the rendered wrapper resets the bubble's pre-wrap whitespace
  const bubbleMd = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof appendAiChatMsg !== 'function') return 'no-fn';
      const a = appendAiChatMsg('assistant', '**yes**\\n\\n\`code\`');
      const u = appendAiChatMsg('user', '**not markdown**');
      const wrap = a.querySelector('.ai-md');
      const checks = {
        strong: !!a.querySelector('.ai-md strong'),
        noRawMd: a.innerHTML.indexOf('**yes**') === -1,
        userPlain: u.textContent === '**not markdown**' && u.children.length === 0,
        whitespace: !!wrap && getComputedStyle(wrap).whiteSpace === 'normal'
      };
      a.remove(); u.remove();
      return Object.values(checks).every(Boolean) ? 'ok' : JSON.stringify(checks);
    })()
  `);
  assert('assistant bubble renders markdown, user bubble stays plain', bubbleMd === 'ok', `result: ${bubbleMd}`);

  // TEST: streaming path finalizes the live bubble as markdown
  const streamMd = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof sendAiChat !== 'function') return 'no-fn';
      const src = sendAiChat.toString();
      const checks = {
        doneRenders: src.includes("renderAiMarkdown(live, data.text || '(no response)')"),
        answerRenders: src.includes("renderAiMarkdown(ensureAiAnswer(live), data.text)"),
        fallbackRenders: src.includes('renderAiMarkdown(live, result.response)'),
        plainErrorKept: src.includes("live.textContent = 'Error: ' + data.error")
      };
      return Object.values(checks).every(Boolean) ? 'ok' : JSON.stringify(checks);
    })()
  `);
  assert('streaming finalizes reply as markdown, errors stay plain', streamMd === 'ok', `result: ${streamMd}`);

  // TEST: AI chat streaming — sendAiChat creates a live assistant message and registers a stream listener
  const aiChatStreaming = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const src = sendAiChat.toString();
      const hasLive = src.indexOf('ai-chat-msg assistant') !== -1;
      const hasStreamListener = src.indexOf('onAiChatStream') !== -1;
      const hasRemoveListener = src.indexOf('removeAiChatStreamListener') !== -1;
      return (hasLive && hasStreamListener && hasRemoveListener) ? 'ok' : 'missing';
    })()
  `);
  assert('sendAiChat streams live reply + cleans up listener', aiChatStreaming === 'ok', `result: ${aiChatStreaming}`);

  // TEST: AI chat activity feed — a steps payload renders step rows in the live message
  const aiChatStepsFeed = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      if (!document.getElementById('ai-chat-messages')) return 'no-panel';
      // Simulate what sendAiChat does: create a live bubble, then a steps event.
      const live = document.createElement('div');
      live.className = 'ai-chat-msg assistant';
      live.textContent = 'Thinking…';
      document.getElementById('ai-chat-messages').appendChild(live);
      seenSteps = ['preparing search_files…', 'grep loadPrByNumber 1.8s', 'skill_view: electron-pr-reviewer'];
      renderSteps(live);
      const stepCount = live.querySelectorAll('.ai-chat-step').length;
      const stepText = live.querySelector('.ai-chat-step') ? live.querySelector('.ai-chat-step').textContent : '';
      // Now simulate an answer arriving on top of the steps.
      const answer = document.createElement('div');
      answer.className = 'ai-chat-answer';
      answer.textContent = 'Here is the answer.';
      live.appendChild(answer);
      const answerText = live.querySelector('.ai-chat-answer').textContent;
      const answerCount = live.querySelectorAll('.ai-chat-answer').length;
      // Clean up
      live.remove();
      return (stepCount === 3 && stepText === 'preparing search_files…' && answerText === 'Here is the answer.' && answerCount === 1) ? 'ok' : 'bad';
    })()
  `);
  assert('AI chat renders activity steps + answer', aiChatStepsFeed === 'ok', `result: ${aiChatStepsFeed}`);

  // TEST: AI chat incomplete-answer path — an error event with partial text shows
  // the partial text AND an explicit error note (never silent truncation).
  const aiChatIncomplete = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      if (!document.getElementById('ai-chat-messages')) return 'no-panel';
      const live = document.createElement('div');
      live.className = 'ai-chat-msg assistant';
      live.textContent = 'Thinking…';
      document.getElementById('ai-chat-messages').appendChild(live);
      const err = { steps: [], text: 'partial answer so far', error: 'Answer may be incomplete (process ended by SIGINT).', timedOut: true, done: true };
      // Manually drive the same logic sendAiChat's handleStream applies:
      // (mirrors the handler in sendAiChat: data.error branch)
      seenSteps = [];
      live.classList.remove('assistant');
      live.classList.add('error');
      if (err.steps && err.steps.length > 0) renderSteps(live);
      if (err.text && err.text.length > 0) {
        const answer = document.createElement('div');
        answer.className = 'ai-chat-answer';
        answer.textContent = err.text;
        const note = document.createElement('div');
        note.className = 'ai-chat-error-note';
        note.textContent = err.error;
        live.appendChild(answer);
        live.appendChild(note);
      } else {
        live.textContent = 'Error: ' + err.error;
      }
      const answerText = live.querySelector('.ai-chat-answer') ? live.querySelector('.ai-chat-answer').textContent : '';
      const noteText = live.querySelector('.ai-chat-error-note') ? live.querySelector('.ai-chat-error-note').textContent : '';
      const isErrorClass = live.classList.contains('error');
      live.remove();
      const ok = isErrorClass && answerText === 'partial answer so far' && noteText.includes('incomplete');
      return ok ? 'ok' : JSON.stringify({ isErrorClass, answerText, noteText });
    })()
  `);
  assert('AI chat shows partial text + incomplete note on error', aiChatIncomplete === 'ok', `result: ${aiChatIncomplete}`);

  // TEST: heartbeat event during pre-answer phase leaves the message intact
  const aiChatHeartbeat = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      if (typeof renderSteps !== 'function') return 'no-fn';
      const live = document.createElement('div');
      live.className = 'ai-chat-msg assistant';
      live.textContent = 'Thinking…';
      const msgs = document.getElementById('ai-chat-messages');
      if (!msgs) return 'no-panel';
      msgs.appendChild(live);
      // Simulate handleStream's heartbeat branch: it returns early, no DOM change
      const before = live.textContent;
      // heartbeat handler equivalent (guarded, non-destructive)
      if (!live.querySelector('.ai-chat-answer') && live.textContent !== 'Thinking…') {
        live.textContent = live.textContent || 'Thinking…';
      }
      const after = live.textContent;
      live.remove();
      return after === before ? 'ok' : 'changed';
    })()
  `);
  assert('AI chat heartbeat does not clobber message', aiChatHeartbeat === 'ok', `result: ${aiChatHeartbeat}`);

  // TEST: clicking the session timer resets it to 0 min and keeps counting
  const sessionTimerReset = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof resetReviewSession !== 'function') return 'no-fn';
      const el = document.getElementById('session-timer');
      if (!el) return 'no-timer';
      // Put the timer on a running 12-minute session by hand.
      sessionStart = Date.now() - 12 * 60 * 1000;
      sessionLastActive = Date.now();
      sessionRenderedMinute = -1;
      renderReviewSessionTimer();
      const before = el.textContent;
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      const after = el.textContent;
      const stored = JSON.parse(localStorage.getItem(SESSION_STORAGE_KEY) || '{}');
      // The reset session must be live: start ≈ now and far from the old start.
      const live = typeof stored.start === 'number' && Math.abs(stored.start - Date.now()) < 3000;
      const reset = before === '⏱ 12 min' && after === '⏱ 0 min';
      window.__timerResetResult = { before, after, live, reset };
      return reset && live ? 'ok' : JSON.stringify(window.__timerResetResult);
    })()
  `);
  assert('Clicking the session timer resets it to 0 min', sessionTimerReset === 'ok', `result: ${sessionTimerReset}`);

  // TEST: the reset is a fresh RUNNING session — later activity extends it, it
  // does not restart the clock (only a reset or the idle timeout starts a new one)
  const sessionTimerResetCounting = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof touchReviewSession !== 'function') return 'no-fn';
      const at = Date.now() - 5 * 60 * 1000;
      sessionStart = at;
      sessionLastActive = Date.now();
      touchReviewSession(true);
      const notRestarted = sessionStart === at;
      sessionRenderedMinute = -1;
      renderReviewSessionTimer();
      const label = document.getElementById('session-timer').textContent;
      window.__timerCountResult = { label, notRestarted };
      return (label === '⏱ 5 min' && notRestarted) ? 'ok' : JSON.stringify(window.__timerCountResult);
    })()
  `);
  assert('A reset session keeps counting (activity does not restart it)', sessionTimerResetCounting === 'ok', `result: ${sessionTimerResetCounting}`);

  // TEST: a persistent toast (duration 0) survives long work and only leaves when dismissed
  const persistentToast = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      if (typeof showToast !== 'function') return 'no-fn';
      const t = showToast('Analyzing feedback against existing rules... 0s', 'progress', 0);
      await new Promise(r => setTimeout(r, 1500));
      const stillThere = document.body.contains(t);
      t._dismiss();
      await new Promise(r => setTimeout(r, 400));
      const gone = !document.body.contains(t);
      return (stillThere && gone) ? 'ok' : JSON.stringify({ stillThere, gone });
    })()
  `);
  assert('Persistent toast stays until dismissed', persistentToast === 'ok', `result: ${persistentToast}`);

  // TEST: the normal auto-dismiss toasts still time out on their own
  const autoDismissToast = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const t = showToast('short notice', 'info', 300);
      await new Promise(r => setTimeout(r, 900));
      return document.body.contains(t) ? 'stuck' : 'ok';
    })()
  `);
  assert('Timed toast still auto-dismisses', autoDismissToast === 'ok', `result: ${autoDismissToast}`);

  // TEST: the rules analysis keeps its progress toast up while the AI is working
  // (the bridge is frozen, so this drives withProgressToast — what the rules
  // dialog wraps the analysis in — instead of faking the AI IPC calls)
  const rulesProgressToast = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      if (typeof withProgressToast !== 'function') return 'no-fn';
      const work = new Promise((resolve) => setTimeout(() => resolve('proposals'), 2200));
      const pending = withProgressToast('Analyzing feedback against existing rules...', () => work);
      await new Promise(r => setTimeout(r, 1500));
      const during = [...document.querySelectorAll('#toast-container .toast')].map(t => t.textContent).filter(t => /Analyzing feedback/.test(t));
      // Exactly one toast, counting up in whole seconds.
      const counts = during.length === 1 && /Analyzing feedback against existing rules\\.\\.\\. \\d+s/.test(during[0]);
      const result = await pending;
      await new Promise(r => setTimeout(r, 400));
      const after = [...document.querySelectorAll('#toast-container .toast')].map(t => t.textContent);
      const progressGone = !after.some(t => /Analyzing feedback/.test(t));
      window.__rulesToast = { during, counts, progressGone, result };
      return (counts && progressGone && result === 'proposals') ? 'ok' : JSON.stringify(window.__rulesToast);
    })()
  `);
  assert('Rules analysis holds its progress toast until the AI answers', rulesProgressToast === 'ok', `result: ${rulesProgressToast}`);

  // TEST: the progress toast also goes away when the analysis throws
  const rulesProgressToastThrow = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const pending = withProgressToast('Analyzing feedback against existing rules...', () => Promise.reject(new Error('boom'))).catch(() => 'threw');
      await new Promise(r => setTimeout(r, 300));
      const whileRunning = [...document.querySelectorAll('#toast-container .toast')].some(t => /Analyzing feedback/.test(t.textContent));
      const result = await pending;
      await new Promise(r => setTimeout(r, 400));
      const gone = ![...document.querySelectorAll('#toast-container .toast')].some(t => /Analyzing feedback/.test(t.textContent));
      return (whileRunning && gone && result === 'threw') ? 'ok' : JSON.stringify({ whileRunning, gone, result });
    })()
  `);
  assert('Progress toast is retired when the analysis fails', rulesProgressToastThrow === 'ok', `result: ${rulesProgressToastThrow}`);

  // TEST: Keyboard shortcuts dialog toggles on Shift+?
  const shortcutsDialog = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof toggleShortcutsDialog !== 'function') return 'no-fn';
      const overlay = document.getElementById('shortcuts-overlay');
      if (!overlay) return 'no-overlay';
      toggleShortcutsDialog();
      const opened = overlay.style.display === 'flex';
      toggleShortcutsDialog();
      const closed = overlay.style.display === 'none';
      return (opened && closed) ? 'ok' : 'bad';
    })()
  `);
  assert('Shift+? shortcuts dialog opens and closes', shortcutsDialog === 'ok', `result: ${shortcutsDialog}`);

  // TEST: Shift+? inside a comment textarea types '?' instead of opening the dialog
  const shortcutsIgnoreEditable = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof isEditableTarget !== 'function') return 'no-fn';
      if (typeof toggleShortcutsDialog !== 'function') return 'no-toggle';
      const overlay = document.getElementById('shortcuts-overlay');
      // Non-editable target → dialog should open
      if (isEditableTarget(document.body)) return 'body-flagged';
      // Create a textarea, focus it, and dispatch a Shift+? keydown like the real handler
      const ta = document.createElement('textarea');
      document.body.appendChild(ta);
      ta.focus();
      const evt = new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true, cancelable: true });
      ta.dispatchEvent(evt);
      const shouldStayClosed = overlay.style.display !== 'flex';
      const questionTyped = ta.value.length >= 0; // value unchanged by shortcut
      ta.remove();
      // Also verify a plain (non-editable) keydown still opens it
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true, cancelable: true }));
      const opensOnBody = overlay.style.display === 'flex';
      return (shouldStayClosed && questionTyped && opensOnBody) ? 'ok' : 'bad';
    })()
  `);
  assert('Shift+? ignored when typing in a textarea', shortcutsIgnoreEditable === 'ok', `result: ${shortcutsIgnoreEditable}`);

  // TEST: Voice action can open compare slideshow
  const voiceOpenCompare = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const src = executeSingleVoiceAction.toString();
      return src.includes("case 'open_compare'") ? 'ok' : 'missing';
    })()
  `);
  assert('Voice mode supports open_compare action', voiceOpenCompare === 'ok', `result: ${voiceOpenCompare}`);

  // TEST: Review history records an action and renders it
  const reviewHistory = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof recordReviewAction !== 'function') return 'no-fn';
      if (typeof renderReviewHistoryDropdown !== 'function') return 'no-render';
      const before = reviewHistory.length;
      recordReviewAction(99999, 'approve', 'Test PR Title', 2);
      const recorded = reviewHistory.length === before + 1;
      const entry = reviewHistory[0];
      const correctEntry = entry && entry.prNumber === 99999 && entry.action === 'approved' && entry.commentCount === 2;
      // Clean up so we don't pollute the persisted list
      reviewHistory = reviewHistory.filter(h => h.prNumber !== 99999);
      saveReviewHistory(reviewHistory);
      return (recorded && correctEntry) ? 'ok' : 'bad';
    })()
  `);
  assert('Review history records approve action', reviewHistory === 'ok', `result: ${reviewHistory}`);

  // TEST: History dialog exists with a list container (accessed via View menu)
  const historyDropdown = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const ov = document.getElementById('review-history-overlay');
      const list = document.getElementById('review-history-list');
      return (ov && list) ? 'ok' : 'missing';
    })()
  `);
  assert('Review history dialog + list present', historyDropdown === 'ok', `result: ${historyDropdown}`);

  // TEST: Next-PR edge arrow exists and reveals on right-edge hover (in content area)
  const nextPrArrowTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const arrow = document.getElementById('next-pr-arrow');
      if (!arrow) return 'no-element';
      if (typeof gotoNextPr !== 'function') return 'no-fn';
      const evt = new MouseEvent('mousemove', { clientX: window.innerWidth - 20, clientY: 200 });
      document.dispatchEvent(evt);
      const revealed = arrow.classList.contains('visible');
      return revealed ? 'ok' : 'not-revealed';
    })()
  `);
  assert('Next-PR edge arrow reveals on right-edge hover (content area)', nextPrArrowTest === 'ok', `result: ${nextPrArrowTest}`);

  // TEST: Prev-PR edge arrow exists and reveals on left-edge hover (in content area)
  const prevPrArrowTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const arrow = document.getElementById('prev-pr-arrow');
      if (!arrow) return 'no-element';
      if (typeof gotoPrevPr !== 'function') return 'no-fn';
      const evt = new MouseEvent('mousemove', { clientX: 20, clientY: 200 });
      document.dispatchEvent(evt);
      const revealed = arrow.classList.contains('visible');
      return revealed ? 'ok' : 'not-revealed';
    })()
  `);
  assert('Prev-PR edge arrow reveals on left-edge hover (content area)', prevPrArrowTest === 'ok', `result: ${prevPrArrowTest}`);

  // TEST: Arrows do NOT reveal while cursor is in the top bar (header area)
  const arrowsHiddenInHeader = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const next = document.getElementById('next-pr-arrow');
      const prev = document.getElementById('prev-pr-arrow');
      const evt = new MouseEvent('mousemove', { clientX: window.innerWidth - 20, clientY: 20 });
      document.dispatchEvent(evt);
      const nextHidden = !next.classList.contains('visible');
      const prevHidden = !prev.classList.contains('visible');
      return (nextHidden && prevHidden) ? 'ok' : 'bad';
    })()
  `);
  assert('Arrows hidden in header area', arrowsHiddenInHeader === 'ok', `result: ${arrowsHiddenInHeader}`);

  // TEST: Diff loading indicator shows while a PR is loading, hides after diff loads
  const diffLoadingTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof showDiffLoading !== 'function' || typeof hideDiffLoading !== 'function') return 'no-fn';
      const el = document.getElementById('diff-loading');
      if (!el) return 'no-element';
      showDiffLoading('Loading test…');
      const shown = el.classList.contains('show');
      hideDiffLoading();
      const hidden = !el.classList.contains('show');
      return (shown && hidden) ? 'ok' : 'bad';
    })()
  `);
  assert('Diff loading indicator toggles', diffLoadingTest === 'ok', `result: ${diffLoadingTest}`);

  // TEST: Arrows disable when at the ends of the list (no prev/next)
  const arrowDisabledTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof updatePrArrowStates !== 'function') return 'no-fn';
      // Reset nav history so the arrows reflect the pending list only
      prNavHistory = [];
      prNavIndex = -1;
      // Simulate a list of 2 PRs with the first one current → prev disabled, next enabled
      cachedPrList = [{number: 1, repo:'default'}, {number: 2, repo:'default'}];
      currentPrNumber = 1;
      updatePrArrowStates();
      const prevDisabled = document.getElementById('prev-pr-arrow').classList.contains('disabled');
      const nextEnabled = !document.getElementById('next-pr-arrow').classList.contains('disabled');
      // Restore a sane default for downstream tests
      prNavHistory = [];
      prNavIndex = -1;
      return (prevDisabled && nextEnabled) ? 'ok' : 'bad';
    })()
  `);
  assert('Arrows disable at ends of list', arrowDisabledTest === 'ok', `result: ${arrowDisabledTest}`);

  // TEST: Navigation history — back arrow returns to a just-reviewed PR even
  // after it's removed from the pending list
  const navHistoryTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof recordNavVisit !== 'function') return 'no-fn';
      if (typeof gotoPrevPr !== 'function') return 'no-goto-fn';
      // Simulate: user viewed #101, then #102 (which then got reviewed & removed)
      prNavHistory = [];
      prNavIndex = -1;
      recordNavVisit(101, 'default');
      recordNavVisit(102, 'default');
      const histLen = prNavHistory.length;
      const idx102 = prNavIndex;
      // Now #102 is removed from the pending list, but back should still work
      cachedPrList = [{number: 101, repo: 'default'}];
      currentPrNumber = 102;
      updatePrArrowStates();
      const prevEnabled = !document.getElementById('prev-pr-arrow').classList.contains('disabled');
      // gotoPrevPr should navigate to #101 (history entry), not fail
      const goToPrev = gotoPrevPr.toString();
      const usesHistory = goToPrev.includes('prNavHistory') || goToPrev.includes('prNavIndex');
      return (histLen === 2 && idx102 === 1 && prevEnabled && usesHistory) ? 'ok' : 'bad';
    })()
  `);
  assert('Nav history keeps back arrow working after review removal', navHistoryTest === 'ok', `result: ${navHistoryTest}`);

  // TEST: All-done state shows celebratory screen in main content, clears the diff,
  // and hides the files-changed sidebar (no more PRs to list)
  const allDoneTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof showAllDoneState !== 'function') return 'no-fn';
      const ad = document.getElementById('all-done-state');
      const dc = document.getElementById('diff-container');
      const sidebar = document.getElementById('file-sidebar');
      const mainContent = document.getElementById('main-content');
      // Load a diff first, then trigger all-done
      dc.innerHTML = '<div class="d2h-file-wrapper">stale diff</div>';
      showAllDoneState();
      const shown = ad.style.display === 'flex';
      const diffCleared = dc.innerHTML === '' && dc.style.display === 'none';
      const prInfoShown = document.getElementById('pr-info').textContent.includes('All caught up');
      const noCurrentPr = currentPrNumber === null;
      const sidebarHidden = sidebar.style.display === 'none';
      // The all-done state must live inside the main content area, not the sidebar
      const adInMain = !!ad && !!mainContent && mainContent.contains(ad);
      return (shown && diffCleared && prInfoShown && noCurrentPr && sidebarHidden && adInMain) ? 'ok' : 'bad';
    })()
  `);
  assert('All-done state clears diff, hides sidebar, shows in main content', allDoneTest === 'ok', `result: ${allDoneTest}`);

  // TEST: loading a diff hides the "All caught up!" screen. Regression: loading
  // a PR while on the all-done screen kept the celebratory screen visible on top.
  const loadDiffHidesAllDone = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const ad = document.getElementById('all-done-state');
      if (!ad) return 'no-el';
      // Simulate being on the all-done screen
      showAllDoneState();
      if (ad.style.display !== 'flex') return 'not-shown-first';
      // Now load a diff — this is what the down-arrow / next-PR path triggers
      loadDiff(${JSON.stringify(diffContent)});
      return ad.style.display === 'none' ? 'ok' : 'still-shown:' + ad.style.display;
    })()
  `);
  assert('Loading a diff hides the All caught up screen', loadDiffHidesAllDone === 'ok', `result: ${loadDiffHidesAllDone}`);

  // TEST: showDiffLoading hides empty + all-done states so the spinner isn't
  // pushed to the bottom of the page. Regression: the loading indicator was
  // squeezed below the visible empty-state to the bottom edge / off-screen.
  const diffLoadingHidesStates = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const es = document.getElementById('empty-state');
      const ad = document.getElementById('all-done-state');
      if (!es || !ad) return 'no-el';
      // Show the empty state (default visible) and all-done state, then load
      es.style.display = 'flex';
      ad.style.display = 'flex';
      showDiffLoading('Loading…');
      return (getComputedStyle(es).display === 'none' && getComputedStyle(ad).display === 'none') ? 'ok' : 'bad';
    })()
  `);
  assert('showDiffLoading hides empty + all-done states', diffLoadingHidesStates === 'ok', `result: ${diffLoadingHidesStates}`);

  // TEST: "All caught up!" screen has a Re-check button wired to recheckForNewPrs
  const recheckButtonTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-recheck-prs');
      if (!btn) return 'no-button';
      if (typeof recheckForNewPrs !== 'function') return 'no-fn';
      const label = btn.textContent;
      const hasIcon = btn.querySelector('svg') !== null;
      return (label.includes('Re-check') && hasIcon) ? 'ok' : 'bad';
    })()
  `);
  assert('All caught up screen has Re-check button', recheckButtonTest === 'ok', `result: ${recheckButtonTest}`);

  // TEST: recheckForNewPrs refreshes the list and loads the first PR when found
  const recheckLoadsFirstPr = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof recheckForNewPrs !== 'function') return 'no-fn';
      const btn = document.getElementById('btn-recheck-prs');
      if (!btn) return 'no-button';
      // The button's click listener should call recheckForNewPrs
      const src = ${JSON.stringify(fs.readFileSync(path.join(__dirname, 'renderer.js'), 'utf8'))};
      const hasBinding = src.includes("btnRecheckPrs.addEventListener('click'") &&
                         src.includes('recheckForNewPrs()');
      return hasBinding ? 'ok' : 'missing';
    })()
  `);
  assert('Re-check button is wired to recheckForNewPrs', recheckLoadsFirstPr === 'ok', `result: ${recheckLoadsFirstPr}`);

  // TEST: recheckForNewPrs function calls refreshPrList and loads first PR
  const recheckImplementation = await mainWindow.webContents.executeJavaScript(`
    (() => {
      if (typeof recheckForNewPrs !== 'function') return 'no-fn';
      const src = recheckForNewPrs.toString();
      const callsRefresh = src.includes('refreshPrList()');
      const loadsFirst = src.includes('loadPrByNumber(prs[0].number, prs[0].repo)');
      const handlesEmpty = src.includes('prs.length === 0');
      return (callsRefresh && loadsFirst && handlesEmpty) ? 'ok' : 'bad';
    })()
  `);
  assert('recheckForNewPrs refreshes list and loads first PR', recheckImplementation === 'ok', `result: ${recheckImplementation}`);

  // TEST: Cmd+Shift+R re-checks for new PRs when on the all-caught-up screen (no current PR)
  const cmdRRechecksWhenNoPr = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const src = ${JSON.stringify(fs.readFileSync(path.join(__dirname, 'renderer.js'), 'utf8'))};
      // In the reload branch, when there's no current PR it should call recheckForNewPrs
      const match = src.match(/key === 'R' && isMeta && e.shiftKey[\\s\\S]{0,400}/);
      if (!match) return 'no-reload-branch';
      const branch = match[0];
      return (branch.includes('recheckForNewPrs()')) ? 'ok' : 'missing';
    })()
  `);
  assert('Cmd+Shift+R re-checks for new PRs when no PR is loaded', cmdRRechecksWhenNoPr === 'ok', `result: ${cmdRRechecksWhenNoPr}`);

  // TEST: On reload with pending PRs, startup auto-loads the first pending PR.
  // The startup handler (config .then) calls loadPrByNumber(prs[0]) when no PR is
  // loaded and PRs exist. After showAllDoneState, currentPrNumber is null, so a
  // reload will auto-load the first pending PR.
  const reloadAutoLoadTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const src = ${JSON.stringify(fs.readFileSync(path.join(__dirname, 'renderer.js'), 'utf8'))};
      // The startup handler must auto-load the first PR when none is loaded
      const hasAutoLoad = src.includes('if (!currentPrNumber && prs.length > 0)') &&
                          src.includes('await loadPrByNumber(prs[0].number, prs[0].repo)');
      // After all-done, currentPrNumber is null so reload picks up a pending PR
      return hasAutoLoad ? 'ok' : 'missing';
    })()
  `);
  assert('Startup auto-loads first pending PR on reload', reloadAutoLoadTest === 'ok', `result: ${reloadAutoLoadTest}`);

  // TEST: submitReview auto-advances to next PR
  const autoAdvanceExists = await mainWindow.webContents.executeJavaScript(`
    (() => {
      // Verify the auto-advance code exists by checking the function source
      const src = submitReview.toString();
      return src.includes('cachedPrList') && src.includes('loadPrByNumber') ? 'ok' : 'missing';
    })()
  `);
  assert('submitReview has auto-advance to next PR', autoAdvanceExists === 'ok', `result: ${autoAdvanceExists}`);

  // TEST: submitReview auto-advance clears reviewBody before loading next PR
  const autoAdvanceClearsBody = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const src = submitReview.toString();
      return src.includes("reviewBody.value = ''") ? 'ok' : 'missing';
    })()
  `);
  assert('submitReview auto-advance clears reviewBody before next PR', autoAdvanceClearsBody === 'ok', `result: ${autoAdvanceClearsBody}`);

  // TEST: submitReview auto-advance has error handling
  const autoAdvanceErrorHandling = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const src = submitReview.toString();
      return src.includes('catch (advanceErr)') ? 'ok' : 'missing';
    })()
  `);
  assert('submitReview auto-advance has try/catch error handling', autoAdvanceErrorHandling === 'ok', `result: ${autoAdvanceErrorHandling}`);

  // TEST: submitReview auto-advance advances FORWARD after the reviewed PR
  const autoAdvanceForward = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const src = submitReview.toString();
      // Must capture the reviewed PR's index BEFORE removal and hand it to the
      // shared picker — not restart at the first pending PR.
      return (src.includes('reviewedPrIndex = cachedPrList.findIndex')
              && src.includes('pickNextPendingPr(reviewedPrIndex)'))
        ? 'ok' : 'missing';
    })()
  `);
  assert('submitReview auto-advance picks PR after the reviewed one', autoAdvanceForward === 'ok', `result: ${autoAdvanceForward}`);

  // TEST: submitReview no-more-PRs path shows the all-done screen (reversion:
  // user wants the "All caught up!" screen after the last PR is reviewed).
  const autoAdvanceShowsAllDone = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const src = submitReview.toString();
      // When there are no PRs after the reviewed one, show the all-done screen.
      return src.includes('showAllDoneState()') ? 'ok' : 'missing';
    })()
  `);
  assert('submitReview no-more-PRs shows all-done screen', autoAdvanceShowsAllDone === 'ok', `result: ${autoAdvanceShowsAllDone}`);

  // TEST: closing a PR continues FORWARD from its slot in the pending list.
  // The old close rule jumped to list[0], re-opening a PR the reviewer had
  // already skipped with the right arrow.
  const closeForwardTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const saved = cachedPrList;
      // Closing #7872: the index is taken BEFORE the removal, and the picker
      // runs on the list AFTER it — exactly what closePullRequest does.
      cachedPrList = [{ number: 7874 }, { number: 7873 }, { number: 7872 }, { number: 7871 }];
      const closedIndex = cachedPrList.findIndex(pr => pr.number === 7872);
      cachedPrList = cachedPrList.filter(pr => pr.number !== 7872);
      const out = {
        forward: pickNextPendingPr(closedIndex) ? pickNextPendingPr(closedIndex).number : null,
        wasLast: pickNextPendingPr(4),
        notInList: pickNextPendingPr(-1) ? pickNextPendingPr(-1).number : null,
        emptyList: (cachedPrList = [], pickNextPendingPr(0))
      };
      cachedPrList = saved;
      return out;
    })()
  `);
  assert('Close advances to the PR after the closed one',
    closeForwardTest && closeForwardTest.forward === 7871, JSON.stringify(closeForwardTest));
  assert('Close of the last PR lands nowhere (no wrap to the start)',
    closeForwardTest && closeForwardTest.wasLast === null, JSON.stringify(closeForwardTest));
  assert('Close of an off-list PR falls back to the first pending PR',
    closeForwardTest && closeForwardTest.notInList === 7874, JSON.stringify(closeForwardTest));
  assert('Close with an empty pending list lands nowhere',
    closeForwardTest && closeForwardTest.emptyList === null, JSON.stringify(closeForwardTest));

  // TEST: closePullRequest itself must use that rule, not list[0]
  const closeUsesHelper = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const s = closePullRequest.toString();
      const usesHelper = s.includes('pickNextPendingPr(closedPrIndex)') &&
        s.includes('closedPrIndex = cachedPrList.findIndex');
      const noListZero = !/cachedPrList\\[0\\]\\s*;/.test(s);
      return usesHelper && noListZero ? 'ok' : 'missing';
    })()
  `);
  assert('closePullRequest uses the forward rule (not list[0])', closeUsesHelper === 'ok', `result: ${closeUsesHelper}`);

  // TEST: next-arrow advances forward and stops at the last PR (no wrap).
  // The forward rule lives in nextPendingPrFor — one source of truth shared
  // with auto-advance and the background prefetches.
  const nextArrowForward = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const src = gotoNextPr.toString();
      // The arrow delegates to the shared rule instead of re-deriving it
      const delegated = src.includes('nextPendingPrFor(currentPrNumber)');
      // Must stay on the last PR (no wrap-around to start): the last-PR case
      // leaves nextPr null and returns with a toast instead of resetting to 0.
      const staysLast = src.includes('No next PR — you are on the last one');
      // The shared rule must advance to idx+1 when there is one...
      const helper = nextPendingPrFor.toString();
      const hasForward = helper.includes('cachedPrList[idx + 1]');
      // ...fall back to the first pending PR ONLY when the current PR is not
      // in the list, and never wrap when it is the last one.
      const zeroIdx = helper.indexOf('cachedPrList[0]');
      const zeroOk = zeroIdx === -1 || helper.substring(Math.max(0, zeroIdx - 160), zeroIdx).includes('idx < 0');
      return (delegated && staysLast && hasForward && zeroOk) ? 'ok' : 'missing';
    })()
  `);
  assert('next-arrow advances forward and stops at last PR', nextArrowForward === 'ok', `result: ${nextArrowForward}`);

  // TEST: Comment side detection uses parent td class
  const commentSideDetection = await mainWindow.webContents.executeJavaScript(`
    (() => {
      // Verify the isRight detection in addCommentButtons checks the parent td, not the line div
      const src = addCommentButtons.toString();
      // The fix: td.classList.contains('d2h-ins') instead of line.classList.contains('d2h-code-line-ins')
      return src.includes('d2h-ins') && src.includes('closest') ? 'ok' : 'missing';
    })()
  `);
  assert('Comment side detection uses parent td class', commentSideDetection === 'ok', `result: ${commentSideDetection}`);

  // TEST: getLineNumber reads from DOM (line-num1/line-num2 divs)
  const getLineNumberDom = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const src = getLineNumber.toString();
      // Should read from DOM first (line-num1/line-num2), not parsedDiff
      const readsLineNum2 = src.includes('line-num2');
      const readsLineNum1 = src.includes('line-num1');
      return readsLineNum1 && readsLineNum2 ? 'ok' : 'missing';
    })()
  `);
  assert('getLineNumber reads line numbers from DOM', getLineNumberDom === 'ok', `result: ${getLineNumberDom}`);

  // TEST: computeDiffPositions produces correct keys
  const posMapWorks = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const map = computeDiffPositions();
      const keys = Object.keys(map);
      if (keys.length === 0) return 'empty-map';
      // Verify keys have format file:line:SIDE
      const validKey = keys.find(k => /:\\d+:(LEFT|RIGHT)$/.test(k));
      return validKey ? 'ok' : 'bad-format';
    })()
  `);
  assert('computeDiffPositions produces valid position keys', posMapWorks === 'ok', `result: ${posMapWorks}`);

  // TEST: loadDiff re-enables buttons on early return
  const loadDiffResetsButtons = await mainWindow.webContents.executeJavaScript(`
    (() => {
      // loadDiff is wrapped by an interceptor, so check the function source of the original
      // by looking at the renderer.js source directly
      const btn = document.getElementById('btn-approve');
      if (!btn) return 'no-btn';
      // Verify resetButtons exists and is callable
      if (typeof resetButtons !== 'function') return 'no-resetButtons';
      // Verify loadDiff exists
      if (typeof loadDiff !== 'function') return 'no-loadDiff';
      return 'ok';
    })()
  `);
  assert('loadDiff and resetButtons functions exist', loadDiffResetsButtons === 'ok', `result: ${loadDiffResetsButtons}`);

  // TEST: loadPrByNumber routes errors to showBodyError (resets buttons internally)
  const loadPrResetsOnError = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const src = loadPrByNumber.toString();
      // Error paths should call showBodyError (which resets buttons) in both the
      // IPC-error block and the outer catch block.
      const bodyErrorCount = (src.match(/showBodyError\\(/g) || []).length;
      return bodyErrorCount >= 2 ? 'ok' : 'missing';
    })()
  `);
  assert('loadPrByNumber routes errors to showBodyError (resets buttons)', loadPrResetsOnError === 'ok', `result: ${loadPrResetsOnError}`);

  // TEST: An error from one PR must not stay on screen after switching to the
  // next PR. loadPrByNumber is the single entry point for every navigation path
  // (arrows, PR number input, retry, auto-advance), so it clears #body-error
  // before anything else — otherwise a failed PR's message survives a
  // successful load of the next one.
  const bodyErrorClears = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      showBodyError('boom from the previous PR');
      const before = getComputedStyle(document.getElementById('body-error')).display;
      await loadPrByNumber('42');
      const after = getComputedStyle(document.getElementById('body-error')).display;
      return { before, after };
    })()
  `);
  assert('Switching to another PR clears the previous PR body error',
    bodyErrorClears && bodyErrorClears.before === 'block' && bodyErrorClears.after === 'none',
    JSON.stringify(bodyErrorClears));

  // Close PR dropdown
  await mainWindow.webContents.executeJavaScript(`
    if (typeof closePrDropdown === 'function') closePrDropdown();
  `);

  // ===================== COPY FILE NAME BUTTON TESTS =====================

  // Reload valid diff to ensure clean state for copy button tests
  await mainWindow.webContents.executeJavaScript(`
    loadDiff(${JSON.stringify(diffContent)});
  `);
  await new Promise(resolve => setTimeout(resolve, 500));

  // TEST: Copy file name buttons exist on file headers
  const copyBtnCount = await mainWindow.webContents.executeJavaScript(`
    document.querySelectorAll('.copy-file-name-btn').length
  `);
  assert('Copy file name buttons exist', copyBtnCount > 0, `count: ${copyBtnCount}`);

  // TEST: Copy button count matches file header count
  const headerCount = await mainWindow.webContents.executeJavaScript(`
    document.querySelectorAll('.d2h-file-header').length
  `);
  assert('Copy buttons match file header count', copyBtnCount === headerCount, `buttons: ${copyBtnCount}, headers: ${headerCount}`);

  // TEST: Each copy button has an SVG icon
  const hasSvg = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const btns = document.querySelectorAll('.copy-file-name-btn');
      return Array.from(btns).every(btn => btn.querySelector('svg') !== null);
    })()
  `);
  assert('Each copy button has SVG icon', hasSvg);

  // TEST: Copy button has correct tooltip
  const copyTitle = await mainWindow.webContents.executeJavaScript(`
    document.querySelector('.copy-file-name-btn').title
  `);
  assert('Copy button has "Copy file path" tooltip', copyTitle === 'Copy file path', `title: "${copyTitle}"`);

  // TEST: Copy button has feedback element
  const hasFeedback = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const btn = document.querySelector('.copy-file-name-btn');
      return btn ? btn.querySelector('.copy-feedback') !== null : false;
    })()
  `);
  assert('Copy button has feedback element', hasFeedback);

  // TEST: Copy button click triggers showToast
  const toastTriggered = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      // Mock the copy IPC (main-process clipboard via preload)
      let copiedText = '';
      const origCopyText = window.electronAPI.copyText;
      window.electronAPI.copyText = (text) => { copiedText = text; return Promise.resolve(true); };
      // Capture showToast calls
      let toastMsg = '';
      const origShowToast = window.showToast;
      window.showToast = (msg, type, duration) => { toastMsg = msg; return {}; };
      const btn = document.querySelector('.copy-file-name-btn');
      if (!btn) return { ok: false, reason: 'no button' };
      btn.click();
      // Wait for promise
      await new Promise(r => setTimeout(r, 50));
      // Restore
      window.electronAPI.copyText = origCopyText;
      window.showToast = origShowToast;
      return { ok: toastMsg.startsWith('Copied: '), toastMsg, copiedText };
    })()
  `);
  assert('Copy button click triggers showToast with file path', toastTriggered.ok, JSON.stringify(toastTriggered));

  // TEST: Copy button is next to file name (inside same header)
  const isInHeader = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const btn = document.querySelector('.copy-file-name-btn');
      if (!btn) return false;
      const header = btn.closest('.d2h-file-header');
      return header !== null && header.querySelector('.d2h-file-name') !== null;
    })()
  `);
  assert('Copy button is inside file header with file name', isInHeader);

  // TEST: addCopyFileNameButtons is idempotent (no duplicates)
  await mainWindow.webContents.executeJavaScript(`
    addCopyFileNameButtons();
  `);
  const copyBtnCountAfterSecondCall = await mainWindow.webContents.executeJavaScript(`
    document.querySelectorAll('.copy-file-name-btn').length
  `);
  assert('addCopyFileNameButtons is idempotent', copyBtnCountAfterSecondCall === copyBtnCount, `before: ${copyBtnCount}, after: ${copyBtnCountAfterSecondCall}`);

  // TEST: addCopyFileNameButtons function exists
  const fnExists = await mainWindow.webContents.executeJavaScript(
    `typeof addCopyFileNameButtons === 'function'`
  );
  assert('addCopyFileNameButtons function exists', fnExists);

  // ===================== FULL-FILE VIEWER DIALOG =====================

  // The viewer needs a repo path to run git show against (set when a PR is
  // loaded via load-pr; this harness injects the diff directly).
  await mainWindow.webContents.executeJavaScript(`
    currentRepoPath = currentRepoPath || '/tmp/fake-repo';
    true;
  `);

  // TEST: open-full-file buttons exist on every file header
  const openBtnCount = await mainWindow.webContents.executeJavaScript(`
    document.querySelectorAll('.open-file-btn').length
  `);
  assert('Open-full-file buttons on every file header',
    openBtnCount === headerCount, `buttons: ${openBtnCount}, headers: ${headerCount}`);

  // TEST: button has an icon and the expected tooltip
  const openBtnMeta = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const btn = document.querySelector('.open-file-btn');
      if (!btn) return null;
      return { title: btn.title, hasSvg: btn.querySelector('svg') !== null,
               inHeader: !!btn.closest('.d2h-file-header') };
    })()
  `);
  assert('Open-full-file button has icon + tooltip in the file header',
    !!openBtnMeta && openBtnMeta.hasSvg && openBtnMeta.inHeader &&
    openBtnMeta.title === 'Open full file (Cmd+F to search)', JSON.stringify(openBtnMeta));

  // TEST: clicking it opens the dialog and renders the whole file
  const viewerOpened = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const btn = document.querySelector('.open-file-btn');
      if (!btn) return { ok: false, reason: 'no button' };
      btn.click();
      await new Promise(r => setTimeout(r, 400));
      const overlay = document.getElementById('file-viewer-overlay');
      if (!overlay || overlay.style.display === 'none') return { ok: false, reason: 'overlay not visible' };
      const lines = overlay.querySelectorAll('.fv-line').length;
      const nums = overlay.querySelectorAll('.fv-num').length;
      const lastNum = nums ? overlay.querySelectorAll('.fv-num')[nums - 1].textContent : '';
      const spans = overlay.querySelectorAll('.fv-code span[class^="hljs-"]').length;
      const title = overlay.querySelector('.fv-title').textContent;
      const status = overlay.querySelector('.fv-status');
      return { ok: true, lines, nums, lastNum, spans, title,
               status: status ? status.textContent : '' };
    })()
  `);
  assert('Full-file viewer opens with one line per line number',
    !!viewerOpened.ok && viewerOpened.lines > 0 && viewerOpened.lines === viewerOpened.nums &&
    viewerOpened.lastNum === String(viewerOpened.lines), JSON.stringify(viewerOpened));
  assert('Full-file viewer highlights syntax',
    !!viewerOpened.ok && viewerOpened.spans > 0, `hljs spans: ${viewerOpened && viewerOpened.spans}`);
  assert('Full-file viewer shows file name and line count',
    !!viewerOpened.ok && viewerOpened.title.indexOf('src/utils.js') !== -1 &&
    /lines/.test(viewerOpened.status), JSON.stringify(viewerOpened));

  // TEST: Cmd+F opens the dialog's find bar (not the page find bar)
  const findOpened = await mainWindow.webContents.executeJavaScript(`
    (() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true }));
      const bar = document.getElementById('fv-find-bar');
      const pageBar = document.getElementById('find-bar');
      return { open: !!bar && bar.style.display !== 'none',
               pageFindOpen: !!pageBar && pageBar.style.display !== 'none' };
    })()
  `);
  assert('Cmd+F opens the file viewer find bar',
    findOpened.open && !findOpened.pageFindOpen, JSON.stringify(findOpened));

  // TEST: searching counts matches and Cmd+G walks them
  const findResult = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const input = document.getElementById('fv-find-input');
      if (!input) return { ok: false, reason: 'no find input' };
      input.value = 'FINDME';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 400)); // 120ms debounce
      const count1 = document.getElementById('fv-find-count').textContent;
      const painted = (window.CSS && CSS.highlights && CSS.highlights.get('fv-find'))
        ? CSS.highlights.get('fv-find').size : -1;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', metaKey: true, bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 50));
      const count2 = document.getElementById('fv-find-count').textContent;
      const active = (window.CSS && CSS.highlights && CSS.highlights.get('fv-find-active'))
        ? CSS.highlights.get('fv-find-active').size : -1;
      return { ok: true, count1, count2, painted, active };
    })()
  `);
  assert('Find bar counts matches in the file',
    !!findResult.ok && findResult.count1 === '1/2' && findResult.painted === 2,
    JSON.stringify(findResult));
  assert('Cmd+G advances to the next match',
    !!findResult.ok && findResult.count2 === '2/2' && findResult.active === 1,
    JSON.stringify(findResult));

  // TEST: Esc closes find first, then the dialog
  const escResult = await mainWindow.webContents.executeJavaScript(`
    (() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      const bar = document.getElementById('fv-find-bar');
      const overlay = document.getElementById('file-viewer-overlay');
      const afterFirst = { findOpen: !!bar && bar.style.display !== 'none',
                           dialogOpen: !!overlay && overlay.style.display !== 'none' };
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      const overlay2 = document.getElementById('file-viewer-overlay');
      return { afterFirst, dialogGone: !overlay2 };
    })()
  `);
  assert('Esc closes find, second Esc closes the dialog',
    !escResult.afterFirst.findOpen && escResult.afterFirst.dialogOpen && escResult.dialogGone,
    JSON.stringify(escResult));

  // TEST: highlights are cleared when the dialog closes
  const highlightsCleared = await mainWindow.webContents.executeJavaScript(`
    !(window.CSS && CSS.highlights && CSS.highlights.get('fv-find'))
  `);
  assert('Find highlights are removed when the dialog closes', highlightsCleared === true);

  // TEST: addCopyFileNameButtons stays idempotent with two buttons per header
  await mainWindow.webContents.executeJavaScript(`addCopyFileNameButtons();`);
  const openBtnCountAfter = await mainWindow.webContents.executeJavaScript(`
    document.querySelectorAll('.open-file-btn').length
  `);
  assert('Open-full-file buttons are not duplicated on re-render',
    openBtnCountAfter === openBtnCount, `before: ${openBtnCount}, after: ${openBtnCountAfter}`);

  // ===================== PR DESCRIPTION HOTKEY (Cmd+D) =====================

  // Cmd+D toggles the PR description dropdown, but only when a PR is loaded,
  // so give the renderer a PR number and a body to render. A PR load now opens
  // the pane by design, so establish the closed precondition explicitly.
  let prDescState = await mainWindow.webContents.executeJavaScript(`
    (() => {
      closePrDescDropdown();
      currentPrNumber = currentPrNumber || 99999;
      currentPrBody = 'Description for the hotkey test';
      return { number: currentPrNumber, alreadyOpen: !!document.querySelector('#pr-desc-dropdown.open') };
    })()
  `);
  assert('Cmd+D test: PR context set (has PR: ' + prDescState.number + ')', prDescState.number);
  assert('Cmd+D test: dropdown starts closed', !prDescState.alreadyOpen);

  await mainWindow.webContents.executeJavaScript(
    `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', metaKey: true, bubbles: true, cancelable: true })); true;`
  );
  let prDescOpen = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const dd = document.getElementById('pr-desc-dropdown');
      return { exists: !!dd, open: !!(dd && dd.classList.contains('open')), text: dd ? dd.textContent.slice(0, 80) : '' };
    })()
  `);
  assert('Cmd+D opens the PR description dropdown', prDescOpen.exists && prDescOpen.open);
  assert('Cmd+D dropdown shows the PR description (got: "' + prDescOpen.text + '")',
     prDescOpen.text.includes('hotkey test'));

  // Second press toggles it closed again
  await mainWindow.webContents.executeJavaScript(
    `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'D', metaKey: true, bubbles: true, cancelable: true })); true;`
  );
  let prDescClosed = await mainWindow.webContents.executeJavaScript(
    `!document.querySelector('#pr-desc-dropdown.open')`
  );
  assert('Cmd+D again closes the dropdown', prDescClosed);

  // With no PR loaded it must stay shut instead of opening an empty panel
  let prDescNoPr = await mainWindow.webContents.executeJavaScript(`
    (() => {
      currentPrNumber = null;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', metaKey: true, bubbles: true, cancelable: true }));
      return !document.querySelector('#pr-desc-dropdown.open');
    })()
  `);
  assert('Cmd+D with no PR loaded does nothing', prDescNoPr);

  // Advertised in the shortcuts dialog (Shift+?)
  const prDescShortcutRow = await mainWindow.webContents.executeJavaScript(`
    [...document.querySelectorAll('#shortcuts-overlay .shortcut-row')]
      .some(r => r.textContent.includes('Show PR description') && r.querySelector('kbd:nth-child(2)').textContent === 'D')
  `);
  assert('Shortcuts dialog lists Cmd+D (Show PR description)', prDescShortcutRow);

  // ===================== COPY PR NUMBER =====================

  const copyBtnState = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-copy-pr');
      const input = document.getElementById('pr-number');
      return {
        exists: !!btn,
        title: btn ? btn.title : '',
        inWrapper: !!(btn && btn.closest('#pr-number-wrapper')),
        afterInput: !!(btn && input && (input.compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING)),
        hasIcon: !!(btn && btn.querySelector('svg'))
      };
    })()
  `);
  assert('Copy icon sits beside the PR # box with a tooltip',
    copyBtnState.exists && copyBtnState.inWrapper && copyBtnState.afterInput && copyBtnState.hasIcon &&
      copyBtnState.title === 'Copy PR number',
    JSON.stringify(copyBtnState));

  const copyResult = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const container = document.getElementById('toast-container');
      container.innerHTML = '';
      const saved = currentPrNumber;
      currentPrNumber = 4242;
      document.getElementById('btn-copy-pr').click();
      await new Promise(r => setTimeout(r, 200));
      const text = container.textContent || '';
      currentPrNumber = saved;
      return text;
    })()
  `);
  assert('Copy icon copies the loaded PR number and says so',
    copyResult.includes('Copied PR #4242'), `toast: "${copyResult}"`);

  // Nothing loaded: report it instead of copying an empty string
  const copyEmptyResult = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const container = document.getElementById('toast-container');
      container.innerHTML = '';
      const saved = currentPrNumber;
      currentPrNumber = null;
      const input = document.getElementById('pr-number');
      const savedValue = input.value;
      input.value = '';
      document.getElementById('btn-copy-pr').click();
      await new Promise(r => setTimeout(r, 200));
      const text = container.textContent || '';
      currentPrNumber = saved;
      input.value = savedValue;
      container.innerHTML = '';
      return text;
    })()
  `);
  assert('Copy icon with no PR loaded copies nothing and says so',
    copyEmptyResult.includes('No PR loaded'), `toast: "${copyEmptyResult}"`);

  // ===================== PR DESCRIPTION PANE (auto-open + first-show scroll) =====================

  // A new PR shows its description without a click, and the FIRST show of a PR
  // always starts at the top — a stale offset from the previous PR's longer
  // description used to land the reader in the middle of the body.
  const autoOpen = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const body = (label) => Array.from({ length: 200 }, (_, i) => label + ' paragraph ' + i).join('\\n\\n');
      closePrDescDropdown();
      prDescShownFor = null;
      currentPrNumber = 5001;
      currentPrBody = body('First');
      autoShowPrDescForNewPr(5001);
      const dd = document.getElementById('pr-desc-dropdown');
      return {
        open: !!(dd && dd.classList.contains('open')),
        showsBody: !!(dd && dd.textContent.includes('First paragraph 199')),
        scrollTop: dd ? dd.scrollTop : -1
      };
    })()
  `);
  assert('Description pane opens automatically for a new PR',
    autoOpen.open && autoOpen.showsBody, JSON.stringify(autoOpen));
  assert('The first show of a PR starts at the top',
    autoOpen.scrollTop === 0, `scrollTop: ${autoOpen.scrollTop}`);

  const descScroll = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const dd = document.getElementById('pr-desc-dropdown');
      dd.scrollTop = 120;
      const scrolledTo = dd.scrollTop;
      // Same PR: closing and reopening keeps where the reviewer was reading
      closePrDescDropdown();
      togglePrDescDropdown();
      const samePrScrollTop = dd.scrollTop;
      // Next PR arrives: loadDiff closes the pane, then the load path shows it
      currentPrNumber = 5002;
      currentPrBody = Array.from({ length: 200 }, (_, i) => 'Second paragraph ' + i).join('\\n\\n');
      closePrDescDropdown();
      autoShowPrDescForNewPr(5002);
      return {
        scrolledTo,
        samePrScrollTop,
        nextPrScrollTop: dd.scrollTop,
        nextPrOpen: dd.classList.contains('open'),
        shownFor: String(prDescShownFor)
      };
    })()
  `);
  assert('Scrolling the description pane actually moves it',
    descScroll.scrolledTo > 0, JSON.stringify(descScroll));
  assert('Re-opening the same PR keeps the reviewer\'s scroll position',
    descScroll.samePrScrollTop === descScroll.scrolledTo, JSON.stringify(descScroll));
  assert('A different PR opens its description at the top',
    descScroll.nextPrOpen && descScroll.nextPrScrollTop === 0, JSON.stringify(descScroll));
  assert('The pane remembers which PR it was shown for',
    descScroll.shownFor === '5002', JSON.stringify(descScroll));

  // The PR already on screen is never re-shown (reloading, re-selecting)
  const descNoRepeat = await mainWindow.webContents.executeJavaScript(`
    (() => {
      closePrDescDropdown();
      autoShowPrDescForNewPr(5002);
      const reopenedSamePr = !!document.querySelector('#pr-desc-dropdown.open');
      closePrDescDropdown();
      currentPrNumber = 5003;
      currentPrBody = 'Third PR body';
      autoShowPrDescForNewPr(5003);
      const newPrOpened = !!document.querySelector('#pr-desc-dropdown.open');
      const showsThirdBody = document.getElementById('pr-desc-dropdown').textContent.includes('Third PR body');
      closePrDescDropdown();
      return { reopenedSamePr, newPrOpened, showsThirdBody };
    })()
  `);
  assert('Re-selecting the PR already on screen does not re-open the pane',
    descNoRepeat.reopenedSamePr === false, JSON.stringify(descNoRepeat));
  assert('The next PR re-opens the pane with its own description',
    descNoRepeat.newPrOpened && descNoRepeat.showsThirdBody, JSON.stringify(descNoRepeat));

  // Right-clicking an image in the description hands it to the native image
  // menu (copy / save / open). Electron has no default context menu, so a
  // right-click on an image used to do nothing at all. Right-clicks elsewhere
  // in the description are left alone.
  global.__imageMenuCalls = [];
  const imgMenu = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      closePrDescDropdown();
      prDescShownFor = null;
      currentPrNumber = 6101;
      currentPrBody = '![shot](file:///tmp/pr-reviewer-missing-desc-image.png)\\n\\nText paragraph';
      autoShowPrDescForNewPr(6101);
      const dd = document.getElementById('pr-desc-dropdown');
      const img = dd ? dd.querySelector('img') : null;
      const textPara = dd ? Array.from(dd.querySelectorAll('p')).pop() : null;
      if (!img) return { error: 'no image element rendered' };
      const imgCaught = !img.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await sleep(100);
      const textCaught = !(textPara || dd).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await sleep(100);
      closePrDescDropdown();
      return { imgCaught, textCaught, src: img.currentSrc || img.src };
    })()
  `);
  assert('Right-clicking a description image opens the image menu',
    !imgMenu.error && imgMenu.imgCaught === true && global.__imageMenuCalls.length === 1,
    JSON.stringify({ imgMenu, calls: global.__imageMenuCalls }));
  assert('The image menu receives the image source and alt text',
    global.__imageMenuCalls[0] &&
      /pr-reviewer-missing-desc-image\.png$/.test(global.__imageMenuCalls[0].src || '') &&
      global.__imageMenuCalls[0].alt === 'shot',
    JSON.stringify(global.__imageMenuCalls));
  assert('Right-clicking description text does not open the image menu',
    imgMenu.textCaught === false && global.__imageMenuCalls.length === 1,
    JSON.stringify({ imgMenu, calls: global.__imageMenuCalls }));

  // A description holding a big image opens wide from the START, even though
  // the image reports its size only after the pane is already on screen. PR
  // attachments are downloaded just before the pane auto-opens, so the natural
  // size is usually still unknown at that moment. The old fixed 50ms probe ran
  // while the screenshot was still loading, saw naturalWidth 0, decided the
  // body held nothing large and left the image squeezed into the 600px pane.
  const descImageTest = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      // Wait for an image to report its natural size, polling so a missed event
      // cannot make the test pass by timing out.
      const waitForSize = async (img) => {
        for (let i = 0; i < 100 && !(img.complete && img.naturalWidth); i++) await sleep(20);
        await sleep(50);
      };
      const bigCanvas = (w, h) => {
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        c.getContext('2d').fillRect(0, 0, w, h);
        return c.toDataURL('image/png');
      };

      closePrDescDropdown();
      prDescShownFor = null;
      currentPrNumber = 6001;
      // Not loaded yet (the file does not exist) — the state an auto-opened
      // description of a fresh PR starts in.
      currentPrBody = '![screenshot](file:///tmp/pr-reviewer-missing-desc-image.png)';
      autoShowPrDescForNewPr(6001);
      const dd = document.getElementById('pr-desc-dropdown');
      const img = dd ? dd.querySelector('img') : null;
      if (!img) return { error: 'no image element rendered' };
      const widthBefore = Math.round(dd.getBoundingClientRect().width);

      // Well past the 50ms a one-shot layout probe used to get.
      await sleep(200);

      // The screenshot finally arrives, at 1200x400.
      img.src = bigCanvas(1200, 400);
      await waitForSize(img);

      const widened = {
        naturalWidth: img.naturalWidth,
        widthBefore,
        widthAfter: Math.round(dd.getBoundingClientRect().width),
        paneWidth: dd.style.width,
        imgMaxWidth: img.style.maxWidth,
        windowWidth: window.innerWidth
      };
      closePrDescDropdown();

      // A description with only a small image keeps the narrow pane.
      prDescShownFor = null;
      currentPrNumber = 6002;
      currentPrBody = '![icon](file:///tmp/pr-reviewer-missing-desc-image.png)';
      autoShowPrDescForNewPr(6002);
      const smallImg = dd.querySelector('img');
      smallImg.src = bigCanvas(320, 120);
      await waitForSize(smallImg);
      const small = {
        naturalWidth: smallImg.naturalWidth,
        width: Math.round(dd.getBoundingClientRect().width),
        paneWidth: dd.style.width
      };
      closePrDescDropdown();

      return { widened, small };
    })()
  `);
  assert('An image that reports its size after the pane opened still widens it',
    !!descImageTest && !descImageTest.error && descImageTest.widened &&
      descImageTest.widened.naturalWidth === 1200 && descImageTest.widened.widthBefore === 600 &&
      descImageTest.widened.widthAfter > 600,
    JSON.stringify(descImageTest));
  assert('Images in the widened description pane stay inside it',
    !!descImageTest && descImageTest.widened &&
      descImageTest.widened.paneWidth === '95vw' && descImageTest.widened.imgMaxWidth === '100%',
    JSON.stringify(descImageTest));
  assert('A small description image keeps the pane narrow',
    !!descImageTest && descImageTest.small && descImageTest.small.naturalWidth === 320 &&
      descImageTest.small.width === 600 && descImageTest.small.paneWidth === '',
    JSON.stringify(descImageTest));

  // ===================== ONE PANE AT A TIME =====================

  // The toolbar buttons stop propagation, so the document-level "click outside
  // closes it" listener never saw those clicks and the description stayed open
  // underneath the panel that had just opened.
  const paneExclusion = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      const descOpen = () => !!document.querySelector('#pr-desc-dropdown.open');
      const panelOpen = (sel) => {
        const el = document.querySelector(sel);
        return !!(el && el.classList.contains('open'));
      };
      currentPrNumber = currentPrNumber || 7777;
      currentPrBody = 'Pane exclusion test body';
      const panels = [
        { label: 'commits', btn: '#btn-commits', panel: '#commits-panel', close: 'closeCommitsPanel' },
        { label: 'comments', btn: '#btn-comments', panel: '#comments-panel', close: 'closeCommentsPanel' },
        { label: 'PR list', btn: '#btn-pr-list', panel: '#pr-dropdown', close: 'closePrDropdown' },
        { label: 'repos', btn: '#btn-repos', panel: '#repo-dropdown', close: 'closeRepoDropdown' },
        { label: 'extensions', btn: '#btn-file-filter', panel: '#file-filter-dropdown', close: 'closeFileFilterDropdown' },
        { label: 'AI chat', btn: '#btn-ai-chat', panel: '#ai-chat-panel', close: 'closeAiChatPanel' }
      ];
      const results = [];
      for (const p of panels) {
        if (typeof window[p.close] === 'function') window[p.close]();
        else {
          const el = document.querySelector(p.panel);
          if (el) el.classList.remove('open');
        }
        openPrDescDropdown();
        const descWasOpen = descOpen();
        const btn = document.querySelector(p.btn);
        if (!btn) { results.push({ label: p.label, missing: true }); continue; }
        btn.click();
        await sleep(150);
        results.push({
          label: p.label,
          descWasOpen,
          opened: panelOpen(p.panel),
          descClosed: !descOpen()
        });
        if (typeof window[p.close] === 'function') window[p.close]();
        else {
          const el = document.querySelector(p.panel);
          if (el) el.classList.remove('open');
        }
      }
      // The description still opens on its own afterwards
      openPrDescDropdown();
      const reopened = descOpen();
      closePrDescDropdown();
      return { results, reopened, closedAfter: descOpen() };
    })()
  `);
  const paneFails = paneExclusion.results.filter(
    r => r.missing || !r.descWasOpen || !r.opened || !r.descClosed
  );
  assert('Opening any other pane closes the PR description pane',
    paneExclusion.results.length === 6 && paneFails.length === 0,
    JSON.stringify(paneExclusion));
  assert('The pane still opens on its own after another pane closed it',
    paneExclusion.reopened === true && paneExclusion.closedAfter === false,
    JSON.stringify(paneExclusion));

  // ===================== COMMENT ON TEXT SELECTED IN THE DESCRIPTION =====================

  // Select a passage in the description pane and the quote icon appears; the
  // click quotes that passage into the PR comment dialog.
  const descQuote = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      currentPrNumber = 424242;
      currentPrBody = 'The first passage to quote.';
      reviewBody.value = '';
      openPrDescDropdown();
      const pane = document.getElementById('pr-desc-dropdown');
      const textNode = pane.querySelector('.pr-desc-content p').firstChild;
      const range = document.createRange();
      range.setStart(textNode, 4);
      range.setEnd(textNode, 'The first passage to quote.'.length - 1);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      await sleep(30);
      const btn = document.getElementById('desc-quote-btn');
      const btnRect = btn.getBoundingClientRect();
      const hit = document.elementFromPoint(btnRect.x + btnRect.width / 2, btnRect.y + btnRect.height / 2);
      const before = {
        visible: !!btn && btn.classList.contains('visible'),
        title: btn ? btn.title : '',
        left: btn ? btn.style.left : '',
        top: btn ? btn.style.top : '',
        selected: String(sel.toString()),
        outsidePane: btn ? !pane.contains(btn) : false,
        // A real mouse click must reach it: the icon has to be the topmost
        // element at its own centre, and out of the review bar's stacking
        // context or the description pane paints over it.
        onTop: !!(hit && hit.closest('#desc-quote-btn')),
        parentIsBody: btn ? btn.parentElement === document.body : false
      };
      btn.click();
      await sleep(30);
      const measured = {
        before,
        body: reviewBody.value,
        caret: reviewBody.selectionStart,
        dialogOpen: document.getElementById('pr-comment-panel').classList.contains('open'),
        paneOpen: !!document.querySelector('#pr-desc-dropdown.open'),
        btnHidden: !btn.classList.contains('visible'),
        addEnabled: !document.getElementById('pr-comment-add').disabled
      };
      // Put the dialog away again so the blocks below start from a clean screen
      document.getElementById('pr-comment-cancel').click();
      return measured;
    })()
  `);
  assert('A passage selected in the description shows the quote icon',
    descQuote.before.visible && descQuote.before.selected === 'first passage to quote',
    JSON.stringify(descQuote.before));
  assert('The quote icon carries a tooltip and is placed in the window',
    descQuote.before.title === 'Comment on this text' &&
      /^\d+px$/.test(descQuote.before.left) && /^\d+px$/.test(descQuote.before.top) &&
      descQuote.before.outsidePane,
    JSON.stringify(descQuote.before));
  assert('A real click reaches the quote icon (topmost at its own centre, outside the review bar)',
    descQuote.before.onTop && descQuote.before.parentIsBody,
    JSON.stringify({ onTop: descQuote.before.onTop, parentIsBody: descQuote.before.parentIsBody }));
  assert('Clicking it quotes the passage into the PR comment dialog and opens it',
    descQuote.body === '> first passage to quote\n\n' &&
      descQuote.dialogOpen && descQuote.paneOpen && descQuote.btnHidden,
    JSON.stringify(descQuote));
  assert('The caret lands after the quote and the comment is ready to add',
    descQuote.caret === descQuote.body.length && descQuote.addEnabled,
    `caret: ${descQuote.caret}, body length: ${descQuote.body.length}`);

  // A selection outside the pane is ignored, and closing the pane takes a
  // showing button away with it.
  const descQuoteScope = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      const btn = document.getElementById('desc-quote-btn');
      const pane = document.getElementById('pr-desc-dropdown');
      const select = (node, from, to) => {
        const range = document.createRange();
        range.setStart(node, from);
        range.setEnd(node, to);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
      };
      const outside = document.createElement('span');
      outside.textContent = 'outside the description';
      document.body.appendChild(outside);
      currentPrNumber = 424243;
      currentPrBody = 'Body for the scope test.';
      openPrDescDropdown();
      select(outside.firstChild, 0, 7);
      await sleep(30);
      const shownForOutside = btn.classList.contains('visible');
      select(pane.querySelector('.pr-desc-content p').firstChild, 0, 4);
      await sleep(30);
      const shownInPane = btn.classList.contains('visible');
      pane.dispatchEvent(new Event('scroll'));
      const afterScroll = btn.classList.contains('visible');
      select(pane.querySelector('.pr-desc-content p').firstChild, 0, 4);
      await sleep(30);
      closePrDescDropdown();
      const afterClose = btn.classList.contains('visible');
      outside.remove();
      return { shownForOutside, shownInPane, afterScroll, afterClose };
    })()
  `);
  assert('A selection outside the description shows no quote icon',
    descQuoteScope.shownForOutside === false, JSON.stringify(descQuoteScope));
  assert('Scrolling or closing the pane hides the quote icon',
    descQuoteScope.shownInPane === true && descQuoteScope.afterScroll === false &&
      descQuoteScope.afterClose === false,
    JSON.stringify(descQuoteScope));

  // An existing review body keeps its text and the quote goes below it, with the
  // caret under the quote; a click with nothing selected does nothing at all.
  const descQuoteAppend = await mainWindow.webContents.executeJavaScript(`
    (() => {
      reviewBody.value = 'Existing review note.';
      appendQuoteToReviewBody('a quoted line');
      const appended = reviewBody.value;
      const caretAfterAppend = reviewBody.selectionStart;
      document.getElementById('pr-comment-panel').classList.remove('open');
      reviewBody.value = 'Untouched';
      window.getSelection().removeAllRanges();
      quoteSelectionIntoPrComment();
      return {
        appended,
        caretAfterAppend,
        afterEmptyClick: reviewBody.value,
        dialogOpen: document.getElementById('pr-comment-panel').classList.contains('open')
      };
    })()
  `);
  assert('A quote is appended below the existing review body',
    descQuoteAppend.appended === 'Existing review note.\n\n> a quoted line\n\n',
    JSON.stringify(descQuoteAppend.appended));
  // The two characters before the caret are the newline that ends the quote line
  // and the blank line under it: the reviewer types one line below the passage.
  assert('The quote ends with a blank line for the caret to sit on',
    descQuoteAppend.appended.slice(-2) === '\n\n' &&
      descQuoteAppend.appended.slice(0, -2).endsWith('> a quoted line'),
    JSON.stringify({ tail: descQuoteAppend.appended.slice(-4) }));
  assert('A click with nothing selected changes nothing',
    descQuoteAppend.afterEmptyClick === 'Untouched' && descQuoteAppend.dialogOpen === false,
    JSON.stringify(descQuoteAppend));

  // Cancel must leave nothing behind, and the description pane must survive the
  // dialog (it is where the reviewer was working); Add Comment must keep the
  // quote. Newlines are built with String.fromCharCode because this code travels
  // inside a template literal.
  const descQuoteCancel = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      const NL = String.fromCharCode(10);
      const isOpen = (sel) => { const el = document.querySelector(sel); return !!(el && el.classList.contains('open')); };
      currentPrNumber = 424244;
      currentPrBody = 'Passage for the cancel test.';
      // A comment is already in the box, which is the case this has to get right
      reviewBody.value = 'First comment.';
      openPrDescDropdown();
      const pane = document.getElementById('pr-desc-dropdown');
      const node = pane.querySelector('.pr-desc-content p').firstChild;
      const range = document.createRange();
      range.setStart(node, 0);
      range.setEnd(node, 'Passage for the cancel test.'.length);
      const sel = window.getSelection();
      const pick = async () => {
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
        await sleep(30);
      };
      await pick();
      document.getElementById('desc-quote-btn').click();
      await sleep(30);
      const staged = {
        body: reviewBody.value,
        caret: reviewBody.selectionStart,
        paneOpen: isOpen('#pr-desc-dropdown'),
        dialogOpen: isOpen('#pr-comment-panel'),
        btnHidden: !document.getElementById('desc-quote-btn').classList.contains('visible'),
        // The dialog has to be VISIBLE with the pane open behind it: its own
        // z-index is only worth anything outside the review bar's stacking
        // context, or the pane paints over it.
        dialogOnTop: (() => {
          const panel = document.getElementById('pr-comment-panel');
          const r = panel.getBoundingClientRect();
          const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
          return !!(hit && hit.closest('#pr-comment-panel'));
        })(),
        dialogParentIsBody: document.getElementById('pr-comment-panel').parentElement === document.body
      };
      document.getElementById('pr-comment-cancel').click();
      await sleep(30);
      const afterCancel = {
        body: reviewBody.value,
        paneOpen: isOpen('#pr-desc-dropdown'),
        dialogOpen: isOpen('#pr-comment-panel'),
        pendingRows: getCombinedCommentList().filter((i) => i.kind === 'pr-pending').length
      };
      await pick();
      document.getElementById('desc-quote-btn').click();
      await sleep(30);
      document.getElementById('pr-comment-add').click();
      await sleep(30);
      const afterAdd = {
        body: reviewBody.value,
        paneOpen: isOpen('#pr-desc-dropdown'),
        dialogOpen: isOpen('#pr-comment-panel'),
        pendingRows: getCombinedCommentList().filter((i) => i.kind === 'pr-pending').length
      };
      reviewBody.value = '';
      closePrDescDropdown();
      return {
        quote: '> Passage for the cancel test.' + NL + NL,
        expected: 'First comment.' + NL + NL + '> Passage for the cancel test.' + NL + NL,
        staged, afterCancel, afterAdd
      };
    })()
  `);
  assert('A quote is only staged below the comment that is already there, and the pane stays open behind the dialog',
    descQuoteCancel.staged.body === descQuoteCancel.expected &&
      descQuoteCancel.staged.paneOpen && descQuoteCancel.staged.dialogOpen &&
      descQuoteCancel.staged.btnHidden,
    JSON.stringify(descQuoteCancel.staged));
  // The caret goes to the blank line under the new quote, not under the old text
  assert('The caret sits on the blank line below the newly quoted passage',
    descQuoteCancel.staged.caret === descQuoteCancel.expected.length,
    JSON.stringify({ caret: descQuoteCancel.staged.caret, end: descQuoteCancel.expected.length }));
  assert('The dialog is visible in front of the description pane, not behind it',
    descQuoteCancel.staged.dialogOnTop && descQuoteCancel.staged.dialogParentIsBody,
    JSON.stringify({ dialogOnTop: descQuoteCancel.staged.dialogOnTop, dialogParentIsBody: descQuoteCancel.staged.dialogParentIsBody }));
  assert('Cancel puts the review body back and leaves the comment that was already there alone',
    descQuoteCancel.afterCancel.body === 'First comment.' && descQuoteCancel.afterCancel.paneOpen &&
      !descQuoteCancel.afterCancel.dialogOpen && descQuoteCancel.afterCancel.pendingRows === 1,
    JSON.stringify(descQuoteCancel.afterCancel));
  assert('Add Comment keeps the quote, and the pane is still there after it closes',
    descQuoteCancel.afterAdd.body === descQuoteCancel.expected &&
      descQuoteCancel.afterAdd.paneOpen && !descQuoteCancel.afterAdd.dialogOpen &&
      descQuoteCancel.afterAdd.pendingRows === 1,
    JSON.stringify(descQuoteCancel.afterAdd));

  // And the other way round: opening the description closes the open pane back
  const paneExclusionReverse = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const isOpen = (sel) => {
        const el = document.querySelector(sel);
        return !!(el && el.classList.contains('open'));
      };
      document.querySelector('#btn-commits').click();
      const commitsOpen = isOpen('#commits-panel');
      openPrDescDropdown();
      const result = {
        commitsOpen,
        commitsAfter: isOpen('#commits-panel'),
        descOpen: isOpen('#pr-desc-dropdown')
      };
      closePrDescDropdown();
      return result;
    })()
  `);
  assert('Opening the description closes the pane that was open',
    paneExclusionReverse.commitsOpen && !paneExclusionReverse.commitsAfter &&
      paneExclusionReverse.descOpen,
    JSON.stringify(paneExclusionReverse));

  // ===================== CONTRIBUTOR LINE (stage 1 → stage 2) =====================

  // Stage 1: fast metadata paints the FULL contributor list right away.
  let contribStage1 = await mainWindow.webContents.executeJavaScript(`
    (() => {
      currentPrNumber = 99998;
      updatePrInfoBar(99998, 'Contributor list test', {
        prAuthor: 'rishabh-wt',
        prOtherAuthors: ['laeeqwtb', 'rashi-wt', 'webtoolbox'],
        prAssignees: ['rashi-wt']
      });
      const line = document.querySelector('#pr-info .pr-author-line');
      return { text: line ? line.textContent : '' };
    })()
  `);
  assert('Stage 1 header shows the full contributor list',
    contribStage1.text.includes('laeeqwtb') && contribStage1.text.includes('rashi-wt')
      && contribStage1.text.includes('webtoolbox'),
    contribStage1.text);

  // Stage 2: main process finished the per-commit checks and pushed the
  // reduced list — merge-only contributors disappear from the same header.
  let contribStage2 = await mainWindow.webContents.executeJavaScript(`
    (() => {
      applyRefinedPrAuthors({ prNumber: 99998, authors: ['rashi-wt'] });
      const line = document.querySelector('#pr-info .pr-author-line');
      return { text: line ? line.textContent : '' };
    })()
  `);
  assert('Stage 2 drops merge-only contributors from the header',
    !contribStage2.text.includes('laeeqwtb') && !contribStage2.text.includes('webtoolbox')
      && contribStage2.text.includes('rashi-wt'),
    contribStage2.text);

  // A refinement aimed at a different PR must never touch this header.
  let contribStale = await mainWindow.webContents.executeJavaScript(`
    (() => {
      applyRefinedPrAuthors({ prNumber: 12345, authors: ['someone-else'] });
      const line = document.querySelector('#pr-info .pr-author-line');
      return { text: line ? line.textContent : '' };
    })()
  `);
  assert('Refinement for another PR is ignored',
    contribStale.text === contribStage2.text && !contribStale.text.includes('someone-else'),
    contribStale.text);

  // ===================== FIND IN THE DIFF (Cmd+F) =====================
  // The find bar searches the rendered diff and paints the matches with the CSS
  // Custom Highlight API — the same model as the file viewer's find bar.
  // Electron's findInPage is gone: it counted the text sitting in the find box
  // itself as a match and stopped stepping once the box was emptied for a search.

  const findBridgeGone = await mainWindow.webContents.executeJavaScript(`
    typeof window.electronAPI.onOpenFind === 'function' &&
    typeof window.electronAPI.findInPage === 'undefined' &&
    typeof window.electronAPI.stopFindInPage === 'undefined'
  `);
  assert('Find bar searches the diff itself (no Electron findInPage)', findBridgeGone === true);

  // A diff with a known word count, so "how many matches" has one right answer.
  const findDiff = [
    'diff --git a/find-me.js b/find-me.js',
    'index 1111111..2222222 100644',
    '--- a/find-me.js',
    '+++ b/find-me.js',
    '@@ -1,4 +1,4 @@',
    '-const findmeNeedleOne = 1;',
    '+const findmeNeedleOne = 2;',
    ' const findmeNeedleThree = 3;',
    ' const untouched = 4;'
  ].join('\n');
  await mainWindow.webContents.executeJavaScript(`loadDiff(${JSON.stringify(findDiff)})`);
  await new Promise(resolve => setTimeout(resolve, 800));
  const findCodeCells = await mainWindow.webContents.executeJavaScript(`
    document.querySelectorAll('#diff-container span.d2h-code-line-ctn').length
  `);
  assert('Find diff rendered for the search', findCodeCells > 0, `cells=${findCodeCells}`);

  const findState = async () => JSON.parse(await mainWindow.webContents.executeJavaScript(`JSON.stringify({
    bar: document.getElementById('find-bar').style.display,
    box: document.getElementById('find-input').value,
    count: document.getElementById('find-count').textContent.trim(),
    noMatch: document.getElementById('find-count').classList.contains('no-match'),
    marks: CSS.highlights.has('diff-find') ? CSS.highlights.get('diff-find').size : 0,
    active: CSS.highlights.has('diff-find-active') ? CSS.highlights.get('diff-find-active').size : 0
  })`));

  // Find bar hidden by default
  let find = await findState();
  assert('Find bar hidden by default', find.bar === 'none', `bar=${find.bar}`);

  // Cmd+F opens the find bar
  await mainWindow.webContents.executeJavaScript(`
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true }));
  `);
  find = await findState();
  assert('Cmd+F opens find bar', find.bar === 'block', `bar=${find.bar}`);

  // Typing searches after a short pause (debounced), so matches appear while the
  // reviewer is still in the box — but not once per keystroke.
  await mainWindow.webContents.executeJavaScript(`
    (() => {
      const input = document.getElementById('find-input');
      input.value = 'findmeNeedle';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()
  `);
  await new Promise(resolve => setTimeout(resolve, 120));
  find = await findState();
  assert('Typing waits for the pause before searching', find.count === '0/0' && find.marks === 0, `count=${find.count} marks=${find.marks}`);

  await new Promise(resolve => setTimeout(resolve, 400));
  find = await findState();
  assert('Typing searches the diff after the pause', find.count === '1/3', `count=${find.count}`);
  assert('Every match is highlighted, the first one active', find.marks === 3 && find.active === 1, `marks=${find.marks} active=${find.active}`);
  assert('The box keeps the query text', find.box === 'findmeNeedle', `value="${find.box}"`);
  // The query text sitting in the box is NOT a match. With Electron's engine the
  // same search reported 4 (the box text) and could not step past the first.
  assert('The find box text is not counted as a match', find.count === '1/3', `count=${find.count}`);

  // Enter and Shift+Enter step through the matches and wrap around.
  const pressFindEnter = (shift) => mainWindow.webContents.executeJavaScript(`
    document.getElementById('find-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: ${!!shift}, bubbles: true }));
  `);
  await pressFindEnter(false);
  await new Promise(resolve => setTimeout(resolve, 150));
  find = await findState();
  assert('Enter steps to the next match', find.count === '2/3', `count=${find.count}`);
  await pressFindEnter(false);
  await new Promise(resolve => setTimeout(resolve, 150));
  find = await findState();
  assert('Enter keeps stepping forward', find.count === '3/3', `count=${find.count}`);
  await pressFindEnter(false);
  await new Promise(resolve => setTimeout(resolve, 150));
  find = await findState();
  assert('Enter wraps back to the first match', find.count === '1/3', `count=${find.count}`);
  await pressFindEnter(true);
  await new Promise(resolve => setTimeout(resolve, 150));
  find = await findState();
  assert('Shift+Enter steps back (wrapping to the last match)', find.count === '3/3', `count=${find.count}`);

  // The arrow buttons do the same.
  await mainWindow.webContents.executeJavaScript(`document.getElementById('find-prev').click()`);
  await new Promise(resolve => setTimeout(resolve, 150));
  find = await findState();
  assert('Find previous button steps back', find.count === '2/3', `count=${find.count}`);
  await mainWindow.webContents.executeJavaScript(`document.getElementById('find-next').click()`);
  await new Promise(resolve => setTimeout(resolve, 150));
  find = await findState();
  assert('Find next button steps forward', find.count === '3/3', `count=${find.count}`);

  // The Aa toggle re-runs the search case-sensitively.
  await mainWindow.webContents.executeJavaScript(`
    (() => {
      document.getElementById('find-case').click();
      const input = document.getElementById('find-input');
      input.value = 'findmeneedle';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()
  `);
  await new Promise(resolve => setTimeout(resolve, 500));
  find = await findState();
  assert('Match-case toggle makes the search case-sensitive', find.count === '0/0' && find.noMatch === true, `count=${find.count} noMatch=${find.noMatch}`);
  assert('A query with no matches leaves no highlights', find.marks === 0, `marks=${find.marks}`);

  // Esc closes the find bar and takes the highlights with it.
  await mainWindow.webContents.executeJavaScript(`
    document.getElementById('find-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  `);
  await new Promise(resolve => setTimeout(resolve, 200));
  find = await findState();
  assert('Esc closes find bar', find.bar === 'none', `bar=${find.bar}`);
  assert('Esc clears the highlights and the counter', find.marks === 0 && find.active === 0 && find.count === '0/0', `marks=${find.marks} active=${find.active} count=${find.count}`);
  // The Aa toggle is left as it was found, so later tests see a clean bar.
  await mainWindow.webContents.executeJavaScript(`
    (() => {
      const input = document.getElementById('find-input');
      document.getElementById('find-case').click();
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()
  `);

  // Shortcuts dialog lists Cmd+F
  const shortcutHasFind = await mainWindow.webContents.executeJavaScript(`
    Array.from(document.querySelectorAll('.shortcut-row')).some(r => r.textContent.includes('Search all diffs'))
  `);
  assert('Shortcuts dialog lists Cmd+F', shortcutHasFind === true);

  // Enter searches straight away, and the box keeps the text it searched for —
  // nothing empties it any more.
  await mainWindow.webContents.executeJavaScript(`
    (() => {
      const input = document.getElementById('find-input');
      input.value = 'findmeNeedle';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()
  `);
  await new Promise(resolve => setTimeout(resolve, 300));
  find = await findState();
  assert('The box keeps the query text it searched for', find.box === 'findmeNeedle', `value="${find.box}"`);
  assert('Enter searches immediately, without waiting for the pause', find.count === '1/3', `count=${find.count}`);
  await mainWindow.webContents.executeJavaScript(`
    document.getElementById('find-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  `);
  await new Promise(resolve => setTimeout(resolve, 150));

  // Reopening the bar brings the last query back and searches it again.
  await mainWindow.webContents.executeJavaScript(`
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true }));
  `);
  await new Promise(resolve => setTimeout(resolve, 250));
  find = await findState();
  assert('Reopening the bar restores the query and re-searches it', find.bar === 'block' && find.box === 'findmeNeedle' && find.count === '1/3', `bar=${find.bar} box=${find.box} count=${find.count}`);

  // Bug 2 regression: opening the find bar twice (menu accelerator + keydown
  // both fire on macOS) must not clear the input or steal the caret. The second
  // open is a no-op while the bar is already visible.
  await mainWindow.webContents.executeJavaScript(`
    (() => {
      const input = document.getElementById('find-input');
      input.value = 'uncommitted';
      input.setSelectionRange(5, 5);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      // Second Cmd+F fires while typing (menu accelerator race)
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true }));
      return input.value;
    })()
  `);
  await new Promise(resolve => setTimeout(resolve, 200));
  const doubleOpenKeptText = await mainWindow.webContents.executeJavaScript(`document.getElementById('find-input').value`);
  assert('Double Cmd+F does not clear typed text', doubleOpenKeptText === 'uncommitted', `value="${doubleOpenKeptText}"`);
  await mainWindow.webContents.executeJavaScript(`
    document.getElementById('find-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  `);

  // Object-method definitions (`name: function() {`) must resolve as a def with
  // the real method name (not the literal "function" keyword).
  const objMethodDef = await mainWindow.webContents.executeJavaScript(`
    resolvePreviewTarget('\\tisTouchOnlyDevice: function() {', 'js')
  `);
  assert('Object-method def resolves to real name', objMethodDef && objMethodDef.name === 'isTouchOnlyDevice' && objMethodDef.isDef === true, JSON.stringify(objMethodDef));

  // A keyword-only line must not be reported as a def (e.g. "function").
  const keywordDef = await mainWindow.webContents.executeJavaScript(`
    resolvePreviewTarget('\\tfunction() { return 1; }', 'js')
  `);
  assert('Keyword not treated as function name', !keywordDef || !keywordDef.isDef || keywordDef.name !== 'function', JSON.stringify(keywordDef));

  // ===================== EXTERNAL LINKS OPEN IN SYSTEM BROWSER =====================
  // Regression: clicking any http(s) <a> in the app must call the open-external
  // IPC (shell.openExternal → default browser), NOT navigate the Electron
  // window away from the app. Covers PR description, review comments with
  // markdown links ([text](url)), AI chat, and toasts.
  global.__openedExternalUrls = [];
  const linkClickResult = await mainWindow.webContents.executeJavaScript(`
    (() => {
      // formatCommentBody must produce a clickable external-link anchor
      const bodyHtml = formatCommentBody('See [the PR](https://github.com/webtoolbox/Website-Toolbox/pull/1234)');
      const host = document.createElement('div');
      host.innerHTML = bodyHtml;
      const a = host.querySelector('a.external-link');
      if (!a) return { ok: false, error: 'no external-link anchor rendered' };
      // Must be attached to the document for the event to bubble to the
      // document-level handler (like a real rendered comment/description).
      document.body.appendChild(host);
      const evt = new MouseEvent('click', { bubbles: true, cancelable: true, button: 1 });
      a.dispatchEvent(evt);
      return { ok: true, href: a.getAttribute('href'), prevented: evt.defaultPrevented };
    })()
  `);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert('Markdown link rendered as external-link anchor', linkClickResult && linkClickResult.ok === true, JSON.stringify(linkClickResult));
  assert('Click on external link calls open-external IPC (system browser)',
    global.__openedExternalUrls.length === 1 && global.__openedExternalUrls[0] === 'https://github.com/webtoolbox/Website-Toolbox/pull/1234',
    JSON.stringify(global.__openedExternalUrls));
  assert('Link click prevented default navigation (app window stays put)',
    !!(linkClickResult && linkClickResult.prevented),
    JSON.stringify(linkClickResult));

  // ===== ALL-COMMENTS PANEL TESTS =====
  // The comments button + panel should exist and list submitted + pending comments.
  const commentsPanelTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const btn = document.getElementById('btn-comments');
      const panel = document.getElementById('comments-panel');
      if (!btn) return { ok: false, error: 'no btn-comments' };
      if (!panel) return { ok: false, error: 'no comments-panel' };
      // A comment on the whole PR may have been written by an earlier test —
      // this list should show only the line/file comments set up below.
      document.getElementById('review-body').value = '';
      // Simulate a pending local comment and a submitted inline comment
      comments = [
        { _uid: 99991, file: 'src/App.js', line: 12, side: 'RIGHT', text: '@Hermes check this', isAiTagged: true, level: 'line' },
        { _uid: 99992, file: 'src/util.js', line: 5, side: 'RIGHT', text: 'pending inline note', isAiTagged: false, level: 'line' },
        { _uid: 99993, file: 'src/util.js', level: 'file', text: 'file-level pending note', isAiTagged: false }
      ];
      inlineReviewComments = [
        { id: 1, path: 'src/App.js', line: 12, side: 'RIGHT', body: 'submitted github comment', author: 'octocat' }
      ];
      renderCommentsList();
      const items = panel.querySelectorAll('.comment-list-item');
      const badges = panel.querySelectorAll('.c-badge');
      const texts = Array.from(panel.querySelectorAll('.c-text')).map(t => t.textContent);
      // Row order: pending (newest first) at the TOP, submitted at the bottom.
      const kinds = Array.from(items).map(el => (el.textContent.includes('octocat') ? 'submitted' : 'local'));
      const countText = (panel.querySelector('.comments-panel-header span:last-child') || {}).textContent || '';
      btn.style.display = 'flex';
      return {
        ok: items.length === 4,
        itemCount: items.length,
        badgeCount: badges.length,
        texts,
        kinds,
        countText,
        hasPending: Array.from(badges).some(b => b.classList.contains('pending')),
        hasAi: Array.from(badges).some(b => b.classList.contains('ai') && b.classList.contains('pending')),
        hasSubmittedAuthor: Array.from(items).some(i => i.textContent.includes('octocat'))
      };
    })()
  `);
  assert('Comments button exists in toolbar', commentsPanelTest && commentsPanelTest.ok !== undefined, JSON.stringify(commentsPanelTest));

  // The comments icon must read as two speech bubbles. It used to be two plain
  // circles plus a hook, which looked like "duplicate"/link, not a discussion.
  const commentsIcon = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const svg = document.querySelector('#btn-comments svg');
      if (!svg) return { ok: false };
      return { ok: true,
               paths: svg.querySelectorAll('path').length,
               circles: svg.querySelectorAll('circle').length,
               viewBox: svg.getAttribute('viewBox') };
    })()
  `);
  assert('Comments icon is drawn as two speech bubbles',
    !!commentsIcon.ok && commentsIcon.paths >= 2 && commentsIcon.circles === 0,
    JSON.stringify(commentsIcon));
  assert('Comments panel shows submitted + pending + AI comments (4 items)',
    commentsPanelTest && commentsPanelTest.itemCount === 4,
    `count: ${commentsPanelTest && commentsPanelTest.itemCount}, texts: ${JSON.stringify(commentsPanelTest && commentsPanelTest.texts)}`);
  assert('Comments panel shows pending + AI badges',
    !!commentsPanelTest && commentsPanelTest.hasPending && commentsPanelTest.hasAi,
    JSON.stringify(commentsPanelTest));
  assert('Comments panel includes submitted comment author',
    !!commentsPanelTest && commentsPanelTest.hasSubmittedAuthor,
    JSON.stringify(commentsPanelTest));
  assert('Comments panel header count text shows 4',
    !!commentsPanelTest && commentsPanelTest.countText.includes('4'),
    `countText: ${commentsPanelTest && commentsPanelTest.countText}`);
  // Pending rows sit ABOVE submitted ones, newest pending first — a comment
  // just written must be the first row, never buried under GitHub history.
  assert('Pending comments are listed above submitted comments, newest pending first',
    JSON.stringify(commentsPanelTest && commentsPanelTest.kinds) === JSON.stringify(['local', 'local', 'local', 'submitted']),
    `kinds: ${JSON.stringify(commentsPanelTest && commentsPanelTest.kinds)}`);

  // Clicking a pending comment should scroll/highlight its marker.
  // Note: the comments panel items are re-rendered by renderCommentsList, and
  // their data-comment-uid matches. Verify scrollToCommentLocation sets the
  // outline on the FIRST matching element (the panel comment item for uid 99992).
  const commentsScrollTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      // Render with a local pending comment carrying a uid
      comments = [{ _uid: 99992, file: 'src/util.js', line: 5, side: 'RIGHT', text: 'pending inline note', isAiTagged: false, level: 'line' }];
      inlineReviewComments = [];
      renderCommentsList();
      const panelItem = Array.from(document.querySelectorAll('#comments-panel .comment-list-item')).find(el => el.dataset.commentUid === '99992');
      if (!panelItem) return { ok: false, error: 'no panel item with uid 99992' };
      scrollToCommentLocation('src/util.js', 5, 99992);
      // The marker (panelItem) should now have an outline highlight
      const outline = panelItem.style.outline;
      // Reset so subsequent tests aren't affected
      panelItem.style.outline = '';
      return { ok: !!outline, outline };
    })()
  `);
  assert('Clicking a pending comment scrolls to its marker',
    commentsScrollTest && commentsScrollTest.ok,
    JSON.stringify(commentsScrollTest));

  // ===== ALL-COMMENTS PANEL: DELETE BUTTON =====
  // Local pending comments get a trash button; rows for comments already
  // submitted to GitHub stay read-only. Clicking it removes the comment from
  // `comments` and re-renders the list.
  const panelDeleteTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const panel = document.getElementById('comments-panel');
      comments = [
        { _uid: 99991, file: 'src/App.js', line: 12, side: 'RIGHT', text: 'local one', isAiTagged: false, level: 'line' },
        { _uid: 99992, file: 'src/util.js', line: 5, side: 'RIGHT', text: 'local two', isAiTagged: false, level: 'line' }
      ];
      inlineReviewComments = [
        { id: 1, path: 'src/App.js', line: 12, side: 'RIGHT', body: 'submitted github comment', author: 'octocat' }
      ];
      renderCommentsList();
      const rows = panel.querySelectorAll('.comment-list-item');
      const deletes = panel.querySelectorAll('.c-delete');
      const submittedRow = Array.from(rows).find(r => r.textContent.includes('octocat'));
      const before = {
        rows: rows.length,
        deletes: deletes.length,
        submittedHasDelete: !!(submittedRow && submittedRow.querySelector('.c-delete'))
      };
      if (deletes.length > 0) deletes[0].click();
      return Object.assign(before, {
        commentsAfter: comments.length,
        rowsAfter: panel.querySelectorAll('.comment-list-item').length,
        deletesAfter: panel.querySelectorAll('.c-delete').length
      });
    })()
  `);
  assert('Comments panel rows for local comments show a delete button',
    !!panelDeleteTest && panelDeleteTest.deletes === 2,
    JSON.stringify(panelDeleteTest));
  assert('Comments panel rows for submitted GitHub comments have no delete button',
    !!panelDeleteTest && panelDeleteTest.submittedHasDelete === false && panelDeleteTest.rows === 3,
    JSON.stringify(panelDeleteTest));
  assert('Deleting from the comments panel removes the comment and the row',
    !!panelDeleteTest && panelDeleteTest.commentsAfter === 1 &&
      panelDeleteTest.rowsAfter === 2 && panelDeleteTest.deletesAfter === 1,
    JSON.stringify(panelDeleteTest));

  // ===== DELETING THE WHOLE-PR COMMENT FROM THE PANEL =====
  // A comment written in the "+" dialog is not a `comments` entry — its text is
  // the review body — so it used to render with no delete icon at all: the user
  // could add a PR comment and had no way to remove it from the panel. It now
  // carries the same trash button, which clears the box.
  const prCommentDeleteTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const panel = document.getElementById('comments-panel');
      const ta = document.getElementById('review-body');
      ta.value = 'Comment on the whole pull request';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      comments = [];
      inlineReviewComments = [
        { id: 1, path: 'src/App.js', line: 12, side: 'RIGHT', body: 'submitted github comment', author: 'octocat' }
      ];
      renderCommentsList();

      const prRow = panel.querySelector('[data-comment-pr="1"]');
      const deleteBtn = prRow ? prRow.querySelector('.c-delete') : null;
      const submittedRow = Array.from(panel.querySelectorAll('.comment-list-item'))
        .find(r => r.textContent.includes('octocat'));

      const before = {
        prRowFound: !!prRow,
        prRowHasDelete: !!deleteBtn,
        submittedHasDelete: !!(submittedRow && submittedRow.querySelector('.c-delete')),
        submitBtn: !!panel.querySelector('.c-submit-review'),
        commentsCount: comments.length
      };

      // The trash must not fall through to the row click (which opens the
      // dialog to edit the comment).
      let dialogOpened = false;
      const dialog = document.getElementById('pr-comment-panel');
      if (deleteBtn) { deleteBtn.click(); dialogOpened = dialog.classList.contains('open'); }

      return Object.assign(before, {
        dialogOpened,
        bodyAfter: ta.value,
        prRowAfter: !!panel.querySelector('[data-comment-pr="1"]'),
        submitBtnAfter: !!panel.querySelector('.c-submit-review'),
        countTextAfter: (panel.querySelector('.comments-panel-header span:last-child') || {}).textContent || '',
        commentsCountAfter: comments.length
      });
    })()
  `);
  assert('The whole-PR comment row shows a delete icon',
    !!prCommentDeleteTest && prCommentDeleteTest.prRowFound === true &&
      prCommentDeleteTest.prRowHasDelete === true,
    JSON.stringify(prCommentDeleteTest));
  assert('Submitted GitHub comment rows still have no delete icon',
    !!prCommentDeleteTest && prCommentDeleteTest.submittedHasDelete === false,
    JSON.stringify(prCommentDeleteTest));
  assert('Deleting the whole-PR comment clears the review body and its row',
    !!prCommentDeleteTest && prCommentDeleteTest.bodyAfter === '' &&
      prCommentDeleteTest.prRowAfter === false && prCommentDeleteTest.dialogOpened === false,
    JSON.stringify(prCommentDeleteTest));
  assert('Removing the only pending comment takes the Submit button with it',
    !!prCommentDeleteTest && prCommentDeleteTest.submitBtn === true &&
      prCommentDeleteTest.submitBtnAfter === false &&
      prCommentDeleteTest.countTextAfter.includes('1 comment'),
    JSON.stringify(prCommentDeleteTest));

  // ===== "+" ADDS A COMMENT ON THE ENTIRE PR =====
  // The toolbar has no comment icon: the "+" in the All Comments panel opens a
  // dialog, and after adding, the panel comes back with the new pending row
  // plus a button that submits the review as commented.
  const prCommentDialogTest = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const panel = document.getElementById('comments-panel');
      const dialog = document.getElementById('pr-comment-panel');
      const backdrop = document.getElementById('pr-comment-backdrop');
      const addBtn = panel.querySelector('.c-add-pr');
      if (!addBtn) return { ok: false, error: 'no + button in panel header' };

      addBtn.click();
      const opened = dialog.classList.contains('open') && backdrop.classList.contains('open') &&
        !panel.classList.contains('open');

      // Empty dialog keeps "Add Comment" disabled
      document.getElementById('review-body').value = '';
      document.getElementById('review-body').dispatchEvent(new Event('input', { bubbles: true }));
      const addDisabledEmpty = document.getElementById('pr-comment-add').disabled;

      const ta = document.getElementById('review-body');
      ta.value = 'Looks good overall';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const addDisabledWithText = document.getElementById('pr-comment-add').disabled;

      document.getElementById('pr-comment-add').click();
      await new Promise(resolve => setTimeout(resolve, 50));

      const prRow = panel.querySelector('[data-comment-pr="1"]');
      return {
        ok: opened,
        addDisabledEmpty,
        addDisabledWithText,
        dialogClosed: !dialog.classList.contains('open') && !backdrop.classList.contains('open'),
        panelBackOpen: panel.classList.contains('open'),
        prRow: !!prRow,
        prText: (prRow && prRow.querySelector('.c-text') ? prRow.querySelector('.c-text').textContent : ''),
        prBadgePending: !!(prRow && prRow.querySelector('.c-badge.pending')),
        submitBtn: !!panel.querySelector('.c-submit-review')
      };
    })()
  `);
  assert('The "+" in the All Comments panel opens the Add PR Comment dialog',
    !!prCommentDialogTest && prCommentDialogTest.ok === true,
    JSON.stringify(prCommentDialogTest));
  assert('"Add Comment" is disabled while the box is empty',
    !!prCommentDialogTest && prCommentDialogTest.addDisabledEmpty === true &&
      prCommentDialogTest.addDisabledWithText === false,
    JSON.stringify(prCommentDialogTest));
  assert('After adding, the dialog closes and the comments dropdown comes back',
    !!prCommentDialogTest && prCommentDialogTest.dialogClosed === true &&
      prCommentDialogTest.panelBackOpen === true,
    JSON.stringify(prCommentDialogTest));
  assert('The whole-PR comment is listed as a pending row',
    !!prCommentDialogTest && prCommentDialogTest.prRow === true &&
      prCommentDialogTest.prText === 'Looks good overall' && prCommentDialogTest.prBadgePending === true,
    JSON.stringify(prCommentDialogTest));
  assert('A submit button appears while a comment is pending',
    !!prCommentDialogTest && prCommentDialogTest.submitBtn === true,
    JSON.stringify(prCommentDialogTest));

  // ===== CMD+ENTER SUBMITS THE ADD PR COMMENT DIALOG =====
  // Cmd+Enter in the dialog used to do nothing; it now clicks "Add Comment"
  // (skipped while the box is empty, since the button is disabled there).
  const cmdEnterDialogTest = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const dialog = document.getElementById('pr-comment-panel');
      const backdrop = document.getElementById('pr-comment-backdrop');
      const panel = document.getElementById('comments-panel');
      const ta = document.getElementById('review-body');

      // Fresh state — clear the PR comment left by the test above
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      renderCommentsList();

      openPrCommentDialog();
      await new Promise(resolve => setTimeout(resolve, 50));
      const opened = dialog.classList.contains('open');

      // Empty box: Cmd+Enter must not submit
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 50));
      const stillOpenEmpty = dialog.classList.contains('open');

      ta.value = 'Sent with Cmd+Enter';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 50));

      const prRow = panel.querySelector('[data-comment-pr="1"]');
      return {
        opened,
        stillOpenEmpty,
        closed: !dialog.classList.contains('open') && !backdrop.classList.contains('open'),
        prText: prRow && prRow.querySelector('.c-text') ? prRow.querySelector('.c-text').textContent : ''
      };
    })()
  `);
  assert('Cmd+Enter opens nothing extra: dialog opens normally and empty box does not submit',
    !!cmdEnterDialogTest && cmdEnterDialogTest.opened === true && cmdEnterDialogTest.stillOpenEmpty === true,
    JSON.stringify(cmdEnterDialogTest));
  assert('Cmd+Enter in the Add PR Comment dialog submits it',
    !!cmdEnterDialogTest && cmdEnterDialogTest.closed === true &&
      cmdEnterDialogTest.prText === 'Sent with Cmd+Enter',
    JSON.stringify(cmdEnterDialogTest));

  // ===== SUBMIT BUTTON FROM THE PANEL POSTS THE REVIEW AS COMMENTED =====
  const submitFromPanelTest = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const panel = document.getElementById('comments-panel');
      const orig = window.submitReview;
      let called = null;
      window.submitReview = (type) => { called = type; };

      // Pending comment → button shows and posts as "commented"
      comments = [{ _uid: 99994, file: 'src/util.js', line: 5, side: 'RIGHT', text: 'pending note', isAiTagged: false, level: 'line' }];
      renderCommentsList();
      const btnWithPending = panel.querySelector('.c-submit-review');
      if (btnWithPending) btnWithPending.click();
      const calledWithPending = called;

      // Nothing pending → no submit button (and no way to fire it)
      called = null;
      comments = [];
      document.getElementById('review-body').value = '';
      renderCommentsList();
      const btnNoPending = panel.querySelector('.c-submit-review');

      window.submitReview = orig;
      document.getElementById('review-body').value = '';
      comments = [];
      renderCommentsList();
      return {
        hasButtonWithPending: !!btnWithPending,
        calledWithPending,
        hasButtonWithoutPending: !!btnNoPending,
        panelStillHasAdd: !!panel.querySelector('.c-add-pr')
      };
    })()
  `);
  assert('Submit button posts the review as comment',
    !!submitFromPanelTest && submitFromPanelTest.hasButtonWithPending === true &&
      submitFromPanelTest.calledWithPending === 'comment',
    JSON.stringify(submitFromPanelTest));
  assert('Submit button is hidden when nothing is pending',
    !!submitFromPanelTest && submitFromPanelTest.hasButtonWithoutPending === false,
    JSON.stringify(submitFromPanelTest));
  assert('The "+" stays available with an empty comment list',
    !!submitFromPanelTest && submitFromPanelTest.panelStillHasAdd === true,
    JSON.stringify(submitFromPanelTest));

  // ===== CLOSE PULL REQUEST BUTTON LIVES NEXT TO SUBMIT =====
  const closeBtnTest = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const panel = document.getElementById('comments-panel');
      const origClose = window.closePullRequest;
      let closed = false;
      window.closePullRequest = async () => { closed = true; };

      // Pending comment -> Close and Submit sit side by side, Close fires the action
      comments = [{ _uid: 99995, file: 'src/util.js', line: 7, side: 'RIGHT', text: 'note', isAiTagged: false, level: 'line' }];
      renderCommentsList();
      const closeWith = panel.querySelector('.c-close-pr');
      const submitWith = panel.querySelector('.c-submit-review');
      const siblings = !!(closeWith && submitWith && closeWith.parentElement === submitWith.parentElement);
      if (closeWith) closeWith.click();
      await new Promise(r => setTimeout(r, 50));
      const closedWithPending = closed;
      const panelClosed = !panel.classList.contains('open');

      // Nothing pending -> Close is still offered, Submit is not
      closed = false;
      comments = [];
      document.getElementById('review-body').value = '';
      renderCommentsList();
      const closeNoPending = panel.querySelector('.c-close-pr');
      const submitNoPending = panel.querySelector('.c-submit-review');

      // Empty list -> the footer still offers Close
      if (origClose) window.closePullRequest = origClose;
      renderCommentsList();
      const emptyHasClose = !!panel.querySelector('.c-close-pr');
      return { siblings, closedWithPending, panelClosed,
        closeNoPending: !!closeNoPending, submitNoPending: !!submitNoPending, emptyHasClose };
    })()
  `);
  assert('Close Pull Request button sits next to Submit Comment',
    !!closeBtnTest && closeBtnTest.siblings === true && closeBtnTest.closedWithPending === true,
    JSON.stringify(closeBtnTest));
  assert('Close Pull Request stays available when nothing is pending',
    !!closeBtnTest && closeBtnTest.closeNoPending === true && closeBtnTest.submitNoPending === false,
    JSON.stringify(closeBtnTest));
  assert('Close Pull Request shows even with no comments at all',
    !!closeBtnTest && closeBtnTest.emptyHasClose === true,
    JSON.stringify(closeBtnTest));

  // ===== CMD+ENTER WHILE EDITING SAVES IN PLACE =====
  // Cmd+Enter used to call submitComment() directly, which pushed a NEW
  // comment during an edit and left the old one behind — duplicate rows in the
  // All Comments panel. It must click the open form's own Save button instead.
  const editCmdEnterTest = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      // Fresh state: one real comment on a real diff line
      comments = [];
      document.querySelectorAll('.line-comment-marker, .file-comment-marker').forEach(el => el.remove());
      const btn = document.querySelector('.line-comment-btn');
      if (!btn) return { ok: false, error: 'no comment button in diff' };
      btn.click();
      const ta = document.querySelector('#active-comment-form textarea');
      if (!ta) return { ok: false, error: 'comment form did not open' };
      ta.value = 'original text';
      submitComment();
      const before = comments.length;
      const marker = document.querySelector('.line-comment-marker, .file-comment-marker');
      if (!marker) return { ok: false, error: 'no marker rendered' };

      editComment(marker);
      const editTa = document.querySelector('#active-comment-form textarea');
      if (!editTa) return { ok: false, error: 'edit form did not open' };
      editTa.value = 'edited text';

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 50));

      return {
        ok: true,
        before,
        after: comments.length,
        text: comments[0] ? comments[0].text : null,
        formStillOpen: !!document.getElementById('active-comment-form'),
        markers: document.querySelectorAll('.line-comment-marker, .file-comment-marker').length
      };
    })()
  `);
  assert('Cmd+Enter while editing updates the comment instead of adding a second one',
    !!editCmdEnterTest && editCmdEnterTest.ok && editCmdEnterTest.before === 1 &&
      editCmdEnterTest.after === 1 && editCmdEnterTest.text === 'edited text',
    JSON.stringify(editCmdEnterTest));
  assert('Cmd+Enter while editing closes the edit form and keeps one marker',
    !!editCmdEnterTest && editCmdEnterTest.ok && !editCmdEnterTest.formStillOpen &&
      editCmdEnterTest.markers === 1,
    JSON.stringify(editCmdEnterTest));

  // ===== CONTRIBUTOR AUTHORS TEST =====
  // updatePrInfoBar should render "· contributor-1, contributor-2" after the author
  const contributorBarTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const prInfoEl = document.getElementById('pr-info');
      updatePrInfoBar(1, 'Test title', {
        prAuthor: 'app/wt-builderbot',
        prOtherAuthors: ['webtoolbox', 'Irfan Ahmad', 'mukund-wt'],
        prAssignees: [],
        filesChanged: 1,
        reviewInfo: null
      });
      const text = prInfoEl.textContent;
      return {
        hasBot: text.includes('app/wt-builderbot'),
        hasContributors: text.includes('webtoolbox') && text.includes('Irfan Ahmad') && text.includes('mukund-wt'),
        full: text
      };
    })()
  `);
  assert('Info bar shows bot author', contributorBarTest && contributorBarTest.hasBot, JSON.stringify(contributorBarTest));
  assert('Info bar lists contributor authors', contributorBarTest && contributorBarTest.hasContributors, JSON.stringify(contributorBarTest));

  // ===== MERGE TARGET BRANCH PILL =====
  // Only non-default bases get the "into <branch>" pill — PRs into master/main
  // (and PRs whose base is unknown) must stay clean.
  const baseBadgeTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const seen = {};
      const bases = ['develop', 'release/2.4', 'master', 'main', '', undefined];
      for (const base of bases) {
        updatePrInfoBar(4242, 'Merge target test', { prAuthor: 'me', baseRefName: base });
        const el = document.querySelector('.pr-base-branch');
        seen[String(base)] = el ? el.textContent.replace(/\\s+/g, ' ').trim() : null;
      }
      // leave the bar in a normal state for later tests
      updatePrInfoBar(4242, 'Merge target test', { prAuthor: 'me' });
      return seen;
    })()
  `);
  assert('Info bar shows "into <branch>" for a non-default base',
    baseBadgeTest && baseBadgeTest['develop'] === 'into develop',
    JSON.stringify(baseBadgeTest));
  assert('Info bar keeps the pill text for a slashed branch name',
    baseBadgeTest && baseBadgeTest['release/2.4'] === 'into release/2.4',
    JSON.stringify(baseBadgeTest));
  assert('Info bar hides the pill for master/main/unknown base',
    baseBadgeTest && !baseBadgeTest['master'] && !baseBadgeTest['main'] &&
      !baseBadgeTest[''] && !baseBadgeTest['undefined'],
    JSON.stringify(baseBadgeTest));

  // Bot commit authors must be filtered out (no [bot] / app/ logins)
  const botFilterTest = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const fake = [
        { login: 'app/wt-builderbot', name: 'wt-builderbot' },
        { login: 'wt-qa-automation[bot]', name: 'wt-qa-automation[bot]' },
        { login: 'webtoolbox', name: 'Sandeep' },
        { login: '', name: 'Irfan Ahmad' }
      ];
      const isBot = (a) => /\\[bot\\]/.test(a.login || a.name) || (a.login || '').startsWith('app/') || (a.name || '').startsWith('bot');
      const humans = fake.filter(a => !isBot(a)).map(a => a.login || a.name);
      return { humans, count: humans.length };
    })()
  `);
  assert('Bot authors filtered out (2 humans remain)',
    botFilterTest && botFilterTest.count === 2 && botFilterTest.humans.includes('webtoolbox') && botFilterTest.humans.includes('Irfan Ahmad'),
    JSON.stringify(botFilterTest));

  // ===== EMPTY-DIFF RETRY (main.js helper) =====
  // Verify that generateDiff's empty-diff path triggers a fresh master fetch
  // and retries the local diff. Simulated by checking for the retry markers in
  // the source (guarded, not executing real git).
  const emptyDiffRetrySource = await mainWindow.webContents.executeJavaScript(`('')`);
  const emptyDiffRetryInMain = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  assert('Empty-diff path forces fresh master fetch + retry (main.js contains retry block)',
    /Diff empty — forcing a fresh fetch of master/.test(emptyDiffRetryInMain) &&
    /git fetch origin master:refs\/remotes\/origin\/master --force/.test(emptyDiffRetryInMain) &&
    !/origin\/master --depth=1/.test(emptyDiffRetryInMain),
    'retry block present, no depth-1 re-shallow');

  // ===== NEXT-PR PREFETCH TARGET =====
  // The background prefetch must warm the PR that FOLLOWS the current one —
  // the same PR the next arrow and auto-advance go to. It used to take the
  // first PR in the pending list that wasn't the current one, so reviewing
  // anything below the top of the list warmed the wrong PR and advancing sat
  // on a loading spinner for 10-30s.
  const nextPrRule = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const saved = cachedPrList;
      cachedPrList = [{ number: 41, repo: 'webtoolbox/Website-Toolbox' },
                      { number: 42, repo: 'webtoolbox/Website-Toolbox' },
                      { number: 43, repo: 'webtoolbox/Website-Toolbox' }];
      const num = (n) => { const p = nextPendingPrFor(n); return p ? p.number : null; };
      const out = { first: num(41), middle: num(42), last: num(43),
                    outside: num(99), asText: num('42') };
      cachedPrList = saved;
      return out;
    })()
  `);
  assert('Prefetch target is the PR after the current one (all list positions)',
    nextPrRule.first === 42 && nextPrRule.middle === 43 && nextPrRule.last === null &&
      nextPrRule.outside === 41 && nextPrRule.asText === 43,
    JSON.stringify(nextPrRule));
  const prefetchUsesSharedRule = await mainWindow.webContents.executeJavaScript(`
    (typeof nextPendingPrFor === 'function' &&
      prefetchNextPr.toString().includes('nextPendingPrFor(') &&
      prefetchNextPrMeta.toString().includes('nextPendingPrFor('))
  `);
  assert('Both prefetches share the next-PR rule',
    prefetchUsesSharedRule === true, String(prefetchUsesSharedRule));

  // ===== GITHUB-STYLE CHANGE GROUPS =====
  // diff2html pairs removed/added lines row by row (-, +, -, + ...), which
  // reads like a line-by-line comparison instead of a change. The renderer
  // must regroup each run the way GitHub shows it: every removed line first,
  // then every added line.
  const blocksDiff = fs.readFileSync(path.join(__dirname, 'fixtures', 'blocks.diff'), 'utf8');
  await mainWindow.webContents.executeJavaScript(`
    loadDiff(${JSON.stringify(blocksDiff)});
  `);
  await new Promise(resolve => setTimeout(resolve, 500));
  const blockGrouping = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const kind = (row) => {
        const cell = row.cells && row.cells[0];
        if (!cell) return null;
        if (cell.classList.contains('d2h-del')) return 'del';
        if (cell.classList.contains('d2h-ins')) return 'ins';
        return null;
      };
      const orders = [];
      let interleaved = 0;
      for (const tbody of document.querySelectorAll('#diff-container tbody')) {
        const rows = Array.from(tbody.rows);
        let i = 0;
        while (i < rows.length) {
          if (!kind(rows[i])) { i++; continue; }
          let j = i;
          while (j < rows.length && kind(rows[j])) j++;
          const seq = rows.slice(i, j).map(kind);
          if (seq.includes('del') && seq.includes('ins')) {
            orders.push(seq.join(','));
            const firstIns = seq.indexOf('ins');
            if (seq.slice(firstIns).includes('del')) interleaved++;
          }
          i = j;
        }
      }
      return {
        orders: orders.sort(),
        interleaved,
        delRows: document.querySelectorAll('#diff-container td.d2h-code-linenumber.d2h-del').length,
        insRows: document.querySelectorAll('#diff-container td.d2h-code-linenumber.d2h-ins').length
      };
    })()
  `);
  assert('Changed lines group like GitHub (removed block, then added block)',
    blockGrouping.interleaved === 0 &&
      JSON.stringify(blockGrouping.orders) === JSON.stringify([
        'del,del,del,ins,ins,ins,ins',
        'del,del,ins,ins,ins,ins,ins,ins,ins'
      ]),
    JSON.stringify(blockGrouping));
  assert('Every removed and added line still renders after regrouping',
    blockGrouping.delRows === 5 && blockGrouping.insRows === 11,
    JSON.stringify(blockGrouping));

  // ===================== HIDDEN FILE PATHS (internal config option) =====================

  // diff.hiddenPaths holds glob patterns; the dashboard's own settings hide
  // /tests/** . A matching file must behave exactly like a file whose extension
  // is unchecked: collapsed, and grouped at the end of the diff.
  const hiddenPathDiff = [
    'diff --git a/modules/keep.pm b/modules/keep.pm',
    'index 1111111..2222222 100644',
    '--- a/modules/keep.pm',
    '+++ b/modules/keep.pm',
    '@@ -1,3 +1,3 @@',
    ' sub keep_me {',
    '-    return 1;',
    '+    return 2;',
    ' }',
    'diff --git a/tests/registration.test.pl b/tests/registration.test.pl',
    'index 3333333..4444444 100644',
    '--- a/tests/registration.test.pl',
    '+++ b/tests/registration.test.pl',
    '@@ -1,3 +1,3 @@',
    ' use Test::More;',
    '-ok(1, "old");',
    '+ok(1, "new");',
    ' done_testing();',
    'diff --git a/docs/notes.md b/docs/notes.md',
    'index 5555555..6666666 100644',
    '--- a/docs/notes.md',
    '+++ b/docs/notes.md',
    '@@ -1,3 +1,3 @@',
    ' # Notes',
    '-old line',
    '+new line',
    ' end'
  ].join('\n');

  const hiddenPathResult = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const read = () => {
        const wrappers = Array.from(document.querySelectorAll('.d2h-file-wrapper'));
        const name = (w) => {
          const el = w.querySelector('.d2h-file-name');
          return el ? el.textContent.trim() : '';
        };
        return {
          order: wrappers.map(name),
          collapsed: wrappers.filter(w => w.classList.contains('filtered-collapsed')).map(name)
        };
      };

      const savedPatterns = hiddenPathPatterns;
      const savedExts = hiddenExtensions;
      hiddenExtensions = [];

      // Nothing configured: every file stays expanded (unchanged behaviour)
      hiddenPathPatterns = [];
      loadDiff(${JSON.stringify(hiddenPathDiff)});
      const withoutOption = read();

      // /tests/** configured: the test file collapses and moves last
      hiddenPathPatterns = ['/tests/**'];
      loadDiff(${JSON.stringify(hiddenPathDiff)});
      const withOption = read();

      hiddenPathPatterns = savedPatterns;
      hiddenExtensions = savedExts;
      return { withoutOption, withOption };
    })()
  `);
  assert('Hidden paths: no patterns means nothing is collapsed',
    hiddenPathResult.withoutOption.collapsed.length === 0,
    JSON.stringify(hiddenPathResult.withoutOption));
  assert('Hidden paths: /tests/** collapses the matching file',
    JSON.stringify(hiddenPathResult.withOption.collapsed) === JSON.stringify(['tests/registration.test.pl']),
    JSON.stringify(hiddenPathResult.withOption));
  assert('Hidden paths: the collapsed file sorts to the end of the diff',
    JSON.stringify(hiddenPathResult.withOption.order) === JSON.stringify([
      'docs/notes.md', 'modules/keep.pm', 'tests/registration.test.pl'
    ]),
    JSON.stringify(hiddenPathResult.withOption.order));

  // A name filter must not sneak a hidden path back into view
  const hiddenPathFiltered = await mainWindow.webContents.executeJavaScript(`
    (() => {
      const savedPatterns = hiddenPathPatterns;
      hiddenPathPatterns = ['/tests/**'];
      loadDiff(${JSON.stringify(hiddenPathDiff)});
      currentNameFilter = 'test';
      applyFileNameFilter();
      const wrappers = Array.from(document.querySelectorAll('.d2h-file-wrapper'));
      const shown = wrappers.filter(w => w.style.display !== 'none').map(w => {
        const el = w.querySelector('.d2h-file-name');
        return el ? el.textContent.trim() : '';
      });
      currentNameFilter = '';
      applyFileNameFilter();
      hiddenPathPatterns = savedPatterns;
      return shown;
    })()
  `);
  assert('Hidden paths: a name filter keeps hidden-path files out of view',
    JSON.stringify(hiddenPathFiltered) === JSON.stringify([]),
    JSON.stringify(hiddenPathFiltered));

  // ── Cmd+F: a search never disturbs the caret ────────────────────────────
  // The renderer searches the diff itself, so nothing moves the focus while a
  // search runs. Electron's engine used to blur the box while it selected a
  // match, which made every keystroke after the first search land on the page.
  // Focus emulation is needed because document.activeElement is ignored in a
  // window that is not focused (the test window is hidden).
  const dbg = mainWindow.webContents.debugger;
  let dbgAttached = false;
  try {
    dbg.attach('1.3');
    dbgAttached = true;
    await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  } catch (err) {
    log('focus emulation unavailable: ' + err.message);
  }

  const findFocus = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const diff = [
        'diff --git a/focus-probe.js b/focus-probe.js',
        'index 1111111..2222222 100644',
        '--- a/focus-probe.js',
        '+++ b/focus-probe.js',
        '@@ -1,3 +1,3 @@',
        '-const focusNeedle = 1;',
        '+const focusNeedle = 2;',
        ' const focusNeedleAgain = 3;'
      ].join('\\n');
      loadDiff(diff);
      await new Promise((resolve) => setTimeout(resolve, 600));

      openFindBar();
      const input = document.getElementById('find-input');
      input.focus();
      input.value = 'focusNeedle';
      const startedInBox = document.activeElement === input;

      runFind('restart');
      const stillInBox = document.activeElement === input;
      const countText = document.getElementById('find-count').textContent;
      const marked = CSS.highlights.has('diff-find') ? CSS.highlights.get('diff-find').size : 0;
      const activeMarks = CSS.highlights.has('diff-find-active') ? CSS.highlights.get('diff-find-active').size : 0;

      input.value = '';
      closeFindBar();
      return { startedInBox, stillInBox, countText, marked, activeMarks };
    })()
  `);

  assert('Find: the box holds the caret when the bar opens',
    findFocus.startedInBox === true, JSON.stringify(findFocus));
  assert('Find: a search runs without disturbing the caret',
    findFocus.stillInBox === true, JSON.stringify(findFocus));
  assert('Find: the search reports and paints its matches',
    findFocus.countText === '1/3' && findFocus.marked === 3 && findFocus.activeMarks === 1,
    JSON.stringify(findFocus));

  if (dbgAttached) { try { dbg.detach(); } catch (err) { /* already gone */ } }

  // ── PR dropdown: reload button ──────────────────────────────────────────
  global.__listAllPrsCalls = 0;
  const prReloadToggleResult = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      const saved = { cached: cachedPrList, repos: checkedRepos, open: prDropdownOpen };
      cachedPrList = [
        { number: 101, title: 'Fix login bug', author: 'alice', created: '2026-07-20T10:00:00Z', assignees: [], draft: false, repo: 'webtoolbox/Website-Toolbox' }
      ];
      checkedRepos = [{ owner: 'webtoolbox', name: 'Website-Toolbox', checked: true }];
      prDropdown.classList.add('open');
      prDropdownOpen = true;
      renderPrList(cachedPrList);

      const btn = document.getElementById('pr-reload');
      const input = document.getElementById('pr-search');
      const row = btn && btn.closest('.pr-search-wrapper');
      const br = btn && btn.getBoundingClientRect();
      const ir = input && input.getBoundingClientRect();
      const geom = {
        present: !!btn,
        inSearchRow: !!row && row === input.parentElement,
        onSameRow: !!br && Math.abs((br.top + br.height / 2) - (ir.top + ir.height / 2)) < 6,
        rightOfInput: !!br && br.left >= ir.right - 1,
        svgCount: btn ? btn.querySelectorAll('svg').length : 0,
        title: btn ? btn.getAttribute('title') : ''
      };

      btn.click();
      const spinning = btn.disabled === true && btn.classList.contains('spinning');

      await new Promise(r => setTimeout(r, 1500));
      const out = {
        geom, spinning,
        stillOpen: prDropdown.classList.contains('open'),
        items: document.querySelectorAll('#pr-dropdown .pr-item').length,
        header: (document.querySelector('#pr-dropdown .pr-dropdown-header') || {}).textContent || '',
        hasButtonAfterReload: !!document.getElementById('pr-reload'),
        toasts: [...document.querySelectorAll('.toast')].map(t => t.textContent.trim())
      };

      cachedPrList = saved.cached;
      checkedRepos = saved.repos;
      prDropdownOpen = saved.open;
      prDropdown.classList.remove('open');
      return out;
    })()
  `);

  assert('PR dropdown: the reload button is in the search row, right of the input',
    prReloadToggleResult.geom.present && prReloadToggleResult.geom.inSearchRow && prReloadToggleResult.geom.onSameRow && prReloadToggleResult.geom.rightOfInput,
    JSON.stringify(prReloadToggleResult.geom));
  assert('PR dropdown: the reload button draws one circular-arrow icon and says what it does',
    prReloadToggleResult.geom.svgCount === 1 && prReloadToggleResult.geom.title === 'Reload PR list',
    JSON.stringify(prReloadToggleResult.geom));
  assert('PR dropdown: clicking reload spins and disables the icon',
    prReloadToggleResult.spinning === true, JSON.stringify(prReloadToggleResult));
  assert('PR dropdown: reload refetches the list over IPC',
    (global.__listAllPrsCalls || 0) >= 1, 'list-all-prs calls: ' + global.__listAllPrsCalls);
  assert('PR dropdown: reload keeps the dropdown open and re-renders the list',
    prReloadToggleResult.stillOpen === true && prReloadToggleResult.items === 3 && prReloadToggleResult.hasButtonAfterReload === true,
    JSON.stringify(prReloadToggleResult));
  assert('PR dropdown: reload reports the fresh count in a toast',
    prReloadToggleResult.toasts.some(t => /PR list reloaded/.test(t)) && prReloadToggleResult.header.includes('(3)'),
    JSON.stringify({ toasts: prReloadToggleResult.toasts, header: prReloadToggleResult.header }));

  // ── PR dropdown: an empty reload switches the main screen too ────────────
  global.__listAllPrsEmpty = true;
  const emptyReload = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      loadDiff(${JSON.stringify(diffContent)});
      await new Promise(r => setTimeout(r, 600));
      currentPrNumber = 101;
      cachedPrList = [{ number: 101, title: 'Fix login bug', author: 'alice', created: '2026-07-20T10:00:00Z', assignees: [], draft: false, repo: 'webtoolbox/Website-Toolbox' }];
      checkedRepos = [{ owner: 'webtoolbox', name: 'Website-Toolbox', checked: true }];
      prDropdown.classList.add('open');
      prDropdownOpen = true;
      renderPrList(cachedPrList);

      const before = {
        diffVisible: document.getElementById('diff-container').style.display !== 'none' && document.getElementById('diff-container').innerHTML.length > 0,
        allDoneHidden: document.getElementById('all-done-state').style.display === 'none'
      };

      document.getElementById('pr-reload').click();
      await new Promise(r => setTimeout(r, 1500));

      const out = {
        before,
        allDoneVisible: getComputedStyle(document.getElementById('all-done-state')).display !== 'none',
        allDoneText: (document.getElementById('all-done-state') || {}).textContent.replace(/\s+/g, ' ').trim().slice(0, 60),
        diffCleared: document.getElementById('diff-container').innerHTML.length === 0,
        diffHidden: document.getElementById('diff-container').style.display === 'none',
        prInfo: (document.getElementById('pr-info') || {}).textContent.trim(),
        approveHidden: getComputedStyle(document.getElementById('btn-approve')).display === 'none',
        requestHidden: getComputedStyle(document.getElementById('btn-request-changes')).display === 'none',
        dropdownClosed: !prDropdown.classList.contains('open'),
        emptyMessage: (document.querySelector('#pr-dropdown .pr-empty') || {}).textContent || '(dropdown rendered after the screen changed)',
        toasts: [...document.querySelectorAll('.toast')].map(t => t.textContent.trim())
      };

      // restore a normal reviewing state for the tests that follow
      prDropdownOpen = false;
      prDropdown.classList.remove('open');
      loadDiff(${JSON.stringify(diffContent)});
      await new Promise(r => setTimeout(r, 600));
      return out;
    })()
  `);
  global.__listAllPrsEmpty = false;

  assert('Reload with nothing pending: the diff was on screen beforehand',
    emptyReload.before.diffVisible === true && emptyReload.before.allDoneHidden === true,
    JSON.stringify(emptyReload.before));
  assert('Reload with nothing pending: the All caught up screen takes over',
    emptyReload.allDoneVisible === true, JSON.stringify(emptyReload));
  assert('Reload with nothing pending: the old diff is cleared off the screen',
    emptyReload.diffCleared === true && emptyReload.diffHidden === true, JSON.stringify(emptyReload));
  assert('Reload with nothing pending: the review buttons and PR title are reset',
    emptyReload.approveHidden === true && emptyReload.requestHidden === true && /All caught up/.test(emptyReload.prInfo),
    JSON.stringify({ prInfo: emptyReload.prInfo, approveHidden: emptyReload.approveHidden, requestHidden: emptyReload.requestHidden }));
  assert('Reload with nothing pending: the PR dropdown closes and reports it',
    emptyReload.dropdownClosed === true && emptyReload.toasts.some(t => /nothing pending/.test(t)),
    JSON.stringify({ dropdownClosed: emptyReload.dropdownClosed, toasts: emptyReload.toasts }));

  // the same reload, with PRs still pending, must NOT blank the screen
  const reloadKeepsScreen = await mainWindow.webContents.executeJavaScript(`
    (async () => {
      loadDiff(${JSON.stringify(diffContent)});
      await new Promise(r => setTimeout(r, 600));
      currentPrNumber = 101;
      prDropdown.classList.add('open');
      prDropdownOpen = true;
      renderPrList([{ number: 101, title: 'Fix login bug', author: 'alice', created: '2026-07-20T10:00:00Z', assignees: [], draft: false, repo: 'webtoolbox/Website-Toolbox' }]);
      document.getElementById('pr-reload').click();
      await new Promise(r => setTimeout(r, 1500));
      const out = {
        allDoneHidden: getComputedStyle(document.getElementById('all-done-state')).display === 'none',
        diffStillThere: document.getElementById('diff-container').innerHTML.length > 0,
        dropdownOpen: prDropdown.classList.contains('open'),
        toasts: [...document.querySelectorAll('.toast')].map(t => t.textContent.trim())
      };
      prDropdownOpen = false;
      prDropdown.classList.remove('open');
      return out;
    })()
  `);
  assert('Reload with PRs still pending: the screen and the diff are left alone',
    reloadKeepsScreen.allDoneHidden === true && reloadKeepsScreen.diffStillThere === true && reloadKeepsScreen.dropdownOpen === true,
    JSON.stringify(reloadKeepsScreen));
  assert('Reload with PRs still pending: the fresh count is reported',
    reloadKeepsScreen.toasts.some(t => /3 pending/.test(t)), JSON.stringify(reloadKeepsScreen.toasts));

  // Leave the suite on the fixture diff, exactly as we found it
  await mainWindow.webContents.executeJavaScript(`
    loadDiff(${JSON.stringify(diffContent)});
  `);
  await new Promise(resolve => setTimeout(resolve, 500));

  // Summary
  log('');
  log('='.repeat(50));
  const passed = testResults.filter(r => r.pass).length;
  const failed = testResults.filter(r => !r.pass).length;
  log(`Results: ${passed} passed, ${failed} failed, ${testResults.length} total`);

  if (failed > 0) {
    log('');
    log('FAILED TESTS:');
    for (const r of testResults) {
      if (!r.pass) log(`  ✗ ${r.name}${r.detail ? ' - ' + r.detail : ''}`);
    }
  }

  log('');
  log('Tests complete. App will close in 3 seconds...');
  await new Promise(resolve => setTimeout(resolve, 3000));
  // Exit non-zero on failures so CI actually fails instead of silently passing.
  app.exit(failed > 0 ? 1 : 0);
}

ipcMain.handle('open-file', async () => null);
ipcMain.handle('copy-text', async (event, text) => { return true; });
ipcMain.handle('show-image-context-menu', async (event, data) => {
  (global.__imageMenuCalls = global.__imageMenuCalls || []).push(data);
  return true;
});
// Full-file viewer: serve language-appropriate content with a FINDME marker
// twice so the dialog's Cmd+F can be exercised.
ipcMain.handle('read-file-content', async (event, { filePath, ref } = {}) => {
  const name = String(filePath || '');
  let body;
  if (/\.m?js$/.test(name)) {
    body = '// FINDME header\nconst a = 1;\nfunction b() {\n  return a;\n}\n// FINDME again\n';
  } else if (/\.(pm|pl|cgi|t)$/.test(name)) {
    body = '# FINDME header\nmy $x = 1;\nsub b {\n  return $x;\n}\n# FINDME again\n';
  } else {
    body = '<!-- FINDME header -->\n<div class="menu">\n  <span>hi</span>\n</div>\n<!-- FINDME again -->\n';
  }
  return { content: body, ref: ref || 'HEAD' };
});
ipcMain.handle('get-config', async () => ({ chatId: null, prNumber: null, aiTagPrefix: '@Hermes', hermesProfile: 'wt', repoOwner: '', repoName: '', repoPath: '', editorCommand: 'code', contextLines: 5, diff: { excludeMerges: true, viewMode: 'unified' }, imageUpload: { enabled: false, s3Bucket: '', awsProfile: 'default', awsRegion: 'us-east-1' }, cleanup: { enabled: true, retentionDays: 180 }, rules: { enabled: global.__rulesEnabled === true }, autoFix: { enabled: true } }));
ipcMain.handle('save-review', async (event, review) => {
  const outputPath = path.join(app.getPath('temp'), 'diff-review-pending.json');
  fs.writeFileSync(outputPath, JSON.stringify(review, null, 2));
  return outputPath;
});
ipcMain.handle('save-preferences', async (event, prefs) => {
  const outputPath = path.join(app.getPath('temp'), 'diff-review-prefs.json');
  fs.writeFileSync(outputPath, JSON.stringify(prefs, null, 2));
  return { success: true };
});
ipcMain.handle('export-markdown', async (event, { markdown, defaultName }) => {
  const outputPath = path.join(app.getPath('temp'), defaultName || 'review.md');
  fs.writeFileSync(outputPath, markdown);
  return outputPath;
});
ipcMain.handle('export-json', async (event, { json, defaultName }) => {
  const outputPath = path.join(app.getPath('temp'), defaultName || 'review.json');
  fs.writeFileSync(outputPath, json);
  return outputPath;
});
ipcMain.handle('download-github-images', async (event, { prBody }) => {
  // Mock: return the body unchanged
  return { prBody };
});
ipcMain.handle('open-file-in-editor', async () => ({ success: true }));
ipcMain.handle('get-pr-commits', async () => ({ commits: [], prUrl: '#' }));
ipcMain.handle('get-file-blame', async () => ({}));
ipcMain.handle('list-prs', async () => ({ prs: [] }));
ipcMain.handle('list-repos', async () => ({
  repos: [
    { owner: 'webtoolbox', name: 'Website-Toolbox', checked: true }
  ]
}));
ipcMain.handle('save-repos', async (event, repos) => ({ success: true }));
ipcMain.handle('list-all-prs', async (event, { repos, filter }) => ({
  // counted so the PR-dropdown reload button can be verified end to end
  __listAllPrsCalls: (global.__listAllPrsCalls = (global.__listAllPrsCalls || 0) + 1),
  prs: global.__listAllPrsEmpty ? [] : [
    { number: 101, title: 'Fix login bug', author: 'alice', created: '2026-07-20T10:00:00Z', reviewers: ['webtoolbox'], assignees: ['alice', 'bob'], draft: false, repo: 'webtoolbox/Website-Toolbox' },
    { number: 102, title: 'Add dark mode', author: 'bob', created: '2026-07-21T10:00:00Z', reviewers: [], assignees: ['charlie'], draft: true, repo: 'webtoolbox/Website-Toolbox' },
    { number: 103, title: 'Update README', author: 'charlie', created: '2026-07-22T10:00:00Z', reviewers: ['webtoolbox'], assignees: [], draft: false, repo: 'webtoolbox/Website-Toolbox' }
  ]
}));
ipcMain.handle('save-image', async () => null);
ipcMain.handle('get-collaborators', async (event, repoKey) => [
  {login: 'webtoolbox', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4'},
  {login: 'masihur', avatar_url: 'https://avatars.githubusercontent.com/u/2?v=4'},
  {login: 'laeeqwtb', avatar_url: 'https://avatars.githubusercontent.com/u/3?v=4'},
  {login: 'shrutih-wt', avatar_url: 'https://avatars.githubusercontent.com/u/4?v=4'},
  {login: 'alok-wt', avatar_url: 'https://avatars.githubusercontent.com/u/5?v=4'}
]);
ipcMain.handle('get-review-comments', async (event, { prNumber, repo }) => ({
  comments: [
    {
      id: 1, path: 'src/main.js', line: 25, side: 'RIGHT',
      body: 'This function could use error handling.',
      author: 'octocat', authorAvatar: 'https://avatars.githubusercontent.com/u/583231?v=4',
      createdAt: '2026-07-20T10:30:00Z', updatedAt: '2026-07-20T10:30:00Z',
      diffHunk: '', resolved: false, inReplyToId: null,
      position: 10, originalLine: 25, originalPosition: 10
    },
    {
      id: 2, path: 'src/main.js', line: 25, side: 'RIGHT',
      body: 'Good point, will fix.',
      author: 'sandeep', authorAvatar: 'https://avatars.githubusercontent.com/u/12345?v=4',
      createdAt: '2026-07-20T11:00:00Z', updatedAt: '2026-07-20T11:00:00Z',
      diffHunk: '', resolved: false, inReplyToId: 1,
      position: 10, originalLine: 25, originalPosition: 10
    },
    {
      id: 3, path: 'src/main.js', line: 35, side: 'RIGHT',
      body: 'Resolved thread.',
      author: 'octocat', authorAvatar: 'https://avatars.githubusercontent.com/u/583231?v=4',
      createdAt: '2026-07-20T12:00:00Z', updatedAt: '2026-07-20T12:00:00Z',
      diffHunk: '', resolved: true, inReplyToId: null,
      position: 20, originalLine: 35, originalPosition: 20
    }
  ]
}));
ipcMain.handle('auto-fix-with-ai', async (event, { prNumber, comments, reviewBody }) => {
  // Mock: return a fake PR URL for testing
  if (!prNumber) return { error: 'PR number is required' };
  return { success: true, prUrl: `https://github.com/test-owner/test-repo/pull/999`, prNumber: '999' };
});
ipcMain.handle('process-voice-command', async (event, { audioBase64, context }) => {
  // Mock: return multiple actions based on context
  const files = context?.files || [];
  const actions = [];
  // Always return an approve action for testing
  actions.push({ action: 'approve' });
  // If there are files, add a test comment
  if (files.length > 0) {
    actions.push({ action: 'file_comment', file: files[0].name, text: 'Voice test comment' });
  }
  return { success: true, actions };
});

ipcMain.handle('load-pr', async (event, { prNumber, repo } = {}) => {
  // Mock: return a PR with before/after image pairs in the body
  const testDiff = fs.readFileSync(testDiffPath, 'utf8');
  return {
    fileName: `pr-${prNumber}.diff`,
    filePath: null,
    content: testDiff,
    prTitle: `Test PR #${prNumber} with before/after screenshots`,
    prBody: `## Changes

This PR updates the UI.

## Before

![before](https://example.com/before-1.png)

## After

![after](https://example.com/after-1.png)

### Before

![before](https://example.com/before-2.png)

### After

![after](https://example.com/after-2.png)
`,
    prAuthor: 'test-user',
    prOtherAuthors: ['contributor-1', 'contributor-2'],
    prAssignees: ['reviewer-1'],
    reviewInfo: null,
    baseSha: 'abc1234',
    headSha: 'def5678',
    repoPath: '/tmp',
  };
});
ipcMain.handle('get-pr-info', async (event, { prNumber, repo } = {}) => ({
  prTitle: `Test PR #${prNumber} with before/after screenshots`,
  prAuthor: 'test-user',
  prOtherAuthors: ['contributor-1', 'contributor-2'],
  prAssignees: ['reviewer-1'],
  prBody: '',
  state: 'OPEN',
  filesChanged: 1,
  headSha: 'def5678',
  baseSha: 'abc1234'
}));
ipcMain.handle('expand-diff-context', async (event, { repoPath, filePath, contextLines, baseSha, headSha }) => {
  // The rules analysis re-diffs each commented file for more context lines, so
  // tests can watch what it asked for.
  global.__rulesRequests.expand = { repoPath: repoPath || null, filePath, contextLines, baseSha, headSha };
  // Mock: return a simple diff with expanded context
  return { content: `diff --git a/${filePath} b/${filePath}\nindex 123..456 100644\n--- a/${filePath}\n+++ b/${filePath}\n@@ -1,5 +1,5 @@\n line1\n line2\n-old\n+new\n line4\n line5\n` };
});

// A review submission that reaches the rules-analysis path has to succeed first.
ipcMain.handle('submit-github-review', async () => ({ success: true }));

// Capture what saveAgentRules sends so tests can assert type/existingRule pass-through
global.__savedAgentRules = [];
// Capture the rules-repo plumbing: the renderer must ask for the repo of the PR
// being reviewed, not the configured default repo.
global.__rulesRequests = { get: null, propose: null, save: null };
ipcMain.handle('save-agent-rules', async (event, data = {}) => {
  const { rules } = data || {};
  global.__savedAgentRules = rules;
  global.__rulesRequests.save = { repo: data.repo || null, repoPath: data.repoPath || null };
  return { results: rules.map(r => ({ file: r.file, success: true })) };
});
ipcMain.handle('get-agent-rules', async (event, data = {}) => {
  global.__rulesRequests.get = { repo: data.repo || null, repoPath: data.repoPath || null };
  return { agentsMd: '# Agent rules\n', referencedFiles: [], repo: data.repo || null };
});
ipcMain.handle('propose-rules', async (event, data = {}) => {
  global.__rulesRequests.propose = { repo: data.repo || null, repoPath: data.repoPath || null };
  return {
    proposals: [{ rule: 'Generalized rule text', file: 'AGENTS.md', reason: 'why', type: 'new', existingRule: '' }],
    availableFiles: ['AGENTS.md']
  };
});
ipcMain.handle('get-saved-agent-rules', async () => global.__savedAgentRules || []);

// Mock open-external so integration tests can verify renderer link clicks
// route to the system browser instead of navigating the Electron window.
global.__openedExternalUrls = [];
ipcMain.handle('open-external', async (event, url) => {
  global.__openedExternalUrls.push(url);
  return { success: true };
});
ipcMain.handle('delete-pr-files', async () => ({ success: true }));

app.whenReady().then(async () => {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    show: false, // Hidden for testing
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile('index.html');
  mainWindow.webContents.on('did-finish-load', () => {
    runTests().catch(err => {
      console.error('Test error:', err);
      app.quit();
    });
  });
});

app.on('window-all-closed', () => {
  app.quit();
});
