// MCP prompts: reusable workflow instructions that chain this server's tools.
// Arguments arrive as strings; each prompt checks what it needs before rendering.

const argument = (name, description, required = false) => ({ name, description, required });

const definitions = [
  {
    name: 'prepare_print_and_cut',
    description: 'Prepare a Graphtec CE8000 print-and-cut page and job file from a CorelDRAW document, with checks before and after.',
    arguments: [
      argument('document', 'Document id from coreldraw_list_documents (path:... or name:...).', true),
      argument('output_path', 'New absolute path for the .graphtec.json job file.', true),
      argument('cut_layer', 'Exact name of the layer holding closed cut curves. Defaults to Sticker Kiss Cut.'),
      argument('sheet_width_mm', 'Physical sheet width in millimeters. Defaults to 457.2.'),
      argument('sheet_height_mm', 'Physical sheet height in millimeters. Defaults to 609.6.'),
    ],
    render: a => `Prepare a Graphtec print-and-cut job from CorelDRAW document ${a.document}.

1. Call coreldraw_status and stop if CorelDRAW is not ready.
2. Call coreldraw_list_layers for ${a.document} and confirm the cut layer "${a.cut_layer || 'Sticker Kiss Cut'}" exists exactly once and holds closed curves. If it holds other shapes, stop and tell me which ones to convert.
3. Call coreldraw_production_preflight for ${a.document} and coreldraw_document_fonts for ${a.document}, and report anything that is not a pass, including missing fonts.
4. Call coreldraw_prepare_graphtec_job with document ${a.document}, outputPath ${a.output_path}, cutLayer "${a.cut_layer || 'Sticker Kiss Cut'}"${a.sheet_width_mm ? `, sheetWidthMm ${a.sheet_width_mm}` : ''}${a.sheet_height_mm ? `, sheetHeightMm ${a.sheet_height_mm}` : ''}.
5. Call coreldraw_preflight_graphtec_job on ${a.output_path} and report the plotted bounds and rounding.
6. Call coreldraw_preview on the new page so I can see it.
7. Call coreldraw_set_print_settings for ${a.document} with preset print-and-cut and page set to the pageIndex from step 4. This does not print. Report its warnings: tell me if the page is larger than the paper, or if the placement could not be set to As in document (100%).

Do not retry a step that reports an uncertain outcome; tell me instead. Remind me to print the new page myself, to check that the Print dialog shows "As in document" (100%), and to align the four marks on the cutter before sending from Graphtec Sender.`,
  },
  {
    name: 'preflight_for_print',
    description: 'Check a document for print problems, then export a print PDF to a new path.',
    arguments: [
      argument('document', 'Document id from coreldraw_list_documents.', true),
      argument('output_path', 'New absolute .pdf path.', true),
      argument('preset', 'PDF preset: pdfx-4 (default), pdfx-1a or screen.'),
    ],
    render: a => `Preflight CorelDRAW document ${a.document} for print and export it to ${a.output_path}.

1. Call coreldraw_inspect_document for ${a.document} and report page size and units.
2. Call coreldraw_production_preflight for ${a.document}. List every fail and unknown result with the object IDs involved.
3. Call coreldraw_document_fonts for ${a.document} with allPages true and list any missing fonts with the object IDs that use them.
4. Call coreldraw_list_objects for ${a.document}, then coreldraw_inspect_print_colors on the object IDs, and report RGB objects and spot colors.
5. If there are failures or missing fonts, stop and ask me before exporting.
6. Otherwise call coreldraw_export_file with format pdf, path ${a.output_path} and pdf.preset ${a.preset || 'pdfx-4'}, and report the settings that were applied.`,
  },
  {
    name: 'build_gang_sheet',
    description: 'Lay out copies of designs from the active page onto a new gang sheet page.',
    arguments: [
      argument('document', 'Document id from coreldraw_list_documents.', true),
      argument('sheet_width_mm', 'Sheet width in millimeters.', true),
      argument('sheet_height_mm', 'Sheet height in millimeters.', true),
      argument('quantities', 'Optional notes on how many of each design, for example "logo x20, badge x10".'),
    ],
    render: a => `Build a ${a.sheet_width_mm} × ${a.sheet_height_mm} mm gang sheet in CorelDRAW document ${a.document}.

1. Call coreldraw_list_objects for ${a.document} with recursive false and describe the top-level designs with their IDs and sizes.
2. ${a.quantities ? `Use these quantities: ${a.quantities}. Match each to a design and confirm the mapping with me if any is ambiguous.` : 'Ask me how many copies of each design I want.'}
3. Call coreldraw_create_gang_sheet with document ${a.document}, sheetWidthMm ${a.sheet_width_mm}, sheetHeightMm ${a.sheet_height_mm} and the items.
4. Call coreldraw_preview on the new page and report how many copies were placed.`,
  },
  {
    name: 'personalize_from_list',
    description: 'Duplicate a design for a list of names or values, replacing its text fields.',
    arguments: [
      argument('document', 'Document id from coreldraw_list_documents.', true),
      argument('records', 'One record per line. Use "field=value; field=value" or just a value for a single text field. Or give csv_path instead.', false),
      argument('csv_path', 'Absolute path of a CSV file with a header row, instead of records.', false),
    ],
    render: a => {
      if (!a.records === !a.csv_path) throw new Error('Give records or csv_path');
      const source = a.csv_path ? `the rows of the CSV file ${a.csv_path}` : `these records:\n\n${a.records}`;
      const call = a.csv_path
        ? `Call coreldraw_personalize_from_csv with path ${a.csv_path}, sourceId, the fields, columns mapping each field to its CSV header, and offsets that keep copies from overlapping. If the result has nextStartRow, place the next copies clear of the first ones and call it again with that startRow.`
        : 'Call coreldraw_personalize_batch with sourceId, the fields, one record per line above, and offsets that keep copies from overlapping.';
      return `Personalize a design in CorelDRAW document ${a.document} for ${source}

1. Call coreldraw_list_objects for ${a.document} and find the group that holds the design and its text objects. Ask me which group to use if there is more than one candidate.
2. Map each ${a.csv_path ? 'CSV column' : 'record field'} to one text object in that group and confirm the mapping with me.
3. ${call}
4. Report the created copies and any failures. Do not retry a partial batch automatically.`;
    },
  },
];

export const prompts = definitions.map(({ render, ...prompt }) => prompt);

export function getPrompt(name, args = {}) {
  const definition = definitions.find(item => item.name === name);
  if (!definition) throw new Error(`Unknown prompt: ${name}`);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Prompt arguments must be an object');
  const known = new Set(definition.arguments.map(item => item.name));
  for (const [key, value] of Object.entries(args)) {
    if (!known.has(key)) throw new Error(`Unknown prompt argument: ${key}`);
    if (typeof value !== 'string' || value.length > 20000) throw new Error(`Prompt argument ${key} must be a string of at most 20000 characters`);
  }
  for (const item of definition.arguments) {
    if (item.required && !args[item.name]?.trim()) throw new Error(`Missing prompt argument: ${item.name}`);
  }
  return {
    description: definition.description,
    messages: [{ role: 'user', content: { type: 'text', text: definition.render(args) } }],
  };
}
