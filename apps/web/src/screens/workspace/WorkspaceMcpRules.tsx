import type { ConfigReadSet, OperationOutput } from '@openkit/app-api-schemas';
import { useState } from 'react';
import { Button, InlineAlert, TextField } from '../../primitives';
import { useUpdateMcpBinding } from './data';

/** Edits existing Workspace rules at their observed binding and catalog revisions. */
export function WorkspaceMcpRules({
  workspaceId,
  readSet,
  server,
  blocked,
  onRefresh,
  refreshBlocked,
}: {
  workspaceId: string;
  readSet: ConfigReadSet;
  server: OperationOutput<'catalog.read'>['mcp'][number];
  blocked: boolean;
  onRefresh: () => Promise<boolean>;
  refreshBlocked: boolean;
}) {
  const [allowed, setAllowed] = useState(server.allowedTools.join(', '));
  const change = useUpdateMcpBinding();
  const disabled = blocked || change.isPending || change.isError;
  const tools = (value: string) =>
    value
      .split(',')
      .map((tool) => tool.trim())
      .filter(Boolean);
  return (
    <section aria-label={`${server.displayName} configured tools`} className="flex flex-col gap-3">
      <p className="text-xs text-fg-muted">
        Save changes only after review. Listing a tool here configures the connection; Policy still
        decides whether a call may run.
      </p>
      <TextField
        label={`${server.displayName} configured tools`}
        description={`Current configured tools: ${server.allowedTools.join(', ') || 'None'}`}
        value={allowed}
        onChange={setAllowed}
        isDisabled={disabled}
      />
      <Button
        size="sm"
        isDisabled={disabled || tools(allowed).length === 0}
        onPress={() =>
          change.mutate({
            workspaceId,
            mcpId: server.id,
            expectedReadSet: readSet,
            bindingRevision: server.bindingRevision,
            enabled: server.enabled,
            allowedTools: tools(allowed),
            schemaPolicy: server.schemaPolicy ?? 'tracking',
            timeoutMs: server.timeoutMs ?? 60_000,
          })
        }
      >
        Save {server.displayName} configured tools
      </Button>
      {change.isSuccess ? <p role="status">Configured tools saved.</p> : null}
      {change.isError ? (
        <>
          <InlineAlert message="Configured tools save could not be confirmed. Refresh and inspect the current binding before another change." />
          <Button
            size="sm"
            isDisabled={refreshBlocked}
            onPress={async () => {
              if (await onRefresh()) change.reset();
            }}
          >
            Refresh {server.displayName} tools
          </Button>
        </>
      ) : null}
    </section>
  );
}
