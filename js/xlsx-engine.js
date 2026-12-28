import {
  TEMPLATE_HEADERS,
  TEMPLATE_INSTRUCTIONS,
  getActiveDivisions,
  getTemplateHeaders,
} from './competition.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

// ---------- CRC32 & Pure-JS ZIP Store Writer ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(files) {
  // files: Array<{ name: string, data: Uint8Array }>
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const data = file.data;
    const crc = crc32(data);
    const size = data.length;

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // Compression: 0 (store)
    lv.setUint16(10, 0, true); // Mod time
    lv.setUint16(12, 0x5421, true); // Mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // Extra field length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory signature
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed
    cv.setUint16(8, 0x0800, true); // UTF-8
    cv.setUint16(10, 0, true); // Store
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  const centralSize = centralParts.reduce((acc, p) => acc + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLen = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of localParts) {
    out.set(part, pos);
    pos += part.length;
  }
  for (const part of centralParts) {
    out.set(part, pos);
    pos += part.length;
  }
  out.set(eocd, pos);
  return out;
}

// ---------- Pure-JS ZIP Reader (supports Store & Deflate via Web Streams) ----------

async function readZipEntries(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);

  // Locate EOCD signature (0x06054b50) from end
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid XLSX/ZIP file: End of Central Directory not found.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  const entries = new Map();
  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (view.getUint32(ptr, true) !== 0x02014b50) {
      throw new Error('Corrupted ZIP central directory.');
    }
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localOffset = view.getUint32(ptr + 42, true);

    const name = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    entries.set(name, { method, compSize, localOffset });
    ptr += 46 + nameLen + extraLen + commentLen;
  }

  async function extractText(entryName) {
    const entry = entries.get(entryName);
    if (!entry) return null;
    const lhOffset = entry.localOffset;
    if (view.getUint32(lhOffset, true) !== 0x04034b50) {
      throw new Error(`Invalid local header for ${entryName}`);
    }
    const lhNameLen = view.getUint16(lhOffset + 26, true);
    const lhExtraLen = view.getUint16(lhOffset + 28, true);
    const dataStart = lhOffset + 30 + lhNameLen + lhExtraLen;
    const slice = bytes.subarray(dataStart, dataStart + entry.compSize);

    if (entry.method === 0) {
      return decoder.decode(slice);
    }
    if (entry.method === 8) {
      if (typeof DecompressionStream === 'undefined') {
        throw new Error('Your browser does not support DecompressionStream for compressed XLSX files. Please upload CSV instead.');
      }
      const stream = new Blob([slice]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      const decompressed = await new Response(stream).arrayBuffer();
      return decoder.decode(decompressed);
    }
    throw new Error(`Unsupported ZIP compression method (${entry.method}) for ${entryName}.`);
  }

  return { entries, extractText };
}

// ---------- XLSX Builder ----------

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colIndexToLetter(index) {
  let col = '';
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    col = String.fromCharCode(65 + rem) + col;
    n = Math.floor((n - 1) / 26);
  }
  return col;
}

