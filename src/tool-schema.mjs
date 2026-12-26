// Shared MCP tool definition. Read-only tools are idempotent and never destructive;
// a mutating tool is destructive unless the caller states otherwise.
export function defineTool(name, description, properties = {}, required = [], { readOnly = false, destructive = !readOnly } = {}) {
  return {
    name, description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: readOnly, destructiveHint: destructive, idempotentHint: readOnly, openWorldHint: false },
  };
}
