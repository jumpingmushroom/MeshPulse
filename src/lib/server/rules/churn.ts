import { issueKey, openFor, restartGuard, type EventRow, type Finding, type RuleContext } from './types';

const MIN = 60_000;
const H = 60 * MIN;

/** Non-guarded events of `kinds`, ascending. */
export const live = (ctx: RuleContext, kinds: string[]): EventRow[] => {
	const guarded = restartGuard(ctx);
	return ctx.events.filter((e) => kinds.includes(e.kind) && e.ieee !== null && !guarded(e.ts));
};

const byDevice = (evs: EventRow[]) => {
	const m = new Map<string, EventRow[]>();
	for (const e of evs) m.set(e.ieee!, [...(m.get(e.ieee!) ?? []), e]);
	return m;
};

/** One device's announces and address changes, with the second announce of a rejoin dropped. */
export function onePerRejoin(evs: EventRow[]): EventRow[] {
	// one rejoin often sends two announces about 20 s apart: count it once
	let prevAnnounce = -Infinity;
	return evs.filter((e) => {
		if (e.kind !== 'device_announce') return true;
		const keep = e.ts - prevAnnounce >= MIN;
		prevAnnounce = e.ts;
		return keep;
	});
}

/** Announces, or summed address changes, in `evs` since `since`. */
export const countRejoins = (evs: EventRow[], since: number, kind: string) =>
	evs.filter((e) => e.ts >= since && e.kind === kind).reduce((n, e) => n + (kind === 'address_changed' ? Number(e.detail.delta) || 1 : 1), 0);

/** Rejoins in `evs` (already `onePerRejoin`) since `since`: a rejoin with a new address shows as both an announce and an address change, so it counts once. */
export const rejoinCount = (evs: EventRow[], since: number) =>
	Math.max(countRejoins(evs, since, 'device_announce'), countRejoins(evs, since, 'address_changed'));

/**
 * Announces in a network-wide wave (some netChurnWindowMin window holding them has netChurnDevices+ devices announcing),
 * and the most devices seen in one such window.
 */
export function waves(ctx: RuleContext): { events: Set<EventRow>; peak: number } {
	const { settings: s } = ctx;
	const evs = live(ctx, ['device_announce']);
	const events = new Set<EventRow>();
	let peak = 0;
	for (let i = 0; i < evs.length; i++) {
		const win = evs.slice(i).filter((e) => e.ts <= evs[i].ts + s.netChurnWindowMin * MIN);
		const n = new Set(win.map((e) => e.ieee)).size;
		if (n < s.netChurnDevices) continue;
		peak = Math.max(peak, n);
		for (const e of win) events.add(e);
	}
	return { events, peak };
}

export function rejoinChurn(ctx: RuleContext): Finding[] {
	const { now, settings: s } = ctx;
	const out: Finding[] = [];
	const wave = waves(ctx).events;
	// a network-wide wave (a power cut, routers restarting) is network.churn's one issue: its announces do not count per device
	const own = live(ctx, ['device_announce', 'address_changed']).filter((e) => !wave.has(e) &&
		!(e.kind === 'address_changed' && [...wave].some((w) => w.ieee === e.ieee && Math.abs(w.ts - e.ts) <= s.netChurnWindowMin * MIN)));
	for (const [ieee, all] of byDevice(own)) {
		const d = ctx.state.devices.get(ieee);
		if (!d) continue;
		const evs = onePerRejoin(all);
		const count = (since: number, kind: string) => countRejoins(evs, since, kind);
		const since = now - s.churnWindowH * H;
		const announces = count(since, 'device_announce');
		const addressChanges = count(since, 'address_changed');
		const last24h = rejoinCount(evs, now - 24 * H);
		const bad = ctx.open.has(issueKey('device.rejoin_churn', ieee))
			? evs.at(-1)!.ts >= now - s.churnClearH * H
			: announces >= s.churnAnnounce || addressChanges >= s.churnAddrChanges;
		if (!bad) continue;
		const quietH = Math.floor((now - evs.at(-1)!.ts) / H);
		out.push({
			rule: 'device.rejoin_churn',
			ieee,
			severity: last24h >= s.churnCritical ? 'critical' : 'warning',
			// one sentence that always leads with the 24 h count (it sets the severity); then the recent count, or how long it has
			// been quiet while held open through churnClearH, so reminders and the summary read the same from one run to the next
			summary: `${d.friendlyName} rejoined the network ${last24h} ${last24h === 1 ? 'time' : 'times'} in 24 h, ` + (announces >= s.churnAnnounce || addressChanges >= s.churnAddrChanges
				? `${Math.max(announces, addressChanges)} in the last ${s.churnWindowH} h`
				: quietH ? `quiet for ${quietH} h` : 'quiet for under 1 h'),
			action: "Check the device's power and its nearest router",
			// holding: open only through churnClearH of quiet, not rejoining now (a resolving incident drops it silently)
			evidence: { announces, addressChanges, windowH: s.churnWindowH, last24h, holding: !(announces >= s.churnAnnounce || addressChanges >= s.churnAddrChanges) }
		});
	}
	return out;
}

