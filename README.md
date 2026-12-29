# Rivnote

Rivnote (ريفنوت) keeps notes, tasks and projects together on desktop and Android. The desktop stores everything locally in SQLite. An optional Cloudflare sync backend and an Android mobile client are included.

The desktop application runs locally with a real SQLite database, native quick capture, a tray, and a pinned mini window. An account is optional for local use. Create an account with email and a password in Sync across devices to use the same data on mobile and desktop; no invite or server setup is needed.

## Development

Requires Node 22.20+ and pnpm 10.34.5 (pinned in `package.json`). With Corepack, use `corepack pnpm` in place of `pnpm` if your global version differs.

```sh
pnpm install
pnpm dev
```

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm start
```

`pnpm dev` launches Electron with live UI updates. `pnpm start` opens the production build. Run `pnpm package:mac` for a Developer ID release or `pnpm package:linux` for an AppImage. Installers appear in `apps/desktop/release`. See [Mac distribution](#mac-distribution) for signing requirements. Windows packaging still needs validation.

## Continue on a Mac

With Node 22.20+ and Corepack installed, clone the repository and prepare the workspace.

```sh
gh repo clone nassimna/dock rivnote
cd rivnote
corepack pnpm install --frozen-lockfile
corepack pnpm dev
```

Open this folder in T3 Code to continue development. The default Mac capture shortcut is `Cmd + Shift + Space`; change it in Preferences if another app uses it. Check capture while another app is focused, the pinned mini window, and reminder permissions on your Mac. Linux X11 and macOS Electron journeys have passed locally; capture across physical Spaces and reminder delivery still need Mac device review.

To run the local checks:

```sh
corepack pnpm typecheck
corepack pnpm test
corepack pnpm build
corepack pnpm test:desktop
```

## Structure

```text
apps/
  desktop/
    src/main/       SQLite, reminders, windows, tray, and local command API
    src/preload/    Sandboxed, typed Electron bridge
    src/renderer/   React UI and application styles
  mobile/           Expo / React Native app; SQLite, secure sessions and desktop sync
  sync/             Cloudflare Worker, D1 migrations, and sync setup
  cli/              Local commands for people and agents
packages/
  contracts/        Runtime schemas and shared types
  core/             Shared SQLite, sync, task and import logic
