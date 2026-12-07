import { useCallback, useEffect, useReducer, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  AudioLines, Check, Clapperboard, Copy, Download, FileAudio, FileImage, FileVideo,
  FolderOpen, Gauge, History, Image as ImageIcon, Layers3, Music2, Pause, Play,
  Maximize2, Minimize2, Plus, Redo2, Save, Scissors, Settings2, Sparkles, Trash2, Undo2, Upload,
  Video, X,
} from 'lucide-react';
import { checkHealth, deleteGeneratedSpeech, deleteProject, exportProject, generateSpeech, listGeneratedSpeech, listProjects, listTtsVoices, loadProject, saveProject, uploadAsset, type GeneratedSpeech, type ProjectListItem, type TtsVoice } from './api';
import {
  applyOperation as applyOperationForValidation, clipDuration, createEditorState, createProject, editorReducer, formatDuration,
  getDefaultTrack, prettyTime, projectDuration,
} from './editorEngine';
import type { Asset, Clip, EditorOperation, EditorState, Track } from './types';
import './styles.css';

const PIXELS_PER_SECOND = 54;
const TRACK_HEIGHT = 66;
const LABEL_WIDTH = 112;

type DragMode = 'move' | 'trim-left' | 'trim-right' | 'scrub';
interface TimelineDrag {
  mode: DragMode;
  clipId?: string;
  textId?: string;
  startX: number;
  originalStart?: number;
  originalSourceIn?: number;
  originalSourceOut?: number;
  previewStart?: number;
  previewSourceIn?: number;
  previewSourceOut?: number;
  originalDuration?: number;
  previewDuration?: number;
  originalTrackId?: string;
}

function assetIcon(kind: Asset['kind']) {
  if (kind === 'video') return <FileVideo size={15} />;
  if (kind === 'image') return <FileImage size={15} />;
  return <FileAudio size={15} />;
}

function assetHasVideoStream(asset: Asset): boolean {
  if (asset.kind === 'image') return true;
  if (asset.kind !== 'video') return false;
  if (typeof asset.hasVideo === 'boolean') return asset.hasVideo;
  if (asset.width && asset.height) return true;
  return asset.hasAudio !== true;
}

function humanBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function prettyDate(value: string): string {
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value));
}

function buildAiContext(state: EditorState, request: string): string {
  const project = state.project;
  const context = {
    role: 'You are an editing assistant for Local Video Studio. Return JSON only. Do not invent IDs.',
    task: request.trim() || 'Suggest useful edits for this project.',
    schemaVersion: 1,
    baseRevision: state.revision,
    project: {
      id: project.id,
      name: project.name,
      canvas: project.canvas,
      duration: projectDuration(project),
      assets: project.assets.map(({ id, name, kind, duration, width, height, hasAudio, hasVideo }) => ({ id, name, kind, duration, width, height, hasAudio, hasVideo })),
      tracks: project.tracks,
      textOverlays: project.textOverlays || [],
      clips: project.clips.map((clip) => ({
        ...clip,
        duration: clipDuration(clip),
        trackName: project.tracks.find((track) => track.id === clip.trackId)?.name,
        assetName: project.assets.find((asset) => asset.id === clip.assetId)?.name,
      })),
    },
    editingCapabilities: [
      'Place existing media assets on compatible tracks; move, trim, duplicate, rename, or delete clips.',
      'Remove an imported media asset and its timeline clips from the project. Original local files remain on disk for Undo.',
      'Add or delete timeline tracks. Deleting a track also deletes its contents; video and audio must each keep at least one track.',
      'Set a clip fade-in or fade-out from 0 to 10 seconds, limited by the clip duration. Fades apply to video opacity or audio volume.',
      'Set an audio clip volume from 0 (muted) to 1 (original level), including audio embedded in video files.',
      'Add, edit, move between text tracks, reposition, resize, retime, recolor, or delete text overlays.',
      'Rename the project. Use the current project IDs and existing asset and track IDs.',
      'Choose a 16:9 landscape canvas for long-form video or a 9:16 portrait canvas for Shorts and other vertical content.',
    ],
    supportedOperations: [
      { type: 'addClip', fields: { assetId: 'string', trackId: 'string', start: 'seconds', sourceIn: 'optional seconds', sourceOut: 'optional seconds', label: 'optional string' } },
      { type: 'moveClip', fields: { clipId: 'string', start: 'seconds', trackId: 'optional compatible track ID' } },
      { type: 'trimClip', fields: { clipId: 'string', start: 'optional seconds', sourceIn: 'optional seconds', sourceOut: 'optional seconds' } },
      { type: 'setTransition', fields: { clipId: 'existing clip ID', edge: 'in | out', duration: 'seconds; 0 removes the fade; maximum 10 seconds and no longer than the clip' } },
      { type: 'setClipVolume', fields: { clipId: 'existing clip ID', volume: '0 to 1; 0 is muted and 1 is original volume' } },
      { type: 'setCanvas', fields: { aspectRatio: '16:9 | 9:16; sets the matching 1920x1080 or 1080x1920 canvas preset' } },
      { type: 'deleteAsset', fields: { assetId: 'existing asset ID; removes it and all timeline clips that use it from the project' } },
      { type: 'duplicateClip', fields: { clipId: 'string', start: 'optional seconds' } },
      { type: 'deleteClip', fields: { clipId: 'string' } },
      { type: 'renameClip', fields: { clipId: 'string', label: 'string' } },
      { type: 'addTrack', fields: { trackType: 'video | overlay | text | audio', trackId: 'optional unique string', name: 'optional string' } },
      { type: 'deleteTrack', fields: { trackId: 'existing track ID; removes the track contents too' } },
      { type: 'renameProject', fields: { name: 'string' } },
      { type: 'addText', fields: { trackId: 'text track ID', start: 'seconds', duration: 'seconds', text: 'string', fontSize: 'optional pixels', color: 'optional #RRGGBB', x: 'optional percent', y: 'optional percent' } },
      { type: 'updateText', fields: { textId: 'existing text overlay ID', text: 'optional string', start: 'optional seconds', duration: 'optional seconds', trackId: 'optional existing text track ID', fontSize: 'optional pixels', color: 'optional #RRGGBB', x: 'optional percent', y: 'optional percent' } },
      { type: 'deleteText', fields: { textId: 'existing text overlay ID' } },
    ],
    responseFormat: {
      schemaVersion: 1,
      baseRevision: state.revision,
      operations: [{ type: 'moveClip', clipId: 'existing_clip_id', start: 0 }],
    },
    rules: [
      'Return one JSON object and no Markdown fences or explanation.',
      'Use only the supported operation types and IDs listed above.',
      'Times are seconds. Do not use negative times.',
      'Use setCanvas to choose 16:9 landscape or 9:16 portrait when the request calls for long-form or Shorts content.',
      'The application validates the entire transaction and can undo it.',
      'Text overlays use addText/updateText/deleteText and are rendered in preview and export.',
      'For simple transitions, use setTransition to add an in or out fade. Do not invent unsupported transition styles.',
      'Do not return shell commands, FFmpeg arguments, JavaScript, file paths, or arbitrary code.',
      'Do not change baseRevision. If context is insufficient, return operations: [] and explain in a JSON field named note.',
    ],
  };
  return JSON.stringify(context, null, 2);
}

function normalizeAiJson(raw: string): string {
  let value = raw.trim().replace(/^\uFEFF/, '');
  value = value
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
    .replace(/\\+\r?\n[\t ]*/g, '\n')
    .replace(/&#(?:x([\da-f]+)|(\d+));/gi, (_match, hex: string | undefined, decimal: string | undefined) => String.fromCodePoint(Number.parseInt(hex || decimal || '32', hex ? 16 : 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .trim();

  const firstBrace = value.indexOf('{');
  if (firstBrace < 0) return value;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = firstBrace; index < value.length; index++) {
    const char = value[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return value.slice(firstBrace, index + 1);
  }
  return value.slice(firstBrace);
}

function collectExportWarnings(project: EditorState['project']): string[] {
  const warnings: string[] = [];
  const secondsLabel = (value: number) => `${value.toFixed(2)} seconds`;
  const usedVisualAssetIds = new Set(project.clips.filter((clip) => {
    const asset = project.assets.find((item) => item.id === clip.assetId);
    return asset ? assetHasVideoStream(asset) : false;
  }).map((clip) => clip.assetId));
  const visualAssets = project.assets.filter((asset) => usedVisualAssetIds.has(asset.id) && assetHasVideoStream(asset) && asset.width && asset.height);
  const canvasRatio = project.canvas.width / project.canvas.height;
  const mismatchedAssets = visualAssets.filter((asset) => {
    const sourceRatio = (asset.width || 1) / (asset.height || 1);
    return canvasRatio > 1.2 ? sourceRatio < 0.8 : canvasRatio < 0.8 ? sourceRatio > 1.2 : false;
  });
  if (mismatchedAssets.length) {
    const sources = mismatchedAssets.map((asset) => asset.name).slice(0, 3).join(', ');
    const extra = mismatchedAssets.length > 3 ? `, and ${mismatchedAssets.length - 3} more` : '';
    warnings.push(`${project.canvas.aspectRatio} canvas with portrait/landscape media (${sources}${extra}). Media will be contain-fitted with empty space around it.`);
  }

  const visibleIntervals = project.clips.flatMap((clip) => {
    const asset = project.assets.find((item) => item.id === clip.assetId);
    return asset && assetHasVideoStream(asset) ? [{ start: clip.start, end: clip.start + clipDuration(clip) }] : [];
  }).concat((project.textOverlays || []).map((item) => ({ start: item.start, end: item.start + item.duration }))).filter((item) => item.end > item.start).sort((a, b) => a.start - b.start);
  const pictureEnd = visibleIntervals.reduce((max, item) => Math.max(max, item.end), 0);
  const audioClips = project.clips.filter((clip) => {
    const asset = project.assets.find((item) => item.id === clip.assetId);
    return asset?.kind === 'audio' || asset?.kind === 'video' && asset.hasAudio !== false;
  });
  const audibleClips = audioClips.filter((clip) => Number(clip.volume ?? 1) > 0);
  const audioEnd = audibleClips.reduce((max, clip) => Math.max(max, clip.start + clipDuration(clip)), 0);
  if (audioClips.length && !audibleClips.length) warnings.push('All audio clips are muted. The export will have no sound.');
  if (!visibleIntervals.length && audioEnd > 0) warnings.push('This project has audio but no visible video, image, or text. The export will show only the canvas background.');
  else if (audioEnd > pictureEnd + 0.05) warnings.push(`The soundtrack continues ${secondsLabel(audioEnd - pictureEnd)} past the last visible clip. The export will show the canvas background at the end.`);
  else if (pictureEnd > audioEnd + 0.25 && audioEnd > 0) warnings.push(`Visible content continues ${secondsLabel(pictureEnd - audioEnd)} past the end of the soundtrack. The export will be silent at the end.`);

  if (visibleIntervals.length) {
    if (visibleIntervals[0].start > 0.25) warnings.push(`There is no visible content for the first ${secondsLabel(visibleIntervals[0].start)}. The export will start with the canvas background.`);
    let coveredUntil = visibleIntervals[0].end;
    for (const interval of visibleIntervals.slice(1)) {
      if (interval.start - coveredUntil > 0.25) warnings.push(`There is a ${secondsLabel(interval.start - coveredUntil)} gap with no visible clips. The export will show the canvas background.`);
      coveredUntil = Math.max(coveredUntil, interval.end);
    }
  }
  return warnings;
}

function parseAiOperations(raw: string, state: EditorState): { operations: EditorOperation[]; note?: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(normalizeAiJson(raw)); }
  catch (error) { throw new Error(`Could not read the AI response as JSON (${error instanceof Error ? error.message : String(error)}). Check that it includes a complete response object.`); }
  if (!parsed || typeof parsed !== 'object') throw new Error('The response must be a JSON object.');
  const payload = parsed as { schemaVersion?: unknown; baseRevision?: unknown; operations?: unknown; note?: unknown };
  if (payload.schemaVersion !== 1) throw new Error('Unsupported schemaVersion. Expected 1.');
  if (payload.baseRevision !== state.revision) throw new Error(`This JSON was created for revision ${String(payload.baseRevision)}; the current project is revision ${state.revision}. Generate fresh context before applying it.`);
  if (!Array.isArray(payload.operations)) throw new Error('The JSON must contain an operations array.');
  if (payload.operations.length > 100) throw new Error('A single AI transaction is limited to 100 operations.');
  const operations = payload.operations as EditorOperation[];
  let candidate = state.project;
  for (const operation of operations) {
    if (!operation || typeof operation !== 'object' || !('type' in operation)) throw new Error('An operation is missing its type.');
    const allowed = ['addClip', 'moveClip', 'trimClip', 'setTransition', 'setClipVolume', 'setCanvas', 'deleteAsset', 'deleteClip', 'duplicateClip', 'renameClip', 'addTrack', 'deleteTrack', 'renameProject', 'addText', 'updateText', 'deleteText'];
    if (!allowed.includes((operation as { type: string }).type)) throw new Error(`Unsupported operation type: ${(operation as { type: string }).type}`);
    // Apply each operation to a temporary project so the transaction is fully checked before dispatch.
    // The reducer repeats validation at commit time.
    candidate = applyOperationForValidation(candidate, operation);
  }
  return { operations, note: typeof payload.note === 'string' ? payload.note : undefined };
}

