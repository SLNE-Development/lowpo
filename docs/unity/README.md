# Lowpo and Unity

Models go to Unity as FBX, which Unity reads without a package. Tested with Unity 6000.7 and URP 17.7.

## Export

- Menu: File > Export > FBX, or "Export as FBX for Unity on Save…" to write the file again with every save.
- Agents: `file_export { path: "….fbx", preset: "unity" }`, and `export_on_save { targets: [{ path: "….fbx", preset: "unity" }] }`.

With the preset, what Unity gets is:

| In Lowpo | In Unity |
| --- | --- |
| 1 m, Y up, front on +Z | 1 unit, scale 1, no rotation on the root, front on +Z (x is mirrored, as with every FBX) |
| Origin of an object | Pivot of its GameObject |
| `House`, `House LOD1`, … (also hidden) | `House_LOD0`, `House_LOD1`, … with a LODGroup |
| `House collision` (also hidden) | `House_COL`: a MeshCollider with the script below, a visible mesh without it |
| Anchors and empties | Empty GameObjects in the same place |
| Materials per face | Submeshes |
| Vertex colours | Mesh colours in linear light, for shaders that read them (URP/Lit does not) |
| Shape keys | Blend shapes, with their keys in the clips |
| Armatures and clips | Bones, SkinnedMeshRenderer, animation clips |

Roughness and metallic images do not arrive: URP wants them combined in one mask texture.

## The editor script

Copy `Editor/LowpoBridge.cs` into a folder called `Editor` below `Assets`. It adds:

- **Assets > Open in Lowpo** (also in the context menu of the Project window) for `.fbx`, `.obj`, `.glb`, `.gltf` and `.lowpo`. Lowpo opens
  the project of the same name next to the model, or reads the model itself. Saving in Lowpo writes the model again, and Unity
  imports it within about two seconds. In play mode it waits until you stop.
- Colliders for `House_COL` (exact shape) and `UCX_House` (convex).
- The exact material values from Lowpo. Unity's importer drops metallic, the colour of textured materials and alpha cutout.

Colliders and materials are only touched in FBX files that Lowpo wrote. If Lowpo is not installed in its usual folder, the script
asks for the program once (Tools > Lowpo > Choose Lowpo Program…).

A model that Lowpo cannot read completely (missing textures, for example) and any FBX file of another program open as well, but saving
does not replace them. Lowpo says so and names the reason.

If your projects are not next to the models (`ArtSource/house.lowpo` and `Assets/Models/house.obj`), let the project write the model:
`export_on_save { targets: [{ path: "../Assets/Models/house.obj" }] }`. "Open in Lowpo" only looks for the project next to the model,
so open such a project in Lowpo itself.

A `.lowpo` file below `Assets` is only an unknown file to Unity and does not get into builds.