function buildWorksheetXml(rows, boldFirstRow = true) {
  const rowXml = rows
    .map((row, rIdx) => {
      const cellsXml = row
        .map((val, cIdx) => {
          if (val === null || val === undefined || val === '') return '';
          const ref = `${colIndexToLetter(cIdx)}${rIdx + 1}`;
          const styleAttr = boldFirstRow && rIdx === 0 ? ' s="1"' : '';
          if (typeof val === 'number' && Number.isFinite(val)) {
            return `<c r="${ref}"${styleAttr}><v>${val}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t xml:space="preserve">${escapeXml(val)}</t></is></c>`;
        })
        .filter(Boolean)
        .join('');
      return `<row r="${rIdx + 1}">${cellsXml}</row>`;
    })
    .join('');

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${rowXml}</sheetData>
</worksheet>`;
}

/**
 * Create a multi-sheet .xlsx Uint8Array.
 * sheets: Array<{ name: string, rows: Array<Array<string|number|null>>, boldFirstRow?: boolean }>
 */
export function buildXlsxBytes(sheets) {
  const files = [];

  const sheetOverrides = sheets
    .map(
      (_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )
    .join('\n  ');

  files.push({
    name: '[Content_Types].xml',
    data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheetOverrides}
</Types>`),
  });

  files.push({
    name: '_rels/.rels',
    data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`),
  });

  const sheetsXml = sheets
    .map(
      (s, i) =>
        `<sheet name="${escapeXml(s.name.slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
    )
    .join('\n    ');

  files.push({
    name: 'xl/workbook.xml',
    data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${sheetsXml}
  </sheets>
</workbook>`),
  });

  const sheetRels = sheets
    .map(
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
    )
    .join('\n  ');

  files.push({
    name: 'xl/_rels/workbook.xml.rels',
    data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheetRels}
  <Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`),
  });

  files.push({
    name: 'xl/styles.xml',
    data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E293B"/></patternFill></fill>
  </fills>
  <borders count="1">
    <border><left/><right/><top/><bottom/><diagonal/></border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
  </cellXfs>
</styleSheet>`),
  });

  sheets.forEach((s, i) => {
    files.push({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: encoder.encode(buildWorksheetXml(s.rows, s.boldFirstRow !== false)),
    });
  });

  return buildZip(files);
}

// ---------- XLSX Parser ----------

function colRefToIndex(ref) {
  const match = /^([A-Z]+)/i.exec(ref || '');
  if (!match) return 0;
  const letters = match[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function excelSerialToIsoDate(serial) {
  const num = Number(serial);
  if (!Number.isFinite(num) || num < 1000 || num > 100000) return String(serial);
  const utcDays = Math.floor(num - 25569);
  const date = new Date(utcDays * 86400 * 1000);
  if (Number.isNaN(date.getTime())) return String(serial);
  return date.toISOString().slice(0, 10);
}

export async function parseXlsxFile(arrayBuffer) {
  const { entries, extractText } = await readZipEntries(arrayBuffer);
  const parser = new DOMParser();

  const workbookXmlText = await extractText('xl/workbook.xml');
  if (!workbookXmlText) {
    throw new Error('Invalid XLSX file: missing xl/workbook.xml.');
  }
  const workbookDoc = parser.parseFromString(workbookXmlText, 'application/xml');
  const relsText = await extractText('xl/_rels/workbook.xml.rels');
  const relMap = new Map();
  if (relsText) {
    const relsDoc = parser.parseFromString(relsText, 'application/xml');
    const relEls = relsDoc.getElementsByTagName('Relationship');
    for (let i = 0; i < relEls.length; i++) {
      const id = relEls[i].getAttribute('Id');
      let target = relEls[i].getAttribute('Target') || '';
      target = target.replace(/^\/+/, '');
      if (!target.startsWith('xl/')) target = 'xl/' + target;
      relMap.set(id, target);
    }
  }

  // Resolve sheets, preferring "Athletes"
  const sheetEls = workbookDoc.getElementsByTagName('sheet');
  const sheets = [];
  for (let i = 0; i < sheetEls.length; i++) {
    const name = sheetEls[i].getAttribute('name') || `Sheet${i + 1}`;
    const rId = sheetEls[i].getAttribute('r:id') || sheetEls[i].getAttributeNS(
      'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
      'id'
    );
    const path = relMap.get(rId) || `xl/worksheets/sheet${i + 1}.xml`;
    sheets.push({ name, path });
  }

  let targetSheet = sheets.find((s) => s.name.trim().toLowerCase() === 'athletes') || sheets[0];
  if (!targetSheet) {
    throw new Error('No worksheets found in XLSX workbook.');
  }

  // Check if path exists; fallback to case-insensitive match in ZIP
  if (!entries.has(targetSheet.path)) {
    const found = Array.from(entries.keys()).find((k) => k.toLowerCase() === targetSheet.path.toLowerCase());
    if (found) targetSheet = { ...targetSheet, path: found };
  }

  // Parse shared strings if present
  const sharedStrings = [];
  const ssText = await extractText('xl/sharedStrings.xml');
  if (ssText) {
    const ssDoc = parser.parseFromString(ssText, 'application/xml');
    const siEls = ssDoc.getElementsByTagName('si');
    for (let i = 0; i < siEls.length; i++) {
      const tEls = siEls[i].getElementsByTagName('t');
      let combined = '';
      for (let j = 0; j < tEls.length; j++) {
        combined += tEls[j].textContent || '';
      }
      sharedStrings.push(combined);
    }
  }

  const sheetText = await extractText(targetSheet.path);
  if (!sheetText) {
    throw new Error(`Could not read worksheet "${targetSheet.name}".`);
  }

  const sheetDoc = parser.parseFromString(sheetText, 'application/xml');
  const rowEls = sheetDoc.getElementsByTagName('row');
  const grid = [];

  for (let i = 0; i < rowEls.length; i++) {
    const rowEl = rowEls[i];
    const rowNum = Number(rowEl.getAttribute('r')) || i + 1;
    const cEls = rowEl.getElementsByTagName('c');
    const cells = [];

    for (let j = 0; j < cEls.length; j++) {
      const cEl = cEls[j];
      const ref = cEl.getAttribute('r');
      const colIdx = ref ? colRefToIndex(ref) : j;
      const type = cEl.getAttribute('t') || '';

      let value = '';
      if (type === 's') {
        const vEl = cEl.getElementsByTagName('v')[0];
        const idx = vEl ? Number(vEl.textContent) : -1;
        value = sharedStrings[idx] ?? '';
      } else if (type === 'inlineStr') {
        const tEls = cEl.getElementsByTagName('t');
        for (let k = 0; k < tEls.length; k++) value += tEls[k].textContent || '';
      } else if (type === 'str') {
        const vEl = cEl.getElementsByTagName('v')[0];
        value = vEl ? vEl.textContent || '' : '';
      } else if (type === 'b') {
        const vEl = cEl.getElementsByTagName('v')[0];
        value = vEl && vEl.textContent === '1' ? 'TRUE' : 'FALSE';
      } else {
        const vEl = cEl.getElementsByTagName('v')[0];
        value = vEl ? vEl.textContent || '' : '';
      }

      cells[colIdx] = String(value).trim();
    }

    grid.push({ rowNumber: rowNum, cells });
  }

  return {
    sheetName: targetSheet.name,
    rows: mapGridToAthleteRows(grid, true),
  };
}

// ---------- CSV Parser & Serializer ----------

export function parseCsvText(csvText) {
  const clean = csvText.replace(/^\uFEFF/, '');
  const lines = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const next = clean[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cell.trim());
        cell = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(cell.trim());
        lines.push(row);
        row = [];
        cell = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        row.push(cell.trim());
        lines.push(row);
        row = [];
        cell = '';
      } else {
        cell += ch;
      }
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    lines.push(row);
  }

  const grid = lines.map((cells, idx) => ({ rowNumber: idx + 1, cells }));
  return mapGridToAthleteRows(grid, false);
}

export function serializeCsv(rows) {
  return rows
    .map((row) =>
      row
        .map((val) => {
          const s = String(val ?? '');
          if (/[",\n\r]/.test(s)) {
            return '"' + s.replace(/"/g, '""') + '"';
          }
          return s;
        })
        .join(',')
    )
    .join('\r\n');
}

// ---------- Header Mapping ----------

const HEADER_ALIASES = {
  serialNo: ['serial no', 'serialno', 'serial', 'sr no', 'sno', 's.no', 's no'],
  lot: ['lot', 'lot no', 'lot number', 'lot #'],
  name: ['name', 'athlete name', 'lifter', 'full name'],
  dob: ['dob', 'date of birth', 'birth date', 'birthdate'],
  team: ['team', 'club', 'state', 'country', 'affiliation'],
  category: ['category', 'weight class', 'class', 'wt class', 'weight category'],
  cadetA: ['cadet a', 'cadeta', 'cadet_a', 'cad a'],
  cadetB: ['cadet b', 'cadetb', 'cadet_b', 'cad b'],
  youth: ['youth', 'y'],
  junior: ['junior', 'jr', 'j'],
  senior: ['senior', 'sr', 's'],
  ic: ['i/c', 'ic', 'interclub', 'inter club', 'inter-club'],
  u17: ['u17', 'u-17', 'u 17'],
  u19: ['u19', 'u-19', 'u 19'],
  bodyWeight: ['body weight', 'bodyweight', 'bw', 'b.w.', 'b.w'],
  snatch1: ['snatch 1', 'snatch1', 'sn 1', 'sn1', 'opening snatch'],
  cj1: ['c&j 1', 'cj 1', 'cj1', 'c&j1', 'clean & jerk 1', 'clean and jerk 1', 'opening cj', 'opening c&j'],
};

function normalizeHeaderName(raw) {
  return String(raw || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function mapGridToAthleteRows(grid, fromExcel) {
  if (!grid.length) return [];

  let headerIdx = -1;
  let colMap = {};

  for (let i = 0; i < Math.min(grid.length, 20); i++) {
    const cells = grid[i].cells;
    const candidateMap = {};
    cells.forEach((cellVal, colIdx) => {
      const norm = normalizeHeaderName(cellVal);
      if (!norm) return;
      for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
        if (aliases.includes(norm) && candidateMap[field] === undefined) {
          candidateMap[field] = colIdx;
        }
      }
    });
    if (candidateMap.name !== undefined && (candidateMap.serialNo !== undefined || candidateMap.snatch1 !== undefined || candidateMap.category !== undefined)) {
      headerIdx = i;
      colMap = candidateMap;
      break;
    }
  }

  if (headerIdx === -1) {
    throw new Error(
      `Could not find template header row. Expected columns: ${TEMPLATE_HEADERS.join(', ')}`
    );
  }

  const parsedRows = [];
  for (let i = headerIdx + 1; i < grid.length; i++) {
    const { rowNumber, cells } = grid[i];
    const nonEmpty = cells.some((c) => c !== undefined && String(c).trim() !== '');
    if (!nonEmpty) continue;

    // Skip template instruction lines if someone appended them in CSV
    const firstCell = String(cells[0] || '').trim();
    if (
      firstCell === 'WEIGHTLIFTING ATHLETE IMPORT TEMPLATE' ||
      TEMPLATE_INSTRUCTIONS.some((line) => firstCell.startsWith(line.slice(0, 20)))
    ) {
      continue;
    }

    const getVal = (field) => {
      const idx = colMap[field];
      return idx !== undefined ? (cells[idx] ?? '') : '';
    };

    let dob = getVal('dob');
    if (fromExcel && /^\d{4,5}(\.\d+)?$/.test(dob)) {
      dob = excelSerialToIsoDate(dob);
    }

    parsedRows.push({
      _rowNumber: rowNumber,
      serialNo: getVal('serialNo'),
      lot: getVal('lot'),
      name: getVal('name'),
      dob,
      team: getVal('team'),
      category: getVal('category'),
      cadetA: getVal('cadetA'),
      cadetB: getVal('cadetB'),
      youth: getVal('youth'),
      junior: getVal('junior'),
      senior: getVal('senior'),
      ic: getVal('ic'),
      u17: getVal('u17'),
      u19: getVal('u19'),
      bodyWeight: getVal('bodyWeight'),
      snatch1: getVal('snatch1'),
      cj1: getVal('cj1'),
    });
  }

  return parsedRows;
}

// ---------- Official Template Generators ----------

export function generateTemplateXlsxBytes(enabledDivisions) {
  const activeDivs = getActiveDivisions(enabledDivisions);
  const headers = getTemplateHeaders(enabledDivisions);
  const sampleDivCodes = activeDivs.map((d, i) => (i === activeDivs.length - 1 ? d.code : ''));

  const athletesRows = [
    headers,
    ['1', 12, 'Sample Athlete', '2001-05-14', 'Metro Club', 'Women 59kg', ...sampleDivCodes, 58.5, 80, 102],
  ];

  const divInstructionRows = activeDivs.map((d) => [
    d.label,
    `Enter "${d.code}" if competing in ${d.label}, otherwise leave blank`,
  ]);

  const instructionsRows = [
    ['WEIGHTLIFTING ATHLETE IMPORT TEMPLATE'],
    [''],
    ...TEMPLATE_INSTRUCTIONS.slice(1).map((line) => [line]),
    [''],
    ['Column Reference', 'Description'],
    ['Serial No', 'Registration or start list serial number'],
    ['Lot', 'Draw / lot number used to break ties in lifting order'],
    ['Name', 'Athlete full name (Required)'],
    ['DOB', 'Date of birth (YYYY-MM-DD)'],
    ['Team', 'Club, state, or federation'],
    ['Category', 'Weight category (e.g., Women 59kg, Men 73kg) — keep consistent'],
    ...divInstructionRows,
    ['Body Weight', 'Official weigh-in body weight in kg'],
    ['Snatch 1', 'Opening snatch weight in kg (imported as PENDING, leave blank if undeclared)'],
    ['C&J 1', 'Opening clean & jerk weight in kg (imported as PENDING, leave blank if undeclared)'],
  ];

  return buildXlsxBytes([
    { name: 'Athletes', rows: athletesRows, boldFirstRow: true },
    { name: 'Instructions', rows: instructionsRows, boldFirstRow: true },
  ]);
}

export function generateTemplateCsvText(enabledDivisions) {
  return serializeCsv([getTemplateHeaders(enabledDivisions)]);
}

export function generateResultsExportRows(standings, enabledDivisions) {
  const activeDivs = getActiveDivisions(enabledDivisions);
  const headers = [
    'Rank',
    'Serial No',
    'Lot',
    'Name',
    'DOB',
    'Team',
    'Category',
    ...activeDivs.map((d) => d.label),
    'Body Weight',
    'Snatch 1',
    'Snatch 2',
    'Snatch 3',
    'Best Snatch',
    'C&J 1',
    'C&J 2',
    'C&J 3',
    'Best C&J',
    'Total',
    'Sinclair',
  ];

  const formatAttempt = (att) => {
    if (!att || att.weight === null) return '';
    if (att.status === 'GOOD') return att.weight;
    if (att.status === 'NO_LIFT') return `-${att.weight}`;
    if (att.status === 'PASSED') return 'PASS';
    if (att.status === 'PENDING') return `${att.weight} (PENDING)`;
    return '';
  };

  const rows = standings.map((a) => [
    a.rank ?? (a.bombedOut ? 'NM' : ''),
    a.serialNo,
    a.lot ?? '',
    a.name,
    a.dob,
    a.team,
    a.category,
    ...activeDivs.map((d) => a.divisions?.[d.key] || ''),
    a.bodyWeight ?? '',
    formatAttempt(a.snatch[0]),
    formatAttempt(a.snatch[1]),
    formatAttempt(a.snatch[2]),
    a.bestSnatch || '',
    formatAttempt(a.cj[0]),
    formatAttempt(a.cj[1]),
    formatAttempt(a.cj[2]),
    a.bestCJ || '',
    a.total || '',
    a.sinclair || '',
  ]);

  return [headers, ...rows];
}
