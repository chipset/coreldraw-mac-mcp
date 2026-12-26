# Production guide

This guide covers the production features added in version 0.6.0: barcodes, extra export formats, print settings, font checks, styles, Graphtec cutting options, the activity log and workflow prompts. Each section shows what to ask your assistant and the tool call it makes, so you can also run the call yourself from the terminal.

Every example assumes CorelDRAW is running with your drawing open, and that `document` is the id from `coreldraw_list_documents`. Run terminal examples from the repository root:

```sh
node examples/client.mjs coreldraw_list_documents '{}'
```

## Before you start

1. **Rebuild after updating.** Pull the new code, then rebuild the native helper and the Graphtec Sender app:

   ```sh
   ./scripts/build-native.sh
   ./scripts/build-sender.sh "$HOME/Applications/Graphtec Sender.app"
   ```

   Restart or reconnect your MCP client so it loads the new tools.

2. **Keep CorelDRAW in front.** Each CorelDRAW call takes about 30 seconds and clicks the Scripts inspector. If another window covers it, the call fails safely with nothing run. Move the window away and ask again.

3. **Undo is your safety net.** Each change is one named Undo step in CorelDRAW (for example *MCP apply style*). After an error, read the activity log (below) before retrying.

## Use the workflow prompts

Clients that support MCP prompts show these as slash commands. They chain the tools in the right order and stop to ask you when a check fails.

| Prompt | What it does | You provide |
| --- | --- | --- |
| `prepare_print_and_cut` | Checks the cut layer, runs preflight and the font check, builds the Graphtec page and job, previews it and sets the print preset | document, job output path, optional cut layer and sheet size |
| `preflight_for_print` | Runs preflight, the font check and the color check, then exports a print PDF if nothing failed | document, PDF output path, optional PDF preset |
| `build_gang_sheet` | Lays out copies of your designs on a new sheet page | document, sheet size, optional quantities |
| `personalize_from_list` | Fills a template with names or other values | document and your list |

In a client without prompts, ask in plain words, for example: *"Preflight my sticker sheet for print and export a PDF/X-4 to ~/Desktop/stickers.pdf."*

## Barcodes and QR codes

Ask: *"Add a QR code for https://example.com/menu, 30 mm wide, at the bottom-left of the page with a 10 mm margin."*

```sh
node examples/client.mjs coreldraw_create_barcode '{"document":"name:Menu","type":"qr","data":"https://example.com/menu","x":10,"y":10,"width":30}'
```

- `type` is `qr`, `code128` or `ean13`.
- `x`/`y` is the lower-left corner; `width` includes the blank quiet zone around the code.
- Linear barcodes (`code128`, `ean13`) also need `height`. Add `"humanReadable": true` to print the text under the bars.
- QR codes take up to 1,000 bytes of text. Raise `errorCorrection` to `Q` or `H` if the code may get scratched or have a logo over it.
- EAN-13 takes 12 digits and adds the check digit for you.

The barcode is a single filled curve, so it stays sharp at any size and needs no barcode font. **Scan a printed test at the final size before a production run.** As a rough guide, keep QR modules at least 0.4 mm and Code 128 bars at least 0.25 mm wide; the tool returns `moduleSize` so you can check.

## Export formats

Ask: *"Export page 1 as a 300 dpi CMYK TIFF to ~/Desktop/proof.tif."*

| Format | Use it for | Extra options |
| --- | --- | --- |
| `pdf` | Print shops and proofs | `pdf.preset` (`pdfx-4`, `pdfx-1a`, `screen`), page range, bleed, marks |
| `png` | Screen previews, transparent artwork | `dpi`, `width`/`height` in pixels, `transparent` |
| `tiff` | High-quality raster for print | `dpi`, pixel size, `imageColor` (`rgb`, `cmyk`, `grayscale`), `transparent` |
| `jpeg` | Small photos and mockups | `dpi`, pixel size, `imageColor` |
| `svg` | Web and other vector apps | — |
| `eps` | Older print and sign workflows | — |
| `dxf` | CAD, laser and CNC software | — |

```sh
node examples/client.mjs coreldraw_export_file '{"document":"name:Proof","path":"/Users/me/Desktop/proof.tif","format":"tiff","dpi":300,"imageColor":"cmyk"}'
```

- The path must be absolute, new (existing files are never overwritten), and end in the format's extension (`.tif`/`.tiff`, `.jpg`/`.jpeg` and so on).
- Add `"scope":"selection"` to export only the selected objects.
- The result reports the file size, and for raster formats the pixel size and color mode read back from the file. Open DXF and EPS files in the receiving software once to confirm they look right there.

## Print settings

The server **never prints**. It only prepares the settings so that printing from CorelDRAW gives the right result.

Ask: *"Show me the print settings for this drawing."*

```sh
node examples/client.mjs coreldraw_get_print_settings '{"document":"name:Stickers"}'
```

This lists the selected printer, every available printer, copies, page range, paper, tiling and printer marks.

To change settings, ask: *"Set this drawing to print page 2 on the Canon, one copy, no crop marks."*

```sh
node examples/client.mjs coreldraw_set_print_settings '{"document":"name:Stickers","printer":"Canon MF660C Series","printRange":"pages","pageRange":"2","copies":1,"cropMarks":false}'
```

Every value is read back after it is set; if CorelDRAW did not accept one, the call fails and names it. Use exact printer names from the get call.

