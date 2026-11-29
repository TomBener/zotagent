import { resolveConfig, type ConfigOverrides } from "./config.js";
import type { FetchLike } from "./http.js";
import { readJsonInput } from "./json-input.js";
import {
  getReadConfig,
  getWriteConfig,
  isValidCollectionKey,
  ZoteroApiError,
  ZoteroClient,
} from "./zotero-http.js";

// `zotagent edit`: batch field edits on existing Zotero items. Each input
// entry names an item key and the values to set; edit fetches the items
// itself, diffs the request against what Zotero holds, and — only with
// --apply — writes the changed ones back in chunks of 50, each object
// carrying the version it was diffed against. Dry run and apply share the
// same fetch→diff path, so what the dry run shows is what apply sends,
// re-diffed against the copy fetched at apply time.
//
// A change someone else makes is never silently overwritten on a field the
// entry sets: an entry may pin the version its values were computed from,
// and a write refused with 412 is retried only when none of the entry's
// fields moved in the meantime.

export const AGENT_EDIT_TAG = "Edited by Zotagent";

/** Zotero's cap on objects per multi-object read (itemKey=) and write. */
const CHUNK_SIZE = 50;
const ITEM_KEY_PATTERN = /^[A-Z0-9]{8}$/u;

/** Input keys edit refuses, with the reason the agent sees. */
const REFUSED_FIELDS: Record<string, string> = {
  dateAdded: "Zotero manages it",
  dateModified: "Zotero manages it",
  itemType: "changing the type drops the fields the new type lacks; use zotagent api",
  parentItem: "moving an item to another parent is not a field edit; use zotagent api",
  linkMode: "an attachment's link mode cannot change",
  deleted: "trashing is not a field edit; use zotagent api after the user confirms",
  relations: "use zotagent api",
  tags: "a tags array would replace every tag; use addTags / removeTags",
  collections: "a collections array would replace every collection; use addCollections / removeCollections",
};

export interface Creator {
  creatorType: string;
  name?: string;
  firstName?: string;
  lastName?: string;
}

interface EditSpec {
  key: string;
  /** The item version the entry's values were computed from, when pinned. */
  version?: number;
  /** Plain string fields to set, in input order. */
  fields: Array<[string, string]>;
  creators?: Creator[];
  addTags: string[];
  removeTags: string[];
  addCollections: string[];
  removeCollections: string[];
}

export interface FieldChange {
  field: string;
  old: unknown;
  new: unknown;
}

export type EditStatus = "would-change" | "changed" | "unchanged" | "error";

export interface EditResult {
  key: string;
  status: EditStatus;
  /** The item's version as fetched, or as written for a changed item. */
  version?: number;
  itemType?: string;
  title?: string;
  changes?: FieldChange[];
  error?: { code: string; message: string };
}

export interface EditOutcome {
  applied: boolean;
  summary: Record<string, number>;
  results: EditResult[];
}

interface ZoteroTag {
  tag: string;
  type?: number;
}

type ItemData = Record<string, unknown> & { key: string; version: number; itemType: string };

class EditInputError extends Error {}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(raw: Record<string, unknown>, name: string): string[] {
  const value = raw[name];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
    throw new EditInputError(`${name} must be an array of non-empty strings.`);
  }
  return [...new Set(value as string[])];
}

function parseCreators(value: unknown): Creator[] {
  if (!Array.isArray(value)) throw new EditInputError("creators must be an array of creator objects.");
  return value.map((entry, index) => {
    const where = `creators[${index}]`;
    if (!isPlainObject(entry)) throw new EditInputError(`${where} is not an object.`);
    const { creatorType, name, firstName, lastName, ...rest } = entry;
    const extra = Object.keys(rest);
    if (extra.length > 0) throw new EditInputError(`${where} has unknown properties: ${extra.join(", ")}.`);
    if (typeof creatorType !== "string" || !creatorType.trim()) {
      throw new EditInputError(`${where} needs a creatorType such as "author" or "editor".`);
    }
    if (name !== undefined) {
      if (firstName !== undefined || lastName !== undefined) {
        throw new EditInputError(`${where} mixes name with firstName/lastName; use one form.`);
      }
      if (typeof name !== "string" || !name.trim()) throw new EditInputError(`${where}.name must be a non-empty string.`);
      return { creatorType, name };
    }
    if ((firstName !== undefined && typeof firstName !== "string") || (lastName !== undefined && typeof lastName !== "string")) {
      throw new EditInputError(`${where}.firstName and .lastName must be strings.`);
    }
    if (!(firstName ?? "").trim() && !(lastName ?? "").trim()) {
      throw new EditInputError(`${where} needs a name, or a lastName and firstName.`);
    }
    return { creatorType, firstName: firstName ?? "", lastName: lastName ?? "" };
  });
}

