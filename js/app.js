import {
  AGE_DIVISIONS,
  ATTEMPT_STATUS,
  analyzeImportRows,
  buildLiftingQueue,
  calculateBarbellPlates,
  computeStandings,
  createAthleteRecord,
  getActiveDivisions,
  getMinAllowedWeight,
  getTemplateHeaders,
  isEliminatedInDiscipline,
  parseOptionalNumber,
  parseOptionalWeight,
} from './competition.js';
import {
  createBackupPayload,
  createSampleAthletes,
  clearStoredState,
  loadState,
  parseBackupPayload,
  saveState,
} from './storage.js';
import {
  buildXlsxBytes,
  generateResultsExportRows,
  generateTemplateCsvText,
  generateTemplateXlsxBytes,
  parseCsvText,
  parseXlsxFile,
  serializeCsv,
} from './xlsx-engine.js';
import { generateResultsPdfBytes } from './pdf-engine.js';
import {
  buildDisplayShareUrl,
  loadCloudConfig,
  normalizeFirebaseUrl,
  pushCloudPayload,
  sanitizeRoomId,
  saveCloudConfig,
} from './cloud-sync.js';
import {
  isOperatorSignedIn,
  loadAuthAccount,
  recoverOperatorPassword,
  setupOperatorAccount,
  signInOperator,
  signOutOperator,
} from './auth.js';

let state = loadState();
let cloudConfig = loadCloudConfig();
let cloudStatusState = cloudConfig.enabled && cloudConfig.dbUrl ? 'connecting' : 'off';
let cloudLastError = '';
let lanSyncInfo = { available: false, port: 8765, lanIps: [] };
let undoStack = [];
let pendingImport = null; // { fileName, sheetName, validRows, skippedRows, warnings }
let lastJudgedRef = null; // { athleteId, discipline, completedIdx, nextIdx }
let showPodiums = true;
let scoreboardSection = 'ALL';
let activeTab = 'stage';
let displayWindowRef = null;
let athleteTvWindowRef = null;

const syncChannel =
  typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('ironboard_wl_sync_v1') : null;

function broadcastSync(flashVerdict = null) {
  if (!syncChannel) return;
  try {
    syncChannel.postMessage({
      type: 'STATE_SYNC',
      state,
      clock: { clockSeconds, clockDefaultSeconds, clockRunning },
      flashVerdict,
    });
  } catch {
    // Ignore channel errors
  }
}

function broadcastClock() {
  if (!syncChannel) return;
  try {
    syncChannel.postMessage({
      type: 'CLOCK_SYNC',
      clock: { clockSeconds, clockDefaultSeconds, clockRunning },
    });
  } catch {
    // Ignore channel errors
  }
}

function updateCloudBadge() {
  const badge = document.getElementById('cloudStatusBadge');
  if (!badge) return;
  if (cloudConfig.enabled && cloudConfig.dbUrl) {
    badge.className = `cloud-badge ${cloudStatusState}`;
    badge.textContent =
      cloudStatusState === 'live'
        ? 'Live'
        : cloudStatusState === 'connecting'
        ? 'Syncing'
        : cloudStatusState === 'error'
        ? 'Error'
        : 'Off';
    return;
  }
  if (lanSyncInfo.available) {
    badge.className = 'cloud-badge live';
    badge.textContent = 'LAN Live';
    return;
  }
  badge.className = 'cloud-badge off';
  badge.textContent = 'Off';
}

function buildSyncPayload(flashVerdict = null) {
  return {
    updatedAt: Date.now(),
    state,
    clock: {
      clockSeconds,
      clockDefaultSeconds,
      clockRunning,
      clockSyncedAt: Date.now(),
    },
    flashVerdict: flashVerdict || null,
  };
}

async function detectLanServer() {
  try {
    const res = await fetch('./api/ping', { cache: 'no-store' });
    if (!res.ok) return;
    const info = await res.json();
    if (info && info.lanSync) {
      lanSyncInfo = {
        available: true,
        port: info.port || 8765,
        lanIps: Array.isArray(info.lanIps) ? info.lanIps : [],
      };
      updateCloudBadge();
      pushLanNow(null);
    }
  } catch {
    // Not running on LAN server (e.g., GitHub Pages)
  }
}

async function pushLanNow(flashVerdict = null) {
  if (!lanSyncInfo.available) return;
  try {
    await fetch('./api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildSyncPayload(flashVerdict)),
    });
  } catch {
    // Ignore transient LAN write error
  }
}

async function syncCloudNow(flashVerdict = null) {
  pushLanNow(flashVerdict);
  if (!cloudConfig.enabled || !cloudConfig.dbUrl) {
    cloudStatusState = 'off';
    updateCloudBadge();
    return false;
  }
  cloudStatusState = 'connecting';
  updateCloudBadge();
  try {
    await pushCloudPayload(cloudConfig.dbUrl, cloudConfig.roomId, buildSyncPayload(flashVerdict));
    cloudStatusState = 'live';
    cloudLastError = '';
    updateCloudBadge();
    return true;
  } catch (err) {
    cloudStatusState = 'error';
    cloudLastError = err.message || 'Cloud sync failed';
    updateCloudBadge();
    return false;
  }
}

function openSecondScreenDisplay() {
  const targetUrl =
    cloudConfig.enabled && cloudConfig.dbUrl
      ? buildDisplayShareUrl(cloudConfig.dbUrl, cloudConfig.roomId)
      : './display.html';

  if (displayWindowRef && !displayWindowRef.closed) {
    displayWindowRef.location.href = targetUrl;
    displayWindowRef.focus();
    broadcastSync();
    return;
  }
  displayWindowRef = window.open(
    targetUrl,
    'IronBoardScoreboardDisplay',
    'width=1400,height=850,menubar=no,toolbar=no,location=no,status=no'
  );
  if (!displayWindowRef) {
    showToast('Popup blocked — open /display.html in a new tab/window on your second screen.', 'warn');
  } else {
    showToast('Opened Scoreboard TV Display.', 'success');
  }
}

function openAthleteTvDisplay() {
  const targetUrl =
    cloudConfig.enabled && cloudConfig.dbUrl
      ? buildDisplayShareUrl(cloudConfig.dbUrl, cloudConfig.roomId, './athlete-display.html')
      : './athlete-display.html';

  if (athleteTvWindowRef && !athleteTvWindowRef.closed) {
    athleteTvWindowRef.location.href = targetUrl;
    athleteTvWindowRef.focus();
    broadcastSync();
    return;
  }
  athleteTvWindowRef = window.open(
    targetUrl,
    'IronBoardAthleteTvDisplay',
    'width=1400,height=800,menubar=no,toolbar=no,location=no,status=no'
  );
  if (!athleteTvWindowRef) {
    showToast('Popup blocked — open /athlete-display.html in a new tab/window on TV 2.', 'warn');
  } else {
    showToast('Opened Athlete & Barbell TV Display.', 'success');
  }
}

// Clock state
let clockSeconds = 60;
let clockDefaultSeconds = 60;
let clockRunning = false;
let clockInterval = null;
let lastCallerId = null;

// Inline weight edit modal target
let weightEditTarget = null; // { athleteId, discipline, attemptIndex }

// ---------- Helpers ----------

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3800);
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2500);
}

function playBeep(freq = 880, duration = 0.18) {
  if (!state.soundEnabled) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + duration);
  } catch {
    // Ignore audio context restrictions
  }
}

function persistAndRender(flashVerdict = null) {
  saveState(state);
  renderAll();
  broadcastSync(flashVerdict);
  syncCloudNow(flashVerdict);
}

function pushUndoSnapshot(label) {
  undoStack.push({
    label,
    athletes: JSON.parse(JSON.stringify(state.athletes)),
    sequenceCounter: state.sequenceCounter,
    lastJudgedRef: lastJudgedRef ? { ...lastJudgedRef } : null,
  });
  if (undoStack.length > 30) undoStack.shift();
}

function getFilteredAthletes() {
  if (state.selectedGroup === 'ALL') return state.athletes;
  if (state.selectedGroup.startsWith('DIV:')) {
    const divKey = state.selectedGroup.slice(4);
    return state.athletes.filter((a) => Boolean(a.divisions?.[divKey]));
  }
  return state.athletes.filter((a) => (a.category || 'Open') === state.selectedGroup);
}

function formatDivisionSummary(athlete) {
  const activeDivs = getActiveDivisions(state.enabledDivisions);
  const codes = activeDivs
    .map((d) => athlete.divisions?.[d.key])
    .filter(Boolean);
  return codes.length ? codes.join('/') : '';
}

// ---------- Clock Management ----------

function resetClockForQueue(queue) {
  const top = queue[0];
  if (!top) {
    stopClock();
    clockDefaultSeconds = 60;
    clockSeconds = 60;
    lastCallerId = null;
    return;
  }
  const isConsecutive = lastCallerId && lastCallerId === top.athlete.id;
  clockDefaultSeconds = isConsecutive ? 120 : 60;
  clockSeconds = clockDefaultSeconds;
  stopClock();
}

function startClock() {
  if (clockRunning) return;
  clockRunning = true;
  clockInterval = setInterval(() => {
    if (clockSeconds > 0) {
      clockSeconds--;
      if (clockSeconds === 30) playBeep(660, 0.15);
      if (clockSeconds === 10) playBeep(880, 0.12);
      if (clockSeconds === 0) {
        playBeep(440, 0.45);
        stopClock();
      }
      updateClockDomOnly();
    } else {
      stopClock();
    }
  }, 1000);
  updateClockDomOnly();
}

function stopClock() {
  clockRunning = false;
  if (clockInterval) {
    clearInterval(clockInterval);
    clockInterval = null;
  }
}

