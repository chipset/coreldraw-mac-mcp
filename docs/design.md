# Architecture

The server exposes CorelDRAW's JavaScript `host` object model through a local MCP
stdio connection. A Swift helper controls the macOS Scripts inspector through
Accessibility. It loads a request-specific script, runs it once, and returns the
matching JSON alert to the Node process. There are no external npm or Swift packages.

The validated host is English CorelDRAW 2021 (23.1.0.389) on Apple Silicon macOS.
Other versions and languages need separate native validation. The bridge requires a
licensed application, an unlocked desktop and a drawing with the Scripts inspector
available; it is not a headless rendering service.

## Components

| Component | Responsibility |
| --- | --- |
| `src/server.mjs` | JSON-RPC, MCP initialization, tool/resource discovery, cancellation and image responses |
| `src/tools.mjs` | Tool catalog, bounded input validation and operation dispatch |
| `src/document.mjs` | Document selectors, scalar snapshots, group traversal and named Undo groups |
| `src/document-lifecycle.mjs` | Exact open, activation, clean close, in-place save and history calls |
| `src/editor.mjs` | Vector creation, styling, layout, selection and native effects |
| `src/advanced-artwork.mjs` | Bitmap trace, curve node editing and exterior cut paths |
| `src/advanced-style.mjs` | Multistop gradients, drop shadows and PowerClip operations |
| `src/object-operations.mjs` | Duplication, deletion, curve conversion and text read/write |
| `src/object-labels.mjs` | CDR-bound label manifests and StaticID resolution after reopen |
| `src/pages.mjs` | Paginated pages, page changes, layer activation and verified layer flags |
| `src/inspection.mjs` | Bounded search, curve metadata and pass/fail/unknown checks |
| `src/print-production.mjs` | Named spot palette, fill and outline inspection and styling |
| `src/files.mjs` | Import/export/save builders and destination preflight |
| `src/gang-sheet.mjs` | Bounded patch placement and copy verification on a separate page |
| `src/workflows.mjs` | Editable scenes, personalization, dimensions and cut-line styling |
| `src/bridge.mjs` | Serialized execution, private request files and output verification/publication |
| `native/Sources/CorelBridge/` | Accessibility, cross-process locking, correlated responses and recovery state |
| `examples/accept-production.mjs` | Native disposable production fixtures and a reproducible evidence log |

## Execution boundaries

Inputs are encoded as JSON data into a native function body. Structured mutations
require an explicit document selector when multiple drawings are open, activate the
target, and use a named Undo group. New object operations resolve all requested IDs
before editing. Undo groups are not transactions; partial failures retain completed
IDs where available and require inspection.

The Node queue serializes requests within a process. A per-user native lock
serializes across processes. Cancellation before dispatch prevents execution; after
dispatch, the bridge observes until a terminal result or deadline. Indeterminate
operations are never retried automatically.

The helper raises the Scripts window and checks the actual input target before
activation. It refuses unrelated modal dialogs and unmanaged script-name collisions.
A status probe uses the same current click point and reports a covering application
when macOS can identify the window at that point. It reads Accessibility state
without bringing windows forward or generating events.
A durable in-flight record blocks later scripts after a crash or missing terminal
alert until explicit recovery. Recovery refuses while CorelDRAW is running. Native
response envelopes are limited to 256 KiB of UTF-8 JSON.

## Files and native limitations

Save As refuses existing destinations, supplies native no-overwrite options and
verifies source identity, object counts, resulting path and CDR container bytes.
Save in place uses the exact existing CDR and verifies native dirty-state and
filesystem evidence. It cannot detect every edit by an external writer while
CorelDRAW controls the actual save.
Exports use private staging paths, verify format signatures and publish through an
atomic no-clobber link. These checks do not establish visual fidelity.

Some Corel proxies report callable methods as `typeof === 'undefined'`. Support is
determined by actual calls and postflight results. Shape-name writes can be ignored
on this Mac. Scene manifests retain logical labels. The object-label tools can
resolve the labels to fresh StaticIDs after reopening the same unchanged CDR.

Inspection is bounded by item count, depth and serialized size. Preflight can
inspect selected pages, PowerClips, available fonts and exact supported duplicate
geometry. Unavailable measurements produce unknown results. Axis-aligned bitmap
bounds alone cannot establish effective DPI, and font availability cannot establish
substitution history. Physical output requires separate validation.

Trusted `run_javascript` code has the full powers of Corel scripts and can bypass
structured document targeting, Undo and destination checks.

## Verification

`npm test` exercises protocol behavior, schemas, generated operations against host
doubles, files, cancellation and output bounds. Swift tests exercise response
correlation and durable recovery. These tests do not require CorelDRAW and do not
establish native API support.

The opt-in acceptance scripts under `examples/` call the real bridge with a running
CorelDRAW application. They create disposable drawings and timestamped artifacts,
record results and stop on unexpected failure. Native support must be established
from those results separately from automated test success.
