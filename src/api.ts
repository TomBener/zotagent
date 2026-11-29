import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { text as readStreamText } from "node:stream/consumers";

import { resolveConfig, type ConfigOverrides } from "./config.js";
import type { FetchLike } from "./http.js";
import {
  getReadConfig,
  getWriteConfig,
  ZoteroApiError,
  ZoteroClient,
  type ZoteroRequest,
  type ZoteroResponse,
} from "./zotero-http.js";

// `zotagent api`: a raw passthrough to the configured Zotero library. It
// exists so an agent never handles the API key — the key is added here and
// never printed — and so the request plumbing (library prefix, API version,
// Backoff / Retry-After) is written once instead of in every shell call.
// It adds no semantics of its own: the body goes out as given, and the
// response comes back as Zotero sent it.

export const API_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type ApiMethod = (typeof API_METHODS)[number];

const BODY_METHODS = new Set<ApiMethod>(["POST", "PUT", "PATCH"]);

/** Request headers the agent may not set: the key is the CLI's to add. */
const FORBIDDEN_HEADERS = new Set(["zotero-api-key", "authorization"]);

/** Response headers an agent needs to continue: versions for the next
 *  write's precondition, paging, rate-limit hints, and a redirect target
 *  (a file download), which the client returns instead of following. */
const REPORTED_HEADERS = ["Last-Modified-Version", "Total-Results", "Link", "Backoff", "Retry-After", "Location"];

/** Page size `--all` asks for when the path gives none: Zotero's maximum.
 *  Its default of 25 would quadruple the requests. */
const ALL_PAGE_SIZE = 100;
/** Most pages `--all` fetches: 1000 pages of 100 is far past any library. */
const MAX_PAGES = 1000;

export interface ApiRequestInput {
  method: string;
  path: string;
  /** `--data`: inline JSON, `@<file>`, or `-` for stdin. */
  data?: string;
  /** `--header` values, each `Name: value`. */
  headers?: string[];
  /** `--all`: follow `Link: rel="next"` and concatenate the pages. */
  all?: boolean;
}

export interface ApiResult {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  /** Pages fetched, when `--all` was given. */
  pages?: number;
  warnings?: string[];
}

function invalid(message: string): ZoteroApiError {
  return new ZoteroApiError("INVALID_ARGUMENT", message);
}

export function parseApiMethod(raw: string): ApiMethod {
  const method = raw.toUpperCase();
  if (!(API_METHODS as readonly string[]).includes(method)) {
    throw invalid(`Unsupported method ${JSON.stringify(raw)}. Use one of: ${API_METHODS.join(", ")}.`);
  }
  return method as ApiMethod;
}

export function parseHeaders(values: string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const value of values) {
    const colon = value.indexOf(":");
    const name = colon > 0 ? value.slice(0, colon).trim() : "";
    if (!name || /\s/u.test(name)) {
      throw invalid(`--header must look like "Name: value". Got: ${JSON.stringify(value)}`);
    }
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      throw invalid(`--header cannot set ${name}: zotagent adds the API key itself.`);
    }
    const headerValue = value.slice(colon + 1).trim();
    // Checked here, so a header fetch would reject fails as bad input rather
    // than as a request that "got no answer".
    try {
      new Headers().set(name, headerValue);
    } catch {
      throw invalid(`--header ${JSON.stringify(value)} is not a valid HTTP header (names are ASCII; values are Latin-1).`);
    }
    headers[name] = headerValue;
  }
  return headers;
}

