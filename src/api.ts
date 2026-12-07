import type { Asset, PersistedEditorState } from './types';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data as T;
}

export async function checkHealth(): Promise<{ ok: boolean; ffmpeg: boolean }> {
  return request('/api/health');
}

export async function uploadAsset(file: File): Promise<Asset> {
  const query = new URLSearchParams({ filename: file.name });
  return request(`/api/assets?${query}`, {
    method: 'POST',
    headers: { 'content-type': file.type || 'application/octet-stream' },
    body: file,
  });
}

export interface TtsVoice { Name: string; ShortName: string; Gender: string; Locale: string; FriendlyName: string }
export interface GeneratedSpeech { storageName: string; name: string; url: string; size: number; duration: number | null; generated: boolean; usedBy: string[]; asset: Asset }
export async function listTtsVoices(): Promise<TtsVoice[]> { return request('/api/tts/voices'); }
export async function generateSpeech(input: { text: string; voice: string; rate: number; pitch: number }): Promise<Asset> {
  return request('/api/tts/generate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
}
export async function listGeneratedSpeech(): Promise<GeneratedSpeech[]> { return request('/api/tts/generated'); }
export async function deleteGeneratedSpeech(storageName: string): Promise<void> {
  await request(`/api/tts/generated/${encodeURIComponent(storageName)}`, { method: 'DELETE' });
}

export interface ProjectListItem { id: string; name: string; updatedAt: string | null }
export async function listProjects(): Promise<ProjectListItem[]> {
  return request('/api/projects');
}

export async function saveProject(state: PersistedEditorState): Promise<void> {
  await request(`/api/projects/${encodeURIComponent(state.project.id)}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(state),
  });
}

export async function loadProject(id: string): Promise<PersistedEditorState> {
  return request(`/api/projects/${encodeURIComponent(id)}`);
}

export async function deleteProject(id: string): Promise<void> {
  await request(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export interface ExportResult { ok: boolean; filename: string; url: string; size: number; duration: number; width: number; height: number; fps: number }
export async function exportProject(project: PersistedEditorState['project']): Promise<ExportResult> {
  return request('/api/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project, settings: project.canvas }) });
}
