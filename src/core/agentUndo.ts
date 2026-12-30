// Taking back the steps of one AI client while the steps of others, made since, stay (history.undo_agent). A step is
// the difference between two states; it can be taken back as long as nothing it changed was changed again. DOM-free.
import { englishHistoryLabel, historyEntries } from './history';
import { pruneRig } from './rig/rigMode';
import { own } from './state';
import type { Doc, DocState, HistoryStep } from './types';

type Fields = Readonly<Record<string, unknown>>;

/** What the user looks at, not what the document is. */
const VIEW_FIELDS = new Set(['selection', 'activeId', 'edit', 'rig']);
const RECORDS = ['objects', 'groups', 'materials', 'textures', 'assets', 'areas'] as const;
const KIND: Record<(typeof RECORDS)[number], string> = { objects: 'object', groups: 'group', materials: 'material', textures: 'texture', assets: 'asset', areas: 'area' };
const ORDERS = ['order', 'groupOrder'] as const;

/** Equal content. Meshes and images are only the same if they are the same data. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.length < 1000 && a.every((v, i) => same(v, (b as unknown[])[i]));
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => same((a as Fields)[key], (b as Fields)[key]));
}

const record = (state: DocState, name: string): Fields => ((state as unknown as Fields)[name] as Fields | undefined) ?? {};
const nameOf = (value: unknown, id: string): string => JSON.stringify((value as { name?: string } | undefined)?.name ?? id);

/** Undo steps of `agent` that can still be found, newest first; `index` is the snapshot the step led to. */
export function agentSteps(doc: Doc, agent: string): { index: number; step: HistoryStep }[] {
  const entries = historyEntries(doc).filter((entry) => !entry.undone);
  const undone = new Set(entries.flatMap(({ step }) => step.undid ?? []));
  return entries
    .filter(({ index, step }) => index > 0 && step.agent === agent && !step.undid && !step.origin && !(step.key !== undefined && undone.has(step.key)))
    .map(({ index, step }) => ({ index, step }))
    .reverse();
}