export function deviceLeave(ctx: RuleContext): Finding[] {
	const out: Finding[] = [];
	const h = ctx.health;
	// a leave_count_up is stamped at the health sample, up to one sample interval after the leave
	const slack = h.length >= 2 ? h[h.length - 1].ts - h[h.length - 2].ts : 0;
	const leaves = byDevice(live(ctx, ['device_leave', 'leave_count_up']));
	for (const ieee of new Set([...leaves.keys(), ...openFor(ctx, 'device.leave')])) {
		const d = ctx.state.devices.get(ieee);
		if (!d) continue;
		const evs = leaves.get(ieee);
		const leftAt = evs ? Math.max(...evs.map((e) => (e.kind === 'leave_count_up' ? e.ts - slack : e.ts))) : null;
		// no leave in 24 h (open issue aged out): any sign of life in the window came after it
		const since = leftAt ?? ctx.now - 24 * H;
		const back = (d.lastSeenAt ?? 0) > since ||
			ctx.events.some((e) => e.ieee === ieee && (e.kind === 'device_announce' || e.kind === 'device_joined') && e.ts > since);
		if (back) continue;
		out.push({
			rule: 'device.leave',
			ieee,
			severity: 'warning',
			summary: `${d.friendlyName} left the network`,
			action: 'Re-pair the device if it does not come back',
			evidence: { leftAt }
		});
	}
	return out;
}

export function networkChurn(ctx: RuleContext): Finding[] {
	const { now, settings: s } = ctx;
	const evs = live(ctx, ['device_announce']);
	const recent = [...new Set(evs.filter((e) => e.ts >= now - s.netChurnWindowMin * MIN).map((e) => e.ieee!))];
	const bad = ctx.open.has(issueKey('network.churn', null))
		? evs.some((e) => e.ts >= now - s.netChurnQuietH * H)
		: recent.length >= s.netChurnDevices;
	if (!bad) return [];
	// held open after the wave: report the wave's size, not the (now few) recent devices
	const count = Math.max(recent.length, waves(ctx).peak);
	return [{
		rule: 'network.churn',
		ieee: null,
		severity: 'warning',
		summary: `${count} devices rejoined the network within ${s.netChurnWindowMin} min`,
		action: 'Check for a power cut or a router that restarted near these devices',
		evidence: { devices: count, windowMin: s.netChurnWindowMin, names: recent.slice(0, 10).map((i) => ctx.state.devices.get(i)?.friendlyName ?? i) }
	}];
}

export function interviewFailed(ctx: RuleContext): Finding[] {
	const out: Finding[] = [];
	// not restart-guarded: a failed interview is a real problem whenever it happens
	const evs = ctx.events.filter((e) => e.kind === 'device_interview' && e.ieee !== null && (e.detail.status === 'failed' || e.detail.status === 'successful'));
	const byIeee = byDevice(evs);
	// an open issue whose failure aged out of 24 h holds while the device is known: a success after it would have resolved it
	for (const ieee of new Set([...byIeee.keys(), ...openFor(ctx, 'device.interview_failed')])) {
		const last = byIeee.get(ieee)?.at(-1);
		if (last ? last.detail.status !== 'failed' : !ctx.state.devices.has(ieee)) continue;
		const name = ctx.state.devices.get(ieee)?.friendlyName ?? (typeof last?.detail.friendly_name === 'string' ? last.detail.friendly_name : ieee);
		out.push({
			rule: 'device.interview_failed',
			ieee,
			severity: 'warning',
			summary: `${name} could not be interviewed`,
			action: 'Re-pair the device or check its compatibility',
			evidence: { failedAt: last?.ts ?? null }
		});
	}
	return out;
}