```

For the mobile app, run `pnpm dev:mobile` with a native development build. See
[mobile setup, sync and signed APK builds](apps/mobile/README.md).

This follows inspected patterns from [Ternline](https://github.com/nassimna/ternline) (pnpm workspaces, electron-vite, separate main/preload/renderer, validated bridge) and [T3 Code](https://github.com/pingdotgg/t3code) (shared contracts and a single SQLite owner). Rivnote uses its own implementation.

## Local behavior

- **Today** shows tasks scheduled or due today, overdue work, daily progress and the three most recently edited notes. **All tasks** includes open work across projects. **More** contains Priority, No project, Filters & labels and Progress.
- Choose **Task** or **Note** in the capture field. Enter saves, and Shift+Enter adds another line. The first line becomes the title. Notes keep dates and labels as written. Only tasks interpret scheduling and priority phrases.
- On Mac, ⌘N starts a new note and ⇧⌘N opens the task editor. ⌘⇧Space opens Quick capture from another app. In the capture field, ⌘1 selects Task and ⌘2 selects Note. ⌘Enter saves and keeps the window open. Escape dismisses it and preserves the draft.
- Task editing, inline capture, Quick capture and note edits keep separate local recovery copies. Reopen the same window after a crash or restart to resume a draft. Only saved items enter sync and exported backups. If another device changed an item during editing, save the draft as a new item to keep both versions.
- Arabic and English can share a note. Headings, paragraphs, lists and checkboxes follow each row’s writing direction. Type `/عنوان` for heading commands or enter `مراجعة الخطة غدًا الساعة ٣ مساءً` to schedule a task.
- Search covers titles, notes, labels, comments and project names. Deleted items can be restored for 30 days or deleted permanently.
- Tasks support P1–P4 priorities, labels, nested subtasks, scheduled dates, separate deadlines, durations, multiple reminders, recurring follow-ups, completion history, and snooze. The original Important flag maps to P1; P1–P3 appear in the Priority view. Existing Work and Personal space tasks move into projects of the same name on first launch.
- The pin button opens the floating icon. Click the icon to see a small task list. New profiles keep it hidden at startup. Change this in Preferences.
- Reminders run while Rivnote is running, including when hidden in the tray. Sleep delays are checked when the computer resumes. Operating-system notification permissions still apply.
- Tasks created on Today default to 23:59 local time. Tasks created in All tasks and the standalone Quick capture window start unscheduled.
- Notes autosave locally. Enter in the title moves into the body. **Note details** contains spaces, tags and linked tasks. **Formatting tools** reveals Markdown, reading mode, the outline and block tools. Select text to format it or type / at the start of a line for commands. **More note actions** includes width, typography and deletion. Plain notes use Markdown and rich documents use HTML to preserve formatting.
- Tasks show a brief completion animation and a completion message with Undo. Reduce Motion disables the animation.
- Dark and light themes with full color customization, compact/comfortable density, note font and text size, shortcut, quiet hours, and window preferences are saved locally.
- The CLI sends validated commands to the running app; it never opens a second database writer.

Choose **Sign in to sync** to connect to the hosted service. Sync uses a Cloudflare Worker, D1 and a local queue. If the session expires, changes stay on the device until you choose **Sign in again** with the same account. Save your account recovery code somewhere private. See [sync setup](apps/sync/README.md) for hosting and recovery. Remote push notifications are not implemented. Native always-on-top is unavailable under Wayland, and global shortcuts depend on the compositor's portal support.

### Forgot your password?

Choose **Forgot password?** on the sign-in form. Enter your email and select **Email me a code**, or use the recovery code you saved before. Paste the 64-character code, choose a new password and select **Reset password & sign in**. The emailed code expires after ten minutes. Save the replacement code privately. The reset signs out your other devices.

Verify your email in **Your account** to enable self-service recovery. If your address is unverified and you lost your saved code, contact the sync operator from the original workspace. The six-digit verification code is separate.

### Sharing and data retention

In **Your account**, choose **Verify email** before sharing a project. The owner and each member verify their own email. Use the six-digit code within ten minutes. Signing in and syncing private work do not require this step.

Synced text and attachment references are readable by the sync server. Attachment files, unpublished drafts and local backups stay on the device. **Delete permanently** removes the item’s content and its synced history once the deletion reaches the updated server. Only a marker remains to keep devices in agreement. An offline edit to that item stays on its device until you choose to keep it as a new item or discard it. Local backups, exports and files copied elsewhere may still contain earlier material.

**Delete account** requires your current password and explicit confirmation. This removes your account, its active cloud data and projects you own. It ends access for all devices. Other people’s projects and their task content remain. Your local library stays on this device and cannot be connected to a different account. Use **Preferences → Your data** to export it. Cloud recovery copies may remain for up to 30 days. See [retention and recovery](apps/sync/README.md#retention-and-recovery) for the limits on backups, deletion confirmations and offline devices.

These controls require an updated sync service. A client connected to an older server shows an upgrade notice.

## Projects and planning

Create projects from the sidebar, nest them under a parent, and add sections in **Edit project**. Project lists group tasks by section; the board lets you drag or Option+arrow cards within and between columns, and its **Columns** menu and column menus show, hide, add, rename, reorder, and delete columns. Deleting a column moves its tasks to No section. Moving a private parent task also moves its subtasks. Completing a parent completes its subtasks; reopening it leaves their completed state intact.

**Upcoming** offers a weekly time grid and the month/list layout. Drag unscheduled tasks onto a half-hour slot, or move a calendar block; block length follows task duration and deadlines appear above each day. Task details include comments and local file copies (documents/images up to 25 MB each).

Inline add, task titles, and native quick capture recognize local rules such as `Write notes next Tue 9am p2 @writing for 45m #"Launch v0.2"`. Supported dates include today, tomorrow, next weekday, and YYYY-MM-DD; times use 9am or 14:30. `every weekday` and `every 2 weeks after completion` set recurrence. Recognized tokens are shown before saving. Unrecognized text stays in the title. This parser runs locally.

