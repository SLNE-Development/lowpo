// Editing meshes without edit mode: materials per face, saved selections, mesh.edit with feature selections, tidying;
// joining and separating objects is in joinSeparate.ts.
import { z } from 'zod';
import { cleanFaces } from '../mesh/cleanFaces';
import { assignMaterial, checkedName, editStepSchema, runSteps, STEPS_HINT } from '../mesh/editSteps';
import { shownFaceMaterial, withFaceMaterials } from '../mesh/faceMaterials';
import { edgeSelectSchema, faceSelectSchema, SELECT_HINT, selectionNames, Selector, vertexSelectSchema } from '../mesh/faceSelect';
import { faceArea, faceCentroid, position } from '../mesh/ops/util';
import { selectedFaces, selectionFromElements } from '../mesh/selection';
import { resolveMaterialId } from '../refs';
import type { DocState, PolyMesh, SceneObject, Vec3 } from '../types';
import { joinSeparateCommands } from './joinSeparate';
import { dryRunParam, idsParam, inSpace, manyObjects, materialContext, materialName, oneObject, sizeOf, spaceParam } from './meshTargets';
import { defineCommand, docState, updateDocState, type AnyCommand } from './registry';

const objectParam = z.string().optional().describe('Object id or name. Default: the object in edit mode, else the active object.');
const round = (v: number) => Math.round(v * 1e6) / 1e6 + 0;

const withObjects = (state: DocState, objects: readonly SceneObject[]): DocState => ({ ...state, objects: { ...state.objects, ...Object.fromEntries(objects.map((o) => [o.id, o])) } });

/** The box around some vertices. */
function boundsOfVertices(mesh: PolyMesh, vertices: Iterable<number>): { min: Vec3; max: Vec3 } | null {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const v of vertices) {
    position(mesh, v).forEach((c, a) => {
      min[a] = Math.min(min[a], c);
      max[a] = Math.max(max[a], c);
    });
  }
  return min[0] === Infinity ? null : { min: min.map(round) as unknown as Vec3, max: max.map(round) as unknown as Vec3 };
}

const areaOf = (mesh: PolyMesh, faces: readonly number[]) => round(faces.reduce((sum, f) => sum + faceArea(mesh, mesh.faces[f]), 0));

/** The faces a command works on when none are described: those selected in edit mode. */
function editedFaces(state: DocState, object: SceneObject): number[] | null {
  return state.edit?.objectId === object.id ? selectedFaces(object.mesh, state.edit) : null;
}

