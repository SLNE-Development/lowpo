"""Polygon meshes as plain lists. Y is up, units are metres, faces run counter-clockwise seen from outside."""
import math


class Mesh:
    """An object: `positions` [(x, y, z), ...], `faces` [[vertex, ...], ...].

    `uvs`: None, or per face a list of (u, v) per corner. `material`: the name of the object's material or None.
    `face_materials`: None, or per face a material name (None = the object's). `origin`: the point the object turns about
    in the editor (a hinge); it moves along with `moved`, `rotated` and `scaled`.
    """

    def __init__(self, positions, faces, uvs=None, name="Mesh", material=None, face_materials=None, smooth=False, group=None, meta=None, origin=(0, 0, 0)):
        self.origin = tuple(float(c) for c in origin)
        self.positions = [tuple(float(c) for c in p) for p in positions]
        self.faces = [[int(v) for v in face] for face in faces]
        self.uvs = None if uvs is None else [[(float(u), float(v)) for u, v in corners] for corners in uvs]
        self.name = name
        self.material = material
        self.face_materials = None if face_materials is None else list(face_materials)
        self.smooth = bool(smooth)
        self.group = group
        self.meta = dict(meta or {})
        count = len(self.positions)
        for f, face in enumerate(self.faces):
            if len(set(face)) < 3:
                raise ValueError("%s: face %d needs at least 3 different vertices" % (name, f))
            if min(face) < 0 or max(face) >= count:
                raise ValueError("%s: face %d names a vertex that does not exist (there are %d)" % (name, f, count))
        if self.uvs is not None and [len(c) for c in self.uvs] != [len(f) for f in self.faces]:
            raise ValueError("%s: uvs need one pair per corner of every face" % name)
        if self.face_materials is not None and len(self.face_materials) != len(self.faces):
            raise ValueError("%s: face_materials need one entry per face" % name)

    def __repr__(self):
        return "Mesh(%r, %d vertices, %d faces)" % (self.name, len(self.positions), len(self.faces))

    def copy(self, **changes):
        """A copy, with other fields, e.g. mesh.copy(name="Left")."""
        fields = dict(
            positions=self.positions, faces=self.faces, uvs=self.uvs, name=self.name, material=self.material,
            face_materials=self.face_materials, smooth=self.smooth, group=self.group, meta=self.meta,
            origin=self.origin,
        )
        fields.update(changes)
        return Mesh(**fields)

    # -- placing -----------------------------------------------------------------------------------

    def _placed(self, move):
        return self.copy(positions=[move(p) for p in self.positions], origin=move(self.origin))

    def moved(self, x=0.0, y=0.0, z=0.0):
        return self._placed(lambda p: (p[0] + x, p[1] + y, p[2] + z))

    def scaled(self, x, y=None, z=None):
        """One factor, or one per axis. A mirroring scale turns the faces so that they still show outwards."""
        y = x if y is None else y
        z = x if z is None else z
        out = self._placed(lambda p: (p[0] * x, p[1] * y, p[2] * z))
        return out.flipped() if x * y * z < 0 else out

    def rotated(self, x=0.0, y=0.0, z=0.0):
        """Degrees about the axes, applied as the editor does (Euler XYZ)."""
        a, b, c = (math.radians(v) for v in (x, y, z))
        ca, sa, cb, sb, cc, sc = math.cos(a), math.sin(a), math.cos(b), math.sin(b), math.cos(c), math.sin(c)
        m = (
            (cb * cc, -cb * sc, sb),
            (ca * sc + sa * sb * cc, ca * cc - sa * sb * sc, -sa * cb),
            (sa * sc - ca * sb * cc, sa * cc + ca * sb * sc, ca * cb),
        )
        return self._placed(lambda p: tuple(r[0] * p[0] + r[1] * p[1] + r[2] * p[2] for r in m))

    def flipped(self):
        """The same faces showing the other way."""
        return self.copy(faces=[face[::-1] for face in self.faces], uvs=None if self.uvs is None else [c[::-1] for c in self.uvs])

    # -- measuring ---------------------------------------------------------------------------------

    def bounds(self):
        """((min x, y, z), (max x, y, z)); None without vertices."""
        if not self.positions:
            return None
        axes = list(zip(*self.positions))
        return tuple(map(min, axes)), tuple(map(max, axes))

    def size(self):
        box_ = self.bounds()
        return (0.0, 0.0, 0.0) if box_ is None else tuple(b - a for a, b in zip(*box_))

    def triangles(self):
        """(face, (a, b, c)) per triangle. Concave faces are cut by their ears."""
        for f, face in enumerate(self.faces):
            for corners in _triangulate([self.positions[v] for v in face]):
                yield f, tuple(face[i] for i in corners)

    def triangle_count(self):
        return sum(len(face) - 2 for face in self.faces)

    def face_normal(self, f):
        """Unit normal; (0, 0, 0) for a face without area."""
        n = _newell([self.positions[v] for v in self.faces[f]])
        length = math.sqrt(sum(c * c for c in n))
        return tuple(c / length for c in n) if length > 1e-20 else (0.0, 0.0, 0.0)

    def face_area(self, f):
        return math.sqrt(sum(c * c for c in _newell([self.positions[v] for v in self.faces[f]]))) / 2

    def area(self):
        return sum(self.face_area(f) for f in range(len(self.faces)))

    def volume(self):
        """Of a closed mesh; negative when its faces show inwards."""
        total = 0.0
        for _, (a, b, c) in self.triangles():
            p, q, r = self.positions[a], self.positions[b], self.positions[c]
            total += _dot(p, _cross(q, r))
        return total / 6

    # -- tidying -----------------------------------------------------------------------------------

    def welded(self, distance=1e-5):
        """Vertices closer than `distance` become one; faces that vanish by that are dropped."""
        cell = max(distance, 1e-12)
        grid, target, kept = {}, [], []
        for p in self.positions:
            key = tuple(math.floor(c / cell) for c in p)
            found = None
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    for dz in (-1, 0, 1):
                        for v in grid.get((key[0] + dx, key[1] + dy, key[2] + dz), ()):
                            if found is None and math.dist(kept[v], p) <= distance:
                                found = v
            if found is None:
                found = len(kept)
                kept.append(p)
                grid.setdefault(key, []).append(found)
            target.append(found)
        faces, uvs, materials = [], [], []
        for f, face in enumerate(self.faces):
            corners = [i for i, v in enumerate(face) if target[v] != target[face[i - 1]]]
            if len({target[face[i]] for i in corners}) < 3:
                continue
            faces.append([target[face[i]] for i in corners])
            if self.uvs is not None:
                uvs.append([self.uvs[f][i] for i in corners])
            if self.face_materials is not None:
                materials.append(self.face_materials[f])
        return self.copy(
            positions=kept, faces=faces, uvs=None if self.uvs is None else uvs, face_materials=None if self.face_materials is None else materials
        )

    def with_box_uvs(self, metres_per_tile=1.0):
        """UVs by projection along the main axis of every face, in world size: a tile is the same everywhere."""
        uvs = []
        for f, face in enumerate(self.faces):
            n = self.face_normal(f)
            axis = max(range(3), key=lambda i: abs(n[i]))
            corners = []
            for v in face:
                x, y, z = self.positions[v]
                if axis == 0:
                    u, w = (-z if n[0] > 0 else z), y
                elif axis == 1:
                    u, w = x, (-z if n[1] > 0 else z)
                else:
                    u, w = (x if n[2] > 0 else -x), y
                corners.append((u / metres_per_tile, w / metres_per_tile))
            uvs.append(corners)
        return self.copy(uvs=uvs)

    def spec(self):
        """The parameters of scene_add_mesh. The editor's tool takes one material per object: split `face_materials` first."""
        if self.face_materials is not None and any(m not in (None, self.material) for m in self.face_materials):
            raise ValueError("%s has several materials: add mesh.split_materials() instead" % self.name)
        local = [c - o for p in self.positions for c, o in zip(p, self.origin)]
        out = {"name": self.name, "positions": local, "faces": self.faces, "smooth": self.smooth, "position": list(self.origin)}
        if self.uvs is not None:
            out["uvs"] = [[c for uv in corners for c in uv] for corners in self.uvs]
        if self.material is not None:
            out["materialId"] = self.material
        if self.group is not None:
            out["groupId"] = self.group
        if self.meta:
            out["meta"] = self.meta
        return out

    def split_materials(self):
        """One mesh per material, named after it."""
        if self.face_materials is None:
            return [self]
        shown = [self.material if m is None else m for m in self.face_materials]
        names = list(dict.fromkeys(shown))
        if len(names) == 1:
            return [self.copy(material=names[0], face_materials=None)]
        parts = []
        for name in names:
            index, positions, faces, uvs = {}, [], [], []
            for f, face in enumerate(self.faces):
                if shown[f] != name:
                    continue
                for v in face:
                    if v not in index:
                        index[v] = len(positions)
                        positions.append(self.positions[v])
                faces.append([index[v] for v in face])
                if self.uvs is not None:
                    uvs.append(self.uvs[f])
            parts.append(self.copy(
                positions=positions, faces=faces, uvs=None if self.uvs is None else uvs, material=name, face_materials=None,
                name="%s %s" % (self.name, name if name is not None else "plain"),
            ))
        return parts


