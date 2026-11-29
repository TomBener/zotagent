import { fetchWithTimeout, type FetchLike } from "./http.js";
import type { AppConfig, ZoteroLibraryType } from "./types.js";

// The Zotero Web API surface: credential resolution, URL and header
// construction, the request client behind `api` and `edit`, and top-level
// item-key resolution by tag / collection. Every reader and writer of
// api.zotero.org goes through this module.

export const ZOTERO_REQUEST_TIMEOUT_MS = 30000;

export interface ZoteroCredentials {
  apiKey: string;
  libraryId: string;
  libraryType: ZoteroLibraryType;
}

export function getReadConfig(config: AppConfig): ZoteroCredentials {
  if (!config.zoteroLibraryId || !config.zoteroApiKey || !config.zoteroLibraryType) {
    throw new Error(
      "Missing Zotero read config. Set zoteroLibraryId, zoteroLibraryType, and zoteroApiKey in ~/.zotagent/config.json or ZOTAGENT_ZOTERO_* environment variables.",
    );
  }
  return {
    apiKey: config.zoteroApiKey,
    libraryId: config.zoteroLibraryId,
    libraryType: config.zoteroLibraryType,
  };
}

export function getWriteConfig(config: AppConfig): ZoteroCredentials {
  if (!config.zoteroLibraryId || !config.zoteroApiKey || !config.zoteroLibraryType) {
    throw new Error(
      "Missing Zotero write config. Set zoteroLibraryId, zoteroLibraryType, and zoteroApiKey in ~/.zotagent/config.json or ZOTAGENT_ZOTERO_* environment variables.",
    );
  }
  return {
    apiKey: config.zoteroApiKey,
    libraryId: config.zoteroLibraryId,
    libraryType: config.zoteroLibraryType,
  };
}

/** Zotero user and group IDs are numbers. Anything else (`..`, say) would
 *  let the library prefix itself point somewhere else. */
const LIBRARY_ID_PATTERN = /^\d+$/u;

export function libraryBaseUrl(config: Pick<ZoteroCredentials, "libraryId" | "libraryType">): string {
  if (!LIBRARY_ID_PATTERN.test(config.libraryId)) {
    throw new Error(
      `zoteroLibraryId must be the numeric ID of the user or group library. Got: ${JSON.stringify(config.libraryId)}`,
    );
  }
  const prefix = config.libraryType === "group" ? "groups" : "users";
  return `https://api.zotero.org/${prefix}/${config.libraryId}`;
}

/** Standard JSON headers for the Zotero Web API (v3). */
export function zoteroJsonHeaders(apiKey?: string, extra: Record<string, string> = {}): HeadersInit {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    "Zotero-API-Version": "3",
    ...(apiKey ? { "Zotero-API-Key": apiKey } : {}),
    ...extra,
  };
}

/** A Zotero Web API failure the CLI reports as-is: `code` becomes the error
 *  envelope's code, `details` (status, headers, body) its details. */
export class ZoteroApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "ZoteroApiError";
  }
}

const ZOTERO_API_ORIGIN = "https://api.zotero.org";

/**
 * Resolve an agent-supplied path (`items/ABCD1234`, `tags?tag=foo`) against
 * the configured library. Anything that would leave the library prefix — an
 * absolute URL, a leading slash, `..` segments — is refused, and so is the
 * library's own `keys/…` route, which answers with the API key itself (and
 * whose DELETE revokes it). The key thus never reaches another host or the
 * output.
 */
export function resolveLibraryUrl(
  config: Pick<ZoteroCredentials, "libraryId" | "libraryType">,
  path: string,
): string {
  const trimmed = path.trim();
  const base = `${libraryBaseUrl(config)}/`;
  const refuse = (): never => {
    throw new ZoteroApiError(
      "INVALID_ARGUMENT",
      `The path ${JSON.stringify(path)} is not inside the configured library. Give a path relative to it, ` +
        "such as items/ABCD1234, items?itemKey=K1,K2, or tags?tag=foo — no leading slash, no full URL.",
    );
  };
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) {
    return refuse();
  }
  // A URL fragment never reaches the server: everything after a bare `#`
  // would silently drop out of the query (tag=#x became the whole library).
  if (trimmed.includes("#")) {
    throw new ZoteroApiError(
      "INVALID_ARGUMENT",
      `The path ${JSON.stringify(path)} holds a bare #, which would cut the query short. Write # in a value as %23.`,
    );
  }
  const url = new URL(trimmed, base).toString();
  const verdict = classifyLibraryUrl(config, url);
  if (verdict === "keys") {
    throw new ZoteroApiError(
      "INVALID_ARGUMENT",
      "zotagent api does not reach the keys route: it would print the API key or revoke it.",
    );
  }
  return verdict === "ok" ? url : refuse();
}

