import { OUTCOMES, combatOutcome, opposed, damageResult, specialTable } from "../combat-rules.mjs";
import { ask, select, number, injuryFields, addCondition } from "../apps/recovery.mjs";
import { headFor, commit } from "../recovery-service.mjs";
import { counterStands } from "../wound-journal.mjs";
import { edition } from "../settings.mjs";
import { SYSTEM_ID } from "../constants.mjs";
import { escapeHTML } from "../display.mjs";
import { actionErrorText, isActiveGM } from "../wound-service.mjs";
import { attackKinds } from "../weapon-kinds.mjs";
import { stackNamedTerms } from "../rolls.mjs";
import { describeTarget } from "../roll-target.mjs";
import {
	defaultRollMode, evaluateRoll, messageModeOption, normalizeRollMode, renderTermsHTML, renderFloorHTML, rollModeOptions
} from "../ability-rolls.mjs";

const weapons = actor => actor.items.filter(i => i.type === "weapon");
const choices = actor => Object.fromEntries(weapons(actor).map(i => [i.id,i.name]));
const card = msg => msg?.flags?.maelstrom?.exchange;
const owner = (actor,user) => user?.isGM || (user && actor.testUserPermission(user,"OWNER"));
/*
 * A card's author can delete it, conceal it or rewrite its roll after seeing the
 * result, and the server allows it. So the active GM keeps its own record of each
 * card as it was posted, in a world setting that players cannot write, and a card
 * that no longer matches is withdrawn. Nothing here trusts the card as it is now.
 */
const LEDGER = "exchangeLedger", LEDGER_SIZE = 300;
let ledger;
// Only the active GM writes, so only its working copy can be ahead of the setting.
const records = () => ledger ?? game.settings.get(SYSTEM_ID,LEDGER) ?? {};
const print = message => JSON.stringify([card(message),message.author?.id,!!message.blind,message.whisper ?? [],
	(message.rolls ?? []).map(roll => roll.total)]);
let ledgerWrite = Promise.resolve();
function note(id, entry) { noteAll([[id,entry]]); }
/** Record several cards with one write. An absent entry forgets the card. */
function noteAll(entries) {
	const all = {...records()};
	for (const [id,entry] of entries) {
		delete all[id];
		if (entry) all[id] = entry;
	}
	ledger = Object.fromEntries(Object.entries(all).slice(-LEDGER_SIZE));
	const value = ledger;
	ledgerWrite = ledgerWrite.then(() => game.settings.set(SYSTEM_ID,LEDGER,value))
		.catch(error => console.error("Maelstrom | Could not record a combat card", error))
		// The working copy only covers a write that is still on its way.
		.then(() => { if (ledger === value) ledger = undefined; });
}
/** An attack deleted, altered or posted again by a player cannot be defended or resolved. */
function requireIntact(message) {
	if (records()[message.id]?.withdrawn) throw new Error(game.i18n.localize("MAELSTROM.combat.staleAttack"));
}
/** Whether the defence first rolled for this attack was withdrawn: only a GM rolls it again. */
function defenceWithdrawn(message, target) {
	return !!Object.values(records()).find(({card:def,author}) => def.stage === "defence" && def.parent === message.id
		&& def.actor === target.uuid && def.replaces === undefined && owner(target,game.users.get(author)))?.withdrawn;
}

// Follow-ups inherit the exact recipients, even if the active GM list changes.
export async function postRoll(roll, data, mode, parent) {
	if (!parent?.whisper?.length) return roll.toMessage(data,messageModeOption(mode));
	const prepared = await roll.toMessage(data,{...messageModeOption(mode),create:false});
	prepared.whisper = [...parent.whisper];
	prepared.blind = !!parent.blind;
	return ChatMessage.create(prepared);
}

function modeFor(message) {
	if (!message.whisper?.length) return "public";
	if (message.blind) return "blind";
	return message.whisper.every(id => id === message.author?.id) ? "self" : "gm";
}

// Cards and receipts store outcome ids. These supply only the displayed words.
const outcomeText = outcome => game.i18n.localize("MAELSTROM.roll.outcome." + outcome);
const resultText = result => game.i18n.localize("MAELSTROM.combatResult." + result);

