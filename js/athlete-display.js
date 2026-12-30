import {
  ATTEMPT_STATUS,
  buildLiftingQueue,
  calculateBarbellPlates,
  getActiveDivisions,
  inferIsWomen,
} from './competition.js';
import {
  loadCloudConfig,
  normalizeFirebaseUrl,
  sanitizeRoomId,
  saveCloudConfig,
  subscribeCloudRoom,
} from './cloud-sync.js';
import { loadState } from './storage.js';

let currentState = loadState();
let clockInfo = { clockSeconds: 60, clockDefaultSeconds: 60, clockRunning: false, clockSyncedAt: Date.now() };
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
  const pill = document.getElementById('athLivePill');
  const txt = document.getElementById('athLiveText');
  if (!pill || !txt) return;
  pill.className = `tv-live-pill ${mode === 'error' ? 'error' : mode === 'connecting' ? 'connecting' : ''}`;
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

function formatCombinedLine(athlete) {
  const lotStr = athlete.lot !== null && athlete.lot !== undefined
    ? String(athlete.lot).padStart(2, '0')
    : '--';

  const activeDivs = getActiveDivisions(currentState.enabledDivisions);
  const divCodes = activeDivs
    .map((d) => athlete.divisions?.[d.key])
    .filter(Boolean);
  const sectionStr = divCodes.length ? divCodes.join('/') : '--';

  const genderCode = inferIsWomen(athlete.category) ? 'F' : 'M';

  // Extract compact category number/class (e.g. "Women 59kg" -> "59", "49kg" -> "49")
  const rawCat = String(athlete.category || '').trim();
  const compactCat = rawCat
    .replace(/\b(women|woman|female|girls|girl|men|man|male|boys|boy)\b/gi, '')
    .replace(/kg/gi, '')
    .trim() || '--';

  return `${lotStr}   ${sectionStr}   ${genderCode}   ${compactCat}`;
}

function showVerdictFlash(flash) {
  if (!flash) return;
  const banner = document.getElementById('athVerdictBanner');
  if (!banner) return;
  const isGood = flash.verdict === ATTEMPT_STATUS.GOOD;
  const discLabel = flash.discipline === 'snatch' ? 'SNATCH' : 'CLEAN & JERK';
  banner.className = `tv-verdict ${isGood ? 'good' : 'nolift'}`;
  banner.textContent = `${isGood ? '⚪⚪⚪ GOOD LIFT' : '🔴🔴🔴 NO LIFT'} — ${flash.name} (${flash.weight} KG • ${discLabel} #${flash.attemptNumber})`;

  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    banner.classList.add('hidden');
  }, 3200);
}

function renderClockOnly() {
  const clockEl = document.getElementById('athTimerDisplay');
  if (!clockEl) return;
  const sec = getEffectiveClockSeconds();
  clockEl.textContent = formatClock(sec);
  clockEl.classList.toggle('warn', sec <= 30 && sec > 10);
  clockEl.classList.toggle('critical', sec <= 10);
}

