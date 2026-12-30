# lowpo for Python

Builds, checks, reads and writes Lowpo models without the editor, and scripts the editor from inside. Pure Python 3.9+
without dependencies; numpy arrays are taken wherever lists are.

Get the package with `lowpo-cli python <folder>` (it is part of every installation) or `pip install ./python`.

```python
import lowpo

wall = lowpo.box(4, 2.5, 0.2, name="Wall", material="Brick").with_box_uvs()
roof = lowpo.prism([(-2.2, 0), (2.2, 0), (0, 1.2)], 3, name="Roof", material="Tiles")

for finding in lowpo.check([wall, roof]):      # open edges, non-manifold, degenerate, flipped, coplanar faces
    print(finding)

lowpo.write("house.lowpo", [wall, roof], {"Brick": "#9a5b44"})   # or house.obj with house.mtl
model = lowpo.read("house.lowpo")
print(model.triangle_count(), [mesh.size() for mesh in model.meshes])
```

`write` makes a new file. `read` gives the meshes, materials and transforms as they are stored; what it does not carry
over (modifiers, armatures, animation, textures, ...) is listed in `model.warnings`.

## In a script that Lowpo runs

`script_run` and `files_run` start Python scripts with the editor at the other end:

```python
import lowpo

for item in lowpo.state()["objects"]:
    if item["name"].startswith("Window"):
        lowpo.call("scene_rename_object", id=item["id"], name="Glass " + item["name"])
ids = lowpo.add_meshes([lowpo.cylinder(0.05, 2, name=f"Post {i}").moved(i) for i in range(10)])
lowpo.log("added", len(ids), "posts for", lowpo.args)
```

`call` waits for the result and raises `lowpo.LowpoError`; `send` does not wait and is faster for thousands of calls. An
error undoes the whole script and names the line, the command and the object.

## The command line from Python

```python
from lowpo import cli

# Parameters have the names the editor's commands give them.
report = cli.check("models/")
cli.export("models/", format="obj", output="C:/game/Assets/Models")
cli.call("files.search", query="chair", maxTriangles=2000)
```

The program is found through `LOWPO_CLI_PATH`, the `PATH` or the usual installation folders.

Tests: `python -m unittest discover -s python/tests`