function specialText({ result, category, page, roll, gap }) {
	return [resultText(result), game.i18n.localize("MAELSTROM.special." + category),
		game.i18n.format("MAELSTROM.special.page", { page }), game.i18n.format("MAELSTROM.special.roll", { roll }),
		gap ? game.i18n.localize("MAELSTROM.special.gap") : ""].filter(Boolean).join(" · ");
}

function targetNumber(actor, attribute, weapon, defending, situation) {
	if (!Number.isFinite(actor.system.attributes[attribute]?.current)) throw new Error(game.i18n.localize("MAELSTROM.combat.checkTheSelectedAttribute"));
	const { base, modifiers } = describeTarget(actor, attribute, [
		{ label: weapon?.name, value: defending ? weapon?.system.ds : weapon?.system.as },
		{ label: game.i18n.localize("MAELSTROM.check.term.situation"), value: situation }
	]);
	return stackNamedTerms(base, modifiers);
}

async function check(actor, attribute, weapon, situation, title, flags, mode, automatic = false, parent) {
	if (!Number.isInteger(situation) || Math.abs(situation) > 1000) throw new Error(game.i18n.localize("MAELSTROM.combat.invalidCheckRequestAFreshRoll"));
	const target = targetNumber(actor,attribute,weapon,flags.stage === "defence",situation);
	const roll = await evaluateRoll(new Roll("1d100"),mode);
	const outcome = automatic ? "criticalfail" : combatOutcome(roll.total,target.total,edition());
	const result = flags.stage === "defence" ? opposed(card(parent).outcome,outcome) :
		flags.free ? opposed(outcome,"fail") : "";
	const verdict = [automatic ? game.i18n.localize("MAELSTROM.combat.unconscious") : "", outcomeText(outcome)].filter(Boolean).join(" · ");
	const flavor = `<h3>${escapeHTML(title)}</h3>${renderTermsHTML(target)}${renderFloorHTML(target)}<p>${escapeHTML(game.i18n.format("MAELSTROM.roll.outcome.attribute.value.modified", { value: target.total }))}</p><strong>${escapeHTML(verdict)}</strong>`
		+ (result ? `<p>${escapeHTML(game.i18n.format("MAELSTROM.combat.resultLine", { result: resultText(result) }))}</p>` : "");
	return postRoll(roll,{speaker:ChatMessage.getSpeaker({actor}),flavor,
		flags:{maelstrom:{exchange:{...flags,outcome,situation,threshold:target.total,edition:edition()}}}},mode,parent);
}

function binding(message) {
	const f = card(message);
	if (!message?.isContentVisible || f?.stage !== "attack" || f.edition !== edition()) throw new Error(game.i18n.localize("MAELSTROM.combat.attackUnavailableOrEditionChanged"));
	const source = fromUuidSync(f.source);
	const token = fromUuidSync(f.token);
	const target = token?.actor;
	const weapon = source?.items?.get(f.weapon);
	if (typeof f.free !== "boolean" || typeof f.missile !== "boolean" || !OUTCOMES.includes(f.outcome)
		|| !f.source || !f.token || !source || source.documentName !== "Actor" || token?.documentName !== "Token" || !target || target.uuid !== f.target
		|| !owner(source,message.author) || weapon?.type !== "weapon" || weapon.system.damage !== f.formula
		|| !Object.hasOwn(attackKinds(edition()),f.kind)) throw new Error(game.i18n.localize("MAELSTROM.combat.staleAttack"));
	return {source,target,weapon,f};
}

