---
name: panda-stage-animation
description: Create, edit, inspect, save, and deliver Panda Stage animation through its installed local CLI. Use for an editable Panda Stage project, rendered scene, or short film, not for maintaining Panda Stage source code.
---

# Produce a Panda Stage animation

Use the running desktop and its official CLI. On installed Windows use `resources/automation/panda-live.cmd` inside the installation, or copy the exact command from **工具 → 桌面自动化**. The installed entry does not require a separate Node install or source checkout. Only from a source checkout use `pnpm automation:cli`. Use `--params-file <UTF-8 JSON file>` for Chinese text, long inputs, and shell-quoting safety.

1. **Set the delivery target.** Know whether this is an original, a supplied script/article, or a reuse task. Confirm authorized material folders and the editable project plus requested media outputs. Open or choose the intended session via `sessions`; don't assume the active project, overwrite existing work, or print credentials.
2. **Read only what the task needs.** Use filtered `capabilities`, then `help <command>` for the installed schema. Read `query project` for identity and revision. Use `query production-context` for the needed pages and `query production-needs` for the supplied scene. Search authorized roots only for real gaps. Preserve explicit bindings and ask or report same-name ambiguity instead of guessing.
3. **Plan and commit through the editor.** Prefer `script.plan` with structured v1 scenes, then review blocks, exact bindings, placeholders and skipped elements. Use that plan's accepted scope and token when applying. Use `production.submit` only for supported background work; retain the operation ID and check `production.status` after disconnects before any retry. For an unknown result, use `production.reconcile` with the original operation ID, session and generation. It checks the original saved edit, media import, copy or export, never replaying the write. Keep recovered Shot/object aliases; replan blocked steps explicitly. If proof is unavailable, inspect the recorded project/output before starting another write. An explicit production generation supports archiving settled receipts; archive only after keeping the results you need. The receipt is session-scoped; do not assume it survives closing the app. If unavailable, use installed `script.plan/apply` with the supported input (text on older versions), then targeted formal edits. Re-read on revision conflict, user takeover or pause. If save succeeded but open did not, use the existing path, not a duplicate project.
4. **Observe and refine only changed work.** Separate schema errors from a missing voice, deliberate placeholder, or possible visual issue using `query production-check`. A production observation unit can use a saved Shot alias from its declared dependency. For a separate read, use `observe.storyboard` for an ordered set of key frames; fall back to `observe.frames` for individual shots. Inspect actual frames, not coordinates or source thumbnails. Correct only affected targets and rerender their frames at the new revision. Don't reuse an old frame as current; temporary frame receipts expire. If capture isn't available, report what was not visually verified.
5. **Save, deliver, and preserve usable work.** Use `project.save` and the normal project lifecycle for save/reopen. Use `export.prepare`, start the prepared job with `export.start`, and poll `job.status` using the same job ID. Verify the actual file and playback where available. Deliver a supported requested format, not all formats by default. Save only deliberately selected reusable work via formal templates, segments or recipes if requested. Use returned target IDs, not source IDs or same-name guesses.
6. **Report evidence, not promises.** Give the editable project path, confirmed media paths, verification level, any capability/material gap, and what still needs Owner review. For a timed comparison, report actual end-to-end elapsed time and whether human waiting was included. Distinguish first-time work from reuse; unknown baseline, token/fee or artistic quality is not a speedup claim.

Use [command-reference.md](command-reference.md) only when a specific lower-level tool is needed. Do not edit software source or native project JSON to make a work, add tools/accounts, upload materials, bypass protections, or substitute external rendering for formal Panda Stage output. An authorized reference comparison may use an available tool read-only; label its output separately.

For a sequence of interactive commands use the same installed launcher in `stream` mode. Send one JSON line with `id` and `command`; correlate its reply before acting on it. Query the actual Project, explicitly `bind` its Project/instance IDs, then use `useBoundProject:true` for supported Project-scoped commands. Following a restart, call stream `sessions` and `inspect-session`, verify the intended open Project, and explicitly rebind with the new session/Project/instance IDs. Never switch Projects silently. A lost write receipt is unknown, not a failed write: reconcile a production operation by its original ID or inspect saved state before replanning. Use stream `watch` with `job.status` or `production.status` for read-only progress events and keep the original job or operation ID for recovery. Release with `unwatch`; do not use watching to restart work. Use the one-shot storyboard helper for paged formal PNG output.

## Creative Studio: rehearse and review

- Keep a selected library result's `nextCommand` intact. If the file changed, select it again instead of dropping the version check. After normal import, use `casting.apply` with the real image or character ID to place it or replace a designated unlocked placeholder. Use geometry-only `observe.frames` for motion and camera trajectories when you do not need images; this is not visual verification. Use normal pixel captures for framing, overlap, masks and subtitles.
- For alternate performances use `rehearsal`: scope Shots explicitly, derive or combine stable changes, and verify the candidates you can actually preview. Use existing project audio and supported camera/track edits. Confirm once; new file ingestion and shared definitions are not rehearsal edits. Persist only explicitly chosen candidate deltas with `retain`; use `resume` in the original project to restore a new temporary candidate, and `discard-draft` to release the saved draft. A rendered candidate gallery is not yet provided.
- For a continuing series, query `series.continuity` with the opening Shot to compare relevant factual state to the previous scene. Follow `locate-evidence` or `locate-resource` to the original Shot/resource and the standard observation/import commands. Use `observe-history` or `observe-evidence` for formal PNG from a saved, linked episode without switching the editor. Never edit an earlier episode implicitly.
- For a directed fix, capture the before frame, confirm only the chosen rehearsal with `directorNote`, and save the returned `directorReviewId`. Capture the same frame settings at the committed revision with `compareToJobId`. Pass the new comparison's ID to `director.review detail` as `comparisonJobId` to check live before/after evidence. Temporary PNGs expire. If needed, explicitly retain one verified pair with `retain-still` and read it after reopening the same project with `detail / includeRetainedStill`; the committed change receipt is available even without pictures. Reverse only the named review, and check reported conflicts instead of overriding later edits.

## Small request examples

These are named request objects. Pass the command name as the CLI argument and the remaining fields via JSON or `--params-file`. Do not invent IDs for writes; obtain live IDs and a revision first.

```json
{"name":"query","target":{"kind":"production-context","sections":{"shots":{"limit":8},"assets":{"limit":5,"search":"酒馆"}}}}
```

```json
{"name":"query","target":{"kind":"production-needs","script":{"version":1,"shots":[{"name":"开场","durationMs":3000,"cast":[{"name":"李四","appearance":"image"}],"dialogue":[{"key":"hello","speaker":"李四","text":"早啊。"}],"beats":[{"dialogue":"hello","action":"淡入"}]}]}}}
```

```json
{"name":"query","target":{"kind":"production-check","severity":"pending","limit":10}}
```
