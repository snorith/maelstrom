import { combatOutcome, opposed, conditionModifier, damageResult, specialTable } from "../combat-rules.mjs";
import { combatText, ask, select, number, esc, edition, headFor, commit, injuryFields, addCondition } from "./recovery.mjs";

const kinds = { sharp:"Edged / pointed", blunt:"Blunt", other:"Other" };
const weapons = actor => actor.items.filter(i => i.type === "weapon");
const choices = actor => Object.fromEntries(weapons(actor).map(i => [i.id,i.name]));
const card = msg => msg?.flags?.maelstrom?.exchange;
const owner = (actor,user) => user?.isGM || (user && actor.testUserPermission(user,"OWNER"));
const validMode = m => ["public","gm","blind","self"].includes(m);
const options = mode => game.release.generation >= 14 ? {messageMode:mode} : {rollMode:mode+"roll"};

// Follow-ups inherit the exact recipients, even if the active GM list changes.
export async function postRoll(roll, data, mode, parent) {
	if (!parent?.whisper?.length) return roll.toMessage(data,options(mode));
	const prepared = await roll.toMessage(data,{...options(mode),create:false});
	prepared.whisper = [...parent.whisper];
	prepared.blind = !!parent.blind;
	return ChatMessage.create(prepared);
}

function modeFor(message) {
	if (!message.whisper?.length) return "public";
	if (message.blind) return "blind";
	return message.whisper.every(id => id === message.author?.id) ? "self" : "gm";
}

export function targetNumber(actor, attribute, weapon, situational) {
	const base = actor.system.attributes[attribute]?.current;
	if (!Number.isFinite(base)) throw new Error(combatText("MAELSTROM.combat.checkTheSelectedAttribute"));
	const armour = ["attack","missile","defence","speed","agility"].includes(attribute) ? actor.system.armour.penalty || 0 : 0;
	const effects = conditionModifier(actor.system.encounter,attribute,edition());
	return { total:Math.max(0,base + armour + effects + weapon + situational),
		detail:`${attribute} ${base}, armour ${armour}, equipment ${weapon}, conditions ${effects}, situation ${situational}` };
}

async function check(actor, attribute, modifier, situation, title, flags, mode, automatic = false, parent) {
	if (!Number.isInteger(situation) || Math.abs(situation) > 1000) throw new Error(combatText("MAELSTROM.combat.invalidCheckRequestAFreshRoll"));
	const target = targetNumber(actor,attribute,modifier || 0,situation);
	const roll = await new Roll("1d100").evaluate({allowInteractive:mode !== "blind"});
	const outcome = automatic ? "criticalfail" : combatOutcome(roll.total,target.total,edition());
	const result = flags.stage === "defence" ? opposed(card(parent).outcome,outcome) :
		flags.free ? opposed(outcome,"fail") : "";
	const flavor = `<h3>${esc(title)}</h3>${esc(target.detail)} = ${target.total}<br><strong>${automatic ? "Unconscious · " : ""}${outcome}</strong>${result ? "<p>Result · "+result+"</p>" : ""}`;
	return postRoll(roll,{speaker:ChatMessage.getSpeaker({actor}),flavor,
		flags:{maelstrom:{exchange:{...flags,outcome,situation,threshold:target.total,edition:edition()}}}},mode,parent);
}

function binding(message) {
	const f = card(message);
	if (!message?.isContentVisible || f?.stage !== "attack" || f.edition !== edition()) throw new Error(combatText("MAELSTROM.combat.attackUnavailableOrEditionChanged"));
	const source = fromUuidSync(f.source);
	const token = fromUuidSync(f.token);
	const target = token?.actor;
	const weapon = source?.items?.get(f.weapon);
	if (typeof f.free !== "boolean" || typeof f.missile !== "boolean" || (f.kind === "firearm" && edition() !== 2)
		|| !f.source || !f.token || !source || source.documentName !== "Actor" || token?.documentName !== "Token" || !target || target.uuid !== f.target
		|| !owner(source,message.author) || weapon?.type !== "weapon" || weapon.system.damage !== f.formula
		|| !Object.hasOwn({...kinds,firearm:true},f.kind)) throw new Error(combatText("MAELSTROM.combat.targetWeaponOrPermissionsChangedMakeA"));
	return {source,target,weapon,f};
}

