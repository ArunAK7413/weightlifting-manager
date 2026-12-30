import { createAthleteRecord, ATTEMPT_STATUS, getDefaultEnabledDivisions } from './competition.js';

const STORAGE_KEY = 'ironboard_wl_competition_v1';

export function getDefaultState() {
  return {
    version: 3,
    competitionName: 'Regional Weightlifting Championship',
    venue: '',
    dateFrom: '',
    dateTo: '',
    logoDataUrl: '',
    athletes: [],
    enabledDivisions: getDefaultEnabledDivisions(),
    activeDiscipline: 'snatch', // 'snatch' | 'cj'
    scoringSystem: 'sinclair', // 'sinclair' | 'robi'
    selectedGroup: 'ALL',
    useCollars: true,
    autoProgress: false,
    sequenceCounter: 1,
    lastBackupAt: null,
    soundEnabled: true,
  };
}

export function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return getDefaultState();
    const parsed = JSON.parse(raw);
    const defaults = getDefaultState();
    return {
      ...defaults,
      ...parsed,
      enabledDivisions: {
        ...defaults.enabledDivisions,
        ...(parsed.enabledDivisions || {}),
      },
      athletes: Array.isArray(parsed.athletes) ? parsed.athletes : [],
    };
  } catch (err) {
    console.warn('Failed to load saved competition state:', err);
    return getDefaultState();
  }
}

export function saveState(state) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    console.error('Failed to save competition state:', err);
  }
}

export function clearStoredState() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (err) {
    console.error('Failed to clear storage:', err);
  }
}

export function createBackupPayload(state) {
  return {
    app: 'IronBoard Weightlifting Manager',
    exportedAt: new Date().toISOString(),
    version: 1,
    data: {
      competitionName: state.competitionName,
      venue: state.venue || '',
      dateFrom: state.dateFrom || '',
      dateTo: state.dateTo || '',
      logoDataUrl: state.logoDataUrl || '',
      athletes: state.athletes,
      enabledDivisions: state.enabledDivisions || getDefaultEnabledDivisions(),
      activeDiscipline: state.activeDiscipline,
      scoringSystem: state.scoringSystem === 'robi' ? 'robi' : 'sinclair',
      selectedGroup: state.selectedGroup,
      useCollars: state.useCollars,
      autoProgress: Boolean(state.autoProgress),
      sequenceCounter: state.sequenceCounter,
    },
  };
}

export function parseBackupPayload(jsonText) {
  const parsed = JSON.parse(jsonText);
  const data = parsed && parsed.data ? parsed.data : parsed;
  if (!data || !Array.isArray(data.athletes)) {
    throw new Error('Invalid backup file: missing athletes array.');
  }

  // Ensure every attempt has valid structure
  const sanitizedAthletes = data.athletes.map((a) => ({
    ...createAthleteRecord({
      id: a.id,
      serialNo: a.serialNo,
      lot: a.lot,
      name: a.name,
      dob: a.dob,
      team: a.team,
      category: a.category,
      divisions: a.divisions || {},
      bodyWeight: a.bodyWeight,
      createdAt: a.createdAt,
    }),
    snatch: Array.isArray(a.snatch) && a.snatch.length === 3
      ? a.snatch.map(sanitizeAttempt)
      : [createDefaultAttempt(), createDefaultAttempt(), createDefaultAttempt()],
    cj: Array.isArray(a.cj) && a.cj.length === 3
      ? a.cj.map(sanitizeAttempt)
      : [createDefaultAttempt(), createDefaultAttempt(), createDefaultAttempt()],
  }));

  return {
    competitionName: String(data.competitionName || 'Restored Competition'),
    venue: String(data.venue || ''),
    dateFrom: String(data.dateFrom || ''),
    dateTo: String(data.dateTo || ''),
    logoDataUrl: String(data.logoDataUrl || ''),
    athletes: sanitizedAthletes,
    enabledDivisions: {
      ...getDefaultEnabledDivisions(),
      ...(data.enabledDivisions || {}),
    },
    activeDiscipline: data.activeDiscipline === 'cj' ? 'cj' : 'snatch',
    scoringSystem: data.scoringSystem === 'robi' ? 'robi' : 'sinclair',
    selectedGroup: String(data.selectedGroup || 'ALL'),
    useCollars: data.useCollars !== undefined ? Boolean(data.useCollars) : true,
    autoProgress: data.autoProgress !== undefined ? Boolean(data.autoProgress) : false,
    sequenceCounter: Number(data.sequenceCounter) > 0 ? Number(data.sequenceCounter) : 1,
  };
}

function createDefaultAttempt() {
  return { weight: null, status: ATTEMPT_STATUS.UNDECLARED, judgedAt: null, sequence: null };
}

function sanitizeAttempt(att) {
  if (!att || typeof att !== 'object') return createDefaultAttempt();
  const validStatuses = new Set(Object.values(ATTEMPT_STATUS));
  const status = validStatuses.has(att.status) ? att.status : ATTEMPT_STATUS.UNDECLARED;
  const weight = att.weight !== null && att.weight !== undefined && Number(att.weight) > 0
    ? Number(att.weight)
    : null;
  return {
    weight,
    status: weight === null && status === ATTEMPT_STATUS.PENDING ? ATTEMPT_STATUS.UNDECLARED : status,
    judgedAt: att.judgedAt || null,
    sequence: att.sequence ?? null,
  };
}

/**
 * Sample athletes conforming strictly to the template rules
 * (all opening weights imported as PENDING, plus one undeclared opener).
 */
export function createSampleAthletes() {
  const sampleRows = [
    { serialNo: '1', lot: '12', name: 'Ananya Sharma', dob: '2001-04-18', team: 'Delhi Barbell', category: 'Women 59kg', senior: 'S', bodyWeight: 58.4, snatch1: 82, cj1: 104 },
    { serialNo: '2', lot: '5', name: 'Mei-Ling Chen', dob: '1999-11-02', team: 'Pacific AC', category: 'Women 59kg', senior: 'S', bodyWeight: 58.7, snatch1: 85, cj1: 106 },
    { serialNo: '3', lot: '19', name: 'Sofia Morales', dob: '2004-07-24', team: 'Atlas Club', category: 'Women 59kg', junior: 'J', senior: 'S', bodyWeight: 57.9, snatch1: 80, cj1: 100 },
    { serialNo: '4', lot: '8', name: 'Priya Nair', dob: '2005-02-11', team: 'Southern Rail', category: 'Women 59kg', youth: 'Y', junior: 'J', bodyWeight: 58.1, snatch1: '', cj1: 98 },
    { serialNo: '5', lot: '3', name: 'Arjun Verma', dob: '2000-09-14', team: 'Services SC', category: 'Men 73kg', senior: 'S', bodyWeight: 72.6, snatch1: 132, cj1: 165 },
    { serialNo: '6', lot: '14', name: 'Liam O\'Connor', dob: '2003-05-30', team: 'Ironworks', category: 'Men 73kg', junior: 'J', bodyWeight: 72.1, snatch1: 128, cj1: 160 },
    { serialNo: '7', lot: '7', name: 'Kenji Takahashi', dob: '1999-12-09', team: 'Kansai WL', category: 'Men 73kg', senior: 'S', bodyWeight: 72.8, snatch1: 135, cj1: 168 },
  ];
  return sampleRows.map((r) => createAthleteRecord(r));
}
