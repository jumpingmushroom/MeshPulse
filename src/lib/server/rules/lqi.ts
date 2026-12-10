import { baselineOf } from '../trends/history';
import { hourStart } from '../trends/rollup';
import { issueKey, type Finding, type RuleContext } from './types';

const H = 3_600_000;
const ACTION = 'Move the device closer to a router or add a router nearby';

/** Mean of the hourly LQI averages over the last `hours` hours; `n` = hours with data (avg is NaN when 0). */
export function window(ctx: RuleContext, ieee: string, hours: number): { avg: number; n: number } {
	const from = hourStart(ctx.now) - hours * H;
	const avgs = (ctx.history.hourly.get(ieee) ?? []).filter((r) => r.hour >= from && r.lqiAvg !== null).map((r) => r.lqiAvg!);
	return { avg: avgs.reduce((a, b) => a + b, 0) / avgs.length, n: avgs.length };
}

const show = (n: number) => (Number.isNaN(n) ? 'unknown' : Math.round(n));

/**
 * Both rules open on the long window (weak 24 h, degrading 48 h), but not while the recent half already meets the stop
 * condition (that would resolve and reopen in a loop). Once open the recent half decides, falling back to the long window;
 * no data in it stops it (device.offline covers silent devices).
 */
function fires(open: boolean, day: { avg: number; n: number }, recent: { avg: number; n: number }, minHours: number,
	raises: (avg: number) => boolean, clears: (avg: number, isRecent: boolean) => boolean): boolean {
	if (!open) return day.n >= minHours && raises(day.avg) && !(recent.n > 0 && clears(recent.avg, true));
	const judge = recent.n > 0 ? recent : day;
	return judge.n > 0 && !clears(judge.avg, judge === recent);
}

export function lqiWeak(ctx: RuleContext): Finding[] {
	const s = ctx.settings;
	const out: Finding[] = [];
	for (const d of ctx.state.devices.values()) {
		if (d.type === 'Coordinator') continue;
		const day = window(ctx, d.ieee, 24);
		const recent = window(ctx, d.ieee, 12);
		if (!fires(ctx.open.has(issueKey('lqi.weak', d.ieee)), day, recent, s.lqiMinHours,
			(avg) => avg < s.lqiWeak, (avg) => avg > s.lqiWeakClear)) continue;
		out.push({
			rule: 'lqi.weak',
			ieee: d.ieee,
			severity: 'warning', // never critical: Z-Stack edge devices often report very low LQI while working
			summary: `Weak link to ${d.friendlyName} (LQI ${show(day.avg)})`,
			action: ACTION,
			evidence: { avg: day.avg, hours: day.n, avg12h: recent.avg, hours12h: recent.n, threshold: s.lqiWeak, clearAbove: s.lqiWeakClear }
		});
	}
	return out;
}

const SIGMAS = 3; // a drop must also exceed 3x the device's usual day-to-day spread
const MESH_MIN = 5; // devices needed before a mesh-wide shift is discounted

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

export function lqiDegrading(ctx: RuleContext): Finding[] {
	const s = ctx.settings;
	const out: Finding[] = [];
	const weak = new Set(lqiWeak(ctx).map((f) => f.ieee)); // one problem, one issue: lqi.weak covers it
	// judged on 48 h (recovery on the last 24 h): a day-long dip is normal LQI noise on most meshes
	const devs = [...ctx.state.devices.values()].flatMap((d) => {
		const b = baselineOf(ctx.history, d.ieee, 'lqi_mean');
		if (d.type === 'Coordinator' || !b) return [];
		return [{ d, b, long: window(ctx, d.ieee, 48), recent: window(ctx, d.ieee, 24) }];
	});
	// the whole mesh drifting down together (interference, a coordinator change) is not one device degrading
	const shift = (k: 'long' | 'recent') => {
		const r = devs.filter((x) => x.b.days >= s.baselineMinDays && x[k].n > 0).map((x) => x[k].avg / x.b.value);
		return r.length >= MESH_MIN ? Math.min(1, median(r)) : 1;
	};
	const meshLong = shift('long');
	const meshRecent = shift('recent');
	for (const { d, b, long, recent } of devs) {
		const open = ctx.open.has(issueKey('lqi.degrading', d.ieee));
		if (!open && (b.days < s.baselineMinDays || weak.has(d.ieee) || ctx.open.has(issueKey('lqi.weak', d.ieee)))) continue;
		const sd = baselineOf(ctx.history, d.ieee, 'lqi_stddev')?.value ?? 0;
		const norm = b.value * meshLong;
		if (!fires(open, long, recent, s.lqiMinHours,
			(avg) => avg < norm * (1 - s.lqiDegradePct / 100) && avg < norm - SIGMAS * sd,
			(avg, isRecent) => avg >= b.value * (isRecent ? meshRecent : meshLong) * (1 - s.lqiRecoverPct / 100))) continue;
		out.push({
			rule: 'lqi.degrading',
			ieee: d.ieee,
			severity: 'warning',
			summary: `Link to ${d.friendlyName} degrading (LQI ${show(long.avg)}, normally ${show(b.value)})`,
			action: ACTION,
			evidence: { avg: long.avg, hours: long.n, avg24h: recent.avg, hours24h: recent.n, baseline: b.value, baselineDays: b.days,
				baselineSd: sd, meshShift: meshLong, degradePct: s.lqiDegradePct, recoverPct: s.lqiRecoverPct }
		});
	}
	return out;
}
