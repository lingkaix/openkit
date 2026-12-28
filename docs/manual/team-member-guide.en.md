---
status: Accepted
---
# Starting On Your Team's OpenKit Server

This guide shows a new team member how to sign in to an existing OpenKit server, join a Workspace, start a first chat, Task, or Goal, connect personal channels, review outside-system approvals, find results and Knowledge, and know whom to ask when something is refused.

## What You Get

- **Personal Assistant**: A private chat space for your own questions and drafts; other members cannot read your Assistant chats, while a current deployment administrator can.
- **Shared team Workspaces**: Team spaces where members share conversation **Threads**, Worker **Tasks**, multi-step **Goals**, saved files and reports (**Artifacts**), **Workspace changes**, **Knowledge**, **Catalog**, and **Automations**.
- **Needs you**: One inbox across your Workspaces for questions, approvals, reviews, ongoing Tasks and **Goals** (**In progress**), and work **Finished recently**.
- **My channels** (**Settings → My channels**): Personal connections that route your OpenKit inbox to an external chat or notification program, or connect two teammates' desktop agents in a shared Workspace.

## Sign In And Join A Workspace

1. **Set up your account**: Open sign-up is off by default. Ask an administrator for an invitation ([account onboarding](../../skills/openkit-ops/references/nanocore-operations.en.md#onboard-and-look-up-accounts)). Open the `/?register=1` link to reach **Set up your account**. Enter the 43-character **Setup code** sent separately, your **Name**, and a **New password** (8 to 128 characters). Select **Finish setup**, then select **Sign in**. Use **Sign up** on **Account access** only when open sign-up is enabled. Never select **Use bootstrap token**.
2. **Sign in**: On **Account access**, enter **Email** and **Password**, then select **Sign in**. Until you join a Workspace, **Needs you** shows **Welcome**.
3. **Join from a link**: Open the `/invite/workspace?code=...` link from a teammate. Check the Workspace on **Workspace invitation**, select **Accept**, and select **Open Workspace**.
4. **Or join from your account**: Select **Settings** beside your name in the sidebar to open **Account**. Under **Workspace access**, check **My invitations**. Select **Accept**, select **Confirm**, select **Refresh access** if shown, and select **Open**.

## Start A First Chat, Task, Or Goal

- **Personal chat**: Select **Personal Assistant** in the sidebar. Type in **Message** and select **Send message**.
- **Workspace chat**: Select **New** in the sidebar for your current Workspace, or open a Workspace's **⋯** menu and select **New Thread here** to open **What can we get done?**. Sending there opens or reopens your own Assistant conversation in that Workspace rather than a shared team chat.
- **First Task**: Open the Workspace **⋯** menu and select **New Task**. Enter the job and expected output in **Brief**, keep **Model** on the default (such as **Core**, or pick another model your administrator connected, including a local model) and **Sandbox** on **Fresh**, then select **Start Task**, check the Workspace name in **Confirm this message for Worker**, and select **Confirm and send**. Every Workspace member can see a Task, and only the brief, files, and outputs you select enter its **Sandbox**. If your chosen Worker or model is unavailable, OpenKit refuses clearly instead of switching Workers silently. When a Worker needs input or approval, open **Needs you** and select **View request**; after the run ends, select **Inspect** to open the **Inspector** ([run bounded work](../../skills/openkit-ops/references/using-openkit.en.md#run-bounded-work)).
- **First Goal**: For multi-step team work, open the Workspace **⋯** menu (or **Goals** on a phone) and select **New Goal**. Enter **Goal intent**, optionally choose **Give the Coordinator permission to start Workers now** to select allowed Workers and actions (you can also grant, edit, or take back permission later), and select **Create Goal**. Every Workspace member sees the same living board of cards; active members with write access can post notes and propose cards, while the responsible person controls **Pause Goal**, **Resume Goal**, **Cancel card**, delivery reviews, and **Board change proposal** (**Approve** / **Reject**) or **Completion acceptance** (**Accept completion** / **Decline**) decisions. Standing Goal permission never replaces your approval for final completion or actions on outside systems.

## Connect Channels And Review Outside-System Actions

- **Connect two desktop agents**: Two active members of the same Workspace who each have a connected desktop agent can exchange plain text in **Settings → My channels**. One member selects **Connect two desktop agents**, picks the shared Workspace, teammate, own desktop agent, and shared total send limit; the other picks their desktop agent and selects **Accept pair**; the first checks both sides and selects **Confirm this pair**. Neither agent gets access to other conversations or permission to approve requests, and either member can pause, resume, or close the pair ([connect two desktop agents](../../skills/openkit-ops/references/using-openkit.en.md#connect-two-desktop-agents-through-a-channel)).
- **Send inbox attention to an external program**: In **Settings → My channels**, select **Add connection** to register a personal connection for a chat or notification program and save the key shown once. Start your program, select **Open channel** to choose the connection and Workspaces whose attention items go to your inbox, and confirm with the 10-minute code (**Confirm account** or **Enter confirmation code**). Approvals and decisions always stay in OpenKit, and incoming messages from outside do not decide requests or start agent work ([connect a chat system with your own program](../../skills/openkit-ops/references/channel-program.en.md)).
- **Outside systems**: Deployment administrators configure and turn on outside systems (Workspace MCP servers appear in Workspace **⋯** → **Catalog**). When an Assistant, Worker, or connected desktop agent asks to run an approval-gated action on an outside system, OpenKit pauses and asks you in the Thread and **Needs you**, showing the exact action, outside system, and effect (warning when OpenKit cannot undo a write) so you can approve or deny it before anything runs.

## Where Results And Knowledge Are

- **In the Thread**: Outputs appear as **Saved output** cards (**View content** or **Open version**). Select **Inspect** to view changed files in the **Inspector**.
- **Artifacts** (sidebar): Lists Workspace reports, summaries, diffs, and files. Select **Import**, fill **Title** and **Content**, and select **Import** to add material.
- **Workspace changes** (in **Artifacts** or the Workspace **⋯** menu): Holds **Reviews** for non-Git Worker file changes.
- **Knowledge** (sidebar): Holds shared **Notebook pages** for agents. Select **Add knowledge**, fill **Title** and **Content**, and select **Save**. Never put secrets here ([protect sensitive material](../../skills/openkit-ops/references/using-openkit.en.md#protect-sensitive-and-derived-material)).
- **Search** (`⌃K` or `⌘K` in the sidebar): Finds Threads, Workspaces, Artifacts, and settings you can read; on desktop, type a query and choose **View all results** to search messages and Knowledge pages (on a phone, full search opens directly).

For creating a Workspace, comparing candidates, adding imported items to conversations, and Knowledge **Sources** or **Retrieval**, see [Using OpenKit](../../skills/openkit-ops/references/using-openkit.en.md). For desktop clients and tokens, see [desktop client access](../../skills/openkit-ops/references/nanocore-deployment-modes.en.md#administrator-cli-and-remote-mcp-access).

## Whom To Ask

| Refusal | Whom to ask | Action |
| --- | --- | --- |
| **Sign up** or setup code fails | **Deployment administrator** | Ask for a new `/?register=1` invitation ([account onboarding](../../skills/openkit-ops/references/nanocore-operations.en.md#onboard-and-look-up-accounts)). |
| Workspace missing, `Workspace access denied.`, or link fails | **Active Workspace member** | Check your signed-in account, then ask for an invitation in **Account → Workspace access**. |
| `This conversation can't be shown.` | **Teammate configuring Workspace, or author** | Check your account and Workspace; ask about access only for a restricted shared conversation (not someone else's Assistant chat), or ask the author for an Artifact they may share. |
| Policy refuses Assistant, no model or local model ready, **Start Task** disabled, or Task waits on Host | **Deployment administrator** | Ask to check Policy, **Settings → Models and providers** (including connecting a local model provider with its context limit), Hosts, or Workers ([connect a working model](../../skills/openkit-ops/references/getting-started.en.md#connect-your-first-working-model), [provider configuration](../../skills/openkit-ops/references/nanocore-data-root-config.en.md#configprovidersproviderjsonc), [Worker setup](../../skills/openkit-ops/references/getting-started.en.md#prepare-a-worker-and-verify-useful-work), [Assistant Policy](../../skills/openkit-ops/references/getting-started.en.md#where-the-assistant-answers)). |
| Worker, tool, or outside system needs a secret or setup | **You request; administrator approves** | Request an existing saved secret by reference in Workspace **⋯** → **Vault** → **Credential-use requests** (never enter a secret value); an administrator must approve, issue, and connect the grant or enable the outside system ([credential requests](../../skills/openkit-ops/references/using-openkit.en.md#request-credential-use-authority)). |
