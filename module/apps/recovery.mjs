import { woundRequestId } from "../wound-ids.mjs";
import { canHeal, canonical, healDays } from "../encounter.mjs";
import { canRest, healingInterval } from "../combat-rules.mjs";
import { headFor, commit, tick } from "../recovery-service.mjs";
import { woundRepairPlan, repairWoundJournal } from "../wound-service.mjs";
import { autoRoundsEnabled, edition } from "../settings.mjs";
import { escapeHTML } from "../display.mjs";

export const number = (name, title, value = 0, min = 0, max = 10000) =>
	`<label>${escapeHTML(title)}<input type="number" step="1" required name="${name}" value="${escapeHTML(value)}" min="${min}" max="${max}"></label>`;
export const select = (name, title, choices, current) =>
	`<label>${escapeHTML(title)}<select name="${name}">${Object.entries(choices).map(([v,t]) =>
		`<option value="${escapeHTML(v)}" ${v === current ? "selected" : ""}>${escapeHTML(t)}</option>`).join("")}</select></label>`;

function invalidForm(form) {
	return Array.from(form.querySelectorAll('input[type="number"]')).some(input => !Number.isSafeInteger(input.valueAsNumber))
		|| !form.checkValidity();
}

export async function ask(title, content, label = game.i18n.localize("MAELSTROM.combat.continue")) {
	return foundry.applications.api.DialogV2.wait({
		window: { title }, content: '<div class="flexcol" style="gap:8px">' + content + '</div>',
		rejectClose: false,
		// Core strips maxlength from dialog content, so restore it on the live inputs.
		render: (_, dialog) => {
			// Core closes the dialog after any button callback. Stop an invalid click
			// before it gets there, so the entered values survive.
			const button = dialog.element.querySelector('button[data-action="continue"]');
			button.addEventListener("click", event => {
				if (!invalidForm(button.form)) return;
				event.preventDefault();
				event.stopPropagation();
				ui.notifications.warn(game.i18n.localize("MAELSTROM.combat.invalidOrMissingFieldNoChangesApplied"));
				button.form.reportValidity();
			});
			for (const input of dialog.element.querySelectorAll("input[data-maxlength]")) input.maxLength = Number(input.dataset.maxlength);
		},
		buttons: [
			{ action: "continue", label, callback: (_,button) => {
				if (invalidForm(button.form)) return false;
				return Object.fromEntries(new FormData(button.form));
			} },
			{ action: "cancel", label: game.i18n.localize("MAELSTROM.combat.cancel"), type:"button", callback: () => false }
		]
	});
}

/** With round tracking on, bleeding is already applied: make an extra tick deliberate. */
export async function confirmManualBleed() {
	return !autoRoundsEnabled() || foundry.applications.api.DialogV2.confirm({
		window: { title: game.i18n.localize("MAELSTROM.check.bleed.warning.title") },
		content: `<p>${escapeHTML(game.i18n.localize("MAELSTROM.check.bleed.warning.content"))}</p>`,
		rejectClose: false
	});
}

/** Display name for a condition's target: an attribute, or every roll. */
export function conditionTarget(key) {
	if (key === "all") return game.i18n.localize("MAELSTROM.combat.allRolls");
	const label = `MAELSTROM.attribute.name.${key}`;
	return game.i18n.has(label) ? game.i18n.localize(label) : key;
}

function profile(state) {
	return state.wounds.slice(0,10).map(n => n || "–").join(" / ") + " + " + (state.wounds[10] || 0);
}

function journal(head) {
	return Array.from(head.requests.values()).reverse().map(entry =>
		`<p>#${entry.revision} · ${escapeHTML(entry.request.operation.label ?? game.i18n.localize("MAELSTROM.wounds.operation." + entry.request.operation.type))}
		${entry.error ? escapeHTML(game.i18n.localize("MAELSTROM.combat.rejected")) : ""}<br>${profile(entry.state)}</p>`).join("") || game.i18n.localize("MAELSTROM.combat.noLocalRevisions");
}

export function injuryFields(actor, suggestion = "") {
	return `<label>${escapeHTML(game.i18n.localize("MAELSTROM.combat.injuryOrEffect"))}<input name="note" data-maxlength="240" value="${escapeHTML(suggestion)}"></label>`
		+ select("attribute",game.i18n.localize("MAELSTROM.combat.appliesTo"),Object.fromEntries(["all", ...Object.keys(actor.system.attributes)].map(k => [k,conditionTarget(k)])))
		+ number("modifier",game.i18n.localize("MAELSTROM.combat.rollModifier"),0,-1000,1000) + number("rounds",game.i18n.localize("MAELSTROM.combat.conditionRounds"));
}

export function addCondition(e, data) {
	if (!data.note?.trim()) return;
	(e.conditions ??= []).push({label:data.note.trim(), attribute:data.attribute, modifier:+data.modifier, rounds:+data.rounds});
}