export async function attack(actor, item, counter = null) {
	if (!actor.isOwner || item?.type !== "weapon" || item.parent?.uuid !== actor.uuid) return;
	const targets = [...game.user.targets];
	const token = counter?.token ?? targets[0]?.document;
	if ((!counter && targets.length !== 1) || token?.actor?.type !== "character" || token.actor.uuid === actor.uuid)
		throw new Error(game.i18n.localize("MAELSTROM.combat.targetOneOtherCharacterToken"));
	const types = attackKinds(edition());
	const modes = Object.fromEntries(rollModeOptions().map(({id,label}) =>
		[id, id === normalizeRollMode("self") ? game.i18n.localize("MAELSTROM.combat.selfOnlyPractice") : game.i18n.localize(label)]));
	const skill = item.system.attributes.attack;
	const data = await ask(counter ? game.i18n.localize("MAELSTROM.combat.freeAttackNoSpecialOptions") : game.i18n.localize("MAELSTROM.combat.attack"),
		`<strong>${escapeHTML(item.name)} → ${escapeHTML(token.name)}</strong>`
		+ (actor.system.isDead || actor.system.isUnconscious || actor.system.encounter?.stun ? "<b>" + escapeHTML(game.i18n.localize("MAELSTROM.combat.incapacitated")) + "</b>" : "")
		+ select("kind",game.i18n.localize("MAELSTROM.combat.weaponType"),{"":game.i18n.localize("MAELSTROM.combat.chooseAType"),...types},item.system.kind)
		+ select("route",game.i18n.localize("MAELSTROM.combat.fumbleTable"),{hand:game.i18n.localize("MAELSTROM.combat.handThrown"),missile:game.i18n.localize("MAELSTROM.combat.missile")},skill==="missile"?"missile":"hand")
		+ number("situation",game.i18n.localize("MAELSTROM.combat.situationalModifier"),0,-1000,1000)
		+ (counter ? "" : select("mode",game.i18n.localize("MAELSTROM.combat.visibility"),modes,defaultRollMode())), game.i18n.localize("MAELSTROM.combat.rollAttack"));
	if (!data) return;
	if (!data.kind || !Object.hasOwn(types,data.kind)) throw new Error(game.i18n.localize("MAELSTROM.combat.chooseAWeaponType"));
	const mode = normalizeRollMode(counter?.mode ?? data.mode, "");
	if (!mode) return;
	return check(actor,skill,item,+data.situation,item.name + " → " + token.name,{
		stage:mode === normalizeRollMode("self") && !counter ? "practice" : "attack",source:actor.uuid,token:token.uuid,target:token.actor.uuid,
		weapon:item.id,formula:item.system.damage,kind:data.kind,missile:data.route==="missile",free:!!counter,origin:counter?.parent.id ?? ""
	},mode,false,counter?.parent);
}

// Two clients can open the prompt concurrently. Only the first matching
// reply in chat order is eligible, even when both posted before broadcast.
function selectedDefence(message,target) {
	let selected;
	const gmOnly = defenceWithdrawn(message,target), known = records();
	for (const reply of game.messages.values()) {
		const def = card(reply);
		// A defence withdrawn after it was rolled is not rolled again by its player.
		if ((gmOnly && !reply.author?.isGM) || known[reply.id]?.withdrawn) continue;
		if (def?.stage !== "defence" || def.parent !== message.id || def.actor !== target.uuid
			|| def.edition !== edition() || !owner(target,reply.author) || !reply.isContentVisible
			|| message.blind !== reply.blind || JSON.stringify(message.whisper) !== JSON.stringify(reply.whisper)) continue;
		// Only a GM can supersede the selected roll. A second replacement
		// racing the first refers to the old ID and cannot win.
		// The roll a GM replacement named may be the one that was withdrawn.
		if (def.replaces === undefined || (gmOnly && !selected)) selected ??= reply;
		else if (selected && reply.author.isGM && def.replaces === selected.id) selected = reply;
	}
	return selected;
}

function requireSelection(message, target, expected) {
	if (selectedDefence(message, target)?.id !== expected?.id) throw new Error(game.i18n.localize("MAELSTROM.combat.alreadyDefended"));
}

