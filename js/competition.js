/**
 * Core Weightlifting Competition Rules Engine
 * Handles athlete normalization, attempt state transitions, IWF rising-bar
 * lifting order, standings/tie-breaking, category/gender consistency checks,
 * Sinclair coefficients, and IWF barbell plate loading calculations.
 */

export const AGE_DIVISIONS = [
  { key: 'cadetA', label: 'CADET A', short: 'CAD A', code: 'A' },
  { key: 'cadetB', label: 'CADET B', short: 'CAD B', code: 'B' },
  { key: 'youth', label: 'YOUTH', short: 'YOUTH', code: 'Y' },
  { key: 'junior', label: 'JUNIOR', short: 'JR', code: 'J' },
  { key: 'senior', label: 'SENIOR', short: 'SR', code: 'S' },
  { key: 'ic', label: 'I/C', short: 'I/C', code: 'I/C' },
  { key: 'u17', label: 'U17', short: 'U17', code: 'U17' },
  { key: 'u19', label: 'U19', short: 'U19', code: 'U19' },
];

export function getDefaultEnabledDivisions() {
  return {
    cadetA: true,
    cadetB: true,
    youth: true,
    junior: true,
    senior: true,
    ic: true,
    u17: true,
    u19: true,
  };
}

export function getActiveDivisions(enabledDivisions) {
  if (!enabledDivisions) return AGE_DIVISIONS;
  return AGE_DIVISIONS.filter((d) => enabledDivisions[d.key] !== false);
}

export function getTemplateHeaders(enabledDivisions) {
  const activeDivs = getActiveDivisions(enabledDivisions);
  return [
    'Serial No',
    'Lot',
    'Name',
    'DOB',
    'Team',
    'Category',
    ...activeDivs.map((d) => d.label),
    'Body Weight',
    'Snatch 1',
    'C&J 1',
  ];
}

export const TEMPLATE_HEADERS = getTemplateHeaders();

export const TEMPLATE_INSTRUCTIONS = [
  'WEIGHTLIFTING ATHLETE IMPORT TEMPLATE',
  'Fill one athlete per row in the Athletes sheet.',
  'Enter A for CADET A, B for CADET B, Y for YOUTH, J for JUNIOR, S for SENIOR, I/C for InterClub, U17 for U17, U19 for U19 (leave blank if not applicable).',
  'Snatch 1 = opening snatch weight in kilograms.',
  'C&J 1 = opening clean and jerk weight in kilograms.',
  'Opening weights are imported as PENDING, not judged lifts.',
  'Leave opening weight blank if not yet declared.',
  'Category should be consistent across athletes (e.g. Women 59kg, Men 73kg).',
  'Uploading again ADDS athletes; it does not update existing rows.',
  'Use the website Clear Data option carefully after backing up if reimporting.',
];

export const ATTEMPT_STATUS = {
  UNDECLARED: 'UNDECLARED',
  PENDING: 'PENDING',
  GOOD: 'GOOD',
  NO_LIFT: 'NO_LIFT',
  PASSED: 'PASSED',
};

export function createEmptyAttempt(weight = null) {
  const numeric = parseOptionalWeight(weight);
  return {
    weight: numeric,
    status: numeric !== null ? ATTEMPT_STATUS.PENDING : ATTEMPT_STATUS.UNDECLARED,
    judgedAt: null,
    sequence: null,
  };
}

export function parseOptionalWeight(val) {
  if (val === null || val === undefined) return null;
  const str = String(val).trim();
  if (!str) return null;
  const num = Number(str);
  if (!Number.isFinite(num) || num <= 0) return null;
  // Standard weightlifting weights are integers or 0.5/1kg steps
  return Math.round(num * 100) / 100;
}

export function parseOptionalNumber(val) {
  if (val === null || val === undefined) return null;
  const str = String(val).trim();
  if (!str) return null;
  const num = Number(str);
  return Number.isFinite(num) ? num : null;
}

export function generateId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'ath_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

export function normalizeDivisionCode(rawVal, expectedCode) {
  const str = String(rawVal ?? '').trim().toUpperCase();
  if (!str) return '';
  if (
    str === expectedCode ||
    (expectedCode === 'I/C' && str === 'IC') ||
    ['YES', 'TRUE', '1', 'X', '✓'].includes(str)
  ) {
    return expectedCode;
  }
  return str;
}

