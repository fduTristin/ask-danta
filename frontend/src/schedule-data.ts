export type ScheduleEvent = {
  id: string; source: 'manual' | 'academic'; kind: 'course' | 'exam'; title: string;
  start: string; end: string; location: string; teacher: string; notes: string; repeat_until: string | null;
};
export type ScheduleData = { events: ScheduleEvent[]; sync: null | { system: string; semester_start: string; updated_at: string; warnings: string[]; remembered?: boolean } };
export type SyncOptions = { system: AcademicSystem; semester_start?: string; remember_login?: boolean };
export type AcademicSystem = 'undergraduate' | 'postgraduate' | 'postgraduate_backup';
declare global {
  interface Window {
    desktop?: { platform: string };
    academic?: {
      login: (system: AcademicSystem) => Promise<{ ok?: boolean; error?: string }>;
      sync: (options: SyncOptions) => Promise<{ data?: ScheduleData; error?: string; status?: number }>;
      logout: () => Promise<{ ok?: boolean; error?: string }>;
    };
  }
}

export function dateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
export function today() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts();
  const value = (name: string) => parts.find(part => part.type === name)!.value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}
export function addDays(value: string, count: number) {
  const date = new Date(value + 'T12:00:00'); date.setDate(date.getDate() + count); return dateKey(date);
}
export function monday(value: string) { return addDays(value, -((new Date(value + 'T12:00:00').getDay() + 6) % 7)); }
// Only imported courses in consecutive teaching slots are combined for display.
export function mergeCourseSlots(events: ScheduleEvent[]) {
  const starts = ['08:00', '08:55', '09:55', '10:50', '11:45', '13:30', '14:25', '15:25', '16:20', '17:15', '18:30', '19:25', '20:20', '21:15', '22:10'];
  const ends = ['08:45', '09:40', '10:40', '11:35', '12:30', '14:15', '15:10', '16:10', '17:05', '18:00', '19:15', '20:10', '21:05', '22:00', '22:55'];
  const result: ScheduleEvent[] = [];
  const lastByCourse = new Map<string, ScheduleEvent>();
  for (const event of [...events].sort((a, b) => a.start.localeCompare(b.start))) {
    const key = JSON.stringify([event.start.slice(0, 10), event.title, event.teacher, event.location, event.notes]);
    const previous = lastByCourse.get(key);
    const slot = previous ? ends.indexOf(previous.end.slice(11, 16)) : -1;
    const gap = previous ? (new Date(event.start).getTime() - new Date(previous.end).getTime()) / 60000 : -1;
    if (event.source === 'academic' && event.kind === 'course' && previous && slot >= 0 && starts[slot + 1] === event.start.slice(11, 16) && gap >= 0 && gap <= 20) {
      previous.end = event.end;
    } else {
      const copy = { ...event };
      result.push(copy);
      if (event.source === 'academic' && event.kind === 'course') lastByCourse.set(key, copy);
    }
  }
  return result;
}

// Each overlap cluster gets its own columns; later events recover the full width.
export function positionEvents(events: ScheduleEvent[]) {
  const result: { event: ScheduleEvent; lane: number; columns: number }[] = [];
  let group: ScheduleEvent[] = [];
  let groupEnd = '';
  function flush() {
    const lanes: string[] = [];
    const positioned = group.map(event => {
      let lane = lanes.findIndex(end => end <= event.start);
      if (lane < 0) lane = lanes.length;
      lanes[lane] = event.end;
      return { event, lane };
    });
    result.push(...positioned.map(item => ({ ...item, columns: lanes.length })));
    group = [];
  }
  for (const event of [...events].sort((a, b) => a.start.localeCompare(b.start))) {
    if (group.length && event.start >= groupEnd) flush();
    groupEnd = group.length ? (event.end > groupEnd ? event.end : groupEnd) : event.end;
    group.push(event);
  }
  flush();
  return result;
}
export function occurrences(events: ScheduleEvent[], from: string, to: string) {
  const result: ScheduleEvent[] = [];
  for (const event of events) {
    let day = event.start.slice(0, 10);
    const duration = new Date(event.end).getTime() - new Date(event.start).getTime();
    for (let week = 0; week < 54; week++) {
      if (day > to || week > 0 && (!event.repeat_until || day > event.repeat_until)) break;
      if (day >= from) {
        const start = day + event.start.slice(10);
        const endDate = new Date(new Date(start).getTime() + duration);
        result.push({ ...event, start, end: dateKey(endDate) + 'T' + endDate.toTimeString().slice(0, 8) });
      }
      if (!event.repeat_until) break;
      day = addDays(day, 7);
    }
  }
  return result.sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
}
