export interface ToolDescriptor { name: string; description: string; inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false }; annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean } }
export const MCP_INSTRUCTIONS: string;
export const SINGLE_WRITE_ACTIONS: Readonly<{
  click_element: 'click';
  fill_element: 'fill';
  select_option: 'select-option';
  set_checked: 'set-checked';
}>;
export const WRITE_TOOL_ACTIONS: typeof SINGLE_WRITE_ACTIONS & { readonly write_elements: 'batch' };
export const BATCH_WRITE_ACTIONS: readonly (typeof SINGLE_WRITE_ACTIONS)[Exclude<keyof typeof SINGLE_WRITE_ACTIONS, 'click_element'>][];
export function isWriteTool(name: unknown): name is keyof typeof WRITE_TOOL_ACTIONS;
export const MCP_WRITE_TIMEOUTS: Readonly<{ browser: number; broker: number; client: number; hfs: number }>;
export const MAX_WRITE_ACTIONS: number;
export const MAX_BATCH_TEXT: number;
export function toolCatalog(): ToolDescriptor[];
export function validateToolArguments(name: string, raw: unknown): Record<string, unknown>;
export function toolResult(value: unknown): { isError?: boolean; content: { type: 'text'; text: string }[] };
