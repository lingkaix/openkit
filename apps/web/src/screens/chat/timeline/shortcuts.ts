export type TimelineShortcutId =
  | 'next-decision'
  | 'latest-entry'
  | 'catch-up-divider'
  | 'toggle-lens'
  | 'help';

export const TIMELINE_SHORTCUT_KEY_TEXT: Record<TimelineShortcutId, string> = {
  'next-decision': 'Ctrl+Shift+1',
  'latest-entry': 'Ctrl+Shift+2',
  'catch-up-divider': 'Ctrl+Shift+3',
  'toggle-lens': 'Ctrl+Shift+4',
  help: 'Ctrl+Shift+5',
};

const CODE_SHORTCUTS: Record<string, TimelineShortcutId> = {
  Digit1: 'next-decision',
  Digit2: 'latest-entry',
  Digit3: 'catch-up-divider',
  Digit4: 'toggle-lens',
  Digit5: 'help',
};

function editableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest('input, textarea, select, [contenteditable]') !== null;
}

function insideDialog(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[role="dialog"], [role="menu"]') !== null;
}

function insideComposer(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-composer-dock]') !== null;
}

/**
 * Match only the timeline chord family. Printable keys are not used for the four
 * navigation commands because browse-mode screen readers own most of them.
 */
export function timelineShortcutForEvent(event: KeyboardEvent): TimelineShortcutId | null {
  if (
    event.defaultPrevented ||
    editableTarget(event.target) ||
    insideDialog(event.target) ||
    insideComposer(event.target)
  ) {
    return null;
  }
  if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return null;
  return CODE_SHORTCUTS[event.code] ?? null;
}
