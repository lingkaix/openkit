---
name: OpenKit Web UI
kind: design.md
status: Accepted
updated: 2026-12-25
canonical: this file (repo root) is the single source of truth for OpenKit Web UI design
sources:
  - docs/product-vision.md    # why the product exists
  - apps/web/README.md        # how the app is built
  - Claude Design project 7579f69f-4474-492b-bf09-b85e2ac9f56c (visual reference boards)
  - Adobe Spectrum 2 semantic design tokens (source of the visual values)

tokens:
  color-roles:                        # the only colors that markup may reference (§4)
    accent:         "--accent-background-color-default"   # primary action, focus, send
    on-accent:      "--text-color-on-accent"
    text-primary:   "--text-color-primary"                # headings, key copy
    text-default:   "--text-color-default"                # body
    text-secondary: "--text-color-secondary"              # supporting text, meta, icons
    surface-page:   "--surface-page"                      # app canvas
    surface-card:   "--surface-card"                      # card on canvas
    surface-sunken: "--surface-sunken"                    # sidebar, chips, user bubble
    layer-1:        "--background-layer-1-color"          # inspector, sheets, composer dock, decision card
    separator:      "--separator-color"                   # hairline dividers
    border:         "--border-color-default"              # control borders
    selected:       "--highlight-selected"                # active navigation, selection tint
    overlay-hover:  "--overlay-hover"                     # row and item hover
    surface-skeleton: "--surface-skeleton"                # loading placeholders
  typography:
    family-sans: "Source Sans 3"
    family-code: "Source Code Pro"
    base:        "14px desktop · 17px touch (Spectrum 2 font-size-100)"
    weights:     "400 / 500 / 700 / 800"
  radius:
    sm: "4px"        # chips, checkboxes, swatches
    default: "8px"   # inputs, menus, navigation rows
    lg: "10px"       # cards, dialogs
    xl: "16px"       # composer, user message bubble
    full: "9999px"   # buttons, avatars of people
  spacing:
    scale: "2 · 4 · 8 · 12 · 16 · 24 · 32 · 40 · 48 · 64 (px, Spectrum ramp)"
    control-height: "24 sm · 32 md (default) · 40 lg desktop; 30 · 40 · 50 touch"
    min-touch: "44px hit area on a coarse pointer (the drawn size follows the scale)"
  layout:
    shell-break: "800px: sidebar at or above, phone layout below (§3.4, §12)"
    thread-column: "760px"
    page: "1080px"
---

# OpenKit — Design Guide (DESIGN.md)

This guide owns the presentation design of the OpenKit Web UI: layout, visual language, components, states and wording. It states intent, so that later work keeps the shape of the product. It does not decide product behavior: what Workspaces, Threads, Turns, Items and work mean is in [Core](docs/core/README.md), and how the app is built is in [`apps/web/README.md`](apps/web/README.md).

The Claude Design project named above holds reference boards. A board shows visual language and elements. It does not admit or exclude a product surface. The token files (§4.6) connect this guide, the boards and the code. Exact pixel values belong in the code.

---

## 1. Overview — what OpenKit is, and what the UI must be

OpenKit is an **agent workspace**: a place to give real work to a team of agents, supervise it, keep its outputs and history, and improve how people and agents work together. Everything the UI shows follows one hierarchy:

```
Workspace → Thread → Turn → Item[]   (+ Artifact as a durable output)
```

The interface answers at a glance: who is responsible for what, how far the work is, what the agents said and handed over, which outputs are ready, and **when a person needs to step in and when they can just watch the result.**

**The UI is the instrument of a supervisor, not a chat toy and not a marketing page.** The first screen is the usable workbench. No landing page, hero section or tour comes before it. It should feel calm, dense and professional.

NanoCore decides everything, and the Web UI displays it. Work can start in the Web UI, through remote MCP or in a chat channel, so the UI makes work legible **whichever way it started** (§9.7), and it stays honest when NanoCore cannot be reached (§9.12).

---

## 2. Design principles

Leave enough white space to read without pressure. Show a warning, a count or a color only when the person has something to do. Choose what matters now and put the next action in reach. Move rare actions into menus and secondary details out of the way. Show the work in the timeline. Keep IDs, raw arguments and logs behind Inspect or details. Give every control a clear purpose and a plain label. Keep text readable and controls easy to find and tap. Space at the top is scarce: a logo there also does something.

1. **Little interaction by default; strong intervention always one step away.** Agents proceed on their own, the system asks a person only at the points that matter (a decision, blocked work, a review), and a person can walk in at any time. The test for a proposal: does it ask people for more ongoing involvement, or less, while intervention stays cheap? More is the wrong direction. The gain comes from one person supervising many pieces of work, and attention is the resource that does not get cheaper.
2. **Capable but neat.** Carry conversation, outputs, settings and supervision without clutter. Prefer tone, grouping and compact spacing over borders and frames inside frames.
3. **One stream of information at a time.** Prefer one column with a view choice over permanent side-by-side panels.
4. **Legible, stoppable and gated work earns trust.** Make work visible, ask before consequential actions, and let people interrupt.
5. **Plain language over jargon.** People who are not technical are first-class users. Identifiers, logs and diagnostics stay behind a further step.
6. **Status is text and color, never color alone.**
7. **Every output and action can answer "why".** It leads back to what started it, who started it and when.
8. **Honest surfaces.** Ship no inactive or decorative control. A surface that the server cannot back stays out of navigation and routes (§11).

---

## 3. Information architecture and app shell

The shell has two regions: the sidebar and the main panel. A Thread can open an inspector beside its conversation.

```
┌──────────┬──────────────────────────────────┬─────────────┐
│ SIDEBAR  │ MAIN: one centered column        │ INSPECTOR   │
│ 240px    │  header: name, actions, view     │ optional,   │
│          │                                  │ one run of  │
│ sections │  timeline of runs                │ this Thread │
│ Threads  │                                  │             │
│ account  │  composer dock (bottom)          │             │
└──────────┴──────────────────────────────────┴─────────────┘
```

Below 800px the sidebar goes away and a bar at the bottom takes its place (§3.4).

### 3.1 Left sidebar

The sidebar has two modes. The phone drawer shows the same content.

**App mode**

