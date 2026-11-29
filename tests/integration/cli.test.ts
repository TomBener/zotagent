import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { openKeywordIndex } from "../../src/keyword-db.js";
import { writeCatalogFile } from "../../src/state.js";
import type { AppConfig, AttachmentManifest, CatalogEntry, CatalogFile } from "../../src/types.js";
import { MANIFEST_EXT, writeManifestFile } from "../../src/utils.js";

const repoRoot = new URL("../..", import.meta.url);
const cliPath = new URL("../../src/cli.ts", import.meta.url).pathname;
const expectedVersion = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf-8"),
) as { version: string };

function runCli(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--import", "tsx", cliPath, ...args], {
    encoding: "utf-8",
    cwd: repoRoot.pathname,
    env,
  });

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function writeManifest(path: string, manifest: AttachmentManifest): void {
  mkdirSync(dirname(path), { recursive: true });
  writeManifestFile(path, manifest);
}

function createConfig(bibliographyJsonPath: string, attachmentsRoot: string, dataDir: string): AppConfig {
  return {
    bibliographyJsonPath,
    attachmentsRoot,
    dataDir,
    warnings: [],
  };
}

function readyEntry(
  docKey: string,
  itemKey: string,
  citationKey: string,
  title: string,
  filePath: string,
): CatalogEntry {
  return {
    docKey,
    itemKey,
    citationKey,
    title,
    authors: ["A"],
    filePath,
    fileExt: "pdf",
    exists: true,
    supported: true,
    extractStatus: "ready",
    size: 1,
    mtimeMs: 1,
    sourceHash: `${docKey}-hash`,
    lastIndexedAt: new Date().toISOString(),
  };
}

async function createIndexedFixture(): Promise<{
  root: string;
  bibliographyPath: string;
  attachmentsRoot: string;
  dataDir: string;
  docKey: string;
  filePath: string;
  manifestPath: string;
  citationKey: string;
}> {
  const root = mkdtempSync(join(tmpdir(), "zotagent-cli-indexed-"));
  const attachmentsRoot = join(root, "attachments");
  const dataDir = join(root, "data");
  const indexDir = join(dataDir, "index");
  const manifestsDir = join(dataDir, "manifests");
  const normalizedDir = join(dataDir, "normalized");
  const bibliographyPath = join(root, "bibliography.json");
  const docKey = "9".repeat(40);
  const filePath = join(attachmentsRoot, "paper.pdf");
  const manifestPath = join(manifestsDir, `${docKey}${MANIFEST_EXT}`);
  const normalizedPath = join(normalizedDir, `${docKey}.md`);
  const citationKey = "lee2024party";

  mkdirSync(attachmentsRoot, { recursive: true });
  mkdirSync(indexDir, { recursive: true });
  mkdirSync(manifestsDir, { recursive: true });
  mkdirSync(normalizedDir, { recursive: true });
  writeFileSync(bibliographyPath, "[]", "utf-8");
  writeFileSync(
    normalizedPath,
    [
      "The top leader is the company party secretary, dangwei shuji.",
      "",
      "Party organization shapes firm governance.",
      "",
      "To cite this article, please use the publisher PDF.",
      "",
      "Party organization shapes firm governance.",
      "",
      "Smith, J. (2022). Ageing in China. Journal of Ageing.",
    ].join("\n"),
    "utf-8",
  );

  writeManifest(manifestPath, {
    docKey,
    itemKey: "ITEM9000",
    citationKey,
    title: "Exact match",
    authors: ["A"],
    filePath,
    blocks: [
      {
        blockIndex: 0,
        blockType: "paragraph",
        sectionPath: ["Body"],
        text: "The top leader is the company party secretary, dangwei shuji.",
        charStart: 0,
        charEnd: 63,
        lineStart: 1,
        lineEnd: 1,
        isReferenceLike: false,
      },
      {
        blockIndex: 1,
        blockType: "paragraph",
        sectionPath: ["Body"],
        text: "Party organization shapes firm governance.",
        charStart: 65,
        charEnd: 106,
        lineStart: 3,
        lineEnd: 3,
        isReferenceLike: false,
      },
      {
        blockIndex: 2,
        blockType: "paragraph",
        sectionPath: ["Front Matter"],
        text: "To cite this article, please use the publisher PDF.",
        charStart: 108,
        charEnd: 161,
        lineStart: 5,
        lineEnd: 5,
        isReferenceLike: false,
      },
      {
        blockIndex: 3,
        blockType: "paragraph",
        sectionPath: ["Body"],
        text: "Party organization shapes firm governance.",
        charStart: 163,
        charEnd: 204,
        lineStart: 7,
        lineEnd: 7,
        isReferenceLike: false,
      },
      {
        blockIndex: 4,
        blockType: "paragraph",
        sectionPath: ["References"],
        text: "Smith, J. (2022). Ageing in China. Journal of Ageing.",
        charStart: 206,
        charEnd: 260,
        lineStart: 9,
        lineEnd: 9,
        isReferenceLike: true,
      },
    ],
  });

  const catalog: CatalogFile = {
    version: 1,
    generatedAt: new Date().toISOString(),
    entries: [readyEntry(docKey, "ITEM9000", citationKey, "Exact match", filePath)],
  };
  writeCatalogFile(join(indexDir, "catalog.json"), catalog);

  const keywordIndex = await openKeywordIndex(createConfig(bibliographyPath, attachmentsRoot, dataDir));
  try {
    await keywordIndex.rebuildIndex(catalog.entries);
  } finally {
    await keywordIndex.close();
  }

  return { root, bibliographyPath, attachmentsRoot, dataDir, docKey, filePath, manifestPath, citationKey };
}