async function defend(message, stale) {
	const {target,f} = binding(message);
	if (!target.isOwner || f.free) return;
	requireIntact(message);
	requireSelection(message,target,stale);
	if ((stale || defenceWithdrawn(message,target)) && !game.user.isGM) return;
	const data = await ask(stale ? game.i18n.format("MAELSTROM.combat.replaceDefenceFor", { name: target.name })
		: game.i18n.format("MAELSTROM.combat.defendFor", { name: target.name }),select("weapon",game.i18n.localize("MAELSTROM.combat.weaponOrShield"),{"":game.i18n.localize("MAELSTROM.combat.noWeapon"),...choices(target)},"")
		+ number("situation",game.i18n.localize("MAELSTROM.combat.defenceModifierIncludingAnySplit"),0,-1000,1000),game.i18n.localize("MAELSTROM.combat.rollDefence"));
	if (!data) return;
	const item = target.items.get(data.weapon);
	const attr = item?.system.attributes.defence ?? "defence";
	const reply = {stage:"defence",parent:message.id,weapon:item?.id ?? "",actor:target.uuid};
	binding(message);
	requireSelection(message,target,stale);
	if (stale) {
		if (!game.user.isGM || headFor(target).history.events.has("attack:"+message.id)) return;
		verifyCheck(message,binding(message).source,false);
		let stillStale = false;
		try { verifyCheck(stale,target,true); }
		catch { stillStale = true; }
		if (!stillStale) throw new Error(game.i18n.localize("MAELSTROM.combat.alreadyDefended"));
		reply.replaces = stale.id;
	}
	await check(target,attr,item,+data.situation,game.i18n.format("MAELSTROM.combat.defenceAgainst", { name: message.speaker.alias ?? game.i18n.localize("MAELSTROM.combat.anAttack") }),
		reply,modeFor(message),target.system.isUnconscious || target.system.isDead,message);
}

async function dice(actor, formula, title, mode, parent) {
	const roll = await evaluateRoll(new Roll(formula,actor.getRollData()),mode);
	await postRoll(roll,{speaker:ChatMessage.getSpeaker({actor}),flavor:escapeHTML(title)},mode,parent);
	return roll.total;
}

function verifyCheck(message, actor, defending) {
	const f = card(message);
	const item = f.weapon ? actor.items.get(f.weapon) : null;
	const roll = message.rolls?.[0];
	if (message.rolls?.length !== 1 || !/^1d100$/i.test(roll?.formula) || !Number.isInteger(roll.total)
		|| roll.total < 1 || roll.total > 100 || !Number.isInteger(f.situation) || Math.abs(f.situation) > 1000
		|| (f.weapon && item?.type !== "weapon") || (defending && f.actor !== actor.uuid)
		|| (f.free && !message.author?.isGM)) throw new Error(game.i18n.localize("MAELSTROM.combat.invalidCheckRequestAFreshRoll"));
	const attribute = defending ? item?.system.attributes.defence ?? "defence" : item.system.attributes.attack;
	const target = targetNumber(actor,attribute,item,defending,f.situation);
	const automatic = defending && (actor.system.isUnconscious || actor.system.isDead);
	const outcome = automatic ? "criticalfail" : combatOutcome(roll.total,target.total,edition());
	if (outcome !== f.outcome || f.threshold !== target.total) throw new Error(game.i18n.localize("MAELSTROM.combat.staleRoll"));
	return `<p>${escapeHTML(item?.name ?? game.i18n.localize("MAELSTROM.combat.unarmed"))} · ${escapeHTML(game.i18n.format("MAELSTROM.combat.rollAgainst", { roll: roll.total, target: target.total }))}</p>${renderTermsHTML(target)}`;
}

/** The record a counterattack depends on: the parent attack, in the history of the character it hit. */
const parentOf = (message, source) => ({actor:source.uuid,event:"attack:"+card(message).origin,counter:message.id});

/**
 * A counterattack counts only while the exchange that granted it still stands.
 * That is read from the wound history, never from the parent card, which its
 * author can delete or alter. The GM's commit checks the same record again.
 */
function requireParent(message, source) {
	if (!counterStands(headFor(source),parentOf(message,source)))
		throw new Error(game.i18n.localize("MAELSTROM.combat.counterNotConfirmed"));
}

