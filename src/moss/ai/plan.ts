/**
 * The plan that a turn of the Plan mode ends with. The assistant writes it as text; the card
 * under it lists its steps and starts it in Ask or in Keep.
 */

const ITEM = /^ {0,3}(?:\d{1,3}[.)]|[-*•])\s+(.+)$/;

/** Plain words of a step: no emphasis marks, no task box, short. */
function clean(step: string): string {
  const words = step
    .replace(/^\[[ xX]\]\s*/, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
  return words.length > 160 ? `${words.slice(0, 157).trimEnd()}…` : words;
}

/**
 * The steps of a plan: the items of its first list that has two items or more (else its first
 * list). A line inside a code block is not an item. A plan with no list has no steps.
 */
export function planSteps(text: string): string[] {
  const lists: string[][] = [];
  let now: string[] | null = null;
  let fenced = false;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      now = null;
      continue;
    }
    if (fenced) continue;
    const m = ITEM.exec(line);
    if (m) {
      if (!now) {
        now = [];
        lists.push(now);
      }
      now.push(clean(m[1] ?? ''));
    } else if (line.trim() === '' || /^\s{2,}\S/.test(line)) {
      // A blank line or an indented line goes on with the same list.
    } else now = null;
  }
  return (lists.find((l) => l.length >= 2) ?? lists[0] ?? []).filter(Boolean);
}

/** "Plan · 4 steps", "Plan · 1 step", "Plan". */
export function planTitle(steps: number): string {
  return steps === 0 ? 'Plan' : `Plan · ${steps} ${steps === 1 ? 'step' : 'steps'}`;
}
