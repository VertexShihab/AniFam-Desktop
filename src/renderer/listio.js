// My List export/import formats (round 80, feature 7) — pure
// functions only: no DOM, no localStorage, so the CSV/JSON
// round-trip and the merge rules are unit-testable in plain node
// (.verify-r80a/listio.test.mjs). store.js owns persistence,
// settings.js owns the buttons.
//
// Two shapes leave the app:
//   - CSV, columns id,title,status,type,sub,dub,slug,poster —
//     RFC 4180 quoting, CRLF rows, a UTF-8 BOM so Excel reads
//     non-ASCII titles correctly.
//   - JSON list-only: { app:"anifam", kind:"list", version:1,
//     exportedAt, list:[…] } — deliberately distinct from the full
//     backup (kind:"backup", which also carries progress). Import
//     accepts both, plus a bare array; a backup file imported here
//     contributes its list only (the Backup row imports the rest).
//
// Import merge rule, same as the backup import: existing entries
// always win. An import can only add what is missing — it never
// deletes and never overwrites a title already on the list.

export const LIST_COLUMNS = ["id", "title", "status", "type", "sub", "dub", "slug", "poster"];

// Mirrors library.js LIST_STATUSES (kept as a copy so this module
// stays dependency-free; an unknown status reads as "watching",
// the same default the guest list uses everywhere else).
const STATUSES = ["watching", "planning", "completed", "on_hold", "dropped", "rewatching"];

const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
const count = (v) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** One list item in export shape, or null when the id is not a
 *  positive integer (numbers and numeric strings both accepted —
 *  CSV cells and hand-edited JSON arrive as strings). */
export function normalizeListItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = Number(raw.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  return {
    id,
    title: str(raw.title),
    status: STATUSES.includes(raw.status) ? raw.status : "watching",
    type: str(raw.type),
    sub: count(raw.sub),
    dub: count(raw.dub),
    slug: str(raw.slug),
    poster: str(raw.poster),
  };
}

const normalizeAll = (rows) => {
  const items = [];
  let invalid = 0;
  for (const raw of rows) {
    const item = normalizeListItem(raw);
    if (item) items.push(item);
    else invalid += 1;
  }
  return { items, invalid };
};

/* --------------------------------- CSV --------------------------------- */

// A cell starting with = + - @ (or a tab/CR) is a formula to a
// spreadsheet, not text. Prefixing one apostrophe keeps it text in
// Excel/Sheets; parseListCsv strips that apostrophe back off, so
// our own round-trip keeps the title exact.
const FORMULA_START = /^[=+\-@\t\r]/;

function csvCell(value) {
  let s = str(value);
  if (FORMULA_START.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) || s !== s.trim() ? '"' + s.replaceAll('"', '""') + '"' : s;
}

export function serializeListCsv(list) {
  const rows = [LIST_COLUMNS.join(",")];
  for (const raw of Array.isArray(list) ? list : []) {
    const item = normalizeListItem(raw);
    if (!item) continue;
    rows.push(LIST_COLUMNS.map((col) => csvCell(item[col])).join(","));
  }
  return "\uFEFF" + rows.join("\r\n") + "\r\n";
}

/** RFC 4180 rows: quoted cells may hold commas, doubled quotes and
 *  newlines; CRLF, LF and CR row breaks all read. Throws on an
 *  unterminated quote rather than guessing where the cell ended. */
function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  let cellStarted = false;
  const endCell = () => { row.push(cell); cell = ""; cellStarted = false; };
  const endRow = () => { endCell(); rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 1; }
        else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && !cellStarted) {
      quoted = true;
      cellStarted = true;
    } else if (ch === ",") {
      endCell();
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      endRow();
    } else {
      cell += ch;
      cellStarted = true;
    }
  }
  if (quoted) throw new Error("That CSV file has an unterminated quoted field.");
  if (cellStarted || row.length) endRow();
  return rows;
}

const unformula = (s) => (s.startsWith("'") && FORMULA_START.test(s.slice(1)) ? s.slice(1) : s);

/** Parses a My List CSV. The header row maps columns by name (any
 *  order, extra columns ignored, id required); a headerless file
 *  reads positionally in LIST_COLUMNS order. Returns the valid
 *  items plus how many rows were skipped as invalid. */
export function parseListCsv(text) {
  const rows = parseCsvRows(str(text).replace(/^\uFEFF/, ""))
    .filter((r) => r.some((c) => c.trim() !== ""));
  if (!rows.length) throw new Error("That CSV file is empty.");

  const head = rows[0].map((c) => c.trim().toLowerCase());
  const hasHeader = head.includes("id");
  const columns = hasHeader ? head : LIST_COLUMNS;
  if (hasHeader && !columns.includes("id")) throw new Error("That CSV has no id column.");
  const body = hasHeader ? rows.slice(1) : rows;

  const raw = body.map((cells) => {
    const item = {};
    columns.forEach((col, i) => {
      if (LIST_COLUMNS.includes(col)) item[col] = unformula(cells[i] ?? "");
    });
    return item;
  });
  const { items, invalid } = normalizeAll(raw);
  return { items, invalid, source: "csv" };
}

/* --------------------------------- JSON -------------------------------- */

export function serializeListJson(list) {
  return {
    app: "anifam",
    kind: "list",
    version: 1,
    exportedAt: new Date().toISOString(),
    list: normalizeAll(Array.isArray(list) ? list : []).items,
  };
}

/** Accepts the list-only export, a full AniFam backup (its list
 *  part only), or a bare array of items. `source` says which one
 *  it was, so the UI can be honest about a backup file. */
export function parseListJson(text) {
  let data;
  try {
    data = typeof text === "string" ? JSON.parse(text) : text;
  } catch {
    throw new Error("That file is not valid JSON.");
  }
  let rows = null;
  let source = "json";
  if (Array.isArray(data)) {
    rows = data;
  } else if (data && typeof data === "object" && Array.isArray(data.list)) {
    if (data.app !== undefined && data.app !== "anifam") {
      throw new Error("That file is not an AniFam list export.");
    }
    rows = data.list;
    source = data.kind === "backup" ? "backup" : "json";
  }
  if (!rows) throw new Error("That file is not an AniFam list export or backup.");
  const { items, invalid } = normalizeAll(rows);
  return { items, invalid, source };
}

/** Format sniff for the import picker: JSON by first character or
 *  .json name, CSV otherwise. */
export function parseListImport(text, filename = "") {
  const body = str(text).replace(/^\uFEFF/, "");
  const looksJson = /^\s*[[{]/.test(body) || /\.json$/i.test(filename);
  return looksJson ? parseListJson(body) : parseListCsv(body);
}

/* --------------------------------- merge -------------------------------- */

/** Existing-wins merge. Titles already on the list (and repeats
 *  inside the import itself) are skipped untouched; new titles
 *  keep their import order and land after the existing ones, so
 *  importing into an empty list reproduces the file exactly.
 *  Returns the merged list and the added/skipped counts — skipped
 *  includes rows whose id was not a positive integer. */
export function mergeList(existing, incoming) {
  const list = (Array.isArray(existing) ? existing : []).slice();
  const seen = new Set(list.map((x) => x?.id));
  let added = 0;
  let skipped = 0;
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    const item = normalizeListItem(raw);
    if (!item || seen.has(item.id)) {
      skipped += 1;
      continue;
    }
    seen.add(item.id);
    list.push(item);
    added += 1;
  }
  return { list, added, skipped };
}