/**
 * Infer whether athlete uses Women's (15kg) or Men's (20kg) bar/Sinclair from Category text.
 */
export function inferIsWomen(categoryOrGender) {
  const low = String(categoryOrGender || '').toLowerCase();
  return /\b(women|woman|female|girls|girl|w)\b/.test(low) || /^w\s*\d+/i.test(low);
}

/**
 * Normalize Category formatting (e.g. "59 kg" -> "59kg").
 */
export function canonicalCategory(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  return val.replace(/\s+/g, ' ').replace(/\s*kg$/i, 'kg');
}

/**
 * Create a full athlete record from imported row or manual entry.
 * Opening weights (Snatch 1, C&J 1) are ALWAYS imported as PENDING (never judged),
 * or UNDECLARED if left blank.
 */
export function createAthleteRecord(raw) {
  const snatch1 = parseOptionalWeight(raw.snatch1);
  const cj1 = parseOptionalWeight(raw.cj1);

  return {
    id: raw.id || generateId(),
    serialNo: String(raw.serialNo ?? '').trim(),
    lot: parseOptionalNumber(raw.lot),
    name: String(raw.name ?? '').trim(),
    dob: String(raw.dob ?? '').trim(),
    team: String(raw.team ?? '').trim(),
    category: String(raw.category ?? '').trim(),
    divisions: {
      cadetA: normalizeDivisionCode(raw.divisions?.cadetA ?? raw.cadetA, 'A'),
      cadetB: normalizeDivisionCode(raw.divisions?.cadetB ?? raw.cadetB, 'B'),
      youth: normalizeDivisionCode(raw.divisions?.youth ?? raw.youth, 'Y'),
      junior: normalizeDivisionCode(raw.divisions?.junior ?? raw.junior, 'J'),
      senior: normalizeDivisionCode(raw.divisions?.senior ?? raw.senior, 'S'),
      ic: normalizeDivisionCode(raw.divisions?.ic ?? raw.ic, 'I/C'),
      u17: normalizeDivisionCode(raw.divisions?.u17 ?? raw.u17, 'U17'),
      u19: normalizeDivisionCode(raw.divisions?.u19 ?? raw.u19, 'U19'),
    },
    bodyWeight: parseOptionalNumber(raw.bodyWeight),
    snatch: [
      createEmptyAttempt(snatch1),
      createEmptyAttempt(null),
      createEmptyAttempt(null),
    ],
    cj: [
      createEmptyAttempt(cj1),
      createEmptyAttempt(null),
      createEmptyAttempt(null),
    ],
    createdAt: raw.createdAt || new Date().toISOString(),
  };
}

/**
 * Validate imported rows and check Category & Division code consistency across existing + new athletes.
 */