function parseEditEntry(raw: unknown): EditSpec {
  if (!isPlainObject(raw)) throw new EditInputError("Each entry must be a JSON object.");
  const key = raw.key;
  if (typeof key !== "string" || !ITEM_KEY_PATTERN.test(key)) {
    throw new EditInputError(`key must be an 8-character Zotero item key (uppercase A–Z and digits). Got: ${JSON.stringify(key)}`);
  }
  const spec: EditSpec = {
    key,
    fields: [],
    addTags: stringList(raw, "addTags"),
    removeTags: stringList(raw, "removeTags"),
    addCollections: stringList(raw, "addCollections"),
    removeCollections: stringList(raw, "removeCollections"),
  };
  for (const [name, value] of Object.entries(raw)) {
    if (["key", "addTags", "removeTags", "addCollections", "removeCollections"].includes(name)) continue;
    if (name === "version") {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        throw new EditInputError(`version must be a positive integer: the item version the new values were computed from. Got: ${JSON.stringify(value)}`);
      }
      spec.version = value;
      continue;
    }
    if (Object.hasOwn(REFUSED_FIELDS, name)) throw new EditInputError(`edit cannot set ${name}: ${REFUSED_FIELDS[name]}.`);
    if (name === "creators") {
      spec.creators = parseCreators(value);
      continue;
    }
    if (typeof value !== "string") {
      throw new EditInputError(`${name} must be a string (use "" to clear it). Got: ${JSON.stringify(value)}`);
    }
    spec.fields.push([name, value]);
  }
  const badCollections = [...spec.addCollections, ...spec.removeCollections].filter((k) => !isValidCollectionKey(k));
  if (badCollections.length > 0) {
    throw new EditInputError(`Collection keys must be 8 characters (uppercase A–Z and digits). Invalid: ${badCollections.join(", ")}`);
  }
  const bothTags = spec.addTags.filter((tag) => spec.removeTags.includes(tag));
  if (bothTags.length > 0) throw new EditInputError(`Tags both added and removed: ${bothTags.join(", ")}.`);
  const bothCollections = spec.addCollections.filter((k) => spec.removeCollections.includes(k));
  if (bothCollections.length > 0) {
    throw new EditInputError(`Collections both added and removed: ${bothCollections.join(", ")}.`);
  }
  if (spec.removeTags.includes(AGENT_EDIT_TAG)) {
    throw new EditInputError(`edit adds "${AGENT_EDIT_TAG}" to every item it changes, so it cannot remove it; use zotagent api.`);
  }
  if (
    spec.fields.length === 0 &&
    spec.creators === undefined &&
    spec.addTags.length + spec.removeTags.length + spec.addCollections.length + spec.removeCollections.length === 0
  ) {
    throw new EditInputError("Nothing to change: give at least one field, creators, or a tag / collection change.");
  }
  return spec;
}

