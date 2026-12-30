// The Python package (python/lowpo) against the editor: scripts that talk both ways, and files each side reads.
// Skipped where there is no Python.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentToolsService } from '../core/agent/service';
import { headlessDocument } from '../core/batch/headless';
import { commandsById } from '../core/commands';
import { triangleCount } from '../core/fileJobs/measure';
import { parseProject, serializeProject } from '../core/project';
import { createDoc, emptyDocState } from '../core/state';
import type { DocState, ExportService, Services } from '../core/types';

const executable = ['python', 'python3', 'py'].find((name) => /^Python 3/.test(String(spawnSync(name, ['--version']).stdout)));
const PACKAGE = resolve('python');
const folder = mkdtempSync(join(tmpdir(), 'lowpo-python-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const python: NonNullable<AgentToolsService['python']> = {
  info: async () => ({ available: true }),
  run: (request, onLine) =>
    new Promise((done, failed) => {
      const env = { ...process.env, PYTHONPATH: PACKAGE, PYTHONDONTWRITEBYTECODE: '1', LOWPO_ARGS: JSON.stringify(request.args) };
      const child = spawn(executable!, ['-u', '-c', request.code!], { env });
      let stderr = '';
      child.stderr.on('data', (data) => (stderr += String(data)));
      child.on('error', failed);
      createInterface(child.stdout).on('line', (line) => onLine(line, (answer) => child.stdin.write(`${answer}\n`)));
      child.on('close', (exitCode) => done({ exitCode, stderr, timedOut: false }));
    }),
};

const services = { viewport: null, exporter: null as ExportService | null, agent: { python } as unknown as AgentToolsService } as Services;
const inPython = (code: string) => {
  const run = spawnSync(executable!, ['-c', code, folder], { env: { ...process.env, PYTHONPATH: PACKAGE, PYTHONDONTWRITEBYTECODE: '1' } });
  if (run.status !== 0) throw new Error(String(run.stderr));
  return String(run.stdout).trim();
};

describe.skipIf(!executable)('the Python package', () => {
  const script = (doc: ReturnType<typeof headlessDocument>, code: string, args: unknown = null) =>
    doc.run(commandsById.get('script.run')!, { language: 'python', code, args }) as Promise<{ logs: { text: string }[]; objectsAdded: number }>;

  it('reads results and the scene, and adds its own meshes', async () => {
    const doc = headlessDocument('x', emptyDocState, services);
    const result = await script(
      doc,
      `import lowpo
cube = lowpo.call("scene_add_primitive", type="cube", name=lowpo.args["name"])
moved = lowpo.call("scene_set_transform", items=[{"id": cube["id"], "position": [0, 5, 0]}])
ids = lowpo.add_meshes([lowpo.box(1, 2, 3, name="Box").moved(4), lowpo.cylinder(1, 2, name="Pole")])
lowpo.log(len(lowpo.state()["objects"]), lowpo.get_object(cube["id"])["transform"]["position"], len(ids))
lowpo.send("scene_rename_object", id=ids[0], name="Crate")
`,
      { name: 'Würfel' },
    );
    expect(result.logs.map((l) => l.text)).toEqual(['3 [0, 5, 0] 2']);
    expect(doc.state.order.map((id) => doc.state.objects[id].name)).toEqual(['Würfel', 'Crate', 'Pole']);
  });

  it('can catch a failed call; an uncaught one names line, command and object and undoes everything', async () => {
    const doc = headlessDocument('x', emptyDocState, services);
    const caught = await script(doc, `import lowpo\ntry:\n    lowpo.call("nope")\nexcept lowpo.LowpoError as e:\n    lowpo.log(e)\n`);
    expect(caught.logs[0].text).toBe('Unknown command "nope"');
    const failing = `import lowpo\nid = lowpo.call("scene_add_primitive", type="cube", name="Door")["id"]\nlowpo.call("scene_rename_object", id=id, name="")\n`;
    await expect(script(doc, failing)).rejects.toThrow(/line 3[\s\S]*"Door"/);
    expect(doc.state.order).toEqual([]);
    // Sent without waiting: the line comes along.
    await expect(script(doc, `import lowpo\n\nlowpo.send("scene_rename_object", id="Gate", name="x")\n`)).rejects.toThrow(/scene\.rename_object on "Gate"[\s\S]*\(line 3\)/);
  });

  it('writes projects and OBJ files the editor reads, and reads those of the editor', async () => {
    inPython(`import sys, lowpo
door = lowpo.box(1, 2, 0.1, name="Tür", material="Dark Wood", group="House", meta={"kind": "door"}, origin=(-0.5, 0, 0)).with_box_uvs()
wall = lowpo.merge([lowpo.box(1, 1, 1, material="Brick"), lowpo.box(1, 1, 1, material="Glass").moved(0, 1)], "Wall")
lowpo.write(sys.argv[1] + "/a.lowpo", [door, wall], {"Dark Wood": "#402010"})`);
    const { state } = parseProject(readFileSync(join(folder, 'a.lowpo'), 'utf8'));
    const [door, wall] = state.order.map((id) => state.objects[id]);
    expect(door).toMatchObject({ name: 'Tür', transform: { position: [-0.5, 0, 0] }, meta: { kind: 'door' } });
    expect(state.materials[door.materialId!]).toMatchObject({ name: 'Dark Wood', baseColor: '#402010' });
    expect(state.groups[door.groupId!].name).toBe('House');
    expect(wall.mesh.faceMaterials?.filter((m) => m !== null)).toHaveLength(6);
    expect(triangleCount(state)).toBe(36);

    // Back, in the compact form the editor saves.
    const moved: DocState = { ...state, objects: { ...state.objects, [door.id]: { ...door, transform: { position: [1, 0, 0], rotation: [0, 90, 0], scale: [2, 1, 1] } } } };
    writeFileSync(join(folder, 'b.lowpo'), serializeProject(createDoc('b', moved), { compact: true }));
    const seen = JSON.parse(
      inPython(`import sys, json, lowpo
m = lowpo.read(sys.argv[1] + "/b.lowpo")
print(json.dumps([m.triangle_count(), [round(v, 4) for v in m.meshes[0].size()], round(sum(x.volume() for x in m.meshes), 4), sorted({str(f) for f in m.meshes[1].face_materials}), m.materials["Dark Wood"].color]))`),
    );
    expect(seen).toEqual([36, [0.1, 2, 2], 2.4, ['Glass', 'None'], '#402010']);
  });
});
