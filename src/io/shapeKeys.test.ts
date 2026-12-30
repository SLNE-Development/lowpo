// Shape keys as glTF morph targets: written files are loaded with three's GLTFLoader, as another application would, and
// imported again.
import { AnimationMixer, LoopOnce, type Mesh, type Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { animatedState } from '../core/animation';
import { commandsById } from '../core/commands';
import { runCommand, type CommandContext } from '../core/commands/registry';
import { shapedMesh } from '../core/mesh/shapeKeys';
import { initModifiers } from '../core/modifiers/evaluate';
import { activeDoc, createAppState, withDoc } from '../core/state';
import type { AppState, SceneObject, Vec3 } from '../core/types';
import { fromBase64 } from './bytes';
import { createExporter, createImporter } from './index';

/* eslint-disable @typescript-eslint/no-explicit-any */
let app: AppState;
const ctx: CommandContext = {
  get: () => app,
  set: (update) => {
    app = update(app);
  },
  services: { viewport: null, exporter: createExporter(), importer: createImporter() },
};
const run = async (id: string, params?: unknown): Promise<any> => runCommand(commandsById.get(id)!, ctx, params);
const state = () => activeDoc(app).state;

beforeAll(() => initModifiers());
beforeEach(() => {
  app = createAppState();
});

function change(id: string, more: Partial<SceneObject>): void {
  const doc = activeDoc(app);
  app = withDoc(app, { ...doc, state: { ...doc.state, objects: { ...doc.state.objects, [id]: { ...doc.state.objects[id], ...more } } } });
}

async function head(): Promise<string> {
  const { id } = await run('scene.add_primitive', { type: 'cube', name: 'Kopf', position: [1, 0, 0] });
  await run('shape_key.add', { id, name: 'Lächeln', offsets: [{ vertex: 0, offset: [0, 0.5, 0] }], value: 0.4 });
  await run('shape_key.add', { id, name: 'Blinzeln', offsets: [{ vertex: 6, offset: [0.25, 0, 1] }] });
  return id;
}

async function load(): Promise<{ meshes: Mesh[]; base64: string; warnings: string[] }> {
  const { base64, warnings } = await run('export.file', { format: 'glb' });
  const gltf = await new GLTFLoader().parseAsync(fromBase64(base64).buffer as ArrayBuffer, '');
  const meshes: Mesh[] = [];
  gltf.scene.traverse((node: Object3D) => {
    if ((node as Mesh).isMesh) meshes.push(node as Mesh);
  });
  return { meshes, base64, warnings: warnings ?? [] };
}

const distinct = (points: Iterable<number[]>) => [...new Set([...points].map((p) => p.map((v) => (Math.round(v * 1e5) / 1e5 + 0).toFixed(5)).join()))].sort();
const vertices = (positions: ArrayLike<number>) => Array.from({ length: positions.length / 3 }, (_, v): Vec3 => [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]]);

/** Every vertex as another application shows it, with these influences. */
function shown(meshes: Mesh[], influences: number[]) {
  const out: number[][] = [];
  for (const { geometry } of meshes) {
    const p = geometry.getAttribute('position');
    for (let v = 0; v < p.count; v++) {
      const q = [p.getX(v), p.getY(v), p.getZ(v)];
      geometry.morphAttributes.position!.forEach((t, i) => [t.getX(v), t.getY(v), t.getZ(v)].forEach((d, k) => (q[k] += d * influences[i])));
      out.push(q);
    }
  }
  return distinct(out);
}

