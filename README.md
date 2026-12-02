# Local Video Studio

A private, local-first video-editing application. It uses React + Vite for the interface and a Node.js service for local media storage, metadata probing, project persistence and native FFmpeg export. Media stays on your computer.

## Start the app

### Requirements

- Node.js 20 or later
- npm
- FFmpeg and FFprobe available on your system `PATH` (recommended; used for media probing now and native rendering in a later phase)

Check FFmpeg with:

```bash
ffmpeg -version
ffprobe -version
```

### Install and run

From this folder:

```bash
npm install
npm run dev
```

Open the Vite URL printed in the terminal (usually <http://127.0.0.1:5173>; Vite uses the next available port if that one is occupied). The local API runs at `http://127.0.0.1:4174`.

`npm run dev` starts both services. Stop them together with Ctrl+C.

## What's implemented in this build

### Working foundation

- Dark React editing workspace with media library, preview, inspector and multitrack timeline.
- Import video, image and audio files into local disk storage.
- Remove mistaken imports from a project; timeline clips using the asset are removed with it, and Undo restores them.
- File drag-and-drop import and file-picker import.
- FFprobe metadata extraction (duration, width and height where available).
- Multiple timeline track rows, adding additional video/audio tracks, clip placement, horizontal movement, track reassignment, edge trimming, selection and playhead scrubbing.
- Layered preview of overlapping video and image clips, ordered by track stacking.
- 16:9 landscape and 9:16 portrait canvas presets for long-form and vertical video.
- Playhead-synchronized audio preview for audio clips on audio tracks.
- Audio detection, preview and export for sound embedded in video clips, with a per-clip volume slider.
- Per-clip fade-in and fade-out transitions with quick, smooth, slow and cinematic presets; audio fades affect volume and visual fades affect opacity.
- Editable text overlays with timeline placement, duration, size and colour.
- Native FFmpeg MP4 export with layered video/image compositing, text overlays and mixed audio tracks.
- Export names use the project name and `DD-MM-YYYY` date; same-day exports get a numeric suffix rather than replacing an earlier file.
- Save, reopen, create independent project copies and delete older saved projects through the local Node.js service. Deleting a saved project leaves its media files in local storage.
- Local media streaming with HTTP byte-range support for browser video seeking.
- Keyboard shortcuts: Space to play/pause, Delete to remove the selected clip, Ctrl/Cmd+S to save, Ctrl/Cmd+Z to undo and Ctrl/Cmd+Shift+Z (or Ctrl/Cmd+Y) to redo.

### Undo, redo and change history

Undo/redo is implemented in the editor command engine, not as a visual-only interface feature.

- Manual operations and AI-pasted operations use the same project mutation engine.
- An AI response containing multiple operations is validated as one transaction; if any operation is invalid, none of the changes are applied.
- Each committed transaction is one undo step.
- Undo and redo restore project snapshots and update the corresponding history entry.
- The history panel distinguishes manual, AI and system changes and marks undone actions.
- Undo/redo stacks and the change history are saved with the project and restored when it is reopened.
- The in-memory undo stack is capped at 60 snapshots and history at 150 entries to bound memory and project-file size.
- A new edit after undo clears the redo stack, while the history still records that the earlier action was undone.

### ChatGPT copy/paste bridge

The AI tab builds a context package containing the current project revision, canvas, assets, tracks, clips and supported operations. Copy it into ChatGPT, ask for JSON only, then paste the response into the app.

The app requires:

```json
{
  "schemaVersion": 1,
  "baseRevision": 0,
  "operations": []
}
```

`baseRevision` must match the current project revision. This prevents an answer generated from an old timeline from silently changing a newer project. See [AI_COMMANDS.md](./AI_COMMANDS.md) for command examples.

The app never executes JavaScript, shell commands, FFmpeg arguments or arbitrary code returned by the LLM. It only accepts allowlisted editing operations.

## Current limitations / next phases

This is an early but testable local editor, not a finished CapCut replacement.

- Per-track audio volume controls, cross-dissolves between clips, keyframes, speed changes, crop/position controls and advanced effects are not implemented.
- Text overlays currently support content, start, duration, font size and colour. Font family, outline, background, shadow controls and animated text are not implemented.
- Export runs as one local FFmpeg job and reports completion or an error; percentage progress and cancellation are not implemented yet.
- Video and image layers use contain-fit with centered transparent padding; per-clip position, scale, opacity and crop controls are not yet available.
- Exported files are stored in `storage/exports/` and downloaded by the browser.
- Projects reference media stored in `storage/media`. The project JSON does not yet package/copy source media into a portable project bundle.
- Assets removed by undo are removed from the project library but their source files are retained in local storage; this avoids accidental destructive deletion.
- Save is manual. Use Save or Ctrl/Cmd+S before closing the browser.

Export should be checked against the preview for complex layer timing and media combinations.

## Local data and privacy

- The backend binds only to `127.0.0.1`.
- Imported media is written to `storage/media/`.
- Saved project JSON is written to `storage/projects/`.
- The application has no accounts, cloud database, external AI integration or telemetry.
- Once npm dependencies are installed, the app does not need an external service to run. The interface uses system fonts and local assets.

Back up the `storage/` folder to preserve projects and imported media.

## Quick end-to-end test

The `demo-media/` folder contains a generated 2-second blue video, a red image overlay and a generated audio tone. Import all three files, add them to their matching tracks, add a text track and a text overlay, play the preview, then click **Export MP4**. The output should contain the video, red overlay, text and audio.

For an automated backend/export check, start the app in one terminal and run `npm run test:smoke` in another. The script uploads the demo media, renders a composition and verifies that the downloaded output is an MP4. It writes `storage/exports/smoke-test-verified.mp4`.

## Development checks

```bash
npm run build
```

The backend can also be run independently with `npm run dev:api`.
