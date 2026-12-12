/** User-facing Workbench view names. Numeric ids remain keyboard shortcuts only. */
export const VIEW_NAMES = Object.freeze({
  '0': 'Setup',
  '1': 'Agent Initialization',
  '2': 'Agent Topology',
  '3': 'Run Timeline',
  '4': 'Tool Call',
  '5': 'Agent Details',
  '6': 'Event Log',
  '7': 'Answer',
  '8': 'Plain Log',
});

export function viewName(id) {
  return VIEW_NAMES[String(id)] ?? 'Workbench';
}

export const VIEW_HELP_LINES = Object.freeze([
  'Views — press a number, then Enter',
  '0 Setup                 1 Agent Initialization',
  '2 Agent Topology        3 Run Timeline',
  '4 Tool Call             5 Agent Details',
  '6 Event Log             7 Answer',
  '8 Plain Log',
  '',
  'j/k Previous/next view   ↑/↓ Scroll   @repo <message> Target repo',
  'q or /quit Exit          /help Show this guide',
]);