export function analyzeImportRows(rawRows, existingAthletes = [], enabledDivisions = null) {
  const warnings = [];
  const validRows = [];
  const skippedRows = [];
  const activeDivs = getActiveDivisions(enabledDivisions);

  const categoryVariants = new Map(); // lowercase -> Set of raw strings

  const registerConsistency = (cat) => {
    if (cat) {
      const cCat = canonicalCategory(cat).toLowerCase();
      if (!categoryVariants.has(cCat)) categoryVariants.set(cCat, new Set());
      categoryVariants.get(cCat).add(cat.trim());
    }
  };

  for (const a of existingAthletes) {
    registerConsistency(a.category);
  }

  const existingSerials = new Set(
    existingAthletes.map((a) => a.serialNo).filter(Boolean)
  );
  const existingLots = new Set(
    existingAthletes.map((a) => a.lot).filter((l) => l !== null)
  );
  let duplicateSerialCount = 0;
  let duplicateLotCount = 0;

  rawRows.forEach((row, idx) => {
    const lineNum = row._rowNumber || idx + 2;
    const name = String(row.name ?? '').trim();
    if (!name) {
      skippedRows.push({ lineNum, reason: 'Missing athlete Name' });
      return;
    }

    const serialNo = String(row.serialNo ?? '').trim();
    const lot = parseOptionalNumber(row.lot);
    const category = String(row.category ?? '').trim();

    if (!category) {
      warnings.push(`Row ${lineNum} (${name}): Missing Category.`);
    }

    // Check division codes on enabled divisions
    for (const div of activeDivs) {
      const rawDiv = String(row[div.key] ?? '').trim();
      if (rawDiv && normalizeDivisionCode(rawDiv, div.code) !== div.code) {
        warnings.push(`Row ${lineNum} (${name}): ${div.label} has "${rawDiv}" (expected "${div.code}" or blank).`);
      }
    }

    if (serialNo && existingSerials.has(serialNo)) {
      duplicateSerialCount++;
    }
    if (lot !== null && existingLots.has(lot)) {
      duplicateLotCount++;
    }

    if (row.snatch1 !== '' && row.snatch1 !== null && row.snatch1 !== undefined) {
      if (parseOptionalWeight(row.snatch1) === null) {
        warnings.push(`Row ${lineNum} (${name}): Invalid Snatch 1 "${row.snatch1}" ignored (treated as undeclared).`);
      }
    }
    if (row.cj1 !== '' && row.cj1 !== null && row.cj1 !== undefined) {
      if (parseOptionalWeight(row.cj1) === null) {
        warnings.push(`Row ${lineNum} (${name}): Invalid C&J 1 "${row.cj1}" ignored (treated as undeclared).`);
      }
    }

    registerConsistency(category);
    validRows.push(createAthleteRecord(row));
  });

  for (const [, variants] of categoryVariants.entries()) {
    if (variants.size > 1) {
      warnings.push(
        `Inconsistent Category formatting: found ${Array.from(variants).map((v) => `"${v}"`).join(', ')}.`
      );
    }
  }

  if (duplicateSerialCount > 0) {
    warnings.push(
      `${duplicateSerialCount} imported row(s) share a Serial No with existing athletes. Remember: uploading ADDS new rows rather than updating existing ones.`
    );
  }
  if (duplicateLotCount > 0) {
    warnings.push(
      `${duplicateLotCount} imported row(s) share a Lot number with existing athletes.`
    );
  }

  return { validRows, skippedRows, warnings };
}

/**
 * Return the index (0..2) of the athlete's next actionable attempt in a discipline,
 * or -1 if all 3 attempts are completed (GOOD, NO_LIFT, or PASSED).
 */
export function getNextAttemptIndex(athlete, discipline) {
  const attempts = athlete[discipline] || [];
  for (let i = 0; i < attempts.length; i++) {
    const st = attempts[i].status;
    if (st === ATTEMPT_STATUS.PENDING || st === ATTEMPT_STATUS.UNDECLARED) {
      return i;
    }
  }
  return -1;
}

/**
 * Compute minimum allowed weight for attemptIndex in a discipline based on prior attempts.
 */
export function getMinAllowedWeight(athlete, discipline, attemptIndex) {
  const attempts = athlete[discipline] || [];
  let minWeight = 1;
  for (let i = 0; i < attemptIndex; i++) {
    const prev = attempts[i];
    if (prev && prev.weight) {
      if (prev.status === ATTEMPT_STATUS.GOOD) {
        minWeight = Math.max(minWeight, prev.weight + 1);
      } else if (prev.status === ATTEMPT_STATUS.NO_LIFT) {
        minWeight = Math.max(minWeight, prev.weight);
      }
    }
  }
  return minWeight;
}

/**
 * Returns true if the athlete completed all 3 attempts in a discipline with zero good lifts.
 */
export function isEliminatedInDiscipline(attempts) {
  const best = getBestLift(attempts || []);
  return best.allDone && best.bestWeight === 0;
}

/**
 * Compute IWF rising-bar lifting queue for a discipline across filtered athletes.
 * Per IWF TCRR:
 * - Athletes who fail all 3 Snatches are eliminated and NOT called for Clean & Jerk.
 * - Order of calling: Weight (asc) -> Attempt # (asc) -> Previous Attempt Sequence (asc) -> Lot # (asc).
 */