function formatClock(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function updateClockDomOnly() {
  const el = document.getElementById('clockValueDisplay');
  const toggleBtn = document.getElementById('btnClockStartPause');
  if (el) {
    el.textContent = formatClock(clockSeconds);
    el.classList.toggle('warn', clockSeconds <= 30 && clockSeconds > 10);
    el.classList.toggle('critical', clockSeconds <= 10);
  }
  if (toggleBtn) {
    toggleBtn.textContent = clockRunning ? 'Pause' : 'Start';
  }
  broadcastClock();
}

// ---------- Rendering ----------

function renderAll() {
  renderHeaderAndContext();
  renderStageTab();
  renderScoreboardTab();
  renderImportRosterTab();
}

function renderHeaderAndContext() {
  updateCloudBadge();
  document.getElementById('competitionNameInput').value = state.competitionName;
  document.getElementById('rosterCountBadge').textContent = String(state.athletes.length);
  document.getElementById('chkCollars').checked = state.useCollars;
  const autoEl = document.getElementById('chkAutoProgress');
  if (autoEl) autoEl.checked = Boolean(state.autoProgress);

  const soundBtn = document.getElementById('btnToggleSound');
  if (soundBtn) {
    soundBtn.textContent = state.soundEnabled ? '🔊 Sound On' : '🔇 Muted';
  }

  // Group & Division dropdown options
  const groupSelect = document.getElementById('groupFilterSelect');
  const activeDivs = getActiveDivisions(state.enabledDivisions);
  const divOptions = activeDivs.map((d) => ({
    value: `DIV:${d.key}`,
    label: `Division: ${d.label} (${d.code})`,
  }));
  const categories = Array.from(
    new Set(state.athletes.map((a) => a.category || 'Open'))
  ).sort();
  const validValues = new Set(['ALL', ...divOptions.map((o) => o.value), ...categories]);
  if (!validValues.has(state.selectedGroup)) {
    state.selectedGroup = 'ALL';
  }
  groupSelect.innerHTML =
    `<option value="ALL">All Categories & Divisions (${state.athletes.length})</option>` +
    divOptions
      .map(
        (o) =>
          `<option value="${escapeHtml(o.value)}" ${state.selectedGroup === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`
      )
      .join('') +
    categories
      .map(
        (c) =>
          `<option value="${escapeHtml(c)}" ${state.selectedGroup === c ? 'selected' : ''}>${escapeHtml(c)}</option>`
      )
      .join('');

  // Discipline buttons
  document.querySelectorAll('.disc-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.discipline === state.activeDiscipline);
  });

  // Stats
  const filtered = getFilteredAthletes();
  let pendingCount = 0;
  let judgedCount = 0;
  filtered.forEach((a) => {
    [...a.snatch, ...a.cj].forEach((att) => {
      if (att.status === ATTEMPT_STATUS.PENDING) pendingCount++;
      if (att.status === ATTEMPT_STATUS.GOOD || att.status === ATTEMPT_STATUS.NO_LIFT) judgedCount++;
    });
  });

  document.getElementById('statTotalAthletes').textContent = String(filtered.length);
  document.getElementById('statPendingLifts').textContent = String(pendingCount);
  document.getElementById('statJudgedLifts').textContent = String(judgedCount);

  const backupEl = document.getElementById('lastBackupStatus');
  if (state.lastBackupAt) {
    const dt = new Date(state.lastBackupAt);
    backupEl.innerHTML = `<span class="stat-label">Backup</span><strong>${escapeHtml(dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</strong>`;
  } else {
    backupEl.innerHTML = `<span class="stat-label">Backup</span><strong>Not yet backed up</strong>`;
  }
}