# -- vectors ---------------------------------------------------------------------------------------


def _cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def _dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _newell(points):
    """Normal of a polygon, twice its area long."""
    x = y = z = 0.0
    ox, oy, oz = points[0]
    for i in range(1, len(points) - 1):
        a = (points[i][0] - ox, points[i][1] - oy, points[i][2] - oz)
        b = (points[i + 1][0] - ox, points[i + 1][1] - oy, points[i + 1][2] - oz)
        c = _cross(a, b)
        x, y, z = x + c[0], y + c[1], z + c[2]
    return x, y, z


def _triangulate(points):
    n = len(points)
    if n == 3:
        return [(0, 1, 2)]
    normal = _newell(points)
    drop = max(range(3), key=lambda i: abs(normal[i]))
    if normal[drop] == 0:
        return [(0, i, i + 1) for i in range(1, n - 1)]
    a, b = ((1, 2), (2, 0), (0, 1))[drop]
    sign = 1 if normal[drop] > 0 else -1
    flat = [(p[a], p[b] * sign) for p in points]

    def turn(i, j, k):
        p, q, r = flat[i], flat[j], flat[k]
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])

    if all(turn(i - 1, i, (i + 1) % n) >= 0 for i in range(n)):
        return [(0, i, i + 1) for i in range(1, n - 1)]
    left, out = list(range(n)), []
    while len(left) > 3:
        for at in range(len(left)):
            i, j, k = left[at - 1], left[at], left[(at + 1) % len(left)]
            if turn(i, j, k) <= 0:
                continue
            if any(turn(i, j, m) >= 0 and turn(j, k, m) >= 0 and turn(k, i, m) >= 0 for m in left if m not in (i, j, k)):
                continue
            out.append((i, j, k))
            del left[at]
            break
        else:
            # Crosses itself: a fan is as good as anything.
            return out + [(left[0], left[i], left[i + 1]) for i in range(1, len(left) - 1)]
    out.append(tuple(left))
    return out