function normalizeCreator(raw: unknown): Creator {
  const creator = (isPlainObject(raw) ? raw : {}) as Partial<Creator>;
  const creatorType = String(creator.creatorType ?? "");
  if (typeof creator.name === "string") return { creatorType, name: creator.name };
  return { creatorType, firstName: creator.firstName ?? "", lastName: creator.lastName ?? "" };
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

class InvalidFieldError extends Error {}

/**
 * Diff one request against the item as fetched. Returns the visible changes
 * and the write payload (key + version + changed properties). The agent tag
 * rides along on every changed item but never appears as a change of its own.
 */
function diffItem(spec: EditSpec, data: ItemData): { changes: FieldChange[]; payload: Record<string, unknown> } {
  const changes: FieldChange[] = [];
  const payload: Record<string, unknown> = { key: data.key, version: data.version };

  for (const [field, value] of spec.fields) {
    if (!Object.hasOwn(data, field)) {
      throw new InvalidFieldError(`${field} is not a field of ${data.itemType} items.`);
    }
    const old = data[field];
    if (old !== value) {
      changes.push({ field, old, new: value });
      payload[field] = value;
    }
  }

  if (spec.creators !== undefined) {
    if (!Array.isArray(data.creators)) throw new InvalidFieldError(`${data.itemType} items have no creators.`);
    const old = data.creators.map(normalizeCreator);
    if (!sameJson(old, spec.creators)) {
      changes.push({ field: "creators", old, new: spec.creators });
      payload.creators = spec.creators;
    }
  }

  if (spec.addCollections.length + spec.removeCollections.length > 0) {
    if (!Array.isArray(data.collections)) {
      throw new InvalidFieldError("Only top-level items belong to collections; this is a child item.");
    }
    const old = data.collections as string[];
    const next = old.filter((key) => !spec.removeCollections.includes(key));
    for (const key of spec.addCollections) if (!next.includes(key)) next.push(key);
    if (!sameJson(old, next)) {
      changes.push({ field: "collections", old, new: next });
      payload.collections = next;
    }
  }

  const oldTags = (Array.isArray(data.tags) ? data.tags : []) as ZoteroTag[];
  const nextTags = oldTags.filter((tag) => !spec.removeTags.includes(tag.tag));
  for (const tag of spec.addTags) if (!nextTags.some((existing) => existing.tag === tag)) nextTags.push({ tag });
  const oldNames = oldTags.map((tag) => tag.tag);
  const nextNames = nextTags.map((tag) => tag.tag);
  if (!sameJson(oldNames, nextNames)) changes.push({ field: "tags", old: oldNames, new: nextNames });

  if (changes.length > 0 && !nextTags.some((tag) => tag.tag === AGENT_EDIT_TAG)) nextTags.push({ tag: AGENT_EDIT_TAG });
  if (changes.length > 0 && !sameJson(oldTags, nextTags)) payload.tags = nextTags;

  return { changes, payload };
}

function describe(data: ItemData): Pick<EditResult, "version" | "itemType" | "title"> {
  return {
    version: data.version,
    itemType: data.itemType,
    ...(typeof data.title === "string" && data.title ? { title: data.title } : {}),
  };
}

async function fetchItems(client: ZoteroClient, keys: string[]): Promise<Map<string, ItemData>> {
  const url = client.url(`items?itemKey=${keys.join(",")}&limit=${CHUNK_SIZE}&includeTrashed=1`);
  const response = await client.request({ method: "GET", url });
  if (response.status >= 400) {
    throw new ZoteroApiError("ZOTERO_API_ERROR", `Fetching the items failed (${response.status}): ${response.text.trim().slice(0, 300)}`);
  }
  const rows = JSON.parse(response.text) as Array<{ data: ItemData }>;
  return new Map(rows.map((row) => [row.data.key, row.data]));
}

interface WriteResponse {
  successful?: Record<string, unknown>;
  unchanged?: Record<string, unknown>;
  failed?: Record<string, { code?: number; message?: string }>;
}

interface Pending {
  index: number;
  spec: EditSpec;
  data: ItemData;
  changes: FieldChange[];
  payload: Record<string, unknown>;
}

interface ChunkEntry {
  index: number;
  spec: EditSpec;
  /** On a retry after 412: the entry's fields as the first fetch saw them. */
  expected?: Record<string, string>;
}

/** The current value of every field the entry sets, comparable as JSON. */
function snapshot(spec: EditSpec, data: ItemData): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [field] of spec.fields) values[field] = JSON.stringify(data[field] ?? null);
  if (spec.creators !== undefined) {
    values.creators = JSON.stringify(Array.isArray(data.creators) ? data.creators.map(normalizeCreator) : null);
  }
  return values;
}

