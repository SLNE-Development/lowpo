// Clothes for a body: fitting, weights taken over from the body, test poses, and the skin nobody sees.
import { z } from 'zod';
import { animatedState } from '../animation';
import { assertOwnMesh } from '../assets/refs';
import { fileExtension, requireBatch } from '../batch/load';
import { fitCloth, flippedTriangles } from '../cloth/fit';
import { hiddenFaces, uvMask, withMargin } from '../cloth/hidden';
import { ClothCheck, spotsOf, type Poke } from '../cloth/penetration';
import { partOf, requireMeshes, Surface, surfaceOf, type SurfacePart } from '../cloth/surface';
import { FREE_ONLY } from '../formats';
import { defaultMaterial } from '../materials';
import { shownFaceMaterial, withFaceMaterials } from '../mesh/faceMaterials';
import { deleteElements } from '../mesh/ops/delete';
import { carried } from '../mesh/ops/types';
import { triangulateFaceCorners } from '../mesh/polymesh';
import { transformMatrix } from '../modifiers/boolean';
import { initModifiers } from '../modifiers/evaluate';
import { REFS_HINT, resolveObjectIds } from '../refs';
import { humanoidMap } from '../rig/boneNames';
import { invert, isRestArmature, transformPoint } from '../rig/pose';
import { namedPose, testPoses } from '../rig/poseLibrary';
import { influencesOf, packInfluences } from '../rig/weights';
import { newId, uniqueName } from '../state';
import type { DocState, Material, MeshWeights, SceneObject, Texture, Vec3 } from '../types';
import { armatureOf, dryRunParam, longWork, round3, round4, roundVec, shortList, viewClip, withPose, type ArmatureObject } from './figureShared';
import { defineCommand, docState, updateDocState, withWarnings, type AnyCommand } from './registry';
import { boundMesh, checkBindable, skinCommands, withWeights } from './skin';

const bodyParam = z.array(z.string()).min(1).describe(`The body: ${REFS_HINT}.`);
const clothParam = z.array(z.string()).min(1).describe(`The clothes: ${REFS_HINT}.`);
const bind = skinCommands.find((c) => c.id === 'skin.bind')!;

function meshesOf(state: DocState, body: readonly string[], clothes: readonly string[], what: string): { body: string[]; clothes: string[] } {
  const garment = requireMeshes(state, resolveObjectIds(state, clothes), what);
  const skin = requireMeshes(state, resolveObjectIds(state, body).filter((id) => !garment.includes(id)), 'the body');
  return { body: skin, clothes: garment };
}

/** The armature that moves the body; the meshes have to share it. */
function armatureOfMeshes(state: DocState, ids: readonly string[]): ArmatureObject | null {
  const bound = new Set(ids.map((id) => state.objects[id].skin?.armatureId));
  if (bound.size > 1) throw new Error(`These meshes do not all follow the same armature: ${ids.map((id) => state.objects[id].name).join(', ')}`);
  const [id] = bound;
  return id === undefined ? null : armatureOf(state, id);
}

/** The document with the armature in rest pose, bound meshes in their rest shape. */
const atRest = (state: DocState, armature: ArmatureObject | null): DocState => (armature ? { ...state, objects: { ...state.objects, [armature.id]: { ...state.objects[armature.id], armature: withPose(armature.armature, {}) } } } : state);

interface TestShape {
  name: string;
  clip?: string;
  frame?: number;
  state: DocState;
}

