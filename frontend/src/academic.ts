import { api, ApiError } from './api';
import type { ScheduleData, SyncOptions } from './schedule-data';

export async function syncAcademic(options: SyncOptions, live = false) {
  if (!live) {
    try { return await api<ScheduleData>('/api/schedule/sync-saved', 'POST', options, 90_000); }
    catch (error) { if (!(error instanceof ApiError) || error.status !== 401) throw error; }
  }
  if (!window.academic) return api<ScheduleData>('/api/schedule/sync-session', 'POST', options, 90_000);
  const result = await window.academic.sync(options);
  if (result.error || !result.data) throw new ApiError(result.error || '同步失败。', result.status || 502);
  return result.data;
}

async function openAcademicService(system: SyncOptions['system']) {
  const result = window.academic ? await window.academic.login(system)
    : await api<{ error?: string }>('/api/schedule/login', 'POST', { system }, 60_000);
  if (result.error) throw new ApiError(result.error, 502);
}

export async function loginAcademic(system: SyncOptions['system']) {
  try {
    await openAcademicService(system);
    return system;
  } catch (error) {
    if (system !== 'postgraduate' || !(error instanceof ApiError) || error.status !== 502) throw error;
    await openAcademicService('postgraduate_backup');
    return 'postgraduate_backup' as const;
  }
}

export async function logoutAcademic() {
  const result = window.academic ? await window.academic.logout()
    : await api<{ error?: string }>('/api/schedule/logout', 'POST', {}, 60_000);
  if (result.error) throw new Error(result.error);
}
