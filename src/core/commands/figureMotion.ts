// Looking at motions and checking them: a picture sheet with the paths of hands and feet, and clip.check.
import { z } from 'zod';
import { animatedState, DEFAULT_FPS } from '../animation';
import { gridContactSheet, MAX_CONTACT_TILES, projectToRect } from '../agent/sheet';
import type { ComposeTile, SheetLine } from '../agent/service';
import { requireMeshes, surfaceOf } from '../cloth/surface';
import { FREE_ONLY } from '../formats';
import { initModifiers } from '../modifiers/evaluate';
import { transformMatrix } from '../modifiers/boolean';
import { contacts, groundSpeed, insideOf, loopJumps, selfClashes, slides, travelOf, type Clash, type FootPoint } from '../motion/check';
import { boundsOfPoints, cameraAround, sampleBones } from '../motion/sample';
import { REFS_HINT, resolveObjectIds } from '../refs';
import { endBones, humanoidMap } from '../rig/boneNames';
import { limitViolations } from '../rig/limits';
import { requireBone } from '../rig/model';
import { MAT, poseMatrices } from '../rig/pose';
import { facing, stature } from '../rig/retarget';
import { IDENTITY3, mul3, rotationOf, sub, turn } from '../rig/rotation';
import { influencesOf } from '../rig/weights';
import { activeDoc } from '../state';
import { shadings, type Bone, type DocState, type Vec3 } from '../types';
import { armatureAt, armatureOf, armatureRef, clipParam, frameParam, longWork, round3, round4, roundVec, viewClip, type ArmatureObject } from './figureShared';
import { defineCommand, docState, withWarnings, type AnyCommand } from './registry';
import { boundMeshes } from './armature';

const COLORS: Record<string, string> = { LeftHand: '#4fc3f7', RightHand: '#ff8a65', LeftFoot: '#81c784', RightFoot: '#f06292' };
const MORE = ['#ffd54f', '#ba68c8', '#4db6ac', '#e57373', '#90a4ae', '#aed581'];

/** From the figure to the camera, for a figure looking along +Z with its left at +X. */
const VIEWS = { front: [0, 0.12, 1], back: [0, 0.12, -1], left: [1, 0.12, 0], right: [-1, 0.12, 0], top: [0, 1, 0.001], three_quarter: [0.7, 0.35, 0.8] } as const satisfies Record<string, Vec3>;
type ViewName = keyof typeof VIEWS;

/** Directions of the figure to directions of the world. */
const orient = (object: ArmatureObject) => {
  const world = rotationOf(transformMatrix(object.transform));
  const frame = facing(object.armature) ?? IDENTITY3;
  return (v: Vec3): Vec3 => turn(mul3(world, frame), v);
};

const boundIds = (state: DocState, id: string): string[] => boundMeshes(state, id).filter((m) => state.objects[m].visible);

/** Vertices spread over a mesh, at most `limit` of them. */
function pickVertices(count: number, limit: number): number[] {
  const step = Math.max(1, count / limit);
  return Array.from({ length: Math.min(count, limit) }, (_, i) => Math.floor(i * step));
}