function renderStageTab() {
  const emptyEl = document.getElementById('stageEmptyState');
  const workspaceEl = document.getElementById('stageWorkspace');

  if (state.athletes.length === 0) {
    emptyEl.classList.remove('hidden');
    workspaceEl.classList.add('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  workspaceEl.classList.remove('hidden');

  const filtered = getFilteredAthletes();
  const { queue, undeclared } = buildLiftingQueue(filtered, state.activeDiscipline);
  const current = queue[0] || null;
  const discLabel = state.activeDiscipline === 'snatch' ? 'SNATCH' : 'CLEAN & JERK';

  document.getElementById('queueCountPill').textContent = `${queue.length} queued`;

  // Consecutive indicator
  const consecBadge = document.getElementById('stageConsecutiveBadge');
  const isConsecutive = Boolean(current && lastCallerId && lastCallerId === current.athlete.id);
  consecBadge.classList.toggle('hidden', !isConsecutive);

  if (current) {
    document.getElementById('stageDisciplineBadge').textContent = `${discLabel} • ATTEMPT ${current.attemptNumber}`;
    renderCurrentLifterSpotlight(current);
  } else {
    document.getElementById('stageDisciplineBadge').textContent = `${discLabel} • SESSION COMPLETE`;
    const nextHint =
      state.activeDiscipline === 'snatch'
        ? `<button id="btnSwitchToCJ" class="btn btn-primary">Switch to Clean &amp; Jerk →</button>`
        : `<button id="btnViewScoreboardFromStage" class="btn btn-primary">View Final Scoreboard →</button>`;

    document.getElementById('currentLifterContent').innerHTML = `
      <div style="padding: 28px 8px; text-align:center;">
        <h2 style="margin:0 0 8px;">No Pending ${discLabel} Attempts</h2>
        <p class="muted-text" style="margin-bottom:16px;">
          ${undeclared.length > 0 ? `${undeclared.length} athlete(s) still have undeclared opening weights below.` : 'All attempts in this view have been judged or passed.'}
        </p>
        ${nextHint}
      </div>
    `;
    const swBtn = document.getElementById('btnSwitchToCJ');
    if (swBtn) {
      swBtn.addEventListener('click', () => {
        state.activeDiscipline = 'cj';
        lastCallerId = null;
        persistAndRender();
      });
    }
    const sbBtn = document.getElementById('btnViewScoreboardFromStage');
    if (sbBtn) {
      sbBtn.addEventListener('click', () => switchTab('scoreboard'));
    }
  }

  renderLastJudgedBar();
  renderUndeclaredPanel(undeclared);
  renderLiftingQueue(queue);
}

function renderCurrentLifterSpotlight(current) {
  const { athlete, discipline, attemptIndex, weight } = current;
  const attempts = athlete[discipline];
  const platePlan = calculateBarbellPlates(weight, athlete.category, state.useCollars);
  const divSummary = formatDivisionSummary(athlete);

  const minCurrentWeight = getMinAllowedWeight(athlete, discipline, attemptIndex);
  const attemptCardsHtml = attempts
    .map((att, idx) => {
      const cls =
        att.status === ATTEMPT_STATUS.GOOD
          ? 'good'
          : att.status === ATTEMPT_STATUS.NO_LIFT
          ? 'nolift'
          : att.status === ATTEMPT_STATUS.PENDING
          ? 'pending'
          : att.status === ATTEMPT_STATUS.PASSED
          ? 'passed'
          : 'undeclared';
      const label = att.weight ? `${att.weight} kg` : att.status === ATTEMPT_STATUS.PASSED ? 'PASS' : '—';
      const isEditable = att.status !== ATTEMPT_STATUS.GOOD && att.status !== ATTEMPT_STATUS.NO_LIFT;
      return `
        <div class="att-mini ${idx === attemptIndex ? 'current' : ''} ${isEditable ? 'editable' : ''}" ${
          isEditable ? `data-spotlight-att="${idx}" title="Click to set Attempt ${idx + 1} weight"` : ''
        }>
          <div class="att-num">ATT ${idx + 1}</div>
          <div class="att-wt"><span class="att-cell ${cls}">${escapeHtml(label)}</span></div>
        </div>
      `;
    })
    .join('');

  const disksHtml = platePlan.perSidePlates
    .map(
      (p) =>
        `<span class="bar-disk ${p.size}" style="background:${p.color};color:${p.textColor};" title="${p.weight}kg">${p.label}</span>`
    )
    .join('');

  const collarHtml = state.useCollars ? `<span class="bar-collar" title="2.5kg collar"></span>` : '';
  const summaryText = platePlan.error
    ? platePlan.error
    : `${platePlan.barWeight}kg bar${state.useCollars ? ' + 5kg collars' : ''} • Per side: ${
        platePlan.perSidePlates.length ? platePlan.perSidePlates.map((p) => `${p.weight}`).join(' + ') + ' kg' : 'Empty bar'
      }${!platePlan.exact ? ` (remainder ${platePlan.remainder}kg)` : ''}`;

  const clockWarnClass = clockSeconds <= 10 ? 'critical' : clockSeconds <= 30 ? 'warn' : '';

  document.getElementById('currentLifterContent').innerHTML = `
    <div class="lifter-hero">
      <div>
        <h2 class="lifter-name">${escapeHtml(athlete.name)}</h2>
        <div class="lifter-meta">
          <span class="meta-chip"><strong>${escapeHtml(athlete.team || 'Unattached')}</strong></span>
          <span class="meta-chip">${escapeHtml(athlete.category || '—')}${divSummary ? ` • ${escapeHtml(divSummary)}` : ''}</span>
          <span class="meta-chip mono">Lot #${athlete.lot ?? '—'}</span>
          <span class="meta-chip mono">Serial ${escapeHtml(athlete.serialNo || '—')}</span>
          <span class="meta-chip mono">BW ${athlete.bodyWeight ? athlete.bodyWeight + ' kg' : '—'}</span>
        </div>
      </div>
      <div class="weight-target-box">
        <div class="weight-target-label">BARBELL WEIGHT</div>
        <div class="weight-target-value mono">${weight}<span>kg</span></div>
        <form id="spotlightWeightForm" class="spotlight-weight-form">
          <input
            id="spotlightWeightInput"
            class="spotlight-weight-input mono"
            type="number"
            min="${minCurrentWeight}"
            step="1"
            value="${weight}"
            aria-label="Update current barbell weight"
          />
          <button type="submit" class="btn btn-primary btn-xs">Set kg</button>
        </form>
      </div>
    </div>

    <div class="stage-mid-row">
      <div class="attempt-series-box">
        <div class="box-label">${discipline === 'snatch' ? 'Snatch' : 'Clean & Jerk'} Progression</div>
        <div class="attempt-cards">${attemptCardsHtml}</div>
      </div>

      <div class="clock-box">
        <div class="box-label">Attempt Clock (${clockDefaultSeconds === 120 ? '2:00 Consecutive' : '1:00 Standard'})</div>
        <div class="clock-display-row">
          <div id="clockValueDisplay" class="clock-time mono ${clockWarnClass}">${formatClock(clockSeconds)}</div>
          <div class="clock-btns">
            <button id="btnClockStartPause" class="btn btn-primary btn-sm">${clockRunning ? 'Pause' : 'Start'}</button>
            <button id="btnClockReset1" class="btn btn-secondary btn-sm">1:00</button>
            <button id="btnClockReset2" class="btn btn-secondary btn-sm">2:00</button>
          </div>
        </div>
      </div>
    </div>

    <div class="barbell-box">
      <div class="box-label">Barbell Loading Diagram</div>
      <div class="barbell-visual">
        <div class="bar-sleeve-left">${collarHtml}${disksHtml}</div>
        <div class="bar-center mono">${platePlan.barWeight}KG</div>
        <div class="bar-sleeve-right">${collarHtml}${disksHtml}</div>
      </div>
      <div class="barbell-summary mono">${escapeHtml(summaryText)}</div>
    </div>

    <div class="judge-action-bar">
      <button id="btnJudgeGood" class="btn btn-good">⚪⚪⚪ GOOD LIFT</button>
      <button id="btnJudgeNoLift" class="btn btn-nolift">🔴🔴🔴 NO LIFT</button>
      <button id="btnJudgeUndo" class="btn btn-secondary" ${undoStack.length === 0 ? 'disabled' : ''}>↩ Undo</button>
    </div>
  `;

  document.getElementById('btnClockStartPause').addEventListener('click', () => {
    if (clockRunning) {
      stopClock();
      updateClockDomOnly();
    } else {
      startClock();
    }
    syncCloudNow(null);
  });

  document.getElementById('btnClockReset1').addEventListener('click', () => {
    stopClock();
    clockDefaultSeconds = 60;
    clockSeconds = 60;
    updateClockDomOnly();
    syncCloudNow(null);
  });

  document.getElementById('btnClockReset2').addEventListener('click', () => {
    stopClock();
    clockDefaultSeconds = 120;
    clockSeconds = 120;
    updateClockDomOnly();
    syncCloudNow(null);
  });

  document.getElementById('spotlightWeightForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = parseOptionalWeight(document.getElementById('spotlightWeightInput').value);
    if (!val || val < minCurrentWeight) {
      showToast(`Minimum allowed weight is ${minCurrentWeight} kg`, 'error');
      return;
    }
    const targetAth = state.athletes.find((a) => a.id === athlete.id);
    if (!targetAth) return;
    pushUndoSnapshot(`Change ${targetAth.name} weight to ${val}kg`);
    targetAth[discipline][attemptIndex] = {
      weight: val,
      status: ATTEMPT_STATUS.PENDING,
      judgedAt: null,
      sequence: null,
    };
    const { queue } = buildLiftingQueue(getFilteredAthletes(), state.activeDiscipline);
    resetClockForQueue(queue);
    showToast(`Updated ${targetAth.name} Attempt ${attemptIndex + 1} to ${val} kg`, 'success');
    persistAndRender();
  });

  document.querySelectorAll('[data-spotlight-att]').forEach((el) => {
    el.addEventListener('click', () => {
      const idx = Number(el.dataset.spotlightAtt);
      openWeightModal(athlete, discipline, idx);
    });
  });

  document.getElementById('btnJudgeGood').addEventListener('click', () => judgeCurrentLift(current, ATTEMPT_STATUS.GOOD));
  document.getElementById('btnJudgeNoLift').addEventListener('click', () => judgeCurrentLift(current, ATTEMPT_STATUS.NO_LIFT));
  document.getElementById('btnJudgeUndo').addEventListener('click', undoLastAction);
}

function judgeCurrentLift(current, verdict) {
  pushUndoSnapshot(`Judge ${current.athlete.name}`);

  const athlete = state.athletes.find((a) => a.id === current.athlete.id);
  if (!athlete) return;

  const att = athlete[current.discipline][current.attemptIndex];
  att.status = verdict;
  att.judgedAt = new Date().toISOString();
  att.sequence = state.sequenceCounter++;

  lastCallerId = athlete.id;

  // Next attempt: manual entry (UNDECLARED) by default, or optional IWF Auto +1kg if enabled
  let nextIdx = -1;
  if (current.attemptIndex < 2) {
    nextIdx = current.attemptIndex + 1;
    if (state.autoProgress) {
      const nextWeight = verdict === ATTEMPT_STATUS.GOOD ? att.weight + 1 : att.weight;
      athlete[current.discipline][nextIdx] = {
        weight: nextWeight,
        status: ATTEMPT_STATUS.PENDING,
        judgedAt: null,
        sequence: null,
      };
    } else {
      athlete[current.discipline][nextIdx] = {
        weight: null,
        status: ATTEMPT_STATUS.UNDECLARED,
        judgedAt: null,
        sequence: null,
      };
    }
  }

  lastJudgedRef = {
    athleteId: athlete.id,
    discipline: current.discipline,
    completedIdx: current.attemptIndex,
    nextIdx,
    verdict,
  };

  if (verdict === ATTEMPT_STATUS.GOOD) {
    playBeep(987, 0.15);
    showToast(`GOOD LIFT — ${athlete.name} (${att.weight}kg)`, 'success');
  } else {
    playBeep(330, 0.25);
    showToast(`NO LIFT — ${athlete.name} (${att.weight}kg)`, 'error');
  }

  const filtered = getFilteredAthletes();
  const { queue } = buildLiftingQueue(filtered, state.activeDiscipline);
  resetClockForQueue(queue);
  persistAndRender({
    name: athlete.name,
    weight: att.weight,
    verdict,
    discipline: current.discipline,
    attemptNumber: current.attemptIndex + 1,
  });
}

function undoLastAction() {
  const prev = undoStack.pop();
  if (!prev) return;
  state.athletes = prev.athletes;
  state.sequenceCounter = prev.sequenceCounter;
  lastJudgedRef = prev.lastJudgedRef;
  lastCallerId = null;
  stopClock();
  clockSeconds = 60;
  clockDefaultSeconds = 60;
  showToast(`Undid: ${prev.label}`, 'warn');
  persistAndRender();
}

function renderLastJudgedBar() {
  const bar = document.getElementById('lastJudgedBar');
  if (!lastJudgedRef || lastJudgedRef.nextIdx === -1) {
    bar.classList.add('hidden');
    return;
  }

  const athlete = state.athletes.find((a) => a.id === lastJudgedRef.athleteId);
  if (!athlete) {
    bar.classList.add('hidden');
    return;
  }

  const nextAtt = athlete[lastJudgedRef.discipline][lastJudgedRef.nextIdx];
  if (!nextAtt || (nextAtt.status !== ATTEMPT_STATUS.PENDING && nextAtt.status !== ATTEMPT_STATUS.UNDECLARED)) {
    bar.classList.add('hidden');
    return;
  }

  const minAllowed = getMinAllowedWeight(athlete, lastJudgedRef.discipline, lastJudgedRef.nextIdx);
  const discName = lastJudgedRef.discipline === 'snatch' ? 'Snatch' : 'C&J';
  const prevAtt = athlete[lastJudgedRef.discipline][lastJudgedRef.completedIdx];
  const prevWeight = prevAtt?.weight ?? minAllowed;
  const isUndeclared = nextAtt.status === ATTEMPT_STATUS.UNDECLARED;

  bar.classList.remove('hidden');
  bar.innerHTML = `
    <div>
      <strong>${isUndeclared ? 'Enter Next Attempt Weight' : 'Next Attempt Declaration'}: ${escapeHtml(athlete.name)}</strong>
      <div class="muted-text">
        ${discName} Attempt ${lastJudgedRef.nextIdx + 1} is currently
        <strong>${isUndeclared ? 'UNDECLARED (manual entry)' : `${nextAtt.weight} kg (PENDING)`}</strong> • Minimum valid: <strong class="mono">${minAllowed} kg</strong>
      </div>
    </div>
    <form id="quickAdjustForm" class="quick-adjust-controls">
      <button type="button" class="btn btn-secondary btn-sm" data-quick-set="${minAllowed}">Min (${minAllowed}kg)</button>
      <button type="button" class="btn btn-secondary btn-sm" data-quick-set="${Math.max(minAllowed, prevWeight + 2)}">+2 (${Math.max(minAllowed, prevWeight + 2)}kg)</button>
      <button type="button" class="btn btn-secondary btn-sm" data-quick-set="${Math.max(minAllowed, prevWeight + 5)}">+5 (${Math.max(minAllowed, prevWeight + 5)}kg)</button>
      <input
        id="quickAdjustInput"
        class="input-control mono"
        type="number"
        min="${minAllowed}"
        step="1"
        placeholder="kg"
        value="${nextAtt.weight ?? ''}"
        required
      />
      <button type="submit" class="btn btn-primary btn-sm">Declare Weight</button>
      <button type="button" id="btnQuickAdjustPass" class="btn btn-ghost btn-sm">Pass</button>
    </form>
  `;

  const applyDeclaredWeight = (val) => {
    if (!val || val < minAllowed) {
      showToast(`Weight must be at least ${minAllowed} kg`, 'error');
      return;
    }
    pushUndoSnapshot(`Declare ${athlete.name} Attempt ${lastJudgedRef.nextIdx + 1}: ${val}kg`);
    athlete[lastJudgedRef.discipline][lastJudgedRef.nextIdx] = {
      weight: val,
      status: ATTEMPT_STATUS.PENDING,
      judgedAt: null,
      sequence: null,
    };
    const { queue } = buildLiftingQueue(getFilteredAthletes(), state.activeDiscipline);
    resetClockForQueue(queue);
    showToast(`Declared ${athlete.name} Attempt ${lastJudgedRef.nextIdx + 1}: ${val} kg (PENDING)`, 'success');
    persistAndRender();
  };

  bar.querySelectorAll('[data-quick-set]').forEach((btn) => {
    btn.addEventListener('click', () => applyDeclaredWeight(Number(btn.dataset.quickSet)));
  });

  document.getElementById('quickAdjustForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = parseOptionalWeight(document.getElementById('quickAdjustInput').value);
    applyDeclaredWeight(val);
  });

  document.getElementById('btnQuickAdjustPass').addEventListener('click', () => {
    pushUndoSnapshot(`Pass ${athlete.name} Attempt ${lastJudgedRef.nextIdx + 1}`);
    athlete[lastJudgedRef.discipline][lastJudgedRef.nextIdx] = {
      weight: null,
      status: ATTEMPT_STATUS.PASSED,
      judgedAt: null,
      sequence: null,
    };
    showToast(`${athlete.name} passed Attempt ${lastJudgedRef.nextIdx + 1}`, 'warn');
    persistAndRender();
  });
}

