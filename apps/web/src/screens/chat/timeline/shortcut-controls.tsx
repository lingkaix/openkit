import { type Ref, useCallback, useLayoutEffect, useRef } from 'react';
import {
  ActionButton,
  type ActionButtonProps,
  type OkToggleButtonProps,
  ToggleButton,
} from '../../../primitives';

function useKeyShortcutsRef(
  keyshortcuts: string | undefined,
  forwardedRef: Ref<HTMLButtonElement> | undefined
) {
  const nodeRef = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (keyshortcuts) nodeRef.current?.setAttribute('aria-keyshortcuts', keyshortcuts);
  }, [keyshortcuts]);
  return useCallback(
    (node: HTMLButtonElement | null) => {
      nodeRef.current = node;
      if (keyshortcuts) node?.setAttribute('aria-keyshortcuts', keyshortcuts);
      if (typeof forwardedRef === 'function') {
        forwardedRef(node);
      } else if (forwardedRef) {
        (forwardedRef as { current: HTMLButtonElement | null }).current = node;
      }
    },
    [forwardedRef, keyshortcuts]
  );
}

export interface ShortcutActionButtonProps extends ActionButtonProps {
  'aria-keyshortcuts'?: string;
}

/** ActionButton with valid key-shortcut metadata that React Aria 1.22 does not forward. */
export function ShortcutActionButton({
  ref,
  'aria-keyshortcuts': keyshortcuts,
  ...props
}: ShortcutActionButtonProps) {
  const keyRef = useKeyShortcutsRef(keyshortcuts, ref);
  return <ActionButton {...props} ref={keyRef} />;
}

export interface ShortcutToggleButtonProps extends OkToggleButtonProps {
  'aria-keyshortcuts'?: string;
}

/** ToggleButton with valid key-shortcut metadata that React Aria 1.22 does not forward. */
export function ShortcutToggleButton({
  ref,
  'aria-keyshortcuts': keyshortcuts,
  ...props
}: ShortcutToggleButtonProps) {
  const keyRef = useKeyShortcutsRef(keyshortcuts, ref);
  return <ToggleButton {...props} ref={keyRef} />;
}