export async function attack(actor, item, counter = null) {
	if (!actor.isOwner || item?.type !== "weapon" || item.parent?.uuid !== actor.uuid) return;
	const targets = [...game.user.targets];
	const token = counter?.token ?? targets[0]?.document;
	if ((!counter && targets.length !== 1) || token?.actor?.type !== "character" || token.actor.uuid === actor.uuid)
		throw new Error(combatText("MAELSTROM.combat.targetOneOtherCharacterToken"));
	const types = edition() === 2 ? {...kinds,firearm:combatText("MAELSTROM.combat.firearm")} : kinds;
	const skill = item.system.attributes.attack;
	const data = await ask(counter ? combatText("MAELSTROM.combat.freeAttackNoSpecialOptions") : combatText("MAELSTROM.combat.attack"),
		`<strong>${esc(item.name)} → ${esc(token.name)}</strong>`
		+ (actor.system.isDead || actor.system.isUnconscious || actor.system.encounter?.stun ? "<b>Incapacitated. Proceed only with referee approval.</b>" : "")
		+ select("kind",combatText("MAELSTROM.combat.weaponType"),{"":"Choose a type",...types},item.system.kind)
		+ select("route",combatText("MAELSTROM.combat.fumbleTable"),{hand:combatText("MAELSTROM.combat.handThrown"),missile:combatText("MAELSTROM.combat.missile")},skill==="missile"?"missile":"hand")
		+ number("situation",combatText("MAELSTROM.combat.situationalModifier"),0,-1000,1000)
		+ (counter ? "" : select("mode","Visibility",{public:"Public",gm:"GM",blind:"Blind GM",self:"Self only (practice)"},defaultMode())), "Roll attack");
	if (!data) return;
	if (!data.kind || !Object.hasOwn(types,data.kind)) throw new Error(combatText("MAELSTROM.combat.chooseAWeaponType"));
	const mode = counter?.mode ?? data.mode;
	if (!validMode(mode)) return;
	return check(actor,skill,item.system.as,+data.situation,item.name + " → " + token.name,{
		stage:mode === "self" && !counter ? "practice" : "attack",source:actor.uuid,token:token.uuid,target:token.actor.uuid,
		weapon:item.id,formula:item.system.damage,kind:data.kind,missile:data.route==="missile",free:!!counter,origin:counter?.parent.id ?? ""
	},mode,false,counter?.parent);
}

function defaultMode() {
	const mode = game.release.generation >= 14 ? game.settings.get("core","messageMode") :
		game.settings.get("core","rollMode").replace(/roll$/,"");
	return validMode(mode) ? mode : "public";
}

// Two clients can open the prompt concurrently. Only the first matching
// reply in chat order is eligible, even when both posted before broadcast.
function selectedDefence(message,target) {
	let selected;
	for (const reply of game.messages.values()) {
		const def = card(reply);
		if (def?.stage !== "defence" || def.parent !== message.id || def.actor !== target.uuid
			|| def.edition !== edition() || !owner(target,reply.author) || !reply.isContentVisible
			|| message.blind !== reply.blind || JSON.stringify(message.whisper) !== JSON.stringify(reply.whisper)) continue;
		// Only a GM can supersede the selected roll. A second replacement
		// racing the first refers to the old ID and cannot win.
		if (def.replaces === undefined) selected ??= reply;
		else if (selected && reply.author.isGM && def.replaces === selected.id) selected = reply;
	}
	return selected;
}

function requireSelection(message, target, expected) {
	if (selectedDefence(message, target)?.id !== expected?.id) throw new Error(combatText("MAELSTROM.combat.alreadyDefended"));
}

async function defend(message, stale) {
	const {target,f} = binding(message);
	if (!target.isOwner || f.free) return;
	requireSelection(message,target,stale);
	if (stale && !game.user.isGM) return;
	const data = await ask((stale ? combatText("MAELSTROM.combat.replaceDefence") : "Defend") + " " + target.name,select("weapon",combatText("MAELSTROM.combat.weaponOrShield"),{"":"No weapon",...choices(target)},"")
		+ number("situation",combatText("MAELSTROM.combat.defenceModifierIncludingAnySplit"),0,-1000,1000),combatText("MAELSTROM.combat.rollDefence"));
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
		if (!stillStale) throw new Error(combatText("MAELSTROM.combat.alreadyDefended"));
		reply.replaces = stale.id;
	}
	await check(target,attr,item?.system.ds,+data.situation,"Defence against " + esc(message.speaker.alias ?? "attack"),
		reply,modeFor(message),target.system.isUnconscious || target.system.isDead,message);
}

async function dice(actor, formula, title, mode, parent) {
	const roll = await new Roll(formula,actor.getRollData()).evaluate({allowInteractive:mode !== "blind"});
	await postRoll(roll,{speaker:ChatMessage.getSpeaker({actor}),flavor:esc(title)},mode,parent);
	return roll.total;
}