# -- shapes ----------------------------------------------------------------------------------------


def merge(meshes, name=None):
    """One object from several. Materials become face materials; UVs stay if every mesh has them."""
    meshes = list(meshes)
    if not meshes:
        raise ValueError("merge needs at least one mesh")
    positions, faces, uvs, shown = [], [], [], []
    for mesh in meshes:
        base = len(positions)
        positions += mesh.positions
        faces += [[v + base for v in face] for face in mesh.faces]
        uvs += mesh.uvs or []
        shown += [m if m is not None else mesh.material for m in mesh.face_materials or [None] * len(mesh.faces)]
    # A face without any material can only stay so if the object has none.
    own = None if None in shown else meshes[0].material
    materials = [None if m == own else m for m in shown]
    return Mesh(
        positions, faces, uvs=uvs if all(m.uvs is not None for m in meshes) else None, name=name or meshes[0].name, material=own,
        face_materials=materials if any(m is not None for m in materials) else None, smooth=meshes[0].smooth, group=meshes[0].group,
    )


def box(width, height, depth, **fields):
    """Centred on the origin in X and Z, standing on y = 0."""
    x, z = width / 2, depth / 2
    fields.setdefault("name", "Box")
    return Mesh(
        [(-x, 0, -z), (x, 0, -z), (x, 0, z), (-x, 0, z), (-x, height, -z), (x, height, -z), (x, height, z), (-x, height, z)],
        [[0, 1, 2, 3], [4, 7, 6, 5], [0, 4, 5, 1], [1, 5, 6, 2], [2, 6, 7, 3], [3, 7, 4, 0]],
        **fields,
    )


