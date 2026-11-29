// The CLI flag surface, declared once. Everything the argument parser
// needs (boolean-flag set, per-command allowlists, global overrides) is
// derived from COMMAND_FLAGS, and the drift test in
// tests/unit/cli-spec.test.ts checks this table against the help text in
// both directions. Kept free of side effects so tests can import it
// without executing the CLI entry point in cli.ts.

/** One row per command flag. `boolean: true` marks flags that take no value.
 *  Declaration order matters: the rejectUnknownFlags message lists a
 *  command's flags in this order. */
interface FlagSpec {
  name: string;
  boolean?: true;
}

// The single source for every command's flag surface. The boolean-flag set
// and the per-command allowlist are derived below, and a unit test checks
// the help text against this table — adding a flag in one place and
// forgetting the other can no longer drift silently.
export const COMMAND_FLAGS: Record<string, ReadonlyArray<FlagSpec>> = {
  sync: [
    { name: "attachments-root" },
    { name: "data-dir" },
    { name: "retry-errors", boolean: true },
    { name: "pdf-timeout-ms" },
    { name: "pdf-batch-size" },
    { name: "pdf-concurrency" },
  ],
  status: [],
  config: [],
  version: [],
  help: [],
  add: [
    { name: "doi" },
    { name: "s2-paper-id" },
    { name: "from-url" },
    { name: "identifier" },
    { name: "select" },
    { name: "json" },
    { name: "title" },
    { name: "author" },
    { name: "year" },
    { name: "publication" },
    { name: "url" },
    { name: "url-date" },
    { name: "access-date" },
    { name: "collection-key" },
    { name: "item-type" },
    { name: "attach-file" },
  ],
  s2: [{ name: "limit" }, { name: "offset" }, { name: "year" }],
  "s2-refs": [{ name: "limit" }, { name: "offset" }],
  "s2-citations": [{ name: "limit" }, { name: "offset" }],
  recent: [{ name: "limit" }, { name: "sort" }],
  edit: [{ name: "json" }, { name: "apply", boolean: true }],
  api: [{ name: "data" }, { name: "header" }, { name: "all", boolean: true }],
  search: [
    { name: "keyword", boolean: true },
    { name: "semantic", boolean: true },
    { name: "limit" },
    { name: "min-score" },
    { name: "tag" },
    { name: "collection-key" },
  ],
  "search-in": [{ name: "key" }, { name: "limit" }],
  metadata: [
    { name: "limit" },
    { name: "field" },
    { name: "indexed", boolean: true },
    { name: "abstract", boolean: true },
    { name: "author" },
    { name: "year" },
    { name: "title" },
    { name: "journal" },
    { name: "publisher" },
    { name: "tag" },
    { name: "collection-key" },
  ],
  blocks: [{ name: "key" }, { name: "offset-block" }, { name: "limit-blocks" }],
  fulltext: [{ name: "key" }, { name: "clean", boolean: true }],
  expand: [{ name: "key" }, { name: "offset" }, { name: "radius" }],
  diagnose: [
    { name: "limit" },
    { name: "all", boolean: true },
    { name: "threshold-avg" },
    { name: "threshold-median" },
  ],
};

/** Booleans every command accepts regardless of its own flag rows. */
export const GLOBAL_BOOLEAN_FLAGS: ReadonlyArray<string> = ["help", "version"];

export const BOOLEAN_FLAGS = new Set<string>([
  ...GLOBAL_BOOLEAN_FLAGS,
  ...Object.values(COMMAND_FLAGS).flatMap((specs) =>
    specs.filter((spec) => spec.boolean).map((spec) => spec.name),
  ),
]);

// Every known command accepts exactly its declared flags plus the global
// config overrides. Anything else triggers UNEXPECTED_ARGUMENT rather than
// being silently ignored.
export const COMMAND_FLAG_ALLOWLIST: Record<string, ReadonlyArray<string>> = Object.fromEntries(
  Object.entries(COMMAND_FLAGS).map(([command, specs]) => [
    command,
    specs.map((spec) => spec.name),
  ]),
);

export const GLOBAL_OVERRIDE_FLAGS: ReadonlyArray<string> = [
  "bibliography",
  "bibliography-json",
  "attachments-root",
  "data-dir",
  "qmd-embed-model",
  "semantic-scholar-api-key",
  "zotero-library-id",
  "zotero-library-type",
  "zotero-collection-key",
  "zotero-api-key",
  "translation-server-url",
  "embedding-provider",
  "embedding-model",
  "google-api-key",
];