async function injuries(actor, head, next, e) {
	const conditions = e.conditions ?? [];
	const slots = Object.fromEntries(next.wounds.slice(0,10).flatMap((n,i) => n > 0 ?
		[[String(i), e.excluded?.includes(i)
			? game.i18n.format("MAELSTROM.combat.woundSlotExcluded", { slot: i+1 })
			: game.i18n.format("MAELSTROM.combat.woundSlot", { slot: i+1 })]] : []));
	const data = await ask(game.i18n.localize("MAELSTROM.combat.injuriesAndTreatment"), injuryFields(actor)
		+ select("remove",game.i18n.localize("MAELSTROM.combat.treatRemove"),{"": game.i18n.localize("MAELSTROM.combat.keepExistingEffects"), ...Object.fromEntries(conditions.map((c,i) => [i,c.label]))},"")
		+ select("slot",game.i18n.localize("MAELSTROM.combat.toggleHealingExclusion"),{"":game.i18n.localize("MAELSTROM.combat.noChange"), ...slots},"")
		+ number("stun",game.i18n.localize("MAELSTROM.combat.roundBoundariesUntilStunEnds"),e.stun ?? 0)
		+ number("bandage",game.i18n.localize("MAELSTROM.combat.roundsLeftToBandage"),e.bandage ?? 0,0,2)
		+ select("status",game.i18n.localize("MAELSTROM.combat.override"), {normal:game.i18n.localize("MAELSTROM.combat.useWoundTotal"),down:game.i18n.localize("MAELSTROM.combat.unconscious"),dead:game.i18n.localize("MAELSTROM.combat.dead")},e.dead?"dead":e.down?"down":"normal"), game.i18n.localize("MAELSTROM.combat.save"));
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
	// An unchanged save would use up the eligible Undo or Correction.
	if (JSON.stringify(canonical(next)) === JSON.stringify(head.state)) return ui.notifications.info(game.i18n.localize("MAELSTROM.combat.injuryUnchanged"));
	return commit(actor,head,next,game.i18n.localize("MAELSTROM.combat.injuryTreatment"));
}

/** Labels are language keys. One registry supplies both the desk buttons and the GM-only dispatcher. */
export const MANAGE_ACTIONS = {
	history: { icon: "fa-history", label: "MAELSTROM.manage.history", run: (_actor, head) =>
		ask(game.i18n.localize("MAELSTROM.combat.localWoundHistory"), journal(head), game.i18n.localize("MAELSTROM.combat.close")) },
	undo: { icon: "fa-reply", label: "MAELSTROM.manage.undo", run: undo },
	bandage: { icon: "fa-bandage", label: "MAELSTROM.manage.bandage", run: bandage },
	injury: { icon: "fa-notes-medical", label: "MAELSTROM.manage.injury", run: injuries },
	downtime: { icon: "fa-bed", label: "MAELSTROM.manage.downtime", run: downtime },
	round: { icon: "fa-stopwatch", label: "MAELSTROM.manage.round", run: processRound },
	correction: { icon: "fa-wrench", label: "MAELSTROM.manage.correction", run: correction },
	repair: { icon: "fa-screwdriver-wrench", label: "MAELSTROM.manage.repair", run: repair }
};

/** An unreadable history allows only repair; a readable one never offers it. */
export const manageActions = (invalid) => Object.entries(MANAGE_ACTIONS).filter(([action]) => (action === "repair") === invalid);

export async function manage(actor, action) {
	if (!game.user.isGM || !Object.hasOwn(MANAGE_ACTIONS, action)) return;
	if (action === "repair") return repair(actor);
	const head = headFor(actor);
	const next = structuredClone(head.state);
	const encounter = next.encounter ??= {};
	return MANAGE_ACTIONS[action].run(actor, head, next, encounter);
}

async function repair(actor) {
	const { state, uncertain, records, restores } = woundRepairPlan(actor);
	// Putting back a token's copies of its actor's records may be all the repair does.
	const history = state ? game.i18n.localize("MAELSTROM.wounds.journal.repairConfirm") + " " + game.i18n.format("MAELSTROM.combat.restoreTo", { wounds: profile(state) })
		: records.length || !restores ? game.i18n.localize("MAELSTROM.wounds.journal.repairFormer") : "";
	const effect = [restores && game.i18n.localize("MAELSTROM.wounds.journal.repairCopies"), history].filter(Boolean).join(" ");
	const doubt = uncertain ? `<p><strong>${escapeHTML(game.i18n.localize("MAELSTROM.wounds.journal.repairUncertain"))}</strong></p>` : "";
	if (!await ask(game.i18n.localize("MAELSTROM.manage.repair"), `<p>${escapeHTML(effect)}</p>${doubt}`,
		game.i18n.localize("MAELSTROM.manage.repair"))) return;
	if (await repairWoundJournal(actor)) ui.notifications.info(game.i18n.localize("MAELSTROM.wounds.journal.repaired"));
}

