/**
 * Local Operator Authentication & Password Recovery (No Google/OAuth).
 * Uses pure-JS SHA-256 so it works identically on HTTPS (GitHub Pages),
 * localhost, and non-HTTPS LAN IPs.
 */

const AUTH_STORAGE_KEY = 'ironboard_wl_auth_v1';
const SESSION_KEY = 'ironboard_wl_auth_session_v1';

// Pure-JS SHA-256 (works even on http://192.168.x.x where crypto.subtle is unavailable)
function sha256Hex(message) {
  const bytes = new TextEncoder().encode(String(message));
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const H = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];

  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);

  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  for (let i = 0; i < paddedLen; i += 64) {
    for (let t = 0; t < 16; t++) {
      w[t] = view.getUint32(i + t * 4, false);
    }
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = H;
    for (let t = 0; t < 64; t++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[t] + w[t]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }

  return H.map((n) => n.toString(16).padStart(8, '0')).join('');
}

function generateRecoveryKey() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = () => Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  return `IRON-${part()}-${part()}`;
}

export function loadAuthAccount() {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.userId || !parsed.passwordHash) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function isOperatorSignedIn() {
  const account = loadAuthAccount();
  if (!account) return false;
  try {
    return localStorage.getItem(SESSION_KEY) === account.userId;
  } catch {
    return false;
  }
}

export function setupOperatorAccount({ userId, password, recoveryQuestion, recoveryAnswer }) {
  const cleanId = String(userId || '').trim();
  const cleanPass = String(password || '');
  const cleanQ = String(recoveryQuestion || '').trim() || 'What is your recovery code?';
  const cleanA = String(recoveryAnswer || '').trim().toLowerCase();

  if (cleanId.length < 3) {
    throw new Error('User ID must be at least 3 characters.');
  }
  if (cleanPass.length < 4) {
    throw new Error('Password must be at least 4 characters.');
  }
  if (cleanA.length < 2) {
    throw new Error('Please enter a recovery answer (at least 2 characters).');
  }

  const recoveryKey = generateRecoveryKey();
  const account = {
    userId: cleanId,
    passwordHash: sha256Hex(`${cleanId}:${cleanPass}`),
    recoveryQuestion: cleanQ,
    recoveryAnswerHash: sha256Hex(`${cleanId}:ans:${cleanA}`),
    recoveryKeyHash: sha256Hex(`${cleanId}:key:${recoveryKey}`),
    createdAt: new Date().toISOString(),
  };

  localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(account));
  localStorage.setItem(SESSION_KEY, cleanId);
  return { userId: cleanId, recoveryKey };
}

export function signInOperator(userId, password) {
  const account = loadAuthAccount();
  if (!account) {
    throw new Error('No operator account configured yet.');
  }
  const cleanId = String(userId || '').trim();
  const hash = sha256Hex(`${cleanId}:${String(password || '')}`);
  if (cleanId !== account.userId || hash !== account.passwordHash) {
    throw new Error('Invalid User ID or Password.');
  }
  localStorage.setItem(SESSION_KEY, account.userId);
  return account.userId;
}

export function signOutOperator() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // Ignore
  }
}

export function recoverOperatorPassword({ userId, recoveryInput, newPassword }) {
  const account = loadAuthAccount();
  if (!account) {
    throw new Error('No operator account exists.');
  }
  const cleanId = String(userId || '').trim();
  if (cleanId !== account.userId) {
    throw new Error('User ID does not match the registered operator.');
  }
  const rawInput = String(recoveryInput || '').trim();
  const ansHash = sha256Hex(`${cleanId}:ans:${rawInput.toLowerCase()}`);
  const keyHash = sha256Hex(`${cleanId}:key:${rawInput.toUpperCase()}`);

  if (ansHash !== account.recoveryAnswerHash && keyHash !== account.recoveryKeyHash) {
    throw new Error('Incorrect recovery answer or backup recovery key.');
  }

  const cleanNewPass = String(newPassword || '');
  if (cleanNewPass.length < 4) {
    throw new Error('New password must be at least 4 characters.');
  }

  account.passwordHash = sha256Hex(`${cleanId}:${cleanNewPass}`);
  localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(account));
  localStorage.setItem(SESSION_KEY, account.userId);
  return account.userId;
}