async function resolve(message, reply) {
	if (!game.user.isGM) return;
	const {source,target,weapon,f} = binding(message);
	requireIntact(message);
	// A counter is posted before the parent is committed. Only the card
	// selected by the winning parent receipt can resolve, even across GMs.
	if (f.free) requireParent(message,source);
	const requires = f.free ? parentOf(message,source) : undefined;
	const def = card(reply);
	const ensureCurrent = () => {
		if (binding(message).target.uuid !== target.uuid) throw new Error(game.i18n.localize("MAELSTROM.combat.targetChanged"));
		verifyCheck(message,source,false);
		requireIntact(message);
		if (f.free) requireParent(message,source);
		else {
			requireSelection(message,target,reply);
			verifyCheck(reply,target,true);
		}
	};
	// The two characters have separate histories, so an undo can still land
	// while this result is being written. Tell the GM rather than hide it.
	const checkParentAfter = () => {
		if (!f.free) return;
		try { requireParent(message,source); }
		catch {
			ui.notifications.warn(game.i18n.format("MAELSTROM.combat.counterParentUndone", { name: escapeHTML(target.name) }),{permanent:true});
		}
	};
	if (!f.free) requireSelection(message,target,reply);
	if (!f.free && (!reply?.isContentVisible || def?.stage !== "defence" || def.parent !== message.id || !owner(target,reply.author)
		|| def.edition !== edition())) throw new Error(game.i18n.localize("MAELSTROM.combat.invalidDefence"));
	if (reply && (message.blind !== reply.blind || JSON.stringify(message.whisper) !== JSON.stringify(reply.whisper)))
		throw new Error(game.i18n.localize("MAELSTROM.combat.rollVisibilityChangedRequestAFreshDefence"));
	const mode = modeFor(message);
	const head = headFor(target);
	if (head.history.events.has("attack:"+message.id)) throw new Error(game.i18n.localize("MAELSTROM.combat.thisAttackIsAlreadyRecorded"));
	let rolls = verifyCheck(message,source,false);
	if (f.free) rolls += game.i18n.localize("MAELSTROM.combat.freeAttack");
	else {
		try { rolls += verifyCheck(reply,target,true); }
		catch (error) {
			if (await ask(game.i18n.localize("MAELSTROM.combat.replaceDefence"), escapeHTML(error.message),
				game.i18n.localize("MAELSTROM.combat.rollDefence"))) return defend(message,reply);
			return;
		}
	}
	const result = opposed(f.outcome,f.free ? "fail" : def.outcome);
	const summary = rolls + `${escapeHTML(source.name)} · ${escapeHTML(weapon.name)} (${escapeHTML(attackKinds(edition())[f.kind])}, ${escapeHTML(f.missile ? game.i18n.localize("MAELSTROM.combat.missile") : game.i18n.localize("MAELSTROM.combat.handThrown"))}) → ${escapeHTML(target.name)}<p>${escapeHTML(game.i18n.format("MAELSTROM.combat.outcomeAgainst", { attack: outcomeText(f.outcome), defence: outcomeText(f.free ? "fail" : def.outcome) }))} → <b>${escapeHTML(resultText(result))}</b></p>`;
	if (!await ask(game.i18n.localize("MAELSTROM.combat.refereeReview"),summary + game.i18n.localize("MAELSTROM.combat.checkActorsModifiersAndRollsBeforeProceeding"), game.i18n.localize("MAELSTROM.combat.resolve"))) return;
	let note = "";
	if (["critical","serious","fumble","free-fumble"].includes(result)) {
		const roll = await dice(source,"1d100",game.i18n.format("MAELSTROM.combat.specialResult", { result: resultText(result) }),mode,message);
		note = specialText(specialTable(result,f.kind,f.missile,edition(),roll));
	}
	if (["miss","bonus","free","fumble","free-fumble"].includes(result)) {
		const free = result.startsWith("free");
		const movement = free && f.missile && edition() === 2;
		const tokens = source.getActiveTokens(false,true).filter(t => t.actor?.uuid === source.uuid);
		const data = await ask(game.i18n.localize("MAELSTROM.combat.combatResult"),summary + escapeHTML(note) +
			(result === "bonus" ? game.i18n.localize("MAELSTROM.combat.defenderBonus") : "")
			+ (movement ? game.i18n.localize("MAELSTROM.combat.defenderMayMoveHalfSpeed") : free ? select("counter",game.i18n.localize("MAELSTROM.combat.optionalFreeAttack"),{"":game.i18n.localize("MAELSTROM.combat.decline"),...choices(target)},"")
			+ select("token",game.i18n.localize("MAELSTROM.combat.counterattackTarget"),Object.fromEntries(tokens.map(t => [t.uuid,t.name]))) : "")
			+ (note ? "<p>" + escapeHTML(game.i18n.localize("MAELSTROM.combat.resolveFumble")) + "</p>" : ""),game.i18n.localize("MAELSTROM.combat.acknowledge"));
		if (!data) return;
		binding(message);
		let extra = {};
		if (data.counter && free && !movement) {
			const token = tokens.find(t => t.uuid === data.token);
			if (!token) throw new Error(game.i18n.localize("MAELSTROM.combat.noAttackerToken"));
			const counter = await attack(target,target.items.get(data.counter),{token,mode,parent:message});
			if (!counter?.id) return;
			extra = {counter:counter.id};
			binding(message);
		}
		ensureCurrent();
		await commit(target,head,head.state,game.i18n.format("MAELSTROM.combat.attackLabel", { result: [resultText(result), note].filter(Boolean).join(" · ") }),"attack:"+message.id,extra,requires);
		checkParentAfter();
		return;
	}
	const data = await ask(game.i18n.localize("MAELSTROM.combat.damage"),summary + escapeHTML(note) +
		`<label>${escapeHTML(game.i18n.localize("MAELSTROM.combat.damageFormula"))}<input name="formula" required value="${escapeHTML(weapon.system.damage)}"></label>`
		+ number("armour",game.i18n.localize("MAELSTROM.combat.armourRating"),target.system.armour.ar ?? 0),game.i18n.localize("MAELSTROM.combat.rollDamage"));
	if (!data) return;
	binding(message);
	const rolled = await dice(source,data.formula,weapon.name+" · "+resultText(result),mode,message);
	const outcome = damageResult(result,rolled,+data.armour,f.kind,edition());
	if (await applyHit(target,head,message,outcome,note,undefined,ensureCurrent,requires)) checkParentAfter();
}

