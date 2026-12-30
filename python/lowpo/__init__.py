"""Lowpo for Python: build, check, read and write models without the editor, and script the editor from inside.

    import lowpo
    wall = lowpo.box(4, 2.5, 0.2, name="Wall", material="Brick")
    problems = lowpo.check([wall])
    lowpo.write("wall.lowpo", [wall])

In a script that Lowpo runs (script_run, files_run) `lowpo.call(tool, **params)` runs a tool of the editor and returns
its result; `lowpo.cli` runs the command line of an installed Lowpo from any program. Pure Python 3.9+ without
dependencies; numpy arrays are taken wherever lists are.
"""
from . import cli
from .check import Finding, check
from .editor import LowpoError, add_mesh, add_meshes, args, call, get_object, in_editor, log, send, state
from .mesh import Mesh, box, cylinder, extrude, lathe, merge, plane, prism, sphere
from .project import Material, Model, read, write

__all__ = [
    "Finding", "LowpoError", "Material", "Mesh", "Model", "add_mesh", "add_meshes", "args", "box", "call", "check", "cli",
    "cylinder", "extrude", "get_object", "in_editor", "lathe", "log", "merge", "plane", "prism", "read", "send", "sphere",
    "state", "write",
]
