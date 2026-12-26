# CorelDRAW MCP for macOS

A local [Model Context Protocol](https://modelcontextprotocol.io/) server that lets an AI assistant inspect and edit CorelDRAW drawings on macOS. Create editable geometry and text, manage documents, personalize artwork, inspect production details, and save or export through **87 tools**.

**0.7.1** improves batch failure reporting, verifies painted CutContour strokes in exported PDFs, and protects long cutter transfers. Rebuild the native helper and Graphtec Sender when updating from source. Re-prepare older jobs with gutter cuts that lack printable artwork bounds.

**New in 0.7.0:** faster CorelDRAW calls, `coreldraw_batch` for several steps in one call, a 24-hour font list cache, print placement (100% scale) checks with a page-larger-than-paper warning, applying color styles, CutContour PDFs for Roland, Summa and Mimaki RIPs, sticker bleed, personalization from a CSV file, and automatic tests on GitHub.

**New in 0.6.0:** QR codes and barcodes, TIFF/JPEG/EPS/DXF export, print settings with a print-and-cut preset (it never prints), missing-font checks, object and color styles, Graphtec weeding and cut ordering, an activity log, progress updates and workflow prompts. Start with the **[production guide](docs/production-guide.md)**: it shows what to ask your assistant and the exact tool call for each feature.

The server uses Node.js built-ins and a small Swift Accessibility helper to run JavaScript through CorelDRAW's Scripts inspector. Your MCP client starts it on demand over **stdio**; there is no web service to deploy or listening port to configure.

## Graphtec print-and-cut

Version 0.6.0 adds weeding boxes and lines, nearest-path cut ordering and overcut; see [Cutting options](docs/graphtec-print-cut.md#cutting-options).


Version 0.4.0 adds a **Graphtec Sender** Mac app and CorelDRAW registration-mark
preparation. It copies artwork to a new page, adds printable Type 2 marks, and keeps
the cut paths nonprinting. The sender previews and exports jobs and can send
geometry over TCP after manual four-point alignment on the CE8000.

Version 0.5.0 adds offline GP-GL preflight and a 10 mm pen calibration job with a printable reference sheet. `coreldraw_preflight_graphtec_job` reports the quantized plot bounds, maximum rounding error, and program digest from a saved job without contacting the plotter.

```sh
./scripts/build-sender.sh
open 'dist/Graphtec Sender.app'
```

Automatic optical ARMS scanning is not implemented; direct CE8000 network cutting
still needs physical pen-test validation. Socket delivery does not establish cut
completion. No Illustrator or CM5 dependency is required. Read the
[workflow and first-use checks](docs/graphtec-print-cut.md) and
[sender app guide](sender/README.md) before sending a job.

## Updating

After pulling a new version, rebuild both native pieces, then restart or reconnect your MCP client:

```sh
./scripts/build-native.sh
./scripts/build-sender.sh "$HOME/Applications/Graphtec Sender.app"
```

## Requirements

- macOS 13 or later.
- Node.js 22 or later.
- Xcode Command Line Tools with Swift 5.9 or later (`xcode-select --install`).
- A licensed CorelDRAW installation with JavaScript scripting support and an **English UI**.
- An unlocked desktop, CorelDRAW running, and an open drawing for drawing tools.
- macOS Accessibility permission for the application hosting the helper.

The tested environment is **Apple Silicon with CorelDRAW 2021, version 23.1.0.389**. Other CorelDRAW releases, UI languages, and Intel Macs are unverified. CorelDRAW is a separate commercial product and is not included.

## Build and connect

Open a terminal in this repository's root directory and build the native helper:

```sh
./scripts/build-native.sh
```

No npm dependency installation or third-party Swift packages are needed. The build creates `native/coreldraw-bridge`.

Start CorelDRAW and open a drawing. In **System Settings → Privacy & Security → Accessibility**, allow the application hosting the helper, such as your terminal or MCP client. Keep the desktop unlocked. Check readiness and the available drawings:

```sh
node examples/client.mjs coreldraw_status '{}'
node examples/client.mjs coreldraw_list_documents '{}'
```

`coreldraw_status` reports the current `scriptInspector.state` without launching or activating CorelDRAW. A detected covering application includes its name and process ID when available. `ready` means the managed script row was visible in the foreground at the moment of the check. When CorelDRAW is open, `scriptRowNotVisible` can also mean the Scripts tree is collapsed. The bridge checks the window again before it clicks. Close any unrelated modal dialog and leave CorelDRAW in front while a request runs.

### Codex

Run this from the repository root so registration records your actual absolute paths:

```sh
codex mcp add coreldraw -- "$(command -v node)" "$PWD/src/server.mjs"
codex mcp get coreldraw
```

Reconnect or restart the MCP client to load the registration. The client launches the server as needed; a separate `npm start` session is unnecessary.

### Other MCP clients

Use your client's stdio server configuration, replacing both paths with absolute paths on your Mac:

```json
{
  "mcpServers": {
    "coreldraw": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/coreldraw-mcp/src/server.mjs"]
    }
  }
}
```

## Try a targeted drawing

In your assistant, ask: “List my CorelDRAW documents, inspect the drawing I choose, create an editable sign on its active page, and preview it.” Have it use the document selector and object IDs returned by the tools.

The following terminal example creates a **new** drawing, styles the exact rectangle and text it creates, then exports a PNG preview. Run it from the repository root with CorelDRAW ready. It calls the real server and changes the drawing:

```sh
node --input-type=module <<'JS'
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function call(name, args) {
  const result = JSON.parse(execFileSync(process.execPath,
    ['examples/client.mjs', name, JSON.stringify(args)], { encoding: 'utf8' }));
  if (result.isError) throw new Error(JSON.stringify(result.content));
  return JSON.parse(result.content.find(item => item.type === 'text').text);
}

const stamp = Date.now();
const created = call('coreldraw_create_document', {
  name: `MCP sign ${stamp}`, width: 160, height: 80
});
const document = created.document.id;
const panel = call('coreldraw_create_rectangle', {
  document, x: 10, y: 10, width: 140, height: 60
});
call('coreldraw_style_objects', {
  document, ids: [panel.shapeId], fill: '#183D43', outline: { color: 'none' }
});
const title = call('coreldraw_create_text', {
  document, x: 25, y: 35, text: 'HELLO, COREL'
});
call('coreldraw_style_text', { document, ids: [title.shapeId], size: 24, bold: true });
call('coreldraw_style_objects', { document, ids: [title.shapeId], fill: '#FFFFFF' });
const path = join(tmpdir(), `coreldraw-sign-${stamp}.png`);
console.log(call('coreldraw_preview', { document, path, width: 1200, height: 600 }));
JS
```

The example leaves the editable drawing open and prints the preview location. MCP clients also receive preview image content and decide how to display it.

### Documents, IDs, and units

Call `coreldraw_list_documents` first and pass a returned `id` as `document`. Saved selectors look like `path:/absolute/drawing.cdr`; unsaved selectors look like `name:Drawing`. Edits require an explicit selector when multiple drawings are open. Save As always requires one. Ambiguous selectors fail rather than picking a drawing.

Save As or renaming changes the selector; use the returned `document.id` or list documents again. Object `shapeId` values are native **StaticIDs**, valid for the object's lifetime. Use IDs returned by creation or inventory. They resolve on the selected drawing's **active page**, including group descendants. Refresh inventory after changing pages, replacing geometry, or reopening a CDR.

New drawings use millimeters. Coordinates, geometry dimensions, outline widths, and contour offsets use current document units. Rectangle and ellipse x/y values describe lower-left bounds. Path points and cubic control points are absolute coordinates. Text sizes use points, rotation uses degrees, and transparency ranges from 0 to 100 percent. Changing units does not rescale existing artwork.

## Tool catalog

All names below are the complete MCP tool names. Read-only MCP resources `coreldraw://reference` and `coreldraw://tools` expose guidance and current input schemas without running native code.

| Group | Tools |
| --- | --- |
| Documents and scripting | `coreldraw_status`, `coreldraw_recover_bridge`, `coreldraw_list_documents`, `coreldraw_inspect_document`, `coreldraw_create_document`, `coreldraw_open_document`, `coreldraw_activate_document`, `coreldraw_close_document`, `coreldraw_save_document`, `coreldraw_undo`, `coreldraw_redo`, `coreldraw_run_javascript` |
| Geometry and layers | `coreldraw_create_rectangle`, `coreldraw_create_ellipse`, `coreldraw_create_text`, `coreldraw_create_path`, `coreldraw_create_polygon`, `coreldraw_list_layers`, `coreldraw_create_layer` |
| Styling and layout | `coreldraw_list_objects`, `coreldraw_select_objects`, `coreldraw_style_objects`, `coreldraw_style_text`, `coreldraw_transform_objects`, `coreldraw_arrange_objects`, `coreldraw_group_objects`, `coreldraw_order_objects`, `coreldraw_combine_shapes`, `coreldraw_contour` |
| Files and previews | `coreldraw_save_as`, `coreldraw_import_file`, `coreldraw_export_file`, `coreldraw_preview` |
| Reusable workflows | `coreldraw_set_units`, `coreldraw_add_dimension`, `coreldraw_set_cut_line`, `coreldraw_create_scene`, `coreldraw_personalize_batch`, `coreldraw_scene_batch`, `coreldraw_create_gang_sheet` |
| Pages and layer control | `coreldraw_list_pages`, `coreldraw_add_pages`, `coreldraw_activate_page`, `coreldraw_set_page_size`, `coreldraw_rename_page`, `coreldraw_activate_layer`, `coreldraw_set_layer_properties` |
| Object and text operations | `coreldraw_duplicate_objects`, `coreldraw_delete_objects`, `coreldraw_convert_to_curves`, `coreldraw_get_text`, `coreldraw_set_text` |
| Artwork editing and cutting | `coreldraw_trace_bitmap`, `coreldraw_edit_curve_nodes`, `coreldraw_join_curve_nodes`, `coreldraw_simplify_curve`, `coreldraw_create_exterior_cut` |
| Advanced styling | `coreldraw_set_fountain_fill`, `coreldraw_create_drop_shadow`, `coreldraw_inspect_powerclip`, `coreldraw_add_to_powerclip`, `coreldraw_extract_powerclip` |
| Inspection and production | `coreldraw_find_objects`, `coreldraw_inspect_curve`, `coreldraw_production_preflight`, `coreldraw_list_spot_palettes`, `coreldraw_inspect_print_colors`, `coreldraw_apply_spot_color` |
| Object labels | `coreldraw_save_object_labels`, `coreldraw_resolve_object_labels` |
| Graphtec print-and-cut | `coreldraw_prepare_graphtec_job`, `coreldraw_preflight_graphtec_job` |
| Barcodes | `coreldraw_create_barcode` |
| Printing, fonts and styles | `coreldraw_get_print_settings`, `coreldraw_set_print_settings`, `coreldraw_list_fonts`, `coreldraw_document_fonts`, `coreldraw_list_styles`, `coreldraw_create_style`, `coreldraw_apply_style`, `coreldraw_create_color_style`, `coreldraw_apply_color_style` |
| Print-and-cut RIPs and stickers | `coreldraw_mark_cut_contour`, `coreldraw_export_cut_contour_pdf`, `coreldraw_add_bleed` |
| Several steps and data | `coreldraw_batch`, `coreldraw_personalize_from_csv` |

### Files and previews

- `coreldraw_save_as` saves to a **new absolute `.cdr` path** with an existing parent directory. It uses native overwrite protection and verifies the resulting association and CDR bytes.
- `coreldraw_save_document` saves an exact `path:` CDR in place. A modified drawing must become clean and the file must show evidence of a write. `coreldraw_close_document` requires a clean drawing. Lifecycle calls still need the running Scripts inspector.
- `coreldraw_import_file` imports nonempty regular local CDR, PDF, SVG, PNG, or JPEG files. Symbolic-link sources are refused.
- `coreldraw_export_file` exports **PNG, TIFF, JPEG, SVG, EPS, DXF or PDF** to a new absolute path. All formats except PDF export the active page by default. Use `scope: "selection"` with a nonempty selection in the active drawing to export those objects. PDF uses the saved settings or the `pdf` options for compatibility, page scope, spot handling, marks, bleed, and text output. The bridge verifies these settings through the native API, then restores the original settings. PNG, TIFF and JPEG take `dpi` and pixel sizes; TIFF and JPEG also take `imageColor` (`rgb`, `cmyk` or `grayscale`), and the bridge reads the file header to confirm the pixel size and color channels. EPS and DXF are checked for their header and end markers. File checks establish the file format only: PDF/X conformance, output plates and how other software reads an EPS or DXF need their own checks.
- `coreldraw_preview` writes a new PNG and returns an MCP image plus metadata. It supports the same page and selection scopes. Inline images are limited to 16 MiB.

### Barcodes

`coreldraw_create_barcode` draws a QR code, Code 128 or EAN-13 barcode as one filled native curve, with no fonts or plug-ins involved. Give the lower-left `x`/`y` and full `width` in document units, quiet zone included; linear barcodes also need `height`. QR codes use byte mode (UTF-8, up to 1,000 bytes) at error correction L, M (default), Q or H, and choose the smallest version that fits. Code 128 accepts printable ASCII and packs digit runs automatically. EAN-13 accepts 12 digits and adds the check digit, or 13 digits with a correct one. `humanReadable: true` groups the text under a linear barcode.

The encoders are checked by decoding their output with the macOS Vision framework: run `npm run verify:barcodes`. Scan a printed sample at its final size before production, especially for small modules or colored bars.

### Printing, fonts and styles

The server never prints. `coreldraw_get_print_settings` reads a document's printer, copies, page range, paper, placement (As in document = 100%, or Fit to page), tiling and printer marks, lists the available printers, and checks whether the page fits on the paper. `coreldraw_set_print_settings` changes them, reads them back and fails if a value did not stick. Its `print-and-cut` preset selects a single page, one copy, As in document (100%), and turns off tiling, crop marks, registration marks, mirror and invert, so the Graphtec marks print where the job expects them. It warns when the page is larger than the paper. Still check the Print dialog shows **As in document** before printing.

`coreldraw_list_fonts` lists the installed fonts. `coreldraw_document_fonts` reads the font of every character of every text object on the chosen pages, including text in groups and PowerClips, and reports fonts that are not installed. Fonts missing from CorelDRAW's own font list are checked with macOS first, because CorelDRAW leaves out some hidden system fonts such as Courier. CorelDRAW shows a substitute for a missing font, and the print will not match the design until the font is installed.

`coreldraw_create_style` makes a named object style (`fill`, `outline`, `character`, `paragraph` or `frame`) or a style set from a shape, and `coreldraw_apply_style` links shapes to it and checks each link, so a later change to the style updates every linked shape. `coreldraw_create_color_style` adds a named document color, `coreldraw_apply_color_style` fills or outlines shapes with it and reports whether each one is linked, and `coreldraw_list_styles` lists all three kinds.

### Print-and-cut RIPs, bleed and CSV data

`coreldraw_mark_cut_contour` requires visible, printable layers for RIP output and checks the named spot outline, width, overprint, and requested fill removal. `coreldraw_export_cut_contour_pdf` uses the native helper to check for a painted stroke in the named separation on every output page. Rebuild the helper after upgrading. A result with `spotColor.found: null` requires inspection of the saved PDF.

`coreldraw_add_bleed` measures bounding-box margins. Check curved edges and transparent regions visually. `coreldraw_personalize_from_csv` reads up to 100 rows per call. `coreldraw_batch` runs up to 50 tools in one call. See the [production guide](docs/production-guide.md) for examples.

### Gang sheets

Use `coreldraw_create_gang_sheet` with an explicit `document`, sheet dimensions in millimeters, and `items` such as `[{"ids":[11,12],"quantity":4},{"ids":[13],"quantity":2}]`. Each set of top-level object IDs makes one patch. Include the distinct cut contour in the same set as its printable artwork. The tool fits copies onto a new page at original size and preserves source layer flags. It uses height-sorted shelf packing with no rotation. The report identifies whether native outline bounds were available. Allow clearance for artwork effects when the report uses geometry bounds.

Save As, export, and preview **require new destinations**. Exports stage and check format bytes before publishing. Confirm the visual result separately when artwork fidelity matters.

### Limits and production checks

Object duplication, deletion, conversion to curves, and text replacement accept up to 200 root IDs. Duplication returns at most 200 copy summaries and creates at most 10,000 objects including descendants. Ancestor/descendant overlaps are refused. Other tools have their own schema limits.

Object inventory returns at most 1,000 objects and reports truncation. `coreldraw_get_text` defaults to 10,000 characters and allows up to 30,000; check `length` and `truncated`. Mutation summaries shorten names and text to 64 characters. Page lists are paginated with a maximum of 100 items per call and a `nextOffset` cursor.

Inspection and preflight have traversal, pagination, and byte bounds. The default scope is the active page and its groups. Opt in to `pages` or `allPages`, `includePowerClips`, `checkFonts`, and `checkDuplicateGeometry`. Font checks verify current availability of each story's main font and leave substitution history unknown; `coreldraw_document_fonts` also covers mixed fonts within one text object. Duplicate checks cover exact supported line and Bézier geometry. Bitmap DPI remains unknown when the native data cannot establish the effective pixel geometry. A pass applies to the reported scope and checks.

Dimension annotations are editable lines and text. The exterior cut tool checks for one closed path and creates a separate curve. Spot-ink tools apply and read back named native swatches. Machine settings and physical output are verified at the cutter or by the print provider.

CorelDRAW 2021 on Mac confirmed a three-stop linear fountain fill, a native drop shadow, and a one-loop exterior cut with a 2 mm offset. Mesh-fill and bevel authoring have no verified scripting path on this installation. PowerClip edits target top-level objects, and inspection can also read grouped frames. Native coverage for the new wrappers is partial.

### Reusable names and personalization

On the tested Mac release, native shape-name writes are silently ignored and custom ObjectData string writes are unsupported. Creation responses preserve logical labels with `namePersistence:"manifest"` and report the actual `nativeName`. Save scene responses as JSON manifests alongside the CDR; those labels have no CDR persistence guarantee.

Scenes return `groupId`, `namedShapes`, and `textFields`. Pass the returned `textFields` as `personalize_batch.fields` to identify text explicitly. StaticIDs can change after reopening; inspect the drawing and rebuild the manifest before reusing it. See [editor examples](docs/editor-expansion.md) for paths, styles, templates, JSON scenes, and personalization.

After saving a clean CDR, pass the scene's `namedShapes` as `labels` to `coreldraw_save_object_labels`. Include `groupId` if the labels belong to a personalization group. After reopening, `coreldraw_resolve_object_labels` can refresh the IDs for the same unchanged CDR and recorded page. New manifests compare physical geometry across supported display units. Version 1 manifests require the original units. Activate the returned page before using the resolved IDs. Create a fresh manifest after changing the drawing.

## Execution, errors, and recovery

The helper writes a managed `CorelDrawMCP.js` into CorelDRAW's User Scripts directory, runs it once through Accessibility, reads a request-specific JSON alert, and leaves an idle script. It refuses to overwrite an existing unmanaged script of that name. Earlier releases used `CodexMCP.js`; the helper removes that file once it confirms the file is its own and no recovery is pending. Before dispatch, it checks that the actual click point belongs to CorelDRAW's Scripts window. Covered targets fail before execution.

Native execution is serialized across server instances. Stdout carries MCP messages; diagnostics go to stderr. Structured edits use named Undo groups, which **do not provide transactions or rollback**. Native failures can leave partial edits. Batch responses report completed work, surviving IDs, the failed index, and unattempted items. Inspect both the response and drawing before retrying; use CorelDRAW's Undo when appropriate.

### Activity log

If a confirmed native call encounters a cleanup problem, its primary response is followed by a separate `warnings` block. Check `executionConfirmed` and `recoveryRequired` before attempting any further work. The activity log records these warnings alongside the original outcome. JavaScript arguments in individual and batched calls are reduced to a digest and length before logging.

Every tool call that can change a drawing or write a file is appended to `~/Library/Logs/coreldraw-mcp/activity.jsonl` once it reaches CorelDRAW. Each line records the time, duration, tool, document, Undo group name, arguments, outcome (`ok`, `partial` or `error`), any error, and a bounded copy of the result. Errors whose wording says the drawing may already have changed are marked `uncertain: true`. Raw JavaScript is recorded by SHA-256 and length only. Read-only calls are not logged. The file rolls over to `activity.1.jsonl` past 5 MB.

MCP clients can read the last 50 entries from the `coreldraw://activity` resource, which is the first thing to check after an error and before retrying.

### Progress and prompts

When a client sends a progress token with a tool call, the server sends MCP progress notifications: when a request is waiting behind another one, when it starts in CorelDRAW, at each stage of Graphtec preparation, and every 5 seconds while it runs.

The server also offers MCP prompts that walk through common workflows with these tools: `prepare_print_and_cut`, `preflight_for_print`, `build_gang_sheet` and `personalize_from_list`. In clients that support prompts they usually appear as slash commands.

**A timeout or error after activation can mean the drawing already changed. There are no automatic retries.** A durable in-flight record blocks later scripts if no matching terminal response was observed, including after a crash. To recover:

1. Inspect the drawing and save any work you need.
2. **Quit CorelDRAW.** Recovery refuses while it is running.
3. Call `coreldraw_recover_bridge` or clear the interlock from the repository root in the logged-in macOS desktop session:

   ```sh
   native/coreldraw-bridge recover com.corel.coreldrawsuite.2021.coreldraw
   ```

4. Restart CorelDRAW and check status before continuing.

For a custom installation, use its bundle ID in the recovery command. Do not delete the in-flight record to force another script while one could still be running. Cancellation before dispatch prevents execution; cancellation after dispatch keeps observing until completion or deadline. Cancellation does not undo edits.

`coreldraw_run_javascript` runs trusted code with the full Corel script API. It can edit other drawings or write arbitrary files and bypass structured targeting, Undo, and no-overwrite restrictions. Supply only code you trust.

## Configuration

Set environment variables in your MCP client's server configuration before it launches the process.

| Variable | Default / behavior |
| --- | --- |
| `CORELDRAW_BUNDLE_ID` | `com.corel.coreldrawsuite.2021.coreldraw` |
| `CORELDRAW_SCRIPT_DIR` | `~/Library/Application Support/Corel/CorelDRAW Graphics Suite 2021/Draw/Scripts` |
| `CORELDRAW_HELPER` | The built `native/coreldraw-bridge` inside this repository |
| `CORELDRAW_TIMEOUT_SECONDS` | `30`; supported native execution range is 1–120 seconds |
| `CORELDRAW_DEBUG` | Set to `1` for native Accessibility diagnostics |
| `CORELDRAW_ACTIVITY_LOG` | `~/Library/Logs/coreldraw-mcp/activity.jsonl`; set a path to move it or `off` to disable it |
| `CORELDRAW_PROGRESS_INTERVAL_MS` | `5000`; how often a running call sends a progress update |
| `CORELDRAW_TIMING` | Set to `1` to log how long each step of a CorelDRAW call took, on stderr |
| `CORELDRAW_CACHE_DIR` | `~/Library/Caches/coreldraw-mcp`; where the font list cache is kept |
| `CORELDRAW_DATA_DIR` | `~/Library/Application Support/coreldraw-mcp`; where generated spot color palettes are written |

The bundle ID and scripts directory must refer to the same installed CorelDRAW version. Changing them does not establish support for that release. For example, a different release needs both set together, following its own bundle identifier and `CorelDRAW Graphics Suite <year>` folder:

```json
"env": {
  "CORELDRAW_BUNDLE_ID": "com.corel.coreldrawsuite.<year>.coreldraw",
  "CORELDRAW_SCRIPT_DIR": "/Users/you/Library/Application Support/Corel/CorelDRAW Graphics Suite <year>/Draw/Scripts"
}
```

Find the bundle ID with `osascript -e 'id of app "CorelDRAW <year>"'`.

Exports and Graphtec files are first written to a hidden `.coreldraw-export-*` or `.graphtec-write-*` folder beside the destination, then published without overwriting. Those folders are removed afterwards, but a crash or forced quit can leave one behind; it is safe to delete.

## Development and verification

Use `npm run native:production` with CorelDRAW open on an unlocked desktop to run the disposable production checks. The suite writes a JSON summary, call log, and generated files to a unique output directory. Supply both `--spot-palette` and `--spot-name` after `--` to verify a named spot stroke in a PDF. The PDF check is recorded as skipped when those options are omitted. The suite uses synthetic fixtures and does not contact a cutter.

GitHub Actions runs `npm run check`, `npm test`, both Swift test suites and release builds on a Mac runner for every push and pull request (`.github/workflows/test.yml`). Nothing there talks to CorelDRAW or a cutter.

Run the noninteractive checks from the repository root:

```sh
npm test
npm run check
swift test --package-path native --scratch-path "$HOME/Library/Caches/coreldraw-mcp/test-build"
```

Protocol tests, JavaScript object-model doubles, and Swift tests do not establish native API support or visual quality. Live CorelDRAW acceptance is separate and **opt-in**:

```sh
node examples/accept-expansion.mjs
npm run native:consolidation
```

These runners require a ready CorelDRAW session. Each creates a uniquely named disposable drawing and timestamped artifacts under `artifacts/`, retains evidence, and stops on unexpected failure. They do not automatically retry native mutations or close the disposable drawing. The presence of a runner is not a claim that every native operation passes.

See the [architecture notes](docs/design.md) and [editor examples](docs/editor-expansion.md) for implementation details and native API limitations.

## License

[MIT](LICENSE). CorelDRAW and its related trademarks belong to their respective owners.
