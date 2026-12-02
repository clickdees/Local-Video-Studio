import type { Asset, ChangeOrigin, Clip, EditorOperation, EditorState, HistoryEvent, Project, Snapshot, Track, TrackType } from './types';

const HISTORY_LIMIT = 150;
const UNDO_LIMIT = 60;
const MIN_CLIP_SECONDS = 0.04;

export function createProject(name = 'Untitled Project'): Project {
  const now = new Date().toISOString();
  const id = `project-${crypto.randomUUID()}`;
  const tracks: Track[] = [
    { id: 'video-1', name: 'Video 1', type: 'video', order: 0 },
    { id: 'overlay-1', name: 'Overlay 1', type: 'overlay', order: 1 },
    { id: 'text-1', name: 'Text 1', type: 'text', order: 2 },
    { id: 'audio-1', name: 'Audio 1', type: 'audio', order: 3 },
  ];
  return {
    id, name, createdAt: now, updatedAt: now,
    canvas: { width: 1920, height: 1080, fps: 30, aspectRatio: '16:9' },
    assets: [], tracks, clips: [], textOverlays: [],
  };
}

export function createEditorState(project = createProject()): EditorState {
  return { project, revision: 0, undoStack: [], redoStack: [], history: [] };
}

export function clipDuration(clip: Clip): number {
  return Math.max(0, clip.sourceOut - clip.sourceIn);
}

export function projectDuration(project: Project): number {
  const clipEnd = project.clips.reduce((max, clip) => Math.max(max, clip.start + clipDuration(clip)), 0);
  return (project.textOverlays || []).reduce((max, item) => Math.max(max, item.start + item.duration), clipEnd);
}

function cloneProject(project: Project): Project {
  return structuredClone(project);
}