function verifyCheck(message, actor, defending) {
	const f = card(message);
	const item = f.weapon ? actor.items.get(f.weapon) : null;
	const roll = message.rolls?.[0];
	if (message.rolls?.length !== 1 || !/^1d100$/i.test(roll?.formula) || !Number.isInteger(roll.total)
		|| roll.total < 1 || roll.total > 100 || !Number.isInteger(f.situation) || Math.abs(f.situation) > 1000
		|| (f.weapon && item?.type !== "weapon") || (defending && f.actor !== actor.uuid)
		|| (f.free && !message.author?.isGM)) throw new Error(combatText("MAELSTROM.combat.invalidCheckRequestAFreshRoll"));
	const attribute = defending ? item?.system.attributes.defence ?? "defence" : item.system.attributes.attack;
	const target = targetNumber(actor,attribute,(defending ? item?.system.ds : item.system.as) ?? 0,f.situation);
	const automatic = defending && (actor.system.isUnconscious || actor.system.isDead);
	const outcome = automatic ? "criticalfail" : combatOutcome(roll.total,target.total,edition());
	if (outcome !== f.outcome || f.threshold !== target.total) throw new Error(combatText("MAELSTROM.combat.rollOrTargetChangedRequestAFresh"));
	return `<p>${esc(item?.name ?? combatText("MAELSTROM.combat.unarmed"))} · d100 ${roll.total} vs ${target.total}<br>${esc(target.detail)}</p>`;
}

async function resolve(message, reply) {
	if (!game.user.isGM) return;
	const {source,target,weapon,f} = binding(message);
	// A counter is posted before the parent is committed. Only the card
	// selected by the winning parent receipt can resolve, even across GMs.
	if (f.free) {
		const original = game.messages.get(f.origin);
		const parent = binding(original);
		const parentHead = headFor(source);
		const receipt = Array.from(parentHead.requests.values()).find(entry =>
			!entry.error && entry.request.operation.event === "attack:" + f.origin);
		if (parent.source.uuid !== target.uuid || parent.target.uuid !== source.uuid ||
			receipt?.request.operation.counter !== message.id || parentHead.history.events.has("undo:" + receipt.revision)) throw new Error(combatText("MAELSTROM.combat.counterNotConfirmed"));
	}
	const def = card(reply);
	const ensureCurrent = () => {
		if (binding(message).target.uuid !== target.uuid) throw new Error(combatText("MAELSTROM.combat.targetChanged"));
		verifyCheck(message,source,false);
		if (!f.free) {
			requireSelection(message,target,reply);
			verifyCheck(reply,target,true);
		}
	};
	if (!f.free) requireSelection(message,target,reply);
	if (!f.free && (!reply?.isContentVisible || def?.stage !== "defence" || def.parent !== message.id || !owner(target,reply.author)
		|| def.edition !== edition())) throw new Error(combatText("MAELSTROM.combat.invalidDefence"));
	if (reply && (message.blind !== reply.blind || JSON.stringify(message.whisper) !== JSON.stringify(reply.whisper)))
		throw new Error(combatText("MAELSTROM.combat.rollVisibilityChangedRequestAFreshDefence"));
	const mode = modeFor(message);
	const head = headFor(target);
	if (head.history.events.has("attack:"+message.id)) throw new Error(combatText("MAELSTROM.combat.thisAttackIsAlreadyRecorded"));
	let rolls = verifyCheck(message,source,false);
	if (f.free) rolls += combatText("MAELSTROM.combat.freeAttack");
	else {
		try { rolls += verifyCheck(reply,target,true); }
		catch (error) {
			if (await ask(combatText("MAELSTROM.combat.replaceDefence"), esc(error.message),
				combatText("MAELSTROM.combat.rollDefence"))) return defend(message,reply);
			return;
		}
	}
	const result = opposed(f.outcome,f.free ? "fail" : def.outcome);
	const summary = rolls + `${esc(source.name)} · ${esc(weapon.name)} (${esc(f.kind)}, ${f.missile ? "missile" : "hand / thrown"}) → ${esc(target.name)}<p>${f.outcome} vs ${f.free?"fail":def.outcome} → <b>${result}</b></p>`;
	if (!await ask(combatText("MAELSTROM.combat.refereeReview"),summary + combatText("MAELSTROM.combat.checkActorsModifiersAndRollsBeforeProceeding"), combatText("MAELSTROM.combat.resolve"))) return;
	let note = "";
	if (["critical","serious","fumble","free-fumble"].includes(result)) {
		const roll = await dice(source,"1d100","Special result · "+result,mode,message);
		note = specialTable(result,f.kind,f.missile,edition(),roll);
	}
	if (["miss","bonus","free","fumble","free-fumble"].includes(result)) {
		const free = result.startsWith("free");
		const movement = free && f.missile && edition() === 2;
		const tokens = source.getActiveTokens(false,true).filter(t => t.actor?.uuid === source.uuid);
		const data = await ask(combatText("MAELSTROM.combat.combatResult"),summary + esc(note) +
			(result === "bonus" ? combatText("MAELSTROM.combat.defenderGains10OnTheNextAttack") : "")
			+ (movement ? combatText("MAELSTROM.combat.defenderMayMoveHalfSpeed") : free ? select("counter",combatText("MAELSTROM.combat.optionalFreeAttack"),{"":"Decline",...choices(target)},"")
			+ select("token",combatText("MAELSTROM.combat.counterattackTarget"),Object.fromEntries(tokens.map(t => [t.uuid,t.name]))) : "")
			+ (note ? "<p>Resolve the fumble on the attacker via Injuries.</p>" : ""),"Acknowledge");
		if (!data) return;
		binding(message);
		let extra = {};
		if (data.counter && free && !movement) {
			const token = tokens.find(t => t.uuid === data.token);
			if (!token) throw new Error(combatText("MAELSTROM.combat.noAttackerTokenResolveTheFreeAttack"));
			const counter = await attack(target,target.items.get(data.counter),{token,mode,parent:message});
			if (!counter?.id) return;
			extra = {counter:counter.id};
			binding(message);
		}
		ensureCurrent();
		await commit(target,head,head.state,"Attack: "+result+" "+note,"attack:"+message.id,extra);
		return;
	}
	const data = await ask(combatText("MAELSTROM.combat.damage"),summary + esc(note) +
		`<label>Damage formula<input name="formula" required value="${esc(weapon.system.damage)}"></label>`
		+ number("armour",combatText("MAELSTROM.combat.armourRating"),target.system.armour.ar ?? 0),combatText("MAELSTROM.combat.rollDamage"));
	if (!data) return;
	binding(message);
	const rolled = await dice(source,data.formula,weapon.name+" · "+result,mode,message);
	const outcome = damageResult(result,rolled,+data.armour,f.kind,edition());
	await applyHit(target,head,message,outcome,note,undefined,ensureCurrent);
}