def plane(width, depth, **fields):
    """A single face at y = 0 showing up."""
    x, z = width / 2, depth / 2
    fields.setdefault("name", "Plane")
    return Mesh([(-x, 0, z), (x, 0, z), (x, 0, -z), (-x, 0, -z)], [[0, 1, 2, 3]], **fields)


def prism(outline, height, **fields):
    """A ground outline [(x, z), ...] (either direction) pulled up from y = 0 to `height`."""
    n = len(outline)
    area = sum(outline[i][0] * outline[(i + 1) % n][1] - outline[(i + 1) % n][0] * outline[i][1] for i in range(n))
    ring = list(outline) if area < 0 else list(outline)[::-1]
    fields.setdefault("name", "Prism")
    positions = [(x, 0, z) for x, z in ring] + [(x, height, z) for x, z in ring]
    sides = [[i, (i + 1) % n, (i + 1) % n + n, i + n] for i in range(n)]
    return Mesh(positions, [list(range(n))[::-1], list(range(n, 2 * n))] + sides, **fields)


#: The same as `prism`, under the name of the editor's command for outlines.
extrude = prism


def cylinder(radius, height, segments=16, **fields):
    """Standing on y = 0."""
    fields.setdefault("name", "Cylinder")
    turn = 2 * math.pi / segments
    return prism([(radius * math.cos(i * turn), radius * math.sin(i * turn)) for i in range(segments)], height, **fields)


def lathe(profile, segments=16, **fields):
    """A profile [(radius, y), ...] from bottom to top, turned about the Y axis; closed where a radius is above 0 at an end."""
    if len(profile) < 2 or segments < 3:
        raise ValueError("lathe needs at least 2 profile points and 3 segments")
    fields.setdefault("name", "Lathe")
    positions, rings = [], []
    for radius, y in profile:
        if radius <= 0:
            rings.append([len(positions)] * segments)
            positions.append((0.0, y, 0.0))
        else:
            rings.append(list(range(len(positions), len(positions) + segments)))
            positions += [(radius * math.cos(i * 2 * math.pi / segments), y, -radius * math.sin(i * 2 * math.pi / segments)) for i in range(segments)]
    faces = []
    for low, high in zip(rings, rings[1:]):
        for i in range(segments):
            j = (i + 1) % segments
            corners = list(dict.fromkeys([low[i], low[j], high[j], high[i]]))
            if len(corners) > 2:
                faces.append(corners)
    if profile[0][0] > 0:
        faces.append(rings[0][::-1])
    if profile[-1][0] > 0:
        faces.append(rings[-1][:])
    return Mesh(positions, faces, **fields)


def sphere(radius, segments=16, rings=8, **fields):
    """Centred on the origin."""
    fields.setdefault("name", "Sphere")
    points = [(radius * math.sin(math.pi * i / rings), -radius * math.cos(math.pi * i / rings)) for i in range(rings + 1)]
    points[0], points[-1] = (0, -radius), (0, radius)
    return lathe(points, segments, **fields)