/** Why this entry must not be written over the fetched copy, if it must not. */
function conflictWith(entry: ChunkEntry, data: ItemData): string | undefined {
  if (entry.spec.version !== undefined && data.version !== entry.spec.version) {
    return `The item changed since version ${entry.spec.version} (it is now version ${data.version}); fetch it again and recompute the edit.`;
  }
  if (entry.expected) {
    const now = snapshot(entry.spec, data);
    const moved = Object.keys(entry.expected).filter((field) => now[field] !== entry.expected![field]);
    if (moved.length > 0) {
      return `Someone else changed ${moved.join(", ")} while this edit was being written; run the dry run again and check the new values.`;
    }
  }
  return undefined;
}

function errorResult(key: string, code: string, message: string, data?: ItemData): EditResult {
  return { key, status: "error", ...(data ? describe(data) : {}), error: { code, message } };
}

/**
 * Fetch one chunk, diff it, and — when applying — write the changed items.
 * An object Zotero refuses with 412 (changed since the fetch) is fetched
 * again. If it now holds the entry's values it is unchanged; if the entry
 * pinned a version or one of its own fields moved, it is a VERSION_CONFLICT;
 * otherwise it is written once more, and a second 412 is a conflict too.
 */
async function processChunk(
  client: ZoteroClient,
  chunk: ChunkEntry[],
  results: EditResult[],
  apply: boolean,
  isRetry = false,
): Promise<void> {
  const items = await fetchItems(client, chunk.map((entry) => entry.spec.key));
  const pending: Pending[] = [];
  for (const entry of chunk) {
    const { index, spec } = entry;
    const data = items.get(spec.key);
    if (!data) {
      results[index] = errorResult(spec.key, "NOT_FOUND", "No item with this key in the library.");
      continue;
    }
    try {
      const { changes, payload } = diffItem(spec, data);
      // Diff before the conflict check: an item that already holds the
      // entry's values — saved by an earlier run whose answer was lost, or
      // set to the same values by someone else — has nothing to overwrite.
      const conflict = changes.length > 0 ? conflictWith(entry, data) : undefined;
      if (changes.length === 0) {
        results[index] = { key: spec.key, status: "unchanged", ...describe(data) };
      } else if (conflict) {
        results[index] = errorResult(spec.key, "VERSION_CONFLICT", conflict, data);
      } else if (!apply) {
        results[index] = { key: spec.key, status: "would-change", ...describe(data), changes };
      } else {
        pending.push({ index, spec, data, changes, payload });
      }
    } catch (error) {
      if (!(error instanceof InvalidFieldError)) throw error;
      results[index] = errorResult(spec.key, "INVALID_FIELD", error.message, data);
    }
  }
  if (pending.length === 0) return;

  let response;
  try {
    response = await client.request({
      method: "POST",
      url: client.url("items"),
      body: JSON.stringify(pending.map((entry) => entry.payload)),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    for (const entry of pending) {
      results[entry.index] = errorResult(
        entry.spec.key,
        "REQUEST_FAILED",
        `The write got no answer (${reason}), so it may or may not have been saved. Run the dry run again to see what is left.`,
        entry.data,
      );
    }
    return;
  }
  if (response.status >= 400) {
    // A 4xx is Zotero refusing the request. A 5xx can come from a gateway
    // after Zotero saved the batch, so it proves nothing either way.
    const detail = `(${response.status}): ${response.text.trim().slice(0, 300)}`;
    const message =
      response.status >= 500
        ? `Zotero answered with a server error ${detail}. The write may or may not have been saved; run the dry run again to see what is left.`
        : `Zotero refused the write ${detail}`;
    for (const entry of pending) {
      results[entry.index] = errorResult(entry.spec.key, "REQUEST_FAILED", message, entry.data);
    }
    return;
  }

  let answer: WriteResponse;
  try {
    answer = JSON.parse(response.text) as WriteResponse;
  } catch {
    for (const entry of pending) {
      results[entry.index] = errorResult(
        entry.spec.key,
        "REQUEST_FAILED",
        `Zotero answered ${response.status} but the answer is not JSON, so the write may or may not have been saved. Run the dry run again to see what is left.`,
        entry.data,
      );
    }
    return;
  }
  const conflicted: ChunkEntry[] = [];
  pending.forEach((entry, position) => {
    const slot = String(position);
    const failed = answer.failed?.[slot];
    const written = answer.successful?.[slot] as { version?: unknown } | undefined;
    if (written !== undefined) {
      results[entry.index] = {
        key: entry.spec.key,
        status: "changed",
        ...describe(entry.data),
        ...(typeof written.version === "number" ? { version: written.version } : {}),
        changes: entry.changes,
      };
    } else if (answer.unchanged?.[slot] !== undefined) {
      results[entry.index] = { key: entry.spec.key, status: "unchanged", ...describe(entry.data) };
    } else if (failed?.code === 412 && !isRetry) {
      // Fetched again even when pinned: the 412 may be this very write,
      // saved on an attempt whose answer was lost and then resent. The
      // re-fetch finds the values in place (unchanged) or reports the
      // conflict; a pinned entry is never written over a newer version.
      conflicted.push({ index: entry.index, spec: entry.spec, expected: snapshot(entry.spec, entry.data) });
    } else if (failed?.code === 412) {
      results[entry.index] = errorResult(
        entry.spec.key,
        "VERSION_CONFLICT",
        "The item changed again while it was being written; something else is editing the library (a Zotero sync?). Try again later.",
        entry.data,
      );
    } else {
      results[entry.index] = errorResult(
        entry.spec.key,
        "WRITE_FAILED",
        failed ? `Zotero refused the change (${failed.code ?? "?"}): ${failed.message ?? "no message"}` : "Zotero did not report this object.",
        entry.data,
      );
    }
  });
  if (conflicted.length > 0) await processChunk(client, conflicted, results, apply, true);
}

function summarize(results: EditResult[], applied: boolean): Record<string, number> {
  const count = (status: EditStatus): number => results.filter((result) => result.status === status).length;
  return applied
    ? { changed: count("changed"), unchanged: count("unchanged"), errors: count("error") }
    : { wouldChange: count("would-change"), unchanged: count("unchanged"), errors: count("error") };
}

export async function runEdit(
  source: string,
  options: { apply: boolean },
  overrides: ConfigOverrides = {},
  fetchImpl: FetchLike = fetch,
  sleep?: (ms: number) => Promise<void>,
): Promise<EditOutcome> {
  const bundle = await readJsonInput(source);
  const config = resolveConfig(overrides);
  const credentials = options.apply ? getWriteConfig(config) : getReadConfig(config);
  const client = new ZoteroClient(credentials, fetchImpl, sleep);

  const results: EditResult[] = new Array(bundle.items.length);
  const specs: ChunkEntry[] = [];
  const seen = new Set<string>();
  bundle.items.forEach((raw, index) => {
    const rawKey = isPlainObject(raw) && typeof raw.key === "string" ? raw.key : "";
    try {
      const spec = parseEditEntry(raw);
      if (seen.has(spec.key)) {
        throw new EditInputError("The same key appears earlier in the input; merge its edits into one entry.");
      }
      seen.add(spec.key);
      specs.push({ index, spec });
    } catch (error) {
      if (!(error instanceof EditInputError)) throw error;
      results[index] = errorResult(rawKey, "INVALID_INPUT", error.message);
    }
  });

  for (let start = 0; start < specs.length; start += CHUNK_SIZE) {
    const chunk = specs.slice(start, start + CHUNK_SIZE);
    try {
      await processChunk(client, chunk, results, options.apply);
    } catch (error) {
      // A failed fetch (or an unreadable answer) loses this chunk only:
      // earlier chunks keep their results and later chunks still run.
      const reason = error instanceof Error ? error.message : String(error);
      for (const { index, spec } of chunk) {
        results[index] ??= errorResult(spec.key, "REQUEST_FAILED", reason);
      }
    }
  }

  return { applied: options.apply, summary: summarize(results, options.apply), results };
}
