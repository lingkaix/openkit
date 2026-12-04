import { Dialog, Modal } from '../../../primitives';
import { timelineCopy } from './copy';
import { TIMELINE_SHORTCUT_KEY_TEXT } from './shortcuts';

function rows() {
  return [
    { id: 'next-decision' as const, label: timelineCopy.shortcutNextDecision },
    { id: 'latest-entry' as const, label: timelineCopy.shortcutLatestEntry },
    { id: 'catch-up-divider' as const, label: timelineCopy.shortcutCatchUpDivider },
    { id: 'toggle-lens' as const, label: timelineCopy.shortcutToggleLens },
    { id: 'help' as const, label: timelineCopy.shortcutHelp },
  ];
}

/** In-app keyboard help for the timeline. React Aria owns modal focus and Escape. */
export function TimelineShortcutHelp({
  isOpen,
  onOpenChange,
}: {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}) {
  return (
    <Modal isOpen={isOpen} onOpenChange={onOpenChange} size="S">
      <Dialog title={timelineCopy.shortcutHelpTitle} closeLabel={timelineCopy.closeSheet}>
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {rows().map((row) => (
            <li key={row.id} className="flex items-center justify-between gap-6">
              <span>{row.label}</span>
              <kbd className="font-sans text-xs text-fg-muted">
                {TIMELINE_SHORTCUT_KEY_TEXT[row.id]}
              </kbd>
            </li>
          ))}
        </ul>
        <p className="text-xs text-fg-muted">{timelineCopy.shortcutInactiveNote}</p>
      </Dialog>
    </Modal>
  );
}