**Filters & labels** saves queries with `&`, `|`, `!`, and parentheses. Rules include today, overdue, no-date, done, p1–p4, #Project, @label, assigned:email, due:YYYY-MM-DD, and quoted text. Quote project names containing spaces. Queries exclude completed tasks unless they include `done`. Favorite filters appear in the sidebar. Use **Task list options** for templates and **Select tasks** for bulk completion, deletion, priority, project, and schedule changes. Cmd/Ctrl+K opens commands and searches notes, tasks and projects. In task lists, J/K or the arrow keys move between tasks, Enter opens task details, E completes it, Q adds a task, / searches, and Cmd/Ctrl+Z undoes the last completion, deletion, or quick edit.

**Progress** shows completion history, daily/weekly goals, and a daily-goal streak. Vacation intervals pause the streak. Completion timestamps for items created before this upgrade are initialized from their last update time. Goals, filters, templates, and label definitions stay local; task labels and private/shared project metadata travel through Rivnote Sync.

Automatic reminders wait for Electron's operating-system display acknowledgment before marking a reminder shown. Failed attempts retry up to three times with backoff; Preferences exposes the log and manual retry. A display acknowledgment does not prove that the user saw a notification. Quiet hours and running-in-tray behavior still apply.

Todoist CSV import supports quoted/multiline fields, sections, subtasks, priorities, durations, and ISO/date-formatted scheduling. Unsupported natural-language DATE values are rejected before importing; recurring CSV date text must be converted to dates first. Attachments remain local to the source computer. Account recovery, named devices, shared projects, and assignees use Rivnote's own optional sync server; apply its new migration before deployment as described in [sync setup](apps/sync/README.md). No paid or third-party integration is required by these local features.

## App updates

Installed builds check Rivnote’s GitHub releases at startup and every six hours when **Check and download updates automatically** is enabled in Preferences. A small update icon appears in the main window and sticky window after a newer version is found. Downloads show progress and retry actions; **Restart to update** waits for note saves and protects unfinished drafts.

Developer ID installations use the native Mac updater. Existing ad hoc installations verify the archive checksum, version, application identifier and code integrity before replacing the app. The internal identifier and existing data directories stay stable across updates.

## Mac distribution

The [Mac workflow](.github/workflows/mac-release.yml) runs on version tags and manual dispatch. A tag must match both package versions. The workflow runs the desktop tests on Apple silicon and Intel and compares the application inside each DMG and ZIP. It upgrades a checksum-verified published release on each architecture, starting with 0.2.2 on Apple silicon and 0.3.8 on Intel. After relaunch it checks the saved task, pending queue and database path before assembling the combined `rivnote-mac-distribution` artifact. Both architecture-specific ZIP files belong in the same `latest-mac.yml`. The DMGs are separately signed, notarized and stapled. Packaging does not publish a release.