- **Brand row:** the full OpenKit wordmark (§8.2) leads home. Beside it are Search (⌃K / ⌘K) and New (⌃N / ⌘N), each an icon with a name and a hint. The phone drawer adds Close.
- **Top block, in this order:** Needs you, Personal Assistant, Artifacts, Knowledge and Automations. Needs you carries a count over every Workspace of the caller. When a Workspace could not be read, the count says "Incomplete" instead of a number that is too low. The shell shows no search strip above the content.
- **Workspace groups:** one group for each Workspace of the caller. The selected Workspace is first and open; the others follow by name and are closed. A closed group reads nothing until it opens. Each group holds **one list of Threads** without headings for types, because Chat, Task and Goal are activities of a Thread, not kinds of Thread.
- **Thread rows:** the glyph shows the activity. A row has at most one mark at its end, by priority: a dot for Needs you, the count of unread replies, or a spinner for work in progress. A hint and the accessible description give the full name and state. A Task sits one level under its Goal; a deeper row is shown at that level with "via" and the name of its direct parent. Arrow keys move between rows and open or close a parent. A long list ends with "Show more".
- When the list cannot be read, the last rows stay, with "Thread status unavailable" and "Retry Threads".
- **Group menu (⋯):** the places of that Workspace, new work in it (New Thread here, New Task, New Goal), and which types the list shows. Choosing a place or new work selects that Workspace first.
- **Foot:** the account row (Profile, Appearance) and the Settings gear stay fixed. Only the Workspace list scrolls between the top block and the foot. An empty list offers New workspace.

**Settings mode**

The body changes to Back to app, a Workspace picker with New workspace, and the groups Workspace, User, Server and Administration. The groups Server and Administration appear only for a person who administers the deployment. Showing the groups together does not join their permissions. The main panel never contains a second Settings sidebar.

**Names.** One label for each concept. The list of surfaces, with title, address and place in the navigation, is `apps/web/src/app/surfaces.ts`.

| Concept | UI label |
| --- | --- |
| Private conversation with the Core Assistant | Personal Assistant |
| Queue of what waits for a person | Needs you |
| Activity of a Thread | Chat · Task · Goal · Conversation when the type is unknown |
| One Turn | Run |
| Choice of model | Model |
| Reasoning effort | Thinking |
| Gallery of components | All components, under Appearance |
| Evidence and records for administrators | Diagnostics |
| Models, accounts and routes | Models and providers |

Daily UI shows no identifiers, hashes, file paths or internal words. `apps/web/src/app/ui-copy.test.ts` and the check in the timeline copy module hold the lists. The inspector and Diagnostics may show records as they are.

**Addresses.** One address for each destination; supported moves redirect and keep their search and hash, while retired addresses show Not found.

- `/needs-you` is the start page.
- `/assistant` opens the private Assistant Thread of the caller.
- `/new` starts work in the selected Workspace. The first message goes to the private Assistant conversation of the caller there, never to a shared Thread.
- `/w/:workspaceId/t/:threadId` is the one address of a Thread. The page adapts to Chat, Task or Goal.

### 3.2 Main panel

- **One centered column.** Do not split the main panel unless the work needs a comparison.
- **Thread header:** one bar with the name, a state dot and word while running, interrupted or archived, Stop run during work and More. Stop run opens a confirmation that explains what stays and offers Keep running. The menu holds Rename thread, Archive thread, Details of the run and Keyboard help. A Task names its Goal. Keep the outcome beside the run. More offers Mark read when there are unread replies. Above the composer show one control. A down arrow and the count of unread replies below the view lead to the first such reply. Otherwise offer a jump to the latest entry when the reader scrolls up. On a phone, Stop run stays within reach beside the composer or in the read-only record header.
- **Timeline:** use one view. Show messages and answers in order, decisions with their actions and results with their names. Offer Show more for a person's message longer than twelve lines. Keep answers open. If there are no steps, put Details beside the author of the answer. Name the initiator when no message starts the run. One line describes live work and opens a list with one short description per step. Afterward it shows elapsed time and the step count when known. A failure appears once with the action the person can take and See details. Keep run numbers, identifiers, raw input and output, supplied Skills and audit links in the inspector. A person who returns finds "New since you were here", with a short count of what changed since then.
- **Needs you bar:** links above the timeline lead to waiting requests that are outside the visible area.
- **Composer:** at the bottom of a Thread. While a Task cannot take a message, an empty box says when sending becomes possible. When there is text, a file or an Artifact, say that the draft stays. Discard draft is in the Add menu. Browsers without content sizing show a single line that scrolls inside the field. On every work surface the bottom is where people talk to the AI.
- **Goal page:** the board of the Goal comes first (intent, cards with their Tasks, Plan, decisions), then what needs a person, then the timeline of the Coordinator.

### 3.3 Inspector

The panel titled Run details shows the facts about one run that daily UI leaves out: identifiers, raw outputs, audit links, supplied Skills and activity that the worker reported. It is 15rem wide beside the conversation when the Thread is at least 47rem wide, and covers the whole Thread when the Thread is narrower. It has its own Close control and does not trap focus. On a phone it is a sheet (§3.4).

**The inspector is never required.** Anything that needs a person appears in the Thread itself, in Needs you with its counts, and, when it is urgent, as a toast (§9.10).

### 3.4 Phone layout

The phone is a supported layout. The shell has no minimum viewport.

- **Section bar:** below 800px five buttons sit at the bottom: Needs you, Assistant, Knowledge, Artifacts and More. Each label stays on one line. More opens the drawer with the content of the sidebar. The bar hides while a text area has focus, so the composer keeps the space above the keyboard.
- **One line above the timeline** joins what is happening now with the count of decisions. It opens the next decision.
- **Sheets** replace panels. A decision opens at full height with its commit buttons in a fixed band at the bottom. The steps and the inspector open at 60% of the height and can expand. At most two sheets are stacked. Back closes the top sheet and stays on the Thread.
- **Dialogs** become full-height sheets with full-width buttons (§9.15).
- Safe areas pad the shell, the composer and the sheets.

---

## 4. Color & the theme system

OpenKit derives all color from **Adobe Spectrum 2** semantic tokens. Component markup references *semantic* tokens (surface / text / accent / status / skeleton), **never** raw palette swatches (`--spectrum-gray-200`, `--spectrum-red-100`, …) and never hard-coded hex. This single discipline is what lets the light and dark schemes swap cleanly under the same markup.