async function createMultiIndexedFixture(): Promise<{
  bibliographyPath: string;
  attachmentsRoot: string;
  dataDir: string;
  citationKey: string;
  filePaths: string[];
}> {
  const root = mkdtempSync(join(tmpdir(), "zotagent-cli-multi-"));
  const attachmentsRoot = join(root, "attachments");
  const dataDir = join(root, "data");
  const indexDir = join(dataDir, "index");
  const manifestsDir = join(dataDir, "manifests");
  const bibliographyPath = join(root, "bibliography.json");
  const citationKey = "lee2024multi";
  const filePaths = [join(attachmentsRoot, "paper-one.pdf"), join(attachmentsRoot, "paper-two.pdf")];
  const docKeys = ["1".repeat(40), "2".repeat(40)];

  mkdirSync(attachmentsRoot, { recursive: true });
  mkdirSync(indexDir, { recursive: true });
  mkdirSync(manifestsDir, { recursive: true });
  writeFileSync(bibliographyPath, "[]", "utf-8");

  for (const [index, docKey] of docKeys.entries()) {
    const manifestPath = join(manifestsDir, `${docKey}${MANIFEST_EXT}`);
    writeManifest(manifestPath, {
      docKey,
      itemKey: "ITEMM000",
      citationKey,
      title: `Multi ${index + 1}`,
      authors: ["A"],
      filePath: filePaths[index]!,
      blocks: [
        {
          blockIndex: 0,
          blockType: "paragraph",
          sectionPath: ["Body"],
          text: `Unique paragraph ${index + 1}.`,
          charStart: 0,
          charEnd: 19,
          lineStart: 1,
          lineEnd: 1,
          isReferenceLike: false,
        },
      ],
    });
  }

  writeCatalogFile(join(indexDir, "catalog.json"), {
    version: 1,
    generatedAt: new Date().toISOString(),
    entries: docKeys.map((docKey, index) =>
      readyEntry(docKey, "ITEMM000", citationKey, `Multi ${index + 1}`, filePaths[index]!),
    ),
  });

  return { bibliographyPath, attachmentsRoot, dataDir, citationKey, filePaths };
}

test("help summarizes current commands and keeps config-only overrides out of the main listing", () => {
  const result = runCli(["help"]);

  assert.equal(result.status, 0);
  assert.match(result.stdout, /^zotagent — Zotero CLI for AI agents\./m);
  assert.match(result.stdout, /Usage: zotagent <command> \[flags\]/);

  // Command signatures grouped under section headings.
  assert.match(result.stdout, /^Index$/m);
  assert.match(
    result.stdout,
    /sync \[--attachments-root <path>\] \[--data-dir <path>\] \[--retry-errors\] \[--pdf-timeout-ms <n>\]/,
  );
  assert.match(result.stdout, /^\s+status$/m);
  assert.match(result.stdout, /^Add to Zotero$/m);
  assert.match(
    result.stdout,
    /add \[--doi <doi> \| --s2-paper-id <id> \| --from-url <url> \| --identifier <id> \| --json <file\|->\]/,
  );
  assert.match(result.stdout, /s2 "<text>" \[--limit <n>\] \[--offset <n>\] \[--year <y\|y1-y2>\]/);
  assert.match(result.stdout, /s2-refs <paper> \[--limit <n>\] \[--offset <n>\]/);
  assert.match(result.stdout, /s2-citations <paper> \[--limit <n>\] \[--offset <n>\]/);
  assert.match(result.stdout, /recent \[--limit <n>\] \[--sort added\|modified\]/);
  assert.match(result.stdout, /^Edit Zotero$/m);
  assert.match(result.stdout, /edit --json <file\|-> \[--apply\]/);
  assert.match(result.stdout, /api <METHOD> <path> \[--data <json\|@file\|->\] \[--header "Name: value"\] \[--all\]/);
  assert.match(result.stdout, /^Search$/m);
  assert.match(result.stdout, /search "<text>" \[--keyword \| --semantic\] \[--limit <n>\] \[--min-score <n>\] \[--tag <tag>\] \[--collection-key <key>\]/);
  assert.match(
    result.stdout,
    /search-in "<text>" --key <key> \[--limit <n>\]/,
  );
  assert.match(result.stdout, /metadata \["<text>"\] \[--limit <n>\] \[--field <field>\] \[--indexed\]/);
  assert.match(result.stdout, /\[--author <text>\] \[--year <text>\] \[--title <text>\] \[--journal <text>\] \[--publisher <text>\]/);
  assert.match(result.stdout, /\[--tag <tag>\] \[--collection-key <key>\]/);
  assert.match(
    result.stdout,
    /--collection-key <key>\s+Restrict keyword search to top-level items directly in this Zotero/,
  );
  assert.match(
    result.stdout,
    /--collection-key <key>\s+Filter by top-level items directly in this Zotero collection\./,
  );
  assert.match(result.stdout, /^Retrieval$/m);
  assert.match(
    result.stdout,
    /blocks --key <key> \[--offset-block <n>\] \[--limit-blocks <n>\]/,
  );
  assert.match(
    result.stdout,
    /fulltext --key <key> \[--clean\]/,
  );
  assert.match(
    result.stdout,
    /expand --key <key> --offset <n> \[--radius <n>\]/,
  );

  // Per-command flag descriptions live near their command, not in a global Options block.
  assert.doesNotMatch(result.stdout, /^Options:$/m);
  assert.match(result.stdout, /--retry-errors\s+Retry unchanged files that failed extraction earlier\./);
  assert.match(result.stdout, /--pdf-timeout-ms <n>\s+Override the OpenDataLoader timeout/);
  assert.match(result.stdout, /--pdf-batch-size <n>\s+Override the maximum number of PDFs per extraction batch\./);
  assert.match(result.stdout, /--doi <doi>\s+Import from DOI metadata when possible\./);
  assert.match(
    result.stdout,
    /--s2-paper-id <id>\s+Import a Semantic Scholar paper\. Accepts the same identifier/,
  );
  assert.match(result.stdout, /--collection-key <key>\s+Add the new item\(s\) to a Zotero collection by collection key\./);
  assert.match(result.stdout, /--item-type <type>\s+Override the Zotero item type\./);
  assert.match(
    result.stdout,
    /--limit <n>\s+Return up to n search results\. Default: 10 \(max 100\) for search, 20 for\s+metadata\./,
  );
  assert.match(result.stdout, /Default is keyword search/);
  assert.match(result.stdout, /--field <field>\s+Limit the positional query to/);
  assert.match(result.stdout, /--tag <tag>\s+Filter by top-level Zotero item tag/);
  assert.match(result.stdout, /--indexed\s+Keep only metadata results/);
  assert.match(result.stdout, /--abstract\s+Include the abstract in each result/);
  assert.match(result.stdout, /--clean\s+Apply heuristic cleanup/);
  assert.match(result.stdout, /Skips\s+standalone notes and attachments/);
  assert.match(result.stdout, /--sort added\|modified\s+Sort by dateAdded/);

  // Document selector is described once in its own block.
  assert.match(
    result.stdout,
    /^Document selector \(used by search-in, blocks, fulltext, expand\)$/m,
  );
  assert.match(result.stdout, /--key <key>\s+Resolve an item by itemKey or citationKey\./);
  assert.match(result.stdout, /A leading @ is\s+stripped before dispatch/);
  assert.doesNotMatch(result.stdout, /--item-key <key>\s/);
  assert.doesNotMatch(result.stdout, /--citation-key <key>/);

  // Version, help, and config entries are present.
  assert.match(result.stdout, /version, --version\s+Print the current zotagent version\./);
  assert.match(result.stdout, /help, --help\s+Show this help\./);
  assert.match(result.stdout, /^\s+config$/m);
  assert.match(result.stdout, /Interactively set \~\/\.zotagent\/config\.json\./);

  // Examples block was removed; workflows live in the zotagent skill, not here.
  assert.doesNotMatch(result.stdout, /^Examples$/m);

  // Config-only overrides should not appear in user-facing help. --data-dir
  // is documented as a sync flag, like --attachments-root: indexing a
  // subfolder needs both on the same run.
  assert.doesNotMatch(result.stdout, /--bibliography <path>/);
  assert.doesNotMatch(result.stdout, /--qmd-embed-model <uri>/);
  assert.match(result.stdout, /--data-dir <path>\s+Override dataDir for this run/);
});