/** The poses to try: saved and ready-made ones, and frames of clips. */
function shapesOf(state: DocState, armature: ArmatureObject, poses: readonly string[] | undefined, clips: readonly string[] | undefined, step: number): TestShape[] {
  const out: TestShape[] = [];
  const names = poses ?? (humanoidMap(armature.armature).size >= 10 ? testPoses : (armature.armature.poses ?? []).map((p) => p.name));
  for (const name of names) {
    const { bones } = namedPose(armature.armature, name);
    out.push({ name, state: { ...state, objects: { ...state.objects, [armature.id]: { ...state.objects[armature.id], armature: withPose(armature.armature, bones) } } } });
  }
  for (const ref of clips ?? []) {
    const view = viewClip(state, ref);
    const name = view.clip.clip?.name ?? 'Animation';
    for (let frame = 0; frame < view.clip.frameCount; frame += step) out.push({ name: `${name} @ ${frame}`, clip: name, frame, state: animatedState(view.state, frame) });
  }
  if (out.length === 0) throw new Error('No poses to try: give `poses` (saved with pose.save) or `clips`');
  return out;
}

const poseParams = {
  poses: z.array(z.string()).optional().describe('Saved poses (pose.save) or ready-made ones (pose.list_saved shows both). Default for human skeletons: arms down, up and forward, walking, sitting, squatting, twisting, bending; for others all saved poses. [] = none.'),
  clips: z.array(z.string()).optional().describe('Also the frames of these clips (ids or names).'),
  step: z.number().int().min(1).max(1000).default(5).describe('Every how many frames of a clip.'),
};

/** Weights at the nearest place of a skinned surface. */
function weightsAt(surface: Surface, parts: readonly SurfacePart[], triangle: number, weights: Vec3): [string, number][] {
  const part = partOf(parts, triangle);
  const mixed = new Map<string, number>();
  if (!part.mesh.weights) return [];
  weights.forEach((w, c) => {
    if (w > 0) for (const [bone, share] of influencesOf(part.mesh.weights!, surface.corners[triangle * 3 + c] - part.firstVertex)) mixed.set(bone, (mixed.get(bone) ?? 0) + share * w);
  });
  return [...mixed];
}

/** New weights for a garment from the skin below it, bone ids of the body's armature. */
function transferWeights(state: DocState, id: string, source: { surface: Surface; parts: SurfacePart[] }, maxDistance: number, smoothing: number): { weights: MeshWeights; weighted: number; far: number } {
  const garment = surfaceOf(state, [id], 'base').surface;
  const count = garment.points.length / 3;
  const lists: Map<string, number>[] = [];
  let far = 0;
  for (let v = 0; v < count; v++) {
    const p = [garment.points[v * 3], garment.points[v * 3 + 1], garment.points[v * 3 + 2]];
    const normal = garment.normalAt(v);
    const any = source.surface.nearest(p, maxDistance);
    // Between two body parts (armpit, between the legs) the one that looks the same way is the right one; the inner
    // side of a garment looks the other way, so both ways are tried.
    let best = any;
    if (any) {
      const same = [source.surface.nearest(p, any.distance * 1.5 + 0.01, normal), source.surface.nearest(p, any.distance * 1.5 + 0.01, normal.map((x) => -x))].filter((n) => n !== null);
      const outward = same.find((n) => n.signed >= 0 && n.normal[0] * normal[0] + n.normal[1] * normal[1] + n.normal[2] * normal[2] > 0);
      best = outward ?? any;
    }
    if (!best) far++;
    lists.push(new Map(best ? weightsAt(source.surface, source.parts, best.triangle, best.weights) : []));
  }
  // Seams share a place, so they share weights; smoothing runs over the edges.
  const next: Set<number>[] = Array.from({ length: count }, () => new Set());
  for (let c = 0; c < garment.corners.length; c++) {
    const [a, b] = [garment.welded[garment.corners[c]], garment.welded[garment.corners[c % 3 === 2 ? c - 2 : c + 1]]];
    if (a !== b) {
      next[a].add(b);
      next[b].add(a);
    }
  }
  let now = lists;
  for (let k = 0; k < smoothing; k++) {
    now = now.map((own, v) => {
      if (garment.welded[v] !== v || next[v].size === 0) return own;
      const out = new Map([...own].map(([b, w]) => [b, w * 0.5]));
      for (const n of next[v]) for (const [b, w] of now[n]) out.set(b, (out.get(b) ?? 0) + (w * 0.5) / next[v].size);
      return out;
    });
  }
  const bones: string[] = [];
  const slots = new Map<string, number>();
  const vertices = Array.from({ length: count }, (_, v) =>
    packInfluences(
      [...now[garment.welded[v]]].map(([bone, w]): [number, number] => {
        let i = slots.get(bone);
        if (i === undefined) slots.set(bone, (i = bones.push(bone) - 1));
        return [i, w];
      }),
    ),
  );
  return { weights: { bones, vertices }, weighted: vertices.filter((l) => l.length > 0).length, far };
}

