"""python -m unittest discover -s python/tests"""
import json
import math
import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import lowpo  # noqa: E402


def rules(findings):
    return sorted({f.rule for f in findings})


class Shapes(unittest.TestCase):
    def test_shapes_are_closed_and_show_outwards(self):
        square = 16 * 0.5 * math.sin(2 * math.pi / 16)
        for mesh, volume in [
            (lowpo.box(2, 3, 4), 24),
            (lowpo.prism([(0, 0), (2, 0), (2, 1), (1, 1), (1, 2), (0, 2)], 2), 6),
            (lowpo.prism([(0, 0), (0, 2), (1, 2), (1, 1), (2, 1), (2, 0)], 2), 6),
            (lowpo.cylinder(1, 2), 2 * square),
            (lowpo.lathe([(1, 0), (1, 2)]), 2 * square),
        ]:
            self.assertEqual(lowpo.check(mesh), [], mesh)
            self.assertAlmostEqual(mesh.volume(), volume, places=6, msg=mesh)
        ball = lowpo.sphere(1, 64, 32)
        self.assertEqual(lowpo.check(ball), [])
        self.assertAlmostEqual(ball.volume(), 4 / 3 * math.pi, delta=0.03)
        self.assertEqual(ball.size()[1], 2)

    def test_placing_keeps_the_outside_outside(self):
        mesh = lowpo.box(1, 2, 3).scaled(-1, 1, 1).rotated(20, 30, 40).moved(5, 0, 0)
        self.assertAlmostEqual(mesh.volume(), 6)
        self.assertAlmostEqual(mesh.area(), 22)
        x, y, z = lowpo.Mesh([(1, 0, 0), (0, 1, 0), (0, 0, 1)], [[0, 1, 2]]).rotated(0, 90, 0).positions[0]
        self.assertAlmostEqual(z, -1)

    def test_welding_and_uvs(self):
        two = lowpo.merge([lowpo.plane(1, 1), lowpo.plane(1, 1).moved(1)])
        self.assertEqual(len(two.positions), 8)
        self.assertEqual(len(two.welded().positions), 6)
        wall = lowpo.box(4, 2, 0.5).with_box_uvs(2)
        us = [u for corners in wall.uvs for u, _ in corners]
        self.assertEqual(max(us) - min(us), 2)

    def test_merged_materials(self):
        whole = lowpo.merge([lowpo.box(1, 1, 1, material="Wood"), lowpo.box(1, 1, 1, material="Iron").moved(3)])
        self.assertEqual((whole.material, set(whole.face_materials)), ("Wood", {None, "Iron"}))
        self.assertEqual([p.material for p in whole.split_materials()], ["Wood", "Iron"])
        with self.assertRaises(ValueError):
            whole.spec()
        plain = lowpo.merge([lowpo.box(1, 1, 1, material="Wood"), lowpo.box(1, 1, 1)])
        self.assertEqual((plain.material, set(plain.face_materials)), (None, {None, "Wood"}))


class Checks(unittest.TestCase):
    def test_holes_and_turned_faces(self):
        box = lowpo.box(1, 1, 1)
        self.assertEqual(rules(lowpo.check(box.copy(faces=box.faces[1:]))), ["open_edge"])
        self.assertEqual(rules(lowpo.check(box.copy(faces=box.faces[1:]), closed=False)), [])
        self.assertEqual(rules(lowpo.check(box.flipped())), ["flipped"])
        self.assertEqual(rules(lowpo.check(box.copy(faces=[box.faces[0][::-1]] + box.faces[1:]))), ["flipped"])

    def test_broken_faces(self):
        box = lowpo.box(1, 1, 1)
        self.assertIn("duplicate", rules(lowpo.check(box.copy(faces=box.faces + [box.faces[2]]))))
        flat = box.copy(positions=box.positions + [(5, 0, 0), (6, 0, 0), (7, 0, 0)], faces=box.faces + [[8, 9, 10]])
        self.assertIn("degenerate", rules(lowpo.check(flat)))

    def test_faces_in_one_plane(self):
        floor = lowpo.box(4, 1, 4, name="Floor", material="Stone")
        rug = lowpo.box(1, 0.5, 2, name="Rug", material="Wool").moved(0, 0.5, 0)
        (finding,) = lowpo.check([floor, rug])
        self.assertEqual((finding.rule, finding.severity), ("coplanar", "high"))
        self.assertAlmostEqual(finding.area, 2, places=6)
        self.assertEqual({finding.a["object"], finding.b["object"]}, {"Floor", "Rug"})
        self.assertEqual(json.loads(json.dumps(finding.to_dict()))["area"], 2)
        # 1 mm above still flickers, 3 mm does not; back to back never does.
        self.assertEqual(rules(lowpo.check([floor, rug.moved(0, 0.001)])), ["coplanar"])
        self.assertEqual(lowpo.check([floor, rug.moved(0, 0.003)]), [])
        self.assertEqual(lowpo.check([floor, rug.moved(0, 0.5)]), [])

    def test_overlap_within_one_mesh_and_on_a_slope(self):
        a = lowpo.plane(2, 2, material="A").rotated(30, 0, 20).moved(10, 5, 3)
        b = lowpo.plane(1, 1, material="B").rotated(30, 0, 20).moved(10, 5, 3)
        (finding,) = lowpo.check(lowpo.merge([a, b]), closed=False)
        self.assertAlmostEqual(finding.area, 1, places=4)