function renderUndeclaredPanel(undeclared) {
  const panel = document.getElementById('undeclaredPanel');
  const list = document.getElementById('undeclaredList');

  if (undeclared.length === 0) {
    panel.classList.add('hidden');
    return;
  }

  panel.classList.remove('hidden');
  list.innerHTML = undeclared
    .map((item) => {
      const minW = getMinAllowedWeight(item.athlete, item.discipline, item.attemptIndex);
      return `
      <div class="undeclared-row">
        <div>
          <strong>${escapeHtml(item.athlete.name)}</strong>
          <span class="muted-text">• ${escapeHtml(item.athlete.category || '')} • Attempt ${item.attemptNumber} (Min ${minW} kg)</span>
        </div>
        <form class="undeclared-declare-form" data-id="${escapeHtml(item.athlete.id)}" data-disc="${item.discipline}" data-idx="${item.attemptIndex}">
          <input type="number" min="${minW}" step="1" placeholder="Min ${minW}kg" class="input-control mono" required />
          <button type="submit" class="btn btn-primary btn-sm">Declare Weight</button>
          <button type="button" class="btn btn-ghost btn-sm" data-pass-undeclared="1">Pass</button>
        </form>
      </div>
    `;
    })
    .join('');

  list.querySelectorAll('.undeclared-declare-form').forEach((form) => {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const id = form.dataset.id;
      const disc = form.dataset.disc;
      const idx = Number(form.dataset.idx);
      const val = parseOptionalWeight(form.querySelector('input').value);
      if (!val) return;
      const ath = state.athletes.find((a) => a.id === id);
      if (!ath) return;
      const minW = getMinAllowedWeight(ath, disc, idx);
      if (val < minW) {
        showToast(`Minimum allowed weight is ${minW} kg`, 'error');
        return;
      }
      pushUndoSnapshot(`Declare ${ath.name} Attempt ${idx + 1}: ${val}kg`);
      ath[disc][idx] = { weight: val, status: ATTEMPT_STATUS.PENDING, judgedAt: null, sequence: null };
      const { queue } = buildLiftingQueue(getFilteredAthletes(), state.activeDiscipline);
      resetClockForQueue(queue);
      showToast(`Declared ${ath.name} Attempt ${idx + 1}: ${val} kg (PENDING)`, 'success');
      persistAndRender();
    });

    const passBtn = form.querySelector('[data-pass-undeclared]');
    if (passBtn) {
      passBtn.addEventListener('click', () => {
        const ath = state.athletes.find((a) => a.id === form.dataset.id);
        if (!ath) return;
        const idx = Number(form.dataset.idx);
        pushUndoSnapshot(`Pass ${ath.name} Attempt ${idx + 1}`);
        ath[form.dataset.disc][idx] = { weight: null, status: ATTEMPT_STATUS.PASSED, judgedAt: null, sequence: null };
        showToast(`${ath.name} passed Attempt ${idx + 1}`, 'warn');
        persistAndRender();
      });
    }
  });
}

function renderLiftingQueue(queue) {
  const list = document.getElementById('liftingQueueList');
  if (queue.length === 0) {
    list.innerHTML = `<div class="muted-text" style="padding:12px 0;">Queue is empty for this view.</div>`;
    return;
  }

  list.innerHTML = queue
    .map((item, idx) => {
      const badge = idx === 0 ? 'ON DECK' : idx === 1 ? 'NEXT' : `#${idx + 1}`;
      return `
        <div class="queue-item ${idx === 0 ? 'on-deck' : ''}">
          <div class="queue-pos mono">${idx + 1}</div>
          <div class="queue-info">
            <div class="queue-name">${escapeHtml(item.athlete.name)}</div>
            <div class="queue-sub">
              ${badge} • Att ${item.attemptNumber} • Lot ${item.athlete.lot ?? '—'} • ${escapeHtml(item.athlete.category || '')}
            </div>
          </div>
          <button class="queue-weight-btn mono" data-queue-edit="${escapeHtml(item.athlete.id)}|${item.discipline}|${item.attemptIndex}" title="Click to change weight">
            ${item.weight} kg
          </button>
        </div>
      `;
    })
    .join('');

  list.querySelectorAll('[data-queue-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [id, disc, idxStr] = btn.dataset.queueEdit.split('|');
      const ath = state.athletes.find((a) => a.id === id);
      if (ath) openWeightModal(ath, disc, Number(idxStr));
    });
  });
}

// ---------- Scoreboard & Medals ----------

function getScoreboardStandings() {
  let athletes = getFilteredAthletes();
  if (scoreboardSection !== 'ALL') {
    athletes = athletes.filter((a) => Boolean(a.divisions?.[scoreboardSection]));
  }
  return computeStandings(athletes);
}

function renderScoreboardTab() {
  const activeDivs = getActiveDivisions(state.enabledDivisions);

  // Sync section filter dropdown near Search
  const sectionSel = document.getElementById('scoreboardSectionSelect');
  if (sectionSel) {
    const validKeys = new Set(['ALL', ...activeDivs.map((d) => d.key)]);
    if (!validKeys.has(scoreboardSection)) scoreboardSection = 'ALL';
    sectionSel.innerHTML =
      `<option value="ALL">All Sections</option>` +
      activeDivs
        .map(
          (d) =>
            `<option value="${escapeHtml(d.key)}" ${scoreboardSection === d.key ? 'selected' : ''}>Section: ${escapeHtml(d.code)} (${escapeHtml(d.label)})</option>`
        )
        .join('');
  }

  const standings = getScoreboardStandings();
  const query = (document.getElementById('scoreboardSearch').value || '').trim().toLowerCase();

  renderPodiums(standings);

  // Dynamic Scoreboard Header (hides disabled division columns)
  const head = document.getElementById('scoreboardHead');
  head.innerHTML = `
    <tr>
      <th>Rank</th>
      <th>Serial</th>
      <th>Lot</th>
      <th>Name</th>
      <th>Team</th>
      <th>Category</th>
      ${activeDivs.map((d) => `<th>${escapeHtml(d.label)}</th>`).join('')}
      <th>BW</th>
      <th>Sn 1</th>
      <th>Sn 2</th>
      <th>Sn 3</th>
      <th>Best Sn</th>
      <th>C&amp;J 1</th>
      <th>C&amp;J 2</th>
      <th>C&amp;J 3</th>
      <th>Best C&amp;J</th>
      <th>Total</th>
      <th>Sinclair</th>
    </tr>
  `;

  const visible = standings.filter((a) => {
    if (!query) return true;
    const divCodes = activeDivs.map((d) => a.divisions?.[d.key] || '').join(' ');
    return [a.name, a.team, a.serialNo, String(a.lot ?? ''), a.category, divCodes]
      .join(' ')
      .toLowerCase()
      .includes(query);
  });

  // Sort by Group, then Rank (ranked first, then unranked)
  visible.sort((a, b) => {
    const gCmp = a.groupKey.localeCompare(b.groupKey);
    if (gCmp !== 0) return gCmp;
    const rA = a.rank ?? 9999;
    const rB = b.rank ?? 9999;
    if (rA !== rB) return rA - rB;
    return (a.lot ?? 9999) - (b.lot ?? 9999);
  });

  const body = document.getElementById('scoreboardBody');
  const colSpan = 16 + activeDivs.length;
  if (visible.length === 0) {
    body.innerHTML = `<tr><td colspan="${colSpan}" class="muted-text" style="text-align:center;padding:24px;">No athletes match the current filter.</td></tr>`;
    return;
  }

  const renderAttemptBtn = (athleteId, disc, idx, att) => {
    const cls =
      att.status === ATTEMPT_STATUS.GOOD
        ? 'good'
        : att.status === ATTEMPT_STATUS.NO_LIFT
        ? 'nolift'
        : att.status === ATTEMPT_STATUS.PENDING
        ? 'pending'
        : att.status === ATTEMPT_STATUS.PASSED
        ? 'passed'
        : 'undeclared';
    const text = att.weight ? String(att.weight) : att.status === ATTEMPT_STATUS.PASSED ? 'PASS' : '—';
    const editable = att.status === ATTEMPT_STATUS.PENDING || att.status === ATTEMPT_STATUS.UNDECLARED;
    return `<button class="att-cell att-cell-btn ${cls}" data-edit-att="${athleteId}|${disc}|${idx}" ${
      editable ? '' : 'title="Already judged/passed"'
    }>${escapeHtml(text)}</button>`;
  };

  body.innerHTML = visible
    .map((a) => {
      const divCells = activeDivs
        .map((d) => {
          const val = a.divisions?.[d.key] || '';
          return `<td>${val ? `<span class="div-code-pill mono">${escapeHtml(val)}</span>` : `<span class="div-code-empty">—</span>`}</td>`;
        })
        .join('');

      const isEliminated =
        isEliminatedInDiscipline(a.snatch) || isEliminatedInDiscipline(a.cj);
      const lastThreeCells = isEliminated
        ? `<td colspan="3"><span class="eliminated-badge">ELIMINATED</span></td>`
        : `<td class="mono"><strong>${a.bestCJ || '—'}</strong></td>
           <td class="mono"><strong>${a.total || '—'}</strong></td>
           <td class="mono">${a.sinclair || '—'}</td>`;

      return `
      <tr>
        <td class="mono"><strong>${a.rank ?? (isEliminated ? 'ELIM' : '—')}</strong></td>
        <td class="mono">${escapeHtml(a.serialNo || '—')}</td>
        <td class="mono">${a.lot ?? '—'}</td>
        <td><strong>${escapeHtml(a.name)}</strong></td>
        <td>${escapeHtml(a.team || '—')}</td>
        <td>${escapeHtml(a.category || '—')}</td>
        ${divCells}
        <td class="mono">${a.bodyWeight ?? '—'}</td>
        <td>${renderAttemptBtn(a.id, 'snatch', 0, a.snatch[0])}</td>
        <td>${renderAttemptBtn(a.id, 'snatch', 1, a.snatch[1])}</td>
        <td>${renderAttemptBtn(a.id, 'snatch', 2, a.snatch[2])}</td>
        <td class="mono"><strong>${a.bestSnatch || '—'}</strong></td>
        <td>${renderAttemptBtn(a.id, 'cj', 0, a.cj[0])}</td>
        <td>${renderAttemptBtn(a.id, 'cj', 1, a.cj[1])}</td>
        <td>${renderAttemptBtn(a.id, 'cj', 2, a.cj[2])}</td>
        ${lastThreeCells}
      </tr>
    `;
    })
    .join('');

  body.querySelectorAll('[data-edit-att]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [athleteId, discipline, idxStr] = btn.dataset.editAtt.split('|');
      const attemptIndex = Number(idxStr);
      const ath = state.athletes.find((x) => x.id === athleteId);
      if (!ath) return;
      const att = ath[discipline][attemptIndex];
      if (att.status === ATTEMPT_STATUS.GOOD || att.status === ATTEMPT_STATUS.NO_LIFT) {
        showToast('Use Undo on Live Stage to reverse a judged lift.', 'warn');
        return;
      }
      openWeightModal(ath, discipline, attemptIndex);
    });
  });
}