/** True when `url` may carry the key: an api.zotero.org URL under the
 *  configured library, outside its keys route. */
export function isLibraryUrl(config: Pick<ZoteroCredentials, "libraryId" | "libraryType">, url: string): boolean {
  return classifyLibraryUrl(config, url) === "ok";
}

function classifyLibraryUrl(
  config: Pick<ZoteroCredentials, "libraryId" | "libraryType">,
  url: string,
): "ok" | "outside" | "keys" {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "outside";
  }
  const basePath = new URL(`${libraryBaseUrl(config)}/`).pathname;
  if (parsed.origin !== ZOTERO_API_ORIGIN || !parsed.pathname.startsWith(basePath)) return "outside";
  const firstSegment = parsed.pathname
    .slice(basePath.length)
    .split("/")
    .find((segment) => segment.length > 0);
  try {
    return decodeURIComponent(firstSegment ?? "").toLowerCase() === "keys" ? "keys" : "ok";
  } catch {
    return "outside";
  }
}

export interface ZoteroResponse {
  status: number;
  headers: Headers;
  text: string;
}

export interface ZoteroRequest {
  method: string;
  /** Absolute api.zotero.org URL, already scoped to the library. */
  url: string;
  headers?: Record<string, string>;
  body?: string;
}

const RETRYABLE_STATUSES = new Set([429, 503]);
const MAX_RETRIES = 2;
/** Longest wait the client takes: a Backoff is capped at it, and a 429 /
 *  503 whose Retry-After exceeds it is returned instead of retried. */
const MAX_WAIT_SECONDS = 60;

function parseSeconds(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value.trim());
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One Web API session: adds the key and API version to every request, waits
 * out a `Backoff` header before the next request, and retries a 429 / 503
 * that carries `Retry-After` (up to twice, each wait capped). Zotero normally
 * has not processed a request it answers that way; when a gateway 503
 * follows a saved write, the resend meets a newer version (edit) or a spent
 * write token (api POST) instead of applying it twice.
 */
export class ZoteroClient {
  private notBefore = 0;

  private readonly apiKey: string;

  constructor(
    readonly credentials: ZoteroCredentials,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep,
    private readonly now: () => number = Date.now,
  ) {
    // fetch strips whitespace around a header value, so a key with a
    // trailing newline works; one with a control character or non-ASCII
    // inside makes Headers.set throw with the key in its message. Checked
    // here — only api and edit build a client — and refused without the
    // value. (sync reads the same config and treats a throw from
    // getReadConfig as "no credentials", so the check must not live there.)
    this.apiKey = credentials.apiKey.trim();
    if (!/^[\x21-\x7e]+$/u.test(this.apiKey)) {
      throw new ZoteroApiError(
        "INVALID_ARGUMENT",
        "zoteroApiKey holds a space, a control character, or a non-ASCII character, which a request header cannot carry. Copy the key again from zotero.org/settings/keys.",
      );
    }
  }

  url(path: string): string {
    return resolveLibraryUrl(this.credentials, path);
  }

