"""Checks of meshes without the editor. The rules carry the names of the editor's model_check, which knows more of them."""
import math

from .mesh import _cross, _dot


class Finding:
    """`rule`, `severity` (low, medium, high), `message`, `position`, `area` in m² or None, `a` and `b`: {object, material}."""

    def __init__(self, rule, severity, message, position, a, b=None, area=None):
        self.rule, self.severity, self.message = rule, severity, message
        self.position, self.a, self.b, self.area = position, a, b, area

    def __repr__(self):
        return "%s (%s): %s" % (self.rule, self.severity, self.message)

    def to_dict(self):
        """As the editor's reports have it."""
        out = {"rule": self.rule, "severity": self.severity, "message": self.message, "position": [round(c, 6) for c in self.position], "a": self.a}
        if self.b is not None:
            out["b"] = self.b
        if self.area is not None:
            out["area"] = round(self.area, 6)
        return out


def _part(mesh, face=None):
    own = mesh.face_materials[face] if face is not None and mesh.face_materials else None
    return {"object": mesh.name, "material": own if own is not None else mesh.material}


def _middle(points):
    return tuple(sum(p[i] for p in points) / len(points) for i in range(3))


def check(meshes, distance=0.0015, min_area=1e-4, closed=True):
    """Findings of all meshes together, the largest first within a severity.

    open_edge, non_manifold, flipped, degenerate and duplicate look at each mesh by itself (`closed=False` leaves holes
    out); coplanar finds faces that lie within `distance` metres of each other, show the same way and overlap by more
    than `min_area` m² - what flickers when it is drawn - also between different meshes.
    """
    from .mesh import Mesh

    meshes = [meshes] if isinstance(meshes, Mesh) else list(meshes)
    findings = []
    for mesh in meshes:
        findings += _check_topology(mesh, closed)
    findings += _check_coplanar(meshes, distance, min_area)
    rank = {"high": 0, "medium": 1, "low": 2}
    return sorted(findings, key=lambda f: (rank[f.severity], -(f.area or 0), f.rule, f.position))


def _check_topology(mesh, closed):
    out = []
    flat = [f for f in range(len(mesh.faces)) if mesh.face_area(f) < 1e-10]
    if flat:
        spot = _middle([mesh.positions[v] for v in mesh.faces[flat[0]]])
        out.append(Finding("degenerate", "low", "%d faces of \"%s\" have no area" % (len(flat), mesh.name), spot, _part(mesh, flat[0])))
    whole = mesh.welded()
    seen, doubled = {}, []
    for f, face in enumerate(whole.faces):
        key = tuple(sorted(face))
        if key in seen:
            doubled.append(f)
        seen[key] = f
    if doubled:
        area = sum(whole.face_area(f) for f in doubled)
        spot = _middle([whole.positions[v] for v in whole.faces[doubled[0]]])
        out.append(Finding("duplicate", "medium", "%d faces of \"%s\" are there twice" % (len(doubled), mesh.name), spot, _part(whole, doubled[0]), area=area))
    edges = {}
    for f, face in enumerate(whole.faces):
        for i, v in enumerate(face):
            w = face[(i + 1) % len(face)]
            edges.setdefault((min(v, w), max(v, w)), []).append((v < w, f))
    middle = lambda edge: _middle([whole.positions[edge[0]], whole.positions[edge[1]]])
    lone = [e for e, uses in edges.items() if len(uses) == 1]
    if lone and closed:
        length = sum(math.dist(whole.positions[a], whole.positions[b]) for a, b in lone)
        out.append(Finding("open_edge", "medium", "\"%s\" is not closed: %d open edges, %.3f m" % (mesh.name, len(lone), length), middle(lone[0]), _part(mesh)))
    crowded = [e for e, uses in edges.items() if len(uses) > 2]
    if crowded:
        out.append(Finding("non_manifold", "medium", "%d edges of \"%s\" have more than two faces" % (len(crowded), mesh.name), middle(crowded[0]), _part(mesh)))
    against = [e for e, uses in edges.items() if len(uses) == 2 and uses[0][0] == uses[1][0]]
    if against:
        out.append(Finding("flipped", "high", "Faces of \"%s\" show in different directions at %d edges" % (mesh.name, len(against)), middle(against[0]), _part(mesh)))
    elif not lone and not crowded and whole.faces and whole.volume() < 0:
        out.append(Finding("flipped", "high", "All faces of \"%s\" show inwards" % mesh.name, _middle(whole.positions), _part(mesh), area=whole.area()))
    return out