export const meshEditCommands: readonly AnyCommand[] = [
  defineCommand({
    id: 'mesh.assign_material',
    title: 'Material auf Flächen legen',
    description:
      'Give a material to single faces of objects, without edit mode. `select` describes the faces (default: the faces selected in edit mode, else all). ' +
      `${SELECT_HINT} materialId null gives the faces back the material of their object. An object whose faces all show the same material afterwards simply gets it as its own. The mesh, UVs and marks do not change; exports write one part per material. ` +
      'To exchange one material for another everywhere use material.replace. Not for placed assets and cuboids. Returns per object how many faces were chosen and changed, their area and the materials of the object. One undo step. ' +
      'Example: { ids: ["House"], select: { direction: { toward: [0, 1, 0], angle: 60 } }, materialId: "Roof tiles" }.',
    params: z.object({
      ids: idsParam('Default: the object in edit mode, else the current selection.'),
      select: faceSelectSchema.optional(),
      materialId: z.string().nullable().describe('Material id or name; null = the material of the object.'),
      space: spaceParam,
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      const state = docState(ctx);
      const objects = manyObjects(state, p.ids ?? (state.edit ? [state.edit.objectId] : undefined), 'give materials');
      const id = p.materialId === null ? null : resolveMaterialId(state, p.materialId);
      const changed: SceneObject[] = [];
      let total = 0;
      const results = objects.map((object) => {
        const { mesh } = inSpace(object, p.space);
        const selector = new Selector({ mesh, ...materialContext(state, object) });
        const faces = p.select ? selector.faces(p.select) : (editedFaces(state, object) ?? selector.faces({ all: true }));
        total += faces.length;
        let next: SceneObject = { ...object, mesh: assignMaterial(object.mesh, faces, id, object.materialId) };
        const shown = next.mesh.faces.map((_, f) => shownFaceMaterial(next.mesh, f, object.materialId));
        const differs = faces.filter((f) => shown[f] !== shownFaceMaterial(object.mesh, f, object.materialId)).length;
        const materials = [...new Set(shown)];
        // Not when all faces were given back to the object: then they show its material anyway.
        if (materials.length === 1 && materials[0] !== null && next.mesh.faceMaterials) next = { ...next, materialId: materials[0], mesh: withFaceMaterials(next.mesh, undefined) };
        if (differs > 0 || next.mesh !== object.mesh) changed.push(next);
        return { objectId: object.id, name: object.name, faces: faces.length, changed: differs, area: areaOf(mesh, faces), materials: materials.map((m) => materialName(state, m)) };
      });
      if (total === 0) throw new Error('No face of the objects matches the selection');
      if (!p.dryRun && changed.length > 0) updateDocState(ctx, (s) => withObjects(s, changed));
      return { ...(p.dryRun ? { dryRun: true } : {}), material: materialName(state, id), faces: total, count: results.length, objects: results.slice(0, 50) };
    },
  }),

  defineCommand({
    id: 'mesh.find_elements',
    title: 'Elemente nach Merkmalen finden',
    history: false,
    description:
      'Find faces (`select`), edges (`edges`) or vertices (`vertices`) of an object by their features and report how many there are, their area or length, the box around them and the first of them: to test a selection before mesh.edit, mesh.assign_material or scene.separate. Changes nothing. ' +
      `${SELECT_HINT} Edge selections: all, edges, of / outline (a face selection), angle { min, max }, boundary, marked "seam" | "sharp", materialBorder, length, along { axis, angle }, box, near, and / or / not. Vertex selections: all, vertices, of, boundary, box, near, and / or / not. ` +
      'Give one of the three. It looks at the base mesh, before modifiers. Example: { objectId: "Table", edges: { angle: { min: 60 }, along: { axis: [0, 1, 0] } } }.',
    params: z.object({
      objectId: objectParam,
      select: faceSelectSchema.optional(),
      edges: edgeSelectSchema.optional(),
      vertices: vertexSelectSchema.optional(),
      space: spaceParam,
      limit: z.number().int().min(0).max(5000).default(50).describe('How many elements to list.'),
    }),
    run(ctx, p) {
      const state = docState(ctx);
      const object = oneObject(state, p.objectId, 'search');
      if ([p.select, p.edges, p.vertices].filter((s) => s !== undefined).length !== 1) throw new Error('Give exactly one of select (faces), edges or vertices');
      const { mesh } = inSpace(object, p.space);
      const selector = new Selector({ mesh, ...materialContext(state, object) });
      const head = { objectId: object.id, name: object.name };
      if (p.select) {
        const faces = selector.faces(p.select);
        const first = faces.slice(0, p.limit).map((f) => ({ face: f, center: faceCentroid(mesh, mesh.faces[f]).map(round), area: areaOf(mesh, [f]) }));
        return { ...head, count: faces.length, of: mesh.faces.length, area: areaOf(mesh, faces), bounds: boundsOfVertices(mesh, faces.flatMap((f) => mesh.faces[f])), first, truncated: faces.length > p.limit };
      }
      if (p.edges) {
        const edges = selector.edges(p.edges);
        const length = edges.reduce((sum, [a, b]) => sum + Math.hypot(...position(mesh, a).map((v, k) => v - position(mesh, b)[k])), 0);
        return { ...head, count: edges.length, length: round(length), bounds: boundsOfVertices(mesh, edges.flat()), first: edges.slice(0, p.limit), truncated: edges.length > p.limit };
      }
      const vertices = selector.vertices(p.vertices!);
      return { ...head, count: vertices.length, of: mesh.positions.length / 3, bounds: boundsOfVertices(mesh, vertices), first: vertices.slice(0, p.limit), truncated: vertices.length > p.limit };
    },
  }),

  defineCommand({
    id: 'mesh.edit',
    title: 'Netz in Schritten bearbeiten',
    description:
      'Edit the base mesh of an object in several steps with one call and one undo step, without edit mode and without face numbers. Each entry of `operations` is { op, ...parameters }; it works on its own selection or on "previous" = the result of the step before (the first step: `select`). ' +
      `${STEPS_HINT} ${SELECT_HINT} Edge selections have angle, boundary, marked, outline / of (a face selection), materialBorder, length, along, box, near (see mesh.find_elements). ` +
      'All numbers are world space meters unless space is "local". New faces take material and UVs from their neighbours (`newFaces` counts them; unwrap them if they need their own texture); seams, sharp edges, weights and saved selections follow. If a step fails or selects nothing, the error names it and nothing changes (optional: true skips an empty step). ' +
      'dryRun runs everything and reports without changing the object. Modifiers stay and work on the new mesh. Not for placed assets and cuboids. Returns a line per step and the new size. ' +
      'Example, a window: { objectId: "Wall", select: { direction: { toward: [0, 0, 1], angle: 5 } }, operations: [{ op: "inset", thickness: 0.2 }, { op: "extrude", distance: -0.1 }, { op: "assign_material", materialId: "Glass" }] }.',
    params: z.object({
      objectId: objectParam,
      select: faceSelectSchema.optional().describe('The faces the first step works on.'),
      operations: z.array(editStepSchema).min(1).max(200),
      space: spaceParam,
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      const state = docState(ctx);
      const object = oneObject(state, p.objectId, 'edit');
      const { mesh, back } = inSpace(object, p.space);
      const { mesh: edited, reports, fresh, last } = runSteps(mesh, materialContext(state, object), p.select, p.operations);
      const next = back(edited);
      const result = {
        objectId: object.id,
        name: object.name,
        steps: reports,
        before: sizeOf(object.mesh),
        after: sizeOf(next),
        bounds: boundsOfVertices(edited, edited.faces.flat()),
        newFaces: fresh.length,
      };
      if (p.dryRun) return { dryRun: true, ...result };
      updateDocState(ctx, (s) => ({
        ...withObjects(s, [{ ...object, mesh: next }]),
        // Elements have other numbers now: edit mode shows what the last step left selected.
        edit: s.edit?.objectId === object.id ? { ...s.edit, ...selectionFromElements(next, s.edit.elementMode, last) } : s.edit,
      }));
      return result;
    },
  }),

  defineCommand({
    id: 'mesh.save_selection',
    title: 'Auswahl benennen',
    description:
      'Save faces of an object under a name. The saved selection is stored in the file and follows the mesh through edits (extruding, cutting, deleting, joining, booleans, ...): faces that are split stay in it, new side faces do not join it. Use it as { named: "..." } in every face selection. ' +
      `select describes the faces (default: those selected in edit mode). ${SELECT_HINT} mode "add" / "remove" changes a selection of that name instead of replacing it. Returns the number of faces. One undo step. Example: { objectId: "Car", name: "windows", select: { material: "Glass" } }.`,
    params: z.object({
      objectId: objectParam,
      name: z.string().min(1).max(100),
      select: faceSelectSchema.optional(),
      mode: z.enum(['replace', 'add', 'remove']).default('replace'),
      space: spaceParam,
    }),
    run(ctx, p) {
      const state = docState(ctx);
      const object = oneObject(state, p.objectId, 'select on');
      const name = checkedName(p.name);
      const chosen = p.select ? new Selector({ mesh: inSpace(object, p.space).mesh, ...materialContext(state, object) }).faces(p.select) : editedFaces(state, object);
      if (!chosen) throw new Error('Give select, or select faces in edit mode');
      const old = selectionNames(object.mesh).includes(name) ? object.mesh.selections![name] : [];
      const given = new Set(chosen);
      const faces = (p.mode === 'replace' ? chosen : p.mode === 'add' ? [...new Set([...old, ...chosen])] : old.filter((f) => !given.has(f))).slice().sort((a, b) => a - b);
      if (p.mode !== 'remove' && faces.length === 0) throw new Error('No face matches the selection, so nothing was saved');
      updateDocState(ctx, (s) => withObjects(s, [{ ...object, mesh: { ...object.mesh, selections: { ...object.mesh.selections, [name]: faces } } }]));
      return { objectId: object.id, name, faces: faces.length };
    },
  }),

  defineCommand({
    id: 'mesh.list_selections',
    title: 'Benannte Auswahlen auflisten',
    history: false,
    description: 'List the saved selections of objects (see mesh.save_selection) with their number of faces and area in world space. Default: all objects that have any.',
    params: z.object({ ids: idsParam('Default: all objects.') }),
    run(ctx, p) {
      const state = docState(ctx);
      const objects = p.ids ? manyObjects(state, p.ids, 'select on') : state.order.map((id) => state.objects[id]).filter((o) => !o.asset);
      const listed = objects.flatMap((o) => {
        const names = selectionNames(o.mesh);
        if (names.length === 0) return [];
        const { mesh } = o.transform.scale.includes(0) ? o : inSpace(o, 'world');
        return [{ objectId: o.id, name: o.name, selections: names.map((name) => ({ name, faces: o.mesh.selections![name].length, area: areaOf(mesh, o.mesh.selections![name]) })) }];
      });
      return { count: listed.length, objects: listed.slice(0, 100) };
    },
  }),

  defineCommand({
    id: 'mesh.delete_selection',
    title: 'Benannte Auswahl löschen',
    description: 'Delete saved selections of an object by name (the faces themselves stay). Returns the names that are left. One undo step.',
    params: z.object({ objectId: objectParam, names: z.array(z.string()).min(1) }),
    run(ctx, p) {
      const state = docState(ctx);
      const object = oneObject(state, p.objectId, 'select on');
      const names = selectionNames(object.mesh);
      const missing = p.names.find((name) => !names.includes(name));
      if (missing !== undefined) throw new Error(`"${object.name}" has no saved selection "${missing}"${names.length > 0 ? ` (it has: ${names.map((n) => `"${n}"`).join(', ')})` : ''}`);
      const left = names.filter((name) => !p.names.includes(name));
      const { selections, ...bare } = object.mesh;
      const mesh = left.length > 0 ? { ...bare, selections: Object.fromEntries(left.map((name) => [name, selections![name]])) } : bare;
      updateDocState(ctx, (s) => withObjects(s, [{ ...object, mesh }]));
      return { objectId: object.id, left };
    },
  }),

  defineCommand({
    id: 'mesh.clean_faces',
    title: 'Flächen aufräumen',
    description:
      'Tidy meshes, above all after booleans, without changing their shape: doubled vertices become one, slivers (faces narrower than sliverWidth) go and their neighbours close up, coplanar neighbouring faces of the same material join into polygons, and needless vertices on straight edges are removed. ' +
      'Closed meshes stay closed. Faces are not joined across seams, sharp edges, borders of saved selections or where their UVs do not fit together. Works on the base mesh, in its local units. Polygons that would have a hole stay split in two. ' +
      'Returns per object what was done and the size before and after. One undo step. Example: { ids: ["Wall"], angle: 0.5 }.',
    params: z.object({
      ids: idsParam('Default: the current selection.'),
      mergeDistance: z.number().finite().min(0).default(0.00001).describe('Vertices closer than this become one; 0 = none.'),
      sliverWidth: z.number().finite().min(0).default(0.0001).describe('Faces narrower than this are removed; 0 = none.'),
      joinCoplanar: z.boolean().default(true).describe('false: keep the faces, only remove doubled vertices and slivers.'),
      angle: z.number().finite().min(0).max(10).default(0.1).describe('Faces at most this many degrees apart count as coplanar.'),
      dryRun: dryRunParam,
    }),
    run(ctx, p) {
      const state = docState(ctx);
      const objects = manyObjects(state, p.ids, 'clean');
      const editing = objects.find((o) => o.id === state.edit?.objectId);
      if (editing) throw new Error(`"${editing.name}" is in edit mode; call edit.exit first`);
      const changed: SceneObject[] = [];
      const results = objects.map((object) => {
        const { mesh, ...counts } = cleanFaces(object.mesh, { mergeDistance: p.mergeDistance, sliverWidth: p.sliverWidth, angle: p.joinCoplanar ? p.angle : null });
        if (Object.values(counts).some((n) => n > 0)) changed.push({ ...object, mesh });
        return { objectId: object.id, name: object.name, ...counts, before: sizeOf(object.mesh), after: sizeOf(mesh) };
      });
      if (!p.dryRun && changed.length > 0) updateDocState(ctx, (s) => withObjects(s, changed));
      return { ...(p.dryRun ? { dryRun: true } : {}), changed: changed.length, count: results.length, objects: results.slice(0, 50) };
    },
  }),

  ...joinSeparateCommands,
];