export default function App() {
  const [state, dispatch] = useReducer(editorReducer, undefined, () => createEditorState());
  const { project } = state;
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [selectedTextId, setSelectedTextId] = useState<string | null>(null);
  const [selectedTextTrackId, setSelectedTextTrackId] = useState('text-1');
  const [previewMaximized, setPreviewMaximized] = useState(false);
  const [showCanvasSettings, setShowCanvasSettings] = useState(false);
  const [preflightWarnings, setPreflightWarnings] = useState<string[] | null>(null);
  const [clipVolumeDraft, setClipVolumeDraft] = useState<number | null>(null);
  const [panel, setPanel] = useState<'properties' | 'history' | 'assistant'>('properties');
  const [isPlaying, setIsPlaying] = useState(false);
  const [playhead, setPlayhead] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [notice, setNotice] = useState('');
  const [aiRequest, setAiRequest] = useState('');
  const [aiJson, setAiJson] = useState('');
  const [projectList, setProjectList] = useState<ProjectListItem[]>([]);
  const [selectedProjectToOpen, setSelectedProjectToOpen] = useState('');
  const [projectNameDraft, setProjectNameDraft] = useState(project.name);
  const [backendStatus, setBackendStatus] = useState<'checking' | 'ready' | 'offline'>('checking');
  const [ffmpegReady, setFfmpegReady] = useState(false);
  const [timelineZoom, setTimelineZoom] = useState(PIXELS_PER_SECOND);
  const [timelineCollapsed, setTimelineCollapsed] = useState(false);
  const [dragPreview, setDragPreview] = useState<TimelineDrag | null>(null);
  const [showImportDrop, setShowImportDrop] = useState(false);
  const [ttsOpen, setTtsOpen] = useState(false);
  const [ttsText, setTtsText] = useState('');
  const [ttsVoices, setTtsVoices] = useState<TtsVoice[]>([]);
  const [ttsVoice, setTtsVoice] = useState('');
  const [ttsRate, setTtsRate] = useState(1);
  const [ttsPitch, setTtsPitch] = useState(0);
  const [ttsLoadingVoices, setTtsLoadingVoices] = useState(false);
  const [ttsGenerating, setTtsGenerating] = useState(false);
  const [generatedSpeechOpen, setGeneratedSpeechOpen] = useState(false);
  const [generatedSpeech, setGeneratedSpeech] = useState<GeneratedSpeech[]>([]);
  const [loadingGeneratedSpeech, setLoadingGeneratedSpeech] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const timelineScrollRef = useRef<HTMLDivElement>(null);
  const rulerLaneRef = useRef<HTMLDivElement>(null);
  const videoRefs = useRef<Map<string, HTMLVideoElement>>(new Map());
  const audioRefs = useRef<Map<string, HTMLAudioElement>>(new Map());
  const playheadRef = useRef(0);
  const dragRef = useRef<TimelineDrag | null>(null);

  const duration = projectDuration(project);
  const timelineEnd = Math.max(45, Math.ceil((duration + 12) / 5) * 5);
  const timelineWidth = timelineEnd * timelineZoom;
  const selectedClip = project.clips.find((clip) => clip.id === selectedClipId) || null;
  const selectedAsset = selectedClip ? project.assets.find((asset) => asset.id === selectedClip.assetId) || null : null;
  const selectedTextOverlay = (project.textOverlays || []).find((item) => item.id === selectedTextId) || null;
  const activeTextTrack = project.tracks.find((item) => item.id === selectedTextTrackId && item.type === 'text') || project.tracks.find((item) => item.type === 'text') || null;
  const activeVisualClips = project.clips.filter((clip) => {
    const asset = project.assets.find((item) => item.id === clip.assetId);
    const track = project.tracks.find((item) => item.id === clip.trackId);
    return asset && assetHasVideoStream(asset) && (track?.type === 'video' || track?.type === 'overlay') && playhead >= clip.start && playhead < clip.start + clipDuration(clip);
  }).sort((a, b) => (project.tracks.find((t) => a.trackId === t.id)?.order ?? 0) - (project.tracks.find((t) => b.trackId === t.id)?.order ?? 0));
  const activeTextOverlays = (project.textOverlays || []).filter((item) => playhead >= item.start && playhead < item.start + item.duration);
  const activeAudioClips = project.clips.filter((clip) => {
    const asset = project.assets.find((item) => item.id === clip.assetId);
    const track = project.tracks.find((item) => item.id === clip.trackId);
    const hasAudio = (asset?.kind === 'audio' && track?.type === 'audio') || (asset?.kind === 'video' && asset.hasAudio !== false && track?.type === 'video');
    return hasAudio && playhead >= clip.start && playhead < clip.start + clipDuration(clip);
  });
  const clipOpacity = (clip: Clip) => {
    const elapsed = playhead - clip.start;
    const remaining = clipDuration(clip) - elapsed;
    const fadeIn = clip.fadeIn || 0;
    const fadeOut = clip.fadeOut || 0;
    return Math.max(0, Math.min(1, fadeIn ? elapsed / fadeIn : 1, fadeOut ? remaining / fadeOut : 1));
  };


  const updatePlayhead = useCallback((time: number) => {
    playheadRef.current = time;
    setPlayhead(time);
  }, []);

  useEffect(() => {
    setProjectNameDraft(project.name);
  }, [project.name]);

  useEffect(() => {
    setClipVolumeDraft(null);
  }, [selectedClipId]);

  useEffect(() => {
    let alive = true;
    checkHealth().then((result) => {
      if (!alive) return;
      setBackendStatus(result.ok ? 'ready' : 'offline');
      setFfmpegReady(result.ffmpeg);
    }).catch(() => alive && setBackendStatus('offline'));
    listProjects().then((items) => alive && setProjectList(items)).catch(() => {});
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const editingText = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      const command = event.metaKey || event.ctrlKey;
      if (editingText && !(command && event.key.toLowerCase() === 's')) return;
      if (command && event.key.toLowerCase() === 'z' && !event.shiftKey) {
        event.preventDefault(); dispatch({ type: 'undo' }); return;
      }
      if (command && (event.key.toLowerCase() === 'y' || (event.key.toLowerCase() === 'z' && event.shiftKey))) {
        event.preventDefault(); dispatch({ type: 'redo' }); return;
      }
      if (command && event.key.toLowerCase() === 's') {
        event.preventDefault(); void handleSave(); return;
      }
      if (event.code === 'Space') { event.preventDefault(); setIsPlaying((value) => !value); }
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedClipId) {
        event.preventDefault();
        const operation: EditorOperation = { type: 'deleteClip', clipId: selectedClipId };
        try { applyOperationForValidation(project, operation); dispatch({ type: 'execute', label: 'Delete clip', operations: [operation] }); setSelectedClipId(null); }
        catch (error) { showNotice(error instanceof Error ? error.message : 'Could not delete clip.'); }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  useEffect(() => {
    if (!isPlaying) return;
    let frame = 0;
    let previous = performance.now();
    const tick = (now: number) => {
      const delta = Math.min((now - previous) / 1000, 0.1);
      previous = now;
      const next = playheadRef.current + delta;
      if (duration > 0 && next >= duration) {
        updatePlayhead(0);
        setIsPlaying(false);
        return;
      }
      updatePlayhead(next);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [isPlaying, duration, updatePlayhead]);

  useEffect(() => {
    for (const clip of activeVisualClips) {
      const asset = project.assets.find((item) => item.id === clip.assetId);
      if (asset?.kind !== 'video') continue;
      const video = videoRefs.current.get(clip.id);
      if (!video) continue;
      const target = clip.sourceIn + playhead - clip.start;
      if (Math.abs(video.currentTime - target) > 0.35) { try { video.currentTime = Math.max(0, target); } catch { /* Wait for metadata. */ } }
      if (isPlaying) void video.play().catch(() => setIsPlaying(false)); else video.pause();
    }
    for (const clip of activeAudioClips) {
      const audio = audioRefs.current.get(clip.id);
      if (!audio) continue;
      const target = clip.sourceIn + playhead - clip.start;
      const elapsed = playhead - clip.start;
      const remaining = clipDuration(clip) - elapsed;
      const fadeIn = clip.fadeIn || 0;
      const fadeOut = clip.fadeOut || 0;
      audio.volume = Math.max(0, Math.min(1, Number(clip.volume ?? 1), fadeIn ? elapsed / fadeIn : 1, fadeOut ? remaining / fadeOut : 1));
      if (Math.abs(audio.currentTime - target) > 0.35) { try { audio.currentTime = Math.max(0, target); } catch { /* Wait for metadata. */ } }
      if (isPlaying) void audio.play().catch(() => {}); else audio.pause();
    }
    for (const [id, video] of videoRefs.current) if (!activeVisualClips.some((clip) => clip.id === id)) video.pause();
    for (const [id, audio] of audioRefs.current) if (!activeAudioClips.some((clip) => clip.id === id)) audio.pause();
  }, [activeVisualClips, activeAudioClips, project.assets, playhead, isPlaying]);

  const showNotice = useCallback((message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice(''), 3500);
  }, []);

  async function handleSave() {
    try {
      await saveProject(state);
      const list = await listProjects();
      setProjectList(list);
      showNotice('Project and edit history saved locally.');
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'Could not save project.');
    }
  }

  async function handleDuplicateProject() {
    try {
      const savedProjects = await listProjects();
      const baseName = `${project.name} copy`;
      let copyName = baseName;
      let sequence = 2;
      while (savedProjects.some((item) => item.name.toLowerCase() === copyName.toLowerCase())) copyName = `${baseName} ${sequence++}`;
      const now = new Date().toISOString();
      const copy = structuredClone(project);
      copy.id = `project-${crypto.randomUUID()}`;
      copy.name = copyName;
      copy.createdAt = now;
      copy.updatedAt = now;
      const copyState = createEditorState(copy);
      await saveProject(copyState);
      dispatch({ type: 'load', state: copyState });
      setSelectedClipId(null);
      setSelectedTextId(null);
      setSelectedProjectToOpen(copy.id);
      updatePlayhead(0);
      setIsPlaying(false);
      setProjectList(await listProjects());
      showNotice(`Saved a copy as “${copyName}”. Your original project is unchanged.`);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'Could not save a project copy.');
    }
  }

  async function handleOpenProject() {
    if (!selectedProjectToOpen) return;
    try {
      const loaded = await loadProject(selectedProjectToOpen);
      const validState: EditorState = {
        project: loaded.project,
        revision: loaded.revision ?? 0,
        undoStack: loaded.undoStack ?? [],
        redoStack: loaded.redoStack ?? [],
        history: loaded.history ?? [],
      };
      dispatch({ type: 'load', state: validState });
      setSelectedClipId(null); setSelectedTextId(null); updatePlayhead(0); setIsPlaying(false);
      showNotice(`Opened ${loaded.project.name}.`);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'Could not open project.');
    }
  }

  async function handleDeleteSavedProject() {
    if (!selectedProjectToOpen) return;
    if (selectedProjectToOpen === project.id) {
      showNotice('The open project cannot be deleted. Create a copy or switch to another project first.');
      return;
    }
    const savedProject = projectList.find((item) => item.id === selectedProjectToOpen);
    if (!savedProject) return;
    if (!window.confirm(`Delete saved project “${savedProject.name}”? This removes the saved project only. Its media files stay on this computer.`)) return;
    try {
      await deleteProject(savedProject.id);
      setProjectList(await listProjects());
      setSelectedProjectToOpen('');
      showNotice(`Deleted saved project “${savedProject.name}”.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not delete the saved project.';
      showNotice(message === 'Project endpoint not found.' ? 'Restart npm run dev to load the saved-project deletion feature.' : message);
    }
  }

  function handleNewProject() {
    if ((project.clips.length || project.assets.length) && !window.confirm('Create a new project? Save your current work first if you need it.')) return;
    dispatch({ type: 'load', state: createEditorState(createProject()) });
    setSelectedClipId(null); setSelectedTextId(null); updatePlayhead(0); setIsPlaying(false); setSelectedProjectToOpen('');
    showNotice('New project created.');
  }

  function commitProjectName() {
    if (projectNameDraft.trim() && projectNameDraft.trim() !== project.name) {
      const operation: EditorOperation = { type: 'renameProject', name: projectNameDraft };
      try { applyOperationForValidation(project, operation); dispatch({ type: 'execute', label: 'Rename project', operations: [operation] }); }
      catch (error) { showNotice(error instanceof Error ? error.message : 'Could not rename project.'); setProjectNameDraft(project.name); }
    } else setProjectNameDraft(project.name);
  }

  async function importFiles(files: FileList | File[]) {
    const supported = Array.from(files).filter((file) => /^(video|image|audio)\//.test(file.type) || /\.(mp4|mov|m4v|webm|mkv|avi|jpe?g|png|webp|gif|mp3|wav|m4a|aac|ogg|flac)$/i.test(file.name));
    if (!supported.length) { showNotice('Choose supported video, image or audio files.'); return; }
    setUploading(true);
    let imported = 0;
    try {
      for (const file of supported) {
        const asset = await uploadAsset(file);
        dispatch({ type: 'addAsset', asset });
        imported += 1;
      }
      showNotice(`Imported ${imported} file${imported === 1 ? '' : 's'} into the media library.`);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'One or more files could not be imported.');
    } finally {
      setUploading(false);
      setShowImportDrop(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  function addAssetToTimeline(asset: Asset) {
    const track = getDefaultTrack(project, asset);
    if (!track) { showNotice(`No compatible ${asset.kind} track exists.`); return; }
    const at = playhead;
    const clipId = `clip-${crypto.randomUUID()}`;
    const operation: EditorOperation = { type: 'addClip', id: clipId, assetId: asset.id, trackId: track.id, start: at };
    try { applyOperationForValidation(project, operation); dispatch({ type: 'execute', label: `Add ${asset.kind} to timeline`, operations: [operation] }); setSelectedClipId(clipId); setSelectedTextId(null); }
    catch (error) { showNotice(error instanceof Error ? error.message : 'Could not add the clip.'); }
  }

  async function openTtsGenerator() {
    setTtsOpen((open) => !open);
    if (ttsVoices.length || ttsLoadingVoices) return;
    setTtsLoadingVoices(true);
    try {
      const voices = await listTtsVoices();
      const sorted = voices.slice().sort((a, b) => a.Locale.localeCompare(b.Locale) || a.FriendlyName.localeCompare(b.FriendlyName));
      setTtsVoices(sorted);
      setTtsVoice(sorted.find((voice) => voice.ShortName === 'en-US-AriaNeural')?.ShortName || sorted[0]?.ShortName || '');
    } catch (error) { showNotice(error instanceof Error ? error.message : 'Could not load speech voices.'); }
    finally { setTtsLoadingVoices(false); }
  }

  async function createSpeech() {
    if (!ttsText.trim() || !ttsVoice || ttsGenerating) return;
    setTtsGenerating(true);
    try {
      const asset = await generateSpeech({ text: ttsText, voice: ttsVoice, rate: ttsRate, pitch: ttsPitch });
      dispatch({ type: 'addAsset', asset });
      const track = getDefaultTrack(project, asset);
      if (!track) { showNotice('Speech was generated and added to the media library, but no audio track exists.'); return; }
      const operation: EditorOperation = { type: 'addClip', id: `clip-${crypto.randomUUID()}`, assetId: asset.id, trackId: track.id, start: playhead, label: 'Generated speech' };
      try {
        applyOperationForValidation({ ...project, assets: [...project.assets, asset] }, operation);
        dispatch({ type: 'execute', label: 'Add generated speech to timeline', operations: [operation] });
        setSelectedClipId(operation.id || null);
        setSelectedTextId(null);
        setTtsText('');
        showNotice('Speech generated and added to the timeline.');
      } catch (error) { showNotice(error instanceof Error ? error.message : 'Speech was generated but could not be placed on the timeline.'); }
    } catch (error) { showNotice(error instanceof Error ? error.message : 'Speech generation failed.'); }
    finally { setTtsGenerating(false); }
  }

  async function refreshGeneratedSpeech() {
    setLoadingGeneratedSpeech(true);
    try { setGeneratedSpeech(await listGeneratedSpeech()); }
    catch (error) { showNotice(error instanceof Error ? error.message : 'Could not load generated audio.'); }
    finally { setLoadingGeneratedSpeech(false); }
  }

  async function openGeneratedSpeechLibrary() {
    setGeneratedSpeechOpen(true);
    await refreshGeneratedSpeech();
  }

  async function permanentlyDeleteSpeech(item: GeneratedSpeech) {
    if (project.assets.some((asset) => asset.storageName === item.storageName)) {
      showNotice('Remove this audio from the current project before deleting its file.');
      return;
    }
    if (item.usedBy.length) {
      showNotice(`This audio is still used by ${item.usedBy.join(', ')}. Remove it from those saved projects first.`);
      return;
    }
    if (!window.confirm(`Permanently delete ${item.name}? This removes the audio file from this computer.`)) return;
    try {
      await deleteGeneratedSpeech(item.storageName);
      setGeneratedSpeech((items) => items.filter((entry) => entry.storageName !== item.storageName));
      showNotice('Generated audio permanently deleted.');
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'Could not delete generated audio.');
      await refreshGeneratedSpeech();
    }
  }

  function addLocalAudioToTimeline(item: GeneratedSpeech) {
    let asset = project.assets.find((entry) => entry.storageName === item.storageName);
    const isNewAsset = !asset;
    if (!asset) {
      const id = project.assets.some((entry) => entry.id === item.asset.id) ? `asset-${crypto.randomUUID()}` : item.asset.id;
      asset = { ...item.asset, id };
    }
    const candidate = isNewAsset ? { ...project, assets: [...project.assets, asset] } : project;
    const track = getDefaultTrack(candidate, asset);
    if (!track) { showNotice('No compatible audio track exists.'); return; }
    const operation: EditorOperation = { type: 'addClip', id: `clip-${crypto.randomUUID()}`, assetId: asset.id, trackId: track.id, start: playhead, label: item.generated ? 'Generated speech' : asset.name };
    try {
      applyOperationForValidation(candidate, operation);
      if (isNewAsset) dispatch({ type: 'addAsset', asset });
      dispatch({ type: 'execute', label: 'Add local audio to timeline', operations: [operation] });
      setSelectedClipId(operation.id || null);
      setSelectedTextId(null);
      showNotice(`${item.name} added to the timeline at ${prettyTime(playhead)}.`);
    } catch (error) { showNotice(error instanceof Error ? error.message : 'Could not add this audio to the timeline.'); }
  }

  function handlePointerDown(event: ReactPointerEvent, mode: DragMode, clip?: Clip) {
    if (mode === 'scrub') {
      const rect = rulerLaneRef.current?.getBoundingClientRect();
      if (!rect) return;
      const time = Math.max(0, (event.clientX - rect.left) / timelineZoom);
      updatePlayhead(Math.min(time, Math.max(duration, time)));
      setIsPlaying(false);
      dragRef.current = { mode, startX: event.clientX };
      return;
    }
    if (!clip) return;
    event.preventDefault(); event.stopPropagation();
    setSelectedClipId(clip.id);
    setSelectedTextId(null);
    const drag: TimelineDrag = {
      mode, clipId: clip.id, startX: event.clientX, originalStart: clip.start,
      originalSourceIn: clip.sourceIn, originalSourceOut: clip.sourceOut,
      previewStart: clip.start, previewSourceIn: clip.sourceIn, previewSourceOut: clip.sourceOut,
      originalTrackId: clip.trackId,
    };
    dragRef.current = drag;
    setDragPreview(drag);
  }

  function handleTextPointerDown(event: ReactPointerEvent, mode: DragMode, item: NonNullable<typeof selectedTextOverlay>) {
    event.preventDefault(); event.stopPropagation();
    setSelectedClipId(null);
    setSelectedTextId(item.id);
    setPanel('properties');
    const drag: TimelineDrag = {
      mode, textId: item.id, startX: event.clientX, originalStart: item.start,
      originalDuration: item.duration, previewStart: item.start, previewDuration: item.duration,
      originalTrackId: item.trackId,
    };
    dragRef.current = drag;
    setDragPreview(drag);
  }

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      if (drag.mode === 'scrub') {
        const rect = rulerLaneRef.current?.getBoundingClientRect();
        if (rect) updatePlayhead(Math.max(0, (event.clientX - rect.left) / timelineZoom));
        return;
      }
      const dx = (event.clientX - drag.startX) / timelineZoom;
      const next = { ...drag };
      if (drag.textId) {
        if (drag.mode === 'move') next.previewStart = Math.max(0, (drag.originalStart || 0) + dx);
        else if (drag.mode === 'trim-left') {
          const start = Math.max(0, (drag.originalStart || 0) + dx);
          next.previewStart = Math.min(start, (drag.originalStart || 0) + (drag.originalDuration || 0) - 0.04);
          next.previewDuration = Math.max(0.04, (drag.originalDuration || 0) - (next.previewStart - (drag.originalStart || 0)));
        } else if (drag.mode === 'trim-right') {
          next.previewDuration = Math.min(3600, Math.max(0.04, (drag.originalDuration || 0) + dx));
        }
      } else if (drag.mode === 'move') {
        next.previewStart = Math.max(0, (drag.originalStart || 0) + dx);
      } else if (drag.mode === 'trim-left') {
        const proposedStart = Math.max(0, (drag.originalStart || 0) + dx);
        const appliedDelta = proposedStart - (drag.originalStart || 0);
        next.previewStart = proposedStart;
        next.previewSourceIn = Math.min((drag.originalSourceOut || 0) - 0.04, Math.max(0, (drag.originalSourceIn || 0) + appliedDelta));
      } else if (drag.mode === 'trim-right') {
        const clip = project.clips.find((item) => item.id === drag.clipId);
        const asset = clip ? project.assets.find((item) => item.id === clip.assetId) : null;
        const max = asset?.duration ?? Number.POSITIVE_INFINITY;
        next.previewSourceOut = Math.min(max, Math.max((drag.originalSourceIn || 0) + 0.04, (drag.originalSourceOut || 0) + dx));
      }
      setDragPreview(next);
    };
    const onUp = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      setDragPreview(null);
      if (drag.mode === 'scrub') return;
      const dx = (event.clientX - drag.startX) / timelineZoom;
      const originalTrackId = drag.originalTrackId;
      const target = document.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null;
      const targetTrackId = target?.closest<HTMLElement>('[data-track-id]')?.dataset.trackId || originalTrackId;
      const textItem = (project.textOverlays || []).find((item) => item.id === drag.textId);
      const clip = project.clips.find((item) => item.id === drag.clipId);
      const asset = clip ? project.assets.find((item) => item.id === clip.assetId) : null;
      let operation: EditorOperation | null = null;
      if (textItem) {
        if (drag.mode === 'move') {
          const start = Math.max(0, (drag.originalStart || 0) + dx);
          if (Math.abs(start - (drag.originalStart || 0)) > 0.01 || targetTrackId !== originalTrackId) operation = { type: 'updateText', textId: textItem.id, start, trackId: targetTrackId };
        } else if (drag.mode === 'trim-left') {
          const start = Math.max(0, (drag.originalStart || 0) + dx);
          const clampedStart = Math.min(start, (drag.originalStart || 0) + (drag.originalDuration || 0) - 0.04);
          const duration = Math.max(0.04, (drag.originalDuration || 0) - (clampedStart - (drag.originalStart || 0)));
          if (Math.abs(clampedStart - (drag.originalStart || 0)) > 0.01) operation = { type: 'updateText', textId: textItem.id, start: clampedStart, duration };
        } else if (drag.mode === 'trim-right') {
          const duration = Math.min(3600, Math.max(0.04, (drag.originalDuration || 0) + dx));
          if (Math.abs(duration - (drag.originalDuration || 0)) > 0.01) operation = { type: 'updateText', textId: textItem.id, duration };
        }
      } else if (drag.mode === 'move') {
        const nextStart = Math.max(0, (drag.originalStart || 0) + dx);
        if (Math.abs(nextStart - (drag.originalStart || 0)) > 0.01 || targetTrackId !== originalTrackId) {
          operation = { type: 'moveClip', clipId: drag.clipId!, start: nextStart, trackId: targetTrackId };
        }
      } else if (drag.mode === 'trim-left') {
        const proposedStart = Math.max(0, (drag.originalStart || 0) + dx);
        const appliedDelta = proposedStart - (drag.originalStart || 0);
        const sourceIn = Math.min((drag.originalSourceOut || 0) - 0.04, Math.max(0, (drag.originalSourceIn || 0) + appliedDelta));
        const start = Math.max(0, (drag.originalStart || 0) + (sourceIn - (drag.originalSourceIn || 0)));
        if (Math.abs(sourceIn - (drag.originalSourceIn || 0)) > 0.01) operation = { type: 'trimClip', clipId: drag.clipId!, start, sourceIn };
      } else if (drag.mode === 'trim-right') {
        const max = asset?.duration ?? Number.POSITIVE_INFINITY;
        const sourceOut = Math.min(max, Math.max((drag.originalSourceIn || 0) + 0.04, (drag.originalSourceOut || 0) + dx));
        if (Math.abs(sourceOut - (drag.originalSourceOut || 0)) > 0.01) operation = { type: 'trimClip', clipId: drag.clipId!, sourceOut };
      }
      if (operation) {
        try { applyOperationForValidation(project, operation); dispatch({ type: 'execute', label: drag.mode === 'move' ? (textItem ? 'Move text' : 'Move clip') : (textItem ? 'Trim text' : 'Trim clip'), operations: [operation] }); }
        catch (error) { showNotice(error instanceof Error ? error.message : 'Could not edit clip.'); }
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
  }, [timelineZoom, project, showNotice]);

  function addTrack(type: Track['type']) {
    const trackId = `track-${crypto.randomUUID()}`;
    const operation: EditorOperation = { type: 'addTrack', trackType: type, trackId };
    try {
      applyOperationForValidation(project, operation);
      dispatch({ type: 'execute', label: `Add ${type} track`, operations: [operation] });
      if (type === 'text') setSelectedTextTrackId(trackId);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : 'Could not add track.');
    }
  }

  function setClipFade(clip: Clip, edge: 'in' | 'out', duration: number) {
    const operation: EditorOperation = { type: 'setTransition', clipId: clip.id, edge, duration };
    try {
      applyOperationForValidation(project, operation);
      dispatch({ type: 'execute', label: `${duration ? 'Set' : 'Remove'} fade ${edge}`, operations: [operation] });
    } catch (error) { showNotice(error instanceof Error ? error.message : 'Could not set transition.'); }
  }

  function applyClipVolume(clip: Clip, volume: number) {
    if (Math.abs((clip.volume ?? 1) - volume) < 0.001) return;
    const operation: EditorOperation = { type: 'setClipVolume', clipId: clip.id, volume };
    try {
      applyOperationForValidation(project, operation);
      dispatch({ type: 'execute', label: volume === 0 ? 'Mute clip' : 'Set clip volume', operations: [operation] });
    } catch (error) { showNotice(error instanceof Error ? error.message : 'Could not set clip volume.'); }
  }

  function commitClipVolume(clip: Clip) {
    if (clipVolumeDraft === null) return;
    const value = clipVolumeDraft / 100;
    setClipVolumeDraft(null);
    applyClipVolume(clip, value);
  }

  function addTextOverlay() {
    const value = window.prompt('Text to place over the video:');
    if (!value?.trim()) return;
    if (!activeTextTrack) { showNotice('Add a text track first.'); return; }
    const textId = `text-${crypto.randomUUID()}`;
    const operation: EditorOperation = { type: 'addText', id: textId, trackId: activeTextTrack.id, start: playhead, duration: 5, text: value.trim() };
    try { applyOperationForValidation(project, operation); dispatch({ type: 'execute', label: `Add text to ${activeTextTrack.name}`, operations: [operation] }); setSelectedClipId(null); setSelectedTextId(textId); setPanel('properties'); showNotice(`Text added to ${activeTextTrack.name}.`); }
    catch (error) { showNotice(error instanceof Error ? error.message : 'Could not add text.'); }
  }

  function removeAsset(asset: Asset) {
    const clips = project.clips.filter((clip) => clip.assetId === asset.id);
    const content = clips.length ? ` This also removes ${clips.length} timeline ${clips.length === 1 ? 'clip' : 'clips'}.` : '';
    if (!window.confirm(`Remove “${asset.name}” from this project?${content} The original file stays on this computer, and Undo can restore it.`)) return;
    const operation: EditorOperation = { type: 'deleteAsset', assetId: asset.id };
    try {
      applyOperationForValidation(project, operation);
      dispatch({ type: 'execute', label: `Remove media: ${asset.name}`, operations: [operation] });
      if (selectedClipId && clips.some((clip) => clip.id === selectedClipId)) setSelectedClipId(null);
      showNotice(`Removed ${asset.name} from the project. Use Undo to restore it.`);
    } catch (error) { showNotice(error instanceof Error ? error.message : 'Could not remove media.'); }
  }

  function deleteTrack(track: Track) {
    const trackClips = project.clips.filter((clip) => clip.trackId === track.id).length;
    const trackTexts = (project.textOverlays || []).filter((item) => item.trackId === track.id).length;
    const itemCount = trackClips + trackTexts;
    const contents = itemCount ? ` It also removes ${itemCount} ${itemCount === 1 ? 'clip' : 'clips'} on this track.` : '';
    if (!window.confirm(`Delete ${track.name}?${contents}`)) return;
    const operation: EditorOperation = { type: 'deleteTrack', trackId: track.id };
    try {
      applyOperationForValidation(project, operation);
      dispatch({ type: 'execute', label: `Delete ${track.name}`, operations: [operation] });
      if (selectedTextTrackId === track.id) setSelectedTextTrackId(project.tracks.find((item) => item.type === 'text' && item.id !== track.id)?.id || '');
      const selectedText = (project.textOverlays || []).find((item) => item.id === selectedTextId);
      if (selectedText?.trackId === track.id) setSelectedTextId(null);
      if (selectedClipId && project.clips.find((item) => item.id === selectedClipId)?.trackId === track.id) setSelectedClipId(null);
    } catch (error) { showNotice(error instanceof Error ? error.message : 'Could not delete track.'); }
  }

  async function runExport() {
    if (!ffmpegReady) { showNotice('Install FFmpeg and FFprobe, then restart the local engine.'); return; }
    if (!project.clips.length && !(project.textOverlays || []).length) { showNotice('Add media or text to the timeline before exporting.'); return; }
    setExporting(true); setIsPlaying(false);
    try {
      await saveProject(state);
      const result = await exportProject(project);
      const link = document.createElement('a'); link.href = result.url; link.download = result.filename; document.body.appendChild(link); link.click(); link.remove();
      showNotice(`Export complete: ${result.filename} (${(result.size / 1048576).toFixed(1)} MB).`);
    } catch (error) { showNotice(error instanceof Error ? error.message : 'Export failed.'); }
    finally { setExporting(false); }
  }

  function handleExport() {
    if (!ffmpegReady) { showNotice('Install FFmpeg and FFprobe, then restart the local engine.'); return; }
    const warnings = collectExportWarnings(project);
    if (warnings.length) { setPreflightWarnings(warnings); return; }
    void runExport();
  }

  function changeCanvasAspect(aspectRatio: '16:9' | '9:16') {
    if (project.canvas.aspectRatio !== aspectRatio) {
      const operation: EditorOperation = { type: 'setCanvas', aspectRatio };
      try {
        applyOperationForValidation(project, operation);
        dispatch({ type: 'execute', label: `Set ${aspectRatio} canvas`, operations: [operation] });
      } catch (error) { showNotice(error instanceof Error ? error.message : 'Could not change canvas.'); return; }
    }
    setShowCanvasSettings(false);
    showNotice(`${aspectRatio} canvas selected.`);
  }

  async function copyAiContext() {
    try {
      const text = buildAiContext(state, aiRequest);
      await navigator.clipboard.writeText(text);
      showNotice('AI context copied. Paste it into ChatGPT.');
    } catch { showNotice('Clipboard access failed. Use a secure localhost browser context and try again.'); }
  }

  function downloadTroubleshootingContext() {
    const visualClips = project.clips.filter((clip) => {
      const asset = project.assets.find((item) => item.id === clip.assetId);
      return asset ? assetHasVideoStream(asset) : false;
    });
    const audioClips = project.clips.filter((clip) => {
      const asset = project.assets.find((item) => item.id === clip.assetId);
      return asset?.kind === 'audio' || asset?.kind === 'video' && asset.hasAudio !== false;
    });
    const visualEnd = Math.max(0, ...visualClips.map((clip) => clip.start + clipDuration(clip)));
    const audioEnd = Math.max(0, ...audioClips.map((clip) => clip.start + clipDuration(clip)));
    const context = {
      format: 'local-video-studio-troubleshooting-context',
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      app: { backendStatus, ffmpegAvailable: ffmpegReady, revision: state.revision },
      playback: {
        playhead,
        isPlaying,
        activeVisualClipIds: activeVisualClips.map((clip) => clip.id),
        activeAudioClipIds: activeAudioClips.map((clip) => clip.id),
        activeTextOverlayIds: activeTextOverlays.map((item) => item.id),
      },
      timelineSummary: {
        projectDuration: projectDuration(project),
        visualEnd,
        audioEnd,
        audioOnlyTail: Math.max(0, audioEnd - visualEnd),
        canvasAspectRatio: project.canvas.aspectRatio,
        visualAspectRatios: project.assets.filter((asset) => asset.width && asset.height && (asset.kind === 'video' || asset.kind === 'image')).map((asset) => ({ name: asset.name, ratio: `${asset.width}:${asset.height}` })),
      },
      project: {
        id: project.id,
        name: project.name,
        canvas: project.canvas,
        assets: project.assets.map(({ id, name, kind, mimeType, size, duration, width, height, hasAudio, hasVideo }) => ({ id, name, kind, mimeType, size, duration, width, height, hasAudio, hasVideo })),
        tracks: project.tracks,
        clips: project.clips.map((clip) => ({
          ...clip,
          duration: clipDuration(clip),
          trackName: project.tracks.find((track) => track.id === clip.trackId)?.name,
          assetName: project.assets.find((asset) => asset.id === clip.assetId)?.name,
          assetKind: project.assets.find((asset) => asset.id === clip.assetId)?.kind,
        })),
        textOverlays: project.textOverlays || [],
      },
      renderPaths: {
        preview: 'HTML video and image elements use contain fit and stack by track order; audio elements follow the playhead.',
        export: 'FFmpeg uses alpha-aware contain scaling, composites visual clips by track order over the preview-matched background, renders text, and mixes delayed audio clips.',
      },
    };
    const file = new Blob([JSON.stringify(context, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    const safeName = project.name.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-|-$/g, '') || 'project';
    link.href = url;
    link.download = `${safeName}-troubleshooting-context.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showNotice('Troubleshooting context downloaded. It contains project metadata, not media files.');
  }

  function applyAiJson() {
    try {
      const parsed = parseAiOperations(aiJson, state);
      if (!parsed.operations.length) { showNotice(parsed.note || 'The AI returned no operations.'); return; }
      const summary = `Apply ${parsed.operations.length} AI editing operation${parsed.operations.length === 1 ? '' : 's'}? This will be one undoable change.`;
      if (!window.confirm(summary)) return;
      dispatch({ type: 'execute', label: `AI edit (${parsed.operations.length} operation${parsed.operations.length === 1 ? '' : 's'})`, operations: parsed.operations, origin: 'ai', details: parsed.note || 'Pasted JSON command transaction' });
      setAiJson('');
      showNotice('AI edits applied. Use Undo to reverse the entire transaction.');
    } catch (error) { showNotice(error instanceof Error ? error.message : 'Invalid AI JSON.'); }
  }

  const clipStyle = (clip: Clip) => {
    const preview = dragPreview?.clipId === clip.id ? dragPreview : null;
    const start = preview?.previewStart ?? clip.start;
    const sourceIn = preview?.previewSourceIn ?? clip.sourceIn;
    const sourceOut = preview?.previewSourceOut ?? clip.sourceOut;
    return { left: start * timelineZoom, width: Math.max(18, (sourceOut - sourceIn) * timelineZoom) };
  };

  return (
    <div className={`app-shell ${previewMaximized ? 'preview-maximized' : ''}`} onDragOver={(event) => { if (Array.from(event.dataTransfer.types).includes('Files')) { event.preventDefault(); setShowImportDrop(true); } }} onDragLeave={(event) => { if (event.currentTarget === event.target) setShowImportDrop(false); }} onDrop={(event) => { if (event.dataTransfer.files.length) { event.preventDefault(); void importFiles(event.dataTransfer.files); } }}>
      <header className="topbar">
        <div className="brand"><div className="brand-mark"><Clapperboard size={18} /></div><span>Local <b>Video Studio</b></span></div>
        <div className="project-tools">
          <input className="project-name" value={projectNameDraft} onChange={(event) => setProjectNameDraft(event.target.value)} onBlur={commitProjectName} onKeyDown={(event) => event.key === 'Enter' && (event.currentTarget.blur())} aria-label="Project name" />
          <button className="tool-button" onClick={handleNewProject} title="New project"><Plus size={15} /><span>New</span></button>
          <div className="open-project-group">
            <select aria-label="Saved projects" value={selectedProjectToOpen} onChange={(event) => setSelectedProjectToOpen(event.target.value)}>
              <option value="">Open saved…</option>
              {projectList.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
            <button className="icon-button" onClick={() => void handleOpenProject()} disabled={!selectedProjectToOpen} title="Open selected project"><FolderOpen size={16} /></button>
            <button className="icon-button" onClick={() => void handleDeleteSavedProject()} disabled={!selectedProjectToOpen || selectedProjectToOpen === project.id} title={selectedProjectToOpen === project.id ? 'Switch to another project before deleting the open project' : 'Delete selected saved project'} aria-label="Delete selected saved project"><Trash2 size={14} /></button>
          </div>
          <button className="tool-button" onClick={() => void handleSave()}><Save size={15} /><span>Save</span></button><button className="tool-button" onClick={() => void handleDuplicateProject()} title="Create a new project copy and keep the original"><Copy size={14} /><span>Save copy</span></button><button className="tool-button primary" onClick={() => void handleExport()} disabled={exporting || !ffmpegReady}><Video size={15} /><span>{exporting ? 'Rendering…' : 'Export MP4'}</span></button>
        </div>
        <div className="topbar-right">
          <div className={`status-pill ${backendStatus}`}><span className="status-dot" />{backendStatus === 'ready' ? 'Local engine ready' : backendStatus === 'checking' ? 'Connecting…' : 'Backend offline'}</div>
          <button className="icon-button" title="Canvas settings" aria-label="Canvas settings" onClick={() => setShowCanvasSettings(true)}><Settings2 size={17} /></button>
        </div>
      </header>

      <main className="workspace">
        <aside className="media-panel">
          <div className="panel-heading"><div><Layers3 size={16} /><h2>Media library</h2></div><span className="count-badge">{project.assets.length}</span></div>
          <div className="media-toolbar">
            <button className="add-media-button" onClick={() => fileInputRef.current?.click()} disabled={uploading}><Upload size={15} />{uploading ? 'Importing…' : 'Import media'}</button>
            <button className="tts-open-button" onClick={() => void openTtsGenerator()}><AudioLines size={15} />Generate speech</button>
            <input ref={fileInputRef} type="file" multiple accept="video/*,image/*,audio/*,.mkv,.avi,.flac" hidden onChange={(event) => event.target.files && void importFiles(event.target.files)} />
          </div>
          <div className="media-tip">Import files here first. Add them to the timeline when you're ready.</div>
          <button className="generated-library-button" onClick={() => void openGeneratedSpeechLibrary()}><FileAudio size={14} />Manage local audio files</button>
          {ttsOpen && <div className="tts-generator">
            <div className="tts-heading"><strong>Text to speech</strong><span>Generated speech lands at {prettyTime(playhead)} on the audio track.</span></div>
            <label className="field-label">Text to speak<textarea value={ttsText} onChange={(event) => setTtsText(event.target.value)} maxLength={5000} rows={4} placeholder="Write narration or dialogue…" /></label>
            <label className="field-label">Voice<select value={ttsVoice} onChange={(event) => setTtsVoice(event.target.value)} disabled={ttsLoadingVoices || !ttsVoices.length}><option value="">{ttsLoadingVoices ? 'Loading voices…' : 'Select a voice'}</option>{ttsVoices.map((voice) => <option key={voice.ShortName} value={voice.ShortName}>{voice.FriendlyName} · {voice.Locale} · {voice.Gender}</option>)}</select></label>
            <div className="tts-controls"><label className="field-label">Speed <select value={ttsRate} onChange={(event) => setTtsRate(Number(event.target.value))}><option value={0.85}>Slower</option><option value={1}>Normal</option><option value={1.15}>Faster</option></select></label><label className="field-label">Pitch <select value={ttsPitch} onChange={(event) => setTtsPitch(Number(event.target.value))}><option value={-2}>Lower</option><option value={0}>Normal</option><option value={2}>Higher</option></select></label></div>
            <button className="tts-generate-button" onClick={() => void createSpeech()} disabled={!ttsText.trim() || !ttsVoice || ttsGenerating || ttsLoadingVoices}>{ttsGenerating ? 'Generating speech…' : 'Generate & add to timeline'}</button>
            <div className="tts-footnote">Uses Microsoft Edge’s online speech service. Text is sent to Microsoft to generate audio.</div>
          </div>}
          <div className="asset-list">
            {project.assets.map((asset) => (
              <div className="asset-card" key={asset.id}>
                <div className={`asset-thumb ${asset.kind}`}>
                  {asset.kind === 'image' ? <img src={asset.url} alt="" /> : assetIcon(asset.kind)}
                  <span className="asset-kind-label">{asset.kind}</span>
                </div>
                <div className="asset-info"><strong title={asset.name}>{asset.name}</strong><span>{formatDuration(asset.duration)} · {humanBytes(asset.size)}</span></div>
                <button className="asset-add" onClick={() => addAssetToTimeline(asset)} title="Add to timeline" aria-label={`Add ${asset.name} to timeline`}><Plus size={16} /></button>
                <button className="asset-remove" onClick={() => removeAsset(asset)} title={`Remove ${asset.name} from project`} aria-label={`Remove ${asset.name} from project`}><Trash2 size={14} /></button>
              </div>
            ))}
            {!project.assets.length && <div className="empty-state media-empty"><div className="empty-icon"><Upload size={20} /></div><strong>Your media library is empty</strong><span>Import a video, image or audio file to get started.</span></div>}
          </div>
          <div className="storage-note"><span className="storage-dot" />Files stay on this computer</div>
        </aside>

        <section className="preview-area">
          <div className="preview-header"><div className="panel-heading compact"><div><Video size={16} /><h2>Preview</h2></div></div><div className="preview-header-actions"><div className="preview-meta"><span>{project.canvas.aspectRatio}</span><span>{project.canvas.width} × {project.canvas.height}</span><span>{project.canvas.fps} FPS</span></div><button className="icon-button" onClick={() => setPreviewMaximized((value) => !value)} title={previewMaximized ? 'Return to editor' : 'Maximize preview'} aria-label={previewMaximized ? 'Return to editor' : 'Maximize preview'}>{previewMaximized ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button></div></div>
          <div className="preview-stage-wrap">
            <div className={`preview-stage aspect-${project.canvas.aspectRatio.replace(':', '-')}`}>
              {activeVisualClips.map((clip) => {
                const asset = project.assets.find((item) => item.id === clip.assetId);
                if (!asset) return null;
                const common = { position: 'absolute' as const, inset: 0, width: '100%', height: '100%', objectFit: 'contain' as const, opacity: clipOpacity(clip), zIndex: project.tracks.find((t) => t.id === clip.trackId)?.order ?? 0 };
                return asset.kind === 'image' ? <img key={clip.id} src={asset.url} alt={asset.name} style={common} /> : <video key={clip.id} ref={(node) => { if (node) videoRefs.current.set(clip.id, node); else videoRefs.current.delete(clip.id); }} src={asset.url} muted playsInline preload="auto" style={common} onLoadedMetadata={(event) => { event.currentTarget.currentTime = Math.max(0, clip.sourceIn + playhead - clip.start); if (isPlaying) void event.currentTarget.play().catch(() => {}); }} />;
              })}
              {activeAudioClips.map((clip) => { const asset = project.assets.find((item) => item.id === clip.assetId); return asset ? <audio key={clip.id} ref={(node) => { if (node) audioRefs.current.set(clip.id, node); else audioRefs.current.delete(clip.id); }} src={asset.url} preload="auto" onLoadedMetadata={(event) => { event.currentTarget.currentTime = Math.max(0, clip.sourceIn + playhead - clip.start); if (isPlaying) void event.currentTarget.play().catch(() => {}); }} /> : null; })}
              {activeTextOverlays.map((item) => <div key={item.id} style={{ position: 'absolute', left: `${item.x}%`, top: `${item.y}%`, transform: 'translate(-50%, -50%)', color: item.color, fontSize: `clamp(8px, ${(item.fontSize / project.canvas.width) * 100}cqw, 120px)`, fontWeight: 800, textShadow: '0 2px 8px #000, 0 0 3px #000', textAlign: 'center', whiteSpace: 'pre-wrap', width: '90%', zIndex: 999 }}>{item.text}</div>)}
              {!activeVisualClips.length && !activeTextOverlays.length && <div className="preview-placeholder"><div className="preview-placeholder-icon"><Clapperboard size={30} /></div><strong>Nothing to preview at this time</strong><span>Move the playhead over an active video, image or text clip.</span></div>}
            </div>
          </div>
          <div className="transport-bar">
            <div className="transport-controls">
              <button className="transport-play" onClick={() => { if (duration > 0 && playhead >= duration) updatePlayhead(0); setIsPlaying((value) => !value); }} disabled={!project.clips.length} title="Play / pause (Space)">{isPlaying ? <Pause size={17} fill="currentColor" /> : <Play size={17} fill="currentColor" />}</button>
              <button className="icon-button" onClick={() => { setIsPlaying(false); updatePlayhead(0); }} title="Go to start"><Scissors size={15} /></button>
            </div>
            <div className="transport-time"><b>{prettyTime(playhead)}</b><span>/</span>{prettyTime(duration)}</div>
            <div className="transport-hint">Layered video, image, text and audio preview</div>
          </div>
          <div className="engine-note"><Gauge size={14} /><span>Native FFmpeg detected</span><span className={ffmpegReady ? 'engine-ok' : 'engine-warning'}>{ffmpegReady ? 'MP4 export ready' : 'Not installed'}</span></div>
        </section>

        <aside className="inspector-panel">
          <div className="inspector-tabs">
            <button className={panel === 'properties' ? 'active' : ''} onClick={() => setPanel('properties')}><Settings2 size={14} />Properties</button>
            <button className={panel === 'history' ? 'active' : ''} onClick={() => setPanel('history')}><History size={14} />History <span>{state.history.length}</span></button>
            <button className={panel === 'assistant' ? 'active' : ''} onClick={() => setPanel('assistant')}><Sparkles size={14} />AI</button>
          </div>
          {panel === 'properties' && (
            <div className="inspector-content">
              {selectedTextOverlay ? (
                <><div className="inspector-selection"><div className="selection-icon text">T</div><div><strong>Text overlay</strong><span>{formatDuration(selectedTextOverlay.duration)}</span></div></div>
                  <label className="field-label">Text<textarea defaultValue={selectedTextOverlay.text} key={selectedTextOverlay.id + selectedTextOverlay.text} rows={4} onBlur={(event) => { const op: EditorOperation = { type: 'updateText', textId: selectedTextOverlay.id, text: event.currentTarget.value }; try { applyOperationForValidation(project, op); if (event.currentTarget.value.trim() !== selectedTextOverlay.text) dispatch({ type: 'execute', label: 'Edit text overlay', operations: [op] }); } catch (error) { showNotice(error instanceof Error ? error.message : 'Invalid text.'); } }} /></label>
                  <div className="field-grid"><label className="field-label">Start (s)<input type="number" min="0" step="0.1" value={selectedTextOverlay.start} onChange={(e) => { const op: EditorOperation = { type: 'updateText', textId: selectedTextOverlay.id, start: Number(e.target.value) }; try { applyOperationForValidation(project, op); dispatch({ type: 'execute', label: 'Move text overlay', operations: [op] }); } catch {} }} /></label><label className="field-label">Duration (s)<input type="number" min="0.1" step="0.1" value={selectedTextOverlay.duration} onChange={(e) => { const op: EditorOperation = { type: 'updateText', textId: selectedTextOverlay.id, duration: Number(e.target.value) }; try { applyOperationForValidation(project, op); dispatch({ type: 'execute', label: 'Change text duration', operations: [op] }); } catch {} }} /></label></div>
                  <div className="field-grid"><label className="field-label">Font size<input type="number" min="8" max="240" value={selectedTextOverlay.fontSize} onChange={(e) => { const op: EditorOperation = { type: 'updateText', textId: selectedTextOverlay.id, fontSize: Number(e.target.value) }; try { applyOperationForValidation(project, op); dispatch({ type: 'execute', label: 'Change text size', operations: [op] }); } catch {} }} /></label><label className="field-label">Color<input type="color" value={selectedTextOverlay.color} onChange={(e) => { const op: EditorOperation = { type: 'updateText', textId: selectedTextOverlay.id, color: e.target.value }; try { applyOperationForValidation(project, op); dispatch({ type: 'execute', label: 'Change text color', operations: [op] }); } catch {} }} /></label></div>
                  <button className="danger-button" onClick={() => { const op: EditorOperation = { type: 'deleteText', textId: selectedTextOverlay.id }; dispatch({ type: 'execute', label: 'Delete text overlay', operations: [op] }); setSelectedTextId(null); }}> <Trash2 size={14}/>Delete text</button>
                </>
              ) : selectedClip && selectedAsset ? (
                <>
                  <div className="inspector-selection"><div className={`selection-icon ${selectedAsset.kind}`}>{assetIcon(selectedAsset.kind)}</div><div><strong>{selectedClip.label}</strong><span>{selectedAsset.kind} clip · {formatDuration(clipDuration(selectedClip))}</span></div></div>
                  <label className="field-label">Clip name<input key={selectedClip.id + selectedClip.label} defaultValue={selectedClip.label} onBlur={(event) => { if (event.currentTarget.value.trim() !== selectedClip.label) { const operation: EditorOperation = { type: 'renameClip', clipId: selectedClip.id, label: event.currentTarget.value }; try { applyOperationForValidation(project, operation); dispatch({ type: 'execute', label: 'Rename clip', operations: [operation] }); } catch (error) { showNotice(error instanceof Error ? error.message : 'Could not rename clip.'); event.currentTarget.value = selectedClip.label; } } }} /></label>
                  <label className="field-label">Track<select value={selectedClip.trackId} onChange={(event) => { const operation: EditorOperation = { type: 'moveClip', clipId: selectedClip.id, start: selectedClip.start, trackId: event.target.value }; try { applyOperationForValidation(project, operation); dispatch({ type: 'execute', label: 'Move clip to track', operations: [operation] }); } catch (error) { showNotice(error instanceof Error ? error.message : 'Could not move clip.'); } }}>{project.tracks.filter((track) => selectedAsset.kind === 'audio' ? track.type === 'audio' : selectedAsset.kind === 'video' ? track.type === 'video' : track.type === 'overlay' || track.type === 'video').map((track) => <option value={track.id} key={track.id}>{track.name}</option>)}</select></label>
                  {selectedAsset.kind !== 'image' && <label className="volume-control"><span>Clip volume <b>{Math.round((clipVolumeDraft ?? (selectedClip.volume ?? 1) * 100))}%</b></span><input type="range" min="0" max="100" step="1" value={clipVolumeDraft ?? (selectedClip.volume ?? 1) * 100} disabled={selectedAsset.kind === 'video' && selectedAsset.hasAudio === false} onChange={(event) => setClipVolumeDraft(Number(event.target.value))} onPointerUp={() => commitClipVolume(selectedClip)} onKeyUp={() => commitClipVolume(selectedClip)} aria-label="Clip volume" title={selectedAsset.kind === 'video' && selectedAsset.hasAudio === false ? 'This video has no audio stream' : 'Set clip volume from muted to original level'} />{selectedAsset.kind === 'video' && selectedAsset.hasAudio === false && <small>This video has no audio stream.</small>}</label>}
                  <div className="field-grid"><label className="field-label">Timeline start (s)<input key={selectedClip.id + '-start-' + selectedClip.start} type="number" min="0" step="0.1" defaultValue={selectedClip.start.toFixed(2)} onBlur={(event) => { const value = Number(event.currentTarget.value); const operation: EditorOperation = { type: 'moveClip', clipId: selectedClip.id, start: Math.max(0, value) }; try { applyOperationForValidation(project, operation); if (Number.isFinite(value) && value !== selectedClip.start) dispatch({ type: 'execute', label: 'Set clip position', operations: [operation] }); } catch (error) { showNotice(error instanceof Error ? error.message : 'Invalid clip position.'); event.currentTarget.value = selectedClip.start.toFixed(2); } }} /></label><label className="field-label">Duration (s)<input readOnly value={clipDuration(selectedClip).toFixed(2)} /></label></div>
                  <div className="field-grid"><label className="field-label">Source in (s)<input key={selectedClip.id + '-in-' + selectedClip.sourceIn} type="number" min="0" step="0.1" defaultValue={selectedClip.sourceIn.toFixed(2)} onBlur={(event) => { const value = Number(event.currentTarget.value); const operation: EditorOperation = { type: 'trimClip', clipId: selectedClip.id, sourceIn: Math.max(0, value) }; try { applyOperationForValidation(project, operation); if (Number.isFinite(value) && value !== selectedClip.sourceIn) dispatch({ type: 'execute', label: 'Trim clip in-point', operations: [operation] }); } catch (error) { showNotice(error instanceof Error ? error.message : 'Invalid source in-point.'); event.currentTarget.value = selectedClip.sourceIn.toFixed(2); } }} /></label><label className="field-label">Source out (s)<input key={selectedClip.id + '-out-' + selectedClip.sourceOut} type="number" min="0" step="0.1" defaultValue={selectedClip.sourceOut.toFixed(2)} onBlur={(event) => { const value = Number(event.currentTarget.value); const operation: EditorOperation = { type: 'trimClip', clipId: selectedClip.id, sourceOut: Math.max(selectedClip.sourceIn + 0.04, value) }; try { applyOperationForValidation(project, operation); if (Number.isFinite(value) && value !== selectedClip.sourceOut) dispatch({ type: 'execute', label: 'Trim clip out-point', operations: [operation] }); } catch (error) { showNotice(error instanceof Error ? error.message : 'Invalid source out-point.'); event.currentTarget.value = selectedClip.sourceOut.toFixed(2); } }} /></label></div>
                  <div className="field-grid"><label className="field-label">Fade in<select value={selectedClip.fadeIn || 0} onChange={(event) => setClipFade(selectedClip, 'in', Number(event.target.value))}><option value={0}>Off</option><option value={0.25} disabled={clipDuration(selectedClip) < 0.25}>Quick · 0.25 s</option><option value={0.5} disabled={clipDuration(selectedClip) < 0.5}>Smooth · 0.5 s</option><option value={1} disabled={clipDuration(selectedClip) < 1}>Slow · 1 s</option><option value={2} disabled={clipDuration(selectedClip) < 2}>Cinematic · 2 s</option></select></label><label className="field-label">Fade out<select value={selectedClip.fadeOut || 0} onChange={(event) => setClipFade(selectedClip, 'out', Number(event.target.value))}><option value={0}>Off</option><option value={0.25} disabled={clipDuration(selectedClip) < 0.25}>Quick · 0.25 s</option><option value={0.5} disabled={clipDuration(selectedClip) < 0.5}>Smooth · 0.5 s</option><option value={1} disabled={clipDuration(selectedClip) < 1}>Slow · 1 s</option><option value={2} disabled={clipDuration(selectedClip) < 2}>Cinematic · 2 s</option></select></label></div>
                  <div className="inspector-divider" />
                  <div className="property-readout"><span>Source file</span><b>{selectedAsset.name}</b></div>
                  <div className="property-readout"><span>Media duration</span><b>{formatDuration(selectedAsset.duration)}</b></div>
                  <div className="inspector-actions"><button className="danger-button" onClick={() => { try { applyOperationForValidation(project, { type: 'deleteClip', clipId: selectedClip.id }); dispatch({ type: 'execute', label: 'Delete clip', operations: [{ type: 'deleteClip', clipId: selectedClip.id }] }); setSelectedClipId(null); } catch (error) { showNotice(error instanceof Error ? error.message : 'Could not delete clip.'); } }}><Trash2 size={14} />Delete clip</button><button className="secondary-button" onClick={() => (() => { const operation: EditorOperation = { type: 'duplicateClip', clipId: selectedClip.id }; try { applyOperationForValidation(project, operation); dispatch({ type: 'execute', label: 'Duplicate clip', operations: [operation] }); } catch (error) { showNotice(error instanceof Error ? error.message : 'Could not duplicate clip.'); } })()}>Duplicate</button></div>
                </>
              ) : (
                <div className="empty-state inspector-empty"><div className="empty-icon"><Settings2 size={19} /></div><strong>No clip selected</strong><span>Select a clip on the timeline to inspect and edit its basic properties.</span></div>
              )}
            </div>
          )}
          {panel === 'history' && (
            <div className="history-panel">
              <div className="history-toolbar"><div><strong>Change history</strong><span>Last {state.history.length} recorded edits</span></div><button className="icon-button" onClick={() => { if (window.confirm('Clear the change history and undo/redo stacks?')) dispatch({ type: 'clearHistory' }); }} title="Clear history"><Trash2 size={14} /></button></div>
              <div className="history-list">
                {[...state.history].reverse().map((event) => (
                  <div className={`history-item ${event.status}`} key={event.id}><div className={`history-origin ${event.origin}`}>{event.origin === 'ai' ? <Sparkles size={13} /> : event.origin === 'system' ? <History size={13} /> : <Check size={13} />}</div><div className="history-detail"><strong>{event.label}</strong><span>{prettyDate(event.timestamp)} · {event.origin === 'ai' ? 'AI' : event.origin}</span>{event.details && <small>{event.details}</small>}</div><span className={`history-status ${event.status}`}>{event.status === 'undone' ? 'Undone' : 'Applied'}</span></div>
                ))}
                {!state.history.length && <div className="empty-state"><div className="empty-icon"><History size={18} /></div><strong>No changes yet</strong><span>Your edits, including AI edits, will appear here.</span></div>}
              </div>
              <div className="history-footer"><span>{state.undoStack.length} undo step{state.undoStack.length === 1 ? '' : 's'} available</span><span>Revision {state.revision}</span></div>
            </div>
          )}
          {panel === 'assistant' && (
            <div className="assistant-panel">
              <div className="troubleshooting-export"><button className="download-context-button" onClick={downloadTroubleshootingContext}><Download size={14} />Download troubleshooting context</button><span>Project and playback details only. This does not create an AI edit request.</span></div>
              <div className="assistant-intro"><div className="assistant-icon"><Sparkles size={17} /></div><div><strong>ChatGPT editing bridge</strong><span>Copy context out. Paste JSON back.</span></div></div>
              <label className="field-label">Describe the edit you want<textarea value={aiRequest} onChange={(event) => setAiRequest(event.target.value)} rows={4} placeholder="Move the intro to the beginning, put the main video after it, then add the outro…" /></label>
              <button className="copy-context-button" onClick={() => void copyAiContext()}><Copy size={14} />Copy project context for ChatGPT</button>
              <div className="ai-instructions">Paste the copied context into ChatGPT. Ask it to return only the specified JSON structure. No API key or cloud connection is used by this app.</div>
              <div className="ai-separator"><span>Paste ChatGPT response</span></div>
              <textarea className="json-input" value={aiJson} onChange={(event) => setAiJson(event.target.value)} rows={8} spellCheck={false} placeholder={'{\n  "schemaVersion": 1,\n  "baseRevision": ' + state.revision + ',\n  "operations": []\n}'} />
              <button className="apply-ai-button" onClick={applyAiJson} disabled={!aiJson.trim()}><Sparkles size={14} />Validate & apply as one undoable edit</button>
              <div className="ai-safety-note"><Check size={13} />Only allowlisted editing operations are accepted. No generated code or shell commands are executed.</div>
            </div>
          )}
        </aside>
      </main>

      <section className={`timeline-panel ${timelineCollapsed ? 'collapsed' : ''}`}>
        <div className="timeline-header"><div className="timeline-title"><AudioLines size={16} /><h2>Timeline</h2><span className="timeline-duration">{prettyTime(duration)}</span></div><div className="timeline-tools"><button className="icon-button" onClick={() => dispatch({ type: 'undo' })} disabled={!state.undoStack.length} title="Undo (Ctrl/Cmd + Z)"><Undo2 size={16} /></button><button className="icon-button" onClick={() => dispatch({ type: 'redo' })} disabled={!state.redoStack.length} title="Redo (Ctrl/Cmd + Shift + Z)"><Redo2 size={16} /></button><div className="tool-divider" /><button className="zoom-button" onClick={() => setTimelineZoom((value) => Math.max(24, value - 6))} title="Zoom out">−</button><span className="zoom-value">{Math.round((timelineZoom / PIXELS_PER_SECOND) * 100)}%</span><button className="zoom-button" onClick={() => setTimelineZoom((value) => Math.min(120, value + 6))} title="Zoom in">+</button><div className="tool-divider" /><button className="add-track-button" onClick={() => addTrack('video')}><Plus size={13} />Video track</button><button className="add-track-button" onClick={() => addTrack('audio')}><Plus size={13} />Audio track</button><button className="add-track-button" onClick={() => addTrack('text')}><Plus size={13} />Text track</button><button className="add-track-button" onClick={addTextOverlay} title={activeTextTrack ? `Add text to ${activeTextTrack.name}` : 'Add a text track first'}><Plus size={13} />Add text{activeTextTrack ? ` · ${activeTextTrack.name}` : ''}</button><button className="icon-button timeline-collapse-button" onClick={() => setTimelineCollapsed((value) => !value)} title={timelineCollapsed ? 'Restore timeline' : 'Minimize timeline'} aria-label={timelineCollapsed ? 'Restore timeline' : 'Minimize timeline'}>{timelineCollapsed ? <Maximize2 size={15} /> : <Minimize2 size={15} />}</button></div></div>
        <div className="timeline-scroll" ref={timelineScrollRef}>
          <div className="timeline-grid" style={{ width: LABEL_WIDTH + timelineWidth }}>
            <div className="ruler-label">TRACKS</div>
            <div className="ruler-lane" ref={rulerLaneRef} style={{ width: timelineWidth }} onPointerDown={(event) => handlePointerDown(event, 'scrub')}>
              {Array.from({ length: Math.ceil(timelineEnd / 5) + 1 }, (_, index) => index * 5).map((second) => <div className="ruler-tick" key={second} style={{ left: second * timelineZoom }}><span>{prettyTime(second)}</span></div>)}
              <div className="ruler-playhead" style={{ left: playhead * timelineZoom }} />
            </div>
            {project.tracks.slice().sort((a, b) => a.order - b.order).map((track) => (
              <div className="track-row" key={track.id} style={{ height: TRACK_HEIGHT }}>
                <div className={`track-label ${track.type === 'text' && activeTextTrack?.id === track.id ? 'active-text-track' : ''}`} onClick={() => { if (track.type === 'text') setSelectedTextTrackId(track.id); }} title={track.type === 'text' ? `Select ${track.name} for new text` : track.name}><div className={`track-type-icon ${track.type}`}>{track.type === 'audio' ? <Music2 size={14} /> : track.type === 'video' ? <Video size={14} /> : track.type === 'overlay' ? <ImageIcon size={14} /> : <Clapperboard size={14} />}</div><div className="track-label-name"><strong>{track.name}</strong><span>{track.type}{track.type === 'text' && activeTextTrack?.id === track.id ? ' · selected for new text' : ''}</span></div><button className="track-delete" onClick={(event) => { event.stopPropagation(); deleteTrack(track); }} title={`Delete ${track.name}`} aria-label={`Delete ${track.name}`}><Trash2 size={13} /></button></div>
                <div className="track-lane" data-track-id={track.id} style={{ width: timelineWidth, backgroundSize: `${5 * timelineZoom}px 100%` }}>
                  {track.type === 'text' && (project.textOverlays || []).filter((item) => item.trackId === track.id).map((item) => {
                    const preview = dragPreview?.textId === item.id ? dragPreview : null;
                    const start = preview?.previewStart ?? item.start;
                    const duration = preview?.previewDuration ?? item.duration;
                    return <div key={item.id} className={`timeline-clip text ${selectedTextId === item.id ? 'selected' : ''}`} style={{ left: start * timelineZoom, width: Math.max(18, duration * timelineZoom) }} title={`${item.text} · ${prettyTime(item.start)} · drag to move, drag either edge to change duration`} onClick={() => { setSelectedClipId(null); setSelectedTextId(item.id); setPanel('properties'); }} onPointerDown={(event) => handleTextPointerDown(event, 'move', item)}>
                      <button className="trim-handle left" onPointerDown={(event) => handleTextPointerDown(event, 'trim-left', item)} aria-label="Trim text start" />
                      <div className="clip-content"><span className="clip-label">T: {item.text}</span><small>{formatDuration(duration)}</small></div>
                      <button className="trim-handle right" onPointerDown={(event) => handleTextPointerDown(event, 'trim-right', item)} aria-label="Trim text end" />
                    </div>;
                  })}
                  {project.clips.filter((clip) => clip.trackId === track.id).map((clip) => {
                    const asset = project.assets.find((item) => item.id === clip.assetId);
                    if (!asset) return null;
                    const style = clipStyle(clip);
                    const active = selectedClipId === clip.id;
                    return (
                      <div key={clip.id} className={`timeline-clip ${asset.kind} ${active ? 'selected' : ''}`} style={{ left: style.left, width: style.width }} onPointerDown={(event) => handlePointerDown(event, 'move', clip)} onDoubleClick={() => setSelectedClipId(clip.id)} title={`${clip.label} · ${prettyTime(clip.start)} · ${formatDuration(clipDuration(clip))}`}>
                        <button className="trim-handle left" onPointerDown={(event) => handlePointerDown(event, 'trim-left', clip)} aria-label="Trim clip start" />
                        <div className="clip-content"><span className="clip-icon">{assetIcon(asset.kind)}</span><span className="clip-label">{clip.label}</span><small>{formatDuration(clipDuration(clip))}</small></div>
                        <button className="trim-handle right" onPointerDown={(event) => handlePointerDown(event, 'trim-right', clip)} aria-label="Trim clip end" />
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
            <div className="timeline-playhead-line" style={{ left: LABEL_WIDTH + playhead * timelineZoom }} />
          </div>
        </div>
        <div className="timeline-footer"><span>Drag clips to move · Drag clip edges to trim · Click the ruler to seek</span><span>Space Play/Pause · Ctrl/Cmd+Z Undo · Ctrl/Cmd+Shift+Z Redo</span></div>
      </section>

      {showCanvasSettings && <div className="app-dialog-backdrop" onClick={(event) => { if (event.target === event.currentTarget) setShowCanvasSettings(false); }}><section className="app-dialog" role="dialog" aria-modal="true" aria-labelledby="canvas-dialog-title"><div className="app-dialog-header"><div><strong id="canvas-dialog-title">Canvas settings</strong><span>Choose the shape for your finished video.</span></div><button className="icon-button" onClick={() => setShowCanvasSettings(false)} aria-label="Close canvas settings"><X size={15} /></button></div><div className="aspect-choice-grid"><button className={`aspect-choice ${project.canvas.aspectRatio === '16:9' ? 'selected' : ''}`} onClick={() => changeCanvasAspect('16:9')}><span className="aspect-preview landscape" /><strong>16:9 · Landscape</strong><small>1920 × 1080 · Long-form video</small></button><button className={`aspect-choice ${project.canvas.aspectRatio === '9:16' ? 'selected' : ''}`} onClick={() => changeCanvasAspect('9:16')}><span className="aspect-preview portrait" /><strong>9:16 · Portrait</strong><small>1080 × 1920 · Shorts and vertical video</small></button></div><p className="dialog-note">The full source image stays visible. Media that has a different shape will have empty space around it.</p></section></div>}
      {generatedSpeechOpen && <div className="app-dialog-backdrop" onClick={(event) => { if (event.target === event.currentTarget) setGeneratedSpeechOpen(false); }}><section className="app-dialog generated-speech-dialog" role="dialog" aria-modal="true" aria-labelledby="generated-speech-title"><div className="app-dialog-header"><div><strong id="generated-speech-title">Local audio files</strong><span>Listen to generated and imported audio on this computer. Deleting removes the file permanently.</span></div><button className="icon-button" onClick={() => setGeneratedSpeechOpen(false)} aria-label="Close local audio library"><X size={15} /></button></div><div className="generated-speech-toolbar"><span>{generatedSpeech.length} file{generatedSpeech.length === 1 ? '' : 's'}</span><button className="secondary-button" onClick={() => void refreshGeneratedSpeech()} disabled={loadingGeneratedSpeech}>{loadingGeneratedSpeech ? 'Refreshing…' : 'Refresh list'}</button></div><div className="generated-speech-list">{generatedSpeech.map((item) => {
        const usedInCurrentProject = project.assets.some((asset) => asset.storageName === item.storageName);
        const protectedFile = usedInCurrentProject || item.usedBy.length > 0;
        return <article className="generated-speech-item" key={item.storageName}><div className="generated-speech-info"><strong title={item.name}>{item.name}</strong><span>{item.generated ? 'Generated speech' : 'Imported audio'} · {formatDuration(item.duration)} · {humanBytes(item.size)}{item.usedBy.length ? ` · Saved in ${item.usedBy.join(', ')}` : ''}{usedInCurrentProject && !item.usedBy.length ? ' · In current project' : ''}</span><audio controls preload="none" src={item.url}>Audio playback is not supported in this browser.</audio></div><div className="generated-speech-actions"><button className="generated-speech-add" onClick={() => addLocalAudioToTimeline(item)} title="Add audio at the current playhead" aria-label={`Add ${item.name} to timeline`}><Plus size={14} />Add</button><button className="danger-button generated-speech-delete" onClick={() => void permanentlyDeleteSpeech(item)} disabled={protectedFile} title={usedInCurrentProject ? 'Remove this audio from the current project first' : item.usedBy.length ? 'Remove this audio from its saved projects first' : 'Permanently delete audio file'} aria-label={`Permanently delete ${item.name}`}><Trash2 size={14} /></button></div></article>;
      })}{!loadingGeneratedSpeech && !generatedSpeech.length && <div className="generated-speech-empty"><FileAudio size={22} /><strong>No local audio files found</strong><span>Generated speech and imported audio files stored by this project will appear here.</span></div>}</div><p className="dialog-note">Audio used in the current or saved projects is protected. Remove it from those projects before deleting the file.</p></section></div>}
      {preflightWarnings && <div className="app-dialog-backdrop" onClick={(event) => { if (event.target === event.currentTarget) setPreflightWarnings(null); }}><section className="app-dialog export-review-dialog" role="dialog" aria-modal="true" aria-labelledby="export-review-title"><div className="app-dialog-header"><div><strong id="export-review-title">Review before export</strong><span>Local Video Studio found a few things to check.</span></div><button className="icon-button" onClick={() => setPreflightWarnings(null)} aria-label="Close export review"><X size={15} /></button></div><ul className="export-warning-list">{preflightWarnings.map((warning, index) => <li key={index}><Gauge size={15} /><span>{warning}</span></li>)}</ul><div className="dialog-actions"><button className="secondary-button" onClick={() => { setPreflightWarnings(null); setShowCanvasSettings(true); }}>Canvas settings</button><button className="secondary-button" onClick={() => setPreflightWarnings(null)}>Cancel export</button><button className="tool-button primary" onClick={() => { setPreflightWarnings(null); void runExport(); }}>Continue anyway</button></div></section></div>}
      {showImportDrop && <div className="drop-overlay"><div><Upload size={28} /><strong>Drop media to import</strong><span>Files will be stored in this project's local media folder.</span></div></div>}
      {notice && <div className="toast"><Check size={15} />{notice}<button onClick={() => setNotice('')}><X size={14} /></button></div>}
    </div>
  );
}
