// Several objects as one, one object as several, and many parts as one outer hull.
import { z } from 'zod';
import { animationWarning, duplicateTracks } from '../animation';
import { mapClips } from '../clips';
import { resolveGroupId } from '../refs';
import { objectsInGroup } from '../groups';
import { concatMeshes } from '../mesh/attributes';
import { cleanFaces } from '../mesh/cleanFaces';
import { pickFaces, splitByMaterial } from '../mesh/faceMaterials';
import { faceSelectSchema, selectFaces, SELECT_HINT } from '../mesh/faceSelect';
import { describeOpenEdges, openEdges, samePlaces } from '../mesh/openEdges';
import { boundsCentre } from '../mesh/ops/util';
import { looseParts } from '../mesh/parts';
import { describeBounds, worldBounds } from '../bounds';
import { transformMatrix, unite } from '../modifiers/boolean';
import { copyModifiers } from '../modifiers/copy';
import { withLids, withoutLidMark } from '../modifiers/openBoolean';
import { nameAllocator, newId } from '../state';
import { applyMat } from '../transformMath';
import type { DocState, PolyMesh, SceneObject, Vec3 } from '../types';
import { assertEditable, commonMaterials, dryRunParam, finalMesh, idsParam, inSpace, lostTargets, manyObjects, materialContext, materialName, movedInto, oneObject, prepare, short, sizeOf, spaceParam, withoutJoined, type Source } from './meshTargets';
import { defineCommand, docState, updateDocState, withWarnings } from './registry';

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

const notEditing = (state: DocState, objects: readonly SceneObject[]) => {
  const editing = objects.find((o) => o.id === state.edit?.objectId);
  if (editing) throw new Error(`"${editing.name}" is in edit mode; call edit.exit first`);
};

/** Six times the signed volume, seen from a corner of the mesh so that it is exact far from the origin. */
function volume6(mesh: PolyMesh): number {
  const p = mesh.positions;
  const [ox, oy, oz] = p;
  let sum = 0;
  for (const face of mesh.faces) {
    for (let i = 1; i < face.length - 1; i++) {
      const [a, b, c] = [face[0] * 3, face[i] * 3, face[i + 1] * 3];
      const [ax, ay, az, bx, by, bz, cx, cy, cz] = [p[a] - ox, p[a + 1] - oy, p[a + 2] - oz, p[b] - ox, p[b + 1] - oy, p[b + 2] - oz, p[c] - ox, p[c + 1] - oy, p[c + 2] - oz];
      sum += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    }
  }
  return sum;
}

/** The loose parts of a mesh, split seams counting as closed; parts that only touch at their corners or edges are parts of their own. */
function solidParts(mesh: PolyMesh): PolyMesh[] {
  const lists = looseParts(mesh, samePlaces(mesh));
  return lists.flatMap((faces) => {
    const part = lists.length === 1 ? mesh : pickFaces(mesh, faces);
    if (openEdges(part).bad.length === 0) return [part];
    const own = looseParts(part).map((list) => pickFaces(part, list));
    return own.length > 1 && own.every((p) => openEdges(p).bad.length + openEdges(p).loops.length === 0) ? own : [part];
  });
}

const round =(v: number) => Math.round(v * 1e6) / 1e6;

