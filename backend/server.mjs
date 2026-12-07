import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const storage = path.join(root, 'storage');
const mediaDir = path.join(storage, 'media');
const projectsDir = path.join(storage, 'projects');
const exportsDir = path.join(storage, 'exports');
const PORT = Number(process.env.API_PORT || 4174);
const HOST = '127.0.0.1';
const MAX_PROJECT_BYTES = 30 * 1024 * 1024;

await Promise.all([mkdir(mediaDir, { recursive: true }), mkdir(projectsDir, { recursive: true }), mkdir(exportsDir, { recursive: true })]);

function sendJson(res, status, data) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

function safeFilename(input = 'untitled') {
  const base = path.basename(input).replace(/[^a-zA-Z0-9._ -]/g, '_').replace(/\s+/g, '_').slice(0, 120);
  return base || 'untitled';
}

function safeExportBaseName(input = 'Untitled Project') {
  const base = String(input).replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '').slice(0, 100);
  return base || 'Untitled Project';
}

async function reserveExportFile(projectName) {
  const now = new Date();
  const date = `${String(now.getDate()).padStart(2, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${now.getFullYear()}`;
  const base = `${safeExportBaseName(projectName)}-${date}`;
  for (let sequence = 1; ; sequence++) {
    const suffix = sequence === 1 ? '' : `-${sequence}`;
    const filename = `${base}${suffix}.mp4`;
    const output = path.join(exportsDir, filename);
    try {
      await writeFile(output, '', { flag: 'wx' });
      return { filename, output };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
}

function getMimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  const types = {
    '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/x-m4v', '.webm': 'video/webm',
    '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
    '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
  };
  return types[ext] || 'application/octet-stream';
}

function kindFromMime(mime, filename) {
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  const ext = path.extname(filename).toLowerCase();
  if (['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi'].includes(ext)) return 'video';
  if (['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) return 'image';
  if (['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac'].includes(ext)) return 'audio';
  return 'unknown';
}

async function probeMedia(filePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height',
      '-of', 'json', filePath,
    ], { timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
    const data = JSON.parse(stdout);
    const duration = Number(data.format?.duration);
    const videoStream = data.streams?.find((stream) => stream.codec_type === 'video');
    const hasVideo = Boolean(videoStream);
    const hasAudio = Boolean(data.streams?.some((stream) => stream.codec_type === 'audio'));
    return {
      duration: Number.isFinite(duration) && duration > 0 ? duration : null,
      width: Number.isFinite(videoStream?.width) ? videoStream.width : null,
      height: Number.isFinite(videoStream?.height) ? videoStream.height : null,
      hasVideo,
      hasAudio,
    };
  } catch {
    return { duration: null, width: null, height: null, probeWarning: 'FFprobe could not read metadata. The media may still be usable in the preview.' };
  }
}

async function readJsonBody(req, maxBytes = MAX_PROJECT_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Request body is too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function handleUpload(req, res, url) {
  const originalName = safeFilename(url.searchParams.get('filename') || 'media.bin');
  const mimeType = req.headers['content-type'] || getMimeType(originalName);
  const declaredKind = kindFromMime(mimeType, originalName);
  if (declaredKind === 'unknown') return sendJson(res, 415, { error: 'Unsupported media type. Import a video, image, or audio file.' });

  const id = randomUUID();
  const ext = path.extname(originalName).toLowerCase() || '.bin';
  const storageName = `${id}${ext}`;
  const target = path.join(mediaDir, storageName);
  try {
    await pipeline(req, createWriteStream(target, { flags: 'wx' }));
    const fileStat = await stat(target);
    const metadata = await probeMedia(target);
    const kind = declaredKind === 'video' && metadata.hasVideo === false && metadata.hasAudio ? 'audio' : declaredKind;
    const fallbackDuration = kind === 'image' ? 5 : null;
    sendJson(res, 201, {
      id,
      name: originalName,
      kind,
      mimeType,
      size: fileStat.size,
      duration: metadata.duration || fallbackDuration,
      width: metadata.width,
      height: metadata.height,
      ...(metadata.hasAudio !== undefined ? { hasAudio: metadata.hasAudio } : {}),
      ...(metadata.hasVideo !== undefined ? { hasVideo: metadata.hasVideo } : {}),
      url: `/media/${storageName}`,
      storageName,
      createdAt: new Date().toISOString(),
      ...(metadata.probeWarning ? { probeWarning: metadata.probeWarning } : {}),
    });
  } catch (error) {
    await import('node:fs/promises').then(({ rm }) => rm(target, { force: true })).catch(() => {});
    throw error;
  }
}

function escapeXml(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

async function handleTtsVoices(res) {
  const tts = new MsEdgeTTS({ connectionTimeoutMs: 15000 });
  try { return sendJson(res, 200, await tts.getVoices()); }
  catch (error) { return sendJson(res, 502, { error: error instanceof Error ? error.message : 'Could not load voices.' }); }
  finally { tts.close(); }
}

async function listGeneratedSpeech() {
  const names = (await readdir(mediaDir)).filter((name) => kindFromMime(getMimeType(name), name) === 'audio');
  const projects = [];
  for (const filename of (await readdir(projectsDir)).filter((name) => name.endsWith('.json'))) {
    try {
      const data = JSON.parse(await readFile(path.join(projectsDir, filename), 'utf8'));
      const project = data.project;
      if (project?.assets?.some((asset) => names.includes(asset.storageName) && asset.kind === 'audio')) {
        projects.push({ name: project.name || 'Untitled project', assets: project.assets });
      }
    } catch { /* Skip damaged project files; they are left untouched. */ }
  }
  return Promise.all(names.map(async (storageName) => {
    const info = await stat(path.join(mediaDir, storageName));
    const metadata = await probeMedia(path.join(mediaDir, storageName));
    const referenced = projects.filter((project) => project.assets.some((asset) => asset.storageName === storageName));
    const asset = referenced[0]?.assets.find((item) => item.storageName === storageName);
    const generated = /^tts-/i.test(storageName) || /^Speech\s/i.test(asset?.name || '');
    const name = asset?.name || (generated ? `Generated speech ${storageName.slice(0, 12)}` : `Audio file ${storageName}`);
    const mediaAsset = {
      id: asset?.id || `media-${storageName.replace(/[^\w-]/g, '-')}`,
      name,
      kind: 'audio',
      mimeType: asset?.mimeType || getMimeType(storageName),
      size: info.size,
      duration: metadata.duration || asset?.duration || null,
      width: null,
      height: null,
      url: `/media/${storageName}`,
      storageName,
      createdAt: asset?.createdAt || info.birthtime.toISOString(),
      hasAudio: true,
      hasVideo: false,
    };
    return {
      storageName, name, generated, asset: mediaAsset,
      url: `/media/${storageName}`, size: info.size, duration: metadata.duration,
      usedBy: referenced.map((project) => project.name),
    };
  }));
}

async function handleDeleteGeneratedSpeech(res, storageName) {
  if (!/^(?:tts-)?[a-f0-9-]{36}\.(?:mp3|wav|m4a|aac|ogg|flac)$/i.test(storageName)) return sendJson(res, 400, { error: 'Invalid audio file ID.' });
  for (const filename of (await readdir(projectsDir)).filter((name) => name.endsWith('.json'))) {
    try {
      const data = JSON.parse(await readFile(path.join(projectsDir, filename), 'utf8'));
      if (data.project?.assets?.some((asset) => asset.storageName === storageName && asset.kind === 'audio')) {
        return sendJson(res, 409, { error: `This audio is still used by “${data.project.name || 'Untitled project'}”. Remove it from that project before deleting the file.` });
      }
    } catch { /* Leave damaged project files alone and continue checking the others. */ }
  }
  try {
    await unlink(path.join(mediaDir, storageName));
    return sendJson(res, 200, { ok: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return sendJson(res, 404, { error: 'Generated audio file not found.' });
    throw error;
  }
}

async function handleTtsGenerate(req, res) {
  let tts;
  let target;
  try {
    const data = await readJsonBody(req, 64 * 1024);
    const text = String(data.text || '').trim();
    const voice = String(data.voice || '');
    if (!text) return sendJson(res, 400, { error: 'Enter some text to speak.' });
    if (text.length > 5000) return sendJson(res, 400, { error: 'Text is limited to 5,000 characters per generation.' });
    if (!/^[\w-]{2,100}$/.test(voice)) return sendJson(res, 400, { error: 'Choose a valid voice.' });
    const clamp = (value, min, max, fallback) => Math.min(max, Math.max(min, Number.isFinite(Number(value)) ? Number(value) : fallback));
    const rate = clamp(data.rate, 0.85, 1.15, 1);
    const pitch = clamp(data.pitch, -4, 4, 0);
    const volume = clamp(data.volume, 0, 100, 100);
    const pitchText = pitch === 0 ? '+0Hz' : `${pitch > 0 ? '+' : ''}${pitch}st`;
    const id = randomUUID();
    const storageName = `tts-${id}.mp3`;
    target = path.join(mediaDir, storageName);
    tts = new MsEdgeTTS({ connectionTimeoutMs: 15000, synthesisTimeoutMs: 120000 });
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(escapeXml(text), { pitch: pitchText, rate, volume });
    await pipeline(audioStream, createWriteStream(target, { flags: 'wx' }));
    const info = await stat(target);
    const metadata = await probeMedia(target);
    return sendJson(res, 201, {
      id, name: `Speech ${new Date().toLocaleString()}.mp3`, kind: 'audio', mimeType: 'audio/mpeg', size: info.size,
      duration: metadata.duration, width: null, height: null, hasAudio: true, hasVideo: false,
      url: `/media/${storageName}`, storageName, createdAt: new Date().toISOString(),
      ...(metadata.probeWarning ? { probeWarning: metadata.probeWarning } : {}),
    });
  } catch (error) {
    if (target) await import('node:fs/promises').then(({ rm }) => rm(target, { force: true })).catch(() => {});
    return sendJson(res, 502, { error: error instanceof Error ? error.message : 'Speech generation failed.' });
  } finally { tts?.close(); }
}

async function handleMedia(req, res, pathname) {
  const filename = path.basename(decodeURIComponent(pathname.slice('/media/'.length)));
  const target = path.join(mediaDir, filename);
  try {
    const info = await stat(target);
    if (!info.isFile()) return sendJson(res, 404, { error: 'Media not found.' });
    const range = req.headers.range;
    const mime = getMimeType(filename);
    res.setHeader('content-type', mime);
    res.setHeader('accept-ranges', 'bytes');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cache-control', 'private, max-age=3600');
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) return res.writeHead(416).end();
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
      if (start > end || start >= info.size) return res.writeHead(416).end();
      res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${info.size}`, 'content-length': end - start + 1 });
      createReadStream(target, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { 'content-length': info.size });
    createReadStream(target).pipe(res);
  } catch {
    sendJson(res, 404, { error: 'Media not found.' });
  }
}

async function handleProjects(req, res, url) {
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length === 2 && req.method === 'GET') {
    const entries = await (await import('node:fs/promises')).readdir(projectsDir);
    const projects = [];
    for (const filename of entries.filter((name) => name.endsWith('.json'))) {
      try {
        const data = JSON.parse(await readFile(path.join(projectsDir, filename), 'utf8'));
        projects.push({ id: data.project?.id || filename.slice(0, -5), name: data.project?.name || 'Untitled project', updatedAt: data.project?.updatedAt || null });
      } catch { /* Ignore damaged project files in the list; the original file remains untouched. */ }
    }
    return sendJson(res, 200, projects.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))));
  }

  if (segments.length === 3) {
    const id = segments[2];
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) return sendJson(res, 400, { error: 'Invalid project ID.' });
    const target = path.join(projectsDir, `${id}.json`);
    if (req.method === 'GET') {
      try { return sendJson(res, 200, JSON.parse(await readFile(target, 'utf8'))); }
      catch { return sendJson(res, 404, { error: 'Project not found.' }); }
    }
    if (req.method === 'DELETE') {
      try {
        await unlink(target);
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        if (error?.code === 'ENOENT') return sendJson(res, 404, { error: 'Project not found.' });
        throw error;
      }
    }
    if (req.method === 'PUT') {
      try {
        const data = await readJsonBody(req);
        if (!data?.project || data.project.id !== id) return sendJson(res, 400, { error: 'Project payload is missing a matching project ID.' });
        const temp = `${target}.${randomUUID()}.tmp`;
        await writeFile(temp, JSON.stringify(data, null, 2), { flag: 'wx' });
        await rename(temp, target);
        return sendJson(res, 200, { ok: true, savedAt: new Date().toISOString() });
      } catch (error) {
        return sendJson(res, 400, { error: error instanceof Error ? error.message : 'Could not save project.' });
      }
    }
  }
  return sendJson(res, 404, { error: 'Project endpoint not found.' });
}


function escapeFilterPath(value) { return value.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'"); }

let systemFontPromise;
function findSystemFont() {
  if (!systemFontPromise) {
    const candidates = process.platform === 'win32'
      ? ['arial.ttf', 'segoeui.ttf', 'tahoma.ttf', 'verdana.ttf'].map((name) => path.join(process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows', 'Fonts', name))
      : process.platform === 'darwin'
        ? ['/System/Library/Fonts/Supplemental/Arial.ttf', '/System/Library/Fonts/Helvetica.ttc']
        : ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf'];
    systemFontPromise = (async () => {
      for (const candidate of candidates) {
        try { await stat(candidate); return candidate; } catch { /* Try the next common system font. */ }
      }
      return null;
    })();
  }
  return systemFontPromise;
}

async function handleExport(req, res) {
  const payload = await readJsonBody(req, 2 * 1024 * 1024);
  const project = payload?.project;
  const settings = payload?.settings || {};
  if (!project || !Array.isArray(project.clips) || !Array.isArray(project.assets) || !Array.isArray(project.tracks)) {
    return sendJson(res, 400, { error: 'Invalid project export payload.' });
  }
  if (!(await ffmpegAvailable())) return sendJson(res, 503, { error: 'FFmpeg is not installed or is not available on PATH.' });
  const fontFile = await findSystemFont();
  if ((project.textOverlays || []).length && !fontFile) return sendJson(res, 500, { error: 'Text export needs a system font. Install Arial, Segoe UI, Tahoma, or Verdana, then restart Local Video Studio.' });
  const width = Math.max(16, Math.min(3840, Math.round(Number(settings.width || project.canvas?.width || 1920) / 2) * 2));
  const height = Math.max(16, Math.min(3840, Math.round(Number(settings.height || project.canvas?.height || 1080) / 2) * 2));
  const fps = Math.max(1, Math.min(60, Number(settings.fps || project.canvas?.fps || 30)));
  const duration = Math.max(0, ...project.clips.map((clip) => Number(clip.start) + Math.max(0, Number(clip.sourceOut) - Number(clip.sourceIn))), ...(project.textOverlays || []).map((item) => Number(item.start) + Number(item.duration)));
  if (!duration || !Number.isFinite(duration)) return sendJson(res, 400, { error: 'Add at least one clip or text overlay before exporting.' });
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x08090c:s=${width}x${height}:r=${fps}:d=${duration.toFixed(3)}`];
  const graph = [];
  const temporaryTextFiles = [];
  const streamInfoCache = new Map();
  async function streamInfoFor(asset) {
    if (asset.kind !== 'video') return { hasVideo: false, hasAudio: asset.kind === 'audio' };
    if (streamInfoCache.has(asset.id)) return streamInfoCache.get(asset.id);
    let probed = {};
    if (typeof asset.hasVideo !== 'boolean' || typeof asset.hasAudio !== 'boolean') {
      const source = path.join(mediaDir, path.basename(asset.storageName || ''));
      probed = await probeMedia(source);
    }
    const info = {
      hasVideo: asset.hasVideo ?? probed.hasVideo ?? true,
      hasAudio: asset.hasAudio ?? probed.hasAudio ?? false,
    };
    streamInfoCache.set(asset.id, info);
    return info;
  }
  const visualClips = [];
  const audioOnlyVideoClips = [];
  for (const clip of project.clips) {
    const asset = project.assets.find((item) => item.id === clip.assetId);
    const track = project.tracks.find((item) => item.id === clip.trackId);
    if (!asset || !track || (track.type !== 'video' && track.type !== 'overlay')) continue;
    if (asset.kind === 'image') visualClips.push(clip);
    else if (asset.kind === 'video') {
      const info = await streamInfoFor(asset);
      if (info.hasVideo) visualClips.push(clip);
      else if (info.hasAudio) audioOnlyVideoClips.push(clip);
    }
  }
  visualClips.sort((a, b) => (project.tracks.find((t) => t.id === a.trackId)?.order || 0) - (project.tracks.find((t) => t.id === b.trackId)?.order || 0));
  let inputIndex = 1;
  let currentVideo = '0:v';
  const embeddedAudioClips = [];
  for (let i = 0; i < visualClips.length; i++) {
    const clip = visualClips[i];
    const asset = project.assets.find((item) => item.id === clip.assetId);
    const source = path.join(mediaDir, path.basename(asset.storageName || ''));
    try { await stat(source); } catch { return sendJson(res, 400, { error: `Missing media file for ${asset.name}. Re-import the file.` }); }
    const clipDuration = Number(clip.sourceOut) - Number(clip.sourceIn);
    const start = Math.max(0, Number(clip.start));
    const hasAudio = asset.kind === 'video' && (await streamInfoFor(asset)).hasAudio;
    if (asset.kind === 'image') args.push('-loop', '1', '-t', clipDuration.toFixed(3), '-i', source);
    else args.push('-ss', String(clip.sourceIn || 0), '-t', clipDuration.toFixed(3), '-i', source);
    if (hasAudio) embeddedAudioClips.push({ clip, inputIndex, clipDuration });
    const label = `v${i}`;
    const videoFilters = [`setpts=PTS-STARTPTS`, `fps=${fps}`, 'format=rgba', `scale=${width}:${height}:force_original_aspect_ratio=decrease`, `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black@0`, 'setsar=1', 'format=yuva420p'];
    const fadeIn = Math.max(0, Math.min(clipDuration, Number(clip.fadeIn || 0)));
    const fadeOut = Math.max(0, Math.min(clipDuration, Number(clip.fadeOut || 0)));
    if (fadeIn > 0) videoFilters.push(`fade=t=in:st=0:d=${fadeIn.toFixed(3)}:alpha=1`);
    if (fadeOut > 0) videoFilters.push(`fade=t=out:st=${(clipDuration - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}:alpha=1`);
    // Keep the source-relative filters above, then place its frames on the project timeline.
    videoFilters.push(`setpts=PTS+${start.toFixed(6)}/TB`);
    graph.push(`[${inputIndex}:v]${videoFilters.join(',')}[${label}]`);
    const next = `mixv${i}`;
    const end = start + clipDuration;
    graph.push(`[${currentVideo}][${label}]overlay=0:0:eof_action=pass:enable='between(t,${start.toFixed(3)},${end.toFixed(3)})'[${next}]`);
    currentVideo = next;
    inputIndex++;
  }
  let textIndex = 0;
  for (const item of (project.textOverlays || [])) {
    const textPath = path.join(exportsDir, `text-${Date.now()}-${textIndex}.txt`);
    await writeFile(textPath, String(item.text || ''), 'utf8');
    temporaryTextFiles.push(textPath);
    const label = `txt${textIndex}`;
    const x = `w*${Math.max(0, Math.min(100, Number(item.x ?? 50))) / 100}-text_w/2`;
    const y = `h*${Math.max(0, Math.min(100, Number(item.y ?? 82))) / 100}-text_h/2`;
    graph.push(`[${currentVideo}]drawtext=fontfile='${escapeFilterPath(fontFile)}':textfile='${escapeFilterPath(textPath)}':fontsize=${Math.max(8, Math.min(240, Number(item.fontSize || 64)))}:fontcolor=${/^#[0-9a-fA-F]{6}$/.test(item.color || '') ? item.color : '#ffffff'}:x=${x}:y=${y}:enable='between(t,${Number(item.start).toFixed(3)},${(Number(item.start) + Number(item.duration)).toFixed(3)})'[${label}]`);
    currentVideo = label;
    textIndex++;
  }
  graph.push(`[${currentVideo}]format=yuv420p[vout]`);

  const audioClips = project.clips.filter((clip) => {
    const asset = project.assets.find((item) => item.id === clip.assetId);
    const track = project.tracks.find((item) => item.id === clip.trackId);
    return asset?.kind === 'audio' && track?.type === 'audio';
  }).concat(audioOnlyVideoClips);
  const audioLabels = [];
  const audioSources = [...embeddedAudioClips];
  for (let i = 0; i < audioClips.length; i++) {
    const clip = audioClips[i];
    const asset = project.assets.find((item) => item.id === clip.assetId);
    const source = path.join(mediaDir, path.basename(asset.storageName || ''));
    try { await stat(source); } catch { return sendJson(res, 400, { error: `Missing audio file for ${asset.name}. Re-import the file.` }); }
    const clipDuration = Number(clip.sourceOut) - Number(clip.sourceIn);
    args.push('-ss', String(clip.sourceIn || 0), '-t', clipDuration.toFixed(3), '-i', source);
    audioSources.push({ clip, inputIndex: inputIndex++, clipDuration });
  }
  for (let i = 0; i < audioSources.length; i++) {
    const { clip, inputIndex: index, clipDuration } = audioSources[i];
    const label = `a${i}`;
    const delay = Math.round(Math.max(0, Number(clip.start)) * 1000);
    const volume = Math.max(0, Math.min(1, Number(clip.volume ?? 1)));
    const audioFilters = [`atrim=duration=${clipDuration.toFixed(3)}`, 'asetpts=PTS-STARTPTS', `volume=${volume.toFixed(3)}`];
    const fadeIn = Math.max(0, Math.min(clipDuration, Number(clip.fadeIn || 0)));
    const fadeOut = Math.max(0, Math.min(clipDuration, Number(clip.fadeOut || 0)));
    if (fadeIn > 0) audioFilters.push(`afade=t=in:st=0:d=${fadeIn.toFixed(3)}`);
    if (fadeOut > 0) audioFilters.push(`afade=t=out:st=${(clipDuration - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}`);
    audioFilters.push(`adelay=${delay}|${delay}`, 'apad', `atrim=duration=${duration.toFixed(3)}`);
    graph.push(`[${index}:a:0]${audioFilters.join(',')}[${label}]`);
    audioLabels.push(`[${label}]`);
  }
  if (audioLabels.length) graph.push(`${audioLabels.join('')}amix=inputs=${audioLabels.length}:duration=longest:dropout_transition=0,atrim=duration=${duration.toFixed(3)}[aout]`);
  args.push('-filter_complex', graph.join(';'), '-map', '[vout]');
  if (audioLabels.length) args.push('-map', '[aout]');
  else args.push('-an');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(Math.max(18, Math.min(28, Number(settings.crf || 22)))), '-pix_fmt', 'yuv420p', '-r', String(fps));
  if (audioLabels.length) args.push('-c:a', 'aac', '-b:a', '192k');
  const { filename: fileName, output } = await reserveExportFile(project.name);
  args.push('-t', duration.toFixed(3), '-movflags', '+faststart', output);
  try {
    await execFileAsync('ffmpeg', args, { timeout: 1000 * 60 * 60, maxBuffer: 8 * 1024 * 1024 });
    const info = await stat(output);
    await Promise.all(temporaryTextFiles.map((file) => import('node:fs/promises').then(({ rm }) => rm(file, { force: true }))));
    return sendJson(res, 200, { ok: true, filename: fileName, url: `/exports/${fileName}`, size: info.size, duration, width, height, fps });
  } catch (error) {
    await import('node:fs/promises').then(({ rm }) => Promise.all([rm(output, { force: true }), ...temporaryTextFiles.map((file) => rm(file, { force: true }))])).catch(() => {});
    return sendJson(res, 500, { error: `FFmpeg export failed: ${String(error.stderr || error.message || error).slice(0, 1800)}` });
  }
}

async function handleExportFile(req, res, pathname) {
  const filename = path.basename(decodeURIComponent(pathname.slice('/exports/'.length)));
  const target = path.join(exportsDir, filename);
  try {
    const info = await stat(target);
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': info.size, 'content-disposition': `attachment; filename="${filename}"`, 'cache-control': 'no-store' });
    createReadStream(target).pipe(res);
  } catch { sendJson(res, 404, { error: 'Export not found.' }); }
}

const server = http.createServer(async (req, res) => {
  try {
    const origin = req.headers.origin;
    const isLocalStudioOrigin = origin && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(origin);
    if (origin && !isLocalStudioOrigin) return sendJson(res, 403, { error: 'This local service only accepts requests from the Local Video Studio interface.' });
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    if (req.method === 'GET' && url.pathname === '/api/health') return sendJson(res, 200, { ok: true, ffmpeg: await ffmpegAvailable() });
    if (req.method === 'GET' && url.pathname === '/api/tts/voices') return await handleTtsVoices(res);
    if (req.method === 'GET' && url.pathname === '/api/tts/generated') return sendJson(res, 200, await listGeneratedSpeech());
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/tts/generated/')) return await handleDeleteGeneratedSpeech(res, decodeURIComponent(url.pathname.slice('/api/tts/generated/'.length)));
    if (req.method === 'POST' && url.pathname === '/api/tts/generate') return await handleTtsGenerate(req, res);
    if (req.method === 'POST' && url.pathname === '/api/assets') return await handleUpload(req, res, url);
    if (req.method === 'POST' && url.pathname === '/api/export') return await handleExport(req, res);
    if (req.method === 'GET' && url.pathname.startsWith('/exports/')) return await handleExportFile(req, res, url.pathname);
    if (url.pathname.startsWith('/media/')) return await handleMedia(req, res, url.pathname);
    if (url.pathname === '/api/projects' || url.pathname.startsWith('/api/projects/')) return await handleProjects(req, res, url);
    sendJson(res, 404, { error: 'Not found.' });
  } catch (error) {
    console.error(error);
    if (!res.headersSent) sendJson(res, 500, { error: error instanceof Error ? error.message : 'Unexpected server error.' });
    else res.destroy();
  }
});

let ffmpegStatus;
async function ffmpegAvailable() {
  if (ffmpegStatus === undefined) {
    try { await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 }); ffmpegStatus = true; }
    catch { ffmpegStatus = false; }
  }
  return ffmpegStatus;
}

server.listen(PORT, HOST, () => {
  console.log(`Local Video Studio API listening at http://${HOST}:${PORT}`);
  console.log(`Media storage: ${mediaDir}`);
  console.log(`Project storage: ${projectsDir}`);
});
