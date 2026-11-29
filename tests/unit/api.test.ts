import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runApi } from "../../src/api.js";
import { libraryBaseUrl, resolveLibraryUrl, ZoteroApiError, ZoteroClient } from "../../src/zotero-http.js";

const overrides = { zoteroLibraryId: "123456", zoteroLibraryType: "user", zoteroApiKey: "secret" };
const BASE = "https://api.zotero.org/users/123456";
const credentials = { apiKey: "secret", libraryId: "123456", libraryType: "user" as const };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

test("api GET adds the key and API version and never returns the key", async () => {
  let seen: Headers | undefined;
  const result = await runApi({ method: "get", path: "items/ABCD1234" }, overrides, async (input, init) => {
    assert.equal(String(input), `${BASE}/items/ABCD1234`);
    seen = new Headers(init?.headers);
    return json({ key: "ABCD1234", data: { title: "T" } }, 200, { "Last-Modified-Version": "42", "X-Other": "1" });
  });
  assert.equal(seen?.get("Zotero-API-Key"), "secret");
  assert.equal(seen?.get("Zotero-API-Version"), "3");
  assert.deepEqual(result, { status: 200, headers: { "Last-Modified-Version": "42" }, body: { key: "ABCD1234", data: { title: "T" } } });
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test("paths that leave the library are refused", () => {
  for (const path of [
    "/keys/current",
    "https://api.zotero.org/keys/current",
    "//evil.example/items",
    "items/../../keys/current",
    "%2e%2e/%2e%2e/keys/current",
    "..",
    "",
    "keys/current",
    "Keys/current",
    "k%65ys/current",
    "items/../keys/current",
  ]) {
    assert.throws(() => resolveLibraryUrl(credentials, path), ZoteroApiError, path);
  }
  assert.equal(resolveLibraryUrl(credentials, "tags?tag=Edited by Zotagent"), `${BASE}/tags?tag=Edited%20by%20Zotagent`);
  assert.equal(
    resolveLibraryUrl({ ...credentials, libraryType: "group" }, "collections"),
    "https://api.zotero.org/groups/123456/collections",
  );
});

test("a library ID that is not a number is refused before any URL is built", () => {
  for (const libraryId of ["..", "1/../2", "abc", "", " 123"]) {
    assert.throws(() => libraryBaseUrl({ libraryId, libraryType: "user" }), /numeric ID/, libraryId);
    assert.throws(() => resolveLibraryUrl({ ...credentials, libraryId }, "users/1/keys/current"), /numeric ID/, libraryId);
  }
});

test("api returns a redirect instead of following it with the key", async () => {
  let redirect: RequestRedirect | undefined;
  const result = await runApi({ method: "GET", path: "items/ABCD1234/file" }, overrides, async (_input, init) => {
    redirect = init?.redirect;
    return new Response(null, { status: 302, headers: { Location: "https://storage.example/file?sig=1" } });
  });
  assert.equal(redirect, "manual");
  assert.deepEqual(result, { status: 302, headers: { Location: "https://storage.example/file?sig=1" }, body: null });
});

test("api returns text bodies as text", async () => {
  const result = await runApi({ method: "GET", path: "items/top?format=keys" }, overrides, async () =>
    new Response("K1\nK2\n", { status: 200, headers: { "Content-Type": "text/plain" } }),
  );
  assert.equal(result.body, "K1\nK2\n");
});

test("api fails on a 4xx with the status, headers, and body in details", async () => {
  await assert.rejects(
    runApi(
      { method: "DELETE", path: "items/ABCD1234" },
      overrides,
      async () => new Response("If-Unmodified-Since-Version not provided", { status: 428 }),
    ),
    (error: unknown) => {
      assert.ok(error instanceof ZoteroApiError);
      assert.equal(error.code, "ZOTERO_API_ERROR");
      assert.match(error.message, /^Zotero answered 428: If-Unmodified-Since-Version not provided/);
      assert.deepEqual(error.details, { status: 428, headers: {}, body: "If-Unmodified-Since-Version not provided" });
      return true;
    },
  );
});

test("api sends a JSON body and the extra headers given", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zotagent-api-"));
  const file = join(dir, "body.json");
  writeFileSync(file, '{"volume":"2"}');
  let request: { method?: string; body?: unknown; headers: Headers } | undefined;
  await runApi(
    { method: "PATCH", path: "items/ABCD1234", data: `@${file}`, headers: ["If-Unmodified-Since-Version: 12"] },
    overrides,
    async (_input, init) => {
      request = { method: init?.method, body: init?.body, headers: new Headers(init?.headers) };
      return new Response(null, { status: 204 });
    },
  );
  assert.equal(request?.method, "PATCH");
  assert.equal(request?.body, '{"volume":"2"}');
  assert.equal(request?.headers.get("If-Unmodified-Since-Version"), "12");
  assert.equal(request?.headers.get("Content-Type"), "application/json");
});

test("api checks the body and headers before sending anything", async () => {
  const neverCalled: typeof fetch = async () => {
    throw new Error("no request expected");
  };
  const cases: Array<[Parameters<typeof runApi>[0], RegExp]> = [
    [{ method: "POST", path: "items" }, /needs a JSON body/],
    [{ method: "GET", path: "items", data: "{}" }, /GET takes no --data/],
    [{ method: "PATCH", path: "items/ABCD1234", data: "{not json" }, /not valid JSON/],
    [{ method: "PATCH", path: "items/ABCD1234", data: "@/no/such/file.json" }, /Cannot read --data file/],
    [{ method: "GET", path: "items", headers: ["Zotero-API-Key: other"] }, /cannot set Zotero-API-Key/],
    [{ method: "GET", path: "items", headers: ["no colon"] }, /Name: value/],
    [{ method: "POST", path: "items", data: "[]", all: true }, /--all only works with GET/],
    [{ method: "FETCH", path: "items" }, /Unsupported method/],
  ];
  for (const [input, message] of cases) {
    await assert.rejects(runApi(input, overrides, neverCalled), (error: unknown) => {
      assert.ok(error instanceof ZoteroApiError, String(error));
      assert.equal(error.code, "INVALID_ARGUMENT");
      assert.match(error.message, message);
      return true;
    });
  }
});

test("api POST carries one write token across its own retries, and keeps a given one", async () => {
  const tokens: Array<string | null> = [];
  await runApi({ method: "POST", path: "items", data: "[{}]" }, overrides, async (_input, init) => {
    tokens.push(new Headers(init?.headers).get("Zotero-Write-Token"));
    return tokens.length === 1
      ? new Response("busy", { status: 503, headers: { "Retry-After": "0" } })
      : json({ successful: { "0": {} } });
  }, async () => {});
  assert.equal(tokens.length, 2);
  assert.match(tokens[0] ?? "", /^[0-9a-f]{32}$/u);
  assert.equal(tokens[1], tokens[0]);

  let given: string | null = null;
  await runApi(
    { method: "POST", path: "items", data: "[{}]", headers: ["zotero-write-token: mytoken123"] },
    overrides,
    async (_input, init) => {
      given = new Headers(init?.headers).get("Zotero-Write-Token");
      return json({ successful: { "0": {} } });
    },
  );
  assert.equal(given, "mytoken123");

  let patchToken: string | null = "unset";
  await runApi({ method: "PATCH", path: "items/ABCD1234", data: "{}" }, overrides, async (_input, init) => {
    patchToken = new Headers(init?.headers).get("Zotero-Write-Token");
    return new Response(null, { status: 204 });
  });
  assert.equal(patchToken, null);
});

test("a write with no answer, or a 5xx, may have been applied; a read just failed", async () => {
  const timeout: typeof fetch = async () => {
    throw new Error("Request timed out after 30000ms");
  };
  await assert.rejects(runApi({ method: "PATCH", path: "items/ABCD1234", data: "{}" }, overrides, timeout), (error: unknown) => {
    assert.ok(error instanceof ZoteroApiError);
    assert.equal(error.code, "REQUEST_FAILED");
    assert.match(error.message, /The PATCH got no answer \(Request timed out after 30000ms\)\. It may or may not have been applied/);
    return true;
  });
  await assert.rejects(runApi({ method: "GET", path: "items" }, overrides, timeout), (error: unknown) => {
    assert.ok(error instanceof ZoteroApiError);
    assert.equal(error.message, "The request got no answer (Request timed out after 30000ms).");
    return true;
  });
  await assert.rejects(
    runApi({ method: "DELETE", path: "items/ABCD1234" }, overrides, async () => new Response("bad gateway", { status: 502 })),
    /Zotero answered 502: bad gateway\. It may or may not have been applied/,
  );
});

test("api warns when a multi-object write reports failed objects", async () => {
  const result = await runApi({ method: "POST", path: "items", data: "[{}]" }, overrides, async () =>
    json({ successful: {}, unchanged: {}, failed: { "0": { code: 400, message: "bad" } } }),
  );
  assert.deepEqual(result.warnings, ["1 object(s) in this write failed; see body.failed."]);
});

test("api --all follows the next links and concatenates the pages", async () => {
  const urls: string[] = [];
  const result = await runApi({ method: "GET", path: "items?limit=2", all: true }, overrides, async (input) => {
    const url = String(input);
    urls.push(url);
    if (url === `${BASE}/items?limit=2`) {
      return json([1, 2], 200, { "Total-Results": "5", Link: `<${BASE}/items?limit=2&start=2>; rel="next", <${BASE}/items?limit=2&start=4>; rel="last"` });
    }
    if (url === `${BASE}/items?limit=2&start=2`) {
      return json([3, 4], 200, { Link: `<${BASE}/items?limit=2&start=4>; rel="next"` });
    }
    return json([5]);
  });
  assert.deepEqual(result.body, [1, 2, 3, 4, 5]);
  assert.equal(result.pages, 3);
  assert.deepEqual(result.headers, { "Total-Results": "5" });
  assert.equal(urls.length, 3);
});

test("api --all asks for 100 rows a page unless the path sets limit", async () => {
  for (const [path, expected] of [
    ["tags", `${BASE}/tags?limit=100`],
    ["items/top?tag=Edited by Zotagent", `${BASE}/items/top?tag=Edited%20by%20Zotagent&limit=100`],
    ["items?limit=7", `${BASE}/items?limit=7`],
  ]) {
    const urls: string[] = [];
    await runApi({ method: "GET", path, all: true }, overrides, async (input) => {
      urls.push(String(input));
      return json([]);
    });
    assert.deepEqual(urls, [expected], path);
  }
});

test("api --all warns when the library changes while paging", async () => {
  const result = await runApi({ method: "GET", path: "items?limit=2", all: true }, overrides, async (input) => {
    if (String(input) === `${BASE}/items?limit=2`) {
      return json([1, 2], 200, {
        "Total-Results": "4",
        "Last-Modified-Version": "50",
        Link: `<${BASE}/items?limit=2&start=2>; rel="next"`,
      });
    }
    return json([2], 200, { "Last-Modified-Version": "51" });
  });
  assert.deepEqual(result.warnings, [
    "The library changed while paging (version 50 → 51), so rows may be missing or repeated. Run the request again.",
  ]);
});

test("api --all trusts the rows over Total-Results when the version holds", async () => {
  // Zotero's tags endpoint reports fewer Total-Results than the rows it pages out.
  const result = await runApi({ method: "GET", path: "tags?limit=2", all: true }, overrides, async (input) =>
    String(input) === `${BASE}/tags?limit=2`
      ? json([1, 2], 200, { "Total-Results": "2", "Last-Modified-Version": "50", Link: `<${BASE}/tags?limit=2&start=2>; rel="next"` })
      : json([3], 200, { "Last-Modified-Version": "50" }),
  );
  assert.deepEqual(result.body, [1, 2, 3]);
  assert.equal(result.warnings, undefined);
});

test("api --all refuses a next link outside the library or into its keys route", async () => {
  for (const next of ["https://evil.example/items?start=1", `${BASE}/keys/current`, `${BASE}/K%65ys/current`]) {
    let calls = 0;
    await assert.rejects(
      runApi({ method: "GET", path: "items", all: true }, overrides, async () => {
        calls += 1;
        return json([1], 200, { Link: `<${next}>; rel="next"` });
      }),
      /outside the library/,
      next,
    );
    assert.equal(calls, 1, next);
  }
});

test("the client retries a 429 after Retry-After and waits out Backoff", async () => {
  const sleeps: number[] = [];
  let calls = 0;
  let clock = 0;
  const client = new ZoteroClient(
    credentials,
    async () => {
      calls += 1;
      if (calls === 1) return new Response("slow down", { status: 429, headers: { "Retry-After": "3" } });
      return new Response("[]", { status: 200, headers: { Backoff: "5" } });
    },
    async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    () => clock,
  );
  const first = await client.request({ method: "GET", url: `${BASE}/items` });
  assert.equal(first.status, 200);
  assert.deepEqual(sleeps, [3000]);
  await client.request({ method: "GET", url: `${BASE}/items` });
  assert.deepEqual(sleeps, [3000, 5000]);
});

test("the client sends the key only to the library and lets a header replace a default", async () => {
  let sent: Headers | undefined;
  const client = new ZoteroClient(credentials, async (_input, init) => {
    sent = new Headers(init?.headers);
    return json([]);
  });
  await client.request({ method: "GET", url: `${BASE}/items`, headers: { "zotero-api-version": "2" } });
  assert.equal(sent?.get("Zotero-API-Version"), "2");
  assert.equal(sent?.get("Zotero-API-Key"), "secret");

  for (const url of ["https://evil.example/items", `${BASE}/keys/current`, "https://api.zotero.org/users/999/items"]) {
    await assert.rejects(client.request({ method: "GET", url }), /Refusing to send the API key/, url);
  }
});

test("the client returns a 429 it cannot wait out, and does not retry a network error", async () => {
  for (const retryAfter of ["120", "Wed, 21 Oct 2026 07:28:00 GMT"]) {
    let calls = 0;
    const client = new ZoteroClient(credentials, async () => {
      calls += 1;
      return new Response("slow down", { status: 429, headers: { "Retry-After": retryAfter } });
    }, async () => {
      throw new Error("no wait expected");
    });
    assert.equal((await client.request({ method: "GET", url: `${BASE}/items` })).status, 429, retryAfter);
    assert.equal(calls, 1, retryAfter);
  }

  let calls = 0;
  const flaky = new ZoteroClient(credentials, async () => {
    calls += 1;
    throw new Error("socket hang up");
  });
  await assert.rejects(flaky.request({ method: "POST", url: `${BASE}/items`, body: "[]" }), /socket hang up/);
  assert.equal(calls, 1);
});

test("the client caps a Backoff wait at 60 seconds", async () => {
  const sleeps: number[] = [];
  const client = new ZoteroClient(
    credentials,
    async () => new Response("[]", { status: 200, headers: { Backoff: "3600" } }),
    async (ms) => {
      sleeps.push(ms);
    },
    () => 0,
  );
  await client.request({ method: "GET", url: `${BASE}/items` });
  await client.request({ method: "GET", url: `${BASE}/items` });
  assert.deepEqual(sleeps, [60_000]);
});

test("the client gives up on a 429 after two retries", async () => {
  let calls = 0;
  const client = new ZoteroClient(
    credentials,
    async () => {
      calls += 1;
      return new Response("slow down", { status: 429, headers: { "Retry-After": "1" } });
    },
    async () => {},
  );
  const response = await client.request({ method: "GET", url: `${BASE}/items` });
  assert.equal(response.status, 429);
  assert.equal(calls, 3);
});