function renderPodiums(standings) {
  const section = document.getElementById('podiumSection');
  if (!showPodiums || standings.length === 0) {
    section.classList.add('hidden');
    return;
  }

  const groups = new Map();
  for (const a of standings) {
    if (!a.rank || a.rank > 3) continue;
    if (!groups.has(a.groupKey)) groups.set(a.groupKey, []);
    groups.get(a.groupKey).push(a);
  }

  if (groups.size === 0) {
    section.classList.add('hidden');
    return;
  }

  section.classList.remove('hidden');
  section.innerHTML = Array.from(groups.entries())
    .sort(([k1], [k2]) => k1.localeCompare(k2))
    .map(([groupName, winners]) => {
      winners.sort((a, b) => a.rank - b.rank);
      const rows = winners
        .map(
          (w) => `
          <div class="podium-row">
            <span><span class="medal-badge medal-${w.rank}">${w.rank === 1 ? '🥇' : w.rank === 2 ? '🥈' : '🥉'}</span>${escapeHtml(w.name)}</span>
            <strong class="mono">${w.total} kg</strong>
          </div>
        `
        )
        .join('');
      return `
        <div class="podium-card">
          <h4>${escapeHtml(groupName)} — Podium</h4>
          ${rows}
        </div>
      `;
    })
    .join('');
}

// ---------- Import & Roster Tab ----------

function renderImportRosterTab() {
  const activeDivs = getActiveDivisions(state.enabledDivisions);

  // Sync Championship Details card inputs
  const champNameEl = document.getElementById('champNameInput');
  if (champNameEl) champNameEl.value = state.competitionName || '';
  const champVenueEl = document.getElementById('champVenueInput');
  if (champVenueEl) champVenueEl.value = state.venue || '';
  const dfText = document.getElementById('champDateFromText');
  const dfCal = document.getElementById('champDateFromCal');
  if (dfText) dfText.value = state.dateFrom || '';
  if (dfCal) dfCal.value = /^\d{4}-\d{2}-\d{2}$/.test(state.dateFrom || '') ? state.dateFrom : '';
  const dtText = document.getElementById('champDateToText');
  const dtCal = document.getElementById('champDateToCal');
  if (dtText) dtText.value = state.dateTo || '';
  if (dtCal) dtCal.value = /^\d{4}-\d{2}-\d{2}$/.test(state.dateTo || '') ? state.dateTo : '';

  const logoPreview = document.getElementById('champLogoPreview');
  const removeLogoBtn = document.getElementById('btnRemoveChampLogo');
  if (logoPreview && removeLogoBtn) {
    if (state.logoDataUrl) {
      logoPreview.src = state.logoDataUrl;
      logoPreview.classList.remove('hidden');
      removeLogoBtn.classList.remove('hidden');
    } else {
      logoPreview.removeAttribute('src');
      logoPreview.classList.add('hidden');
      removeLogoBtn.classList.add('hidden');
    }
  }

  // Sync division toggle button states
  document.querySelectorAll('#divisionToggleGroup [data-div-key]').forEach((btn) => {
    const key = btn.dataset.divKey;
    btn.classList.toggle('active', state.enabledDivisions?.[key] !== false);
  });

  // Update active template schema preview
  const schemaEl = document.getElementById('templateSchemaPreview');
  if (schemaEl) {
    schemaEl.textContent = getTemplateHeaders(state.enabledDivisions).join(', ');
  }

  // Render Add Single Athlete division inputs (only enabled divisions)
  const addDivBox = document.getElementById('addAthleteDivisionFields');
  if (addDivBox) {
    addDivBox.innerHTML = activeDivs
      .map(
        (d) =>
          `<label>${escapeHtml(d.label)} (${d.code})<input name="div_${d.key}" type="text" maxlength="4" placeholder="${d.code} or blank" /></label>`
      )
      .join('');
  }

  // Render dynamic Roster Table header
  const rosterHead = document.getElementById('rosterHead');
  rosterHead.innerHTML = `
    <tr>
      <th>Serial No</th>
      <th>Lot</th>
      <th>Name</th>
      <th>DOB</th>
      <th>Team</th>
      <th>Category</th>
      ${activeDivs.map((d) => `<th>${escapeHtml(d.label)}</th>`).join('')}
      <th>Body Weight</th>
      <th>Snatch 1</th>
      <th>C&amp;J 1</th>
      <th>Actions</th>
    </tr>
  `;

  document.getElementById('rosterTotalInline').textContent = String(state.athletes.length);
  const body = document.getElementById('rosterBody');

  if (state.athletes.length === 0) {
    body.innerHTML = `<tr><td colspan="${10 + activeDivs.length}" class="muted-text" style="text-align:center;padding:24px;">No athletes imported yet. Download a template or load sample athletes above.</td></tr>`;
    return;
  }

  body.innerHTML = state.athletes
    .map((a) => {
      const sn1 = a.snatch[0];
      const cj1 = a.cj[0];
      const fmtOpen = (att) => {
        if (!att || att.weight === null) return `<span class="att-cell undeclared">Undeclared</span>`;
        const cls = att.status === ATTEMPT_STATUS.GOOD ? 'good' : att.status === ATTEMPT_STATUS.NO_LIFT ? 'nolift' : 'pending';
        return `<span class="att-cell ${cls} mono">${att.weight} (${att.status})</span>`;
      };
      const divCells = activeDivs
        .map((d) => {
          const val = a.divisions?.[d.key] || '';
          return `<td>${val ? `<span class="div-code-pill mono">${escapeHtml(val)}</span>` : `<span class="div-code-empty">—</span>`}</td>`;
        })
        .join('');

      return `
        <tr>
          <td class="mono">${escapeHtml(a.serialNo || '—')}</td>
          <td class="mono">${a.lot ?? '—'}</td>
          <td><strong>${escapeHtml(a.name)}</strong></td>
          <td class="mono">${escapeHtml(a.dob || '—')}</td>
          <td>${escapeHtml(a.team || '—')}</td>
          <td>${escapeHtml(a.category || '—')}</td>
          ${divCells}
          <td class="mono">${a.bodyWeight ?? '—'}</td>
          <td>${fmtOpen(sn1)}</td>
          <td>${fmtOpen(cj1)}</td>
          <td>
            <button class="btn btn-secondary btn-xs" data-edit-athlete="${escapeHtml(a.id)}">Edit</button>
            <button class="btn btn-ghost btn-xs" data-delete-athlete="${escapeHtml(a.id)}">Delete</button>
          </td>
        </tr>
      `;
    })
    .join('');

  body.querySelectorAll('[data-edit-athlete]').forEach((btn) => {
    btn.addEventListener('click', () => openEditAthleteModal(btn.dataset.editAthlete));
  });

  body.querySelectorAll('[data-delete-athlete]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ath = state.athletes.find((a) => a.id === btn.dataset.deleteAthlete);
      if (!ath) return;
      pushUndoSnapshot(`Delete ${ath.name}`);
      state.athletes = state.athletes.filter((a) => a.id !== ath.id);
      showToast(`Removed ${ath.name}`, 'warn');
      persistAndRender();
    });
  });
}

async function handleImportFile(file) {
  if (!file) return;
  const previewBox = document.getElementById('importPreviewBox');
  previewBox.classList.remove('hidden');
  previewBox.innerHTML = `<div class="muted-text">Parsing <strong>${escapeHtml(file.name)}</strong>...</div>`;

  try {
    let rawRows = [];
    let sheetName = 'CSV';

    if (file.name.toLowerCase().endsWith('.xlsx')) {
      const buf = await file.arrayBuffer();
      const parsed = await parseXlsxFile(buf);
      rawRows = parsed.rows;
      sheetName = parsed.sheetName;
    } else {
      const text = await file.text();
      rawRows = parseCsvText(text);
    }

    const analysis = analyzeImportRows(rawRows, state.athletes, state.enabledDivisions);
    pendingImport = {
      fileName: file.name,
      sheetName,
      ...analysis,
    };

    renderImportPreview();
  } catch (err) {
    pendingImport = null;
    previewBox.innerHTML = `<div class="alert-warning"><strong>Import Error:</strong> ${escapeHtml(err.message || String(err))}</div>`;
  }
}