export function buildLiftingQueue(athletes, discipline) {
  const queue = [];
  const undeclared = [];
  const finished = [];

  for (const athlete of athletes) {
    // Eliminated in Snatch -> do not bring name to Clean & Jerk
    if (discipline === 'cj' && isEliminatedInDiscipline(athlete.snatch)) {
      finished.push(athlete);
      continue;
    }

    const nextIdx = getNextAttemptIndex(athlete, discipline);
    if (nextIdx === -1) {
      finished.push(athlete);
      continue;
    }
    const attempt = athlete[discipline][nextIdx];
    const prevSeq =
      nextIdx > 0 && athlete[discipline][nextIdx - 1]?.sequence != null
        ? athlete[discipline][nextIdx - 1].sequence
        : Number.MAX_SAFE_INTEGER;

    if (attempt.status === ATTEMPT_STATUS.PENDING && attempt.weight > 0) {
      queue.push({
        athlete,
        discipline,
        attemptIndex: nextIdx,
        attemptNumber: nextIdx + 1,
        weight: attempt.weight,
        prevSeq,
      });
    } else {
      undeclared.push({
        athlete,
        discipline,
        attemptIndex: nextIdx,
        attemptNumber: nextIdx + 1,
      });
    }
  }

  queue.sort((a, b) => {
    if (a.weight !== b.weight) return a.weight - b.weight;
    if (a.attemptIndex !== b.attemptIndex) return a.attemptIndex - b.attemptIndex;
    if (a.prevSeq !== b.prevSeq) return a.prevSeq - b.prevSeq;
    const lotA = a.athlete.lot ?? Number.MAX_SAFE_INTEGER;
    const lotB = b.athlete.lot ?? Number.MAX_SAFE_INTEGER;
    if (lotA !== lotB) return lotA - lotB;
    const serA = Number(a.athlete.serialNo) || Number.MAX_SAFE_INTEGER;
    const serB = Number(b.athlete.serialNo) || Number.MAX_SAFE_INTEGER;
    if (serA !== serB) return serA - serB;
    return a.athlete.name.localeCompare(b.athlete.name);
  });

  return { queue, undeclared, finished };
}

/**
 * Best good lift (weight & sequence) for a discipline.
 */
export function getBestLift(attempts) {
  let bestWeight = 0;
  let bestSeq = Infinity;
  let hasAttempt = false;
  let allDone = true;

  for (const att of attempts) {
    if (att.status === ATTEMPT_STATUS.GOOD && att.weight > 0) {
      if (att.weight > bestWeight) {
        bestWeight = att.weight;
        bestSeq = att.sequence ?? Infinity;
      }
      hasAttempt = true;
    } else if (att.status === ATTEMPT_STATUS.NO_LIFT || att.status === ATTEMPT_STATUS.PASSED) {
      hasAttempt = true;
    } else {
      allDone = false;
    }
  }

  return { bestWeight, bestSeq, hasAttempt, allDone };
}

/**
 * Latest IWF 2025-2028 Sinclair coefficient calculation.
 * Men: A = 0.700767819, B = 201.159 kg
 * Women: A = 0.674107991, B = 163.918 kg
 */
export function calculateSinclair(total, bodyWeight, categoryOrGender) {
  if (!total || total <= 0 || !bodyWeight || bodyWeight <= 0) return 0;
  const isWomen = inferIsWomen(categoryOrGender);
  const A = isWomen ? 0.674107991 : 0.700767819;
  const B = isWomen ? 163.918 : 201.159;
  if (bodyWeight >= B) return Math.round(total * 100) / 100;
  const exp = A * Math.pow(Math.log10(bodyWeight / B), 2);
  const coeff = Math.pow(10, exp);
  return Math.round(total * coeff * 100) / 100;
}

// IWF Senior World Record / World Standard Totals (kg) for ROBI Points calculation
const ROBI_WR_WOMEN = [
  { bw: 45, wr: 200 },
  { bw: 48, wr: 213 },
  { bw: 49, wr: 221 },
  { bw: 53, wr: 223 },
  { bw: 55, wr: 234 },
  { bw: 57, wr: 231 },
  { bw: 58, wr: 236 },
  { bw: 59, wr: 248 },
  { bw: 61, wr: 242 },
  { bw: 63, wr: 247 },
  { bw: 64, wr: 261 },
  { bw: 69, wr: 264 },
  { bw: 71, wr: 273 },
  { bw: 76, wr: 278 },
  { bw: 77, wr: 280 },
  { bw: 81, wr: 284 },
  { bw: 86, wr: 294 },
  { bw: 87, wr: 294 },
  { bw: 999, wr: 335 }, // +86 / +87
];