export async function correct(actor,head,last) {
	const message = game.messages.get(last.root);
	const {source,target,f} = binding(message);
	if (target.uuid !== actor.uuid) throw new Error(game.i18n.localize("MAELSTROM.combat.originalTargetUnavailable"));
	// A corrected counterattack is recorded again, so its parent attack must still stand.
	const standing = f.free ? () => requireParent(message,source) : undefined;
	standing?.();
	return applyHit(actor,head,message,{damage:0,bleed:0,stun:0},"",last.revision,standing,f.free ? parentOf(message,source) : undefined);
}

async function applyHit(target,head,message,outcome,note,undo,ensureCurrent,requires) {
	const data = await ask(undo ? game.i18n.localize("MAELSTROM.combat.correctAttack") : game.i18n.format("MAELSTROM.combat.applyTo", { name: target.name }),
		number("damage",game.i18n.localize("MAELSTROM.combat.newWoundAfterArmour"),outcome.damage)
		+ number("bleed",game.i18n.localize("MAELSTROM.combat.additionalBloodLossPerRound"),outcome.bleed)
		+ number("stun",game.i18n.localize("MAELSTROM.combat.stunRounds"),outcome.stun)
		+ '<label><input type="checkbox" name="dead">' + escapeHTML(game.i18n.localize("MAELSTROM.combat.fatalResult")) + "</label>" + injuryFields(target,note),game.i18n.localize("MAELSTROM.combat.confirm"));
	if (!data) return;
	if (binding(message).target.uuid !== target.uuid) throw new Error(game.i18n.localize("MAELSTROM.combat.targetChanged"));
	const next = structuredClone(head.state);
	const e = next.encounter ??= {};
	if (+data.damage) {
		const slot = next.wounds.findIndex((v,i) => i < 10 && (v === null || v <= 0));
		if (slot < 0) throw new Error(game.i18n.format("MAELSTROM.combat.trackFull", { damage: data.damage }));
		next.wounds[slot] = +data.damage;
	}
	next.bloodloss = (next.bloodloss ?? 0) + +data.bleed;
	e.stun = Math.max(e.stun || 0,+data.stun);
	if (data.dead) e.dead = true;
	addCondition(e,data);
	const key = undo ? "correction:"+message.id+":"+undo : "attack:"+message.id;
	ensureCurrent?.();
	await commit(target,head,next,game.i18n.format("MAELSTROM.combat.attackDamageLabel", { damage: data.damage }),key,{},requires);
	return true;
}