function renderImportPreview() {
  const box = document.getElementById('importPreviewBox');
  if (!pendingImport) {
    box.classList.add('hidden');
    return;
  }

  const { fileName, sheetName, validRows, skippedRows, warnings } = pendingImport;
  const warningsHtml =
    warnings.length > 0
      ? `<div class="preview-warnings"><strong>Consistency &amp; Validation Notes:</strong><ul>${warnings
          .slice(0, 8)
          .map((w) => `<li>${escapeHtml(w)}</li>`)
          .join('')}${warnings.length > 8 ? `<li>...and ${warnings.length - 8} more</li>` : ''}</ul></div>`
      : '';

  const activeDivs = getActiveDivisions(state.enabledDivisions);
  const previewRowsHtml = validRows
    .slice(0, 5)
    .map(
      (a) =>
        `<tr>
          <td>${escapeHtml(a.serialNo)}</td>
          <td>${a.lot ?? ''}</td>
          <td>${escapeHtml(a.name)}</td>
          <td>${escapeHtml(a.category)}</td>
          ${activeDivs.map((d) => `<td>${escapeHtml(a.divisions?.[d.key] || '—')}</td>`).join('')}
          <td>${a.snatch[0].weight !== null ? `${a.snatch[0].weight}kg (PENDING)` : 'Undeclared'}</td>
          <td>${a.cj[0].weight !== null ? `${a.cj[0].weight}kg (PENDING)` : 'Undeclared'}</td>
        </tr>`
    )
    .join('');

  box.classList.remove('hidden');
  box.innerHTML = `
    <div>
      <strong>Ready to ADD ${validRows.length} athlete(s)</strong> from <code>${escapeHtml(fileName)}</code> (Sheet: <code>${escapeHtml(sheetName)}</code>).
      ${skippedRows.length ? `<span class="muted-text">${skippedRows.length} blank/invalid row(s) skipped.</span>` : ''}
      <div class="muted-text">
        Existing athletes: <strong>${state.athletes.length}</strong> → New total after upload: <strong>${state.athletes.length + validRows.length}</strong>.
        Opening weights will be imported as <strong>PENDING</strong>.
      </div>
    </div>
    ${warningsHtml}
    ${
      validRows.length > 0
        ? `<div class="table-scroll" style="margin:10px 0;">
            <table class="data-table">
              <thead><tr><th>Serial</th><th>Lot</th><th>Name</th><th>Category</th>${activeDivs.map((d) => `<th>${escapeHtml(d.label)}</th>`).join('')}<th>Snatch 1</th><th>C&amp;J 1</th></tr></thead>
              <tbody>${previewRowsHtml}</tbody>
            </table>
           </div>`
        : ''
    }
    <div class="button-row">
      <button id="btnConfirmImport" class="btn btn-primary btn-sm" ${validRows.length === 0 ? 'disabled' : ''}>
        Confirm &amp; ADD ${validRows.length} Athlete(s)
      </button>
      <button id="btnCancelImport" class="btn btn-ghost btn-sm">Cancel</button>
    </div>
  `;

  document.getElementById('btnConfirmImport').addEventListener('click', () => {
    pushUndoSnapshot(`Import ${validRows.length} athletes`);
    state.athletes = [...state.athletes, ...validRows];
    showToast(`Added ${validRows.length} athlete(s) with PENDING opening weights.`, 'success');
    pendingImport = null;
    box.classList.add('hidden');
    document.getElementById('fileImportInput').value = '';
    persistAndRender();
  });

  document.getElementById('btnCancelImport').addEventListener('click', () => {
    pendingImport = null;
    box.classList.add('hidden');
    document.getElementById('fileImportInput').value = '';
  });
}

// ---------- Modals ----------

function openClearModal() {
  document.getElementById('clearModalCount').textContent = String(state.athletes.length);
  document.getElementById('modalBackupConfirm').textContent = '';
  document.getElementById('clearDataModal').classList.remove('hidden');
}

function closeClearModal() {
  document.getElementById('clearDataModal').classList.add('hidden');
}

async function downloadJsonBackup(useDiskPicker = false) {
  const payload = createBackupPayload(state);
  const jsonText = JSON.stringify(payload, null, 2);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const filename = `weightlifting-backup-${stamp}.json`;

  if (useDiskPicker && typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: filename,
        types: [
          {
            description: 'JSON Competition Backup',
            accept: { 'application/json': ['.json'] },
          },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(jsonText);
      await writable.close();
      state.lastBackupAt = new Date().toISOString();
      saveState(state);
      renderHeaderAndContext();
      showToast('Backup saved to your PC hard disk.', 'success');
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      // Fall back to standard browser download to PC Downloads folder
    }
  }

  const blob = new Blob([jsonText], { type: 'application/json' });
  downloadBlob(blob, filename);
  state.lastBackupAt = new Date().toISOString();
  saveState(state);
  renderHeaderAndContext();
  showToast('JSON backup saved to your PC Downloads folder.', 'success');
}

function openEditAthleteModal(athleteId) {
  const ath = state.athletes.find((a) => a.id === athleteId);
  if (!ath) return;
  const form = document.getElementById('editAthleteForm');
  form.elements.id.value = ath.id;
  form.elements.serialNo.value = ath.serialNo;
  form.elements.lot.value = ath.lot ?? '';
  form.elements.name.value = ath.name;
  form.elements.dob.value = ath.dob;
  form.elements.team.value = ath.team;
  form.elements.category.value = ath.category;
  form.elements.bodyWeight.value = ath.bodyWeight ?? '';

  const activeDivs = getActiveDivisions(state.enabledDivisions);
  const editDivBox = document.getElementById('editAthleteDivisionFields');
  if (editDivBox) {
    editDivBox.innerHTML = activeDivs
      .map(
        (d) =>
          `<label>${escapeHtml(d.label)} (${d.code})<input name="div_${d.key}" type="text" maxlength="4" value="${escapeHtml(ath.divisions?.[d.key] || '')}" placeholder="${d.code}" /></label>`
      )
      .join('');
  }

  [0, 1, 2].forEach((idx) => {
    const snField = form.elements[`snatch${idx + 1}`];
    const cjField = form.elements[`cj${idx + 1}`];
    const snJudged = ath.snatch[idx].status === ATTEMPT_STATUS.GOOD || ath.snatch[idx].status === ATTEMPT_STATUS.NO_LIFT;
    const cjJudged = ath.cj[idx].status === ATTEMPT_STATUS.GOOD || ath.cj[idx].status === ATTEMPT_STATUS.NO_LIFT;
    snField.value = ath.snatch[idx].weight ?? '';
    cjField.value = ath.cj[idx].weight ?? '';
    snField.disabled = snJudged;
    cjField.disabled = cjJudged;
  });

  document.getElementById('editAthleteModal').classList.remove('hidden');
}

function openWeightModal(athlete, discipline, attemptIndex) {
  weightEditTarget = { athleteId: athlete.id, discipline, attemptIndex };
  const att = athlete[discipline][attemptIndex];
  const minAllowed = getMinAllowedWeight(athlete, discipline, attemptIndex);
  const discLabel = discipline === 'snatch' ? 'Snatch' : 'Clean & Jerk';

  document.getElementById('weightModalDesc').textContent = `${athlete.name} — ${discLabel} Attempt ${attemptIndex + 1}`;
  const input = document.getElementById('weightModalInput');
  input.min = String(minAllowed);
  input.value = att.weight ?? minAllowed;
  document.getElementById('weightModalMinHint').textContent = `Minimum allowed weight: ${minAllowed} kg`;
  document.getElementById('weightModal').classList.remove('hidden');
  input.focus();
}

function switchTab(tabName) {
  activeTab = tabName;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
}

// ---------- Event Wiring ----------

