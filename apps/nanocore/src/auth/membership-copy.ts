import { WorkspaceInvitationSchema, WorkspaceMemberSchema } from '@openkit/protocol/retained';
import type { WorkspaceRecords } from '../storage/workspace-copy.js';
import {
  projectWorkspaceInvitationRow,
  projectWorkspaceMemberRow,
  type WorkspaceInvitationRowData,
  type WorkspaceMemberRowData,
} from './workspace-membership-context.js';

/** Who belonged to the Workspace, and who was invited. */
const people: WorkspaceRecords = {
  name: 'members and invitations',
  tables: ['workspace_members', 'workspace_invitations'],
  paths: [],
  verify: (copy) => {
    // Which member owns the Workspace is decided outside a copy.
    for (const row of copy.rows<WorkspaceMemberRowData>('workspace_members'))
      WorkspaceMemberSchema.parse(projectWorkspaceMemberRow(row, ''));
    for (const row of copy.rows<WorkspaceInvitationRowData>('workspace_invitations'))
      WorkspaceInvitationSchema.parse(projectWorkspaceInvitationRow(row, new Date()));
  },
};

export const membershipCopy: readonly WorkspaceRecords[] = [people];