  async request(request: ZoteroRequest): Promise<ZoteroResponse> {
    // The key goes only to the library, whoever built the URL.
    if (!isLibraryUrl(this.credentials, request.url)) {
      throw new ZoteroApiError("INVALID_ARGUMENT", `Refusing to send the API key outside the library: ${request.url}`);
    }
    // Headers match names case-insensitively, so a caller's
    // "zotero-api-version" replaces the default instead of joining it, and
    // the key, set last, cannot be overridden.
    const headers = new Headers({ "Zotero-API-Version": "3" });
    if (request.body !== undefined) headers.set("Content-Type", "application/json");
    for (const [name, value] of Object.entries(request.headers ?? {})) headers.set(name, value);
    headers.set("Zotero-API-Key", this.apiKey);
    for (let attempt = 0; ; attempt++) {
      const wait = this.notBefore - this.now();
      if (wait > 0) await this.sleep(wait);
      const response = await fetchWithTimeout(
        this.fetchImpl,
        request.url,
        {
          method: request.method,
          headers,
          ...(request.body !== undefined ? { body: request.body } : {}),
          // A redirect (items/<key>/file → the storage host) is returned, not
          // followed: fetch would resend Zotero-API-Key to the new host.
          redirect: "manual",
        },
        ZOTERO_REQUEST_TIMEOUT_MS,
      );
      const backoff = parseSeconds(response.headers.get("Backoff"));
      if (backoff !== undefined) {
        this.notBefore = this.now() + Math.min(backoff, MAX_WAIT_SECONDS) * 1000;
      }
      if (RETRYABLE_STATUSES.has(response.status) && attempt < MAX_RETRIES) {
        const retryAfter = parseSeconds(response.headers.get("Retry-After"));
        if (retryAfter !== undefined && retryAfter <= MAX_WAIT_SECONDS) {
          await this.sleep(retryAfter * 1000);
          continue;
        }
      }
      return { status: response.status, headers: response.headers, text: await response.text() };
    }
  }
}

export function normalizeTagFilters(tags: string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0))];
}

const COLLECTION_KEY_PATTERN = /^[A-Z0-9]{8}$/u;

export function normalizeCollectionFilters(keys: string[]): string[] {
  return [...new Set(keys.map((key) => key.trim()).filter((key) => key.length > 0))];
}

export function isValidCollectionKey(key: string): boolean {
  return COLLECTION_KEY_PATTERN.test(key);
}

export class ZoteroLookupError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ZoteroLookupError";
  }
}

// Zotero v3 returns the full key list for `format=keys` in a single
// newline-delimited response — `limit`/`start` are ignored for this format
// (https://www.zotero.org/support/dev/web_api/v3/basics). We still verify
// `Total-Results` against the parsed line count so a future API change that
// silently truncates would surface as an error instead of dropped items.
export async function fetchTopLevelItemKeysByTags(
  tags: string[],
  readConfig: ZoteroCredentials,
  fetchImpl: FetchLike = fetch,
): Promise<string[]> {
  const normalizedTags = normalizeTagFilters(tags);
  if (normalizedTags.length === 0) return [];

  const params = new URLSearchParams({ format: "keys" });
  for (const tag of normalizedTags) {
    params.append("tag", tag);
  }

  const url = `${libraryBaseUrl(readConfig)}/items/top?${params.toString()}`;
  const response = await fetchWithTimeout(fetchImpl, url, {
    headers: {
      Accept: "text/plain",
      "Zotero-API-Version": "3",
      "Zotero-API-Key": readConfig.apiKey,
    },
  }, ZOTERO_REQUEST_TIMEOUT_MS);
  const text = await response.text();
  if (!response.ok) {
    const detail = text.trim() || response.statusText;
    throw new Error(`Request failed (${response.status}) for ${url}: ${detail}`);
  }

  const itemKeys = text.split(/\s+/u).map((key) => key.trim()).filter((key) => key.length > 0);
  assertUnpaginatedKeys(response, itemKeys, url);
  return itemKeys;
}

