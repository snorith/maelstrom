import { readWoundJournal, legacyTokenWoundOverrides } from "../wound-journal.mjs";
import { woundStatus } from "../wound-service.mjs";
import { woundRequestId } from "../wound-ids.mjs";
import { canonical, healDays } from "../encounter.mjs";
import { advanceRound, canRest, healingInterval } from "../combat-rules.mjs";

export const combatText = key => game.i18n.localize(key);
export const esc = value => foundry.utils.escapeHTML(String(value));
export const edition = () => game.settings.get("maelstrom","characterSheet");
export const number = (name, title, value = 0, min = 0, max = 10000) =>
	`<label>${esc(title)}<input type="number" step="1" required name="${name}" value="${esc(value)}" min="${min}" max="${max}"></label>`;
export const select = (name, title, choices, current) =>
	`<label>${esc(title)}<select name="${name}">${Object.entries(choices).map(([v,t]) =>
		`<option value="${esc(v)}" ${v === current ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>`;

export async function ask(title, content, label = combatText("MAELSTROM.combat.continue")) {
	return foundry.applications.api.DialogV2.wait({
		window: { title }, content: '<div class="flexcol" style="gap:8px">' + content + '</div>',
		rejectClose: false, buttons: [
			{ action: "continue", label, callback: (_,button) => {
				const invalidNumber = Array.from(button.form.querySelectorAll('input[type="number"]'))
					.some(input => !Number.isSafeInteger(input.valueAsNumber));
				if (invalidNumber || !button.form.checkValidity()) {
					ui.notifications.warn(combatText("MAELSTROM.combat.invalidOrMissingFieldNoChangesApplied"));
					return false;
				}
				return Object.fromEntries(new FormData(button.form));
			} },
			{ action: "cancel", label: combatText("MAELSTROM.combat.cancel"), type:"button", callback: () => false }
		]
	});
}

export function headFor(actor) {
	return readWoundJournal(Array.from(actor.items, item => item._source ?? item), actor.uuid,
		actor.system._source.wounds, legacyTokenWoundOverrides(actor));
}

export async function commit(actor, head, after, label, event = "edit:" + woundRequestId(), extra = {}) {
	if (!game.user.isGM || woundStatus(actor) !== "ready") throw new Error(combatText("MAELSTROM.combat.checkGmConnectionAndPendingWoundRequests"));
	const operation = { type:"encounter", event, revision:head.history.last?.revision ?? 0,
		before:head.state, after:canonical(after), label, ...extra };
	await actor.applyWoundOperation(operation);
}

function profile(state) {
	return state.wounds.slice(0,10).map(n => n || "–").join(" / ") + " + " + (state.wounds[10] || 0);
}

function journal(head) {
	return Array.from(head.requests.values()).reverse().map(entry =>
		`<p>#${entry.revision} · ${esc(entry.request.operation.label ?? entry.request.operation.type)}
		${entry.error ? " (rejected)" : ""}<br>${profile(entry.state)}</p>`).join("") || "No local revisions";
}

export function injuryFields(actor, suggestion = "") {
	return `<label>Injury or effect<input name="note" maxlength="240" value="${esc(suggestion)}"></label>`
		+ select("attribute",combatText("MAELSTROM.combat.appliesTo"),Object.fromEntries(["all", ...Object.keys(actor.system.attributes)].map(k => [k,k])))
		+ number("modifier",combatText("MAELSTROM.combat.rollModifier"),0,-1000,1000) + number("rounds",combatText("MAELSTROM.combat.roundBoundariesUntilExpiry0UntilTreated"));
}

export function addCondition(e, data) {
	if (!data.note?.trim()) return;
	(e.conditions ??= []).push({label:data.note.trim(), attribute:data.attribute, modifier:+data.modifier, rounds:+data.rounds});
}

async function injuries(actor, head, next, e) {
	const conditions = e.conditions ?? [];
	const slots = Object.fromEntries(next.wounds.slice(0,10).flatMap((n,i) => n > 0 ?
		[[String(i), "Wound " + (i+1) + (e.excluded?.includes(i) ? " (excluded)" : "")]] : []));
	const data = await ask(combatText("MAELSTROM.combat.injuriesAndTreatment"), injuryFields(actor)
		+ select("remove",combatText("MAELSTROM.combat.treatRemove"),{"": "Keep existing effects", ...Object.fromEntries(conditions.map((c,i) => [i,c.label]))},"")
		+ select("slot",combatText("MAELSTROM.combat.toggleHealingExclusion"),{"":"No change", ...slots},"")
		+ number("stun",combatText("MAELSTROM.combat.roundBoundariesUntilStunEnds"),e.stun ?? 0)
		+ number("bandage",combatText("MAELSTROM.combat.roundsLeftToBandage"),e.bandage ?? 0,0,2)
		+ select("status",combatText("MAELSTROM.combat.override"), {normal:combatText("MAELSTROM.combat.useWoundTotal"),down:combatText("MAELSTROM.combat.unconscious"),dead:combatText("MAELSTROM.combat.dead")},e.dead?"dead":e.down?"down":"normal"), combatText("MAELSTROM.combat.save"));
	if (!data) return;
	if (data.remove !== "") conditions.splice(+data.remove,1);
	addCondition(e,data);
	if (data.slot !== "") {
		const indices = new Set(e.excluded);
		if (!indices.delete(+data.slot)) indices.add(+data.slot);
		e.excluded = [...indices].sort((a,b)=>a-b);
	}
	e.stun = +data.stun;
	e.bandage = +data.bandage;
	e.down = data.status === "down";
	e.dead = data.status === "dead";
	return commit(actor,head,next,combatText("MAELSTROM.combat.injuryTreatment"));
}

export async function manage(actor, action) {
	if (!game.user.isGM) return;
	const head = headFor(actor);
	const last = head.history.last;
	const next = structuredClone(head.state);
	const e = next.encounter ??= {};
	if (action === "history") return ask(combatText("MAELSTROM.combat.localWoundHistory"),journal(head),combatText("MAELSTROM.combat.close"));
	if (action === "injury") return injuries(actor,head,next,e);
	if (action === "undo") {
		if (!last || last.kind === "undo") throw new Error(combatText("MAELSTROM.combat.noEligibleRevision"));
		if (await ask("Undo revision " + last.revision, "Restore wounds and conditions to " + profile(last.before) + "?", combatText("MAELSTROM.combat.restore")))
			return commit(actor,head,last.before,"Undo #" + last.revision,"undo:" + last.revision);
	}
	if (action === "correction") {
		if (last?.kind !== "undo" || !last.root) throw new Error(combatText("MAELSTROM.combat.undoTheAttackFirstAnInterveningSuccessful"));
		return game.maelstrom.correct(actor,head,last);
	}
	if (action === "bandage") {
		if (!(next.bloodloss > 0) || e.bandage) throw new Error(combatText("MAELSTROM.combat.requiresAnUntreatedBleedAndNoBandage"));
		const data = await ask(combatText("MAELSTROM.combat.bandageOneBleedingWound"),select("training",combatText("MAELSTROM.combat.treatment"),{
			trained:edition() === 2 ? combatText("MAELSTROM.combat.medicineOrSurgery") : combatText("MAELSTROM.combat.medicine"), untrained:combatText("MAELSTROM.combat.untrained")
		}) + (edition() === 3 ? '<label><input type="checkbox" name="save">Untrained saving throw passed</label>' : ""));
		if (!data) return;
		if (edition() === 3 && data.training === "untrained" && !data.save) throw new Error(combatText("MAELSTROM.combat.resolveTheRequiredSavingThrowFirst"));
		e.bandage = data.training === "trained" ? 1 : 2;
		return commit(actor,head,next,combatText("MAELSTROM.combat.bandageStarted"));
	}
	if (action === "downtime") {
		if (!canRest(next) || actor.system.isDead) throw new Error(combatText("MAELSTROM.combat.resolveBleedingRoundEffectsAndDeathBefore"));
		const data = await ask(combatText("MAELSTROM.combat.downtime"),number("days",combatText("MAELSTROM.combat.elapsedDays"),1,1,3660)
			+ '<label><input type="checkbox" name="rest" checked>Resting</label><label><input type="checkbox" name="care">Daily qualified care</label>');
		if (!data) return;
		const interval = healingInterval(edition(),!!data.rest,!!data.care);
		const days = +data.days;
		if (days < interval) throw new Error("No complete interval. Carry forward " + days + " days.");
		const after = healDays(head.state,days,interval);
		if (JSON.stringify(after) === JSON.stringify(head.state)) return ui.notifications.info(combatText("MAELSTROM.combat.noHealing"));
		if (await ask(combatText("MAELSTROM.combat.confirmRecovery"),`${profile(head.state)} → ${profile(after)}<p>One point per ${interval} day(s). Carry forward ${days%interval} day(s) manually.</p>`,combatText("MAELSTROM.combat.heal")))
			return commit(actor,head,after,"Recovery over " + days + " days","rest:" + woundRequestId(),{days,interval});
	}
	if (action === "round") {
		const combat = game.combat;
		if (!(combat?.round > 1)) throw new Error(combatText("MAELSTROM.combat.noCompletedRound"));
		const data = await ask(combatText("MAELSTROM.combat.processMissedRound"),number("round",combatText("MAELSTROM.combat.completedRound"),combat.round-1,1,combat.round-1)
			+ combatText("MAELSTROM.combat.appliesToTheCurrentWoundProfileCheck"));
		if (data && +data.round < combat.round && +data.round > 0) return tick(actor,combat.id,+data.round);
	}
}

export async function tick(actor, combatId, round) {
	if (woundStatus(actor) !== "ready") throw new Error(combatText("MAELSTROM.combat.checkPendingWoundRequests"));
	const head = headFor(actor);
	const event = "round:" + combatId + ":" + round;
	if (head.history.events.has(event)) return;
	const after = canonical(advanceRound(head.state));
	if (JSON.stringify(after) === JSON.stringify(head.state)) return;
	await commit(actor,head,after,"Completed round " + round,event);
}

let queue = Promise.resolve();
export function trackRounds(combat, changes) {
	if (!game.settings.get("maelstrom","autoRounds") || game.users.activeGM?.id !== game.user.id
		|| !Object.hasOwn(changes,"round")) return;
	const previous = combat.previous?.round;
	if (changes.round > 1 && !(previous > 0)) return ui.notifications.warn(combatText("MAELSTROM.combat.missingRoundHistoryReviewMissedRounds"),{permanent:true});
	if (!(previous > 0 && changes.round > previous)) return;
	if (changes.round !== previous + 1) return ui.notifications.warn(combatText("MAELSTROM.combat.roundJumpReviewEachAffectedActorAnd"),{permanent:true});
	const actors = new Map();
	for (const c of combat.combatants) if (c.actor?.type === "character") actors.set(c.actor.uuid,c.actor);
	queue = queue.then(async () => {
		for (const actor of actors.values()) {
			try {
				if (game.users.activeGM?.id !== game.user.id) throw new Error(combatText("MAELSTROM.combat.gmChanged"));
				await tick(actor,combat.id,previous);
			} catch (error) {
				ui.notifications.warn(esc(actor.name) + " round " + previous + ": check history and retry missed round. " + esc(error.message),{permanent:true});
			}
		}
	});
	return queue;
}

// The item creation broadcast reaches each owner, including players who
// did not initiate the change. Never expose private wounds in public chat.
export function notifyStatus(item) {
	const entry = item.flags?.maelstrom?.woundJournal;
	const actor = item.parent;
	if (!actor?.isOwner || !entry || entry.error || entry.scope !== actor.uuid) return;
	const before = entry.baseline ?? actor.items.find(i => {
		const prior = i.flags?.maelstrom?.woundJournal;
		return prior?.scope === entry.scope && prior.revision === entry.revision - 1;
	})?.flags.maelstrom.woundJournal.state;
	if (!before) return;
	const end = actor.system.attributes.endurance.current;
	const status = state => {
		const n = state.wounds.reduce((a,b)=>a+b,0);
		if (state.encounter?.dead || n > end + 20) return "dead";
		if (state.encounter?.down || n > end) return "unconscious";
	};
	const current = status(entry.state);
	if (current && current !== status(before)) ui.notifications.warn(esc(actor.name) + " is " + current + ".");
}
