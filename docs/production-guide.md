# Production guide

This guide covers the production features added in versions 0.6.0 and 0.7.0: barcodes, extra export formats, print settings, font checks, styles, CutContour PDFs for print-and-cut RIPs, sticker bleed, personalization from a CSV file, running several steps in one call, Graphtec cutting options, the activity log and workflow prompts. Each section shows what to ask your assistant and the tool call it makes, so you can also run the call yourself from the terminal.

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

2. **Keep CorelDRAW in front.** Each CorelDRAW call clicks the Scripts inspector and takes several seconds. If another window covers it, the call fails safely with nothing run. Move the window away and ask again. To do several things at once, ask for them together: the assistant can send them as one batch (see [Several steps in one call](#several-steps-in-one-call)).

3. **Undo is your safety net.** Each change is one named Undo step in CorelDRAW (for example *MCP apply style*). After an error, read the activity log (below) before retrying.

## Use the workflow prompts

Clients that support MCP prompts show these as slash commands. They chain the tools in the right order and stop to ask you when a check fails.

| Prompt | What it does | You provide |
| --- | --- | --- |
| `prepare_print_and_cut` | Checks the cut layer, runs preflight and the font check, builds the Graphtec page and job, previews it and sets the print preset | document, job output path, optional cut layer and sheet size |
| `preflight_for_print` | Runs preflight, the font check and the color check, then exports a print PDF if nothing failed | document, PDF output path, optional PDF preset |
| `build_gang_sheet` | Lays out copies of your designs on a new sheet page | document, sheet size, optional quantities |
| `personalize_from_list` | Fills a template with names or other values | document and your list, or the path of a CSV file |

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

This lists the selected printer, every available printer, copies, page range, paper, placement, tiling and printer marks. `scale` says whether the page prints at 100% (`placement: "as-in-document"`) or is scaled (`"fit-to-page"`), and `pageFit` compares the page with the paper. Pass `page` to check a page other than the active one.

To change settings, ask: *"Set this drawing to print page 2 on the Canon, one copy, no crop marks."*

```sh
node examples/client.mjs coreldraw_set_print_settings '{"document":"name:Stickers","printer":"Canon MF660C Series","printRange":"pages","pageRange":"2","copies":1,"cropMarks":false}'
```

Every value is read back after it is set; if CorelDRAW did not accept one, the call fails and names it. Use exact printer names from the get call. `placement` takes `as-in-document`, `fit-to-page` or `center`.

**For print-and-cut pages**, use the preset with the page number of the prepared page:

```sh
node examples/client.mjs coreldraw_set_print_settings '{"document":"name:Stickers","preset":"print-and-cut","page":2}'
```

It prints just that page, one copy, at **As in document (100%)**, with tiling, crop marks, registration marks, mirror and invert turned off, because scaling, extra marks or a shifted image would throw off the cutter's registration. The result's `warnings` list says when:

- the page is larger than the paper. At 100% it would be cropped, and *Fit to page* would shrink it so the marks no longer match the cut job. Use bigger paper or a smaller page. A page that fits only turned sideways shows `needsRotation: true`; check the orientation in the Print dialog.
- CorelDRAW did not let the script set the placement. CorelDRAW 2021 on the Mac does allow it, but other versions might not. Then choose **As in document** yourself.

> **Look before you print.** The Print dialog should show **As in document** with *Fit to page* off. Measure the printed marks against the job the first time you use a new printer.

## Fonts

Ask: *"Which fonts does this drawing use, and are any missing?"*

```sh
node examples/client.mjs coreldraw_document_fonts '{"document":"name:Stickers","allPages":true}'
```

The check reads the font of every character in every text object, including text inside groups and PowerClips, so a single word in a different font is caught. The result lists each font, whether it is installed, and the object ids that use it.

CorelDRAW's script font list leaves out some installed fonts, such as Courier, which is built into macOS but hidden from font lists. Before calling a font missing, the check asks macOS whether it can open a font by that name; fonts found that way show `installedBy: "macos"`.

- `status: "pass"` — every font is installed.
- `status: "fail"` — the `missing` list names fonts that are not installed. CorelDRAW is showing a substitute, and the print will not match the design. Install the font, or convert that text to curves on a machine that has it.
- `status: "unknown"` — the scan was incomplete, the system font check was unavailable, or more than 100 pages were requested. Check `incomplete` and `allPagesTruncated`. Scan remaining pages in explicit groups of up to 100.

To find an installed font name, ask *"Which Helvetica fonts are installed?"*:

```sh
node examples/client.mjs coreldraw_list_fonts '{"query":"helvetica"}'
```

Reading the font list from CorelDRAW takes about a minute, so the server keeps it for 24 hours in `~/Library/Caches/coreldraw-mcp/font-list.json`. Later font lists answer at once without contacting CorelDRAW, and font checks skip the slow read. The result's `source` says whether the list came from CorelDRAW or the cache. After installing fonts, pass `"refresh": true` (or delete that file) to read the list again.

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

4. **Color shapes with it.** Ask: *"Fill these two shapes with Brand Blue."*

   ```sh
   node examples/client.mjs coreldraw_apply_color_style '{"document":"name:Brand","name":"Brand Blue","target":"fill","ids":[14,15]}'
   ```

   Use `"target":"outline"` for outlines. The tool checks the resulting color and reads back the style name. A `linked` value of `null` means the link could not be confirmed. You can also pick the style by its `index` in the list from step 5.

5. **See what the document has** with `coreldraw_list_styles`. Color styles are listed with their position (`index`), name and color.

To restyle everything later, edit the style in CorelDRAW's **Object Styles** docker or the color style in the **Color Styles** docker; linked objects follow. In the live check, changing a color style's color recolored the shape it was applied to. Style names starting with `~` belong to CorelDRAW and are hidden.

## Several steps in one call

Each CorelDRAW call has a fixed cost of several seconds for clicking through the Scripts inspector. `coreldraw_batch` runs up to 50 steps in a single call. Each step is a tool name and the arguments you would give that tool.

Ask: *"Draw three 20 mm squares in a row and list the layers, in one go."*

```sh
node examples/client.mjs coreldraw_batch '{"steps":[
  {"tool":"coreldraw_create_rectangle","arguments":{"document":"name:Stickers","x":10,"y":10,"width":20,"height":20}},
  {"tool":"coreldraw_create_rectangle","arguments":{"document":"name:Stickers","x":40,"y":10,"width":20,"height":20}},
  {"tool":"coreldraw_create_rectangle","arguments":{"document":"name:Stickers","x":70,"y":10,"width":20,"height":20}},
  {"tool":"coreldraw_list_layers","arguments":{"document":"name:Stickers"}}]}'
```

The result has one entry per step. By default a thrown error or a partial edit stops the batch and marks later steps `skipped`. Set `"stopOnError": false` to continue through ordinary step errors. Each editing step retains its own Undo group.

The native reply is limited to 256 KiB. If a step exceeds the remaining budget or its result cannot be serialized, the batch marks it `executed: true` and stops even in continue mode. Inspect that step's effects before resuming with the skipped steps. Large inspections are best run separately. File output, Graphtec, label manifests, status and recovery tools require their own calls.

## CutContour PDFs for print-and-cut RIPs

Roland VersaWorks, Summa GoSign, Mimaki RasterLink and most other print-and-cut RIPs find the cut line by a spot color name, usually **CutContour**. Two tools prepare such a file.

1. **Mark the cut lines.** Ask: *"Make everything on the Cut Lines layer a CutContour line."*

   ```sh
   node examples/client.mjs coreldraw_mark_cut_contour '{"document":"name:Stickers","cutLayer":"Cut Lines"}'
   ```

   Every shape on that layer of the active page (or the shapes you list in `ids`) gets a 0.1 mm outline in a CutContour spot color, overprinting, with its fill removed. The spot color comes from a small palette the server writes to `~/Library/Application Support/coreldraw-mcp/palettes/` and opens in CorelDRAW. Each line is read back to confirm it took the spot color. Use `spotName` for another name, such as `PerfCutContour` for Roland perforated cuts, and `widthMm` for another width.

2. **Export the PDF.** Ask: *"Export this page as a CutContour PDF to ~/Desktop/stickers-rip.pdf."*

   ```sh
   node examples/client.mjs coreldraw_export_cut_contour_pdf '{"document":"name:Stickers","path":"/Users/you/Desktop/stickers-rip.pdf"}'
   ```

   Use a visible, printable layer for RIP cut outlines. Copy any separate nonprinting Graphtec paths to a printable RIP layer for this workflow. The PDF uses CMYK artwork unless you pass `colorMode`. The native helper checks each exported page for a painted stroke using the named separation. A missing stroke fails verification. An inconclusive result (`spotColor.found: null`) includes the saved path and a reason. This check establishes the presence of a stroke. Check its placement and full contour in the RIP. Use `pageRange` to select pages and `bleedMm` to include bleed.

Load the PDF in your RIP and check that it shows the cut path before printing a full sheet. For the Graphtec CE8000 use the Graphtec workflow instead; it cuts from its own job file.

## Sticker bleed

Bleed is printed color that runs past the cut line, so a small registration error does not leave a white edge. Ask: *"Add 2 mm of bleed behind the sticker and check it covers the cut line."*

```sh
node examples/client.mjs coreldraw_add_bleed '{"document":"name:Stickers","ids":[21,22],"bleedMm":2,"cutId":30}'
```

- For **vector artwork**, the tool traces the artwork's outline, grows it by `bleedMm`, fills it with the edge color and puts it behind the artwork. The edge color is the largest solid fill in the artwork; pass `color` (for example `"#1E88E5"`) to choose it.
- For **one bitmap**, an enlarged copy of the bitmap goes behind it.
- With `cutId`, the result reports bounding-box margins on four sides and warns below 0.5 mm. A positive `cut.boundsCovered` leaves `cut.covered` at `null` because full coverage depends on the artwork. Check the entire contour, including curves and transparent pixels.

The bleed is one Undo step, named *MCP bleed*. Make the cut line first (for example with `coreldraw_create_exterior_cut`), then add bleed of at least the offset between artwork and cut plus 1 mm.

## Personalize from a CSV file

Export your list from a spreadsheet as CSV with a header row, for example:

```csv
Name,Team
"Smith, Ava",Hawks
Bo,Owls
```

Then ask: *"Personalize the name badge group from ~/Desktop/names.csv, one copy per row, 30 mm apart."*

```sh
node examples/client.mjs coreldraw_personalize_from_csv '{"document":"name:Badges","path":"/Users/you/Desktop/names.csv","sourceId":40,"fields":[{"name":"Name","shapeId":41},{"name":"Team","shapeId":42}],"offsetX":0,"offsetY":-30}'
```

Each row becomes one copy of the source group. A column fills the text field with the same name; to use other headers, map them with `columns`, such as `{"Name":"First name"}`. Commas, semicolons and tabs are detected, and quoted values may contain commas and line breaks. Save the file as UTF-8. One call places at most 100 rows. If there are more, the result gives `nextStartRow`; call again with that `startRow` and offsets that place the next copies clear of the first ones.

The `personalize_from_list` prompt accepts `csv_path` instead of a pasted list.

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
| A font you just installed shows as missing | The font list is cached for 24 hours. Call `coreldraw_list_fonts` with `"refresh": true`. |
| `did not create a CutContour spot color` | CorelDRAW could not open the generated palette. Check `~/Library/Application Support/coreldraw-mcp/palettes/`, then open the palette in CorelDRAW's Color Palette Manager to see the error. |
| `has no painted CutContour spot outline` after export | Check the layer's visibility and printability, mark the paths on the indicated page, then export to a new path. |
| A batch reports `skipped` steps | An earlier step failed and the batch stopped. Fix that step and send the remaining ones again, or use `"stopOnError": false`. |
| Calls are slow | Run the server with `CORELDRAW_TIMING=1` to log how long each part of a call took. |