/** Sorted numbers as "0-5,9,12-40". */
export function ranges(list: readonly number[]): string {
  const out: string[] = [];
  for (let i = 0; i < list.length; ) {
    let j = i;
    while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++;
    out.push(i === j ? `${list[i]}` : `${list[i]}-${list[j]}`);
    i = j + 1;
  }
  return out.join(',');
}

const base64 = (bytes: Uint8Array): string => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};

export const clothCommands = [
  defineCommand({
    id: 'cloth.fit',
    title: 'Kleidung anpassen',
    description:
      'Fit clothes to a body: every place of the garment that is closer to the skin than `minDistance` (or inside the body) is moved out, and skin that reaches through the middle of large garment faces pushes them out too. The movement is spread over the neighbours (`smoothing`), so folds and hems keep their shape. With `maxDistance` loose parts farther away than that are pulled in as well (a wide shirt becomes a tight one); without it they stay loose. ' +
      'Only vertex positions change: faces, UVs, materials, marks and weights stay. The body is not changed. Bound meshes are fitted in their rest shape. The garment has to have roughly the right place and size already (scene.set_transform); vertices deeper than `reach` inside the body are not found. ' +
      '`weights: true` also takes over the skin weights of the body and binds the garment to its armature (as skin.transfer_weights). Example: { ids: ["Shirt"], body: ["Body"], minDistance: 0.004, weights: true }. ' +
      'Returns per garment moved vertices, largest movement, how many were too close before and after, and the closest distance. Check poses with cloth.check afterwards. dryRun: only the report. One undo step.',
    params: z.object({
      ids: clothParam,
      body: bodyParam,
      minDistance: z.number().min(0).max(1).default(0.004).describe('Meters between skin and garment.'),
      maxDistance: z.number().positive().max(10).optional(),
      reach: z.number().positive().max(10).default(0.08).describe('How deep inside the body garment vertices are still found (meters).'),
      smoothing: z.number().int().min(0).max(50).default(3),
      iterations: z.number().int().min(1).max(100).default(8),
      weights: z.boolean().default(false),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      await initModifiers().catch(() => {});
      const state = docState(ctx);
      const { body, clothes } = meshesOf(state, p.body, p.ids, 'fitted');
      if (p.maxDistance !== undefined && p.maxDistance < p.minDistance) throw new Error('`maxDistance` must not be smaller than `minDistance`');
      for (const id of clothes) assertOwnMesh(state, state.objects[id]);
      if (clothes.some((id) => state.edit?.objectId === id)) throw new Error('A garment is in edit mode; call edit.exit first');
      const warnings: string[] = [];
      const armature = armatureOfMeshes(state, body);
      const bound = clothes.some((id) => state.objects[id].skin) || p.weights;
      if (armature && !bound && !isRestArmature(armature.armature)) warnings.push('The body is posed and the garment is not bound: it was fitted to the pose shown. To bind it afterwards, reset the pose (pose.reset) and fit in the rest pose.');
      const skin = surfaceOf(state, body, bound ? 'rest' : 'posed').surface;
      const report: Record<string, unknown>[] = [];
      const meshes = new Map<string, SceneObject['mesh']>();
      await longWork(ctx, 'other', 'cloth.fit', clothes.length, (i) => {
        const obj = state.objects[clothes[i]];
        const cloth = surfaceOf(state, [obj.id], 'base').surface;
        const result = fitCloth(cloth, skin, p);
        const back = invert(transformMatrix(obj.transform));
        if (!back) throw new Error(`"${obj.name}" has a scale of 0`);
        const positions = [...obj.mesh.positions];
        for (let v = 0; v < positions.length; v += 3) {
          // Vertices that stayed keep their exact numbers.
          if (Math.hypot(result.points[v] - cloth.points[v], result.points[v + 1] - cloth.points[v + 1], result.points[v + 2] - cloth.points[v + 2]) < 1e-9) continue;
          const q = transformPoint(back, [result.points[v], result.points[v + 1], result.points[v + 2]]);
          for (let a = 0; a < 3; a++) positions[v + a] = Math.round(q[a] * 1e7) / 1e7 + 0;
        }
        meshes.set(obj.id, { ...obj.mesh, positions });
        const flipped = flippedTriangles(cloth, result.points);
        if (result.after > 0) warnings.push(`"${obj.name}": ${result.after} vertices are still closer than ${p.minDistance} m; try more \`iterations\` or a larger \`reach\`, or place the garment better first.`);
        if (flipped > 0) warnings.push(`"${obj.name}": ${flipped} triangles turned over; the garment was probably far inside the body there.`);
        if (obj.modifiers.length > 0) warnings.push(`"${obj.name}" has modifiers: the mesh before them was fitted.`);
        report.push({ id: obj.id, name: obj.name, vertices: positions.length / 3, moved: result.moved, maxMove: round4(result.maxMove), tooCloseBefore: result.before, tooCloseAfter: result.after, closestBefore: round4(result.closestBefore), closestAfter: round4(result.closestAfter) });
      });
      if (!p.dryRun) {
        updateDocState(ctx, (s) => ({ ...s, objects: { ...s.objects, ...Object.fromEntries([...meshes].map(([id, mesh]) => [id, { ...s.objects[id], mesh }])) } }));
        if (p.weights) await skinTransfer.run(ctx, skinTransfer.params.parse({ ids: clothes, from: body }));
      }
      return { ...(p.dryRun ? { dryRun: true } : {}), clothes: report, ...withWarnings(warnings) };
    },
  }),

  defineCommand({
    id: 'cloth.check',
    title: 'Kleidung in Posen prüfen',
    description:
      'Move a dressed figure through test poses and find where skin comes through the clothes or clothes sink into the body. Body and clothes must be bound to the same armature. What is covered is taken from the rest pose, so an open collar is no error, and an arm that touches the trunk is none either. ' +
      'Example: { body: ["Body"], ids: ["Shirt", "Trousers"], clips: ["Walk"] }. Returns `ok` and per pose with errors the deepest `spots`: kind ("skin" = skin shows outside, "cloth" = garment inside the body), position (world, in that pose), depth in meters, the nearest bone, garment and the number of vertices; plus `uncovered` = covered skin that is bare in the pose (a sleeve that slid up). Cures: cloth.fit with more distance, better weights (skin.transfer_weights), or taking hidden skin away (cloth.hidden_skin). Changes nothing.',
    params: z.object({
      body: bodyParam,
      ids: clothParam,
      ...poseParams,
      tolerance: z.number().min(0).max(1).default(0.002).describe('Depth in meters that does not count.'),
      reach: z.number().positive().max(1).default(0.1).describe('Up to this distance (meters) skin counts as covered by a garment, and up to this depth errors are found.'),
      limit: z.number().int().min(1).max(100).default(5).describe('Spots per pose.'),
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      await initModifiers().catch(() => {});
      const state = docState(ctx);
      const { body, clothes } = meshesOf(state, p.body, p.ids, 'checked');
      const armature = armatureOfMeshes(state, body);
      if (!armature) throw new Error('The body is not bound to an armature (skin.bind)');
      for (const id of clothes) if (state.objects[id].skin?.armatureId !== armature.id) throw new Error(`"${state.objects[id].name}" is not bound to the armature of the body, "${armature.name}" (skin.transfer_weights)`);
      const shapes = shapesOf(state, armature, p.poses, p.clips, p.step);
      const still = atRest(state, armature);
      const rest = { body: surfaceOf(still, body), cloth: surfaceOf(still, clothes) };
      const check = new ClothCheck(rest.body.surface, rest.cloth.surface, p.reach, p.tolerance);
      if (check.covered.length === 0) throw new Error(`The clothes cover no skin within ${p.reach} m`);
      const boneName = (poke: Poke): string | null => {
        const v = poke.kind === 'skin' ? poke.vertex : rest.body.surface.corners[poke.triangle! * 3];
        const part = rest.body.parts.findLast((q) => q.firstVertex <= v)!;
        const top = part.mesh.weights ? influencesOf(part.mesh.weights, v - part.firstVertex).sort((a, b) => b[1] - a[1])[0] : undefined;
        return top ? (armature.armature.bones.find((b) => b.id === top[0])?.name ?? null) : null;
      };
      const garmentName = (poke: Poke, cloth: Surface): string => {
        if (clothes.length === 1) return state.objects[clothes[0]].name;
        if (poke.kind === 'cloth') return state.objects[rest.cloth.parts.findLast((q) => q.firstVertex <= poke.vertex)!.id].name;
        const near = cloth.nearest(poke.point);
        return near ? state.objects[partOf(rest.cloth.parts, near.triangle).id].name : '';
      };
      const results: { pose: string; frame?: number; maxDepth: number; vertices: number; uncovered: number; spots: unknown[] }[] = [];
      let worst = 0;
      await longWork(ctx, 'check', 'cloth.check', shapes.length, (i) => {
        const shape = shapes[i];
        const cloth = surfaceOf(shape.state, clothes).surface;
        const { pokes, uncovered } = check.at(surfaceOf(shape.state, body).surface, cloth);
        if (pokes.length === 0 && uncovered === 0) return;
        const spots = spotsOf(pokes, 0.06);
        const maxDepth = spots[0]?.depth ?? 0;
        worst = Math.max(worst, maxDepth);
        results.push({
          pose: shape.clip ?? shape.name,
          ...(shape.frame !== undefined ? { frame: shape.frame } : {}),
          maxDepth: round4(maxDepth),
          vertices: pokes.length,
          uncovered,
          spots: spots.slice(0, p.limit).map((s) => ({ kind: s.kind, position: roundVec(s.point, 3), depth: round4(s.depth), bone: boneName(s), garment: garmentName(s, cloth), vertices: s.count })),
        });
      });
      const bad = results.filter((r) => r.vertices > 0).sort((a, b) => b.maxDepth - a.maxDepth);
      const list = shortList(bad, 40);
      return {
        ok: bad.length === 0,
        posesChecked: shapes.length,
        coveredVertices: check.covered.length,
        maxDepth: round4(worst),
        poses: list.items,
        ...(list.more ? { more: list.more } : {}),
        ...(results.some((r) => r.uncovered > 0) ? { bare: shortList(results.filter((r) => r.uncovered > 0).map((r) => ({ pose: r.pose, ...(r.frame !== undefined ? { frame: r.frame } : {}), vertices: r.uncovered })), 20).items } : {}),
        ...withWarnings(check.insideAtRest > 0 ? [`${check.insideAtRest} garment vertices are inside the body in the rest pose already: run cloth.fit first.`] : undefined),
      };
    },
  }),

  defineCommand({
    id: 'cloth.hidden_skin',
    title: 'Verdeckte Haut finden',
    description:
      'Find the faces of a body that clothes hide completely: from no place on them a direction leads out (rays over the whole half sphere), and at least `margin` meters away from skin that can be seen, so that hems have skin under them. With `poses` / `clips` only faces that stay hidden in all of them count. ' +
      '`output`: "report" (only the numbers; default), "select" (edit mode on the body with these faces selected), "material" (the faces get a material of their own named `name`, which stays with them when the mesh is edited, and which a game can switch off), "mask" (a black and white texture over the UVs of the body, white = hidden; needs UVs), "delete" (removes the faces: fewer triangles and nothing can poke through; the clothes must then always be worn). `saveTo` also writes the face numbers to a .json file. ' +
      'Face numbers are those of the base mesh. Example: { body: "Body", ids: ["Shirt", "Trousers"], poses: ["sit", "arms_up"], output: "delete" }. Returns the number and share of hidden faces, area, and the faces as ranges when they are short. dryRun: only the report. One undo step.',
    params: z.object({
      body: z.string().describe('The body mesh (id or exact name).'),
      ids: clothParam,
      poses: poseParams.poses.describe('Saved or ready-made poses in which the skin must stay hidden too. Default: only the rest pose.'),
      clips: poseParams.clips,
      step: poseParams.step,
      margin: z.number().min(0).max(1).default(0.02),
      reach: z.number().positive().max(10).default(0.3).describe('A garment farther above the skin than this does not hide it.'),
      rays: z.number().int().min(8).max(500).default(48),
      output: z.enum(['report', 'select', 'material', 'mask', 'delete']).default('report'),
      name: z.string().min(1).default('Hidden Skin').describe('Name of the material or texture.'),
      maskSize: z.number().int().min(16).max(8192).default(1024),
      saveTo: z.string().optional().describe('A .json file for the face numbers (replaced if it exists).'),
      dryRun: dryRunParam,
    }),
    async run(ctx, p) {
      await initModifiers().catch(() => {});
      const state = docState(ctx);
      const found = meshesOf(state, [p.body], p.ids, 'the clothes');
      if (found.body.length !== 1) throw new Error('`body` must be one mesh');
      const [id] = found.body;
      const obj = state.objects[id];
      if (p.output !== 'report') assertOwnMesh(state, obj);
      if (p.output === 'mask' && !obj.mesh.uvs) throw new Error(`"${obj.name}" has no UVs for a mask (uv.unwrap)`);
      if (p.output === 'mask' && !ctx.services.imaging) throw new Error('The image service is not ready yet');
      if (p.output === 'delete' && state.edit?.objectId === id) throw new Error(`"${obj.name}" is in edit mode; call edit.exit first`);
      if (p.saveTo && fileExtension(p.saveTo) !== 'json') throw new Error('`saveTo` must end in .json');
      const armature = armatureOfMeshes(state, [id]);
      const shapes: TestShape[] = [{ name: 'rest', state: atRest(state, armature) }];
      if (p.poses?.length || p.clips?.length) {
        if (!armature) throw new Error(`"${obj.name}" is not bound to an armature, so it cannot take poses`);
        shapes.push(...shapesOf(state, armature, p.poses ?? [], p.clips, p.step));
      }
      let hidden: boolean[] | undefined;
      const area = new Float64Array(obj.mesh.faces.length);
      await longWork(ctx, 'other', 'cloth.hidden_skin', shapes.length, (i) => {
        // Faces are those of the base mesh, moved by the bones; modifiers do not count for the body.
        const bare: DocState = { ...shapes[i].state, objects: { ...shapes[i].state.objects, [id]: { ...shapes[i].state.objects[id], modifiers: [] } } };
        const body = surfaceOf(bare, [id]).surface;
        const cloth = surfaceOf(shapes[i].state, found.clothes).surface;
        const now = hiddenFaces(obj.mesh, body.points, 0, body, cloth, { rays: p.rays, lowest: 8, reach: p.reach }, hidden);
        hidden = withMargin(obj.mesh, body.points, 0, now, p.margin);
        if (i === 0) for (let t = 0; t < body.count; t++) {
          const q = body.positions.subarray(t * 9, t * 9 + 9);
          const [u, v] = [[q[3] - q[0], q[4] - q[1], q[5] - q[2]], [q[6] - q[0], q[7] - q[1], q[8] - q[2]]];
          area[body.faces[t]] += Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
        }
      });
      const flags = hidden!;
      const faces = flags.flatMap((on, f) => (on ? [f] : []));
      const text = ranges(faces);
      const warnings: string[] = [];
      if (obj.modifiers.length > 0) warnings.push('The body has modifiers: the faces are those of the mesh before them.');
      const out: Record<string, unknown> = {};
      if (faces.length === 0) warnings.push('No face is hidden completely. The body may need smaller faces under the clothes, or `margin` is too large.');
      else if (!p.dryRun) {
        if (p.output === 'select') {
          updateDocState(ctx, (s) => ({ ...s, selection: [id], activeId: id, edit: { objectId: id, elementMode: 'face', vertices: [], edges: [], faces } }));
        } else if (p.output === 'delete') {
          const result = deleteElements(obj.mesh, { faces });
          if (result.mesh.faces.length === 0) throw new Error('Every face of the body is hidden, so nothing would be left');
          updateDocState(ctx, (s) => ({ ...s, objects: { ...s.objects, [id]: { ...s.objects[id], mesh: carried(obj.mesh, result) } } }));
        } else if (p.output === 'material') {
          const base = obj.materialId === null ? undefined : state.materials[obj.materialId];
          const old = Object.values(state.materials).find((m) => m.name === p.name);
          const material: Material = old ?? { ...(base ?? { ...defaultMaterial, maps: {} }), id: newId(), name: p.name };
          // Faces marked by an earlier run that are seen now go back to the material of the object.
          const list = obj.mesh.faces.map((_, f) => (flags[f] ? material.id : (shownFaceMaterial(obj.mesh, f, null) === material.id ? null : (obj.mesh.faceMaterials?.[f] ?? null))));
          if (obj.materialId === material.id) throw new Error(`The body itself has the material "${p.name}"; choose another \`name\``);
          updateDocState(ctx, (s) => ({ ...s, materials: { ...s.materials, [material.id]: material }, objects: { ...s.objects, [id]: { ...s.objects[id], mesh: withFaceMaterials(obj.mesh, list) } } }));
          out.materialId = material.id;
        } else if (p.output === 'mask') {
          const { bits, pixels } = uvMask(obj.mesh, flags, p.maskSize, (f) => {
            const list: number[] = [];
            triangulateFaceCorners(obj.mesh, obj.mesh.faces[f], list);
            return list;
          });
          const size = p.maskSize;
          const blank: Texture = { id: newId(), name: uniqueName(Object.values(state.textures).map((t) => t.name), p.name), mimeType: 'image/png', data: await ctx.services.imaging!.blank(size, size, '#000000'), width: size, height: size };
          const { flattened } = await ctx.services.imaging!.pixelEdit(blank, null, { op: 'fill', mode: 'all', paint: { color: '#ffffff', opacity: 1, blend: 'default', lockAlpha: false, erase: false }, selection: [{ shape: 'mask', x: 0, y: 0, width: size, height: size, bits: base64(bits) }] });
          updateDocState(ctx, (s) => ({ ...s, textures: { ...s.textures, [blank.id]: { ...blank, data: flattened } } }));
          Object.assign(out, { textureId: blank.id, texture: blank.name, whitePixels: pixels });
        }
      }
      if (p.saveTo && !p.dryRun) {
        await requireBatch(ctx.services).files.writeText(p.saveTo, `${JSON.stringify({ object: obj.name, faceCount: obj.mesh.faces.length, faces })}\n`);
        out.savedTo = p.saveTo;
      }
      const total = area.reduce((a, b) => a + b, 0);
      return {
        id,
        ...(p.dryRun ? { dryRun: true } : {}),
        output: p.output,
        hidden: faces.length,
        of: obj.mesh.faces.length,
        area: round4(faces.reduce((a, f) => a + area[f], 0)),
        share: round3(total > 0 ? faces.reduce((a, f) => a + area[f], 0) / total : 0),
        shapesChecked: shapes.length,
        ...(text.length <= 2000 ? { faces: text } : { faces: `${text.slice(0, 200)}...`, note: 'The list is long: use saveTo for all face numbers.' }),
        ...out,
        ...withWarnings(warnings),
      };
    },
  }),
];

const skinTransfer = defineCommand({
  id: 'skin.transfer_weights',
  title: 'Gewichte übertragen',
  description:
    'Give meshes (clothes, hair, armour) the skin weights of a body below them: every vertex takes the weights of the nearest place on the body, mixed between the corners of that face, preferring skin that looks the same way as the garment (inner arm and trunk are not mixed up). The meshes are bound to the armature of the body and become its children (as skin.bind). Both are compared in their rest shape, so place the garment over the body in the rest pose. `smoothing` evens the weights out over the edges of the garment. ' +
    '`rigidBone` instead makes the whole mesh follow one bone (a helmet, a buckle). Example: { ids: ["Shirt"], from: ["Body"] }. Returns weighted vertices per mesh, and how many had no skin within `maxDistance` (they follow the armature object). dryRun: only the report. One undo step.',
  params: z.object({
    ids: z.array(z.string()).min(1).describe(`Meshes that get the weights: ${REFS_HINT}.`),
    from: bodyParam,
    maxDistance: z.number().positive().max(100).default(0.3),
    smoothing: z.number().int().min(0).max(50).default(1),
    rigidBone: z.string().optional(),
    dryRun: dryRunParam,
  }),
  async run(ctx, p) {
    await initModifiers().catch(() => {});
    const state = docState(ctx);
    const { body, clothes } = meshesOf(state, p.from, p.ids, 'weighted');
    const armature = armatureOfMeshes(state, body);
    if (!armature) throw new Error('The body is not bound to an armature (skin.bind)');
    for (const id of clothes) checkBindable(state, state.objects[id]);
    const source = surfaceOf(state, body, 'rest');
    if (!p.rigidBone && !source.parts.some((q) => q.mesh.weights?.vertices.some((v) => v.length > 0))) throw new Error('The body has no weights to take over (skin.auto_weights)');
    const results = new Map<string, ReturnType<typeof transferWeights>>();
    for (const id of clothes) {
      if (p.rigidBone) {
        const bone = armature.armature.bones.find((b) => b.id === p.rigidBone || b.name === p.rigidBone);
        if (!bone) throw new Error(`There is no bone "${p.rigidBone}" in "${armature.name}"`);
        const count = state.objects[id].mesh.positions.length / 3;
        results.set(id, { weights: { bones: [bone.id], vertices: Array.from({ length: count }, () => [0, 1]) }, weighted: count, far: 0 });
      } else results.set(id, transferWeights(state, id, source, p.maxDistance, p.smoothing));
    }
    const notes: string[] = [];
    if (!p.dryRun) {
      const fresh = clothes.filter((id) => state.objects[id].skin?.armatureId !== armature.id);
      if (fresh.length > 0) notes.push(...(((await bind.run(ctx, { ids: fresh, armatureId: armature.id, weights: 'empty' })) as { warnings?: string[] }).warnings ?? []));
      updateDocState(ctx, (s) => ({ ...s, objects: { ...s.objects, ...Object.fromEntries([...results].map(([id, r]) => [id, withWeights(s.objects[id], r.weights)])) } }));
      for (const id of clothes) boundMesh(docState(ctx), id);
    }
    const far = [...results].filter(([, r]) => r.far > 0);
    if (far.length > 0) notes.push(`No skin within ${p.maxDistance} m for ${far.map(([id, r]) => `${r.far} vertices of "${state.objects[id].name}"`).join(', ')}.`);
    return { armatureId: armature.id, ...(p.dryRun ? { dryRun: true } : {}), meshes: [...results].map(([id, r]) => ({ id, name: state.objects[id].name, weighted: r.weighted, bones: r.weights.bones.length, withoutSkin: r.far })), ...withWarnings(notes) };
  },
});

export const figureClothCommands = [...clothCommands, skinTransfer].map((c): AnyCommand => ({ ...(c as AnyCommand), formats: FREE_ONLY }));