test("config fails fast when stdin is not a TTY", () => {
  const result = runCli(["config"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "CONFIG_REQUIRES_TTY"/);
  assert.match(result.stdout, /requires an interactive terminal/);
});

test("version prints the current package version", () => {
  const result = runCli(["version"]);

  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), expectedVersion.version);
});

test("--version prints the current package version", () => {
  const result = runCli(["--version"]);

  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), expectedVersion.version);
});

test("sync rejects unexpected positional path and points to attachments-root", () => {
  const result = runCli(["sync", "/tmp/papers"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(result.stdout, /Use --attachments-root/);
});

test("sync rejects invalid pdf timeout", () => {
  const result = runCli(["sync", "--pdf-timeout-ms", "0"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(result.stdout, /`--pdf-timeout-ms` must be a positive integer\./);
});

test("sync rejects invalid pdf batch size", () => {
  const result = runCli(["sync", "--pdf-batch-size", "0"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(result.stdout, /`--pdf-batch-size` must be a positive integer\./);
});

test("sync refuses to run when syncEnabled is false", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", cliPath, "sync"], {
    encoding: "utf-8",
    cwd: repoRoot.pathname,
    env: { ...process.env, ZOTAGENT_SYNC_ENABLED: "false" },
  });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "SYNC_DISABLED"/);
  assert.match(result.stdout, /sync is disabled on this host/);
});

test("sync names the unreadable ZOTAGENT_SYNC_ENABLED value that disabled it", () => {
  const result = runCli(["sync"], { ...process.env, ZOTAGENT_SYNC_ENABLED: "maybe" });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "SYNC_DISABLED"/);
  assert.match(result.stdout, /ZOTAGENT_SYNC_ENABLED is 'maybe', which cannot be read as true or false/);
});

// A regression in the query checks would otherwise run a real search against
// the developer's config and index.
function isolatedEnv(): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(tmpdir(), "zotagent-cli-isolated-"));
  return {
    ...process.env,
    HOME: home,
    ZOTAGENT_BIBLIOGRAPHY_JSON_PATH: join(home, "bibliography.json"),
    ZOTAGENT_ATTACHMENTS_ROOT: join(home, "attachments"),
    ZOTAGENT_DATA_DIR: join(home, "data"),
  };
}

test("blank query text counts as missing for every query command", () => {
  const env = isolatedEnv();
  for (const args of [["search", "  "], ["search", " ", "--semantic"], ["search-in", " ", "--key", "ITEM0001"], ["metadata", " "], ["s2", "  "]]) {
    const result = runCli(args, env);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stdout, /"code": "MISSING_ARGUMENT"/, args.join(" "));
  }
  const blankFilter = runCli(["metadata", "--title", "  "], env);
  assert.match(blankFilter.stdout, /"code": "MISSING_ARGUMENT"/);
});

test("search on an empty index fails with INDEX_EMPTY, without sync advice when sync is disabled", () => {
  const env = isolatedEnv();
  const enabled = runCli(["search", "state"], env);
  assert.equal(enabled.status, 1);
  assert.match(enabled.stdout, /"code": "INDEX_EMPTY"/);
  assert.match(enabled.stdout, /Run `zotagent sync` first/);

  const disabled = runCli(["search", "state"], { ...env, ZOTAGENT_SYNC_ENABLED: "false" });
  assert.equal(disabled.status, 1);
  assert.match(disabled.stdout, /"code": "INDEX_EMPTY"/);
  assert.match(disabled.stdout, /Sync is disabled on this host/);
  assert.doesNotMatch(disabled.stdout, /Run `zotagent sync`/);
});

test("search-in on a sync-disabled host without a keyword index fails with INDEX_EMPTY", async () => {
  const fixture = await createMultiIndexedFixture();
  const result = runCli(
    [
      "search-in",
      "Unique",
      "--key",
      fixture.citationKey,
      "--bibliography",
      fixture.bibliographyPath,
      "--attachments-root",
      fixture.attachmentsRoot,
      "--data-dir",
      fixture.dataDir,
    ],
    { ...isolatedEnv(), ZOTAGENT_SYNC_ENABLED: "false" },
  );
  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "INDEX_EMPTY"/);
  assert.match(result.stdout, /re-copy the index directory/);
});

