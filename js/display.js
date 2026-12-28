import {
  ATTEMPT_STATUS,
  buildLiftingQueue,
  computeStandings,
  getActiveDivisions,
  isEliminatedInDiscipline,
} from './competition.js';
import {
  loadCloudConfig,
  normalizeFirebaseUrl,
  sanitizeRoomId,
  saveCloudConfig,
  subscribeCloudRoom,
} from './cloud-sync.js';
import { loadState } from './storage.js';

const DISPLAY_PREFS_KEY = 'ironboard_wl_display_prefs_v1';
const FONT_FAMILIES = {
  system: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif',
  segoe: '"Segoe UI", Arial, Helvetica, sans-serif',
  roboto: 'Roboto, "Helvetica Neue", Arial, sans-serif',
  georgia: 'Georgia, "Times New Roman", serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
};

function getDefaultDisplayPrefs() {
  return { theme: 'dark', fontFamily: 'system', fontSize: '14' };
}

function loadDisplayPrefs() {
  try {
    const raw = localStorage.getItem(DISPLAY_PREFS_KEY);
    if (!raw) return getDefaultDisplayPrefs();
    return { ...getDefaultDisplayPrefs(), ...JSON.parse(raw) };
  } catch {
    return getDefaultDisplayPrefs();
  }
}

function applyDisplayPrefs(prefs) {
  const root = document.documentElement;
  root.setAttribute('data-theme', prefs.theme === 'light' ? 'light' : 'dark');
  root.style.setProperty('--disp-font-family', FONT_FAMILIES[prefs.fontFamily] || FONT_FAMILIES.system);
  root.style.setProperty('--disp-font-size', `${Number(prefs.fontSize) || 14}px`);
  try {
    localStorage.setItem(DISPLAY_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors
  }
}

let displayPrefs = loadDisplayPrefs();
applyDisplayPrefs(displayPrefs);

let currentState = loadState();
let clockInfo = { clockSeconds: 60, clockDefaultSeconds: 60, clockRunning: false, clockSyncedAt: Date.now() };
let displayMode = 'both'; // 'both' | 'scoreboard'
let flashTimer = null;
let lastSeenUpdatedAt = 0;
let unsubscribeCloud = null;
let lanPollTimer = null;

const syncChannel =
  typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('ironboard_wl_sync_v1') : null;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatClock(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function getEffectiveClockSeconds() {
  if (clockInfo.clockRunning && clockInfo.clockSyncedAt) {
    const elapsed = Math.max(0, Math.floor((Date.now() - clockInfo.clockSyncedAt) / 1000));
    return Math.max(0, (clockInfo.clockSeconds ?? 60) - elapsed);
  }
  return clockInfo.clockSeconds ?? 60;
}

function setLiveBadge(mode, text) {
  const pill = document.getElementById('dispLivePill');
  const txt = document.getElementById('dispLiveText');
  if (!pill || !txt) return;
  pill.className = `live-pill ${mode === 'error' ? 'error' : mode === 'connecting' ? 'connecting' : ''}`;
  txt.textContent = text;
}

function getFilteredAthletes() {
  if (currentState.selectedGroup === 'ALL') return currentState.athletes;
  if (currentState.selectedGroup.startsWith('DIV:')) {
    const divKey = currentState.selectedGroup.slice(4);
    return currentState.athletes.filter((a) => Boolean(a.divisions?.[divKey]));
  }
  return currentState.athletes.filter((a) => (a.category || 'Open') === currentState.selectedGroup);
}

function showVerdictFlash(flash) {
  if (!flash) return;
  const banner = document.getElementById('verdictFlashBanner');
  if (!banner) return;
  const isGood = flash.verdict === ATTEMPT_STATUS.GOOD;
  const discLabel = flash.discipline === 'snatch' ? 'Snatch' : 'Clean & Jerk';
  banner.className = `verdict-flash ${isGood ? 'good' : 'nolift'}`;
  banner.textContent = `${isGood ? '⚪⚪⚪ GOOD LIFT' : '🔴🔴🔴 NO LIFT'} — ${flash.name} (${flash.weight} kg • ${discLabel} Att ${flash.attemptNumber})`;

  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    banner.classList.add('hidden');
  }, 3200);
}

function renderClockOnly() {
  const clockEl = document.getElementById('dispClock');
  if (!clockEl) return;
  const sec = getEffectiveClockSeconds();
  clockEl.textContent = formatClock(sec);
  clockEl.classList.toggle('warn', sec <= 30 && sec > 10);
  clockEl.classList.toggle('critical', sec <= 10);
}