function initEvents() {
  // Navigation tabs
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Competition title
  document.getElementById('competitionNameInput').addEventListener('change', (e) => {
    state.competitionName = e.target.value.trim() || 'Weightlifting Competition';
    persistAndRender();
  });

  // Filter & Discipline
  document.getElementById('groupFilterSelect').addEventListener('change', (e) => {
    state.selectedGroup = e.target.value;
    const { queue } = buildLiftingQueue(getFilteredAthletes(), state.activeDiscipline);
    resetClockForQueue(queue);
    persistAndRender();
  });

  document.querySelectorAll('.disc-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeDiscipline = btn.dataset.discipline;
      lastCallerId = null;
      const { queue } = buildLiftingQueue(getFilteredAthletes(), state.activeDiscipline);
      resetClockForQueue(queue);
      persistAndRender();
    });
  });

  document.getElementById('chkCollars').addEventListener('change', (e) => {
    state.useCollars = e.target.checked;
    persistAndRender();
  });

  const autoProgressEl = document.getElementById('chkAutoProgress');
  if (autoProgressEl) {
    autoProgressEl.addEventListener('change', (e) => {
      state.autoProgress = e.target.checked;
      showToast(
        state.autoProgress
          ? 'Auto +1kg next attempt enabled.'
          : 'Manual next-attempt entry enabled (no automatic +1kg).',
        'info'
      );
      saveState(state);
    });
  }

  document.getElementById('btnToggleSound').addEventListener('click', () => {
    state.soundEnabled = !state.soundEnabled;
    persistAndRender();
  });

  // Empty state quick buttons
  document.getElementById('btnGoToImport').addEventListener('click', () => switchTab('import'));
  const loadSampleFn = () => {
    const samples = createSampleAthletes();
    pushUndoSnapshot('Load sample athletes');
    state.athletes = [...state.athletes, ...samples];
    const { queue } = buildLiftingQueue(getFilteredAthletes(), state.activeDiscipline);
    resetClockForQueue(queue);
    showToast(`Added ${samples.length} sample athletes (opening weights PENDING).`, 'success');
    persistAndRender();
  };
  document.getElementById('btnLoadSampleFromStage').addEventListener('click', loadSampleFn);
  document.getElementById('btnLoadSample').addEventListener('click', loadSampleFn);

  // Backup / Restore / Clear Data (topbar + Athletes & Import page)
  document.getElementById('btnBackupJson').addEventListener('click', () => downloadJsonBackup(true));
  document.getElementById('btnImportBackupDisk').addEventListener('click', () => downloadJsonBackup(true));
  document.getElementById('btnImportClearData').addEventListener('click', openClearModal);

  const handleRestoreFile = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const restored = parseBackupPayload(text);
      pushUndoSnapshot('Restore JSON backup');
      state = { ...state, ...restored };
      showToast(`Restored ${state.athletes.length} athletes from backup.`, 'success');
      persistAndRender();
    } catch (err) {
      showToast(err.message || 'Invalid backup file.', 'error');
    } finally {
      e.target.value = '';
    }
  };
  document.getElementById('inputRestoreJson').addEventListener('change', handleRestoreFile);
  document.getElementById('inputImportRestoreJson').addEventListener('change', handleRestoreFile);

  // Division Enable / Disable buttons
  document.querySelectorAll('#divisionToggleGroup [data-div-key]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.divKey;
      const current = state.enabledDivisions?.[key] !== false;
      state.enabledDivisions = {
        ...state.enabledDivisions,
        [key]: !current,
      };
      const divInfo = AGE_DIVISIONS.find((d) => d.key === key);
      showToast(
        `${divInfo?.label || key} ${!current ? 'enabled' : 'hidden'} in templates, Import & Scoreboard.`,
        'info'
      );
      persistAndRender();
    });
  });

  document.getElementById('btnOpenClearModal').addEventListener('click', openClearModal);
  document.getElementById('btnCloseClearModal').addEventListener('click', closeClearModal);
  document.getElementById('btnCancelClear').addEventListener('click', closeClearModal);
  document.getElementById('btnModalBackupFirst').addEventListener('click', () => {
    downloadJsonBackup();
    document.getElementById('modalBackupConfirm').textContent = '✓ Backup downloaded';
  });
  document.getElementById('btnConfirmClear').addEventListener('click', () => {
    stopClock();
    clearStoredState();
    undoStack = [];
    lastJudgedRef = null;
    lastCallerId = null;
    pendingImport = null;
    state = {
      ...loadState(),
      athletes: [],
      sequenceCounter: 1,
    };
    closeClearModal();
    showToast('All competition data cleared.', 'warn');
    persistAndRender();
  });

  // Cloud Sync Modal
  const refreshCloudModalPreview = () => {
    const dbVal = normalizeFirebaseUrl(document.getElementById('cloudDbUrlInput').value);
    const roomVal = sanitizeRoomId(document.getElementById('cloudRoomIdInput').value);
    const shareBox = document.getElementById('cloudShareSection');
    const shareInput = document.getElementById('cloudShareUrlInput');
    if (dbVal) {
      shareBox.classList.remove('hidden');
      shareInput.value = buildDisplayShareUrl(dbVal, roomVal);
    } else if (lanSyncInfo.available && lanSyncInfo.lanIps.length > 0) {
      shareBox.classList.remove('hidden');
      shareInput.value = `http://${lanSyncInfo.lanIps[0]}:${lanSyncInfo.port}/display.html`;
    } else {
      shareBox.classList.add('hidden');
      shareInput.value = '';
    }
  };

  document.getElementById('btnOpenCloudModal').addEventListener('click', () => {
    document.getElementById('chkCloudEnabled').checked = cloudConfig.enabled;
    document.getElementById('cloudDbUrlInput').value = cloudConfig.dbUrl;
    document.getElementById('cloudRoomIdInput').value = cloudConfig.roomId;
    document.getElementById('cloudTestStatus').textContent = cloudLastError ? `Last error: ${cloudLastError}` : '';
    refreshCloudModalPreview();
    document.getElementById('cloudSyncModal').classList.remove('hidden');
  });

  document.getElementById('btnCloseCloudModal').addEventListener('click', () => {
    document.getElementById('cloudSyncModal').classList.add('hidden');
  });
  document.getElementById('btnCancelCloudModal').addEventListener('click', () => {
    document.getElementById('cloudSyncModal').classList.add('hidden');
  });
  document.getElementById('cloudDbUrlInput').addEventListener('input', refreshCloudModalPreview);
  document.getElementById('cloudRoomIdInput').addEventListener('input', refreshCloudModalPreview);

  document.getElementById('btnCopyDisplayLink').addEventListener('click', async () => {
    const url = document.getElementById('cloudShareUrlInput').value;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      showToast('Copied Display Screen link for second computer.', 'success');
    } catch {
      document.getElementById('cloudShareUrlInput').select();
      showToast('Select and copy the Display Screen link above.', 'info');
    }
  });

  document.getElementById('cloudSyncForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const enabled = document.getElementById('chkCloudEnabled').checked;
    const dbUrl = normalizeFirebaseUrl(document.getElementById('cloudDbUrlInput').value);
    const roomId = sanitizeRoomId(document.getElementById('cloudRoomIdInput').value);
    const statusEl = document.getElementById('cloudTestStatus');

    if (enabled && !dbUrl) {
      statusEl.textContent = 'Please enter your Firebase Realtime Database URL.';
      return;
    }

    cloudConfig = saveCloudConfig({ enabled, dbUrl, roomId });
    refreshCloudModalPreview();

    if (!cloudConfig.enabled) {
      cloudStatusState = 'off';
      updateCloudBadge();
      statusEl.textContent = 'Cloud sync disabled (using local browser storage only).';
      showToast('Cloud sync disabled.', 'info');
      return;
    }

    statusEl.textContent = 'Connecting & pushing current competition state...';
    const ok = await syncCloudNow(null);
    if (ok) {
      statusEl.textContent = '✓ Connected and synced! Open the Display Link above on your second computer.';
      showToast('Cloud Live Sync connected.', 'success');
    } else {
      statusEl.textContent = `Connection error: ${cloudLastError}`;
      showToast(cloudLastError, 'error');
    }
  });

  // Scoreboard search & exports & display screen
  document.getElementById('btnOpenDisplayTop').addEventListener('click', openSecondScreenDisplay);
  document.getElementById('btnOpenDisplayBoard').addEventListener('click', openSecondScreenDisplay);
  document.getElementById('btnOpenAthleteTvTop').addEventListener('click', openAthleteTvDisplay);
  document.getElementById('btnOpenAthleteTvStage').addEventListener('click', openAthleteTvDisplay);
  document.getElementById('btnOpenAthleteTvBoard').addEventListener('click', openAthleteTvDisplay);

  if (syncChannel) {
    syncChannel.onmessage = (ev) => {
      if (ev.data && ev.data.type === 'REQUEST_SYNC') {
        broadcastSync();
      }
    };
  }

  document.getElementById('scoreboardSearch').addEventListener('input', renderScoreboardTab);
  document.getElementById('scoreboardSectionSelect').addEventListener('change', (e) => {
    scoreboardSection = e.target.value;
    renderScoreboardTab();
  });
  document.getElementById('btnToggleMedals').addEventListener('click', () => {
    showPodiums = !showPodiums;
    renderScoreboardTab();
  });

  document.getElementById('btnExportResultsXlsx').addEventListener('click', () => {
    const standings = getScoreboardStandings();
    const resultRows = generateResultsExportRows(standings, state.enabledDivisions);
    const bytes = buildXlsxBytes([{ name: 'Results', rows: resultRows, boldFirstRow: true }]);
    downloadBlob(
      new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      'weightlifting-results.xlsx'
    );
    showToast('Exported results (.xlsx).', 'success');
  });

  document.getElementById('btnExportResultsCsv').addEventListener('click', () => {
    const standings = getScoreboardStandings();
    const csv = serializeCsv(generateResultsExportRows(standings, state.enabledDivisions));
    downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'weightlifting-results.csv');
    showToast('Exported results (.csv).', 'success');
  });

  document.getElementById('btnExportResultsPdf').addEventListener('click', () => {
    const standings = getScoreboardStandings();
    const baseFilter = state.selectedGroup === 'ALL' ? 'All Categories' : state.selectedGroup;
    const secInfo = AGE_DIVISIONS.find((d) => d.key === scoreboardSection);
    const filterLabel = secInfo ? `${baseFilter} • Section ${secInfo.label}` : baseFilter;
    const pdfBytes = generateResultsPdfBytes(standings, {
      competitionName: state.competitionName,
      venue: state.venue,
      dateFrom: state.dateFrom,
      dateTo: state.dateTo,
      logoDataUrl: state.logoDataUrl,
      filterLabel,
      enabledDivisions: state.enabledDivisions,
    });
    downloadBlob(new Blob([pdfBytes], { type: 'application/pdf' }), 'weightlifting-results.pdf');
    showToast('Exported results (.pdf).', 'success');
  });

  // Championship Details (Name, Venue, From/To Dates manual+calendar, Logo)
  document.getElementById('champNameInput').addEventListener('change', (e) => {
    state.competitionName = e.target.value.trim() || 'Weightlifting Competition';
    persistAndRender();
  });
  document.getElementById('champVenueInput').addEventListener('change', (e) => {
    state.venue = e.target.value.trim();
    persistAndRender();
  });
  document.getElementById('champDateFromText').addEventListener('change', (e) => {
    state.dateFrom = e.target.value.trim();
    persistAndRender();
  });
  document.getElementById('champDateFromCal').addEventListener('change', (e) => {
    state.dateFrom = e.target.value;
    persistAndRender();
  });
  document.getElementById('champDateToText').addEventListener('change', (e) => {
    state.dateTo = e.target.value.trim();
    persistAndRender();
  });
  document.getElementById('champDateToCal').addEventListener('change', (e) => {
    state.dateTo = e.target.value;
    persistAndRender();
  });
  document.getElementById('champLogoInput').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);
    img.onload = () => {
      const maxDim = 180;
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      state.logoDataUrl = canvas.toDataURL('image/jpeg', 0.9);
      URL.revokeObjectURL(objectUrl);
      showToast('Championship logo saved for PDF header.', 'success');
      persistAndRender();
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      showToast('Could not read logo image.', 'error');
    };
    img.src = objectUrl;
    e.target.value = '';
  });
  document.getElementById('btnRemoveChampLogo').addEventListener('click', () => {
    state.logoDataUrl = '';
    showToast('Championship logo removed.', 'info');
    persistAndRender();
  });

  // Template Downloads
  document.getElementById('btnDownloadTemplateXlsx').addEventListener('click', () => {
    const bytes = generateTemplateXlsxBytes(state.enabledDivisions);
    downloadBlob(
      new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      'weightlifting-athlete-import-template.xlsx'
    );
    showToast('Downloaded Excel template (.xlsx) with enabled division columns.', 'success');
  });

  document.getElementById('btnDownloadTemplateCsv').addEventListener('click', () => {
    const csv = generateTemplateCsvText(state.enabledDivisions);
    downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'weightlifting-athlete-import-template.csv');
    showToast('Downloaded CSV template (.csv) with enabled division columns.', 'success');
  });

  // File Dropzone & Picker
  const dropZone = document.getElementById('dropZone');
  const fileInput = document.getElementById('fileImportInput');
  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('dragover');
  });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    if (e.dataTransfer.files[0]) handleImportFile(e.dataTransfer.files[0]);
  });
  fileInput.addEventListener('change', (e) => {
    if (e.target.files[0]) handleImportFile(e.target.files[0]);
  });

  // Manual Add Athlete Form
  document.getElementById('addAthleteForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const record = createAthleteRecord({
      serialNo: fd.get('serialNo'),
      lot: fd.get('lot'),
      name: fd.get('name'),
      dob: fd.get('dob'),
      team: fd.get('team'),
      category: fd.get('category'),
      cadetA: fd.get('div_cadetA'),
      cadetB: fd.get('div_cadetB'),
      youth: fd.get('div_youth'),
      junior: fd.get('div_junior'),
      senior: fd.get('div_senior'),
      ic: fd.get('div_ic'),
      u17: fd.get('div_u17'),
      u19: fd.get('div_u19'),
      bodyWeight: fd.get('bodyWeight'),
      snatch1: fd.get('snatch1'),
      cj1: fd.get('cj1'),
    });
    if (!record.name) return;
    pushUndoSnapshot(`Add ${record.name}`);
    state.athletes.push(record);
    e.target.reset();
    showToast(`Added ${record.name} (opening weights PENDING).`, 'success');
    persistAndRender();
  });

  // Edit Athlete Modal
  document.getElementById('btnCloseEditModal').addEventListener('click', () => {
    document.getElementById('editAthleteModal').classList.add('hidden');
  });
  document.getElementById('btnCancelEdit').addEventListener('click', () => {
    document.getElementById('editAthleteModal').classList.add('hidden');
  });
  document.getElementById('editAthleteForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const id = fd.get('id');
    const ath = state.athletes.find((a) => a.id === id);
    if (!ath) return;
    pushUndoSnapshot(`Edit ${ath.name}`);
    ath.serialNo = String(fd.get('serialNo') || '').trim();
    ath.lot = parseOptionalNumber(fd.get('lot'));
    ath.name = String(fd.get('name') || '').trim();
    ath.dob = String(fd.get('dob') || '').trim();
    ath.team = String(fd.get('team') || '').trim();
    ath.category = String(fd.get('category') || '').trim();
    ath.bodyWeight = parseOptionalNumber(fd.get('bodyWeight'));
    const updatedDivs = { ...(ath.divisions || {}) };
    getActiveDivisions(state.enabledDivisions).forEach((d) => {
      const rawDiv = String(fd.get(`div_${d.key}`) || '').trim().toUpperCase();
      updatedDivs[d.key] = rawDiv ? (rawDiv === d.code || ['YES', 'TRUE', '1', 'X'].includes(rawDiv) ? d.code : rawDiv) : '';
    });
    ath.divisions = updatedDivs;

    [0, 1, 2].forEach((idx) => {
      const snField = e.target.elements[`snatch${idx + 1}`];
      if (snField && !snField.disabled) {
        const val = parseOptionalWeight(fd.get(`snatch${idx + 1}`));
        if (val !== null) {
          const minW = getMinAllowedWeight(ath, 'snatch', idx);
          const safeVal = Math.max(minW, val);
          ath.snatch[idx] = { weight: safeVal, status: ATTEMPT_STATUS.PENDING, judgedAt: null, sequence: null };
        } else if (ath.snatch[idx].status !== ATTEMPT_STATUS.PASSED) {
          ath.snatch[idx] = { weight: null, status: ATTEMPT_STATUS.UNDECLARED, judgedAt: null, sequence: null };
        }
      }
      const cjField = e.target.elements[`cj${idx + 1}`];
      if (cjField && !cjField.disabled) {
        const val = parseOptionalWeight(fd.get(`cj${idx + 1}`));
        if (val !== null) {
          const minW = getMinAllowedWeight(ath, 'cj', idx);
          const safeVal = Math.max(minW, val);
          ath.cj[idx] = { weight: safeVal, status: ATTEMPT_STATUS.PENDING, judgedAt: null, sequence: null };
        } else if (ath.cj[idx].status !== ATTEMPT_STATUS.PASSED) {
          ath.cj[idx] = { weight: null, status: ATTEMPT_STATUS.UNDECLARED, judgedAt: null, sequence: null };
        }
      }
    });

    document.getElementById('editAthleteModal').classList.add('hidden');
    showToast(`Updated ${ath.name}.`, 'success');
    persistAndRender();
  });

  // Inline Weight Edit Modal
  document.getElementById('btnCloseWeightModal').addEventListener('click', () => {
    document.getElementById('weightModal').classList.add('hidden');
  });
  document.getElementById('btnPassAttemptModal').addEventListener('click', () => {
    if (!weightEditTarget) return;
    const ath = state.athletes.find((a) => a.id === weightEditTarget.athleteId);
    if (!ath) return;
    pushUndoSnapshot(`Pass attempt for ${ath.name}`);
    ath[weightEditTarget.discipline][weightEditTarget.attemptIndex] = {
      weight: null,
      status: ATTEMPT_STATUS.PASSED,
      judgedAt: null,
      sequence: null,
    };
    document.getElementById('weightModal').classList.add('hidden');
    showToast(`Marked attempt as PASSED for ${ath.name}.`, 'warn');
    persistAndRender();
  });
  document.getElementById('weightModalForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!weightEditTarget) return;
    const ath = state.athletes.find((a) => a.id === weightEditTarget.athleteId);
    if (!ath) return;
    const minW = getMinAllowedWeight(ath, weightEditTarget.discipline, weightEditTarget.attemptIndex);
    const val = parseOptionalWeight(document.getElementById('weightModalInput').value);
    if (!val || val < minW) {
      showToast(`Weight must be at least ${minW} kg`, 'error');
      return;
    }
    pushUndoSnapshot(`Update weight for ${ath.name}`);
    ath[weightEditTarget.discipline][weightEditTarget.attemptIndex] = {
      weight: val,
      status: ATTEMPT_STATUS.PENDING,
      judgedAt: null,
      sequence: null,
    };
    document.getElementById('weightModal').classList.add('hidden');
    showToast(`Set ${ath.name} attempt to ${val} kg (PENDING).`, 'success');
    persistAndRender();
  });
}

