import { ATTEMPT_STATUS, buildLiftingQueue, computeStandings } from './competition.js';
import { loadState } from './storage.js';

let currentState = loadState();
let clockInfo = { clockSeconds: 60, clockDefaultSeconds: 60, clockRunning: false };
let displayMode = 'both'; // 'both' | 'scoreboard'
let flashTimer = null;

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

function getFilteredAthletes() {
  if (currentState.selectedGroup === 'ALL') return currentState.athletes;
  return currentState.athletes.filter(
    (a) => `${a.gender || 'Unspecified'} • ${a.category || 'Open'}` === currentState.selectedGroup
  );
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
  clockEl.textContent = formatClock(clockInfo.clockSeconds);
  clockEl.classList.toggle('warn', clockInfo.clockSeconds <= 30 && clockInfo.clockSeconds > 10);
  clockEl.classList.toggle('critical', clockInfo.clockSeconds <= 10);
}

function renderDisplay() {
  document.getElementById('dispCompetitionName').textContent =
    currentState.competitionName || 'Weightlifting Competition';
  document.getElementById('dispFilterPill').textContent =
    currentState.selectedGroup === 'ALL' ? 'All Categories & Genders' : currentState.selectedGroup;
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
    const warnCls =
      clockInfo.clockSeconds <= 10 ? 'critical' : clockInfo.clockSeconds <= 30 ? 'warn' : '';
    onPlatformEl.innerHTML = `
      <div>
        <div class="platform-eyebrow">ON PLATFORM • ${discLabel} ATTEMPT ${current.attemptNumber}</div>
        <h2 class="platform-name">${escapeHtml(current.athlete.name)}</h2>
        <div class="platform-meta">
          ${escapeHtml(current.athlete.team || 'Unattached')} • ${escapeHtml(current.athlete.category || '—')} ${escapeHtml(current.athlete.gender || '')} • Lot #${current.athlete.lot ?? '—'}
        </div>
      </div>
      <div class="platform-numbers">
        <div class="platform-weight-box">
          <div class="lbl">BARBELL</div>
          <div class="val mono">${current.weight} kg</div>
        </div>
        <div id="dispClock" class="platform-clock mono ${warnCls}">${formatClock(clockInfo.clockSeconds)}</div>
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

  const body = document.getElementById('dispScoreboardBody');
  if (standings.length === 0) {
    body.innerHTML = `<tr><td colspan="16" style="padding:28px;color:#94a3b8;">No athletes loaded in current view.</td></tr>`;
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
    .map(
      (a) => `
      <tr class="${a.id === currentId ? 'lifting-now' : ''}">
        <td class="mono"><strong>${a.rank ?? (a.bombedOut ? 'NM' : '—')}</strong></td>
        <td class="mono">${a.lot ?? '—'}</td>
        <td class="align-left"><strong>${escapeHtml(a.name)}</strong></td>
        <td class="align-left">${escapeHtml(a.team || '—')}</td>
        <td class="align-left">${escapeHtml(a.category || '—')} • ${escapeHtml(a.gender || '—')}</td>
        <td class="mono">${a.bodyWeight ?? '—'}</td>
        <td>${fmtAtt(a.snatch[0])}</td>
        <td>${fmtAtt(a.snatch[1])}</td>
        <td>${fmtAtt(a.snatch[2])}</td>
        <td class="mono"><strong>${a.bestSnatch || '—'}</strong></td>
        <td>${fmtAtt(a.cj[0])}</td>
        <td>${fmtAtt(a.cj[1])}</td>
        <td>${fmtAtt(a.cj[2])}</td>
        <td class="mono"><strong>${a.bestCJ || '—'}</strong></td>
        <td class="mono"><strong>${a.total || '—'}</strong></td>
        <td class="mono">${a.sinclair || '—'}</td>
      </tr>
    `
    )
    .join('');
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

// Sync listeners
if (syncChannel) {
  syncChannel.onmessage = (ev) => {
    const msg = ev.data;
    if (!msg) return;
    if (msg.type === 'STATE_SYNC' && msg.state) {
      currentState = msg.state;
      if (msg.clock) clockInfo = msg.clock;
      renderDisplay();
      if (msg.flashVerdict) showVerdictFlash(msg.flashVerdict);
    } else if (msg.type === 'CLOCK_SYNC' && msg.clock) {
      clockInfo = msg.clock;
      renderClockOnly();
    }
  };
  syncChannel.postMessage({ type: 'REQUEST_SYNC' });
}

window.addEventListener('storage', () => {
  currentState = loadState();
  renderDisplay();
});

renderDisplay();