const ROBI_WR_MEN = [
  { bw: 55, wr: 294 },
  { bw: 60, wr: 307 },
  { bw: 61, wr: 318 },
  { bw: 65, wr: 331 },
  { bw: 67, wr: 339 },
  { bw: 70, wr: 336 },
  { bw: 71, wr: 344 },
  { bw: 73, wr: 365 },
  { bw: 75, wr: 356 },
  { bw: 79, wr: 372 },
  { bw: 81, wr: 378 },
  { bw: 88, wr: 392 },
  { bw: 89, wr: 405 },
  { bw: 96, wr: 416 },
  { bw: 98, wr: 412 },
  { bw: 102, wr: 412 },
  { bw: 109, wr: 435 },
  { bw: 110, wr: 432 },
  { bw: 999, wr: 492 }, // +109 / +110
];

function lookupRobiWorldRecord(categoryStr, bodyWeight, isWomen) {
  const table = isWomen ? ROBI_WR_WOMEN : ROBI_WR_MEN;
  const raw = String(categoryStr || '').trim();
  const isPlus = /\+/.test(raw);
  if (isPlus) {
    return table[table.length - 1].wr;
  }
  const numMatch = /(\d+(?:\.\d+)?)/.exec(raw);
  const targetBw = numMatch ? Number(numMatch[1]) : Number(bodyWeight) || 0;
  if (!targetBw || targetBw <= 0) return null;

  const exact = table.find((r) => r.bw === targetBw);
  if (exact) return exact.wr;

  // Nearest category fallback
  let closest = table[0];
  let bestDiff = Math.abs(targetBw - closest.bw);
  for (const row of table) {
    if (row.bw >= 999) continue;
    const diff = Math.abs(targetBw - row.bw);
    if (diff < bestDiff) {
      bestDiff = diff;
      closest = row;
    }
  }
  return closest.wr;
}

/**
 * Official IWF ROBI Points calculation:
 * R = 1000 * (Total / WR) ^ (log10(10) / log10(2))  [~3.321928]
 */
export function calculateRobi(total, categoryOrGender, bodyWeight) {
  if (!total || total <= 0) return 0;
  const isWomen = inferIsWomen(categoryOrGender);
  const wr = lookupRobiWorldRecord(categoryOrGender, bodyWeight, isWomen);
  if (!wr || wr <= 0) return 0;
  const b = Math.log10(10) / Math.log10(2); // ~3.321928094887362
  const robi = 1000 * Math.pow(total / wr, b);
  return Math.round(robi * 100) / 100;
}

/**
 * Compute athlete totals and rankings grouped by Category.
 */