def _check_coplanar(meshes, distance, min_area):
    # Distances from the middle of everything, so that small differences of the normals weigh as little as possible.
    points = [p for mesh in meshes for p in mesh.positions]
    if not points:
        return []
    middle = _middle(points)
    step = max(distance, 1e-6)
    planes, triangles = {}, []
    for m, mesh in enumerate(meshes):
        for f, corners in mesh.triangles():
            p = [tuple(mesh.positions[v][i] - middle[i] for i in range(3)) for v in corners]
            n = _cross([p[1][i] - p[0][i] for i in range(3)], [p[2][i] - p[0][i] for i in range(3)])
            size = math.sqrt(_dot(n, n))
            if size / 2 < min_area:
                continue
            n = tuple(c / size for c in n)
            entry = (m, f, p, n, _dot(n, p[0]))
            planes.setdefault((tuple(round(c * 50) for c in n), math.floor(entry[4] / step)), []).append(len(triangles))
            triangles.append(entry)
    pairs = {}
    for key, members in planes.items():
        near = []
        for x in (-1, 0, 1):
            for y in (-1, 0, 1):
                for z in (-1, 0, 1):
                    for d in (-1, 0, 1):
                        near += planes.get(((key[0][0] + x, key[0][1] + y, key[0][2] + z), key[1] + d), ())
        if len(near) < 2:
            continue
        # Swept along the axis the plane is not across.
        axis = min(range(3), key=lambda i: abs(key[0][i]))
        order = sorted((min(c[axis] for c in triangles[t][2]), t) for t in near)
        starts = {t: lowest for lowest, t in order}
        mine = set(members)
        for at, (_, t) in enumerate(order):
            end = max(c[axis] for c in triangles[t][2])
            for lowest, s in order[at + 1:]:
                if lowest >= end:
                    break
                # Each pair once, from the plane of its smaller member.
                if min(s, t) not in mine or starts[s] < starts[t]:
                    continue
                a, b = triangles[min(s, t)], triangles[max(s, t)]
                if a[:2] == b[:2] or _dot(a[3], b[3]) < 0.9998:
                    continue
                if abs(_dot(a[3], _middle(b[2])) - a[4]) > distance:
                    continue
                area = _overlap(a[2], b[2], a[3])
                if area > 0:
                    faces = pairs.setdefault((a[0], a[1], b[0], b[1]), [0.0, a, b])
                    faces[0] += area
    groups = {}
    for (m, f, n, g), (area, a, b) in pairs.items():
        if area < min_area:
            continue
        first, second = _part(meshes[m], f), _part(meshes[n], g)
        key = (first["object"], str(first["material"]), second["object"], str(second["material"]))
        group = groups.setdefault(key, [0.0, 0.0, None, first, second])
        group[0] += area
        if area > group[1]:
            group[1], group[2] = area, _middle([tuple(c[i] + middle[i] for i in range(3)) for c in b[2]])
    out = []
    for area, _, spot, first, second in groups.values():
        differ = first["material"] != second["material"]
        severity = "high" if differ and area > 0.01 else "medium" if differ or area > 0.1 else "low"
        message = "%.4f m² of \"%s\" and \"%s\" lie in the same plane" % (area, first["object"], second["object"])
        out.append(Finding("coplanar", severity, message, spot, first, second, area=area))
    return out


def _overlap(a, b, normal):
    """Area shared by two triangles of (nearly) one plane."""
    drop = max(range(3), key=lambda i: abs(normal[i]))
    u, v = ((1, 2), (2, 0), (0, 1))[drop]
    sign = 1 if normal[drop] > 0 else -1
    subject = [(p[u], p[v] * sign) for p in a]
    clip = [(p[u], p[v] * sign) for p in b]
    for i in range(3):
        p, q = clip[i], clip[(i + 1) % 3]
        side = lambda c: (q[0] - p[0]) * (c[1] - p[1]) - (q[1] - p[1]) * (c[0] - p[0])
        out = []
        for j, c in enumerate(subject):
            before = subject[j - 1]
            now, then = side(c), side(before)
            if (now >= 0) != (then >= 0):
                t = then / (then - now)
                out.append((before[0] + (c[0] - before[0]) * t, before[1] + (c[1] - before[1]) * t))
            if now >= 0:
                out.append(c)
        subject = out
        if len(subject) < 3:
            return 0.0
    twice = sum(subject[i - 1][0] * subject[i][1] - subject[i][0] * subject[i - 1][1] for i in range(len(subject)))
    # From the projection back to the plane.
    return abs(twice) / 2 / abs(normal[drop])