export const motionCommands = [
  defineCommand({
    id: 'clip.sheet',
    title: 'Bildbogen einer Bewegung',
    description:
      'See a whole motion in one picture: frames of a clip side by side, one row per view, with the paths of hands and feet drawn over them (left hand blue, right hand orange, left foot green, right foot pink; the dot is where it is in that frame). All pictures of a row have the same camera, which shows the whole motion, so that movement on the spot and over the ground can be told apart. Seen as the figure stands: "left" is its left side. ' +
      'Without bound meshes, or with `skeleton: true`, the bones are drawn as lines. Example: { armatureId: "Human", clip: "Walk", views: ["left", "front"], count: 8 }. ' +
      'Returns the picture (or `path` with `saveTo`), the frames, and per tracked bone the length and the lowest and highest point of its path. Changes nothing.',
    params: z.object({
      armatureId: armatureRef,
      clip: clipParam,
      frames: z.array(frameParam).min(1).max(MAX_CONTACT_TILES).optional().describe('These frames. Default: `count` frames spread over the clip.'),
      count: z.number().int().min(1).max(18).default(8),
      views: z.array(z.enum(Object.keys(VIEWS) as [ViewName, ...ViewName[]])).min(1).max(6).default(['left', 'front']),
      track: z.array(z.string()).max(20).optional().describe('Bones whose paths are drawn. Default: hands and feet (found by name). [] = none.'),
      skeleton: z.boolean().optional().describe('Draw the bones over the figure. Default: only when no mesh is bound.'),
      ids: z.array(z.string()).optional().describe(`Objects to show besides the figure (the ground, a door): ${REFS_HINT}.`),
      tileWidth: z.number().int().min(96).max(1024).default(240),
      tileHeight: z.number().int().min(96).max(1024).default(320),
      shading: z.enum(shadings).default('solid'),
      saveTo: z.string().min(1).optional().describe('Absolute path of a .png file to write instead of returning the picture.'),
    }),
    history: false,
    async run(ctx, p) {
      await initModifiers().catch(() => {});
      const { viewport, agent } = ctx.services;
      if (!viewport) throw new Error('The 3D viewport is not ready yet');
      if (!agent) throw new Error('Picture sheets need the desktop editor (the agent tools service is not available)');
      if (p.saveTo && !/\.png$/i.test(p.saveTo)) throw new Error('`saveTo` must end in .png');
      const { state, clip } = viewClip(docState(ctx), p.clip);
      const object = armatureOf(state, p.armatureId);
      const frames = p.frames ?? [...new Set(Array.from({ length: p.count }, (_, i) => Math.round((i * (clip.frameCount - 1)) / Math.max(1, p.count - 1))))];
      const total = frames.length * p.views.length;
      if (total > MAX_CONTACT_TILES) throw new Error(`${frames.length} frames x ${p.views.length} views are ${total} pictures; a sheet holds at most ${MAX_CONTACT_TILES}`);
      const map = humanoidMap(object.armature);
      const nameOf = new Map([...map].map(([name, bone]) => [bone.id, name]));
      const ends = endBones(object.armature);
      const tracked: Bone[] = p.track ? p.track.map((ref) => requireBone(object.armature, ref)) : [...ends.hands, ...ends.feet];
      const colorOf = (bone: Bone, i: number) => COLORS[nameOf.get(bone.id) ?? ''] ?? MORE[i % MORE.length];

      // The whole motion decides the cameras; long clips are sampled.
      const step = Math.max(1, Math.ceil(clip.frameCount / 400));
      const all = [...new Set([...Array.from({ length: Math.ceil(clip.frameCount / step) }, (_, i) => i * step), clip.frameCount - 1, ...frames])].sort((a, b) => a - b);
      const samples = sampleBones(state, object.id, all);
      const points = samples.flatMap((s) => [...s.values()].flatMap((e) => [e.head, e.tail]));
      const meshes = boundIds(state, object.id);
      const extra = p.ids ? resolveObjectIds(state, p.ids) : [];
      // Flesh around the bones, at the frames shown.
      for (const frame of frames) {
        if (meshes.length === 0) break;
        const { surface } = surfaceOf(animatedState(state, frame), meshes);
        for (const v of pickVertices(surface.points.length / 3, 2000)) points.push([surface.points[v * 3], surface.points[v * 3 + 1], surface.points[v * 3 + 2]]);
      }
      const bounds = boundsOfPoints(points);
      if (!bounds) throw new Error(`"${object.name}" has no bones`);
      const drawBones = p.skeleton ?? meshes.length === 0;
      const direct = orient(armatureAt(state, object.id, 0));
      const cameras = p.views.map((v) => cameraAround(bounds, direct(VIEWS[v]), p.tileWidth / p.tileHeight));
      const sheet = gridContactSheet(total, p.tileWidth, p.tileHeight, frames.length);
      const doc = activeDoc(ctx.get());
      const tiles: ComposeTile[] = [];
      const pathOf = (bone: Bone) => samples.map((s) => s.get(bone.id)!.head);
      for (const [row, view] of p.views.entries()) {
        const camera = cameras[row];
        for (const [column, frame] of frames.entries()) {
          const { tile, image } = sheet.tiles[row * frames.length + column];
          const shown = animatedState({ ...state, selection: [], activeId: null, edit: null }, frame);
          const shot = await viewport.screenshot(
            { width: image.width, height: image.height, view: 'current', camera, fit: false, onlyIds: [...meshes, ...extra, ...(meshes.length + extra.length === 0 ? [object.id] : [])], shading: p.shading, xray: false, offscreen: true },
            { id: doc.id, state: shown },
          );
          const at = (q: Vec3): [number, number][] => {
            const s = projectToRect(q, camera, image);
            return s ? [[Math.round(s.x * 10) / 10, Math.round(s.y * 10) / 10]] : [];
          };
          const now = samples[all.indexOf(frame)];
          const lines: SheetLine[] = [];
          if (drawBones) for (const e of now.values()) {
            const line = [...at(e.head), ...at(e.tail)];
            if (line.length === 2) lines.push({ points: line, color: '#e6e3da', width: 2 });
          }
          tracked.forEach((bone, i) => lines.push({ points: pathOf(bone).flatMap(at), color: colorOf(bone, i), width: 1.5, dots: at(now.get(bone.id)!.head) }));
          tiles.push({ base64: shot.base64, tile, image, label: `${view} | ${frame}`, lines, ...(column === 0 && row === 0 ? { annotations: tracked.flatMap((bone, i) => at(now.get(bone.id)!.head).map(([x, y]) => ({ x, y, text: nameOf.get(bone.id) ?? bone.name, color: colorOf(bone, i) }))) } : {}) });
        }
      }
      const png = await agent.composeSheet({ width: sheet.width, height: sheet.height, labelHeight: sheet.labelHeight, fontSize: sheet.fontSize, tiles });
      const result = {
        width: sheet.width,
        height: sheet.height,
        clip: clip.clip?.name ?? 'Animation',
        frames,
        views: p.views,
        paths: tracked.map((bone, i) => {
          const path = pathOf(bone);
          const ys = path.map((q) => q[1]);
          return { bone: bone.name, color: colorOf(bone, i), length: round3(path.reduce((a, q, k) => (k === 0 ? 0 : a + Math.hypot(...sub(q, path[k - 1]))), 0)), lowest: round3(Math.min(...ys)), highest: round3(Math.max(...ys)) };
        }),
      };
      if (p.saveTo) {
        await agent.writePng(p.saveTo, png);
        return { path: p.saveTo, ...result };
      }
      return { image: { mimeType: 'image/png', base64: png }, ...result };
    },
  }),

  defineCommand({
    id: 'clip.check',
    title: 'Bewegung prüfen',
    description:
      'Check motions of a skeleton for the usual mistakes. `issues` have a `kind`: ' +
      '"foot_slide" = a foot that stands (within `contactHeight` of its lowest place, three frames or longer) moves over the ground: foot, frames, distance in meters, speed. A walk on the spot is recognised: the ground then runs under the figure with the mean speed of the standing feet (`groundSpeed`; give `speed` if you know it). ' +
      '"loop_jump" = a bone jumps from the last frame to the first (only for clips that loop; `loop` overrides): distance beyond the usual step, degrees. "duplicate_end" = the last frame equals the first, so a loop stands still for one frame. ' +
      '"below_ground" = the body goes below `groundY`. "penetration" = the body is inside one of the `obstacles` (closed meshes). "self_penetration" = body parts that are not neighbours go through each other (more than in the rest pose), e.g. a hand in the thigh. "joint_limit" = a bone beyond its limits. ' +
      'Each with frame or frames, bone, position and size, the worst first. Example: { armatureId: "Human", clips: ["Walk"], obstacles: ["Chair"] }. The body are the meshes bound to the armature; without them only the bones are checked. Changes nothing.',
    params: z.object({
      armatureId: armatureRef,
      clips: z.array(z.string()).min(1).optional().describe('Clips (ids or names). Default: the active clip.'),
      feet: z.array(z.string()).optional().describe('Foot bones, when they are not found by name; also paws.'),
      groundY: z.number().optional().describe('Height of the ground (world). Default: the lowest place of the feet in the rest pose.'),
      contactHeight: z.number().positive().max(10).optional().describe('Meters above its lowest place at which a foot still stands. Default: 1% of the leg length, at least 5 mm.'),
      slideTolerance: z.number().positive().max(10).optional().describe('Meters a standing foot may move. Default: 2.5% of the leg length.'),
      speed: z.tuple([z.number(), z.number()]).optional().describe('For motions on the spot: how the ground runs under the figure, meters per second in world X and Z.'),
      loop: z.boolean().optional(),
      meshes: z.array(z.string()).optional().describe('Which of the bound meshes are the body (leave out wide clothes). Default: all visible ones.'),
      obstacles: z.array(z.string()).optional().describe(`Closed meshes the body must stay out of: ${REFS_HINT}.`),
      self: z.boolean().default(true).describe('Check body parts against each other (needs a bound mesh).'),
      tolerance: z.number().positive().max(10).default(0.01).describe('Meters of penetration that do not count.'),
      step: z.number().int().min(1).max(1000).default(2).describe('Penetration is checked every so many frames.'),
      limit: z.number().int().min(1).max(500).default(40),
    }),
    history: false,
    concurrent: true,
    async run(ctx, p) {
      await initModifiers().catch(() => {});
      const base = docState(ctx);
      const object = armatureOf(base, p.armatureId);
      const { armature } = object;
      const leg = stature(armature);
      const contactHeight = p.contactHeight ?? Math.max(0.005, leg * 0.01);
      const slideTolerance = p.slideTolerance ?? leg * 0.025;
      const feet = p.feet ? p.feet.map((ref) => requireBone(armature, ref)) : endBones(armature).feet;
      const warnings: string[] = [];
      if (feet.length === 0) warnings.push('No feet were found by their names, so sliding was not checked: give `feet`.');
      const map = humanoidMap(armature);
      const root = map.get('Hips') ?? armature.bones.find((b) => b.id === armature.rootBone) ?? armature.bones[0];
      if (!root) throw new Error(`"${object.name}" has no bones`);
      const meshes = p.meshes ? resolveObjectIds(base, p.meshes) : boundIds(base, object.id);
      for (const id of meshes) if (base.objects[id].skin?.armatureId !== object.id) throw new Error(`"${base.objects[id].name}" is not bound to "${object.name}"`);
      const obstacles = p.obstacles ? requireMeshes(base, resolveObjectIds(base, p.obstacles), 'an obstacle') : [];
      if (meshes.length === 0 && obstacles.length > 0) warnings.push('No mesh is bound to the armature, so obstacles were not checked.');
      const name = (id: string) => armature.bones.find((b) => b.id === id)?.name ?? id;
      const index = new Map(armature.bones.map((b, i) => [b.id, i]));
      const parents = armature.bones.map((b) => (b.parentId === null ? -1 : (index.get(b.parentId) ?? -1)));
      /** Steps from one bone to another over their joints. */
      const steps = (a: number, b: number): number => {
        const up = new Map<number, number>();
        for (let at = a, n = 0; at >= 0; at = parents[at]) up.set(at, n++);
        for (let at = b, n = 0; at >= 0; at = parents[at], n++) if (up.has(at)) return n + up.get(at)!;
        return Infinity;
      };
      const resting: DocState = { ...base, objects: { ...base.objects, [object.id]: { ...object, armature: { ...armature, pose: undefined } } } };
      const restBody = meshes.length > 0 ? surfaceOf(resting, meshes) : null;
      const vertexBone = (v: number): number => {
        const part = restBody!.parts.findLast((q) => q.firstVertex <= v)!;
        const top = part.mesh.weights ? influencesOf(part.mesh.weights, v - part.firstVertex).sort((a, b) => b[1] - a[1])[0] : undefined;
        return top ? (index.get(top[0]) ?? -1) : -1;
      };
      const boneOf = restBody ? Int32Array.from({ length: restBody.surface.points.length / 3 }, (_, v) => vertexBone(v)) : new Int32Array();
      // Two joints apart at least: the crease of an elbow is no mistake.
      const apart = (a: number, b: number) => a >= 0 && b >= 0 && steps(a, b) > 2;
      const looked = restBody ? pickVertices(restBody.surface.points.length / 3, 3000) : [];
      const inside = new Set(p.self && restBody ? selfClashes(restBody.surface, looked, (v) => boneOf[v], apart, new Set(), 0).map((c) => c.vertex) : []);

      const restBones = sampleBones(resting, object.id, [0])[0];
      const footParts = (bone: Bone) => [{ part: 'heel', id: bone.id, end: 'head' as const }, { part: 'ball', id: bone.id, end: 'tail' as const }, ...armature.bones.filter((b) => b.parentId === bone.id).slice(0, 1).map((b) => ({ part: 'toe', id: b.id, end: 'tail' as const }))];
      const groundY =
        p.groundY ??
        (restBody
          ? restBody.surface.points.reduce((low, v, i) => (i % 3 === 1 && v < low ? v : low), Infinity)
          : Math.min(...(feet.length > 0 ? feet.flatMap(footParts).map((f) => restBones.get(f.id)![f.end][1]) : [...restBones.values()].flatMap((e) => [e.head[1], e.tail[1]]))));

      const views = p.clips ? p.clips.map((c) => viewClip(base, c)) : [viewClip(base, undefined)];
      type Issue = { kind: string; clip: string; size: number } & Record<string, unknown>;
      const issues: Issue[] = [];
      const clips: Record<string, unknown>[] = [];
      for (const { state, clip } of views) {
        const clipName = clip.clip?.name ?? 'Animation';
        const fps = clip.fps ?? DEFAULT_FPS;
        const frames = Array.from({ length: Math.min(clip.frameCount, 20_000) }, (_, i) => i);
        const samples = sampleBones(state, object.id, frames);
        const hips = samples.map((s) => s.get(root.id)!.head);
        const travel = travelOf(hips);
        // How far the figure gets, not counting the sway of a loop.
        const travels = Math.hypot(...travel) > leg * 0.25;

        const points: FootPoint[] = feet.flatMap((bone) => footParts(bone).map((f) => ({ foot: bone.name, part: f.part, path: samples.map((s) => s.get(f.id)![f.end]) })));
        const standing = contacts(points, contactHeight);
        let ground: Vec3 = p.speed ? [p.speed[0], 0, p.speed[1]] : [0, 0, 0];
        let onTheSpot = false;
        if (!p.speed && !travels) {
          const speed = groundSpeed(points, standing, 1 / fps);
          // Slower than a slow step it is standing with sliding feet, not walking.
          if (Math.hypot(...speed) > leg * 0.3) {
            ground = speed;
            onTheSpot = true;
          }
        }
        for (const s of slides(points, standing, ground, 1 / fps, slideTolerance)) {
          const path = points.find((q) => q.foot === s.foot && q.part === s.part)!.path;
          issues.push({ kind: 'foot_slide', clip: clipName, size: s.distance, bone: s.foot, part: s.part, frames: [s.from, s.to], distance: round3(s.distance), speed: round3(s.speed), position: roundVec(path[s.from], 3) });
        }

        const loops = p.loop ?? clip.clip?.loop ?? true;
        if (loops && frames.length >= 3) {
          const last = frames.length - 1;
          const used = [0, 1, last - 1, last];
          const turns = used.map((f) => {
            const m = poseMatrices(armatureAt(state, object.id, f).armature);
            return armature.bones.map((_, i) => rotationOf(m.subarray(i * MAT, i * MAT + MAT)));
          });
          // A figure that walks on starts again where it is: compare around the hips, height included.
          const around = used.map((f) => armature.bones.map((b): Vec3 => {
            const q = samples[f].get(b.id)!.tail;
            return travels ? [q[0] - hips[f][0], q[1], q[2] - hips[f][2]] : q;
          }));
          const moving = samples.length > 0 && armature.bones.some((b) => Math.hypot(...sub(samples[0].get(b.id)!.tail, samples[1].get(b.id)!.tail)) > leg * 1e-4);
          const same = armature.bones.every((_, i) => Math.hypot(...sub(around[0][i], around[3][i])) < leg * 1e-4);
          const jumps = loopJumps(armature.bones.map((b) => b.name), around, turns, leg * 0.01, 3);
          // The highest bone of a chain that jumps as a whole says it all; the list keeps the worst few.
          for (const j of jumps.slice(0, 8)) issues.push({ kind: 'loop_jump', clip: clipName, size: Math.max(j.distance, j.degrees / 500), bone: j.bone, frames: [last, 0], distance: round3(j.distance), degrees: round3(j.degrees), usualDegrees: round3(j.usual) });
          if (jumps.length > 8) issues.push({ kind: 'loop_jump', clip: clipName, size: 0, frames: [last, 0], message: `${jumps.length - 8} more bones jump` });
          if (same && moving) issues.push({ kind: 'duplicate_end', clip: clipName, size: 0.0001, frames: [last, 0], message: `The last frame shows the pose of the first: a loop stands still for a frame. Set frameCount to ${last} (the key on frame ${last} still closes the loop).` });
        }

        for (const bone of armature.bones) {
          if (!bone.limits) continue;
          let worst: { over: number; axis: string; frame: number; angle: number } | null = null;
          for (const frame of frames) for (const v of limitViolations(bone, armatureAt(state, object.id, frame).armature.pose?.[bone.id], 0.5)) if (!worst || v.over > worst.over) worst = { over: v.over, axis: v.axis, frame, angle: v.angle };
          if (worst) issues.push({ kind: 'joint_limit', clip: clipName, size: worst.over / 1000, bone: bone.name, frame: worst.frame, axis: worst.axis, angle: round3(worst.angle), over: round3(worst.over) });
        }

        const checked = frames.filter((f) => f % p.step === 0);
        const worst = new Map<string, { size: number; frame: number; from: number; to: number; position: Vec3; extra: Record<string, unknown> }>();
        const note = (key: string, frame: number, size: number, position: Vec3, more: Record<string, unknown>) => {
          const old = worst.get(key);
          if (!old) worst.set(key, { size, frame, from: frame, to: frame, position, extra: more });
          else worst.set(key, size > old.size ? { size, frame, from: old.from, to: frame, position, extra: more } : { ...old, to: frame });
        };
        await longWork(ctx, 'check', `clip.check ${clipName}`, checked.length, (i) => {
          const frame = checked[i];
          if (!restBody) {
            for (const [id, e] of samples[frame]) for (const q of [e.head, e.tail]) if (q[1] < groundY - p.tolerance) note(`below_ground|${name(id)}`, frame, groundY - q[1], q, {});
            return;
          }
          const shown = animatedState(state, frame);
          const body = surfaceOf(shown, meshes).surface;
          const report = (kind: string, list: readonly Clash[], more: (c: Clash) => Record<string, unknown>) => {
            const best = new Map<string, Clash>();
            for (const c of list) {
              const extra = more(c);
              const key = `${kind}|${boneOf[c.vertex] >= 0 ? armature.bones[boneOf[c.vertex]].name : ''}|${Object.values(extra).join('|')}`;
              const old = best.get(key);
              if (!old || c.depth > old.depth) best.set(key, c);
            }
            for (const [key, c] of best) note(key, frame, c.depth, c.point, more(c));
          };
          const low: Clash[] = [];
          for (let v = 0; v < body.points.length / 3; v++) {
            const y = body.points[v * 3 + 1];
            if (y < groundY - p.tolerance) low.push({ vertex: v, triangle: 0, depth: groundY - y, point: [body.points[v * 3], y, body.points[v * 3 + 2]] });
          }
          report('below_ground', low, () => ({}));
          for (const id of obstacles) report('penetration', insideOf(body, looked, surfaceOf(shown, [id]).surface, p.tolerance), () => ({ obstacle: shown.objects[id].name }));
          if (p.self) {
            const list = selfClashes(body, looked, (v) => boneOf[v], apart, inside, p.tolerance);
            // The pair once, whichever of the two parts a vertex belongs to.
            for (const c of list) {
              const [a, b] = [boneOf[c.vertex], boneOf[body.corners[c.triangle * 3]]].sort((x, y) => x - y);
              note(`self_penetration|${armature.bones[a].name}|${armature.bones[b].name}`, frame, c.depth, c.point, { other: armature.bones[b].name });
            }
          }
        });
        for (const [key, w] of worst) {
          const [kind, bone] = key.split('|');
          issues.push({ kind, clip: clipName, size: w.size, ...(bone ? { bone } : {}), ...w.extra, frame: w.frame, frames: [w.from, w.to], depth: round4(w.size), position: roundVec(w.position, 3) });
        }
        clips.push({ clip: clipName, frames: clip.frameCount, seconds: round3(clip.frameCount / fps), travel: roundVec(travel, 3), contacts: standing.filter((c) => c.part !== 'toe').length, ...(onTheSpot ? { onTheSpot: true, groundSpeed: [round3(ground[0]), round3(ground[2])] } : {}) });
      }
      const order = ['foot_slide', 'loop_jump', 'penetration', 'below_ground', 'self_penetration', 'joint_limit', 'duplicate_end'];
      const counts: Record<string, number> = {};
      for (const i of issues) counts[i.kind] = (counts[i.kind] ?? 0) + 1;
      issues.sort((a, b) => b.size - a.size || order.indexOf(a.kind) - order.indexOf(b.kind));
      return { ok: issues.length === 0, total: issues.length, counts, groundY: round4(groundY), clips, issues: issues.slice(0, p.limit).map(({ size: _size, ...rest }) => rest), ...withWarnings(warnings) };
    },
  }),
].map((c): AnyCommand => ({ ...(c as AnyCommand), formats: FREE_ONLY }));