export function renderExchange(message,html) {
	const f = card(message);
	if (!message.isContentVisible || !["attack","defence"].includes(f?.stage)) return;
	const original = f.stage === "attack" ? message : game.messages.get(f.parent);
	if (!original?.isContentVisible) return;
	const resolving = f.stage === "defence" || f.free;
	if (resolving && !game.user.isGM) return;
	try {
		const {target} = binding(original);
		requireIntact(original);
		if (!target.isOwner || (!resolving && !game.user.isGM && defenceWithdrawn(original,target))) return;
		const first = selectedDefence(original,target);
		if (!resolving && first) return;
		if (f.stage === "defence" && first?.id !== message.id) return;
	} catch { return; }
	const button = document.createElement("button");
	button.type = "button";
	button.textContent = resolving ? game.i18n.localize("MAELSTROM.combat.resolveAttack") : game.i18n.localize("MAELSTROM.combat.defend");
	button.addEventListener("click",async () => {
		button.disabled = true;
		try {
			if (resolving) await resolve(original,message);
			else await defend(original);
		} catch (error) { if (!error.notified) ui.notifications.warn(actionErrorText(error)); }
		finally { button.disabled = false; }
	});
	html.append(button);
}

const exchangeCard = message => ["attack","defence"].includes(card(message)?.stage);
// A copy: core merges later changes into the live flags.
const entryFor = message => ({card:structuredClone(card(message)),author:message.author?.id,print:print(message)});

function withdraw(id, known, key, user) {
	note(id,{...known,withdrawn:true});
	const attack = known.card.stage === "attack" ? known.card : records()[known.card.parent]?.card;
	ui.notifications.warn(game.i18n.format("MAELSTROM.combat.cardWithdrawn." + key, {
		user: escapeHTML(user?.name ?? ""), name: escapeHTML(fromUuidSync(attack?.target ?? known.card.actor ?? "")?.name ?? "")
	}),{permanent:true});
}

/** The active GM records each exchange card as it is posted. */
export function recordExchange(message, userId) {
	if (!isActiveGM() || !exchangeCard(message)) return;
	const known = records()[message.id], user = game.users.get(userId);
	// An ID seen before is a card deleted and posted again, perhaps with another roll.
	if (known && !user?.isGM) withdraw(message.id,known,"attack",user);
	else note(message.id,entryFor(message));
}

/** A recorded card was changed, or deleted when `changes` is absent. */
export function watchExchange(message, changes, userId) {
	const known = isActiveGM() ? records()[message.id] : null;
	if (!known) return;
	const user = game.users.get(userId);
	// A GM's own change or deletion is deliberate, and becomes the record.
	if (user?.isGM) return note(message.id,!changes ? null : known.withdrawn ? known : entryFor(message));
	if (known.withdrawn || (changes && print(message) === known.print)) return;
	withdraw(message.id,known,known.card.stage === "defence" ? "defence" : changes ? "attack" : "attackDeleted",user);
}

/** Cards deleted or changed while no GM was connected are found when one returns. */
export function auditExchanges() {
	if (!isActiveGM()) return;
	const known = records(), changed = [];
	for (const [id,entry] of Object.entries(known)) {
		const message = game.messages.get(id);
		if (!entry.withdrawn && !(message && print(message) === entry.print)) changed.push([id,{...entry,withdrawn:true}]);
	}
	const count = changed.length;
	// Cards posted with no GM connected. Only recent ones: an old card that was dropped is not learnt again.
	const recent = Array.from(game.messages.values()).filter(exchangeCard).slice(-LEDGER_SIZE);
	changed.push(...recent.filter(message => !known[message.id]).map(message => [message.id,entryFor(message)]));
	if (changed.length) noteAll(changed);
	if (count) ui.notifications.warn(game.i18n.format("MAELSTROM.combat.cardWithdrawn.offline",{count}),{permanent:true});
}

// Every client redraws the cards a withdrawal affects, so a Defend button is not left behind.
const redrawn = new Set();
export function ledgerChanged(value) {
	for (const [id,known] of Object.entries(value ?? {})) {
		if (!known.withdrawn || redrawn.has(id)) continue;
		redrawn.add(id);
		for (const message of [game.messages.get(id),game.messages.get(known.card.parent)]) if (message) ui.chat?.updateMessage?.(message);
	}
}