### 4.1 Core semantic roles

Values come from `@adobe/spectrum-tokens` (pinned exactly) through the generated bridge (§4.6). Light / dark below.

| Role | Token | Spectrum 2 source | Light / dark | Use |
|---|---|---|---|---|
| Accent | `--accent-background-color-default` | accent-background-color-default | `#3B63FB` / `#4069FD` | primary buttons, focus, send |
| Accent text | `--accent-content-color-default` | accent-content-color-default | `#3B63FB` / `#5681FF` | links, active nav text |
| On-accent | `--text-color-on-accent` | white | `#FFFFFF` | text/icon on accent fills (Noir: dark ink on gold) |
| On-negative | `--text-color-on-negative` | white | `#FFFFFF` | text/icon on the negative fill, every style |
| Text primary | `--text-color-primary` | heading-color | `#131313` / `#F2F2F2` | headings, key copy |
| Text default | `--text-color-default` | neutral-content-color-default | `#292929` / `#DBDBDB` | body |
| Text secondary | `--text-color-secondary` | neutral-subdued-content-color-default | `#505050` / `#AFAFAF` | supporting, meta, icons |
| Canvas | `--surface-page` | background-base-color | `#FFFFFF` / `#111111` | app background |
| Card | `--surface-card` | background-layer-2-color | `#FFFFFF` / `#222222` | cards on canvas |
| Sunken | `--surface-sunken` | background-layer-1-color | `#F8F8F8` / `#1B1B1B` | sidebar, chips, user bubble |
| Separator | `--separator-color` | gray-200 | `#E1E1E1` / `#323232` | hairlines |
| Border | `--border-color-default` | gray-300 | `#DADADA` / `#393939` | control borders |
| Selected | `--highlight-selected` | accent at 10% | | active nav, selection tint |
| Hover overlay | `--overlay-hover` | transparent-black-75 / transparent-white-75 | | row / item hover |
| Skeleton | `--surface-skeleton` | gray-200 | | loading placeholders (§9.12) |

### 4.2 Status colors — the status vocabulary

Status is **always text and semantic color**. There are five families, and each word belongs to one family, so the same state reads the same way everywhere. A StatusLight (§9.3) draws the ink of the family as a dot beside text in the default color; a Badge uses the subtle background of the family with readable ink. Both follow the color scheme, so the meaning stays while the look changes.

| Family | Words it owns |
|---|---|
| **Informative** (blue family) | Running · Working · In progress |
| **Notice** (orange family) | Needs you · Needs review · Awaiting approval · Blocked |
| **Positive** (green family) | Done · Finished · Completed · Approved · Ready |
| **Negative** (red family) | Failed · Rejected · Error |
| **Neutral** (gray family) | Idle · Paused · Draft · Queued · Stopped · Interrupted · Cancelled · Archived |

Do not invent new status hues, and do not reuse a family for a meaning outside its column.

### 4.3 Worker identity hues

Human = **circle** avatar with initials. Worker agent = **rounded-square** avatar with initials. Each named worker keeps **one hue on every surface and in both color schemes**; the step adapts to the scheme so initials stay readable (brand + identity never shift):

- **Scout → seafoam**, **Quill → purple**, **Ledger → indigo**, **Pixel → orange**, **You → blue**.

Sample data uses these four workers and one person.

### 4.4 Prohibitions

No decorative gradients, blurred backgrounds, floating shapes or hero compositions. **No raw Spectrum tokens and no literal color, spacing or radius values in component markup**, only the semantic tokens of §4.6. The tests in `apps/web/src/test/` enforce this.

### 4.5 Appearance: mode × style

Appearance has two independent choices. **Mode** picks the color scheme; **Style** picks the look. Every scheme-dependent semantic token is a `light-dark()` value, so it resolves from the element's `color-scheme`; every style value comes from `@adobe/spectrum-tokens` through the generator (§4.6). Worker-identity hues and status families are the same in every style; the OpenKit logo (§8.2) is the same everywhere.

- **Mode.** **System** (default): the root declares `color-scheme: light dark` and follows the operating system's preference; `<meta name="color-scheme" content="light dark">` makes native controls and scrollbars follow too. **Light** / **Dark**: the user's override sets `data-color-scheme` on the document root.
- **Style.** **Spectrum** (default): Spectrum 2 neutral grays and the blue accent. **Classic**: **Paper** in light mode (warm gray layers with a paper page one step below white and lighter sheets, pine-green accent from the Spectrum green ramp) and **Noir** in dark mode (warm near-black layers on the Spectrum dark scale, gold accent from the Spectrum yellow ramp with dark text on it). Classic sets `data-style="classic"` on the root, so under System it follows the OS like Spectrum. Warm grays keep the OKLCH lightness of each Spectrum gray step and take the Spectrum brown hue at a small fixed chroma; text, borders, fills and layers all use them. Negative fills keep white text in every style.