export function helpText(): string {
  return `zotagent — Zotero CLI for AI agents.

Usage: zotagent <command> [flags]

All commands emit pretty-printed JSON on stdout. Success payloads are
{ok: true, data, meta?}; failures are {ok: false, error: {code, message, details?}}
with exit code 1. Missing credentials fail fast with a JSON error. sync includes
meta.elapsedMs because it can be long-running.
Local search payloads (search, search-in, metadata) include data.query once
alongside data.results.

Index
  sync [--attachments-root <path>] [--data-dir <path>] [--retry-errors] [--pdf-timeout-ms <n>]
       [--pdf-batch-size <n>] [--pdf-concurrency <n>]
      Build or refresh the local index of PDF, EPUB, HTML, and TXT attachments.
      Unchanged extraction errors are skipped by default; pass --retry-errors to retry them.
        --attachments-root <path>   Override attachmentsRoot for this run. docKeys are relative
                                    to it, so pair it with --data-dir to index a subfolder.
        --data-dir <path>           Override dataDir for this run: index into a separate directory.
        --retry-errors              Retry unchanged files that failed extraction earlier.
        --pdf-timeout-ms <n>        Override the OpenDataLoader timeout for each PDF extraction call.
        --pdf-batch-size <n>        Override the maximum number of PDFs per extraction batch.
        --pdf-concurrency <n>       Run N extraction batches in parallel (default 2). Each batch
                                    spawns its own java process; tune with available CPU and RAM.
      Recognizes two Zotero tags by default (names customizable via
      \`excludeTag\` / \`verticalTextTag\` in ~/.zotagent/config.json):
        - \`zotagent:exclude\`: items skipped entirely (no extraction, no manifest,
          no keyword/qmd indexing). Use \`zotagent diagnose\` to find candidates.
        - \`zotagent:vertical\`: items extracted with --reading-order=off so
          vertical CJK columns don't get scrambled by xycut block ordering.
      Both tags are silently ignored if Zotero API credentials aren't configured. When a
      configured tag lookup fails (e.g. offline), sync uses the list saved by the last
      successful lookup, and stops with ZOTERO_TAG_LOOKUP_FAILED only if there is none.
      sync refuses with MASS_REMOVAL_REFUSED when the bibliography resolves no attachments,
      or when more than 10% (and at least 50) of the indexed items vanished from it, because
      the run would delete their artifacts. When the embedding model computes different
      vectors than the stored ones (e.g. its cached file was replaced by another revision),
      sync rebuilds every embedding.

  status
      Show attachment counts, local index paths, and qmd status.

  version, --version            Print the current zotagent version.
  help, --help                  Show this help. Also shown when no command is given.
                                --help and --version also work after any command.

  config
      Interactively set ~/.zotagent/config.json.

Search
  search "<text>" [--keyword | --semantic] [--limit <n>] [--min-score <n>] [--tag <tag>] [--collection-key <key>]
      Search indexed documents. Pass at most one of --keyword (default) or --semantic.
      Default is keyword search (FTS5 with porter stemming): "exact phrase", OR, NOT,
      term NEAR/<n> term, prefix*. Use NEAR/50 for proximity; NEAR(...) is not accepted.
      There is no -term exclusion: write "a NOT b".
      Chinese, Japanese, and Korean text is supported with accurate phrase matching.
      --semantic uses qmd vector search with LLM query expansion (slower, heavier). It fails
      with SEMANTIC_INDEX_MISMATCH when this host's embedding model computes different vectors
      than the ones the index was built with; every host sharing a dataDir needs the same file.
      Text with no letters or digits fails with INVALID_ARGUMENT, and a data dir with no indexed
      documents fails with INDEX_EMPTY. On a host with sync disabled, keyword search never changes
      the keyword index: a missing or empty one fails search and search-in with INDEX_EMPTY.
        --limit <n>                 Return up to n search results. Default: 10 (max 100) for search, 20 for
                                    metadata. --semantic draws on about 40 candidate documents, so it
                                    can return fewer.
        --min-score <n>             Keyword search only: drop hits scoring below n (bm25-based; higher
                                    is better). Semantic scores are rank positions (1/rank).
        --tag <tag>                 Restrict keyword search to top-level Zotero items with this tag.
                                    Repeatable; requires Zotero read API config. A tag no top-level
                                    item carries adds a warning.
        --collection-key <key>      Restrict keyword search to top-level items directly in this Zotero
                                    collection. Repeatable (union); combinable with --tag (intersection);
                                    requires Zotero read API config. An unknown key fails with
                                    COLLECTION_NOT_FOUND; one with no top-level items adds a warning.

  search-in "<text>" --key <key> [--limit <n>]
      Search within one indexed item's attachments. Uses the same FTS5 keyword
      syntax as search: "exact phrase", OR, NOT, term NEAR/<n> term, prefix*.
      Requires a populated keyword index (run zotagent sync first).

  metadata ["<text>"] [--limit <n>] [--field <field>] [--indexed] [--abstract]
           [--author <text>] [--year <text>] [--title <text>] [--journal <text>] [--publisher <text>]
           [--tag <tag>] [--collection-key <key>]
      Search Zotero bibliography metadata read from bibliographyJsonPath.
      Provide a positional query, one or more field filters, or both. The
      positional query is substring-matched across --field selections; each
      filter flag adds an AND constraint on that specific field. --tag and
      --collection-key fetch matching top-level item keys from the Zotero Web
      API, then filter locally. Each result reports indexed/indexedFiles from
      the shared full-text index: whether search-in/fulltext can read the item,
      independent of whether attachment files exist on this device. When that
      index catalog is missing or has no ready entries, a warning is emitted
      and every result reports indexed: false.
        --field <field>             Limit the positional query to title, author, year, abstract,
                                    journal, or publisher. Repeatable.
        --author <text>             Filter by author substring.
        --year <text>               Filter by year substring (e.g. "1985", "198" for the 80s).
        --title <text>              Filter by title substring.
        --journal <text>            Filter by journal substring.
        --publisher <text>          Filter by publisher substring.
        --tag <tag>                 Filter by top-level Zotero item tag. Repeatable; requires
                                    Zotero read API config. A tag no top-level item carries adds
                                    a warning.
        --collection-key <key>      Filter by top-level items directly in this Zotero collection.
                                    Repeatable (union); combinable with --tag (intersection);
                                    requires Zotero read API config. An unknown key fails with
                                    COLLECTION_NOT_FOUND; one with no top-level items adds a warning.
        --indexed                   Keep only metadata results with a full-text-indexed attachment
                                    (readable via search-in/fulltext).
        --abstract                  Include the abstract in each result. Omitted by default to keep
                                    bulk responses compact for agents.

Retrieval
  blocks --key <key> [--offset-block <n>] [--limit-blocks <n>]
      Return paginated blocks from one indexed item.
      When one item has multiple indexed attachments, they are merged into one logical
      document with monotonic block indices and "# Attachment: <name>" dividers between them.
        --offset-block <n>          Start at block n. Default: 0.
        --limit-blocks <n>          Return up to n blocks. Default: 20.

  fulltext --key <key> [--clean]
      Output agent-friendly full text for one item. Multi-attachment items return one
      merged markdown document.
        --clean                     Apply heuristic cleanup (drops duplicate blocks and
                                    common boilerplate such as citation notices and TOC lines).

  expand --key <key> --offset <n> [--radius <n>]
      Return a continuous slice of the rendered markdown around a search-result
      \`charOffset\`. Useful when a search passage feels truncated and you want
      more context around the hit.
        --offset <n>                Char offset to center on. Pass \`charOffset\` from a search result.
        --radius <n>                Half-window in characters. Default: 1000 (i.e. ~2000 char window).

Diagnostics
  diagnose [--limit <n>] [--all] [--threshold-avg <n>] [--threshold-median <n>]
      Scan all indexed manifests and surface documents whose extracted blocks
      look anomalously short — usually an upstream extraction failure (per-word
      English, per-character vertical CJK, scanned non-OCR PDFs, multi-column
      gazetteers). Output identifies the affected itemKeys so you can re-extract
      those PDFs (e.g. ocrmypdf, pdftotext -layout) and re-sync.
        --limit <n>                 Cap the result list. Default: 50.
        --all                       Include "ok" docs too. Default: only suspicious + borderline.
        --threshold-avg <n>         Suspicious avg-chars-per-block threshold. Default: 15.
        --threshold-median <n>      Suspicious median-chars-per-block threshold. Default: 10.

Document selector (used by search-in, blocks, fulltext, expand)
  --key <key>                   Resolve an item by itemKey or citationKey. A leading @ is
                                stripped before dispatch; values matching [A-Z0-9]{8} are
                                itemKey, anything else is citationKey. Output always
                                identifies items by itemKey only.

Add to Zotero
  add [--doi <doi> | --s2-paper-id <id> | --from-url <url> | --identifier <id> | --json <file|->]
      [--select <key>] [--title <text>] [--author <name>]
      [--year <text>] [--publication <text>] [--url <url>] [--url-date <date>]
      [--collection-key <key>] [--item-type <type>] [--attach-file <path>]
      Create one or many Zotero items and return their itemKeys. Prefer --doi when available.
      --s2-paper-id imports from Semantic Scholar (and still prefers DOI when present).
      --from-url and --identifier run Zotero's site translators through a configured
      translation-server (translationServerUrl) — the same metadata extraction the Zotero
      browser connector does, including publisher keywords as tags and translator notes as
      child notes (attachments are not saved; use --attach-file for a downloaded file).
      When translationServerUrl is set, --doi also resolves through it for richer
      metadata; otherwise --doi uses doi.org CSL JSON.
      --json reads pre-shaped JSON metadata from a file or stdin and is best for batch
      ingest from sources without working DOIs (e.g. CNKI). The JSON form is mutually
      exclusive with all other input flags except --collection-key.
        --doi <doi>                 Import from DOI metadata when possible.
        --s2-paper-id <id>          Import a Semantic Scholar paper. Accepts the same identifier
                                    forms as s2-refs (paperId, DOI, arXiv id, DOI:/ARXIV:/PMID:/
                                    CorpusId:/URL: prefixes, doi.org / arxiv.org URLs).
        --from-url <url>            Translate a web page into an item via translation-server.
                                    If the page lists multiple candidates, add fails with
                                    MULTIPLE_RESULTS and details.choices; re-run with
                                    --select <key> to import one of them.
        --identifier <id>           Import by DOI, ISBN, PMID, or arXiv ID via
                                    translation-server (Zotero's "magic wand").
        --select <key>              Pick one candidate from a MULTIPLE_RESULTS response.
                                    Only valid with --from-url.
        --json <file|->             Read one JSON object or an array of JSON objects from
                                    a file or stdin (use '-'). Lenient Zotero schema:
                                    accepts authors[]/keywords[]/abstract/doi aliases plus
                                    direct Zotero field names. Always returns data: AddResult[].
                                    Per-item attachFile / attach-file field attaches a local
                                    file as a linked_file child (see --attach-file).
        --title <text>              Set title for manual add or DOI fallback.
        --author <name>             Add an author. Repeat for multiple authors.
        --year <text>               Set the Zotero date field.
        --publication <text>        Set journal, website, or container title when supported.
        --url <url>                 Set the item URL.
        --url-date <date>           Set the access date for the URL. Alias: --access-date.
        --collection-key <key>      Add the new item(s) to a Zotero collection by collection key.
                                    With --json this overrides any per-item collections field.
        --item-type <type>          Override the Zotero item type. Default: journalArticle or webpage.
        --attach-file <path>        Attach a local file to the new item as a linkMode=linked_file
                                    child (file stays on disk, no Zotero storage quota used). When
                                    the path is under the configured attachmentsRoot, zotagent
                                    stores it as 'attachments:<rel>' for cross-device portability;
                                    otherwise as an absolute path. Mutually exclusive with --json
                                    (use the per-item attachFile field there). Path is validated
                                    before the parent item is created, so a bad path can't leave
                                    an orphan in Zotero. AddResult exposes attachmentItemKey on
                                    success.

  s2 "<text>" [--limit <n>] [--offset <n>] [--year <y|y1-y2>]
      Search Semantic Scholar; pass a returned paperId to \`add --s2-paper-id\`.
        --limit <n>                 Return up to n results. Default: 10. Max: 100.
        --offset <n>                Skip the first n results (pagination).
        --year <y|y1-y2>            Filter by publication year, e.g. 2020 or 2018-2020.

  s2-refs <paper> [--limit <n>] [--offset <n>]
      List the papers a work cites (its bibliography) from Semantic Scholar.
      <paper> is an identifier, never a title: a 40-char S2 paperId, a DOI
      (10.x/...), an arXiv id (2106.15928), a prefixed id (DOI:, ARXIV:,
      PMID:, CorpusId:, URL:), or a doi.org / arxiv.org / semanticscholar.org
      URL. Rows omit the abstract; \`add --s2-paper-id <paperId>\` fetches one.
      An identifier Semantic Scholar does not know fails with PAPER_NOT_FOUND.
        --limit <n>                 Return up to n rows. Default: 50. Max: 1000.
        --offset <n>                Skip the first n rows; data.next gives the next offset.

  s2-citations <paper> [--limit <n>] [--offset <n>]
      List the papers that cite a work. Same identifier forms and flags as s2-refs.

  recent [--limit <n>] [--sort added|modified]
      List regular top-level Zotero items most recently added or modified.
      Fetches live from the Zotero Web API; does not require a sync. Skips
      standalone notes and attachments. Returns itemKey plus title, authors,
      year, type, dateAdded, and dateModified.
        --limit <n>                 Return up to n items. Default: 10. Max: 100.
        --sort added|modified       Sort by dateAdded (default) or dateModified.

Edit Zotero
  edit --json <file|-> [--apply]
      Change fields, creators, tags, and collections on existing Zotero items. The input is
      one JSON object or an array of them, one per item:
        {"key": "ABCD1234", "volume": "12", "pages": "97-102, 128",
         "creators": [{"creatorType": "author", "name": "袁振杰"}],
         "addTags": ["To Read"], "removeTags": ["old tag"],
         "addCollections": ["COLL1234"], "removeCollections": ["COLL5678"]}
      A string field is set to the value given ("" clears it) and must be a field of the
      item's type. creators replaces the whole list. Tags and collections change only through
      the four add/remove lists. An entry may not set itemType, parentItem, linkMode, deleted,
      relations, or the date-added/modified fields; use \`zotagent api\` for those.
      "version": <n> (optional) pins the item version the values were computed from: an item
      that changed since fails with VERSION_CONFLICT instead of being overwritten. Copy each
      version from the dry run to refuse items changed after it; unpinned, --apply compares
      against the copy it fetches itself.
      Without --apply, edit is a dry run: it fetches the items and reports each changed
      field's old and new value, and each item's version. With --apply it writes the changed
      items in batches of 50, each with the version it was compared against. An item that
      changed in the meantime is fetched again and written once more, unless the entry pinned
      a version or someone else changed one of the entry's own fields: those fail with
      VERSION_CONFLICT. Every changed item gets the tag
      "Edited by Zotagent". data.results lines up with the input, each with a status
      (would-change, changed, unchanged, or error); data.summary counts them. Per-item error
      codes: INVALID_INPUT, NOT_FOUND, INVALID_FIELD, WRITE_FAILED, VERSION_CONFLICT,
      REQUEST_FAILED (a request failed; its message says when the write may have been saved).
        --json <file|->             Read the edits from a file or stdin (use '-').
        --apply                     Write the changes. Default: dry run; nothing is written.

  api <METHOD> <path> [--data <json|@file|->] [--header "Name: value"] [--all]
      Send one request to the configured library on the Zotero Web API. zotagent adds the
      API key and API version; the key never appears in the output. <METHOD> is GET, POST,
      PUT, PATCH, or DELETE. <path> is relative to the library (items/ABCD1234,
      items?itemKey=K1,K2, collections, tags?tag=foo) and cannot point outside it or at the
      library's keys route. A redirect is returned, not followed: a file download answers 302
      with the storage URL in data.headers.Location.
      Returns data.status, data.headers (Last-Modified-Version, Total-Results, Link, Backoff,
      Retry-After, Location, when present), and data.body (parsed JSON, or text such as
      format=keys).
      A status of 400 or above fails with ZOTERO_API_ERROR, its details holding status,
      headers, and body. A multi-object write answers 200 even when objects failed: read
      data.body.failed, and data.warnings counts them. A 429 or 503 with Retry-After is
      retried up to twice; a POST carries a Zotero-Write-Token (its own, if --header gives
      one), so those retries cannot create an item twice. A request that gets no answer
      fails with REQUEST_FAILED; for a write, it and a 5xx may still have been applied.
        --data <json|@file|->       JSON body for POST, PUT, and PATCH: inline, @ a file, or - for stdin.
        --header "Name: value"      Add a request header, e.g. "If-Unmodified-Since-Version: 1234".
                                    Repeatable. Cannot set Zotero-API-Key.
        --all                       GET only: fetch every page (by start, until a page comes back
                                    short) and return one array; data.pages counts the pages.
                                    Asks for 100 rows a page; the path may not set limit. Warns
                                    when the library changed while paging.
`;
}
