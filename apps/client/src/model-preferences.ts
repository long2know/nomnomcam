import { validEffort, validModelId, type Connection, type CopilotSource, type ReasoningEffort } from "./inference-selection";

const slots = ["photo", "second", "reviewer", "chat", "menu", "recipePhoto", "recipeText", "aliases", "research"] as const;
export type ModelSlot = typeof slots[number];
export type ModelPreference = { id: string; effort?: ReasoningEffort };
const payer = (c: Connection) => c.source === "personal" ? "personal" : `notebook.${c.billing}`;
const payers = ["personal", "notebook.organization", "notebook.operator_personal"];
const valid = (p: Partial<ModelPreference> | null | undefined): p is ModelPreference =>
  !!p && validModelId(p.id) && (p.effort === undefined || validEffort(p.effort));

// Only explicit model/effort choices survive a reload of this tab. The active
// provider, consent, catalog, ticket and inputs are never part of this store.
export class ModelPreferences {
  private readonly prefix?: string;
  private owner?: string;
  private values = new Map<string, ModelPreference>();

  constructor(mountScope?: string) {
    if (mountScope) this.prefix = `${mountScope}:model-preferences:v1:`;
  }

  bind(verifiedOwner?: string) {
    if (verifiedOwner === this.owner) return;
    this.values.clear();
    this.owner = verifiedOwner;
    if (!verifiedOwner || !this.prefix) return;
    try {
      const raw = window.sessionStorage.getItem(this.prefix + verifiedOwner);
      if (!raw || raw.length > 16_384) return;
      const stored = JSON.parse(raw);
      for (const source of payers) for (const slot of slots) {
        const key = `${source}:${slot}`, pref = stored?.[key];
        if (valid(pref)) this.values.set(key, { id: pref.id, ...(pref.effort ? { effort: pref.effort } : {}) });
      }
    } catch { /* Optional storage; the current signed workspace still remembers choices. */ }
  }

  get(slot: ModelSlot, c: Connection) { return this.values.get(`${payer(c)}:${slot}`); }

  set(slot: ModelSlot, c: Connection, value?: ModelPreference) {
    const key = `${payer(c)}:${slot}`;
    if (valid(value)) this.values.set(key, { id: value.id, ...(value.effort ? { effort: value.effort } : {}) });
    else this.values.delete(key);
    this.save();
  }

  forget(source?: CopilotSource, keep?: Connection) {
    let changed = false;
    for (const key of this.values.keys()) {
      if ((!source || key.startsWith(source)) && (!keep || !key.startsWith(`${payer(keep)}:`))) {
        this.values.delete(key);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  connectionChanged(source?: CopilotSource) {
    // A revocation can reach a reloaded tab before it has verified an owner.
    if (!this.owner) this.clearStored();
    this.forget(source);
  }

  purge() {
    this.values.clear();
    this.owner = undefined;
    this.clearStored();
  }

  private clearStored() {
    if (!this.prefix) return;
    try {
      const storage = window.sessionStorage;
      for (let i = storage.length - 1; i >= 0; i--) {
        const key = storage.key(i);
        if (key?.startsWith(this.prefix)) storage.removeItem(key);
      }
    } catch { /* A missing or restricted tab store needs no cleanup. */ }
  }

  private save() {
    if (!this.owner || !this.prefix) return;
    try {
      const key = this.prefix + this.owner;
      if (this.values.size) window.sessionStorage.setItem(key, JSON.stringify(Object.fromEntries(this.values)));
      else window.sessionStorage.removeItem(key);
    } catch { /* Quota, disabled storage, or a native workspace: stay in memory. */ }
  }
}