// ---------- Operator Sign-In / Recovery Gate ----------

function showAuthView(viewName) {
  const overlay = document.getElementById('authGateOverlay');
  const titleEl = document.getElementById('authGateTitle');
  const setupForm = document.getElementById('authSetupForm');
  const keyView = document.getElementById('authKeyView');
  const signInForm = document.getElementById('authSignInForm');
  const recoverForm = document.getElementById('authRecoverForm');
  const signOutBtn = document.getElementById('btnSignOut');

  [setupForm, keyView, signInForm, recoverForm].forEach((el) => el.classList.add('hidden'));
  document.getElementById('setupErrorMsg').classList.add('hidden');
  document.getElementById('loginErrorMsg').classList.add('hidden');
  document.getElementById('recoverErrorMsg').classList.add('hidden');

  if (viewName === 'authenticated') {
    overlay.classList.add('hidden');
    const acc = loadAuthAccount();
    if (signOutBtn) {
      signOutBtn.classList.remove('hidden');
      signOutBtn.textContent = acc ? `🔒 Sign Out (${acc.userId})` : '🔒 Sign Out';
    }
    return;
  }

  if (signOutBtn) signOutBtn.classList.add('hidden');
  overlay.classList.remove('hidden');

  if (viewName === 'setup') {
    titleEl.textContent = 'Create Operator Account';
    setupForm.classList.remove('hidden');
  } else if (viewName === 'key') {
    titleEl.textContent = 'Save Recovery Key';
    keyView.classList.remove('hidden');
  } else if (viewName === 'recover') {
    titleEl.textContent = 'Reset Forgotten Password';
    const acc = loadAuthAccount();
    document.getElementById('recoverUserId').value = acc?.userId || '';
    document.getElementById('recoverQuestionText').textContent =
      acc?.recoveryQuestion || 'Enter your Backup Recovery Key';
    recoverForm.classList.remove('hidden');
  } else {
    titleEl.textContent = 'Operator Sign In';
    const acc = loadAuthAccount();
    if (acc && !document.getElementById('loginUserId').value) {
      document.getElementById('loginUserId').value = acc.userId;
    }
    document.getElementById('loginPassword').value = '';
    signInForm.classList.remove('hidden');
  }
}

function initAuthGate() {
  const account = loadAuthAccount();
  if (!account) {
    showAuthView('setup');
  } else if (isOperatorSignedIn()) {
    showAuthView('authenticated');
  } else {
    showAuthView('signin');
  }

  document.getElementById('authSetupForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const errEl = document.getElementById('setupErrorMsg');
    try {
      const res = setupOperatorAccount({
        userId: document.getElementById('setupUserId').value,
        password: document.getElementById('setupPassword').value,
        recoveryQuestion: document.getElementById('setupRecoveryQ').value,
        recoveryAnswer: document.getElementById('setupRecoveryA').value,
      });
      document.getElementById('authGeneratedKey').textContent = res.recoveryKey;
      showAuthView('key');
      showToast(`Operator "${res.userId}" created.`, 'success');
    } catch (err) {
      errEl.textContent = err.message || 'Setup failed.';
      errEl.classList.remove('hidden');
    }
  });

  document.getElementById('btnContinueAfterSetup').addEventListener('click', () => {
    showAuthView('authenticated');
  });

  document.getElementById('authSignInForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const errEl = document.getElementById('loginErrorMsg');
    try {
      const uid = signInOperator(
        document.getElementById('loginUserId').value,
        document.getElementById('loginPassword').value
      );
      showAuthView('authenticated');
      showToast(`Signed in as ${uid}.`, 'success');
    } catch (err) {
      errEl.textContent = err.message || 'Invalid credentials.';
      errEl.classList.remove('hidden');
    }
  });

  document.getElementById('btnGoForgotPassword').addEventListener('click', () => {
    showAuthView('recover');
  });

  document.getElementById('btnBackToSignIn').addEventListener('click', () => {
    showAuthView('signin');
  });

  document.getElementById('authRecoverForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const errEl = document.getElementById('recoverErrorMsg');
    try {
      const uid = recoverOperatorPassword({
        userId: document.getElementById('recoverUserId').value,
        recoveryInput: document.getElementById('recoverAnswerOrKey').value,
        newPassword: document.getElementById('recoverNewPassword').value,
      });
      e.target.reset();
      showAuthView('authenticated');
      showToast(`Password reset! Signed in as ${uid}.`, 'success');
    } catch (err) {
      errEl.textContent = err.message || 'Recovery failed.';
      errEl.classList.remove('hidden');
    }
  });

  document.getElementById('btnSignOut').addEventListener('click', () => {
    signOutOperator();
    showAuthView('signin');
    showToast('Console locked. Signed out.', 'info');
  });
}

// ---------- Boot ----------
initAuthGate();
initEvents();
const initialQueue = buildLiftingQueue(getFilteredAthletes(), state.activeDiscipline).queue;
resetClockForQueue(initialQueue);
renderAll();
detectLanServer();
if (cloudConfig.enabled && cloudConfig.dbUrl) {
  syncCloudNow(null);
}
