import { and, eq, gte, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import type { Db } from '../db/index';
import { forecastDaysLeft } from './forecast';
import { baselines, devices, events, healthScores, samples, samplesHourly } from '../db/schema';
import { networkScore } from '../../score';
import { getSettings } from '../settings';
import type { AppState, Severity } from '../types';

const H = 3_600_000;
const D = 24 * H;

export const hourStart = (ts: number) => ts - (ts % H);

/** Rolls complete hours in [hourStart(now) - 48 h, hourStart(now)) into samples_hourly; idempotent. */
export function rollupHours(db: Db, state: AppState, now: number): void {
	const to = hourStart(now);
	const from = to - 48 * H;
	const rows = new Map<string, typeof samplesHourly.$inferInsert>();
	const row = (ieee: string, hour: number) => {
		const k = `${ieee}|${hour}`;
		if (!rows.has(k)) rows.set(k, { ieee, hour, msgCount: 0 });
		return rows.get(k)!;
	};
	const hourExpr = sql<number>`${samples.ts} - (${samples.ts} % ${H})`;
	const agg = db.select({
		ieee: samples.ieee, hour: hourExpr,
		lqiMin: sql<number | null>`min(${samples.lqi})`, lqiAvg: sql<number | null>`avg(${samples.lqi})`,
		lqiMax: sql<number | null>`max(${samples.lqi})`, batteryMin: sql<number | null>`min(${samples.battery})`,
		voltageMin: sql<number | null>`min(${samples.voltage})`
	}).from(samples).where(and(gte(samples.ts, from), lt(samples.ts, to))).groupBy(samples.ieee, hourExpr).all();
	for (const { ieee, hour, ...a } of agg) Object.assign(row(ieee, hour), a);

	const drained: string[] = [];
	const counted = new Set<string>();
	for (const [k, n] of state.msgCounts) {
		const [ieee, h] = [k.slice(0, k.lastIndexOf('|')), Number(k.slice(k.lastIndexOf('|') + 1))];
		if (h < from || h >= to) continue;
		row(ieee, h).msgCount = n;
		counted.add(`${ieee}|${h}`);
	}
	// the minute counters hold the last hour only: its busiest minute per device
	const peaks = new Set<string>();
	for (const ieee of state.devices.keys()) {
		const n = state.minutes.peak(ieee, to - H, to);
		if (n === 0) continue;
		row(ieee, to - H).msgPeak = n;
		peaks.add(`${ieee}|${to - H}`);
	}
	// counters outside the window can never be rolled up; drop them
	for (const k of state.msgCounts.keys()) if (Number(k.slice(k.lastIndexOf('|') + 1)) < to) drained.push(k);
	db.transaction((tx) => {
		for (const r of rows.values()) {
			const { ieee, hour, msgCount, msgPeak, ...set } = r;
			// a counter is added to the stored count (a restart can split an hour); no counter leaves it untouched
			const count = counted.has(`${ieee}|${hour}`) ? { msgCount: sql`${samplesHourly.msgCount} + ${msgCount}` } : {};
			const peak = peaks.has(`${ieee}|${hour}`) ? { msgPeak: sql`max(coalesce(${samplesHourly.msgPeak}, 0), ${msgPeak})` } : {};
			tx.insert(samplesHourly).values(r).onConflictDoUpdate({ target: [samplesHourly.ieee, samplesHourly.hour], set: { ...set, ...count, ...peak } }).run();
		}
	});
	for (const k of drained) state.msgCounts.delete(k);
}

/** Per-device LQI baseline and the network route-error rate over [now - 8 d, now - 24 h). */
export function computeBaselines(db: Db, now: number): void {
	const from = now - 8 * D;
	const to = now - D;
	const hourly = db.select().from(samplesHourly).where(and(gte(samplesHourly.hour, from), lt(samplesHourly.hour, to))).all();
	const evs = db.select({ ts: events.ts, kind: events.kind }).from(events).where(and(gte(events.ts, from), lt(events.ts, to))).all();

	const out: (typeof baselines.$inferInsert)[] = [];
	// days = whole days of hours with data, so a short history is not counted as several calendar days
	const by = new Map<string, number[]>();
	const perDay = new Map<string, Map<number, number[]>>();
	for (const r of hourly) {
		if (r.lqiAvg === null) continue;
		by.set(r.ieee, [...(by.get(r.ieee) ?? []), r.lqiAvg]);
		const d = perDay.get(r.ieee) ?? new Map<number, number[]>();
		const k = Math.floor((r.hour - from) / D);
		d.set(k, [...(d.get(k) ?? []), r.lqiAvg]);
		perDay.set(r.ieee, d);
	}
	const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
	for (const [ieee, avgs] of by) {
		const days = Math.floor(avgs.length / 24);
		const mean = avg(avgs);
		// lqi_stddev: spread of the 24 h means (days with 12+ hours), the scale lqi.degrading judges a 24-48 h average on
		const daily = [...perDay.get(ieee)!.values()].filter((h) => h.length >= 12).map(avg);
		const sd = daily.length ? Math.sqrt(daily.reduce((a, b) => a + (b - mean) ** 2, 0) / daily.length) : 0;
		out.push({ ieee, metric: 'lqi_mean', value: mean, days, computedAt: now },
			{ ieee, metric: 'lqi_stddev', value: sd, days, computedAt: now });
	}
	// hours the monitor was collecting; route errors were only parsed since then, so events do not count
	const netHours = new Set(hourly.map((r) => r.hour)).size;
	const netDays = Math.floor(netHours / 24);
	const errors = evs.filter((e) => e.kind === 'route_error').length;
	out.push({ ieee: '', metric: 'route_errors_hourly', value: netHours ? errors / netHours : 0, days: netDays, computedAt: now });
	const counts = new Map<string, number[]>();
	// a 0 count is a lost counter (restart), not a quiet hour: it must not pull the baseline down
	for (const r of hourly) if (r.msgCount > 0) counts.set(r.ieee, [...(counts.get(r.ieee) ?? []), r.msgCount]);
	let netPerMin = 0;
	for (const [ieee, c] of counts) {
		const perMin = c.reduce((a, b) => a + b, 0) / c.length / 60;
		netPerMin += perMin;
		out.push({ ieee, metric: 'msg_per_min', value: perMin, days: Math.floor(c.length / 24), computedAt: now });
	}
	out.push({ ieee: '', metric: 'msg_per_min', value: netPerMin, days: netDays, computedAt: now });
	// a device's usual busiest minute: bursty devices (mmwave presence) run far above their mean while a room is in use
	const peaks = new Map<string, number[]>();
	for (const r of hourly) if (r.msgPeak) peaks.set(r.ieee, [...(peaks.get(r.ieee) ?? []), r.msgPeak]);
	for (const [ieee, p] of peaks) {
		p.sort((a, b) => a - b);
		out.push({ ieee, metric: 'msg_peak_per_min', value: p[Math.floor(0.99 * (p.length - 1))], days: Math.floor(p.length / 24), computedAt: now });
	}

	// for device.offline: the longest gap between stored readings in 7 days (event-driven devices are quiet for hours)
	const lastTs = new Map<string, number>(), maxGap = new Map<string, number>(), firstTs = new Map<string, number>();
	for (const r of db.select({ ieee: samples.ieee, ts: samples.ts }).from(samples).where(gte(samples.ts, now - 7 * D)).orderBy(samples.ieee, samples.ts).all()) {
		const prev = lastTs.get(r.ieee);
		if (prev === undefined) firstTs.set(r.ieee, r.ts);
		else maxGap.set(r.ieee, Math.max(maxGap.get(r.ieee) ?? 0, r.ts - prev));
		lastTs.set(r.ieee, r.ts);
	}
	for (const [ieee, value] of maxGap) out.push({ ieee, metric: 'max_gap_7d', value, days: Math.floor((lastTs.get(ieee)! - firstTs.get(ieee)!) / D), computedAt: now });

	const { stale, staleDrop, forecasts } = batteryForecasts(db, now);
	out.push(...forecasts);

	db.transaction((tx) => {
		if (stale.length) tx.delete(baselines).where(and(eq(baselines.metric, 'battery_days_left'), inArray(baselines.ieee, stale))).run();
		if (staleDrop.length) tx.delete(baselines).where(and(eq(baselines.metric, 'battery_drop'), inArray(baselines.ieee, staleDrop))).run();
		for (const b of out) {
			tx.insert(baselines).values(b).onConflictDoUpdate({ target: [baselines.ieee, baselines.metric], set: { value: b.value, days: b.days, computedAt: b.computedAt } }).run();
		}
	});
}

/** Days until each battery device hits the target, fitted on the last 30 days since its latest battery swap. */
function batteryForecasts(db: Db, now: number) {
	const s = getSettings(db);
	const all = db.select({ ieee: devices.ieee, tags: devices.tags, powerSource: devices.powerSource }).from(devices).where(sql`${devices.removedAt} is null`).all();
	const rechargeable = new Set(all.filter((r) => r.tags?.rechargeable).map((r) => r.ieee));
	const swaps = new Map<string, number>();
	for (const e of db.select({ ieee: events.ieee, ts: events.ts }).from(events).where(and(eq(events.kind, 'battery_swap'), gte(events.ts, now - 30 * D))).orderBy(events.ts).all())
		if (e.ieee) swaps.set(e.ieee, e.ts);
	const pts = new Map<string, { t: number; battery: number }[]>();
	const reports = new Map<string, number[]>();
	for (const r of db.select().from(samplesHourly).where(and(gte(samplesHourly.hour, now - 30 * D), isNotNull(samplesHourly.batteryMin))).orderBy(samplesHourly.hour).all()) {
		(reports.get(r.ieee) ?? reports.set(r.ieee, []).get(r.ieee)!).push(r.hour);
		if (r.hour <= (swaps.get(r.ieee) ?? -Infinity)) continue;
		pts.set(r.ieee, [...(pts.get(r.ieee) ?? []), { t: r.hour, battery: r.batteryMin! }]);
	}
	// some devices report no power source: count those by their battery reports
	const ieees = all.filter((r) => r.powerSource === 'Battery' || (r.powerSource === null && reports.has(r.ieee))).map((r) => r.ieee);
	const forecasts: (typeof baselines.$inferInsert)[] = [];
	for (const ieee of ieees) {
		// for battery.stale; not deleted when reports age out of 30 days, so a device that stopped stays stale
		const hours = reports.get(ieee) ?? [];
		if (hours.length >= 2) {
			const gaps = hours.slice(1).map((h, i) => (h - hours[i]) / H).sort((a, b) => a - b);
			const days = Math.floor((hours[hours.length - 1] - hours[0]) / D);
			forecasts.push({ ieee, metric: 'battery_report_gap_h', value: gaps[Math.floor(gaps.length / 2)], days, computedAt: now },
				{ ieee, metric: 'battery_last_report', value: hours[hours.length - 1], days, computedAt: now });
		}
		const p = pts.get(ieee) ?? [];
		// no forecast for rechargeables (the flat NiMH curve fits as barely draining); battery.dropping covers them
		const value = rechargeable.has(ieee) ? null : forecastDaysLeft(p, now, s.forecastTargetPct, s.forecastMinDays);
		if (value !== null) forecasts.push({ ieee, metric: 'battery_days_left', value, days: Math.floor((p[p.length - 1].t - p[0].t) / D), computedAt: now });
		// for battery.dropping: points lost since the battery went in (the peak since the last swap)
		if (p.length >= 2) forecasts.push({ ieee, metric: 'battery_drop', value: Math.max(...p.map((x) => x.battery)) - p[p.length - 1].battery,
			days: Math.floor((p[p.length - 1].t - p[0].t) / D), computedAt: now });
	}
	// everything without a fresh forecast (also devices no longer battery powered) loses its row
	const staleOf = (metric: 'battery_days_left' | 'battery_drop') => {
		const have = new Set(forecasts.filter((f) => f.metric === metric).map((f) => f.ieee));
		return db.select({ ieee: baselines.ieee }).from(baselines).where(eq(baselines.metric, metric)).all().map((r) => r.ieee).filter((i) => !have.has(i));
	};
	return { stale: staleOf('battery_days_left'), staleDrop: staleOf('battery_drop'), forecasts };
}

/** One network score row per hour; the first call in an hour wins. */
export function recordScore(db: Db, open: Parameters<typeof networkScore>[0], devices: number, now: number): void {
	db.insert(healthScores).values({ ts: hourStart(now), score: networkScore(open, devices).score }).onConflictDoNothing().run();
}

/** Network messages per minute for the last 24 complete hours: hourly msgCount summed over devices, / 60. */
export function networkMsgPerMin(db: Db, now: number): { t: number; v: number }[] {
	const to = hourStart(now);
	return db.select({ t: samplesHourly.hour, n: sql<number>`sum(${samplesHourly.msgCount})` }).from(samplesHourly)
		.where(and(gte(samplesHourly.hour, to - 24 * H), lt(samplesHourly.hour, to))).groupBy(samplesHourly.hour).orderBy(samplesHourly.hour).all()
		.map((r) => ({ t: r.t, v: r.n / 60 }));
}
