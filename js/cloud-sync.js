/**
 * Zero-dependency Firebase Realtime Database REST + SSE (EventSource) Sync.
 * Works directly on static hosting (GitHub Pages) with no build step or SDK.
 */

const CLOUD_CONFIG_KEY = 'ironboard_wl_cloud_config_v1';

export function normalizeFirebaseUrl(rawUrl) {
  let url = String(rawUrl || '').trim();
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) {
    url = 'https://' + url;
  }
  url = url.replace(/\/+$/, '');
  // Strip accidental .json suffix if user pasted it
  url = url.replace(/\.json$/i, '');
  return url;
}

export function sanitizeRoomId(rawRoom) {
  const cleaned = String(rawRoom || 'meet-1')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '-');
  return cleaned || 'meet-1';
}

export function loadCloudConfig() {
  try {
    const raw = localStorage.getItem(CLOUD_CONFIG_KEY);
    if (!raw) return { enabled: false, dbUrl: '', roomId: 'meet-1' };
    const parsed = JSON.parse(raw);
    return {
      enabled: Boolean(parsed.enabled),
      dbUrl: normalizeFirebaseUrl(parsed.dbUrl || ''),
      roomId: sanitizeRoomId(parsed.roomId || 'meet-1'),
    };
  } catch {
    return { enabled: false, dbUrl: '', roomId: 'meet-1' };
  }
}

export function saveCloudConfig(cfg) {
  const normalized = {
    enabled: Boolean(cfg.enabled),
    dbUrl: normalizeFirebaseUrl(cfg.dbUrl),
    roomId: sanitizeRoomId(cfg.roomId),
  };
  try {
    localStorage.setItem(CLOUD_CONFIG_KEY, JSON.stringify(normalized));
  } catch (err) {
    console.error('Failed to save cloud config:', err);
  }
  return normalized;
}

export function buildRoomEndpoint(dbUrl, roomId) {
  const base = normalizeFirebaseUrl(dbUrl);
  const room = sanitizeRoomId(roomId);
  if (!base) return '';
  return `${base}/ironboard/${encodeURIComponent(room)}.json`;
}

export function buildDisplayShareUrl(dbUrl, roomId, page = './display.html') {
  const url = new URL(page, window.location.href);
  const base = normalizeFirebaseUrl(dbUrl);
  const room = sanitizeRoomId(roomId);
  if (base) {
    url.searchParams.set('db', base);
    url.searchParams.set('room', room);
  }
  return url.toString();
}

export async function pushCloudPayload(dbUrl, roomId, payload) {
  const endpoint = buildRoomEndpoint(dbUrl, roomId);
  if (!endpoint) throw new Error('Firebase Database URL is empty.');

  const res = await fetch(endpoint, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403) {
      throw new Error('Permission denied (401/403). Enable Test Mode or read/write rules in Firebase Realtime Database.');
    }
    throw new Error(`Firebase write failed (${res.status}): ${text || res.statusText}`);
  }
  return await res.json();
}

export async function fetchCloudPayload(dbUrl, roomId) {
  const endpoint = buildRoomEndpoint(dbUrl, roomId);
  if (!endpoint) throw new Error('Firebase Database URL is empty.');
  const res = await fetch(endpoint, { cache: 'no-store' });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new Error('Permission denied (401/403). Check Firebase Realtime Database rules.');
    }
    throw new Error(`Firebase read failed (${res.status})`);
  }
  return await res.json();
}

/**
 * Subscribe to live updates using Firebase's native SSE EventSource stream,
 * with graceful error/reconnect callback.
 */
export function subscribeCloudRoom(dbUrl, roomId, { onData, onStatus }) {
  const endpoint = buildRoomEndpoint(dbUrl, roomId);
  if (!endpoint) {
    onStatus?.('off', 'No database URL');
    return () => {};
  }

  let closed = false;
  let es = null;
  let pollTimer = null;

  const startPollingFallback = () => {
    if (pollTimer || closed) return;
    pollTimer = setInterval(async () => {
      if (closed) return;
      try {
        const data = await fetchCloudPayload(dbUrl, roomId);
        onStatus?.('live', 'Polling Cloud');
        if (data) onData?.(data);
      } catch (err) {
        onStatus?.('error', err.message || 'Sync error');
      }
    }, 2500);
  };

  try {
    onStatus?.('connecting', 'Connecting...');
    es = new EventSource(endpoint);

    es.addEventListener('put', async (ev) => {
      if (closed) return;
      try {
        const parsed = JSON.parse(ev.data);
        onStatus?.('live', 'Live Cloud Sync');
        if (parsed.path === '/') {
          if (parsed.data) onData?.(parsed.data);
        } else {
          const full = await fetchCloudPayload(dbUrl, roomId);
          if (full) onData?.(full);
        }
      } catch (err) {
        console.warn('Cloud SSE parse warning:', err);
      }
    });

    es.addEventListener('patch', async () => {
      if (closed) return;
      try {
        const full = await fetchCloudPayload(dbUrl, roomId);
        if (full) onData?.(full);
      } catch {
        // Ignore transient patch fetch error
      }
    });

    es.onopen = () => {
      if (!closed) onStatus?.('live', 'Live Cloud Sync');
    };

    es.onerror = () => {
      if (closed) return;
      // If SSE fails (e.g., rules or proxy), fall back to fetch check to report exact HTTP error
      fetchCloudPayload(dbUrl, roomId)
        .then((data) => {
          if (closed) return;
          onStatus?.('live', 'Cloud Sync');
          if (data) onData?.(data);
          startPollingFallback();
        })
        .catch((err) => {
          if (!closed) onStatus?.('error', err.message || 'Connection error');
        });
    };
  } catch {
    startPollingFallback();
  }

  return () => {
    closed = true;
    if (es) es.close();
    if (pollTimer) clearInterval(pollTimer);
  };
}
