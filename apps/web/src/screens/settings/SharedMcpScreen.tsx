import { ApiCallError, type CoreClient, createRequestId } from '@openkit/core-client';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  ListRow,
  Page,
  PageHeader,
  Picker,
  Skeleton,
  TextField,
} from '../../primitives';
import { McpDiscoveryPreview } from './McpDiscoveryPreview';
import { redactSecretShapedText } from './secret-safe';

/** Keep untrusted exception details out of the rendered screen and query cache. */
function safeFailure(error: unknown) {
  return new ApiCallError(
    error instanceof ApiCallError ? error.status : 0,
    'Shared MCP administration failed.'
  );
}
/** Test current server denial independently from cached metadata. */
function denied(error: unknown) {
  return error instanceof ApiCallError && [401, 403].includes(error.status);
}