export async function correct(actor,head,last) {
	const message = game.messages.get(last.root);
	if (binding(message).target.uuid !== actor.uuid) throw new Error(combatText("MAELSTROM.combat.originalTargetUnavailable"));
	return applyHit(actor,head,message,{damage:0,bleed:0,stun:0},"",last.revision);
}

async function applyHit(target,head,message,outcome,note,undo,ensureCurrent) {
	const data = await ask(undo ? combatText("MAELSTROM.combat.correctAttack") : "Apply to "+esc(target.name),
		number("damage",combatText("MAELSTROM.combat.newWoundAfterArmour"),outcome.damage)
		+ number("bleed",combatText("MAELSTROM.combat.additionalBloodLossPerRound"),outcome.bleed)
		+ number("stun",combatText("MAELSTROM.combat.stunBoundaries2RestOfThisRound"),outcome.stun)
		+ '<label><input type="checkbox" name="dead">Fatal result</label>' + injuryFields(target,note),combatText("MAELSTROM.combat.confirm"));
	if (!data) return;
	if (binding(message).target.uuid !== target.uuid) throw new Error(combatText("MAELSTROM.combat.targetChanged"));
	const next = structuredClone(head.state);
	const e = next.encounter ??= {};
	if (+data.damage) {
		const slot = next.wounds.findIndex((v,i) => i < 10 && (v === null || v <= 0));
		if (slot < 0) throw new Error("Track full. Record "+data.damage+" damage manually in injuries and adjust totals.");
		next.wounds[slot] = +data.damage;
	}
	next.bloodloss = (next.bloodloss ?? 0) + +data.bleed;
	e.stun = Math.max(e.stun || 0,+data.stun);
	if (data.dead) e.dead = true;
	addCondition(e,data);
	const key = undo ? "correction:"+message.id+":"+undo : "attack:"+message.id;
	ensureCurrent?.();
	await commit(target,head,next,"Attack · "+data.damage+" damage",key);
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
		if (!target.isOwner) return;
		const first = selectedDefence(original,target);
		if (!resolving && first) return;
		if (f.stage === "defence" && first?.id !== message.id) return;
	} catch { return; }
	const button = document.createElement("button");
	button.type = "button";
	button.textContent = resolving ? combatText("MAELSTROM.combat.resolveAttack") : combatText("MAELSTROM.combat.defend");
	button.addEventListener("click",async () => {
		button.disabled = true;
		try {
			if (resolving) await resolve(original,message);
			else await defend(original);
		} catch (error) { ui.notifications.warn(esc(error.message)); }
		finally { button.disabled = false; }
	});
	html.append(button);
}