export async function fetchTopLevelItemKeysByCollections(
  collectionKeys: string[],
  readConfig: ZoteroCredentials,
  fetchImpl: FetchLike = fetch,
): Promise<string[]> {
  const normalizedKeys = normalizeCollectionFilters(collectionKeys);
  if (normalizedKeys.length === 0) return [];

  const aggregated: string[] = [];
  for (const collectionKey of normalizedKeys) {
    const url = `${libraryBaseUrl(readConfig)}/collections/${encodeURIComponent(collectionKey)}/items/top?format=keys`;
    const response = await fetchWithTimeout(fetchImpl, url, {
      headers: {
        Accept: "text/plain",
        "Zotero-API-Version": "3",
        "Zotero-API-Key": readConfig.apiKey,
      },
    }, ZOTERO_REQUEST_TIMEOUT_MS);
    const text = await response.text();
    if (!response.ok) {
      if (response.status === 404) {
        throw new ZoteroLookupError(
          "COLLECTION_NOT_FOUND",
          `Zotero collection ${collectionKey} not found (404). Verify the collection key: it is the 8-character key ` +
            "at the end of the collection's URL in the Zotero web library.",
        );
      }
      const detail = text.trim() || response.statusText;
      throw new Error(`Request failed (${response.status}) for ${url}: ${detail}`);
    }

    const itemKeys = text.split(/\s+/u).map((key) => key.trim()).filter((key) => key.length > 0);
    assertUnpaginatedKeys(response, itemKeys, url);
    aggregated.push(...itemKeys);
  }
  return [...new Set(aggregated)];
}

function assertUnpaginatedKeys(response: Response, itemKeys: string[], url: string): void {
  const totalHeader = response.headers.get("Total-Results");
  if (totalHeader === null) return;
  const total = Number.parseInt(totalHeader, 10);
  if (Number.isFinite(total) && total > itemKeys.length) {
    throw new Error(
      `Zotero returned ${itemKeys.length} of ${total} matching item keys for ${url}; ` +
        "format=keys was expected to be unpaginated. Refusing to silently drop matches.",
    );
  }
}

export interface ItemKeyFilter {
  itemKeys: string[];
  /** Why the filter matched nothing, when it did; empty otherwise. */
  warnings: string[];
}

const quoteList = (values: string[]): string => values.map((value) => `"${value}"`).join(", ");

/**
 * Resolve `--tag` / `--collection-key` filters to the top-level itemKeys that
 * satisfy BOTH (intersection when both are present). Returns undefined when
 * neither filter is given, so callers can distinguish "no filter" from
 * "filter matched nothing". A filter that matches nothing carries a warning:
 * Zotero answers a misspelled tag with an empty list, not an error, so without
 * one an agent reads "0 results" as "the library has nothing on this".
 */
export async function resolveItemKeyFilter(
  tags: string[] | undefined,
  collectionKeys: string[] | undefined,
  readConfig: ZoteroCredentials,
  fetchImpl: FetchLike = fetch,
): Promise<ItemKeyFilter | undefined> {
  const tagItemKeys = tags ? await fetchTopLevelItemKeysByTags(tags, readConfig, fetchImpl) : undefined;
  const collectionItemKeys = collectionKeys
    ? await fetchTopLevelItemKeysByCollections(collectionKeys, readConfig, fetchImpl)
    : undefined;
  if (tagItemKeys === undefined && collectionItemKeys === undefined) return undefined;

  const warnings: string[] = [];
  if (tagItemKeys !== undefined && tagItemKeys.length === 0) {
    const names = normalizeTagFilters(tags!);
    warnings.push(
      names.length === 1
        ? `No top-level item carries the tag ${quoteList(names)}. Check the spelling: Zotero matches tags exactly ` +
            "apart from case, and tags on attachments or notes do not count."
        : `No top-level item carries all of the tags ${quoteList(names)}; repeated --tag flags must all match. ` +
            "Check the spelling of each.",
    );
  }
  if (collectionItemKeys !== undefined && collectionItemKeys.length === 0) {
    const keys = normalizeCollectionFilters(collectionKeys!);
    warnings.push(
      `${keys.length === 1 ? "Collection" : "Collections"} ${quoteList(keys)} ` +
        `${keys.length === 1 ? "has" : "have"} no top-level items; items in subcollections are not included.`,
    );
  }
  let itemKeys: string[];
  if (tagItemKeys === undefined) itemKeys = collectionItemKeys!;
  else if (collectionItemKeys === undefined) itemKeys = tagItemKeys;
  else {
    const collectionSet = new Set(collectionItemKeys);
    itemKeys = tagItemKeys.filter((key) => collectionSet.has(key));
    if (itemKeys.length === 0 && warnings.length === 0) {
      warnings.push("The tag and collection filters each match items, but no top-level item matches both.");
    }
  }
  return { itemKeys, warnings };
}