function finiteNonNegative(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number.`);
  return value;
}

function assertCompatible(asset: Asset, track: Track): void {
  const compatible = asset.kind === 'video' ? track.type === 'video'
    : asset.kind === 'image' ? track.type === 'overlay' || track.type === 'video'
      : track.type === 'audio';
  if (!compatible) throw new Error(`${asset.kind} media cannot be placed on the ${track.type} track.`);
}

export function applyOperation(project: Project, operation: EditorOperation): Project {
  const next = cloneProject(project);
  switch (operation.type) {
    case 'addClip': {
      const asset = next.assets.find((item) => item.id === operation.assetId);
      const track = next.tracks.find((item) => item.id === operation.trackId);
      if (!asset) throw new Error(`Asset not found: ${operation.assetId}`);
      if (!track) throw new Error(`Track not found: ${operation.trackId}`);
      assertCompatible(asset, track);
      const start = finiteNonNegative(operation.start, 'Clip start');
      const sourceIn = finiteNonNegative(operation.sourceIn ?? 0, 'Source in-point');
      const sourceOut = finiteNonNegative(operation.sourceOut ?? asset.duration ?? 5, 'Source out-point');
      if (sourceOut - sourceIn < MIN_CLIP_SECONDS) throw new Error('A clip must be at least 0.04 seconds long.');
      if (asset.duration && sourceOut > asset.duration + 0.001) throw new Error('Source out-point exceeds the media duration.');
      next.clips.push({
        id: operation.id || `clip-${crypto.randomUUID()}`, assetId: asset.id, trackId: track.id,
        start, sourceIn, sourceOut, label: operation.label?.trim() || asset.name, fadeIn: 0, fadeOut: 0, volume: 1,
      });
      break;
    }
    case 'moveClip': {
      const clip = next.clips.find((item) => item.id === operation.clipId);
      if (!clip) throw new Error(`Clip not found: ${operation.clipId}`);
      clip.start = finiteNonNegative(operation.start, 'Clip start');
      if (operation.trackId) {
        const asset = next.assets.find((item) => item.id === clip.assetId);
        const track = next.tracks.find((item) => item.id === operation.trackId);
        if (!asset || !track) throw new Error('The requested asset or track no longer exists.');
        assertCompatible(asset, track);
        clip.trackId = track.id;
      }
      break;
    }
    case 'trimClip': {
      const clip = next.clips.find((item) => item.id === operation.clipId);
      if (!clip) throw new Error(`Clip not found: ${operation.clipId}`);
      if (operation.start !== undefined) clip.start = finiteNonNegative(operation.start, 'Clip start');
      if (operation.sourceIn !== undefined) clip.sourceIn = finiteNonNegative(operation.sourceIn, 'Source in-point');
      if (operation.sourceOut !== undefined) clip.sourceOut = finiteNonNegative(operation.sourceOut, 'Source out-point');
      if (clip.sourceOut - clip.sourceIn < MIN_CLIP_SECONDS) throw new Error('A clip must be at least 0.04 seconds long.');
      const asset = next.assets.find((item) => item.id === clip.assetId);
      if (asset?.duration && clip.sourceOut > asset.duration + 0.001) throw new Error('Source out-point exceeds the media duration.');
      clip.fadeIn = Math.min(clip.fadeIn ?? 0, clipDuration(clip));
      clip.fadeOut = Math.min(clip.fadeOut ?? 0, clipDuration(clip));
      break;
    }
    case 'setTransition': {
      const clip = next.clips.find((item) => item.id === operation.clipId);
      if (!clip) throw new Error(`Clip not found: ${operation.clipId}`);
      if (operation.edge !== 'in' && operation.edge !== 'out') throw new Error('Fade edge must be in or out.');
      const duration = finiteNonNegative(operation.duration, 'Transition duration');
      if (duration > clipDuration(clip) || duration > 10) throw new Error('A fade must fit within the clip and be no longer than 10 seconds.');
      if (operation.edge === 'in') clip.fadeIn = duration;
      else clip.fadeOut = duration;
      break;
    }
    case 'setClipVolume': {
      const clip = next.clips.find((item) => item.id === operation.clipId);
      if (!clip) throw new Error(`Clip not found: ${operation.clipId}`);
      if (!Number.isFinite(operation.volume) || operation.volume < 0 || operation.volume > 1) throw new Error('Clip volume must be between 0 and 1.');
      clip.volume = operation.volume;
      break;
    }
    case 'setCanvas': {
      if (operation.aspectRatio === '16:9') next.canvas = { ...next.canvas, width: 1920, height: 1080, aspectRatio: '16:9' };
      else if (operation.aspectRatio === '9:16') next.canvas = { ...next.canvas, width: 1080, height: 1920, aspectRatio: '9:16' };
      else throw new Error('Choose a supported canvas preset.');
      break;
    }
    case 'deleteClip': {
      const before = next.clips.length;
      next.clips = next.clips.filter((item) => item.id !== operation.clipId);
      if (next.clips.length === before) throw new Error(`Clip not found: ${operation.clipId}`);
      break;
    }
    case 'deleteAsset': {
      const before = next.assets.length;
      next.assets = next.assets.filter((item) => item.id !== operation.assetId);
      if (next.assets.length === before) throw new Error(`Asset not found: ${operation.assetId}`);
      next.clips = next.clips.filter((clip) => clip.assetId !== operation.assetId);
      break;
    }
    case 'duplicateClip': {
      const original = next.clips.find((item) => item.id === operation.clipId);
      if (!original) throw new Error(`Clip not found: ${operation.clipId}`);
      next.clips.push({ ...original, id: `clip-${crypto.randomUUID()}`, start: finiteNonNegative(operation.start ?? original.start + clipDuration(original), 'Clip start') });
      break;
    }
    case 'renameClip': {
      const clip = next.clips.find((item) => item.id === operation.clipId);
      if (!clip) throw new Error(`Clip not found: ${operation.clipId}`);
      const label = operation.label.trim();
      if (!label || label.length > 120) throw new Error('Clip name must be between 1 and 120 characters.');
      clip.label = label;
      break;
    }
    case 'addTrack': {
      const allowedTypes: TrackType[] = ['video', 'overlay', 'text', 'audio'];
      if (!allowedTypes.includes(operation.trackType)) throw new Error('Unsupported track type.');
      const id = operation.trackId || `track-${crypto.randomUUID()}`;
      if (next.tracks.some((track) => track.id === id)) throw new Error(`Track ID already exists: ${id}`);
      const matchingTracks = next.tracks.filter((track) => track.type === operation.trackType);
      const defaultName = `${operation.trackType[0].toUpperCase()}${operation.trackType.slice(1)} ${matchingTracks.length + 1}`;
      const name = operation.name?.trim() || defaultName;
      if (name.length > 60) throw new Error('Track name must be 60 characters or fewer.');
      next.tracks.push({ id, type: operation.trackType, name, order: next.tracks.length });
      break;
    }
    case 'deleteTrack': {
      const track = next.tracks.find((item) => item.id === operation.trackId);
      if (!track) throw new Error('Track not found.');
      if (track.type === 'video' && next.tracks.filter((item) => item.type === 'video').length <= 1) throw new Error('A project must keep at least one video track.');
      if (track.type === 'audio' && next.tracks.filter((item) => item.type === 'audio').length <= 1) throw new Error('A project must keep at least one audio track.');
      next.tracks = next.tracks.filter((item) => item.id !== track.id);
      next.clips = next.clips.filter((item) => item.trackId !== track.id);
      next.textOverlays = (next.textOverlays || []).filter((item) => item.trackId !== track.id);
      next.tracks.forEach((item, index) => { item.order = index; });
      break;
    }
    case 'addText': {
      const track = next.tracks.find((item) => item.id === operation.trackId && item.type === 'text');
      if (!track) throw new Error('Choose an existing text track.');
      const text = operation.text.trim();
      if (!text || text.length > 500) throw new Error('Text must contain 1–500 characters.');
      const start = finiteNonNegative(operation.start, 'Text start');
      const duration = finiteNonNegative(operation.duration, 'Text duration');
      if (duration < MIN_CLIP_SECONDS || duration > 3600) throw new Error('Text duration must be between 0.04 and 3600 seconds.');
      next.textOverlays ||= [];
      next.textOverlays.push({ id: operation.id || `text-${crypto.randomUUID()}`, trackId: track.id, start, duration, text, fontSize: operation.fontSize ?? 64, color: operation.color ?? '#ffffff', x: operation.x ?? 50, y: operation.y ?? 82 });
      break;
    }
    case 'updateText': {
      const item = (next.textOverlays || []).find((entry) => entry.id === operation.textId);
      if (!item) throw new Error('Text overlay not found.');
      if (operation.text !== undefined) { const value = operation.text.trim(); if (!value || value.length > 500) throw new Error('Text must contain 1–500 characters.'); item.text = value; }
      if (operation.start !== undefined) item.start = finiteNonNegative(operation.start, 'Text start');
      if (operation.duration !== undefined) { item.duration = finiteNonNegative(operation.duration, 'Text duration'); if (item.duration < MIN_CLIP_SECONDS || item.duration > 3600) throw new Error('Invalid text duration.'); }
      if (operation.trackId !== undefined) {
        if (!next.tracks.some((track) => track.id === operation.trackId && track.type === 'text')) throw new Error('Choose an existing text track.');
        item.trackId = operation.trackId;
      }
      if (operation.fontSize !== undefined) item.fontSize = Math.min(240, Math.max(8, operation.fontSize));
      if (operation.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(operation.color)) item.color = operation.color;
      if (operation.x !== undefined) item.x = Math.min(100, Math.max(0, operation.x));
      if (operation.y !== undefined) item.y = Math.min(100, Math.max(0, operation.y));
      break;
    }
    case 'deleteText': {
      const before = (next.textOverlays || []).length;
      next.textOverlays = (next.textOverlays || []).filter((entry) => entry.id !== operation.textId);
      if (next.textOverlays.length === before) throw new Error('Text overlay not found.');
      break;
    }
    case 'renameProject': {
      const name = operation.name.trim();
      if (!name || name.length > 100) throw new Error('Project name must be between 1 and 100 characters.');
      next.name = name;
      break;
    }
    default: {
      const exhaustive: never = operation;
      throw new Error(`Unsupported operation: ${JSON.stringify(exhaustive)}`);
    }
  }
  next.updatedAt = new Date().toISOString();
  return next;
}

export function executeTransaction(state: EditorState, label: string, operations: EditorOperation[], origin: ChangeOrigin = 'manual', details?: string): EditorState {
  if (!operations.length) throw new Error('There are no editing operations to apply.');
  // Apply to a temporary project first. If any operation fails, nothing is committed.
  const nextProject = operations.reduce((current, operation) => applyOperation(current, operation), state.project);
  const eventId = crypto.randomUUID();
  const event: HistoryEvent = {
    id: eventId, label, origin, status: 'applied', timestamp: new Date().toISOString(),
    details: details || `${operations.length} operation${operations.length === 1 ? '' : 's'}`,
  };
  const snapshot: Snapshot = { project: cloneProject(state.project), eventId, label };
  return {
    ...state,
    project: nextProject,
    revision: state.revision + 1,
    undoStack: [...state.undoStack, snapshot].slice(-UNDO_LIMIT),
    redoStack: [],
    history: [...state.history, event].slice(-HISTORY_LIMIT),
  };
}

function addSystemEvent(history: HistoryEvent[], label: string): HistoryEvent[] {
  return [...history, { id: crypto.randomUUID(), label, origin: 'system' as const, status: 'applied' as const, timestamp: new Date().toISOString() }].slice(-HISTORY_LIMIT);
}

export function undo(state: EditorState): EditorState {
  if (!state.undoStack.length) return state;
  const snapshot = state.undoStack[state.undoStack.length - 1];
  const history = state.history.map((event) => event.id === snapshot.eventId ? { ...event, status: 'undone' as const } : event);
  return {
    ...state,
    project: { ...cloneProject(snapshot.project), updatedAt: new Date().toISOString() },
    revision: state.revision + 1,
    undoStack: state.undoStack.slice(0, -1),
    redoStack: [...state.redoStack, { project: cloneProject(state.project), eventId: snapshot.eventId, label: snapshot.label }].slice(-UNDO_LIMIT),
    history: addSystemEvent(history, `Undo: ${snapshot.label}`),
  };
}

export function redo(state: EditorState): EditorState {
  if (!state.redoStack.length) return state;
  const snapshot = state.redoStack[state.redoStack.length - 1];
  const history = state.history.map((event) => event.id === snapshot.eventId ? { ...event, status: 'applied' as const } : event);
  return {
    ...state,
    project: { ...cloneProject(snapshot.project), updatedAt: new Date().toISOString() },
    revision: state.revision + 1,
    undoStack: [...state.undoStack, { project: cloneProject(state.project), eventId: snapshot.eventId, label: snapshot.label }].slice(-UNDO_LIMIT),
    redoStack: state.redoStack.slice(0, -1),
    history: addSystemEvent(history, `Redo: ${snapshot.label}`),
  };
}

export type EditorAction =
  | { type: 'execute'; label: string; operations: EditorOperation[]; origin?: ChangeOrigin; details?: string }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'load'; state: EditorState }
  | { type: 'addAsset'; asset: Asset }
  | { type: 'clearHistory' };

export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'execute': return executeTransaction(state, action.label, action.operations, action.origin || 'manual', action.details);
    case 'undo': return undo(state);
    case 'redo': return redo(state);
    case 'load': return action.state;
    case 'addAsset': {
      if (state.project.assets.some((asset) => asset.id === action.asset.id)) return state;
      const project = { ...state.project, assets: [...state.project.assets, action.asset], updatedAt: new Date().toISOString() };
      const eventId = crypto.randomUUID();
      const snapshot = { project: cloneProject(state.project), eventId, label: `Import ${action.asset.name}` };
      return {
        ...state, project, revision: state.revision + 1,
        undoStack: [...state.undoStack, snapshot].slice(-UNDO_LIMIT), redoStack: [],
        history: [...state.history, { id: eventId, label: `Import ${action.asset.name}`, origin: 'manual' as const, status: 'applied' as const, timestamp: new Date().toISOString() }].slice(-HISTORY_LIMIT),
      };
    }
    case 'clearHistory': return { ...state, undoStack: [], redoStack: [], history: [] };
    default: return state;
  }
}

export function getDefaultTrack(project: Project, asset: Asset): Track | undefined {
  const expected = asset.kind === 'video' ? 'video' : asset.kind === 'audio' ? 'audio' : 'overlay';
  return project.tracks.filter((track) => track.type === expected).sort((a, b) => a.order - b.order)[0];
}

export function prettyTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const minutes = Math.floor(safe / 60);
  const wholeSeconds = Math.floor(safe % 60);
  const frames = Math.floor((safe % 1) * 30);
  return `${String(minutes).padStart(2, '0')}:${String(wholeSeconds).padStart(2, '0')}.${String(frames).padStart(2, '0')}`;
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return 'Unknown duration';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return mins ? `${mins}:${String(secs).padStart(2, '0')}` : `${secs}s`;
}
