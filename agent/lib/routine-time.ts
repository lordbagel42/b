/// <reference lib="esnext.temporal" />
import type { ScheduleExpression } from "eve/schedules";

// Eve accepts five numeric fields, ranges, lists and steps (Sunday = 0).
function field(spec: string, first: number, last: number) {
  const values = new Set<number>();
  for (const item of spec.split(",")) {
    const [range, stride = "1"] = item.split("/");
    const step = Number(stride);
    const [start, end] = range === "*" ? [first, last] : range.split("-").map(Number);
    if (!Number.isInteger(step) || step < 1) throw Error("Invalid cron step");
    for (let i = start; i <= (end ?? (item.includes("/") ? last : start)) && i <= last; i += step) values.add(i);
  }
  return [...values].sort((a, b) => a - b);
}

// Provider reads don't include nextAt. Estimate the next wall time, before jitter.
export function nextLocal(expression: ScheduleExpression, now = Date.now()) {
  const zone = expression.timezone || "UTC";
  const format = (time: Temporal.ZonedDateTime) => time.toString({ smallestUnit: "minute" });
  if (expression.type === "single") {
    const time = Temporal.PlainDateTime.from(expression.at).toZonedDateTime(zone);
    return time.epochMilliseconds > now ? format(time) : null;
  }
  const [m, h, d, mo, w] = expression.cron.trim().split(/\s+/);
  const minutes = field(m, 0, 59),
    hours = field(h, 0, 23);
  const days = field(d, 1, 31),
    months = field(mo, 1, 12),
    weekdays = field(w, 0, 6);
  let day = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone).toPlainDate();
  // Eight years covers leap day even across a non-leap century.
  for (let i = 0; i <= 366 * 8; i++, day = day.add({ days: 1 })) {
    if (!months.includes(day.month) || !days.includes(day.day) || !weekdays.includes(day.dayOfWeek % 7)) continue;
    for (const hour of hours)
      for (const minute of minutes) {
        const time = day.toZonedDateTime({ timeZone: zone, plainTime: { hour, minute } });
        if (time.hour === hour && time.minute === minute && time.epochMilliseconds > now) return format(time);
      }
  }
  return null;
}