export function computeStandings(athletes) {
  const enriched = athletes.map((athlete) => {
    const sn = getBestLift(athlete.snatch);
    const cj = getBestLift(athlete.cj);
    const total = sn.bestWeight > 0 && cj.bestWeight > 0 ? sn.bestWeight + cj.bestWeight : 0;
    const totalSeq = total > 0 ? Math.max(sn.bestSeq, cj.bestSeq) : Infinity;
    const sinclair = calculateSinclair(total, athlete.bodyWeight, athlete.category);
    const robi = calculateRobi(total, athlete.category, athlete.bodyWeight);

    // Bombed out detection: finished snatch with 0 or finished cj with 0
    const bombedSnatch = sn.allDone && sn.bestWeight === 0;
    const bombedCJ = cj.allDone && cj.bestWeight === 0;

    return {
      ...athlete,
      bestSnatch: sn.bestWeight,
      bestSnatchSeq: sn.bestSeq,
      bestCJ: cj.bestWeight,
      bestCJSeq: cj.bestSeq,
      total,
      totalSeq,
      sinclair,
      robi,
      bombedOut: bombedSnatch || bombedCJ,
      groupKey: athlete.category || 'Open',
      rank: null,
      snatchRank: null,
      cjRank: null,
    };
  });

  // Group by (Gender + Category) for official category ranks
  const groups = new Map();
  for (const item of enriched) {
    if (!groups.has(item.groupKey)) groups.set(item.groupKey, []);
    groups.get(item.groupKey).push(item);
  }

  const compareBy = (weightKey, seqKey) => (a, b) => {
    if (b[weightKey] !== a[weightKey]) return b[weightKey] - a[weightKey];
    if (a[weightKey] > 0 && a[seqKey] !== b[seqKey]) return a[seqKey] - b[seqKey];
    const bwA = a.bodyWeight ?? Number.MAX_SAFE_INTEGER;
    const bwB = b.bodyWeight ?? Number.MAX_SAFE_INTEGER;
    if (bwA !== bwB) return bwA - bwB;
    return (a.lot ?? Number.MAX_SAFE_INTEGER) - (b.lot ?? Number.MAX_SAFE_INTEGER);
  };

  for (const groupItems of groups.values()) {
    const byTotal = [...groupItems].filter((x) => x.total > 0).sort(compareBy('total', 'totalSeq'));
    byTotal.forEach((item, idx) => { item.rank = idx + 1; });

    const bySnatch = [...groupItems].filter((x) => x.bestSnatch > 0).sort(compareBy('bestSnatch', 'bestSnatchSeq'));
    bySnatch.forEach((item, idx) => { item.snatchRank = idx + 1; });

    const byCJ = [...groupItems].filter((x) => x.bestCJ > 0).sort(compareBy('bestCJ', 'bestCJSeq'));
    byCJ.forEach((item, idx) => { item.cjRank = idx + 1; });
  }

  return enriched;
}

/**
 * Calculate IWF barbell plate loading per side.
 * Men's bar = 20kg, Women's bar = 15kg. Competition collars = 2.5kg each (5kg pair).
 */
export function calculateBarbellPlates(targetWeight, categoryOrGender, useCollars = true) {
  const isWomen = inferIsWomen(categoryOrGender);
  const barWeight = isWomen ? 15 : 20;
  const collarWeight = useCollars ? 5 : 0;
  const baseWeight = barWeight + collarWeight;

  if (!targetWeight || targetWeight < baseWeight) {
    return {
      barWeight,
      collarWeight,
      perSidePlates: [],
      error: targetWeight ? `Minimum load is ${baseWeight}kg` : null,
      exact: false,
    };
  }

  let remainingPerSide = Math.round(((targetWeight - baseWeight) / 2) * 100) / 100;
  const availablePlates = [
    { weight: 25, color: '#dc2626', label: '25', size: 'lg', textColor: '#ffffff' },
    { weight: 20, color: '#2563eb', label: '20', size: 'lg', textColor: '#ffffff' },
    { weight: 15, color: '#eab308', label: '15', size: 'lg', textColor: '#111827' },
    { weight: 10, color: '#16a34a', label: '10', size: 'md', textColor: '#ffffff' },
    { weight: 5, color: '#f8fafc', label: '5', size: 'md', textColor: '#0f172a' },
    { weight: 2.5, color: '#dc2626', label: '2.5', size: 'sm', textColor: '#ffffff' },
    { weight: 2, color: '#2563eb', label: '2', size: 'sm', textColor: '#ffffff' },
    { weight: 1.5, color: '#eab308', label: '1.5', size: 'sm', textColor: '#111827' },
    { weight: 1, color: '#16a34a', label: '1', size: 'xs', textColor: '#ffffff' },
    { weight: 0.5, color: '#cbd5e1', label: '0.5', size: 'xs', textColor: '#0f172a' },
  ];

  const perSidePlates = [];
  for (const plate of availablePlates) {
    while (remainingPerSide >= plate.weight - 1e-6) {
      perSidePlates.push(plate);
      remainingPerSide = Math.round((remainingPerSide - plate.weight) * 100) / 100;
    }
  }

  return {
    barWeight,
    collarWeight,
    perSidePlates,
    exact: Math.abs(remainingPerSide) < 0.01,
    remainder: remainingPerSide,
  };
}
