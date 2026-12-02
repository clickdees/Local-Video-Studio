# AI command bridge

## Workflow

1. Open the AI tab in Local Video Studio.
2. Describe the editing goal.
3. Copy the generated context package into ChatGPT.
4. Ask ChatGPT to follow the embedded JSON response format and return JSON only.
5. Paste the response into the JSON box.
6. Validate and apply. The result becomes one undoable transaction and is recorded as an AI edit in History.

## Envelope

```json
{
  "schemaVersion": 1,
  "baseRevision": 4,
  "operations": [
    {
      "type": "moveClip",
      "clipId": "clip-existing-id",
      "start": 8.5
    }
  ]
}
```

`baseRevision` must match the exact current project revision shown in the context. If the project changed after context was copied, generate fresh context rather than applying a stale response.

## Supported operations

### Add a clip

```json
{
  "type": "addClip",
  "assetId": "asset-existing-id",
  "trackId": "video-1",
  "start": 0,
  "sourceIn": 0,
  "sourceOut": 6
}
```

`sourceIn` and `sourceOut` are optional. The source out-point defaults to the detected asset duration (or five seconds for media without a known duration).

### Move a clip

```json
{
  "type": "moveClip",
  "clipId": "clip-existing-id",
  "start": 8,
  "trackId": "video-1"
}
```

`trackId` is optional. Moving to a track of an incompatible media type is rejected.

### Trim a clip

```json
{
  "type": "trimClip",
  "clipId": "clip-existing-id",
  "sourceIn": 1.2,
  "sourceOut": 5.8,
  "start": 3
}
```

Every field other than `clipId` is optional. Times are seconds.

### Add or remove a fade

`setTransition` applies a simple fade to the start or end of a video, image or audio clip. A zero duration removes the fade.

```json
{
  "type": "setTransition",
  "clipId": "clip-existing-id",
  "edge": "in",
  "duration": 0.5
}
```

The duration must fit inside the clip and cannot exceed 10 seconds. Visual clips fade their opacity; audio clips fade their volume.

### Set clip volume

Set the audio level for an audio clip or the embedded audio of a video clip. `1` is the original level and `0` mutes it.

```json
{
  "type": "setClipVolume",
  "clipId": "clip-existing-id",
  "volume": 0.75
}
```

### Choose the project canvas

Use `16:9` for landscape/long-form video or `9:16` for portrait/Shorts video. The matching preset resolution is applied automatically.

```json
{
  "type": "setCanvas",
  "aspectRatio": "9:16"
}
```

### Duplicate a clip

```json
{
  "type": "duplicateClip",
  "clipId": "clip-existing-id",
  "start": 12
}
```

`start` is optional; by default the duplicate is placed after the original.

### Delete a clip

```json
{
  "type": "deleteClip",
  "clipId": "clip-existing-id"
}
```

### Remove imported media

This removes the asset from the project and also removes its timeline clips. The source file stays in local storage so the edit can be undone.

```json
{
  "type": "deleteAsset",
  "assetId": "asset-existing-id"
}
```

### Add a track

```json
{
  "type": "addTrack",
  "trackType": "video",
  "name": "B-roll"
}
```

`trackType` must be `video`, `overlay`, `text` or `audio`. `name` and `trackId` are optional.

### Delete a track

Deleting a track also deletes its clips and text overlays. A project must retain at least one video track and one audio track.

```json
{
  "type": "deleteTrack",
  "trackId": "text-track-existing-id"
}
```

### Rename a clip

```json
{
  "type": "renameClip",
  "clipId": "clip-existing-id",
  "label": "Opening shot"
}
```

### Rename the project

```json
{
  "type": "renameProject",
  "name": "Product launch cut"
}
```

### Add a text overlay

```json
{
  "type": "addText",
  "trackId": "text-1",
  "start": 1,
  "duration": 3,
  "text": "Your title here",
  "fontSize": 64,
  "color": "#ffffff",
  "x": 50,
  "y": 82
}
```

### Update a text overlay

```json
{
  "type": "updateText",
  "textId": "text-existing-id",
  "text": "Updated title",
  "start": 2,
  "duration": 4,
  "trackId": "text-track-existing-id",
  "fontSize": 72,
  "color": "#ffcc00"
}
```

All update fields except `textId` are optional. `trackId` can move the text to another text track. Position values `x` and `y` are percentages from 0 to 100.

### Delete a text overlay

```json
{
  "type": "deleteText",
  "textId": "text-existing-id"
}
```

## Safety and validation

- The response must be valid JSON with `schemaVersion: 1` and a matching `baseRevision`.
- A transaction is limited to 100 operations.
- Every referenced asset, clip, text overlay and track ID must already exist, except that `addClip` and `addText` create IDs automatically.
- Times must be finite and non-negative. Clips must retain at least 0.04 seconds of source duration.
- Fade durations must fit in the clip and be no longer than 10 seconds. Clip volume must be between 0 and 1.
- `setCanvas` accepts only the `16:9` and `9:16` presets.
- A media clip must be placed on a compatible track.
- If any operation fails validation, the entire transaction is rejected.
- Arbitrary scripts, shell commands, file paths and raw FFmpeg arguments are not accepted.

If the model cannot make a safe edit with the supplied context, it should return an empty `operations` array and add a `note` string explaining what information is missing.
