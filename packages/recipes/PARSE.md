# Parser stage for saved case-search pages

`parse-court.lms` reads local HTML files and a capture manifest. It uses
`lmhtml` for DOM extraction, then LMScript to validate the selected tables,
normalize cell text, and write JSON and CSV. The input contract is demonstrated
by synthetic pages under [fixtures/court](../../fixtures/court/). The CSS selectors and
header names describe those fixtures. A real capture needs its own verified
selector mapping.

## Build and run

Use a recent LMScript compiler and the source build of `lmhtml`. The tested
host reports `lmhtml 0.7.6`. From the lmhtml checkout, with CMake, Ninja, a C++
compiler, Python 3, and a matching `lmscript` installed:

```sh
scripts/sync-lexbor.sh
LMSCRIPT_BIN="$(command -v lmscript)" ./test.sh
```

The example uses the locally built mono compiler for full host signature parity.
A compatible installed compiler can also be supplied through `LMSCRIPT_BIN`.
The Linux suite checks the host’s glibc compatibility floor. Run it in an
older build environment such as Ubuntu 22.04 if the workstation links
against newer glibc symbols.

To run just the parser, put the built `lmhtml` on PATH. From the repository root:

```sh
export PATH="$HOME/repos/lmctl-ai/lmhtml/build:$PATH"
out="$(mktemp -d)"
lmscript packages/recipes/parse-court.lms \
  fixtures/court/pages.json fixtures/court "$out"
ls "$out"
```

For an optional browser capture walkthrough, serve the same folder on
loopback:

```sh
node fixtures/server.mjs 8765
```

Open `http://127.0.0.1:8765/court/index.html`, submit the sample company form, and follow the
two **Next page** links. Each result links to a synthetic case detail.

## Recipe handoff

1. The browser step saves each results or detail page with `lmbrowser html PATH`
   or the bridge's HTML and save endpoints. Capture the exact URL at the time of
   the HTML dump, including any query string. The bridge's HTML response already
   contains the URL and HTML from the same tab read. Stop capture if the site
   presents an access restriction.
2. Record each saved file in a JSON manifest. Each entry has `kind` (`results`
   or `detail`), a local `.html` basename in the input directory, and the
   captured `source_url`. See [pages.json](../../fixtures/court/pages.json).
3. Run `lmscript packages/recipes/parse-court.lms MANIFEST INPUT_DIR OUTPUT_DIR` against
   that capture. Use a fresh output directory for each run. The parser reads
   the local snapshot, preserves the supplied URL, and never follows links.
   Missing tables, unexpected headers or row widths, and missing detail case IDs
   fail before output is written. An explicitly present table with zero data
   rows yields a header-only CSV.
4. Hand off `records.json`, `cases.csv`, `parties.csv`, and `docket.csv`.
   The JSON also keeps page metadata and the raw `next_href`. `case_id`
   connects result rows to detail rows. Each record retains the URL of the
   page it came from. Relative links stay as captured in `detail_href` and
   `next_href`. Treat extracted CSV fields as text when importing into a
   spreadsheet.

The fixture yields three case rows from three results pages, three parties, and
three docket entries from three detail pages. Cell normalization collapses
whitespace and keeps empty cells and decoded entity text. The fixture and
parser use ordinary table rows with one cell per column.
