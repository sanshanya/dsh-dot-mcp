/**
 * Which tools a deployment exposes. Shared by the host (register-time filter in
 * `tools.ts`), the settings panel (the `surface` enum) and the contract tests.
 * This module must stay Node-free and dependency-free so the browser bundle can
 * inline it, exactly like `defaults.ts`.
 *
 * A surface is a PERMISSION surface, not a display filter: the MCP SDK filters
 * `tools/list` by `tool.enabled` and rejects calls to a tool the server did not
 * register (`-32602 Tool X not found`). A name outside the current surface is
 * therefore not callable at all — which is the point: a smaller surface means a
 * smaller default attack surface.
 */

export type Surface = 'core' | 'full';

/** Every selectable surface, cheapest first. */

/**
 * The default. `core` carries one door per intent; `full` adds the alias and
 * diagnostic doors that exist for compatibility and troubleshooting.
 */
export const DEFAULT_SURFACE: Surface = 'core';

/**
 * The `core` surface: one entry per intent, no aliases, no diagnostics.
 * 13 names — reads, writes, approvals, goal control and the native-tool door.
 * No wait doors since 1.3.0: the caller polls `dsh_get_task_status` itself
 * (`next.recommendation` says whether to wait, approve, answer, or stop).
 */
export const CORE_TOOL_NAMES: readonly string[] = [
  'dsh_health',
  'dsh_list_workspaces',
  'dsh_create_session',
  'dsh_list_sessions',
  'dsh_get_task_status',
  'dsh_send_message',
  'dsh_get_result',
  'dsh_cancel_task',
  'dsh_answer_question',
  'dsh_approve',
  'dsh_control_goal',
  'dsh_tools',
  'dsh_tool_call',
];

/**
 * `full`-only doors: two diagnostics, no new verbs. 1.2.0 removed the four goal
 * aliases and `dsh_get_session` — each was a second door onto a verb that
 * `dsh_start_goal` / `dsh_update_goal` / `dsh_get_task_status detail=session`
 * already own, and together they were 76% of the full-only payload. 1.4.0 then
 * folded the three goal doors into `dsh_control_goal` (action=start|revise|
 * pause|resume|stop).
 */
export const FULL_ONLY_TOOL_NAMES: readonly string[] = [
  'dsh_message_status',
  'dsh_credential_status',
];

/** Every registered tool name, in registration order. `full` = core + full-only. */
export const ALL_TOOL_NAMES: readonly string[] = [
  'dsh_health',
  'dsh_list_workspaces',
  'dsh_create_session',
  'dsh_list_sessions',
  'dsh_send_message',
  'dsh_message_status',
  'dsh_get_task_status',
  'dsh_get_result',
  'dsh_cancel_task',
  'dsh_answer_question',
  'dsh_approve',
  'dsh_credential_status',
  'dsh_control_goal',
  'dsh_tools',
  'dsh_tool_call',
];

/** True when `surface` exposes `name`. Unknown names are never visible. */
export function visibleUnder(name: string, surface: Surface): boolean {
  if (!ALL_TOOL_NAMES.includes(name)) return false;
  return surface === 'full' || CORE_TOOL_NAMES.includes(name);
}

/** The tool names a surface serves, in registration order. */
export function toolsForSurface(surface: Surface): readonly string[] {
  return surface === 'full' ? ALL_TOOL_NAMES : CORE_TOOL_NAMES;
}

/** Coerce an arbitrary configured value to a known surface, defaulting to core. */
export function asSurface(value: unknown): Surface {
  return value === 'full' ? 'full' : DEFAULT_SURFACE;
}

/**
 * A `full`-only name → the core door that owns the same verb. Since 1.2.0 the
 * only entry is the receipt lookup; the removed goal aliases are gone, not
 * hidden. `dsh_credential_status` has no core equivalent — switch to `full`.
 */
export const TOOL_REPLACEMENTS: Readonly<Record<string, string>> = {
  dsh_message_status: 'dsh_send_message',
};