async function readDataText(spec: string): Promise<string> {
  if (spec === "-") {
    if (process.stdin.isTTY) {
      throw invalid("--data - requires piped stdin (no terminal input).");
    }
    return await readStreamText(process.stdin);
  }
  if (spec.startsWith("@")) {
    const path = spec.slice(1);
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      throw invalid(`Cannot read --data file ${JSON.stringify(path)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return spec;
}

/** Read `--data` and check it is JSON; every Zotero write body is. */
export async function readApiBody(spec: string): Promise<string> {
  const text = await readDataText(spec);
  if (!text.trim()) throw invalid("--data is empty.");
  try {
    JSON.parse(text);
  } catch (error) {
    throw invalid(`--data is not valid JSON (${error instanceof Error ? error.message : String(error)}).`);
  }
  return text;
}

function reportedHeaders(response: ZoteroResponse): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of REPORTED_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return headers;
}

function parseBody(response: ZoteroResponse): unknown {
  if (!response.text) return null;
  const contentType = response.headers.get("Content-Type") ?? "";
  if (contentType.includes("json")) {
    try {
      return JSON.parse(response.text);
    } catch {
      return response.text;
    }
  }
  return response.text;
}

/** `url` with its `start` parameter replaced. Done on the raw query text:
 *  URLSearchParams would re-encode the rest of what the agent wrote. */
function withStart(url: string, start: number): string {
  const mark = url.indexOf("?");
  const base = mark < 0 ? url : url.slice(0, mark);
  const query = mark < 0 ? "" : url.slice(mark + 1);
  const kept = query.split("&").filter((part) => part !== "" && !part.startsWith("start="));
  return `${base}?${[...kept, `start=${start}`].join("&")}`;
}

const UNKNOWN_OUTCOME = "It may or may not have been applied: check with a GET before sending it again.";

function failure(method: ApiMethod, response: ZoteroResponse): ZoteroApiError {
  const body = parseBody(response);
  const detail = typeof body === "string" ? body.trim() : JSON.stringify(body);
  let head = `Zotero answered ${response.status}${detail ? `: ${detail.slice(0, 500)}` : ""}`;
  // The client resends a POST answered 429 / 503; if the first attempt was
  // in fact saved, the resend meets its own spent token.
  if (response.status === 412 && /write token already used/iu.test(detail)) {
    head = `${head.replace(/[.\s]*$/u, "")}. Zotero already applied a request with this write token, most likely an earlier attempt of this same POST; check with a GET`;
  }
  // A 5xx can come from a gateway after Zotero applied the write.
  const message =
    method !== "GET" && response.status >= 500
      ? `${head.replace(/[.\s]*$/u, "")}. ${UNKNOWN_OUTCOME}`
      : detail
        ? head
        : `${head}.`;
  return new ZoteroApiError("ZOTERO_API_ERROR", message, {
    status: response.status,
    headers: reportedHeaders(response),
    body,
  });
}

/** Send one request; a request that gets no answer is REQUEST_FAILED, and
 *  for a write the message says it may have been applied. */
async function send(client: ZoteroClient, request: ZoteroRequest & { method: ApiMethod }): Promise<ZoteroResponse> {
  try {
    return await client.request(request);
  } catch (error) {
    if (error instanceof ZoteroApiError) throw error; // refused before sending
    const reason = error instanceof Error ? error.message : String(error);
    throw new ZoteroApiError(
      "REQUEST_FAILED",
      request.method === "GET"
        ? `The request got no answer (${reason}).`
        : `The ${request.method} got no answer (${reason}). ${UNKNOWN_OUTCOME}`,
    );
  }
}

/** A multi-object write answers 200 even when some objects failed. */
function failedObjectWarning(body: unknown): string[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return [];
  const failed = (body as { failed?: unknown }).failed;
  if (typeof failed !== "object" || failed === null) return [];
  const count = Object.keys(failed).length;
  return count > 0 ? [`${count} object(s) in this write failed; see body.failed.`] : [];
}

export async function runApi(
  input: ApiRequestInput,
  overrides: ConfigOverrides = {},
  fetchImpl: FetchLike = fetch,
  sleep?: (ms: number) => Promise<void>,
): Promise<ApiResult> {
  const method = parseApiMethod(input.method);
  const headers = parseHeaders(input.headers ?? []);
  if (input.data !== undefined && !BODY_METHODS.has(method)) {
    throw invalid(`${method} takes no --data.`);
  }
  if (input.data === undefined && BODY_METHODS.has(method)) {
    throw invalid(`${method} needs a JSON body: pass --data '<json>', --data @<file>, or --data - for stdin.`);
  }
  if (input.all && method !== "GET") {
    throw invalid("--all only works with GET.");
  }

  const config = resolveConfig(overrides);
  const credentials = method === "GET" ? getReadConfig(config) : getWriteConfig(config);
  const client = new ZoteroClient(credentials, fetchImpl, sleep);
  let url = client.url(input.path);
  if (input.all) {
    // --all owns the page size: a limit Zotero cannot read (0, abc, a
    // repeat) falls back to 25 rows, which --all would take for the end.
    if (new URL(url).searchParams.has("limit")) {
      throw invalid("--all sets limit=100 itself; remove limit from the path.");
    }
    // Appended as text rather than through URLSearchParams, which would
    // re-encode the rest of the query the agent wrote.
    const mark = url.indexOf("?");
    url += `${mark < 0 ? "?" : mark === url.length - 1 ? "" : "&"}limit=${ALL_PAGE_SIZE}`;
  }
  const body = input.data !== undefined ? await readApiBody(input.data) : undefined;
  // A write token makes Zotero apply a POST at most once, so the client's
  // own 429 / 503 retries cannot create an item twice. An agent that wants
  // to resend a POST safely passes its own token and reuses it.
  if (method === "POST" && !Object.keys(headers).some((name) => name.toLowerCase() === "zotero-write-token")) {
    headers["Zotero-Write-Token"] = randomBytes(16).toString("hex");
  }

  const first = await send(client, { method, url, headers, ...(body !== undefined ? { body } : {}) });
  if (first.status >= 400) throw failure(method, first);
  const firstBody = parseBody(first);

  if (!input.all) {
    const warnings = failedObjectWarning(firstBody);
    return {
      status: first.status,
      headers: reportedHeaders(first),
      body: firstBody,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  if (!Array.isArray(firstBody)) {
    throw invalid("--all needs a response that is a JSON array (a multi-object GET such as items or collections).");
  }
  // Page by offset until a page comes back short. Zotero's Link header is
  // not enough: for tags it stops the next links at Total-Results, which
  // undercounts (13,003 reported, 14,797 rows on one library).
  const pageSize = ALL_PAGE_SIZE;
  let start = Number(new URL(url).searchParams.get("start")) || 0;
  const rows: unknown[] = [...firstBody];
  let pages = 1;
  let last = first;
  let lastSize = firstBody.length;
  while (lastSize >= pageSize) {
    if (pages >= MAX_PAGES) {
      throw new ZoteroApiError("ZOTERO_API_ERROR", `--all stopped after ${MAX_PAGES} pages; narrow the request.`);
    }
    start += lastSize;
    const next = withStart(url, start);
    last = await send(client, { method, url: next, headers });
    if (last.status >= 400) throw failure(method, last);
    const page = parseBody(last);
    if (!Array.isArray(page)) {
      throw new ZoteroApiError("ZOTERO_API_ERROR", `Page ${pages + 1} of ${next} is not a JSON array.`);
    }
    rows.push(...page);
    pages += 1;
    lastSize = page.length;
  }
  // The pages are already fetched; a Link header here would invite a repeat.
  const { Link: _followed, ...headersOut } = reportedHeaders(first);
  const warnings = pagingWarnings(first, last);
  return { status: first.status, headers: headersOut, body: rows, pages, ...(warnings.length > 0 ? { warnings } : {}) };
}

/** A write landing between two pages shifts the rows under the walk: some
 *  are skipped, others repeated, and nothing fails. The library version
 *  moving between the first and last page gives it away. (Total-Results
 *  does not: for tags, Zotero reports fewer than the rows it pages out.) */
function pagingWarnings(first: ZoteroResponse, last: ZoteroResponse): string[] {
  const before = first.headers.get("Last-Modified-Version");
  const after = last.headers.get("Last-Modified-Version");
  return before !== null && after !== null && before !== after
    ? [`The library changed while paging (version ${before} → ${after}), so rows may be missing or repeated. Run the request again.`]
    : [];
}