function renderDisplay() {
  document.getElementById('dispCompetitionName').textContent =
    currentState.competitionName || 'Weightlifting Competition';
  document.getElementById('dispFilterPill').textContent =
    currentState.selectedGroup === 'ALL'
      ? 'All Categories & Divisions'
      : currentState.selectedGroup.startsWith('DIV:')
      ? `Division: ${currentState.selectedGroup.slice(4).toUpperCase()}`
      : currentState.selectedGroup;
  document.getElementById('dispDisciplinePill').textContent =
    currentState.activeDiscipline === 'snatch' ? 'SNATCH' : 'CLEAN & JERK';

  const stageStrip = document.getElementById('stageStrip');
  stageStrip.classList.toggle('hidden', displayMode === 'scoreboard');

  const filtered = getFilteredAthletes();
  const { queue } = buildLiftingQueue(filtered, currentState.activeDiscipline);
  const current = queue[0] || null;
  const currentId = current ? current.athlete.id : null;

  // Stage Spotlight
  const onPlatformEl = document.getElementById('dispOnPlatform');
  if (current) {
    const discLabel = current.discipline === 'snatch' ? 'SNATCH' : 'CLEAN & JERK';
    const sec = getEffectiveClockSeconds();
    const warnCls = sec <= 10 ? 'critical' : sec <= 30 ? 'warn' : '';
    onPlatformEl.innerHTML = `
      <div>
        <div class="platform-eyebrow">ON PLATFORM • ${discLabel} ATTEMPT ${current.attemptNumber}</div>
        <h2 class="platform-name">${escapeHtml(current.athlete.name)}</h2>
        <div class="platform-meta">
          ${escapeHtml(current.athlete.team || 'Unattached')} • ${escapeHtml(current.athlete.category || '—')} • Lot #${current.athlete.lot ?? '—'}
        </div>
      </div>
      <div class="platform-numbers">
        <div class="platform-weight-box">
          <div class="lbl">BARBELL</div>
          <div class="val mono">${current.weight} kg</div>
        </div>
        <div id="dispClock" class="platform-clock mono ${warnCls}">${formatClock(sec)}</div>
      </div>
    `;
  } else {
    onPlatformEl.innerHTML = `
      <div>
        <div class="platform-eyebrow">STAGE STATUS</div>
        <h2 class="platform-name">No Pending Attempts</h2>
        <div class="platform-meta">Waiting for next declaration or discipline change.</div>
      </div>
    `;
  }

  // Next Up / On Deck
  const onDeckEl = document.getElementById('dispOnDeck');
  const nextThree = queue.slice(1, 4);
  if (nextThree.length === 0) {
    onDeckEl.innerHTML = `
      <div class="deck-title">NEXT UP</div>
      <div class="platform-meta">No additional lifters queued.</div>
    `;
  } else {
    onDeckEl.innerHTML =
      `<div class="deck-title">NEXT UP IN ORDER</div>` +
      nextThree
        .map(
          (item, i) => `
          <div class="deck-row">
            <span><strong>#${i + 2}</strong> ${escapeHtml(item.athlete.name)} <span style="color:#94a3b8;">(Att ${item.attemptNumber} • Lot ${item.athlete.lot ?? '—'})</span></span>
            <strong class="mono">${item.weight} kg</strong>
          </div>
        `
        )
        .join('');
  }

  // Scoreboard Table
  const standings = computeStandings(filtered).sort((a, b) => {
    const gCmp = a.groupKey.localeCompare(b.groupKey);
    if (gCmp !== 0) return gCmp;
    const rA = a.rank ?? 9999;
    const rB = b.rank ?? 9999;
    if (rA !== rB) return rA - rB;
    return (a.lot ?? 9999) - (b.lot ?? 9999);
  });

  const activeDivs = getActiveDivisions(currentState.enabledDivisions);
  const headEl = document.getElementById('dispScoreboardHead');
  if (headEl) {
    headEl.innerHTML = `
      <tr>
        <th>Rk</th>
        <th>Lot</th>
        <th class="align-left">Athlete</th>
        <th class="align-left">Team</th>
        <th class="align-left">Class</th>
        ${activeDivs.map((d) => `<th>${escapeHtml(d.short)}</th>`).join('')}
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
  }

  const body = document.getElementById('dispScoreboardBody');
  if (standings.length === 0) {
    body.innerHTML = `<tr><td colspan="${15 + activeDivs.length}" style="padding:28px;color:#94a3b8;">No athletes loaded in current view.</td></tr>`;
    return;
  }

  const fmtAtt = (att) => {
    if (!att) return `<span class="disp-badge undeclared">—</span>`;
    if (att.status === ATTEMPT_STATUS.GOOD && att.weight) {
      return `<span class="disp-badge good mono">${att.weight}</span>`;
    }
    if (att.status === ATTEMPT_STATUS.NO_LIFT && att.weight) {
      return `<span class="disp-badge nolift mono">${att.weight}</span>`;
    }
    if (att.status === ATTEMPT_STATUS.PENDING && att.weight) {
      return `<span class="disp-badge pending mono">${att.weight}</span>`;
    }
    if (att.status === ATTEMPT_STATUS.PASSED) {
      return `<span class="disp-badge passed">PASS</span>`;
    }
    return `<span class="disp-badge undeclared">—</span>`;
  };

  body.innerHTML = standings
    .map((a) => {
      const isEliminated =
        isEliminatedInDiscipline(a.snatch) || isEliminatedInDiscipline(a.cj);
      const lastThreeCells = isEliminated
        ? `<td colspan="3"><span class="disp-eliminated-cell">ELIMINATED</span></td>`
        : `<td class="mono"><strong>${a.bestCJ || '—'}</strong></td>
           <td class="mono"><strong>${a.total || '—'}</strong></td>
           <td class="mono">${a.sinclair || '—'}</td>`;

      return `
      <tr class="${a.id === currentId ? 'lifting-now' : ''}">
        <td class="mono"><strong>${a.rank ?? (isEliminated ? 'ELIM' : '—')}</strong></td>
        <td class="mono">${a.lot ?? '—'}</td>
        <td class="align-left"><strong>${escapeHtml(a.name)}</strong></td>
        <td class="align-left">${escapeHtml(a.team || '—')}</td>
        <td class="align-left">${escapeHtml(a.category || '—')}</td>
        ${activeDivs.map((d) => `<td class="mono">${escapeHtml(a.divisions?.[d.key] || '—')}</td>`).join('')}
        <td class="mono">${a.bodyWeight ?? '—'}</td>
        <td>${fmtAtt(a.snatch[0])}</td>
        <td>${fmtAtt(a.snatch[1])}</td>
        <td>${fmtAtt(a.snatch[2])}</td>
        <td class="mono"><strong>${a.bestSnatch || '—'}</strong></td>
        <td>${fmtAtt(a.cj[0])}</td>
        <td>${fmtAtt(a.cj[1])}</td>
        <td>${fmtAtt(a.cj[2])}</td>
        ${lastThreeCells}
      </tr>
    `;
    })
    .join('');
}

function applySyncedPayload(payload) {
  if (!payload || !payload.state) return;
  currentState = {
    ...currentState,
    ...payload.state,
    athletes: Array.isArray(payload.state.athletes) ? payload.state.athletes : [],
  };
  if (payload.clock) {
    clockInfo = {
      ...payload.clock,
      clockSyncedAt: payload.clock.clockSyncedAt || Date.now(),
    };
  }
  renderDisplay();
  if (payload.flashVerdict && payload.updatedAt && payload.updatedAt > lastSeenUpdatedAt) {
    lastSeenUpdatedAt = payload.updatedAt;
    showVerdictFlash(payload.flashVerdict);
  } else if (payload.updatedAt) {
    lastSeenUpdatedAt = payload.updatedAt;
  }
}

function stopLanPolling() {
  if (lanPollTimer) {
    clearInterval(lanPollTimer);
    lanPollTimer = null;
  }
}

async function startLanPollingIfAvailable() {
  stopLanPolling();
  try {
    const pingRes = await fetch('./api/ping', { cache: 'no-store' });
    if (!pingRes.ok) return;
    const pingData = await pingRes.json();
    if (!pingData || !pingData.lanSync) return;

    setLiveBadge('live', 'LAN LIVE');
    const pollOnce = async () => {
      try {
        const res = await fetch('./api/state', { cache: 'no-store' });
        if (!res.ok) return;
        const payload = await res.json();
        if (payload && payload.updatedAt && payload.updatedAt !== lastSeenUpdatedAt) {
          applySyncedPayload(payload);
        }
      } catch {
        // Ignore transient poll error
      }
    };
    await pollOnce();
    lanPollTimer = setInterval(pollOnce, 800);
  } catch {
    // Not on LAN server
  }
}

function connectCloud(cfg) {
  if (unsubscribeCloud) {
    unsubscribeCloud();
    unsubscribeCloud = null;
  }
  stopLanPolling();
  if (!cfg.enabled || !cfg.dbUrl) {
    setLiveBadge('live', 'LOCAL');
    startLanPollingIfAvailable();
    return;
  }
  unsubscribeCloud = subscribeCloudRoom(cfg.dbUrl, cfg.roomId, {
    onStatus: (status, label) => {
      if (status === 'live') setLiveBadge('live', `CLOUD • ${cfg.roomId}`);
      else if (status === 'connecting') setLiveBadge('connecting', 'CONNECTING...');
      else if (status === 'error') setLiveBadge('error', label || 'CLOUD ERROR');
      else setLiveBadge('live', 'LOCAL');
    },
    onData: applySyncedPayload,
  });
}

// Layout & Fullscreen buttons
document.querySelectorAll('.layout-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    displayMode = btn.dataset.mode;
    document.querySelectorAll('.layout-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderDisplay();
  });
});

document.getElementById('btnDispFullscreen').addEventListener('click', () => {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
});

// Cloud Connect Modal on Display Screen
document.getElementById('btnDispCloudConnect').addEventListener('click', () => {
  const cfg = loadCloudConfig();
  document.getElementById('dispDbUrlInput').value = cfg.dbUrl;
  document.getElementById('dispRoomIdInput').value = cfg.roomId;
  document.getElementById('dispCloudModal').classList.remove('hidden');
});

document.getElementById('btnCloseDispCloud').addEventListener('click', () => {
  document.getElementById('dispCloudModal').classList.add('hidden');
});

document.getElementById('btnDispDisconnect').addEventListener('click', () => {
  const cfg = saveCloudConfig({
    enabled: false,
    dbUrl: document.getElementById('dispDbUrlInput').value,
    roomId: document.getElementById('dispRoomIdInput').value,
  });
  connectCloud(cfg);
  document.getElementById('dispCloudModal').classList.add('hidden');
});

document.getElementById('dispCloudForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const dbUrl = normalizeFirebaseUrl(document.getElementById('dispDbUrlInput').value);
  const roomId = sanitizeRoomId(document.getElementById('dispRoomIdInput').value);
  if (!dbUrl) return;
  const cfg = saveCloudConfig({ enabled: true, dbUrl, roomId });
  connectCloud(cfg);
  document.getElementById('dispCloudModal').classList.add('hidden');
});

// Display Settings Modal (Theme, Font, Size, Reset)
const syncSettingsInputs = () => {
  document.getElementById('dispThemeSelect').value = displayPrefs.theme;
  document.getElementById('dispFontFamilySelect').value = displayPrefs.fontFamily;
  document.getElementById('dispFontSizeSelect').value = String(displayPrefs.fontSize);
};

document.getElementById('btnDispSettings').addEventListener('click', () => {
  syncSettingsInputs();
  document.getElementById('dispSettingsModal').classList.remove('hidden');
});

document.getElementById('btnCloseDispSettings').addEventListener('click', () => {
  document.getElementById('dispSettingsModal').classList.add('hidden');
});

document.getElementById('btnDoneDispSettings').addEventListener('click', () => {
  document.getElementById('dispSettingsModal').classList.add('hidden');
});

document.getElementById('dispThemeSelect').addEventListener('change', (e) => {
  displayPrefs = { ...displayPrefs, theme: e.target.value };
  applyDisplayPrefs(displayPrefs);
});

document.getElementById('dispFontFamilySelect').addEventListener('change', (e) => {
  displayPrefs = { ...displayPrefs, fontFamily: e.target.value };
  applyDisplayPrefs(displayPrefs);
});

document.getElementById('dispFontSizeSelect').addEventListener('change', (e) => {
  displayPrefs = { ...displayPrefs, fontSize: e.target.value };
  applyDisplayPrefs(displayPrefs);
});

document.getElementById('btnDispSettingsReset').addEventListener('click', () => {
  displayPrefs = getDefaultDisplayPrefs();
  applyDisplayPrefs(displayPrefs);
  syncSettingsInputs();
});

// Local BroadcastChannel + Storage fallback
if (syncChannel) {
  syncChannel.onmessage = (ev) => {
    const msg = ev.data;
    if (!msg) return;
    if (msg.type === 'STATE_SYNC' && msg.state) {
      currentState = msg.state;
      if (msg.clock) clockInfo = { ...msg.clock, clockSyncedAt: Date.now() };
      renderDisplay();
      if (msg.flashVerdict) showVerdictFlash(msg.flashVerdict);
    } else if (msg.type === 'CLOCK_SYNC' && msg.clock) {
      clockInfo = { ...msg.clock, clockSyncedAt: Date.now() };
      renderClockOnly();
    }
  };
  syncChannel.postMessage({ type: 'REQUEST_SYNC' });
}

window.addEventListener('storage', () => {
  const cfg = loadCloudConfig();
  if (!cfg.enabled) {
    currentState = loadState();
    renderDisplay();
  }
});

// Boot: check URL params ?db=...&room=... first
const params = new URLSearchParams(window.location.search);
const paramDb = normalizeFirebaseUrl(params.get('db') || '');
const paramRoom = sanitizeRoomId(params.get('room') || 'meet-1');
let bootCloud = loadCloudConfig();
if (paramDb) {
  bootCloud = saveCloudConfig({ enabled: true, dbUrl: paramDb, roomId: paramRoom });
}

setInterval(renderClockOnly, 250);
renderDisplay();
connectCloud(bootCloud);