function renderAthleteDisplay() {
  const main = document.getElementById('athMainContent');
  const filtered = getFilteredAthletes();
  const { queue } = buildLiftingQueue(filtered, currentState.activeDiscipline);
  const current = queue[0] || null;

  if (!current) {
    main.innerHTML = `
      <div class="tv-empty-state">
        <h2>No Lifter Currently On Platform</h2>
        <p>Waiting for next attempt declaration or discipline selection from the operator console.</p>
      </div>
    `;
    return;
  }

  const { athlete, discipline, attemptNumber, weight } = current;
  const eventLabel = discipline === 'snatch' ? 'SNATCH' : 'CLEAN & JERK';
  const attemptShort = `#${attemptNumber}`;
  const combinedLine = formatCombinedLine(athlete);
  const platePlan = calculateBarbellPlates(weight, athlete.category, currentState.useCollars);
  const sec = getEffectiveClockSeconds();
  const warnCls = sec <= 10 ? 'critical' : sec <= 30 ? 'warn' : '';

  // One-side barbell: bar shaft -> sleeve stop -> plates from inside (nearest bar) to outside -> outer collar
  const platesHtml = platePlan.perSidePlates
    .map(
      (p) =>
        `<span class="tv-disk ${p.size}" style="background:${p.color};color:${p.textColor};">${p.label}</span>`
    )
    .join('');

  const collarHtml = currentState.useCollars ? `<span class="tv-bar-collar"></span>` : '';
  const totalSummary = `${weight} KG TOTAL (${platePlan.barWeight} KG BAR${currentState.useCollars ? ' + 5 KG COLLARS' : ''})`;

  main.innerHTML = `
    <section class="tv-header-block">
      <h1 class="tv-athlete-name">${escapeHtml(athlete.name)}</h1>
      <div class="tv-combined-line mono">${escapeHtml(combinedLine)}</div>
    </section>

    <section class="tv-body-grid">
      <div class="tv-left-card">
        <div class="tv-club-val">${escapeHtml(athlete.team || 'Unattached')}</div>

        <div class="tv-event-attempt-row">
          <div class="tv-event-val">${eventLabel}</div>
          <div class="tv-attempt-val mono">${attemptShort}</div>
        </div>

        <div class="tv-weight-val mono">${weight}<span>KG</span></div>
      </div>

      <div class="tv-right-card">
        <div class="tv-barbell-section">
          <div class="tv-barbell-oneside" aria-label="One-side barbell plate load">
            <div class="tv-bar-shaft mono">${platePlan.barWeight} KG</div>
            <div class="tv-bar-sleeve-stop"></div>
            <div class="tv-plates-oneside">${platesHtml}</div>
            ${collarHtml}
          </div>
          <div class="tv-barbell-total mono">${escapeHtml(totalSummary)}</div>
        </div>

        <div class="tv-timer-box">
          <div id="athTimerDisplay" class="tv-timer-val mono ${warnCls}">${formatClock(sec)}</div>
        </div>
      </div>
    </section>
  `;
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
  renderAthleteDisplay();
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

// Controls
document.getElementById('btnAthFullscreen').addEventListener('click', () => {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
});

document.getElementById('btnAthCloudConnect').addEventListener('click', () => {
  const cfg = loadCloudConfig();
  document.getElementById('athDbUrlInput').value = cfg.dbUrl;
  document.getElementById('athRoomIdInput').value = cfg.roomId;
  document.getElementById('athCloudModal').classList.remove('hidden');
});

document.getElementById('btnCloseAthCloud').addEventListener('click', () => {
  document.getElementById('athCloudModal').classList.add('hidden');
});

document.getElementById('btnAthDisconnect').addEventListener('click', () => {
  const cfg = saveCloudConfig({
    enabled: false,
    dbUrl: document.getElementById('athDbUrlInput').value,
    roomId: document.getElementById('athRoomIdInput').value,
  });
  connectCloud(cfg);
  document.getElementById('athCloudModal').classList.add('hidden');
});

document.getElementById('athCloudForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const dbUrl = normalizeFirebaseUrl(document.getElementById('athDbUrlInput').value);
  const roomId = sanitizeRoomId(document.getElementById('athRoomIdInput').value);
  if (!dbUrl) return;
  const cfg = saveCloudConfig({ enabled: true, dbUrl, roomId });
  connectCloud(cfg);
  document.getElementById('athCloudModal').classList.add('hidden');
});

// Local BroadcastChannel + Storage fallback
if (syncChannel) {
  syncChannel.onmessage = (ev) => {
    const msg = ev.data;
    if (!msg) return;
    if (msg.type === 'STATE_SYNC' && msg.state) {
      currentState = msg.state;
      if (msg.clock) clockInfo = { ...msg.clock, clockSyncedAt: Date.now() };
      renderAthleteDisplay();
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
    renderAthleteDisplay();
  }
});

// Boot: check URL params ?db=...&room=...
const params = new URLSearchParams(window.location.search);
const paramDb = normalizeFirebaseUrl(params.get('db') || '');
const paramRoom = sanitizeRoomId(params.get('room') || 'meet-1');
let bootCloud = loadCloudConfig();
if (paramDb) {
  bootCloud = saveCloudConfig({ enabled: true, dbUrl: paramDb, roomId: paramRoom });
}

setInterval(renderClockOnly, 250);
renderAthleteDisplay();
connectCloud(bootCloud);