export const joinSeparateCommands = [
  defineCommand({
    id: 'scene.join',
    formats: ['free'],
    title: 'Objekte verbinden',
    description:
      'Join objects into one object without welding or cutting anything: their faces go into the mesh of `targetId` (default: the first of ids), the other objects are deleted. Nothing moves in the world. ' +
      'Every face keeps its material (the joined object has faces with different materials), UVs, seams, sharp edges, saved selections (those of the same name are united) and skin weights are kept. Modifiers of the other objects are baked first; those of the target too unless applyModifiers is false (they then act on the whole joined mesh). ' +
      'The target keeps its name, origin, transform, group, parent, metadata and shading; metadata, origin and shading of the others are lost, their children go to the target. Not for placed assets, instance sets, cuboids or an object in edit mode. ' +
      'For parts that stick into each other and should become one closed hull use scene.union_hull. Returns the object, its size, materials, world bounds and `removed`. One undo step. Example: { ids: ["Leg *", "Top"], targetId: "Top" }.',
    params: z.object({
      ids: idsParam('Default: the current selection.'),
      targetId: z.string().optional().describe('The object the others go into (id or name). Default: the first of ids.'),
      name: z.string().min(1).optional().describe('New name of the joined object.'),
      applyModifiers: z.boolean().default(true).describe('false: keep the modifiers of the target instead of baking them.'),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      const first = docState(ctx);
      const target = p.targetId !== undefined ? oneObject(first, p.targetId, 'join') : undefined;
      const given = manyObjects(first, p.ids, 'join');
      const objects = target ? [target, ...given.filter((o) => o.id !== target.id)] : given;
      if (objects.length < 2) throw new Error('Joining needs at least two objects');
      notEditing(first, objects);
      await prepare(objects);
      const state = docState(ctx);
      const into = objects[0];

      const warnings: (string | undefined)[] = [];
      const sources = objects.map((object, i): Source => {
        let mesh = i === 0 && !p.applyModifiers ? object.mesh : finalMesh(state, object);
        if (mesh.weights && object.skin?.armatureId !== into.skin?.armatureId) {
          const { weights: _weights, ...bare } = mesh;
          mesh = bare;
          warnings.push(`"${object.name}" is bound to another armature than "${into.name}": its skin weights are lost`);
        }
        return { object, mesh: movedInto(mesh, object, into) };
      });
      const { materialId, meshes } = commonMaterials(sources, into.materialId);
      const mesh = concatMeshes(meshes);
      const bare = sources.filter((s) => !s.mesh.uvs).map((s) => s.object.name);
      if (mesh.uvs && bare.length > 0) warnings.push(`No UVs (their faces are at 0, 0): ${bare.slice(0, 5).join(', ')}${bare.length > 5 ? ` and ${bare.length - 5} more` : ''}`);
      const gone = new Set(objects.slice(1).map((o) => o.id));
      warnings.push(animationWarning(state, [...gone], 'they are deleted with the joined objects'), lostTargets(state, gone));
      const joined: SceneObject = { ...into, name: p.name ?? into.name, mesh, materialId, modifiers: p.applyModifiers ? [] : into.modifiers };
      const list = warnings.filter((w) => w !== undefined);
      const result = {
        objectId: into.id,
        name: joined.name,
        ...sizeOf(mesh),
        materials: [...new Set([materialId, ...(mesh.faceMaterials ?? []).filter((id) => id !== null)])].map((id) => materialName(state, id)),
        joined: objects.length,
      };
      if (p.dryRun) return { dryRun: true, ...result, ...withWarnings(list) };
      const more = updateDocState(ctx, (s) => ({ ...s, ...withoutJoined(s, gone, joined), selection: [into.id], activeId: into.id, edit: s.edit && gone.has(s.edit.objectId) ? null : s.edit }), { children: 'stay' });
      const bounds = worldBounds(docState(ctx), [into.id]);
      return { ...result, bounds: bounds && describeBounds(bounds), removed: short([...gone]), ...withWarnings(list, more) };
    },
  }),

  defineCommand({
    id: 'scene.separate',
    formats: ['free'],
    title: 'Objekt trennen',
    description:
      'Split one object into several: `by` "parts" (every loose part), "material" (every material its faces show) or "selection" (the faces of `select` become one new object). ' +
      `${SELECT_HINT} The first piece (with "selection": the faces that are not selected) stays the original object with its id; the others are new objects with the same transform, group, parent, modifiers, metadata, shading, skin and animation keys. Nothing moves in the world; materials, UVs, seams, sharp edges and saved selections are kept. ` +
      'It works on the base mesh; applyModifiers bakes the modifiers first. origin "center" puts the origin of every piece in the centre of its bounding box (not with modifiers, skin or animation). Pieces are named after the object (.001, ...), with by "material" after object and material. Fails if there would be more than `max` pieces. ' +
      'Returns the pieces with their size. One undo step. Example: { objectId: "House", by: "material" }.',
    params: z.object({
      objectId: z.string().optional().describe('Object id or name. Default: the active object.'),
      by: z.enum(['parts', 'material', 'selection']),
      select: faceSelectSchema.optional().describe('Only with by "selection": the faces that become the new object.'),
      space: spaceParam,
      name: z.string().min(1).optional().describe('Name of the new object(s).'),
      applyModifiers: z.boolean().default(false),
      origin: z.enum(['keep', 'center']).default('keep'),
      max: z.number().int().min(2).max(5000).default(200),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      if ((p.by === 'selection') !== (p.select !== undefined)) throw new Error(p.by === 'selection' ? 'by "selection" needs select' : 'select is only used with by "selection"');
      const object = oneObject(docState(ctx), p.objectId, 'separate');
      notEditing(docState(ctx), [object]);
      if (p.applyModifiers) await prepare([object]);
      const state = docState(ctx);
      const mesh = p.applyModifiers ? finalMesh(state, object) : object.mesh;
      const modifiers = p.applyModifiers ? [] : object.modifiers;
      if (p.origin === 'center') {
        if (modifiers.length > 0 || object.skin) throw new Error(`origin "center" would change what the ${object.skin ? 'skin' : 'modifiers'} of "${object.name}" do; use applyModifiers or origin "keep"`);
        const animations = [state.animation, ...Object.values(state.clips?.others ?? {})];
        if (animations.some((a) => a && Object.hasOwn(a.tracks, object.id))) throw new Error(`origin "center" does not work on "${object.name}", which has animation keys that hold the old origin`);
      }

      const names = nameAllocator(Object.values(state.objects).map((o) => o.name));
      let pieces: { mesh: PolyMesh; materialId: string | null; name: string }[];
      if (p.by === 'material') {
        pieces = splitByMaterial(mesh, object.materialId).map(({ mesh: part, materialId }) => ({ mesh: part, materialId, name: p.name ?? `${object.name} ${materialName(state, materialId) ?? ''}`.trim() }));
      } else {
        let lists: number[][];
        if (p.by === 'parts') lists = looseParts(mesh, samePlaces(mesh));
        else {
          const chosen = new Set(selectFaces({ mesh: inSpace(object, p.space, mesh).mesh, ...materialContext(state, object) }, p.select!));
          if (chosen.size === 0) throw new Error('The selection has no faces, so there is nothing to separate');
          if (chosen.size === mesh.faces.length) throw new Error('The selection is the whole mesh, so nothing would be left of the object');
          lists = [mesh.faces.flatMap((_, f) => (chosen.has(f) ? [] : [f])), [...chosen]];
        }
        if (lists.length > p.max) throw new Error(`"${object.name}" has ${lists.length} loose parts, more than max (${p.max}); raise max or separate by material or selection`);
        pieces = lists.map((faces) => ({ mesh: lists.length === 1 ? mesh : pickFaces(mesh, faces), materialId: object.materialId, name: p.name ?? object.name }));
      }
      if (pieces.length > p.max) throw new Error(`There would be ${pieces.length} pieces, more than max (${p.max})`);
      if (pieces.length < 2) {
        return { objectId: object.id, changed: false, message: `"${object.name}" ${p.by === 'material' ? 'shows only one material' : 'has only one loose part'}, so nothing was separated` };
      }

      const matrix = transformMatrix(object.transform);
      const made = pieces.map((piece, i): SceneObject => {
        let { mesh: part } = piece;
        let { transform } = object;
        if (p.origin === 'center') {
          const c = boundsCentre(part, part.faces.flat());
          part = { ...part, positions: part.positions.map((v, k) => round(v - c[k % 3])) };
          transform = { ...transform, position: applyMat(matrix, ...c).map(round) as Vec3 };
        }
        if (i === 0) return { ...object, transform, mesh: part, materialId: piece.materialId, modifiers };
        return { ...object, id: newId(), name: names(piece.name), transform, mesh: part, materialId: piece.materialId, modifiers: copyModifiers(modifiers, (id) => id) };
      });
      const result = {
        objectId: object.id,
        count: made.length,
        pieces: made.slice(0, 50).map((o) => ({ ...(p.dryRun && o.id !== object.id ? {} : { id: o.id }), name: o.name, material: materialName(state, o.materialId), ...sizeOf(o.mesh) })),
      };
      if (p.dryRun) return { dryRun: true, ...result };
      const added = made.slice(1);
      const warnings = updateDocState(
        ctx,
        (s) =>
          mapClips(
            {
              ...s,
              objects: { ...s.objects, ...Object.fromEntries(made.map((o) => [o.id, o])) },
              order: s.order.flatMap((id) => (id === object.id ? made.map((o) => o.id) : [id])),
              selection: made.map((o) => o.id),
              activeId: object.id,
            },
            (animation) => duplicateTracks(animation, added.map((o) => [object.id, o.id] as const)) ?? animation,
          ),
        { children: 'stay' },
      );
      return { ...result, ...withWarnings(warnings) };
    },
  }),

  defineCommand({
    id: 'scene.union_hull',
    formats: ['free'],
    title: 'Zu Außenhülle vereinen',
    description:
      'Turn many parts that stick into each other into ONE closed outer hull: everything inside is removed, the parts are cut and welded where they meet. Loose parts inside one object count as parts of their own, so one object with boxes pushed into each other works too. ' +
      'Modifiers are baked. Materials (per face), UVs, seams, sharp edges and saved selections are kept. By default hollow spaces that no outside view reaches are filled (keepCavities keeps those between the parts), and the result is tidied (slivers removed, coplanar faces of one material joined; cleanup false: triangles as they come). ' +
      'Parts must be closed: openParts "error" (default) lists the open ones with their places, "close" puts lids on their holes, "skip" leaves them out of the hull but in the mesh. The result replaces the first object (its id, name, transform, group) and the others are deleted; with keepSources a new object is added instead. ' +
      'Skin weights are lost. Returns the size before and after, volume and open or skipped parts. One undo step. Example: { ids: ["Wall *", "Roof"], dryRun: true }.',
    params: z.object({
      ids: idsParam('Default: the current selection.'),
      groupId: z.string().optional().describe('All objects inside this group (id or name), instead of ids.'),
      name: z.string().min(1).optional(),
      openParts: z.enum(['error', 'close', 'skip']).default('error'),
      keepCavities: z.boolean().default(false),
      cleanup: z.boolean().default(true),
      keepSources: z.boolean().default(false),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      const pick = (state: DocState) => {
        if (p.groupId === undefined) return manyObjects(state, p.ids, 'unite');
        if (p.ids) throw new Error('Give ids or groupId, not both');
        const ids = objectsInGroup(state, resolveGroupId(state, p.groupId));
        const objects = ids.map((id) => state.objects[id]).filter((o) => !o.empty && !o.armature);
        if (objects.length === 0) throw new Error('The group contains no meshes');
        for (const o of objects) assertEditable(state, o, 'unite');
        return objects;
      };
      notEditing(docState(ctx), pick(docState(ctx)));
      await prepare([], true);
      const state = docState(ctx);
      const objects = pick(state);
      const into = objects[0];
      const sources = objects.map((object): Source => {
        const { weights: _weights, ...mesh } = finalMesh(state, object);
        return { object, mesh: movedInto(mesh, object, into) };
      });
      const { materialId, meshes } = commonMaterials(sources, into.materialId);

      const parts: { mesh: PolyMesh; matrix: number[]; name: string }[] = [];
      const open: { object: string; part: number; problem: string }[] = [];
      const left: PolyMesh[] = [];
      meshes.forEach((mesh, i) => {
        const pieces = solidParts(mesh);
        pieces.forEach((part, n) => {
          const name = `"${objects[i].name}"${pieces.length > 1 ? ` part ${n + 1}` : ''}`;
          const holes = openEdges(part);
          const isOpen = holes.loops.length + holes.bad.length > 0;
          if (isOpen) open.push({ object: objects[i].name, part: n + 1, problem: describeOpenEdges(part) });
          if (isOpen && p.openParts === 'skip') left.push(part);
          else if (isOpen && p.openParts === 'close' && holes.bad.length === 0) parts.push({ mesh: withoutLidMark(withLids(part).mesh), matrix: IDENTITY, name });
          else parts.push({ mesh: part, matrix: IDENTITY, name });
        });
      });
      const listed = open.slice(0, 10);
      const blocking = p.openParts === 'error' ? open : p.openParts === 'close' ? open.filter((o) => o.problem.includes('more than two faces')) : [];
      if (blocking.length > 0) {
        const lines = blocking.slice(0, 5).map((o) => `"${o.object}" part ${o.part}: ${o.problem}`);
        const hint = p.openParts === 'error' ? 'openParts "close" puts lids on holes, "skip" leaves these parts out' : 'Edges like these cannot be closed; use openParts "skip" or repair them';
        throw new Error(`${blocking.length} part${blocking.length === 1 ? ' is' : 's are'} not closed: ${lines.join(' | ')}${blocking.length > 5 ? ` | and ${blocking.length - 5} more` : ''}. ${hint}`);
      }
      if (parts.length === 0) throw new Error('No closed part is left to unite');

      let mesh = unite(parts);
      let cavities = 0;
      if (!p.keepCavities) {
        const shells = looseParts(mesh, samePlaces(mesh));
        const outer = shells.length === 1 ? shells : shells.filter((faces) => volume6(pickFaces(mesh, faces)) > 0);
        cavities = shells.length - outer.length;
        if (cavities > 0) mesh = pickFaces(mesh, outer.flat().sort((a, b) => a - b));
      }
      if (mesh.faces.length === 0) throw new Error('The hull is empty: the parts enclose no volume');
      const cleaned = p.cleanup ? cleanFaces(mesh) : null;
      if (cleaned) mesh = cleaned.mesh;
      const factor = Math.abs(into.transform.scale[0] * into.transform.scale[1] * into.transform.scale[2]);
      const hullVolume = round((volume6(mesh) / 6) * factor);
      if (left.length > 0) mesh = concatMeshes([mesh, ...left]);

      const gone = new Set(p.keepSources ? [] : objects.slice(1).map((o) => o.id));
      const warnings = [
        ...(objects.some((o) => o.mesh.weights) ? ['Skin weights are lost'] : []),
        animationWarning(state, [...gone], 'they are deleted with the united objects'),
        lostTargets(state, gone),
      ].filter((w) => w !== undefined);
      const { skin: _skin, ...unbound } = into;
      const base: SceneObject = { ...unbound, mesh, materialId, modifiers: [] };
      const hull: SceneObject = p.keepSources
        ? { ...base, id: newId(), name: nameAllocator(Object.values(state.objects).map((o) => o.name))(p.name ?? `${into.name} Hülle`) }
        : { ...base, name: p.name ?? into.name };
      const result = {
        objectId: hull.id,
        name: hull.name,
        objects: objects.length,
        parts: parts.length,
        before: { faces: meshes.reduce((sum, m) => sum + m.faces.length, 0), triangles: meshes.reduce((sum, m) => sum + sizeOf(m).triangles, 0) },
        after: sizeOf(mesh),
        volume: hullVolume,
        ...(cavities > 0 ? { cavitiesFilled: cavities } : {}),
        ...(cleaned ? { cleaned: { slivers: cleaned.slivers, joinedFaces: cleaned.joinedFaces } } : {}),
        ...(open.length > 0 ? { [p.openParts === 'close' ? 'closed' : 'skipped']: { count: open.length, first: listed } } : {}),
      };
      if (p.dryRun) {
        const { objectId: _id, ...shown } = result;
        return { dryRun: true, ...shown, ...withWarnings(warnings) };
      }
      const more = updateDocState(
        ctx,
        (s) => ({
          ...s,
          ...(p.keepSources ? { objects: { ...s.objects, [hull.id]: hull }, order: [...s.order, hull.id] } : withoutJoined(s, gone, hull)),
          selection: [hull.id],
          activeId: hull.id,
          edit: null,
        }),
        { children: 'stay' },
      );
      const bounds = worldBounds(docState(ctx), [hull.id]);
      return { ...result, bounds: bounds && describeBounds(bounds), ...(gone.size > 0 ? { removed: short([...gone]) } : {}), ...withWarnings(warnings, more) };
    },
  }),
];