async function undo(actor, head) {
	const last = head.history.last;
	if (!last || last.kind === "undo") throw new Error(game.i18n.localize("MAELSTROM.combat.noEligibleRevision"));
	if (await ask(game.i18n.format("MAELSTROM.combat.undoRevision", { revision: last.revision }),
		escapeHTML(game.i18n.format("MAELSTROM.combat.restoreTo", { wounds: profile(last.before) })), game.i18n.localize("MAELSTROM.combat.restore")))
		return commit(actor,head,last.before,game.i18n.format("MAELSTROM.combat.undoLabel", { revision: last.revision }),"undo:" + last.revision);
}

async function correction(actor, head) {
	const last = head.history.last;
	if (last?.kind !== "undo" || !last.root) throw new Error(game.i18n.localize("MAELSTROM.combat.correctionBlocked"));
	return game.maelstrom.correct(actor,head,last);
}

async function bandage(actor, head, next, e) {
	if (!(next.bloodloss > 0) || e.bandage) throw new Error(game.i18n.localize("MAELSTROM.combat.cannotBandage"));
	const data = await ask(game.i18n.localize("MAELSTROM.combat.bandageOneBleedingWound"),select("training",game.i18n.localize("MAELSTROM.combat.treatment"),{
		trained:edition() === 2 ? game.i18n.localize("MAELSTROM.combat.medicineOrSurgery") : game.i18n.localize("MAELSTROM.combat.medicine"), untrained:game.i18n.localize("MAELSTROM.combat.untrained")
	}) + (edition() === 3 ? '<label><input type="checkbox" name="save">' + escapeHTML(game.i18n.localize("MAELSTROM.combat.untrainedSavePassed")) + "</label>" : ""));
	if (!data) return;
	if (edition() === 3 && data.training === "untrained" && !data.save) throw new Error(game.i18n.localize("MAELSTROM.combat.resolveTheRequiredSavingThrowFirst"));
	e.bandage = data.training === "trained" ? 1 : 2;
	return commit(actor,head,next,game.i18n.localize("MAELSTROM.combat.bandageStarted"));
}

async function downtime(actor, head, next) {
	if (!canRest(next) || actor.system.isDead) throw new Error(game.i18n.localize("MAELSTROM.combat.cannotRest"));
	const data = await ask(game.i18n.localize("MAELSTROM.combat.downtime"),number("days",game.i18n.localize("MAELSTROM.combat.elapsedDays"),1,1,3660)
		+ '<label><input type="checkbox" name="rest" checked>' + escapeHTML(game.i18n.localize("MAELSTROM.combat.resting"))
		+ '</label><label><input type="checkbox" name="care">' + escapeHTML(game.i18n.localize("MAELSTROM.combat.dailyCare")) + "</label>");
	if (!data) return;
	const interval = healingInterval(edition(),!!data.rest,!!data.care);
	const days = +data.days;
	if (days < interval) throw new Error(game.i18n.format("MAELSTROM.combat.noCompleteInterval", { days }));
	if (!canHeal(head.state)) return ui.notifications.info(game.i18n.localize("MAELSTROM.combat.noHealing"));
	const after = healDays(head.state,days,interval);
	if (await ask(game.i18n.localize("MAELSTROM.combat.confirmRecovery"),`${profile(head.state)} → ${profile(after)}<p>${escapeHTML(game.i18n.format("MAELSTROM.combat.recoveryDetail", { interval, remainder: days%interval }))}</p>`,game.i18n.localize("MAELSTROM.combat.heal")))
		return commit(actor,head,after,game.i18n.format("MAELSTROM.combat.recoveryLabel", { days }),"rest:" + woundRequestId(),{days,interval});
}

async function processRound(actor) {
	const combats = Array.from(game.combats).filter(combat => combat.round > 1
		&& combat.combatants.some(c => c.actor?.uuid === actor.uuid))
		.sort((a,b) => (b === game.combat) - (a === game.combat));
	if (!combats.length) throw new Error(game.i18n.localize("MAELSTROM.combat.notInCompletedRound"));
	const [first] = combats;
	const choices = Object.fromEntries(combats.map(combat => [combat.id,
		game.i18n.format("MAELSTROM.combat.encounterChoice", { scene: combat.scene?.name ?? "–", round: combat.round })]));
	const data = await ask(game.i18n.localize("MAELSTROM.combat.processMissedRound"),
		(combats.length > 1 ? select("combat",game.i18n.localize("MAELSTROM.combat.encounter"),choices,first.id) : "")
		+ number("round",game.i18n.localize("MAELSTROM.combat.completedRound"),first.round-1,1,Math.max(...combats.map(c => c.round))-1)
		+ game.i18n.localize("MAELSTROM.combat.correctionHint"));
	if (!data) return;
	const combat = combats.find(c => c.id === data.combat) ?? first;
	const round = +data.round;
	if (!(round > 0 && round < combat.round)) throw new Error(game.i18n.localize("MAELSTROM.combat.noCompletedRound"));
	return tick(actor,combat.id,round);
}