For a local release, install a [Developer ID Application identity](https://developer.apple.com/help/account/certificates/create-developer-id-certificates) and configure a notarization profile with `xcrun notarytool store-credentials`. Set `APPLE_KEYCHAIN_PROFILE` to that profile name. With a clean release directory, run the following on each target Mac architecture.

```sh
pnpm typecheck
pnpm test
pnpm package:mac
pnpm test:desktop
node --experimental-strip-types scripts/verify-mac-release.mjs "$(node -p 'process.arch')"
```

For hosted builds, configure the encrypted repository secrets `MAC_CERTIFICATE_P12_BASE64`, `MAC_CERTIFICATE_PASSWORD`, `APPLE_API_KEY_BASE64`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`. Use the base64-encoded Developer ID certificate with its private key and the App Store Connect API key file for the two binary values. Keep signing credentials outside the repository and build artifacts. The signing step removes its temporary key file on exit.

Before distribution, confirm Gatekeeper accepts a freshly downloaded copy. Test an update from a previous Developer ID build using the native Mac updater when one is available. After relaunch, check the existing library, saved drafts and pending sync queue. A build signed only for local testing cannot pass the public release checks.

## UI development

The renderer uses checked-in shadcn/ui controls under `apps/desktop/src/renderer/src/components/ui`, configured by `apps/desktop/components.json`. Compose those controls for new screens. Buttons, inputs and selects share rem-based size variants in `components/ui/control-sizes.ts`; choose the same `size` for controls in a row instead of overriding their heights or text sizes in screen CSS. Use rem for interface spacing and icons so the layout follows root font scaling. Color and radius tokens live in `styles.css`; Tailwind utilities and screen layouts use the same tokens in every window. `ActionButton` adds a tooltip and accessible label to icon actions.

Notes use Tiptap with Markdown for ordinary documents and HTML for rich blocks and formatting. Supported editing is exercised in Electron; the upstream Markdown extension is currently labeled beta. Attachments, Notion databases, page hierarchy, and live collaborative editing are outside this version. References checked 9 October 2026: [shadcn/ui theming](https://ui.shadcn.com/docs/theming) and [Tiptap Markdown](https://tiptap.dev/docs/editor/markdown/getting-started/installation).

## Agent CLI

Keep Rivnote running, then use these commands from the project directory:

```sh
pnpm rivnote add "Review the proposal" --space Work --important
pnpm rivnote note "Friday call" --body "Prepare the agenda"
pnpm rivnote list --json
pnpm rivnote done ITEM-ID
pnpm rivnote snooze ITEM-ID --minutes 10
pnpm rivnote quick
pnpm rivnote mini
```

Run `pnpm rivnote help` for the full command list. The CLI uses a private token and a loopback-only command endpoint. Set `RIVNOTE_DATA_DIR` for both the desktop and CLI, or pass `--data-dir PATH` to the CLI, to use a separate profile.

## Data and verification

New profiles store `rivnote.sqlite` in the operating system’s application data directory under `Rivnote`, `~/.config/Rivnote` on Linux (or `$XDG_CONFIG_HOME/Rivnote`), `~/Library/Application Support/Rivnote` on macOS, and `%APPDATA%/Rivnote` on Windows. Upgrades keep existing profiles in place, including attachments, backups, and pending sync edits. Use Preferences → Your data to reveal the database in your file manager. Preferences lists automatic daily JSON backups (up to 30 copies), creates manual backups, and imports JSON or Todoist project CSV files. Restore recovers missing items and items in Recently deleted. It skips IDs already marked permanently deleted and preserves current items and preferences. Recently deleted tasks and notes can be restored for 30 days. Local attachment copies are stored alongside the database; JSON backups contain their references, so keep the attachments folder when moving a complete profile.

`pnpm test` runs focused SQLite, recurrence, reminder, local API, and sync checks in a disposable profile. `pnpm test:desktop` exercises the real production Electron build after `pnpm build`, including an app restart. On Linux it needs existing `Xvfb` and `xdotool` commands and uses an isolated display. Screenshots go to `.validation/screenshots` or `RIVNOTE_EVIDENCE_DIR`. Test profiles and displays are removed afterward.

The desktop checks use Electron's normal sandbox settings. Renderer Node access is disabled and the isolated preload exposes only validated commands and subscriptions. Physical notification delivery is unverified because the test uses an isolated notification bus. Linux X11 and macOS desktop behavior have been exercised locally; Windows and Wayland require their own device checks.

## Reference inspection

Inspected locally on 8 October 2026: Ternline at `c052aed`, and Nassim's T3 Code fork at `412e91a7b`. Relevant references: `apps/desktop/electron.vite.config.ts`, `src/preload/index.ts`, `src/shared/desktop-bridge.ts` in Ternline; `apps/desktop/src/preload.ts`, `packages/contracts`, and `apps/server/src/persistence/NodeSqliteClient.ts` in T3 Code.

The earlier HTML design artifacts and local validation evidence remain in the originating workspace.
