# Editing Zotero and reading full item data

`zotagent edit` changes fields, creators, tags, and collections on existing items. `zotagent api` sends any other request to the Zotero Web API. Both add the API key themselves, so the key never enters your shell; `zotagent help` lists their flags and output.

## Reach for the right command

| Need | Use |
|---|---|
| Full-text or metadata search, passages, citations, creating items | `zotagent` commands — see SKILL.md |
| Change fields, creators, tags, or collections on one item or thousands | `zotagent edit` |
| One item's complete JSON (DOI, volume, pages, creators with their field mode, tags, collections, dates) | `zotagent api GET items/<key>` |
| Collection keys and names, the library's tag list | `zotagent api GET collections`, `zotagent api GET tags --all` |
| Child notes, trashing, deleting, removing a tag library-wide, anything `edit` refuses | `zotagent api` with the rules below |

The API is the escape hatch, not a second search engine. `zotagent search` and `zotagent metadata` read a local index built for this library — pulling items through the API to search them yourself is slower and skips the CJK folding and passage extraction the index provides. Reach for `api GET … --all` when a check needs Zotero's own fields across the library (volume, issue, pages, DOI, the creator field mode, thesisType), which `metadata` does not return.

## `edit`: dry run, show the user, apply

1. Write the edits as a JSON array, one entry per item: `{"key": "ABCD1234", "volume": "2", "addTags": ["To Read"]}`.
2. Run `zotagent edit --json edits.json`. It writes nothing and reports each changed field's old and new value, and each item's `version`.
3. Show the user what will change — for a large batch, the count and a sample — and fix any `error` entries.
4. Copy each item's `version` from the dry run into its entry. `--apply` compares against a fresh copy, so without the pin a field someone changes after the dry run would be overwritten; with it, that item fails with `VERSION_CONFLICT`.
5. Run the same command with `--apply`, then read `data.summary` and every `error` entry before reporting success.

What an entry can hold:

- **A string field** is set to the value given; `""` clears it. The field must belong to the item's type, or that item fails with `INVALID_FIELD`. A child attachment's `path` and `title` are fields like any other.
- **`creators`** replaces the whole list. Write a one-field name as `{"creatorType": "author", "name": "袁振杰"}` and a two-field one as `{"creatorType": "author", "lastName": "Doe", "firstName": "Jane"}`.
- **Tags and collections** change only through `addTags` / `removeTags` / `addCollections` / `removeCollections`, so the ones you didn't name stay.
- **`version`** (optional) pins the item version your values were computed from. When you built the new values from data read earlier — an `api GET … --all` scan, say — copy each item's `version` into its entry: an item someone changed since then fails with `VERSION_CONFLICT` instead of being overwritten. The dry run reports each item's current `version`.
- `itemType`, `parentItem`, `linkMode`, `deleted`, `relations`, `dateAdded`, and `dateModified` are refused; use `api` for them. Bibliographic dates such as `date` and `accessDate` are string fields like any other.

Every item `edit` changes gets the tag `Edited by Zotagent`. An item that changed between the fetch and the write is fetched and written once more, unless its entry pinned a version or one of the entry's own fields moved; those, and a second conflict, come back as `VERSION_CONFLICT`: fetch the item again and recompute its values. A `REQUEST_FAILED` item hit a failed request; when its message says the write got no answer, it may have been saved, so run the dry run again to see what is left.

## `api`: requests `edit` does not cover

```bash
zotagent api GET items/ABCD1234                     # one item; editable fields are in .data.body.data
zotagent api GET items/ABCD1234/children            # child notes and attachments
zotagent api GET "items?itemKey=K1,K2,K3&limit=50"  # up to 50 items in one request
zotagent api GET "items/top?itemType=journalArticle&limit=100" --all   # every page in one array
zotagent api GET "items/top?format=keys&tag=Edited by Zotagent"        # keys only, never paginated
```

`<path>` is relative to the library. URL-encode a query value that holds `&`, `#`, or `+` (`jq -rn --arg v 'R&D' '$v|@uri'` prints `R%26D`); a bare `#` is refused. Useful parameters: `format=keys` (newline-separated keys), `format=csljson|bibtex|ris` (export), `itemType=book || journalArticle`, `tag=foo&tag=bar` (AND) / `tag=-foo` (NOT), `q=` with `qmode=everything`, `includeTrashed=1`, `since=<version>`. `limit` defaults to 25 and caps at 100; `--all` fetches every page, 100 rows at a time, and refuses a path that sets `limit`. Page with `--all` rather than the `Link` header or `Total-Results`: for tags, both stop short of the real count. Run `api` calls one at a time. Inside one command (`edit`, `api --all`) zotagent waits out Zotero's `Backoff` and retries a 429 / 503 after its `Retry-After`; separate `api` calls cannot see each other, so when `data.headers` carries `Backoff`, wait that many seconds before the next call.

