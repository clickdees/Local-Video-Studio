export type MediaKind = 'video' | 'image' | 'audio';
export type TrackType = 'video' | 'overlay' | 'text' | 'audio';
export type ChangeOrigin = 'manual' | 'ai' | 'system';
export type HistoryStatus = 'applied' | 'undone';

export interface Asset {
  id: string;
  name: string;
  kind: MediaKind;
  mimeType: string;
  size: number;
  duration: number | null;
  width: number | null;
  height: number | null;
  url: string;
  storageName: string;
  createdAt: string;
  probeWarning?: string;
  hasAudio?: boolean;
  hasVideo?: boolean;
}

export interface Track {
  id: string;
  name: string;
  type: TrackType;
  order: number;
}

export interface Clip {
  id: string;
  assetId: string;
  trackId: string;
  start: number;
  sourceIn: number;
  sourceOut: number;
  label: string;
  fadeIn?: number;
  fadeOut?: number;
  volume?: number;
}

export interface TextOverlay { id: string; trackId: string; start: number; duration: number; text: string; fontSize: number; color: string; x: number; y: number; }

export interface Project {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  canvas: { width: number; height: number; fps: number; aspectRatio: string };
  assets: Asset[];
  tracks: Track[];
  clips: Clip[];
  textOverlays: TextOverlay[];
}

export type EditorOperation =
  | { type: 'addClip'; assetId: string; trackId: string; start: number; sourceIn?: number; sourceOut?: number; label?: string; id?: string }
  | { type: 'moveClip'; clipId: string; start: number; trackId?: string }
  | { type: 'trimClip'; clipId: string; start?: number; sourceIn?: number; sourceOut?: number }
  | { type: 'setTransition'; clipId: string; edge: 'in' | 'out'; duration: number }
  | { type: 'setClipVolume'; clipId: string; volume: number }
  | { type: 'setCanvas'; aspectRatio: '16:9' | '9:16' }
  | { type: 'deleteAsset'; assetId: string }
  | { type: 'deleteClip'; clipId: string }
  | { type: 'duplicateClip'; clipId: string; start?: number }
  | { type: 'renameClip'; clipId: string; label: string }
  | { type: 'addTrack'; trackType: TrackType; trackId?: string; name?: string }
  | { type: 'deleteTrack'; trackId: string }
  | { type: 'renameProject'; name: string }
  | { type: 'addText'; trackId: string; start: number; duration: number; text: string; fontSize?: number; color?: string; x?: number; y?: number; id?: string }
  | { type: 'updateText'; textId: string; text?: string; start?: number; duration?: number; trackId?: string; fontSize?: number; color?: string; x?: number; y?: number }
  | { type: 'deleteText'; textId: string };

export interface HistoryEvent {
  id: string;
  label: string;
  origin: ChangeOrigin;
  status: HistoryStatus;
  timestamp: string;
  details?: string;
}

export interface Snapshot {
  project: Project;
  eventId: string;
  label: string;
}

export interface EditorState {
  project: Project;
  revision: number;
  undoStack: Snapshot[];
  redoStack: Snapshot[];
  history: HistoryEvent[];
}

export interface PersistedEditorState {
  project: Project;
  revision: number;
  undoStack: Snapshot[];
  redoStack: Snapshot[];
  history: HistoryEvent[];
}

export interface UploadedAsset extends Asset {}
