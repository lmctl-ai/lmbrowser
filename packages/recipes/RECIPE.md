# Court capture recipes

A recipe begins on the first results page in a Chrome tab selected by the operator.
The operator handles the disclaimer, CAPTCHA, and search in Chrome. The runner
reads the selected results tab, follows only recipe-matched pagination and case
links, saves HTML, and extracts tables with lmhtml. It stops on a browser
challenge or HTTP 403 and makes no retry.

## YAML v1

| Key | Meaning |
| --- | --- |
| `id`, `version` | Recipe name and format version `1`. |
| `entry` | Exact HTTP(S) `origin`, `start: human_granted_results`, and operator `notes`. No entry navigation or search form is executed. |
| `verification` | `live_validated` is false until an operator has checked the live controls and fields. Use `sources`, `verified_archived`, and `needs_live_validation` to keep research evidence distinct from selector guesses. |
| `terms` | `access` is `allowed`, `captcha_gated`, or `prohibited`. Include operator `notes` and `official_channels`. Prohibited recipes refuse live execution. |
| `result_list.path_prefix` | Absolute URL path prefix shared by the initial results URL and later results pages. |
| `pagination.rel` | Optional link relation token, such as `next`. Match same-origin links under the results path prefix. Zero matches ends capture. Multiple matches or a repeated page stop it. If the relation is omitted, the path prefix must distinguish the next link on its own. |
| `detail_links` | `path_prefix` and optional `rel` token for detail links. A URL is fetched once even if it is advertised more than once. |
| `extraction.case_id` | A CSS `selector` matching one node on detail pages. Optional `attribute` names the ID attribute. Omit it to take the node’s text. |
| `extraction.cases`, `.parties`, `.docket` | Each has a CSS `table` selector and a `fields` map from normalized header label to output field name. For example `{'Case Number': case_id, 'Filing Date': filed_date}`. Case records must map a column to `case_id`. Detail rows get that key from the detail page. |
| `config` | `pace_ms` defaults to zero. `max_pages` and `max_details` default to null, meaning no configured cap. A cap stops the run before exceeding it. |
| `fixture` | Optional overrides for `result_list`, `pagination`, `detail_links`, or `extraction`, used only with `--fixture` on IPv4 loopback. |

The PoC expects ordinary tables with `thead > tr > th` headers and
`tbody > tr > td` data. It maps columns by header label, collapses whitespace,
and preserves empty cells. Wrong headers, row widths, or unrecognized detail
case IDs stop parsing before record output. Pagination supports ordinary GET
links, including query strings. Form submits, JavaScript pagination controls,
and links requiring a different origin need a separate recipe design.

## Run the local fixture

Install Python 3 with PyYAML, use a compatible `lmscript`, and put the built
`lmbrowser` and `lmhtml` on PATH. See [the lmbrowser host build](../lmbrowser/LMCODE-HOST.md).

From the repository root, start the loopback server in one terminal.

```sh
node fixtures/server.mjs 8765
```

Run the Maryland recipe’s synthetic profile in another terminal.

```sh
export LMBROWSER_BACKEND=cdp
export LMBROWSER_BIN="/path/to/chrome-headless-shell"
export LMBROWSER_START_URL='http://127.0.0.1:8765/court/results-1.html?company=SYNTHETIC'
# On the development Ubuntu host, use the installed Chrome sandbox helper.
export CHROME_DEVEL_SANDBOX=/opt/google/chrome/chrome-sandbox
work="$(mktemp -d)"
python3 packages/recipes/run.py --fixture packages/recipes/maryland-case-search.yaml "$work/run"
```

The runner writes a validated `plan.json` and uses the installed LMScript capture program in a
new private directory. The program compiles the plan into one lmbrowser
invocation and writes `capture/pages.json` with the captured HTML filenames
and exact source URLs. The offline lmhtml stage writes `records.json`,
`cases.csv`, `parties.csv`, and `docket.csv`. The fixture yields three rows in
each table. Keep partial HTML for review after a stop. The runner starts the
parser only after capture succeeds. Treat imported CSV cells as text. records.json marks the extracted fields as untrusted page data. Formula-like CSV values receive a leading apostrophe; JSON preserves their original contents.

`node tests/recipes.mjs` starts its own loopback server and tests the headless
path, source URLs, a configured page cap, schema drift, and the live lockout.
To exercise the headed grant path, run `tests/chrome-extension.mjs` with
`LMBRIDGE_TEST_RECIPE=1` and the [headed test prerequisites](../../README.md#build-and-test).

## First live Maryland trial

1. Read the current Judiciary conditions and confirm that the planned
   collection is permitted. Contact the Judiciary about an approved route if
   it is unclear. The archived survey records a CAPTCHA policy and official
   channels. It does not establish permission to automate after a human gate.
2. In your own Chrome profile, handle any disclaimer or CAPTCHA and submit a
   permitted, narrow search manually. Keep the first results page open.
   Check the report’s inferred fields in the live UI. Verify the results
   and detail URL patterns, Next behavior, table headers, and detail case ID.
   Confirm the controls resolve to same-origin GET links.
3. Copy the recipe, update the live selectors and evidence, and set
   `live_validated: true` only after that check. Use an appropriate pacing
   value and small caps if needed. A reviewed change must add the exact SHA-256 digest of the approved YAML bytes to APPROVED_LIVE_RECIPES in run.py. A capped run ends with partial captures.
4. Export `LMBROWSER_BACKEND=bridge` and set `LMBRIDGE_TAB` if more than
   one HTTP(S) tab is open. With strict mode, grant the results tab in
   LM Bridge and export the URL and token from the popup. Run
   `python3 packages/recipes/run.py --confirm-live RECIPE.yaml NEW_OUTPUT_DIR`.
   Review the records against the tab. Stop if the site returns a challenge,
   403, or terms notice. The runner does not reopen the search or infer records
   that the site did not return.

The shipped Maryland recipe has `live_validated: false`. The local test
validates the pipeline and fixture mappings only.

For an interactive Maryland rehearsal run `node fixtures/maryland.mjs 8765` and open the printed loopback URL. Accept the fixture disclaimer. Search for `Fixture Cedar` (three exact matches over two pages) or `Fixture%` (501 matches, first 500 accessible). Set MD_FIXTURE_IDLE_SECONDS, MD_FIXTURE_CHALLENGE_AT (results request counts as one) or MD_FIXTURE_DRIFT=1 before starting to exercise stops. Grant the results tab and run with the bridge backend and `--fixture`. The opt-in `npm test -- --chrome --rehearsal` repeats five scenarios with fresh headed and headless Chrome profiles.

The Maryland recipe's `stop_notices` supplies candidate literal HTML substrings for the cap and expiry, matched case-insensitively on each read. `result_ceiling` refuses an otherwise complete export at or above the documented site ceiling even without a notice. Validate those conditions manually before digest approval. A failed capture retains a private capture directory and PARTIAL.json, with no structured export. A refused offline parse removes the run directory. See the operator runbook.