### Writes through `api`

Four rules decide whether a write is safe:

1. **PATCH, not PUT.** PATCH touches only the properties you send. PUT replaces the whole item: every field you omit is erased, and an omitted `deleted` even pulls the item back out of the trash.
2. **Arrays replace, they don't append.** `tags`, `collections`, and `creators` are complete lists: send the existing entries plus the new one, built from the copy you just fetched.
3. **Send the version you read.** Pass `--header "If-Unmodified-Since-Version: <version>"` from the item's `version` (or the library's `Last-Modified-Version` for a library-wide request). `412` means something changed underneath you: fetch again and redo the change once. A second `412` means something else is writing (a Zotero sync); stop and tell the user.
4. **Mark your edits** with the tag `Edited by Zotagent` in the same write, as `edit` does. It is the only trace of what an agent touched.

A write that fails with `REQUEST_FAILED`, or with a 5xx, may still have been applied: check with a GET before sending it again. A POST that creates items is safe to resend only with the same write token: pass `--header "Zotero-Write-Token: <32 random hex characters>"` and reuse it on the resend, and Zotero answers `412` instead of creating the items twice.

A multi-object `POST items` answers `200` even when objects failed: read `data.body.successful` / `unchanged` / `failed`, keyed by array index (`data.warnings` counts the failures). `curl -s "https://api.zotero.org/items/new?itemType=book"` returns the empty template for a type — no key needed.

Attach a child note. The body is HTML, and notes are created, not patched:

```bash
zotagent api POST items --data '[{"itemType":"note","parentItem":"ABCD1234","note":"<p>Summary…</p>","tags":[{"tag":"Edited by Zotagent"}]}]'
```

## Deleting

Ask the user before any of these, quoting the exact items or the item count you are about to remove.

- **Trash — reversible, prefer it.** `zotagent api PATCH items/<key> --data '{"deleted": true}' --header "If-Unmodified-Since-Version: <version>"`. It must be a JSON boolean; `false` restores the item.
- **Permanent delete.** `zotagent api DELETE items/<key> --header "If-Unmodified-Since-Version: <version>"` → `204`. There is no undo, and the deletion propagates to every synced device. Up to 50 at once: `DELETE "items?itemKey=K1,K2"` with the library version.
- **Remove a tag from every item.** URL-encode the tag name first and use the encoded form in both requests: unencoded, `tags?tag=R&D` deletes the tag `R`. `t=$(jq -rn --arg v 'R&D' '$v|@uri')` gives `R%26D`. Count the items: `zotagent api GET "items?tag=$t&limit=1"` gives `Total-Results` and the library's `Last-Modified-Version`. After the user agrees: `zotagent api DELETE "tags?tag=$t" --header "If-Unmodified-Since-Version: <library version>"`.

## A write does not reach the index

Editing Zotero changes Zotero, not zotagent's local view. `zotagent metadata` keeps reporting the old values until `bibliographyJsonPath` is re-exported, and the full-text index is untouched. Confirm a write landed with `edit`'s results, by fetching the item, or with `zotagent recent --sort modified` — not with `zotagent metadata`.

## Local API — faster reads, no key

When Zotero is running with Settings → Advanced → "Allow other applications on this computer to communicate with Zotero" enabled, the same read endpoints are served from the local database at `http://localhost:23119/api/users/0/…` (plain `curl`): no rate limit, no pagination cap, works offline. `403` means the preference is off; a connection failure means Zotero isn't running. Fall back to `zotagent api` either way.

Versions from the local API are local and unrelated to Web API versions. Take the version for a write from the Web API — a local version used as a Web API precondition is meaningless.

## Official documentation

- Reads, parameters, rate limits: <https://www.zotero.org/support/dev/web_api/v3/basics>
- Writes, batching, status codes: <https://www.zotero.org/support/dev/web_api/v3/write_requests>
- Item types, fields, templates: <https://www.zotero.org/support/dev/web_api/v3/types_and_fields>
- Local API: <https://www.zotero.org/support/dev/web_api/v3/local_api>
