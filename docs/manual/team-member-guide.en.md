---
status: Accepted
---
# Starting On Your Team's OpenKit Server

This guide helps you sign in to your team's OpenKit server, join a Workspace, run your first chat, Task, or Goal, find results, and know whom to ask when something is refused.

## What You Get

- **Personal Assistant**: A private chat space for your own questions and drafts; teammates cannot read it, while a current deployment administrator can.
- **Shared team Workspaces**: Team spaces for shared **Threads**, Worker **Tasks**, multi-step **Goals**, **Artifacts**, **Workspace changes**, **Knowledge**, and **Automations**.
- **Needs you**: One inbox across your Workspaces for questions, approvals, reviews, work **In progress**, and work **Finished recently**.

## Sign In And Join A Workspace

1. **Set up your account** with an invitation from an administrator ([account onboarding](../../skills/openkit-ops/references/nanocore-operations.en.md#onboard-and-look-up-accounts)). Open the setup address and paste the 43-character **Invitation code** if it is not already filled in. Enter your **Display name** and a **New password** (8 to 128 characters). Select **Finish setup** to create your account and sign in. Keep the invitation private.
2. **Sign in** if prompted. Enter **Email** and **Password** on **Account access**, then select **Sign in**. Use **Sign up** only when open sign-up is enabled. Never select **Use bootstrap token**.
3. **Choose which Workspaces to join.** Open each Workspace link you want to use. If you opened a Workspace link first, select **Set up your account** or **Sign in** to return to that offer. Check the Workspace and the account on **Workspace invitation**, select **Accept**, then select **Open Workspace**.
4. **Or join from your account**: Select **Settings** beside your name in the sidebar to open **Account**, open **My invitations** under **Workspace access**, select **Accept**, select **Confirm**, select **Refresh access** if shown, and select **Open**.

Administrators can open **Settings**, select **Administration**, then choose **Invite a person**. Enter the email address, select any Workspaces to offer, and choose **Create invitation**. Copy the text before closing the dialog and send it privately to that person. To take back an unused setup code, create another invitation for the same email address and do not send the replacement. For each Workspace link, open **Members** and choose **Revoke invitation**.

## Start A Chat, Task, Or Goal

Use a chat for quick questions and drafts, a Task for one job a Worker runs in its own work environment, and a Goal for multi-step team work tracked on a shared board.

### Start A Chat

- **Personal chat**: Select **Personal Assistant** in the sidebar, type in **Message**, and select **Send message**.
- **Workspace chat**: Select **New** in the sidebar for your current Workspace, or open a Workspace's **⋯** menu and select **New Thread here** to open **What can we get done?**. Sending there opens your own Assistant conversation in that Workspace rather than a shared team chat.

### Start A Task

The whole Workspace can see a Task, and only the brief, files, and outputs you choose enter its **Sandbox**. If your chosen Worker or model is unavailable, OpenKit refuses clearly instead of switching silently.

1. Open the **⋯** menu beside your Workspace and select **New Task**.
2. Enter the job and expected output in **Brief**, leave **Model** on the default (such as **Core**, or pick another connected model) and **Sandbox** on **Fresh**, and select **Start Task**. To use a local model, ask your administrator which name to choose under **Model**; if it is missing, ask them to connect it and make it available to your Worker.
3. Check the Workspace name in **Confirm this message for Worker** and select **Confirm and send**.
4. Follow the Task Thread. When a Worker needs input or an approval (including an action on an outside system, where OpenKit shows the exact action and warns when a change cannot be undone), open **Needs you** and select **View request**.
5. After the run ends, select **Inspect** to view changed files ([run bounded work](../../skills/openkit-ops/references/using-openkit.en.md#run-bounded-work)).

### Start A Goal

You set the intent, decide permissions, review deliveries, and approve board changes or final completion; the Coordinator organizes cards on the shared board and runs allowed Workers within the permission you grant.

1. Open the **⋯** menu beside your Workspace (or **Goals** on a phone) and select **New Goal**.
2. Enter **Goal intent**.
3. Optionally select **Give the Coordinator permission to start Workers now** to choose allowed Workers and actions (you can grant, change, or take back permission at any time).
4. Select **Create Goal**.
5. Follow the shared board: teammates with write access can use **Propose card** and post a **Note** on a card, while the responsible person uses **Pause Goal**, **Resume Goal**, **Cancel card**, delivery reviews, **Approve** / **Reject** on a **Board change proposal**, and **Accept completion** / **Decline** on **Completion acceptance** (in the Goal or **Needs you**). Final completion and approval-gated actions on outside systems always ask a person.

## Where Results And Knowledge Are

- **In the Thread**: Outputs appear as **Saved output** cards (**View content** or **Open version**). Select **Inspect** to view changed files in the **Inspector**.
- **Artifacts** (sidebar): Lists Workspace reports, summaries, diffs, and files. Select **Import**, fill **Title** and **Content**, and select **Import** to add material.
- **Workspace changes** (in **Artifacts** or the Workspace **⋯** menu): Holds **Reviews** for non-Git Worker file changes.
- **Knowledge** (sidebar): Holds shared **Notebook pages** for agents. Select **Add knowledge**, fill **Title** and **Content**, and select **Save**. Never put secrets here ([protect sensitive material](../../skills/openkit-ops/references/using-openkit.en.md#protect-sensitive-and-derived-material)).
- **Search** (`⌃K` or `⌘K` in the sidebar): On desktop, finds Threads, Workspaces, Artifacts, and settings you can read; type a query, then select **View all results** to search messages and Knowledge pages. On a phone, full search opens directly for Threads, messages, Artifacts, and Knowledge pages.

For creating a Workspace, comparing candidates, adding imported items to conversations, and Knowledge **Sources** or **Retrieval**, see [Using OpenKit](../../skills/openkit-ops/references/using-openkit.en.md).

## Optional: Connect Channels Later

- **Send your inbox to a chat app**: A small program set up by someone technical can alert you in a chat app when a question or approval is waiting. Open OpenKit to read it and respond; approvals always stay in OpenKit, and replies from outside do not decide requests or start work ([connect a chat system with your own program](../../skills/openkit-ops/references/channel-program.en.md)).
- **Connect two desktop agents**: When two active teammates in the same Workspace each have a desktop agent connected to OpenKit, they can let their agents exchange plain text through **Settings → My channels** ([connect two desktop agents](../../skills/openkit-ops/references/using-openkit.en.md#connect-two-desktop-agents-through-a-channel)):

1. One teammate opens **Settings → My channels**, selects **Connect two desktop agents**, picks the shared Workspace, teammate, and own desktop agent, enters **Total sends before renewal**, and selects **Propose pair**.
2. The other teammate opens **Settings → My channels**, selects **Accept pair**, checks the details, chooses their desktop agent, and selects **Accept pair** in the dialog.
3. The first teammate selects **Confirm this pair**, checks both agents and the limit, and selects **Confirm this pair** in the dialog. Neither agent gains access to other conversations or approvals; either teammate can pause or close the pair, and each can lift only their own pause.

## Whom To Ask

| Refusal | Whom to ask | Action |
| --- | --- | --- |
| **Sign up** or invitation code fails | **Deployment administrator** | Ask for a new invitation ([account onboarding](../../skills/openkit-ops/references/nanocore-operations.en.md#onboard-and-look-up-accounts)). |
| Workspace missing, `Workspace access denied.`, or link fails | **Active Workspace member** | Check your signed-in account, then ask for an invitation in **Account → Workspace access**. |
| `This conversation can't be shown.` | **Teammate configuring Workspace, or author** | Check your account and Workspace; ask about access only for a restricted shared conversation (not someone else's Assistant chat), or ask the author for an Artifact they may share. |
| Assistant refused, no model or local model is ready, or **Start Task** is unavailable | **Deployment administrator** | Ask your administrator to check Assistant Policy, connected models (including any local model), and Worker availability ([connect a working model](../../skills/openkit-ops/references/getting-started.en.md#connect-your-first-working-model)). |
| A Worker, tool, or outside system needs a secret or setup | **You request; administrator approves** | Request a saved secret by reference in Workspace **⋯** → **Vault** → **Credential-use requests** (never type a secret value), or ask an administrator to enable the outside system ([credential requests](../../skills/openkit-ops/references/using-openkit.en.md#request-credential-use-authority)). |