**Switching model.** Both choices live in **Settings → Appearance** as compact sample cards with accessible radio labels: Mode (System shows light and dark halves in the current style) and Style (each card shows the schemes the current mode can show). They are stored in the browser and restored on reload. The choice never lives in a global header or on the sign-in page. Previews that must show a fixed scheme or style (the sample cards, the gallery's "Light and dark side by side" option) pin their own subtree with `.ok-scheme-light` / `.ok-scheme-dark` and `.ok-style-spectrum` / `.ok-style-classic` and never change the stored choice.

### 4.6 Token bridge (the reconciliation anchor)

`apps/web/scripts/gen-tokens.mjs` takes the pinned `@adobe/spectrum-tokens` package and writes `apps/web/src/styles/spectrum.generated.css`: the allowed Spectrum 2 tokens as `light-dark()` values, and the values of the Classic style. `apps/web/src/styles/tokens.css` maps the semantic roles onto them, and `apps/web/src/styles/theme.css` gives them to the Tailwind utilities. Components use only these semantic tokens. The same values serve the boards and the code. Tests compare the files with the package.

---

## 5. Typography

- **Sans:** `Source Sans 3` (open substitute for Adobe Clean); `Source Code Pro` for code, diffs, IDs, and protocol values.
- **Self-hosted.** Both families ship with the app as variable fonts (`@fontsource-variable`, SIL OFL 1.1) with `font-display: swap`; no font CDN.
- **Two scales, from the token package.** Sizes are Spectrum 2 `font-size-*` tokens with a desktop and a mobile value; the mobile value applies on a coarse pointer (`pointer: coarse`), not by viewport width. Body/UI 14px desktop, 17px touch (`font-size-100`); detail 12/15 (`font-size-75`); prose 16/19 (`font-size-200`); headings 18 · 22 · 28 desktop, 22 · 27 · 34 touch (S2 `heading-size-xs` · `-m` · `-l`). Type is compact and proportional to the surface: large headings only for page/section identity; smaller headings inside panels, sidebars, and repeated items.
- **Weights:** 400 body · 500 medium (nav, labels) · 700 bold (small headings, chips, buttons) · 800 heading weight (`font-heading`: every heading at a heading size — page, dialog and section titles, empty-state titles — and the wordmark). S2 sets `heading-sans-serif-font-weight` to extra-bold; the token test pins it. There is no 600 and no separate extra-bold utility (the surface-guard unit test fails on `font-semibold` / `font-extrabold`, and on a heading-sized heading without `font-heading`).
- **Line height:** heading 1.23 · UI 1.3 · body 1.5.
- **Letter spacing 0**, except all-caps eyebrows/kickers/section labels at `0.06em`. Never scale font size with viewport width.

Conversation message bodies (user bubble, assistant text, report) use prose (16 desktop / 19 touch) in the timeline and the preview; UI chrome stays at body size.

Key roles: page and dialog title `22px/800` (27 touch, S2 heading M); display `28px/800`; item-card title `14px/700`; body `14px/1.5`; meta & detail `12px`; micro labels / chips / counts `11px/700`; eyebrows `11px/700 uppercase +0.06em`.

---

## 6. Spacing, sizing & shape

- **Spacing ramp (px):** 2 · 4 · 8 · 12 · 16 · 24 · 32 · 40 · 48 · 64. Compact by default; group with tone and spacing, not boxes.
- **Control heights** are Spectrum 2 `component-height-*` tokens: S 24 · **M 32 (default)** · L 40 on desktop; 30 · 40 · 50 on a coarse pointer. Buttons, Pickers, text fields, nav rows and Tabs draw at the token height; dense contexts (card actions, inline approvals, toolbars) use S; L is for a rare emphasized call to action.
- **Hit area:** on a coarse pointer every button and link gets a centered 44×44px minimum hit area from a transparent pseudo-element, so the drawn control keeps its scale while touch stays at least 44px. A fine pointer keeps the drawn size (S2 desktop). Neighbouring controls keep at least 8px between them on touch, and small ones enough that the 44px areas do not overlap (ActionGroup). No global minimum height on buttons or inputs, and no 44px height override on a control, except in the action row of the composer (a test checks this).
- **Pill buttons:** side padding is the S2 pill edge-to-text token for the size (12 · 16 · 20 desktop, 15 · 20 · 25 touch). Minimum width is 3 × the height (S2's floor is 2.25 ×), so a one- or two-word label stays a slim pill, never a near-circle; the floor applies to plain-text labels only, not to icon buttons or toggles. Radius stays full (height / 2). Button sizes live in the CSS components layer, so a call site's utility can still override them.
- **Radius:** 4 chips/swatches · **8 cards, inputs, menus, nav, kanban cards** · 10 item/dialog cards · 16 composer & user bubble · full (pill) for buttons, chips, avatars, phase pills. Radii come from Spectrum's corner scale expressed as bridge tokens only — no ad-hoc literals.
- **Borders:** 1px default control border; 2px emphasized/selected/focus.
- Use stable dimensions for fixed-format controls (theme cards, composer, counters, badges); dynamic content must not resize surrounding layout.

---

## 7. Elevation & motion

- **Elevation is for floating layers only.** Resting cards, the decision card and Kanban cards have **no shadow**: they separate by tone (`layer-1`) or a hairline. Menus / popovers / toasts `0 4px 12px rgba(0,0,0,.14)`; modals `0 12px 40px rgba(0,0,0,.24)`. In dark mode menus and dialogs also draw a 1px border (S2 popover border opacity 0 light / 1 dark). The composer is the one resting surface with a faint shadow.
- **Motion is quick and confident:** 130ms micro (hover/press), 160ms control, 190ms overlays, on `cubic-bezier(0.45,0,0.4,1)`. No long, showy transitions. **Motion guard:** under `prefers-reduced-motion: reduce` a base-layer rule ends every transition and animation at once (state changes stay, movement goes).
- **Focus outline:** S2 keyboard focus is a 2px solid outline in the focus color, 2px off the control, always visible for keyboard use. It is an `outline`, never a box-shadow ring, so it survives forced colors and never paints a gap in the canvas color. Switch and radio draw it on their drawn control; a composite field (composer box) draws it on the box when its textarea has keyboard focus.

---

## 8. Iconography & logo

### 8.1 UI icons

- **Remix Icon** glyphs, compiled into the app as inline SVG and tinted with `currentColor`. `apps/web/src/primitives/Icon.tsx` lists the glyphs in use. Do not draw a new icon when a suitable one exists.
- Sizes are the S2 `workflow-icon-size` tokens: small 16 · medium 20 · large 22 on desktop, 18 · 24 · 28 on a coarse pointer. An icon without a size follows its control: small controls carry small icons, medium controls medium, large controls large.
- An icon-only control has an accessible label and a hint.

### 8.2 The OpenKit logo

The logo is a brand asset, not a UI icon: it is gold in every theme and never takes `currentColor`. The generator (`apps/web/scripts/generate-brand.mjs`) owns every coordinate; this section owns the concept, the number system, and the rules the generator implements. Never hand-edit a generated asset; change the generator and regenerate.

**Concept.** A rotating vortex, read as a galaxy, a black hole, or a magic gate, forms the **O** of OpenKit: three nested open bands of different widths turn inward. A big four-point star sits in the outer band's opening, and two small stars circle the O toward the lower left. The feel is friendly and reliable, yet lively and imaginative: no sharp points anywhere (round band caps; the stars carry a thin round-join stroke that softens their tips), even spacing, and a loose, non-mechanical star rhythm.

**Number system.** Every logo size is one step of a golden ladder, `L(n) = 20 × √φ^n` with `√φ ≈ 1.27202`, so every two steps multiply by φ. Ladder values: L(2) 32.36 · L(1) 25.44 · L(0) 20.00 · L(−1) 15.72 · L(−2) 12.36 · L(−3) 9.72 · L(−4) 7.64 · L(−5) 6.01 · L(−6) 4.72 · L(−7) 3.71.

| Element | Step | Size |
| --- | --- | --- |
| O outer radius | L(2) | 32.36 |
| Big star half-height | L(0) | 20.00 |
| Lower-left star half-height | L(−4) | 7.64 |
| Upper star half-height | L(−5) | 6.01 |
| Outer, middle, inner band width | L(−4), L(−5), L(−6) | 7.64, 6.01, 4.72 |
| Radial space between bands | L(−7) | 3.71 |
| Big and lower-left star clearance to the bands | L(−7) | 3.71 |
| Upper star clearance to the bands | L(−5) | 6.01 |

These relations follow: the O radius is φ × the big star; each band is one step thinner than the band outside it, and the space between bands is the next step down; the two small stars have the sizes of the outer and middle bands; the big star and the lower-left star sit exactly one band space away from the bands, so they belong to the same rhythm as the bands.

**Fixed geometry (not sizes).**

- **Band openings:** 80°, 105°, and 150°, outer to inner, centred at 9:51, 5:30, and 1:30 on a clock face. The outer opening faces the big star so the star sits in its mouth; each opening is about 120° counter-clockwise from the one outside it. Inner openings stay off 12, 3, 6, and 9 o'clock, where the inner band reads as a glyph (a smile, a C, a horseshoe, or an @).
- **Spin:** each band runs clockwise from its opening and drifts inward by 2.4% of the O radius along its length, so the set reads as an inward spin.
- **Stars:** upright four-point stars with height : width = 20 : 15.5. Each side is a cubic Bézier whose control points sit 0.3 along its own tip and 0.07 toward the next tip. The stars sit at 9:51 (big), 8:12 (lower-left), and 11:51 (upper). Each star moves inward along its clock ray until its outline is its clearance away from the real band outline.

**Color.** The mark uses one diagonal gradient across the O, `#FFD65E` → `#FFC233` → `#EE9F00` from top left to bottom right. Each star uses `#FFD860` → `#F7B400`. In the wordmark, one vertical ramp from cap height `#FFC53D` to baseline `#EA9C00` covers both the O and the letters, so the O reads as a letter. Opaque assets use white (`#FFFFFF`) or the Noir canvas (`#1E1B14`).

**Wordmark.** The mark is the O, followed by "penKit" in Nunito SemiBold (600, SIL OFL 1.1). At this weight, the letters' stems match the visual weight of the bands. The O's outer diameter is 1.08 × cap height; at 1.32 × it read as an icon placed before a word. The O sits on the baseline with a 2% cap-height overshoot. The O-to-p distance is Nunito's own O-to-p ink gap (12.8 per 100 px of font size). Shipped assets carry the letters as outlines, so no asset depends on a web font.

**Small sizes.** The full mark is for 48 px and larger. Below 48 px, use the **small mark**: the bands and the big star, without the two small stars. A 16 px raster shows the bands only.

**Motion.** There are two animations, each for its own kind of scene. Both are pure CSS inside the SVG, with no script, so they work in `<img>`, as a CSS background, and inline.

- **Loader (full motion), for loading.** It plays an entrance once, then repeats a loop until it is removed.
- **Standby (stars only), for waiting and idle.** The vortex stays still and the three stars light one after another, in a loop.

The bands turn clockwise about the O centre, one full turn each, from the inside out. The stars light from the biggest to the smallest. The stars are dark while the bands turn, because the big star sits inside the outer band's mouth.

| Loader entrance (plays once) | Inner band | Middle band | Outer band | Big star | Lower-left star | Upper star |
| --- | --- | --- | --- | --- | --- | --- |
| Fade in | 0.00–0.60 s | 0.15–0.75 s | 0.30–0.90 s | — | — | — |
| Turn | 0.00–1.20 s | 0.15–1.35 s | 0.30–1.50 s | — | — | — |
| Light | — | — | — | 1.40–1.85 s | 1.60–2.05 s | 1.80–2.25 s |

| Loader loop, 3.2 s cycle (starts at 2.25 s) | Time in cycle |
| --- | --- |
| Full logo holds | 0.00–0.95 s |
| Stars go out together | 0.95–1.20 s |
| Inner, middle, outer band turn | 0.95–2.15 s, 1.10–2.30 s, 1.25–2.45 s |
| Big, lower-left, upper star light | 2.35–2.80 s, 2.55–3.00 s, 2.75–3.20 s |

- **Easing.** A band turn uses `cubic-bezier(0.45, 0, 0.2, 1)` and a band fade-in uses `cubic-bezier(0.25, 0.1, 0.25, 1)`. A star lights in two stages. First it rises for 0.25 s on `cubic-bezier(0.2, 0.7, 0.3, 1)`: opacity 0 → 1, scale 0.3 → 1.08, rotation −30° → 0°. Then it settles to scale 1 for 0.20 s on `cubic-bezier(0.4, 0, 0.6, 1)`. A star goes out in 0.25 s on `cubic-bezier(0.4, 0, 1, 1)`: opacity → 0, scale → 0.6.
- **Standby** uses the loader loop's cycle with opacity only. The bands stay visible and still. The stars hold, go out, and fade in at 2.35 s, 2.55 s, and 2.75 s (0.25 s each), every 3.2 s.
- **Reduced motion.** The loader follows `prefers-reduced-motion`. Under reduced motion, its bands fade in without turning, and then it runs the standby loop, so loading still shows progress without movement. Standby is opacity-only, so it is safe under every motion setting.

**Usage.**

- **Loader.** Use it for app-level loading before any content shape exists. Today that is the Web boot splash, which shows before the bundle mounts. Data loading inside a surface keeps skeletons (§9.12); never use the logo as a control spinner.
- **Standby.** Use it for waiting and idle states. No current surface uses it; a surface that adopts it records that here.
- **Logo motion and §7.** Logo motion is a brand moment and is exempt from the UI motion durations in §7. It never applies to controls.
- **Sidebar.** The sidebar brand row shows the wordmark (§3.1).

**Asset kit.** The kit lives in `apps/web/public/brand/`:

- Square mark: transparent, white, and Noir backgrounds (SVG, plus 512 px PNG).
- Horizontal wordmark: transparent, white, and Noir backgrounds (SVG and PNG).
- Small mark (SVG).
- `openkit-loader.svg` and `openkit-standby.svg`.

The favicons live in `apps/web/public/`:

- `favicon.svg`: the small mark.
- `favicon.ico`: 16 px bands only, plus 32 px and 48 px small mark.
- `apple-touch-icon.png`: 180 px, full mark on the Noir canvas.

Regenerate the kit with `pnpm --filter @openkit/web brand:generate`. A unit test fails when the committed SVGs differ from the generator output.

---

## 9. Components and patterns

Components live in `apps/web/src/primitives/`. The gallery under Settings, Appearance shows them. Class names of the design system start with `ok-`.

### 9.1 Conversation items

- **Message of a person:** a soft bubble with 16px radius, a name and a round avatar. The messages of the viewer align right and carry a You marker; the messages of other people align left.
- **Answer of an agent** (`ok-msg-assistant`): calm text without a box, with a square avatar and a line for author, time and channel. Markdown gives headings, lists, links, quotes and code. Headings start below the page heading, and wide code and tables scroll inside the message. Raw HTML stays literal, images load nothing from outside, and a link cannot run code. Messages of people and raw evidence are shown word for word.
- **Item** (`ok-item-card`): a **decision** that waits for a person is the one boxed item, a card on `layer-1` without border or shadow, with its actions under the text. Every other item is a plain row with an icon, a title and details.
- **Decision:** it shows the exact effect before Approve is possible, and says beside each control what the control does. When a question or an approval is settled, the same item shows the answer, who gave it and when.

### 9.2 Composer

One rounded container (16px radius, card surface) with the text area on top and one row of controls below. The start page and the Thread use the same component. The Thread fills the visible viewport. Its compact composer sits below the scrolling timeline and above the phone section bar or keyboard. The text area grows and shrinks with its content.

- **Row of controls, in this order:** add an Artifact or a file, the agent to talk to, Model, Thinking, dictation, and a small round Send button. Dictation appears only when transcription is configured.
- A conversation with the Assistant does not show the agent choice. Elsewhere the choice offers the Assistant, a running worker or Coordinator, the Knowledge Manager, the workers configured for the Workspace, and New Task.
- The Model choice shows product labels only, never a provider route, an account or a Sandbox. Thinking appears when the model offers levels.
- The menu for files also holds Advanced settings for work in a Task, where a person can choose a kept Sandbox instead of a fresh one.
- Chosen Artifacts and files appear as removable chips between the text and the controls.
- **New Task work is confirmed once more**, with or without files, because the whole Workspace can see a Task. Before a message goes to New Task or to a worker configured for the Workspace, a dialog shows the text, the files if there are any, and the Workspace that receives them. The worker that already belongs to the Thread gets a message without this step.
- While a Task runs, Send becomes Steer when the run accepts input. Otherwise the draft stays, and the composer says why.
- A failed send keeps the draft. When it is unknown whether the message arrived, the composer offers Check, which repeats the same request (§9.12).
- Enter sends and Shift+Enter adds a line.

### 9.3 Buttons, status, fields

- **Buttons** are pills in three sizes (§6) for the actions of a view or dialog. Roles: `accent` is the one main action of a view, `primary` a strong neutral action, `secondary` Cancel, Not now or Back, and `negative` stopping work or the confirming step of a destructive action. Each role has a `fill` and an `outline` style. A Button stretches across its container only in the footer of a phone dialog.
- **ButtonGroup:** Buttons 16px apart, wrapping; `align="end"` for dialog footers.
- **ActionButton:** for toolbars, rows and inline commands (Copy, Retry, Open, More): 8px radius, medium weight, the same three heights. `isQuiet` has no fill until hover; the default has a gray fill. An icon-only ActionButton is square and has a hint.
- **ToggleButton:** an ActionButton with a selected state (a view choice, a rating); `aria-pressed` follows the selection.
- **ActionGroup:** related ActionButtons or ToggleButtons in one labelled row, 8px apart. On a coarse pointer small controls sit 14px apart, so their hit areas do not overlap (§6).
- **Disclosure:** a section toggle is a quiet ActionButton at the start of the line with a chevron and `aria-expanded`, never a full-width pill.
- **StatusLight:** a colored dot and plain text without a fill, for the state of work or health. The dot uses the ink of its status family with a contrast of at least 3:1; the word carries the meaning.
- **Badge:** a small filled label for a count or a short category (`3 files`, `New`). `CountBadge` is the round count and shows nothing at 0.
- **Tag:** a gray label for context and origin, without interaction (composer context, `via Slack`). It truncates and keeps the full value in its title.
- **Tooltip:** on hover and keyboard focus, with inverse fill. It adds to a fact and is never its only place. An icon-only control gets one from `title`.
- **Fields:** TextField, Picker (one choice from a list), Switch and RadioGroup at the medium height with 8px radius, and with states for focus, invalid and disabled. In one row a TextField, a Picker and a Button share one height. The label sits above the control in small muted text (`ok-field-label`), help and error text below. RadioGroup `look="cards"` shows the choices as cards. The options of a Picker show the selection with the row tint and bold text.

### 9.4 Avatars, navigation rows, count badges

People have a round avatar, workers a rounded square (§4.3). All navigation rows share one quiet look: hover tint, and for the active row the selected tint with bold accent text. Count badges mark work that waits for a person.

The hint of a Thread row is a compact preview without interaction. It shows at most three lines of the name and keeps the state apart from it. It sits beside the sidebar, or below the row on a phone, stays inside the viewport, and lets the pointer pass through to the rows near it.

### 9.5 Goal phase stepper (`ok-phases`)

Draft › Plan › Execute › Review, with the current phase lit: informative, or notice when it waits for a person. It shows the lifecycle only; blocked or paused detail stays in the content. The component is in the gallery, and no screen uses it yet (§11).

### 9.6 Turn separators (`ok-turn-sep`)

A light labelled divider that groups the items of one run without a box around the stream.

### 9.7 Channel attribution

An item can say **where** it came from: a quiet Tag such as `via Slack` next to the author. The Web UI is the one place that shows work from every channel.

### 9.8 Kanban (`ok-kanban`)

Columns of 250px on `layer-1` without a border, with a title and a count, and cards of 8px radius without a shadow that show a title, the avatar of the worker and details. A board is a view of a Goal, never a place of its own: a card opens the conversation. Dragging a card is a command to the Goal, never free arrangement, and never a way to mark work as done. The component is in the gallery, and no screen uses it yet (§11).

### 9.9 Artifact rows (`ok-artifact-row`)

Icon, name and details. An Artifact is a durable output, and a finished run shows its outputs in the main flow.

- A reference in a Thread opens the exact version it names. When that version is not available, it says so and shows no other version.
- A saved output reads differently from a record of changed files. Titles and paths wrap and are not cut.
- The type comes from the loaded content, never from a guess based on the title.
- Changes of a worker in files outside Git show their paths and the readable difference, and a person accepts or rejects them. A recorded review is evidence of the past, not a current permission.

### 9.10 Toast (`ok-toast`)

A short notice about something that happened elsewhere, with View and a close button. It never blocks, and closing it removes nothing from Needs you.

- **What makes a toast:** a decision that blocks work and that the viewer can take, a failure of work the viewer waits for, and work the viewer just started in another Thread. The end of successful work makes a toast only when the person turned that on under Appearance.
- Nothing appears for the Thread that is already open. While a dialog or sheet is open, or the tab has no focus, a toast waits.
- The notice for work that the viewer just started appears at once, outside the rules for waiting and for the limit below, and closes after 15 seconds.
- A decision stays until the person closes it. A failure or completion closes after 8 seconds, and the time stops while the pointer or the focus is inside.
- At most three show at once, one on a phone; the rest join in "+N more". Several decisions of one Thread become one toast. An outcome appears in one tab only.
- Place: bottom center above the composer; at the top on a phone. The fill is the inverse of the canvas.

### 9.11 Page scaffolding

A page (`ok-page`) is centered, at most 1080px wide, with 24px between its parts and a header of title, one line of explanation and actions. A card (`ok-card`) has a 10px radius, a hairline border and no shadow. Cards are for repeated items and groups of controls that belong together, not for every section, and never inside another card.

### 9.12 System states and action outcomes

Every surface that shows server data defines what it shows when the data is not there. These states are part of the design.

- **Loading (`ok-skeleton`):** neutral bars in the shape of the content. No spinner as the main sign of loading.
- **Empty (`ok-empty`):** a calm centered block with a glyph, a short title, one line of guidance and at most one action. Empty means that the read succeeded and returned nothing. Data that is denied, unavailable or failed to load never looks empty.
- **Error (InlineAlert):** a plain sentence, with **Try again** when a retry is safe. Negative for a failure, notice for something the person can clear, informative for guidance. No stack trace in the main flow. A failed action keeps the input of the person, except secrets. **One alert for one cause:** when several rows fail for the same reason, one alert names them and the way out.
- **Connection banner:** one banner for the whole app says that OpenKit is offline, reconnecting or busy, or that the page is out of date and needs a reload. Offline, the banner says when the shown data was loaded; the data stays readable, actions that change something are disabled with a reason, and the place of the person is kept.
- **Action outcomes:** an action shows that it is pending until the server settles it, and then success or failure. When the outcome is unknown, for example after a lost connection, the surface says so and offers only to check, or to repeat the same request. It never claims success or failure on its own.
- **Actions that take other work with them:** before a person archives a conversation, deletes a Workspace, or cancels a Goal or a card, a dialog lists what is affected and what still runs. It says so when some of that work is not visible to the person.
- **Disabled:** a single control may be disabled with a reason. A whole surface without a backing contract is not published (§11).

### 9.13 States of each surface

A surface is complete when it covers every state that applies to it. All of them use the connection banner of §9.12.

| Surface | Loading | Empty | Error | Offline |
|---|---|---|---|---|
| New and Chat | skeleton stream | invitation to write | keep the draft and explain a missing model inside the Thread composer, with Models and providers for administrators or Ask an administrator for others. Keep the last confirmed state during refresh. | composer disabled with a reason |
| Record of OpenKit work | skeleton stream | read-only explanation and New conversation in the same Workspace in place of the composer | read error with retry | record stays readable |
| Task | skeleton stream | says that it has not started | alert at the run or the composer | decisions read-only |
| Goal | skeleton | notes of the Coordinator will appear here | alert; the board stays visible | changes disabled |
| Artifact review | skeleton of preview and details | no artifacts yet | alert with retry | decisions read-only |
| Needs you | skeleton queue | "You're all caught up" | alert that names the Workspace | counts marked stale |
| Agents, Catalog | skeleton cards | none yet | alert with retry | state marked stale |
| Automations | skeleton rows | no automations | alert; the draft stays; an unknown write is not repeated | last data; changes disabled |
| Knowledge | skeleton list | no entries yet | alert with retry | save disabled |
| Settings | skeleton form | — | alert at the field or the save action | save disabled |
| First run | — | is the empty state of the app | alert at the step | the step offers a retry |
| Sign-in and account | steady form | the form | status line without a shift of the layout | sending disabled with a reason |
| Members and invitations | skeleton rows | "No invitations"; the owner stays visible | status at the row | rows readable; changes disabled |
| Material | skeleton of editor and revisions | an entry to open or create one | alert; the draft and the accepted revision stay | the draft stays; changes disabled |

### 9.14 Reference compositions

A surface is **frame-backed** when one finished frame is named as its model. Otherwise it is **reference-backed**: it combines existing boards with the tokens, components, states and accessibility rules of this guide, and needs no frame of its own. When the existing references leave a real visual question open, a person signs off a new frame first. A person approves the visual result in both cases.

The field `board` of each surface in `apps/web/src/app/surfaces.ts` names its boards. These surfaces combine several:

| Surface | Boards | What each one supplies |
|---|---|---|
| Automations | 09 + 11 + 22 | 09: a compact list of schedules beside the create panel. 11: fields, states, action groups and dialogs. 22: both color schemes. Show the schedule, the responsible person and the state of the definition before the history. Keep starting, waiting and running apart. |
| Sign-in and account | 18 + 10 + 11 + 22 | 18: the centered entry before any Workspace. 10: compact forms and the place of the account. 11: fields, buttons, status and focus. 22: both color schemes. |
| Members and invitations | 10 + 11 + 22 | 10: the place of member management and of My invitations. 11: compact rows, menus, dialogs and status. 22: both color schemes. The owner and the effective role come before other details; row actions go into a menu when space is tight. |
| Material | 05c + 12 + 11 + 22 | 05c: the Thread shell and the composer. 12: review, origin and comparison. 11: editor, difference and revision controls. 22: both color schemes. The editor and the comparison scroll inside their own regions. |

### 9.15 Overlays, tabs and data surfaces

- **Dialog** (`ok-dialog`): a title at the page-title size with an optional close button; 10px radius, modal shadow, 24px padding; widths S 400, M 480 (default) and L 640. The footer aligns right: `secondary` Cancel before the one main action. Below 800px the dialog is a **full-height sheet** and the footer stacks full-width Buttons with the main action on top.
- **Popover and Menu** (`ok-popover`, `ok-menu-item`): 8px radius, menu shadow. Rows have the medium height with an optional icon, a line of description and a shortcut at the end. Groups have titles and are split by a hairline.
- **Tabs** (`ok-tab-list`, `ok-tab`): no box behind the list. The selected tab is bold over a 2px indicator, with a hairline under the row.
- **Table** (`ok-table-row`, `ok-table-cell`): no outer box, a small bold header row, rows with hairline separators and a hover tint. The commands of a row sit in one quiet ⋯ menu in the last column.
- **Progress and Meter** (`ok-progress-track`, `ok-meter-track`): a label with the value in muted text above a rounded track, in the sizes M (default) and S.

---

## 10. Interaction patterns

1. **Needs you is the home of supervision.** The question of the start page is "where am I needed". What needs a person comes first, sorted by waiting time, over all Workspaces; ongoing Tasks and Goals follow.
2. **Decide without opening the work.** A row in Needs you carries enough context to approve, deny or answer in place. Opening the Thread is the fallback.
3. **Come back and catch up.** A Thread marks where the person stopped reading and counts what changed since then: decisions, finished runs, outputs, problems.
4. **Plan before delegation.** Approving a Plan allows the Coordinator to start the Tasks inside that Plan without asking for each one. The control says exactly that.
5. **Stopping is honest.** Stop says that finished steps and their effects stay. Actions that take other work with them list it first (§9.12).
6. **Everything has an initiator.** Each instruction, approval and message names who gave it. The Thread is the shared place of several people.
7. **Keyboard:** the timeline has shortcuts for the next decision, the latest entry and the start of new entries, and a dialog that lists them. They do not run while a person types.
8. **Generated interfaces.** An agent can present a result as data for a fixed set of OpenKit components (A2UI). The app draws only these components and runs no code from an agent today. A presentation is an item of the Thread, looks like built UI, and carries a "Generated" tag. It has three states without a dead end: skeleton, rendered, and plain content when something in it is unknown. Its values are a view of the past until a refresh, and its actions follow §9.12.

---

## 11. Which surfaces are published

`apps/web/src/app/surfaces.ts` lists every surface with its tier. Only tier A is in navigation and routes. A surface whose contract is not stable stays an internal review build and never appears as inactive UI. When the contract is stable, the surface moves to tier A and gets its place in the navigation in one change. The boards decide nothing here (§9.14).

- **Generated interfaces:** presentations in a Thread are live. The separate review page for them is not published.
- **Component gallery:** All components, under Appearance, shows components from fixed sample data. It is separate from Diagnostics, which shows records of the server.

**Intended, not built.** These ideas belong to the direction of principle 1. No screen offers them, and no text in the UI may suggest them:

- the phase stepper and the Kanban board as views of a Goal (§9.5, §9.8);
- a choice, at Plan approval, of which kinds of action ask first and which proceed;
- a summary written by an agent for a person who returns;
- notices that reach a person outside the app and can be answered there;
- an interactive widget from an admitted Plugin, isolated from the app, inside such a presentation ([generative apps](docs/core/generative-apps.md), `A-GEN-10` and `A-GEN-11`);
- one board over several Goals, which overlaps Needs you and waits for a proven need.

---

## 12. Responsive behavior

The desktop shows the most information at once and leads the design. The phone is a full layout for supervision: read, decide, answer, steer and stop. No task of a supervisor may require a desktop.

- **800px is the one break of the shell.** At or above it the sidebar stays. Below it the section bar, the drawer and sheets replace it (§3.4). The drawer starts closed; Escape, a tap outside, its close button or a choice closes it, and the focus returns.
- **Touch is a matter of the pointer, not of the width.** A coarse pointer gets the touch scale of type and controls and the 44px hit area (§5, §6).
- **Nothing overflows sideways.** Tables, diagrams and code scroll inside their own container; the page never does.
- **Text fits.** Long identifiers and words without spaces wrap; ordinary words do not break. Names in a compact control may truncate when the full text stays accessible. Narrative text is never cut.
- **Nothing jumps.** Lines and controls that come and go keep their space, so that a late change does not move what a person is about to touch.

---

## 13. Accessibility

- **State is text and color**, never color alone.
- Every flow works with the keyboard, and the focus is always visible (§7). Every control has an accessible name and state; an icon-only control has a label and a hint.
- Navigation regions have clear labels. The label of a group control stays the same whatever Thread is open.
- Use native controls or **React Aria Components**, never decorative elements with added roles.
- A change of state that matters to the current task, such as a settled action, a failure or a lost connection, is announced and not only shown.
- A modal dialog, a sheet and the drawer keep the focus inside and return it when they close. The inspector returns the focus without trapping it.
- Technical detail comes second: plain language first, records behind a further step.

---

## 14. Content and voice

- Plain, calm, sentence case. Prefer words that a person who is not technical understands.
- Say what happens, then what to do. A control says its effect, for example "Lets this call run once."
- Do not pretend. "We can't confirm whether this finished" is better than a guess.
- No filler. Every number, icon and row earns its place.

---

## 15. Do and don't

**Do**

- Start on the working surface, with one centered column.
- Show what needs a person in the Thread and in Needs you.
- Define every state of §9.12 and §9.13 for a surface with server data.
- Use the status words, worker colors and appearance styles of §4.
- Check each change on a phone width and with a keyboard.

**Don't**

- Add a landing page, a hero or a tour.
- Make the inspector or any single channel necessary for an action.
- Ship an inactive control or a surface without a backing contract.
- Use color alone for a state, a raw palette value, a decorative gradient, an emoji or a hand-drawn icon.
- Show identifiers, internal words or technical errors in daily UI.
