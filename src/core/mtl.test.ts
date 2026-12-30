import { describe, expect, it } from 'vitest';
import { memoryBatch } from './batch/testing';
import { joinPath, loadModel } from './batch/load';
import { imageNames, libraryNames, mapStatement, parseMtl, relativeReference } from './mtl';
import { testEditor } from './surface/testing';

const OBJ = 'mtllib wall.mtl\no Wall\nv 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nvt 0 0\nvt 1 0\nvt 1 1\nvt 0 1\nusemtl Brick\nf 1/1 2/2 3/3 4/4\n';
const MTL = '# made elsewhere\nnewmtl Brick\nKd 0.8 0.4 0.2\nNs 250\nKe 0 2 0\nmap_Kd -s 1 1 1 textures\\red brick.png\nbump -bm 0.5 brick_n.png\n\nnewmtl Glass\nKd 1 1 1\nPr 0.1\nPm 0.9\nTr 0.7\n';

describe('MTL files', () => {
  it('gives materials with values and maps', () => {
    const [brick, glass] = parseMtl(MTL);
    expect(brick).toMatchObject({ name: 'Brick', values: { baseColor: '#cc6633', roughness: 0.5, emissive: '#00ff00', emissiveStrength: 2, normalScale: 0.5 }, maps: { baseColor: 'textures\\red brick.png', normal: 'brick_n.png' } });
    expect(glass.values).toMatchObject({ roughness: 0.1, metallic: 0.9, alphaMode: 'blend' });
    expect(glass.values.opacity).toBeCloseTo(0.3);
    expect(imageNames(MTL)).toEqual(['textures\\red brick.png', 'brick_n.png']);
  });

  it('reads options, several libraries and paths', () => {
    expect(mapStatement('-o 0.1 0.2 -clamp on -bm 2 a b.png')).toEqual({ file: 'a b.png', strength: 2 });
    expect(libraryNames('mtllib a.mtl b.mtl\nmtllib my file.mtl\r\n')).toEqual(['a.mtl', 'b.mtl', 'my file.mtl']);
    expect(relativeReference('C:\\work\\x.png')).toBe('x.png');
    expect(relativeReference('\\\\server\\share\\x.png')).toBe('x.png');
    expect(joinPath('S:\\a\\b\\', '../t/x.png')).toBe('S:\\a\\t\\x.png');
  });
});

describe('an OBJ with its library', () => {
  it('is loaded from files with values and textures, and says what is missing', async () => {
    const editor = testEditor();
    const { data } = await editor.texture('red', 2, 2, () => [200, 30, 30]);
    const png = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const batch = memoryBatch({ '/m/wall.obj': OBJ, '/m/wall.mtl': MTL, '/m/textures/red brick.png': png });
    const { state, warnings } = await loadModel({ ...editor.ctx.services, batch }, '/m/wall.obj');
    const [material] = Object.values(state.materials);
    expect(material).toMatchObject({ name: 'Brick', baseColor: '#cc6633', roughness: 0.5 });
    expect(state.textures[material.maps.baseColor!]).toMatchObject({ width: 2, height: 2, mimeType: 'image/png', data });
    expect(material.maps.normal).toBeUndefined();
    expect(warnings).toEqual(['The image "brick_n.png" was not found or is not a PNG, JPEG or WebP file']);

    // import.file reads the same from the path.
    const other = testEditor({ batch });
    await other.run('import.file', { format: 'obj', name: 'wall.obj', text: OBJ, path: '/m/wall.obj' });
    expect(Object.values(other.state().materials)[0]).toMatchObject({ name: 'Brick', baseColor: '#cc6633' });
    expect(Object.keys(other.state().textures)).toHaveLength(1);
  });

  it('comes back from the exporter with its materials', async () => {
    const editor = testEditor();
    const cube = (await editor.run('scene.add_primitive', { type: 'cube' })).id;
    await editor.run('uv.unwrap', { objectId: cube, method: 'box' });
    const texture = await editor.texture('Holz hell', 4, 4, (x, y) => [x * 60, y * 60, 10]);
    const material = (await editor.run('material.create', { name: 'Holz hell', baseColor: '#336699', roughness: 0.3, metallic: 0.5, emissive: '#804020', emissiveStrength: 3, assignTo: [cube] })).id;
    await editor.run('material.update', { id: material, maps: { baseColor: texture.id } });
    const file = await editor.ctx.services.exporter!.export(editor.state(), { format: 'obj', name: 'box' });
    const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const batch = memoryBatch({ '/x/box.obj': file.text!, [`/x/${file.mtlName}`]: file.mtl!, ...Object.fromEntries(file.files!.map((f) => [`/x/${f.name}`, bytes(f.base64)])) });
    const { state, warnings } = await loadModel({ ...editor.ctx.services, batch }, '/x/box.obj');
    expect(warnings).toEqual([]);
    const [back] = Object.values(state.materials);
    expect(back).toMatchObject({ name: 'Holz hell', baseColor: '#336699', roughness: 0.3, metallic: 0.5 });
    expect(back.emissive).toBe('#ff8040');
    expect(state.textures[back.maps.baseColor!].data).toBe(texture.data);
  });
});
