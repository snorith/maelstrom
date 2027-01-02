/**
 * Core redraws a sheet whenever its document changes, which discards text that
 * was typed but not yet submitted. This keeps that text across the redraw, and
 * submits it when focus leaves the field if the browser fires no change event.
 * A sheet calls `_submitUnfocused` at the end of its own `_onRender`.
 */
export const UnsavedTextMixin = (Base) => class extends Base {
	/** Fields typed into but not yet submitted. */
	#unsaved = new Set();
	/** Our own change events, with the one field each may submit. */
	#fieldEvents = new WeakMap();

	/** Whether a field's typed text is kept. A rich text editor keeps its own. */
	_keepsUnsaved(field) {
		return !!field?.name && ["INPUT", "TEXTAREA"].includes(field.tagName)
			&& !["checkbox", "radio"].includes(field.type) && !field.closest("prose-mirror");
	}

	async _onFirstRender(context, options) {
		await super._onFirstRender(context, options);
		this.element.addEventListener("input", ({ target }) => {
			if (!this._keepsUnsaved(target)) return;
			// Text typed back to the stored value must not later overwrite someone else's edit.
			if (target.value === target.defaultValue && !target.validity?.badInput) this.#unsaved.delete(target.name);
			else this.#unsaved.add(target.name);
		});
		// A restored value need not produce a native change event when focus leaves.
		this.element.addEventListener("focusout", ({ target }) => this.#submitField(target));
	}

	#submitField(field) {
		if (!field?.isConnected || !this.#unsaved.has(field.name)) return;
		const event = new Event("change", { bubbles: true });
		this.#fieldEvents.set(event, field.name);
		field.dispatchEvent(event);
	}

	/** A change made during a redraw is ignored by core; send it once the sheet is ready. */
	_submitUnfocused() {
		for (const name of this.#unsaved) {
			const field = this.element.querySelector(`[name="${CSS.escape(name)}"]`);
			if (field && field !== field.ownerDocument.activeElement) this.#submitField(field);
		}
	}

	_preSyncPartState(partId, newElement, priorElement, state) {
		super._preSyncPartState(partId, newElement, priorElement, state);
		state.unsaved = [];
		// Without edit permission restored text could never be saved.
		if (!this.isEditable) this.#unsaved.clear();
		for (const field of priorElement.querySelectorAll("input[name], textarea[name]")) {
			if (this.#unsaved.has(field.name) && !field.validity?.badInput) state.unsaved.push([field.name, field.value]);
			// Number inputs throw when their selection is set.
			if (field === field.ownerDocument.activeElement && (field.tagName === "TEXTAREA" || field.type === "text")) {
				state.selection = [field.name, field.selectionStart, field.selectionEnd, field.selectionDirection];
			}
		}
	}

	_syncPartState(partId, newElement, priorElement, state) {
		super._syncPartState(partId, newElement, priorElement, state);
		const find = (name) => newElement.querySelector(`[name="${CSS.escape(name)}"]`);
		for (const [name, value] of state.unsaved) {
			const field = find(name);
			if (field) field.value = value;
		}
		if (state.selection) {
			const [name, ...selection] = state.selection;
			find(name)?.setSelectionRange(...selection);
		}
	}

	async _onClose(options) {
		this.#unsaved.clear();
		return super._onClose(options);
	}

	_processFormData(event, form, formData) {
		// The rest of the form can be older than the document when text is sent after a redraw.
		const only = this.#fieldEvents.get(event);
		if (only) return foundry.utils.expandObject({ [only]: formData.object[only] });
		return super._processFormData(event, form, formData);
	}

	_onChangeForm(formConfig, event) {
		const { RENDERED, CLOSING } = foundry.applications.api.ApplicationV2.RENDER_STATES;
		// Core submits only in these states; otherwise the text is still unsaved.
		if ([RENDERED, CLOSING].includes(this.state)) this.#unsaved.delete(event.target.name);
		return super._onChangeForm(formConfig, event);
	}
};
