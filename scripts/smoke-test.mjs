import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const api = process.env.LVS_API || 'http://127.0.0.1:4174';

async function upload(filename, mimeType) {
  const bytes = await readFile(path.join(root, 'demo-media', filename));
  const response = await fetch(`${api}/api/assets?filename=${encodeURIComponent(filename)}`, {
    method: 'POST', headers: { 'content-type': mimeType }, body: bytes,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Could not upload ${filename}`);
  return data;
}

const healthResponse = await fetch(`${api}/api/health`);
if (!healthResponse.ok) throw new Error('Local Video Studio API is not responding. Start it with npm run dev.');
const health = await healthResponse.json();
if (!health.ffmpeg) throw new Error('FFmpeg was not detected. Install FFmpeg and restart the API.');

const video = await upload('sample-blue-video.mp4', 'video/mp4');
const image = await upload('sample-red-overlay.png', 'image/png');
const audio = await upload('sample-audio-tone.mp3', 'audio/mpeg');
const project = {
  id: 'smoke-test-project', name: 'Local Video Studio Smoke Test',
  canvas: { width: 640, height: 360, fps: 24, aspectRatio: '16:9' },
  assets: [video, image, audio],
  tracks: [
    { id: 'video-1', name: 'Video 1', type: 'video', order: 0 },
    { id: 'overlay-1', name: 'Overlay 1', type: 'overlay', order: 1 },
    { id: 'text-1', name: 'Text 1', type: 'text', order: 2 },
    { id: 'audio-1', name: 'Audio 1', type: 'audio', order: 3 },
  ],
  clips: [
    { id: 'smoke-video', assetId: video.id, trackId: 'video-1', start: 0, sourceIn: 0, sourceOut: 2, label: 'Blue video' },
    { id: 'smoke-image', assetId: image.id, trackId: 'overlay-1', start: 0.5, sourceIn: 0, sourceOut: 1, label: 'Red overlay' },
    { id: 'smoke-audio', assetId: audio.id, trackId: 'audio-1', start: 0, sourceIn: 0, sourceOut: 2, label: 'Test tone' },
  ],
  textOverlays: [{ id: 'smoke-text', trackId: 'text-1', start: 0.5, duration: 1, text: 'LOCAL VIDEO STUDIO TEST', fontSize: 42, color: '#ffffff', x: 50, y: 82 }],
};

const exportResponse = await fetch(`${api}/api/export`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ project, settings: project.canvas }),
});
const result = await exportResponse.json();
if (!exportResponse.ok) throw new Error(result.error || 'FFmpeg export failed.');
const videoResponse = await fetch(`${api}${result.url}`);
if (!videoResponse.ok) throw new Error('Export completed but the MP4 could not be downloaded.');
const bytes = Buffer.from(await videoResponse.arrayBuffer());
if (bytes.length < 1000 || bytes.subarray(4, 8).toString() !== 'ftyp') throw new Error('Export did not produce a valid MP4 file.');
const target = path.join(root, 'storage', 'exports', 'smoke-test-verified.mp4');
await writeFile(target, bytes);
console.log('PASS: API health and FFmpeg detection');
console.log('PASS: video, image and audio upload');
console.log('PASS: layered video + image + text + audio export');
console.log(`PASS: MP4 downloaded and validated (${bytes.length} bytes)`);
console.log(`Output: ${target}`);