describe('morph targets', () => {
  it('are written with names and values, and come back', async () => {
    const id = await head();
    const { mesh } = state().objects[id];
    const { meshes, base64, warnings } = await load();
    expect(warnings).toEqual([]);
    expect(meshes).toHaveLength(1);
    expect(Object.keys(meshes[0].morphTargetDictionary!)).toEqual(['Lächeln', 'Blinzeln']);
    expect(meshes[0].morphTargetInfluences![0]).toBeCloseTo(0.4, 6);
    expect(shown(meshes, [0.4, 0])).toEqual(distinct(vertices(shapedMesh(mesh).positions)));
    expect(shown(meshes, [0, 1])).toEqual(distinct(vertices(mesh.positions.map((v, i) => v + mesh.shapes![1].offsets[i]))));

    app = createAppState();
    await run('import.file', { format: 'glb', base64, name: 'Kopf.glb' });
    const back = Object.values(state().objects)[0].mesh;
    expect(back.faces).toHaveLength(6);
    expect(back.shapes!.map((s) => s.name)).toEqual(['Lächeln', 'Blinzeln']);
    expect(back.shapes![0].value).toBeCloseTo(0.4, 6);
    expect(distinct(vertices(shapedMesh(back).positions))).toEqual(distinct(vertices(shapedMesh(mesh).positions)));
  });

  it('are on every part of an object with several materials', async () => {
    const id = await head();
    const { id: material } = await run('material.create', { name: 'Rot', baseColor: '#ff0000' });
    const { mesh } = state().objects[id];
    change(id, { mesh: { ...mesh, faceMaterials: [material, null, null, null, null, material] } });
    const { meshes, base64 } = await load();
    expect(meshes).toHaveLength(2);
    for (const part of meshes) expect(part.geometry.morphAttributes.position).toHaveLength(2);
    expect(shown(meshes, [1, 0])).toEqual(distinct(vertices(mesh.positions.map((v, i) => v + mesh.shapes![0].offsets[i]))));
    app = createAppState();
    await run('import.file', { format: 'glb', base64, name: 'Kopf.glb' });
    for (const obj of Object.values(state().objects)) if (obj.mesh.faces.length > 0) expect(obj.mesh.shapes).toHaveLength(2);
  });

  it('are animated as weights', async () => {
    const id = await head();
    await run('anim.set_range', { fps: 10, frameCount: 20 });
    await run('shape_key.set_key', { id, frame: 0, values: { Blinzeln: 0 }, interpolation: 'smooth' });
    await run('shape_key.set_key', { id, frame: 10, values: { Blinzeln: 1 }, interpolation: 'step' });
    await run('shape_key.set_key', { id, frame: 15, values: { Blinzeln: 0.5 } });
    const { base64 } = await run('export.file', { format: 'glb' });
    const gltf = await new GLTFLoader().parseAsync(fromBase64(base64).buffer as ArrayBuffer, '');
    const mixer = new AnimationMixer(gltf.scene);
    const action = mixer.clipAction(gltf.animations[0]);
    action.setLoop(LoopOnce, 1);
    action.clampWhenFinished = true;
    action.play();
    let mesh!: Mesh;
    gltf.scene.traverse((node: Object3D) => {
      if ((node as Mesh).isMesh) mesh = node as Mesh;
    });
    for (const frame of [0, 3, 5, 8, 10, 13, 15, 19]) {
      mixer.setTime(frame / 10);
      const expected = animatedState(state(), frame).objects[id].mesh.shapes!.map((s) => s.value);
      mesh.morphTargetInfluences!.forEach((v, i) => expect(v).toBeCloseTo(expected[i], 4));
    }
  });

  it('go together with a skin', async () => {
    const id = await head();
    const arm = await run('armature.create', { name: 'Skelett', bones: [{ name: 'Hals', head: [1, -1, 0], tail: [1, 1, 0] }] });
    await run('skin.bind', { ids: [id], armatureId: arm.id, weights: 'envelope' });
    expect(state().objects[id].skin).toBeDefined();
    const { meshes, base64 } = await load();
    expect((meshes[0] as any).isSkinnedMesh).toBe(true);
    expect(meshes[0].geometry.morphAttributes.position).toHaveLength(2);
    app = createAppState();
    await run('import.file', { format: 'glb', base64, name: 'Kopf.glb' });
    const back = Object.values(state().objects).find((o) => o.mesh.faces.length > 0)!;
    expect(back.skin).toBeDefined();
    expect(back.mesh.shapes!.map((s) => s.name)).toEqual(['Lächeln', 'Blinzeln']);
  });
});