**For print-and-cut pages**, use the preset with the page number of the prepared page:

```sh
node examples/client.mjs coreldraw_set_print_settings '{"document":"name:Stickers","preset":"print-and-cut","page":2}'
```

It prints just that page, one copy, with tiling, crop marks, registration marks, mirror and invert turned off, because extra marks or a shifted image would throw off the cutter's registration.

> **Check the scale yourself.** CorelDRAW on the Mac does not let scripts read or set the print scale. In the Print dialog, choose **As in document** (100%) and make sure *Fit to page* is off before printing a print-and-cut page. Measure the printed marks against the job if you are unsure.

## Fonts

Ask: *"Which fonts does this drawing use, and are any missing?"*

```sh
node examples/client.mjs coreldraw_document_fonts '{"document":"name:Stickers","allPages":true}'
```

The check reads the font of every character in every text object, including text inside groups and PowerClips, so a single word in a different font is caught. The result lists each font, whether it is installed, and the object ids that use it.

CorelDRAW's script font list leaves out some installed fonts, such as Courier, which is built into macOS but hidden from font lists. Before calling a font missing, the check asks macOS whether it can open a font by that name; fonts found that way show `installedBy: "macos"`.

- `status: "pass"` — every font is installed.
- `status: "fail"` — the `missing` list names fonts that are not installed. CorelDRAW is showing a substitute, and the print will not match the design. Install the font, or convert that text to curves on a machine that has it.
- `status: "unknown"` — some text could not be read character by character; see `incomplete`.

To find an installed font name, ask *"Which Helvetica fonts are installed?"*:

```sh
node examples/client.mjs coreldraw_list_fonts '{"query":"helvetica"}'
```

## Styles

Styles let you change a brand color or outline once and have every linked object update.

1. **Create a style from an object you already styled.** Ask: *"Make a style set called Brand Badge from the red rectangle."*

   ```sh
   node examples/client.mjs coreldraw_create_style '{"document":"name:Brand","id":13,"name":"Brand Badge","kind":"set"}'
   ```

   `kind` is `set` (fill, outline and text together), or one of `fill`, `outline`, `character`, `paragraph`, `frame`.

2. **Apply it to other objects.** Ask: *"Apply Brand Badge to these three shapes."*

   ```sh
   node examples/client.mjs coreldraw_apply_style '{"document":"name:Brand","name":"Brand Badge","ids":[14,15,16]}'
   ```

   The tool checks that each object is linked to the style afterwards.

3. **Add a named document color.** Ask: *"Add a color style called Brand Blue, #143CC8."*

   ```sh
   node examples/client.mjs coreldraw_create_color_style '{"document":"name:Brand","name":"Brand Blue","color":"#143CC8"}'
   ```

4. **See what the document has** with `coreldraw_list_styles`.

To restyle everything later, edit the style in CorelDRAW's **Object Styles** docker; linked objects follow. Style names starting with `~` belong to CorelDRAW and are hidden. CorelDRAW does not report color style names back to scripts on the Mac, so the list shows color styles by color only, and a duplicate color style name cannot be detected.

## Graphtec cutting options

`coreldraw_prepare_graphtec_job` and the Graphtec Sender app accept cutting options for stickers and labels. Ask: *"Prepare the cut job with nearest-path ordering, 0.5 mm overcut and a weeding box with weeding lines."*

| Option | What it does | When to use |
| --- | --- | --- |
| `cutOrder: "nearest"` | Cuts the closest shape next instead of in drawing order | Large sheets, to cut faster and drag the media less |
| `overcutMm` | Cuts a little past the start of each closed shape | Corners or start points that do not fully separate |
| `weedMarginMm` | Adds a box around all designs, this far out | Kiss-cut sheets you weed by hand |
| `weedLines: true` | Adds lines through the gaps between designs (needs a weed box) | Big sheets, so the waste peels off in strips |

Weed lines and the box are cut after the designs. In the Sender app these are under **Cutting options**, and the preview shows weeding as dashed blue lines. The full print-and-cut workflow, from preparing the page to aligning the marks, is in [graphtec-print-cut.md](graphtec-print-cut.md).

## Activity log and progress

Every call that changes a drawing or writes a file is recorded in `~/Library/Logs/coreldraw-mcp/activity.jsonl`, with the Undo step name and the outcome. Ask: *"What did you change in CorelDRAW in the last hour?"* The assistant reads the `coreldraw://activity` resource for the last 50 entries.

If an entry says `uncertain: true`, the change may have partly happened. Look at the drawing and use **Edit → Undo** with the named step before trying again. Set `CORELDRAW_ACTIVITY_LOG=off` in the server environment to turn the log off.

Clients that support progress show when a call is waiting for an earlier one, when it is running in CorelDRAW, and each stage of Graphtec preparation.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| "Script was not run" or a covered-window error | Bring CorelDRAW to the front, move other windows off the Scripts inspector, and ask again. Nothing changed. |
| A call failed after "Running in CorelDRAW" | Check the activity log and the drawing. Undo the named step if needed. |
| `Output target already exists` | Pick a new file name; files are never overwritten. |
| `Print settings did not stick` | The printer driver rejected that value. Set it in the Print dialog instead. |
| Font check says a font is missing but text looks fine | CorelDRAW is showing a substitute. Install the exact font before printing. |
| Requests block after a crash | Quit CorelDRAW and call `coreldraw_recover_bridge` (see the README's recovery section). |