/** The current state without what the step to snapshot `index` did. Throws if somebody built on it since. */
export function withoutStep(doc: Doc, index: number, current: DocState): DocState {
  const snapshots = [...doc.past, doc.state];
  const [before, after] = [snapshots[index - 1], snapshots[index]];
  const label = englishHistoryLabel(historyEntries(doc)[index].step);
  /** The first later step in which `read` gives something else. */
  const conflict = (what: string, read: (state: DocState) => unknown): Error => {
    const later = historyEntries(doc).find((entry) => entry.index > index && !entry.undone && !same(read(snapshots[entry.index - 1]), read(snapshots[entry.index])));
    const who = later ? ` by "${englishHistoryLabel(later.step)}" (${later.step.agent ? `agent ${later.step.agent}` : 'the user or an agent without a name'})` : '';
    return new Error(`"${label}" cannot be taken back: ${what} was changed since${who}. Nothing was undone.`);
  };

  const next: Record<string, unknown> = { ...(current as unknown as Fields) };
  /** Ids that disappear with the step, with what they are called. */
  const gone = new Map<string, string>();
  /** Ids that come back or change back. */
  const restored: unknown[] = [];
  for (const kind of RECORDS) {
    const [b, a, c] = [record(before, kind), record(after, kind), record(current, kind)];
    if (b === a) continue;
    const out: Record<string, unknown> = { ...c };
    for (const id of new Set([...Object.keys(b), ...Object.keys(a)])) {
      const [was, became, is] = [own(b, id), own(a, id), own(c, id)];
      if (was === became || same(was, became)) continue;
      const what = `${KIND[kind]} ${nameOf(is ?? became ?? was, id)}`;
      const readItem = (state: DocState) => own(record(state, kind), id);
      if (became === undefined) {
        if (is !== undefined) throw conflict(what, readItem);
        out[id] = was;
        restored.push(was);
      } else if (was === undefined) {
        if (!same(is, became)) throw conflict(what, readItem);
        delete out[id];
        gone.set(id, what);
      } else {
        if (is === undefined) throw conflict(what, readItem);
        // Field by field: somebody else may have recoloured what this step moved.
        const fields: Record<string, unknown> = { ...(is as Fields) };
        for (const field of new Set([...Object.keys(was as Fields), ...Object.keys(became as Fields)])) {
          const [w, m] = [(was as Fields)[field], (became as Fields)[field]];
          if (same(w, m)) continue;
          if (!same(fields[field], m)) throw conflict(`"${field}" of ${what}`, (state) => (readItem(state) as Fields | undefined)?.[field]);
          if (w === undefined) delete fields[field];
          else fields[field] = w;
        }
        out[id] = fields;
        restored.push(fields);
      }
    }
    next[kind] = out;
  }
  for (const key of ORDERS) {
    const items = record(next as unknown as DocState, key === 'order' ? 'objects' : 'groups');
    next[key] = undoOrder(before[key], after[key], current[key], items, () => conflict('the order in the outliner', (state) => state[key]));
  }
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (VIEW_FIELDS.has(key) || (RECORDS as readonly string[]).includes(key) || (ORDERS as readonly string[]).includes(key)) continue;
    const [b, a] = [(before as unknown as Fields)[key], (after as unknown as Fields)[key]];
    if (same(b, a)) continue;
    if (!same((current as unknown as Fields)[key], a)) throw conflict(`"${key}" of the document`, (state) => (state as unknown as Fields)[key]);
    if (b === undefined) delete next[key];
    else next[key] = b;
  }

  // Nobody may be left pointing at something that is not there.
  if (gone.size > 0) {
    for (const key of Object.keys(next)) {
      if (VIEW_FIELDS.has(key)) continue;
      const isRecord = (RECORDS as readonly string[]).includes(key);
      for (const [id, value] of isRecord ? Object.entries(next[key] as Fields) : [[key, next[key]] as const]) {
        const used = mentioned(value, gone);
        if (used) throw new Error(`"${label}" cannot be taken back: ${gone.get(used)} is used by ${isRecord ? `${KIND[key as keyof typeof KIND]} ${nameOf(value, id)}` : `"${key}" of the document`} now. Nothing was undone.`);
      }
    }
  }
  const missing = new Map<string, string>();
  for (const kind of RECORDS) for (const [id, value] of Object.entries(record(before, kind))) if (!own(record(next as unknown as DocState, kind), id)) missing.set(id, `${KIND[kind]} ${nameOf(value, id)}`);
  if (missing.size > 0) {
    for (const value of restored) {
      const needed = mentioned(value, missing);
      if (needed) throw new Error(`"${label}" cannot be taken back: ${nameOf(value, '?')} needs ${missing.get(needed)}, which was deleted since. Nothing was undone.`);
    }
  }

  const state = next as unknown as DocState;
  const selection = state.selection.filter((id) => own(state.objects, id));
  const edit = state.edit && state.objects[state.edit.objectId]?.mesh === current.objects[state.edit.objectId]?.mesh ? state.edit : null;
  return pruneRig({ ...state, selection, activeId: state.activeId !== null && own(state.objects, state.activeId) ? state.activeId : (selection.at(-1) ?? null), edit });
}

/** Any of `ids` that `value` refers to, as a value or as a key. Geometry and image data hold none. */
function mentioned(value: unknown, ids: ReadonlyMap<string, string>): string | null {
  if (typeof value === 'string') return ids.has(value) ? value : null;
  if (typeof value !== 'object' || value === null) return null;
  if (Array.isArray(value)) {
    if (typeof value[0] === 'number') return null;
    for (const item of value) {
      const found = mentioned(item, ids);
      if (found) return found;
    }
    return null;
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === 'id' || key === 'positions' || key === 'faces' || key === 'uvs') continue;
    const found = ids.has(key) ? key : mentioned(item, ids);
    if (found) return found;
  }
  return null;
}

function undoOrder(before: readonly string[], after: readonly string[], current: readonly string[], items: Fields, conflict: () => Error): readonly string[] {
  const [had, has] = [new Set(before), new Set(after)];
  const kept = before.filter((id) => has.has(id));
  const reordered = !same(
    kept,
    after.filter((id) => had.has(id)),
  );
  // A new order can only be taken back while it is the order.
  if (reordered && !(current.length === after.length && current.every((id, i) => id === after[i]))) throw conflict();
  if (reordered) return before;
  const out = current.filter((id) => own(items, id) !== undefined);
  for (const [i, id] of before.entries()) {
    if (has.has(id) || own(items, id) === undefined || out.includes(id)) continue;
    // Behind the nearest neighbour that is still there.
    let at = 0;
    for (let k = i - 1; k >= 0; k--) {
      const place = out.indexOf(before[k]);
      if (place >= 0) {
        at = place + 1;
        break;
      }
    }
    out.splice(at, 0, id);
  }
  return out;
}