test("punctuation-only semantic and metadata queries are invalid arguments", () => {
  const semantic = runCli(["search", "?!", "--semantic"], isolatedEnv());
  assert.equal(semantic.status, 1);
  assert.match(semantic.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(semantic.stdout, /has no words to search for, only punctuation/);

  const root = mkdtempSync(join(tmpdir(), "zotagent-cli-metadata-punct-"));
  const bibliographyJsonPath = join(root, "bibliography.json");
  writeFileSync(bibliographyJsonPath, "[]", "utf-8");
  const metadata = runCli(["metadata", "--title", "<>"], {
    ...process.env,
    HOME: root,
    ZOTAGENT_BIBLIOGRAPHY_JSON_PATH: bibliographyJsonPath,
    ZOTAGENT_ATTACHMENTS_ROOT: root,
    ZOTAGENT_DATA_DIR: join(root, "data"),
  });
  assert.equal(metadata.status, 1);
  assert.match(metadata.stdout, /"code": "INVALID_ARGUMENT"/);
});

test("add requires doi or title", () => {
  const result = runCli(["add"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "MISSING_ARGUMENT"/);
  assert.match(
    result.stdout,
    /Provide --doi <doi>, --s2-paper-id <id>, --from-url <url>, --identifier <id>, --json <file\|->, or --title <text> for add\./,
  );
});

test("edit needs --json and takes no positional arguments", () => {
  const missing = runCli(["edit"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /"code": "MISSING_ARGUMENT"/);
  assert.match(missing.stdout, /Provide --json <file\|-> with the edits/);

  const positional = runCli(["edit", "edits.json"]);
  assert.equal(positional.status, 1);
  assert.match(positional.stdout, /"code": "UNEXPECTED_ARGUMENT"/);

  const noValue = runCli(["edit", "--json"]);
  assert.equal(noValue.status, 1);
  assert.match(noValue.stdout, /Missing value for: --json/);
});

test("edit passes --apply through, and api passes every --header", () => {
  const dir = mkdtempSync(join(tmpdir(), "zotagent-cli-edit-"));
  const input = join(dir, "edits.json");
  // Every entry fails its input check, so no request leaves the machine.
  writeFileSync(input, JSON.stringify([{ key: "not-a-key", volume: "2" }]));
  const env = {
    ...process.env,
    ZOTAGENT_ZOTERO_LIBRARY_ID: "123456",
    ZOTAGENT_ZOTERO_LIBRARY_TYPE: "user",
    ZOTAGENT_ZOTERO_API_KEY: "test-key",
  };
  for (const [args, applied] of [
    [["edit", "--json", input, "--apply"], true],
    [["edit", "--json", input], false],
  ] as const) {
    const result = runCli([...args], env);
    assert.equal(result.status, 0, result.stdout);
    const data = JSON.parse(result.stdout).data;
    assert.equal(data.applied, applied);
    assert.equal(data.results[0].error.code, "INVALID_INPUT");
  }

  const headers = runCli(["api", "GET", "items", "--header", "Accept: */*", "--header", "Zotero-API-Key: other"], env);
  assert.equal(headers.status, 1);
  assert.match(headers.stdout, /--header cannot set Zotero-API-Key/);
});

test("api needs exactly a method and a path", () => {
  const missing = runCli(["api", "GET"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /"code": "MISSING_ARGUMENT"/);

  const extra = runCli(["api", "GET", "items", "collections"]);
  assert.equal(extra.status, 1);
  assert.match(extra.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(extra.stdout, /Remove: collections/);

  const noValue = runCli(["api", "PATCH", "items/ABCD1234", "--data"]);
  assert.equal(noValue.status, 1);
  assert.match(noValue.stdout, /Missing value for: --data/);
});

test("add rejects positional arguments", () => {
  const result = runCli(["add", "10.1000/test"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(result.stdout, /add does not accept positional arguments/);
});

test("add rejects combining doi and s2-paper-id", () => {
  const result = runCli(["add", "--doi", "10.1000/test", "--s2-paper-id", "paper-1"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(result.stdout, /Use only one of --doi, --s2-paper-id, --from-url, --identifier\. Got: --doi, --s2-paper-id/);
});

test("add rejects combining from-url with another source flag", () => {
  const result = runCli(["add", "--from-url", "https://example.com", "--identifier", "9780000000000"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(result.stdout, /Use only one of --doi, --s2-paper-id, --from-url, --identifier\. Got: --from-url, --identifier/);
});

test("add rejects --select without --from-url", () => {
  const result = runCli(["add", "--identifier", "9780000000000", "--select", "0"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(result.stdout, /--select is only valid together with --from-url\./);
});

test("add accepts attach-file as a known flag", () => {
  const missingValue = runCli(["add", "--attach-file"]);
  assert.equal(missingValue.status, 1);
  assert.match(missingValue.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(missingValue.stdout, /Missing value for: --attach-file/);

  const missingCitationInput = runCli(["add", "--attach-file", "/tmp/no-such-paper.pdf"]);
  assert.equal(missingCitationInput.status, 1);
  assert.match(missingCitationInput.stdout, /"code": "MISSING_ARGUMENT"/);
  assert.doesNotMatch(missingCitationInput.stdout, /UNEXPECTED_ARGUMENT|Remove: --attach-file/);
});

test("search rejects combining keyword mode with semantic", () => {
  const result = runCli(["search", "--keyword", "--semantic", "dangwei shuji"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(result.stdout, /`--keyword` cannot be combined with `--semantic`/);
});

test("metadata rejects search-only flags", () => {
  const result = runCli(["metadata", "--keyword", "aging in China"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(result.stdout, /metadata only supports --limit, --field, --indexed, --abstract, --author, --year, --title, --journal, --publisher, --tag, --collection-key\. Remove: --keyword/);
});

test("search rejects tag filtering in semantic mode", () => {
  const result = runCli(["search", "--semantic", "--tag", "PhD Thesis", "local state capacity"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(result.stdout, /`--tag` cannot be combined with `--semantic`/);
});

test("tag filters require values", () => {
  const result = runCli(["metadata", "--tag"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(result.stdout, /`--tag` requires a value/);
});

test("search rejects --collection-key in semantic mode", () => {
  const result = runCli([
    "search",
    "--semantic",
    "--collection-key",
    "ABCD1234",
    "local state capacity",
  ]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(result.stdout, /`--collection-key` cannot be combined with `--semantic`/);
});

test("--collection-key requires a value", () => {
  const result = runCli(["metadata", "--collection-key"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(result.stdout, /`--collection-key` requires a value/);
});

test("--collection-key rejects malformed keys", () => {
  const result = runCli(["search", "--collection-key", "not-a-key", "anything"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(result.stdout, /must be 8-character Zotero keys/);
  assert.match(result.stdout, /Invalid: not-a-key/);
});

test("s2 rejects metadata and search-only flags", () => {
  const result = runCli(["s2", "--field", "title", "aging in China"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(result.stdout, /s2 only supports --limit, --offset, --year/);
});

test("s2 rejects invalid limit values", () => {
  const result = runCli(["s2", "aging in China", "--limit", "0"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(result.stdout, /`--limit` must be a positive integer\./);
});

test("s2 caps --limit at the Semantic Scholar page size", () => {
  const result = runCli(["s2", "aging in China", "--limit", "500"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(result.stdout, /`--limit` for s2 cannot exceed 100/);
});

test("s2 rejects a malformed --year filter", () => {
  const result = runCli(["s2", "aging in China", "--year", "20x0"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(result.stdout, /`--year` must be a 4-digit year or a range/);
});

// The s2-refs / s2-citations cases validate flags and normalize the identifier
// before any network call, so every case below fails hermetically.
test("s2-refs requires exactly one paper identifier", () => {
  const missing = runCli(["s2-refs"]);

  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /"code": "MISSING_ARGUMENT"/);
  assert.match(missing.stdout, /Missing paper identifier\. Use: zotagent s2-refs/);

  const tooMany = runCli(["s2-refs", "10.1093/ajae/aaq063", "10.1093/qje/qjw024"]);

  assert.equal(tooMany.status, 1);
  assert.match(tooMany.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(tooMany.stdout, /s2-refs accepts exactly one paper identifier/);
});

test("s2-refs rejects an identifier it cannot recognize", () => {
  const result = runCli(["s2-refs", "not-a-real-id"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(result.stdout, /Unrecognized paper identifier/);
});

test("s2-refs rejects out-of-range limit and offset values", () => {
  const zeroLimit = runCli(["s2-refs", "10.1093/ajae/aaq063", "--limit", "0"]);

  assert.equal(zeroLimit.status, 1);
  assert.match(zeroLimit.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(zeroLimit.stdout, /`--limit` must be a positive integer\./);

  const hugeLimit = runCli(["s2-refs", "10.1093/ajae/aaq063", "--limit", "2000"]);

  assert.equal(hugeLimit.status, 1);
  assert.match(hugeLimit.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(hugeLimit.stdout, /`--limit` for s2-refs cannot exceed 1000/);

  const negativeOffset = runCli(["s2-refs", "10.1093/ajae/aaq063", "--offset", "-1"]);

  assert.equal(negativeOffset.status, 1);
  assert.match(negativeOffset.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(negativeOffset.stdout, /`--offset` must be a non-negative integer\./);
});

test("s2-citations rejects flags it does not declare", () => {
  const result = runCli(["s2-citations", "10.1093/qje/qjw024", "--year", "2020"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(result.stdout, /s2-citations only supports --limit, --offset/);
});

test("add --s2-paper-id shares the s2-refs identifier normalizer", () => {
  const result = runCli(["add", "--s2-paper-id", "not-a-real-id"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(result.stdout, /Unrecognized paper identifier/);
});

test("a missing Semantic Scholar API key fails with a structured code", () => {
  // Point HOME at an empty directory so ~/.zotagent/config.json is absent,
  // and blank out the key env vars (empty strings count as unset).
  const emptyHome = mkdtempSync(join(tmpdir(), "zotagent-no-key-"));
  const result = spawnSync(process.execPath, ["--import", "tsx", cliPath, "s2-refs", "10.1093/ajae/aaq063"], {
    encoding: "utf-8",
    cwd: repoRoot.pathname,
    env: {
      ...process.env,
      HOME: emptyHome,
      USERPROFILE: emptyHome,
      ZOTAGENT_SEMANTIC_SCHOLAR_API_KEY: "",
      SEMANTIC_SCHOLAR_API_KEY: "",
    },
  });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "SEMANTIC_SCHOLAR_NOT_CONFIGURED"/);
  assert.match(result.stdout, /Missing Semantic Scholar API key/);
});

test("search rejects invalid limit and min-score values", () => {
  const invalidLimit = runCli(["search", "dangwei shuji", "--limit", "0"]);

  assert.equal(invalidLimit.status, 1);
  assert.match(invalidLimit.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(invalidLimit.stdout, /`--limit` must be a positive integer between 1 and 100\./);

  // Each hit renders its item's whole document, so the limit is capped.
  const tooLarge = runCli(["search", "dangwei shuji", "--limit", "101"]);
  assert.equal(tooLarge.status, 1);
  assert.match(tooLarge.stdout, /`--limit` must be a positive integer between 1 and 100\./);

  const invalidScore = runCli(["search", "dangwei shuji", "--min-score", "nope"]);

  assert.equal(invalidScore.status, 1);
  assert.match(invalidScore.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(invalidScore.stdout, /`--min-score` must be a finite number\./);

  // Semantic scores are rank positions, so a threshold would only truncate.
  const semanticScore = runCli(["search", "dangwei shuji", "--semantic", "--min-score", "0.4"]);
  assert.equal(semanticScore.status, 1);
  assert.match(semanticScore.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(semanticScore.stdout, /`--min-score` cannot be combined with `--semantic`/);
});

test("search-in requires --key and rejects invalid limit values", () => {
  const missing = runCli(["search-in", "party"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /"code": "MISSING_ARGUMENT"/);
  assert.match(missing.stdout, /Provide --key <key>\./);

  const invalidLimit = runCli(["search-in", "party", "--key", "ITEM1000", "--limit", "0"]);

  assert.equal(invalidLimit.status, 1);
  assert.match(invalidLimit.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(invalidLimit.stdout, /`--limit` must be a positive integer\./);
});

test("diagnose rejects non-positive thresholds", () => {
  const invalidAvg = runCli(["diagnose", "--threshold-avg", "0"]);
  assert.equal(invalidAvg.status, 1);
  assert.match(invalidAvg.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(invalidAvg.stdout, /`--threshold-avg` must be a positive number\./);

  const invalidMedian = runCli(["diagnose", "--threshold-median", "0"]);
  assert.equal(invalidMedian.status, 1);
  assert.match(invalidMedian.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(invalidMedian.stdout, /`--threshold-median` must be a positive number\./);
});

test("metadata rejects invalid limit values", () => {
  const result = runCli(["metadata", "aging in China", "--limit"]);

  assert.equal(result.status, 1);
  assert.match(result.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(result.stdout, /`--limit` requires a positive integer\./);
});

test("blocks requires --key and rejects invalid numeric values", () => {
  const missing = runCli(["blocks"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /"code": "MISSING_ARGUMENT"/);
  assert.match(missing.stdout, /Provide --key <key>\./);

  const invalidOffset = runCli(["blocks", "--key", "ITEM1000", "--offset-block", "-1"]);

  assert.equal(invalidOffset.status, 1);
  assert.match(invalidOffset.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(invalidOffset.stdout, /`--offset-block` must be a non-negative integer\./);
});

test("expand requires --key and --offset", () => {
  const missing = runCli(["expand", "--offset", "10"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /"code": "MISSING_ARGUMENT"/);
  assert.match(missing.stdout, /Provide --key <key> and --offset <n> for expand\./);

  const missingOffset = runCli(["expand", "--key", "ITEM1000"]);
  assert.equal(missingOffset.status, 1);
  assert.match(missingOffset.stdout, /"code": "MISSING_ARGUMENT"/);

  const invalidOffset = runCli(["expand", "--key", "ITEM1000", "--offset", "-1"]);
  assert.equal(invalidOffset.status, 1);
  assert.match(invalidOffset.stdout, /"code": "INVALID_ARGUMENT"/);
  assert.match(invalidOffset.stdout, /`--offset` must be a non-negative integer\./);
});

test("fulltext requires --key", () => {
  const missing = runCli(["fulltext"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /"code": "MISSING_ARGUMENT"/);
  assert.match(missing.stdout, /Provide --key <key>\./);
});

test("metadata accumulates repeated field filters", () => {
  const root = mkdtempSync(join(tmpdir(), "zotagent-cli-metadata-"));
  const attachmentsRoot = join(root, "attachments");
  mkdirSync(attachmentsRoot, { recursive: true });
  const bibliographyPath = join(root, "bibliography.json");
  writeFileSync(
    bibliographyPath,
    JSON.stringify([
      {
        title: "Needle in title",
        author: [{ family: "Smith", given: "Jane" }],
        issued: { "date-parts": [[2024]] },
        type: "book",
        "zotero-item-key": "ITEM1000",
      },
      {
        title: "Other title",
        abstract: "Needle in abstract",
        author: [{ family: "Doe", given: "John" }],
        issued: { "date-parts": [[2023]] },
        type: "book",
        "zotero-item-key": "ITEM2000",
      },
    ]),
    "utf-8",
  );

  const result = runCli([
    "metadata",
    "needle",
    "--field",
    "title",
    "--field",
    "abstract",
    "--bibliography",
    bibliographyPath,
    "--attachments-root",
    attachmentsRoot,
    "--data-dir",
    join(root, "data"),
  ]);

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    data: {
      query: string;
      results: Array<{ itemKey: string }>;
    };
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.query, "needle");
  assert.deepEqual(
    parsed.data.results.map((row) => row.itemKey),
    ["ITEM1000", "ITEM2000"],
  );

  const filterOnly = runCli([
    "metadata",
    "--author",
    "Smith",
    "--bibliography",
    bibliographyPath,
    "--attachments-root",
    attachmentsRoot,
    "--data-dir",
    join(root, "data"),
  ]);

  assert.equal(filterOnly.status, 0);
  const filterOnlyParsed = JSON.parse(filterOnly.stdout) as {
    data: {
      query: string;
      results: Array<{ itemKey: string }>;
    };
  };
  assert.equal(filterOnlyParsed.data.query, "");
  assert.deepEqual(
    filterOnlyParsed.data.results.map((row) => row.itemKey),
    ["ITEM1000"],
  );
});

test("metadata omits abstract by default and includes it with --abstract", () => {
  const root = mkdtempSync(join(tmpdir(), "zotagent-cli-metadata-abstract-"));
  const attachmentsRoot = join(root, "attachments");
  mkdirSync(attachmentsRoot, { recursive: true });
  const bibliographyPath = join(root, "bibliography.json");
  writeFileSync(
    bibliographyPath,
    JSON.stringify([
      {
        title: "Party committees in rural China",
        abstract: "A lengthy abstract about dangwei shuji in county governance.",
        author: [{ family: "Smith", given: "Jane" }],
        issued: { "date-parts": [[2024]] },
        type: "article-journal",
        "zotero-item-key": "ITEM1000",
      },
    ]),
    "utf-8",
  );
  const commonArgs = [
    "metadata",
    "dangwei",
    "--field",
    "abstract",
    "--bibliography",
    bibliographyPath,
    "--attachments-root",
    attachmentsRoot,
    "--data-dir",
    join(root, "data"),
  ];

  const defaultRun = runCli(commonArgs);
  assert.equal(defaultRun.status, 0);
  const defaultParsed = JSON.parse(defaultRun.stdout) as {
    data: { results: Array<{ itemKey: string; abstract?: string }> };
  };
  assert.equal(defaultParsed.data.results[0]?.itemKey, "ITEM1000");
  assert.equal("abstract" in defaultParsed.data.results[0]!, false);

  const withAbstract = runCli([...commonArgs, "--abstract"]);
  assert.equal(withAbstract.status, 0);
  const withAbstractParsed = JSON.parse(withAbstract.stdout) as {
    data: { results: Array<{ itemKey: string; abstract?: string }> };
  };
  assert.equal(
    withAbstractParsed.data.results[0]?.abstract,
    "A lengthy abstract about dangwei shuji in county governance.",
  );
});

test("search keyword returns query and omits meta", async () => {
  const fixture = await createIndexedFixture();

  const result = runCli([
    "search",
    "dangwei shuji",
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
  ]);

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    data: {
      query: string;
      results: Array<{ itemKey: string }>;
    };
    meta?: unknown;
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.query, "dangwei shuji");
  assert.deepEqual(parsed.data.results.map((row) => row.itemKey), ["ITEM9000"]);
  assert.equal("meta" in parsed, false);
});

test("search rejects non-canonical NEAR syntax with an argument error", async () => {
  const fixture = await createIndexedFixture();

  const result = runCli([
    "search",
    'NEAR("party" "secretary", 10)',
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
  ]);

  assert.equal(result.status, 1);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    error: { code: string; message: string };
  };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, "INVALID_ARGUMENT");
  assert.match(parsed.error.message, /NEAR\(\.\.\.\) is not supported/u);
  assert.match(parsed.error.message, /NEAR\/50/u);
});

test("search-in rejects non-canonical NEAR syntax with an argument error", async () => {
  const fixture = await createIndexedFixture();

  const result = runCli([
    "search-in",
    'NEAR("party" "secretary", 10)',
    "--key",
    "ITEM9000",
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
  ]);

  assert.equal(result.status, 1);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    error: { code: string; message: string };
  };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, "INVALID_ARGUMENT");
  assert.match(parsed.error.message, /NEAR\(\.\.\.\) is not supported/u);
  assert.match(parsed.error.message, /NEAR\/50/u);
});

test("keyword index searches with FTS5 porter stemming", async () => {
  const fixture = await createIndexedFixture();
  const config = createConfig(fixture.bibliographyPath, fixture.attachmentsRoot, fixture.dataDir);
  const keywordIndex = await openKeywordIndex(config);

  try {
    const results = await keywordIndex.searchDocs("dangwei shuji", 10);
    assert.deepEqual(results.map((row) => row.docKey), [fixture.docKey]);

    // Porter stemming: "governance" matches "governs"/"governing" etc.
    const stemmed = await keywordIndex.searchDocs("governance", 10);
    assert.equal(stemmed.length, 1);

    const missing = await keywordIndex.searchDocs("nonexistent gibberish xyz", 10);
    assert.deepEqual(missing, []);
  } finally {
    await keywordIndex.close();
  }
});

test("search-in returns passages within a selected document", async () => {
  const fixture = await createIndexedFixture();

  const result = runCli([
    "search-in",
    "dangwei shuji",
    "--key",
    "ITEM9000",
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
  ]);

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    data: {
      query: string;
      results: Array<{
        itemKey: string;
        passage: string;
        charOffset: number;
      }>;
    };
    meta?: unknown;
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.query, "dangwei shuji");
  assert.equal(parsed.data.results.length > 0, true);
  assert.equal(parsed.data.results[0]!.itemKey, "ITEM9000");
  assert.equal("file" in parsed.data.results[0]!, false);
  assert.match(parsed.data.results[0]!.passage, /dangwei shuji/i);
  assert.equal(typeof parsed.data.results[0]!.charOffset, "number");
  assert.equal("meta" in parsed, false);
});

test("search-in searches across all attachments when one key maps to multiple PDFs", async () => {
  const fixture = await createMultiIndexedFixture();

  const result = runCli([
    "search-in",
    "unique paragraph",
    "--key",
    "ITEMM000",
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
    "--limit",
    "10",
  ], isolatedEnv()); // the fixture has no keyword index, which only a host with sync enabled builds

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    data: {
      results: Array<{ passage: string; charOffset: number }>;
    };
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.results.length, 2);
  for (const row of parsed.data.results) {
    assert.equal("file" in row, false);
  }
  assert.match(parsed.data.results[0]!.passage, /Unique paragraph 1\./);
  assert.match(parsed.data.results[1]!.passage, /Unique paragraph 2\./);
  assert.ok(
    parsed.data.results[1]!.charOffset > parsed.data.results[0]!.charOffset,
    "second attachment's char offset should be past the merged separator",
  );
});

test("expand resolves a unique attachment by itemKey", async () => {
  const fixture = await createIndexedFixture();

  // Block 1 spans charStart=65..charEnd=106 in the rendered markdown.
  // Center the slice on its midpoint (≈86) with radius enough to capture
  // the block plus a little surrounding context.
  const result = runCli([
    "expand",
    "--key",
    "ITEM9000",
    "--offset",
    "86",
    "--radius",
    "50",
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
  ]);

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    data: {
      itemKey: string;
      files: string[];
      passage: string;
      passageStart: number;
      passageEnd: number;
    };
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.itemKey, "ITEM9000");
  assert.deepEqual(parsed.data.files, [fixture.filePath]);
  assert.match(parsed.data.passage, /Party organization shapes firm governance\./);
  assert.ok(parsed.data.passageStart < parsed.data.passageEnd);
});

test("blocks output identifies the item by itemKey only", async () => {
  const fixture = await createIndexedFixture();

  const result = runCli([
    "blocks",
    "--key",
    "ITEM9000",
    "--limit-blocks",
    "1",
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
  ]);

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    data: {
      itemKey: string;
      files: string[];
      blocks: Array<{ text: string }>;
    };
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.itemKey, "ITEM9000");
  assert.ok(!("citationKey" in parsed.data), "citationKey must not be emitted");
  assert.deepEqual(parsed.data.files, [fixture.filePath]);
  assert.equal(parsed.data.blocks.length, 1);
  assert.match(parsed.data.blocks[0]!.text, /company party secretary/);
});

test("fulltext returns agent-friendly markdown", async () => {
  const fixture = await createIndexedFixture();

  const result = runCli([
    "fulltext",
    "--key",
    "ITEM9000",
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
  ]);

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    data: {
      itemKey: string;
      files: string[];
      format: string;
      source: string;
      keptBlocks: number;
      skippedBoilerplateBlocks: number;
      skippedDuplicateBlocks: number;
      content: string;
    };
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.itemKey, "ITEM9000");
  assert.deepEqual(parsed.data.files, [fixture.filePath]);
  assert.equal(parsed.data.format, "markdown");
  assert.equal(parsed.data.source, "normalized");
  assert.equal(parsed.data.keptBlocks, 5);
  assert.equal(parsed.data.skippedBoilerplateBlocks, 0);
  assert.equal(parsed.data.skippedDuplicateBlocks, 0);
  assert.match(parsed.data.content, /dangwei shuji/);
  assert.equal(parsed.data.content.match(/Party organization shapes firm governance\./g)?.length, 2);
  assert.match(parsed.data.content, /To cite this article/i);
  assert.match(parsed.data.content, /Smith, J\./);
});

test("fulltext clean strips common boilerplate", async () => {
  const fixture = await createIndexedFixture();

  const result = runCli([
    "fulltext",
    "--key",
    "ITEM9000",
    "--clean",
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
  ]);

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    data: {
      keptBlocks: number;
      skippedBoilerplateBlocks: number;
      skippedDuplicateBlocks: number;
      content: string;
    };
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.keptBlocks, 3);
  assert.equal(parsed.data.skippedBoilerplateBlocks, 1);
  assert.equal(parsed.data.skippedDuplicateBlocks, 1);
  assert.doesNotMatch(parsed.data.content, /To cite this article/i);
  assert.match(parsed.data.content, /Smith, J\./);
});

test("fulltext merges multiple attachments for one itemKey into one document", async () => {
  const fixture = await createMultiIndexedFixture();

  const result = runCli([
    "fulltext",
    "--key",
    "ITEMM000",
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
  ]);

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    data: { itemKey: string; files: string[]; content: string };
  };

  assert.equal(parsed.ok, true);
  assert.ok(!("citationKey" in parsed.data), "citationKey must not be emitted");
  assert.deepEqual(parsed.data.files, fixture.filePaths);
  assert.match(parsed.data.content, /Unique paragraph 1\./);
  assert.match(parsed.data.content, /Unique paragraph 2\./);
  assert.match(parsed.data.content, /# Attachment: /);
});

test("fulltext resolves by citationKey when --key is not in itemKey shape", async () => {
  const fixture = await createIndexedFixture();

  const result = runCli([
    "fulltext",
    "--key",
    fixture.citationKey,
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
  ]);

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    data: { itemKey: string };
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.itemKey, "ITEM9000");
  assert.ok(!("citationKey" in parsed.data), "citationKey must not be emitted");
});

test("blocks reports misses with shape-specific error messages", async () => {
  const fixture = await createIndexedFixture();

  const itemKeyMiss = runCli([
    "blocks",
    "--key",
    "ZZZZZZZZ",
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
  ]);
  assert.equal(itemKeyMiss.status, 1);
  assert.match(itemKeyMiss.stdout, /"code": "BLOCKS_FAILED"/);
  assert.match(itemKeyMiss.stdout, /No indexed attachment found for itemKey: ZZZZZZZZ/);

  const citationKeyMiss = runCli([
    "blocks",
    "--key",
    "unknown-cite-2099",
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
  ]);
  assert.equal(citationKeyMiss.status, 1);
  assert.match(citationKeyMiss.stdout, /"code": "BLOCKS_FAILED"/);
  assert.match(citationKeyMiss.stdout, /No indexed attachment found for citationKey: unknown-cite-2099/);
});

test("fulltext strips a leading @ from --key so Pandoc-style citations resolve", async () => {
  const fixture = await createIndexedFixture();

  const result = runCli([
    "fulltext",
    "--key",
    `@${fixture.citationKey}`,
    "--bibliography",
    fixture.bibliographyPath,
    "--attachments-root",
    fixture.attachmentsRoot,
    "--data-dir",
    fixture.dataDir,
  ]);

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    data: { itemKey: string };
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.itemKey, "ITEM9000");
  assert.ok(!("citationKey" in parsed.data), "citationKey must not be emitted");
});

// Flag validation runs before the syncEnabled guard, so these sync
// invocations still reach the check under test; if validation ever
// regressed, the guard stops a real sync against the developer's library.
const SYNC_DISABLED_ENV = { ...process.env, ZOTAGENT_SYNC_ENABLED: "false" };

test("every command accepts the global --help and --version switches", () => {
  const help = runCli(["search", "anything", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^zotagent — Zotero CLI for AI agents\./u);

  const version = runCli(["metadata", "--version"]);
  assert.equal(version.status, 0);
  assert.match(version.stdout.trim(), /^\d{4}\.\d{1,2}\.\d{1,2}$/u);
});

test("a switch given a value is rejected instead of silently read as off", () => {
  const semantic = runCli(["search", "dangwei", "--semantic=true"]);
  assert.equal(semantic.status, 1);
  assert.match(semantic.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(semantic.stdout, /--semantic is a switch and takes no value/);

  const retry = runCli(["sync", "--retry-errors=yes"], SYNC_DISABLED_ENV);
  assert.equal(retry.status, 1);
  assert.match(retry.stdout, /--retry-errors is a switch and takes no value/);
});

test("sync validates its numeric flags like every other command", () => {
  for (const [flag, value] of [["--pdf-timeout-ms", "abc"], ["--pdf-concurrency", "Infinity"], ["--pdf-batch-size", "2.5"]]) {
    const result = runCli(["sync", flag!, value!], SYNC_DISABLED_ENV);
    assert.equal(result.status, 1, `${flag} ${value}`);
    assert.match(result.stdout, /"code": "INVALID_ARGUMENT"/);
    assert.match(result.stdout, new RegExp(`\`${flag}\` must be a positive integer\\.`, "u"));
  }
});

test("unknown flags are rejected with UNEXPECTED_ARGUMENT rather than silently ignored", () => {
  const oldRenameFlag = runCli(["metadata", "dangwei", "--has-pdf"]);
  assert.equal(oldRenameFlag.status, 1);
  assert.match(oldRenameFlag.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(oldRenameFlag.stdout, /Remove: --has-pdf/);

  const typo = runCli(["blocks", "--key", "ABCD1234", "--limit-block", "5"]);
  assert.equal(typo.status, 1);
  assert.match(typo.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(typo.stdout, /Remove: --limit-block/);

  const mixedWithGlobalOverride = runCli([
    "fulltext",
    "--key",
    "ABCD1234",
    "--data-dir",
    "/tmp/whatever",
    "--no-such-thing",
  ]);
  assert.equal(mixedWithGlobalOverride.status, 1);
  assert.match(mixedWithGlobalOverride.stdout, /"code": "UNEXPECTED_ARGUMENT"/);
  assert.match(mixedWithGlobalOverride.stdout, /Remove: --no-such-thing/);
});