class Files(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name

    def meshes(self):
        door = lowpo.box(1, 2, 0.1, name="Door", material="Dark Wood", group="House", meta={"kind": "door"}, origin=(-0.5, 0, 0)).with_box_uvs()
        return [door.moved(3), lowpo.merge([lowpo.box(1, 1, 1, material="Brick"), lowpo.box(1, 1, 1, material="Glass").moved(0, 1)], "Wall")]

    def test_projects_come_back(self):
        path = os.path.join(self.folder, "sub", "a.lowpo")
        lowpo.write(path, self.meshes(), {"Dark Wood": "#402010"})
        model = lowpo.read(path)
        door, wall = model.meshes
        self.assertEqual((door.name, door.material, door.group, door.meta, door.origin), ("Door", "Dark Wood", "House", {"kind": "door"}, (2.5, 0, 0)))
        self.assertEqual(model.materials["Dark Wood"].color, "#402010")
        self.assertEqual(set(wall.face_materials), {None, "Glass"})
        self.assertAlmostEqual(door.volume(), 0.2, places=6)
        self.assertEqual(door.uvs, self.meshes()[0].uvs)
        # The same input gives the same file.
        again = os.path.join(self.folder, "a.lowpo")
        lowpo.write(again, self.meshes(), {"Dark Wood": "#402010"})
        with open(path, "rb") as a, open(again, "rb") as b:
            self.assertEqual(a.read(), b.read())

    def test_obj_comes_back(self):
        path = os.path.join(self.folder, "a.obj")
        self.assertEqual(len(lowpo.write(path, self.meshes(), {"Dark Wood": "#402010"})), 2)
        model = lowpo.read(path)
        door, wall = model.meshes
        self.assertEqual((door.name, door.material), ("Door", "Dark Wood"))
        self.assertEqual(model.materials["Dark Wood"].color, "#402010")
        self.assertAlmostEqual(sum(m.volume() for m in model.meshes), 2.2, places=5)
        self.assertEqual(set(wall.face_materials), {None, "Glass"})
        self.assertEqual(rules(lowpo.check(model.meshes, closed=True)), rules(lowpo.check(self.meshes())))

    def test_bad_files_say_what_is_wrong(self):
        path = os.path.join(self.folder, "bad.obj")
        with open(path, "w") as file:
            file.write("v 0 0 0\nv 1 0 0\nf 1 2 7\n")
        with self.assertRaisesRegex(ValueError, "line 3"):
            lowpo.read(path)
        with self.assertRaises(ValueError):
            lowpo.write(os.path.join(self.folder, "x.fbx"), [])


class Editor(unittest.TestCase):
    def test_calls_wait_for_their_answer(self):
        script = (
            "import lowpo\n"
            "cube = lowpo.call('scene_add_primitive', type='cube')\n"
            "lowpo.log(cube['id'], lowpo.args['n'])\n"
            "try:\n"
            "    lowpo.call('nope')\n"
            "except lowpo.LowpoError as error:\n"
            "    lowpo.log(error)\n"
            "lowpo.send('scene_delete', ids=[cube['id']])\n"
        )
        env = {**os.environ, "PYTHONPATH": ROOT, "LOWPO_ARGS": '{"n": 7}'}
        child = subprocess.Popen([sys.executable, "-u", "-c", script], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        read = lambda: child.stdout.readline().decode().strip()

        def answer(**reply):
            child.stdin.write((json.dumps(reply) + "\n").encode())
            child.stdin.flush()

        self.assertEqual(json.loads(read()), {"tool": "scene_add_primitive", "params": {"type": "cube"}, "id": 1, "line": 2})
        answer(id=1, ok=True, result={"id": "abc"})
        self.assertEqual(read(), "abc 7")
        self.assertEqual(json.loads(read())["line"], 5)
        answer(id=2, ok=False, error="Unknown command")
        self.assertEqual(read(), "Unknown command")
        self.assertEqual(json.loads(read()), {"tool": "scene_delete", "params": {"ids": ["abc"]}, "line": 8})
        self.assertEqual(child.wait(10), 0)
        child.stdin.close()
        child.stdout.close()

    def test_outside_of_the_editor(self):
        self.assertFalse(lowpo.in_editor())
        with self.assertRaises(lowpo.LowpoError):
            lowpo.call("scene_add_primitive", type="cube")


class CommandLine(unittest.TestCase):
    """With a stand-in for the program: what is passed on and how its answers are read."""

    def test_answers_and_errors(self):
        with tempfile.TemporaryDirectory() as folder:
            script = os.path.join(folder, "fake.py")
            with open(script, "w") as file:
                file.write(
                    "import json, sys\n"
                    "given = json.load(sys.stdin) if '--json' in sys.argv else None\n"
                    "if 'broken' in sys.argv: print(json.dumps({'ok': False, 'error': 'no such command'})); sys.exit(2)\n"
                    "print(json.dumps({'argv': sys.argv[1:], 'params': given})); sys.exit(1 if 'check' in sys.argv else 0)\n"
                )
            program = os.path.join(folder, "lowpo-cli.cmd" if os.name == "nt" else "lowpo-cli")
            with open(program, "w") as file:
                file.write('@"%s" "%s" %%*\n' % (sys.executable, script) if os.name == "nt" else '#!/bin/sh\nexec "%s" "%s" "$@"\n' % (sys.executable, script))
            os.chmod(program, 0o755)
            os.environ["LOWPO_CLI_PATH"] = program
            self.addCleanup(os.environ.pop, "LOWPO_CLI_PATH", None)
            self.assertEqual(lowpo.cli.call("files.search", maxTriangles=5)["params"], {"maxTriangles": 5})
            code, result = lowpo.cli.run("check", "a.lowpo", agent="ada")
            self.assertEqual((code, result["argv"]), (1, ["check", "a.lowpo", "--agent", "ada"]))
            with self.assertRaisesRegex(lowpo.cli.CliError, "no such command"):
                lowpo.cli.call("broken")


if __name__ == "__main__":
    unittest.main()
