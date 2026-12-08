/**
 * Core Weightlifting Competition Rules Engine
 * Handles athlete normalization, attempt state transitions, IWF rising-bar
 * lifting order, standings/tie-breaking, category/gender consistency checks,
 * Sinclair coefficients, and IWF barbell plate loading calculations.
 */

export const TEMPLATE_HEADERS = [
  'Serial No',
  'Lot',
  'Name',
  'DOB',
  'Team',
  'Category',
  'Gender',
  'Body Weight',
  'Snatch 1',
  'C&J 1',
];

export const TEMPLATE_INSTRUCTIONS = [
  'WEIGHTLIFTING ATHLETE IMPORT TEMPLATE',
  'Fill one athlete per row in the Athletes sheet.',
  'Snatch 1 = opening snatch weight in kilograms.',
  'C&J 1 = opening clean and jerk weight in kilograms.',
  'Opening weights are imported as PENDING, not judged lifts.',
  'Leave opening weight blank if not yet declared.',
  'Category and Gender should be consistent across athletes.',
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

/**
 * Normalize a Gender label for consistency checks without destroying user intent.
 */
export function canonicalGender(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  const low = val.toLowerCase();
  if (['f', 'female', 'w', 'women', 'woman', 'girls', 'girl'].includes(low)) return 'Women';
  if (['m', 'male', 'men', 'man', 'boys', 'boy'].includes(low)) return 'Men';
  return val;
}

/**
 * Normalize Category formatting (e.g. "59 kg" -> "59kg", "87+ kg" -> "+87kg" / keeps consistent spacing).
 */
export function canonicalCategory(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  return val.replace(/\s+/g, '').replace(/kg$/i, 'kg');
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
    gender: String(raw.gender ?? '').trim(),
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
 * Validate imported rows and check Category & Gender consistency across existing + new athletes.
 */
export function analyzeImportRows(rawRows, existingAthletes = []) {
  const warnings = [];
  const validRows = [];
  const skippedRows = [];

  const genderVariants = new Map(); // canonical -> Set of raw strings
  const categoryVariants = new Map(); // lowercase -> Set of raw strings
  const categoryGenders = new Map(); // category -> Set of canonical genders

  const registerConsistency = (cat, gen) => {
    if (gen) {
      const cGen = canonicalGender(gen);
      if (!genderVariants.has(cGen)) genderVariants.set(cGen, new Set());
      genderVariants.get(cGen).add(gen.trim());
    }
    if (cat) {
      const cCat = canonicalCategory(cat).toLowerCase();
      if (!categoryVariants.has(cCat)) categoryVariants.set(cCat, new Set());
      categoryVariants.get(cCat).add(cat.trim());
      if (gen) {
        if (!categoryGenders.has(cCat)) categoryGenders.set(cCat, new Set());
        categoryGenders.get(cCat).add(canonicalGender(gen));
      }
    }
  };

  for (const a of existingAthletes) {
    registerConsistency(a.category, a.gender);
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
    const gender = String(row.gender ?? '').trim();

    if (!category) {
      warnings.push(`Row ${lineNum} (${name}): Missing Category.`);
    }
    if (!gender) {
      warnings.push(`Row ${lineNum} (${name}): Missing Gender.`);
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

    registerConsistency(category, gender);
    validRows.push(createAthleteRecord(row));
  });

  // Check Gender consistency
  for (const [canon, variants] of genderVariants.entries()) {
    if (variants.size > 1) {
      warnings.push(
        `Inconsistent Gender formatting for "${canon}": found ${Array.from(variants).map((v) => `"${v}"`).join(', ')}.`
      );
    }
  }

  // Check Category consistency
  for (const [, variants] of categoryVariants.entries()) {
    if (variants.size > 1) {
      warnings.push(
        `Inconsistent Category formatting: found ${Array.from(variants).map((v) => `"${v}"`).join(', ')}.`
      );
    }
  }

  // Check if same Category mixes Men & Women (warning only, since youth/open events sometimes share classes)
  for (const [cat, gens] of categoryGenders.entries()) {
    if (gens.size > 1) {
      warnings.push(
        `Category "${cat}" contains multiple genders (${Array.from(gens).join(', ')}). Verify Category and Gender consistency.`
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
 * Compute IWF rising-bar lifting queue for a discipline across filtered athletes.
 * Returns { queue: [...], undeclared: [...], finished: [...] }.
 */
export function buildLiftingQueue(athletes, discipline) {
  const queue = [];
  const undeclared = [];
  const finished = [];

  for (const athlete of athletes) {
    const nextIdx = getNextAttemptIndex(athlete, discipline);
    if (nextIdx === -1) {
      finished.push(athlete);
      continue;
    }
    const attempt = athlete[discipline][nextIdx];
    if (attempt.status === ATTEMPT_STATUS.PENDING && attempt.weight > 0) {
      queue.push({
        athlete,
        discipline,
        attemptIndex: nextIdx,
        attemptNumber: nextIdx + 1,
        weight: attempt.weight,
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
 * IWF 2021-2024 Sinclair coefficient calculation.
 */
export function calculateSinclair(total, bodyWeight, gender) {
  if (!total || total <= 0 || !bodyWeight || bodyWeight <= 0) return 0;
  const g = canonicalGender(gender);
  const isWomen = g === 'Women';
  const A = isWomen ? 0.787004341 : 0.722762521;
  const B = isWomen ? 153.755 : 193.609;
  if (bodyWeight >= B) return Math.round(total * 100) / 100;
  const exp = A * Math.pow(Math.log10(bodyWeight / B), 2);
  const coeff = Math.pow(10, exp);
  return Math.round(total * coeff * 100) / 100;
}

/**
 * Compute athlete totals and rankings grouped by (Gender + Category).
 */
export function computeStandings(athletes) {
  const enriched = athletes.map((athlete) => {
    const sn = getBestLift(athlete.snatch);
    const cj = getBestLift(athlete.cj);
    const total = sn.bestWeight > 0 && cj.bestWeight > 0 ? sn.bestWeight + cj.bestWeight : 0;
    const totalSeq = total > 0 ? Math.max(sn.bestSeq, cj.bestSeq) : Infinity;
    const sinclair = calculateSinclair(total, athlete.bodyWeight, athlete.gender);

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
      bombedOut: bombedSnatch || bombedCJ,
      groupKey: `${athlete.gender || 'Unspecified'} • ${athlete.category || 'Open'}`,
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
export function calculateBarbellPlates(targetWeight, gender, useCollars = true) {
  const isWomen = canonicalGender(gender) === 'Women';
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
