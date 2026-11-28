export type ScheduleEvent = {
  id: string; source: 'manual' | 'academic'; kind: 'course' | 'exam'; title: string;
  start: string; end: string; location: string; teacher: string; notes: string; repeat_until: string | null;
};
export type ScheduleData = { events: ScheduleEvent[]; sync: null | { system: string; semester_start: string; updated_at: string; warnings: string[] } };
export type AcademicSystem = 'undergraduate' | 'postgraduate' | 'postgraduate_backup';
declare global {
  interface Window {
    academic?: {
      login: (system: AcademicSystem) => Promise<{ ok?: boolean; error?: string }>;
      sync: (options: { system: AcademicSystem; semester_start?: string }) => Promise<{ data?: ScheduleData; error?: string }>;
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
