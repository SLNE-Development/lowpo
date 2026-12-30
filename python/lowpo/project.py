"""Reading and writing .lowpo and .obj files without the editor."""
import array
import base64
import gzip
import json
import math
import os
import re
import sys
import tempfile

from .mesh import Mesh

#: Project files above this size are written compressed, as the editor does.
_COMPRESS_ABOVE = 1_000_000


class Material:
    """A PBR material: colours as "#rrggbb"."""

    def __init__(self, name, color="#cccccc", roughness=0.8, metallic=0.0, emissive="#000000", emissive_strength=1.0, extra=None):
        if not re.fullmatch(r"#[0-9a-fA-F]{6}", color) or not re.fullmatch(r"#[0-9a-fA-F]{6}", emissive):
            raise ValueError("%s: colours are written #rrggbb" % name)
        self.name, self.color, self.roughness, self.metallic = name, color.lower(), float(roughness), float(metallic)
        self.emissive, self.emissive_strength = emissive.lower(), float(emissive_strength)
        #: Fields of a project file this class does not know (textures, transparency); written back as they are.
        self.extra = dict(extra or {})

    def __repr__(self):
        return "Material(%r, %r)" % (self.name, self.color)


class Model:
    """What a file holds: `meshes` in world space, `materials` by name, and `warnings` about what was left out."""

    def __init__(self, name, meshes=(), materials=(), warnings=(), textures=()):
        self.name = name
        self.meshes = list(meshes)
        self.materials = {m.name: m for m in (materials.values() if hasattr(materials, "values") else materials)}
        self.warnings = list(warnings)
        self.textures = list(textures)

    def __repr__(self):
        return "Model(%r, %d meshes, %d triangles)" % (self.name, len(self.meshes), self.triangle_count())

    def triangle_count(self):
        return sum(m.triangle_count() for m in self.meshes)


def read(path):
    """A Model from a .lowpo or .obj file."""
    path = os.fspath(path)
    name, extension = os.path.splitext(os.path.basename(path))
    with open(path, "rb") as file:
        data = file.read()
    if data[:2] == b"\x1f\x8b":
        data = gzip.decompress(data)
    text = data.decode("utf-8-sig")
    if extension.lower() == ".lowpo":
        return _read_project(text, name)
    if extension.lower() == ".obj":
        library = {}
        for named in re.findall(r"(?m)^mtllib[ \t]+(.+?)[ \t\r]*$", text):
            beside = os.path.join(os.path.dirname(path), named)
            if os.path.isfile(beside):
                with open(beside, encoding="utf-8-sig", errors="replace") as file:
                    library.update(_read_mtl(file.read()))
        return _read_obj(text, name, library)
    raise ValueError("%s: only .lowpo and .obj files can be read" % path)


def write(path, model, materials=None):
    """Writes a Model or a list of meshes to a .lowpo or .obj file (with its .mtl); returns the files written.

    `materials`: Material objects, or a dict of name to "#rrggbb" or Material. Materials the meshes name and nobody
    describes get default values.
    """
    path = os.fspath(path)
    stem, extension = os.path.splitext(path)
    if isinstance(model, Mesh):
        model = [model]
    if not isinstance(model, Model):
        model = Model(os.path.basename(stem), model)
    known = dict(model.materials)
    if materials is not None:
        given = materials.items() if hasattr(materials, "items") else [(m.name, m) for m in materials]
        known.update((name, m if isinstance(m, Material) else Material(name, m)) for name, m in given)
    for mesh in model.meshes:
        for name in [mesh.material] + (mesh.face_materials or []):
            if name is not None and name not in known:
                known[name] = Material(name)
    if extension.lower() == ".lowpo":
        data = _project_text(model, known).encode("utf-8")
        _replace(path, gzip.compress(data, mtime=0) if len(data) > _COMPRESS_ABOVE else data)
        return [path]
    if extension.lower() == ".obj":
        text, library = _obj_text(model, known, os.path.basename(stem))
        _replace(path, text.encode("utf-8"))
        _replace(stem + ".mtl", library.encode("utf-8"))
        return [path, stem + ".mtl"]
    raise ValueError("%s: only .lowpo and .obj files can be written" % path)


def _replace(path, data):
    """As a whole or not at all."""
    folder = os.path.dirname(os.path.abspath(path))
    os.makedirs(folder, exist_ok=True)
    handle, temporary = tempfile.mkstemp(dir=folder, prefix=".lowpo-", suffix=".tmp")
    try:
        with os.fdopen(handle, "wb") as file:
            file.write(data)
        os.replace(temporary, path)
    except BaseException:
        os.unlink(temporary)
        raise


# -- .lowpo ----------------------------------------------------------------------------------------


def _number(value):
    """As few digits as single precision needs, so that files are small and the same on every machine."""
    value = float("%.7g" % value)
    return int(value) if value == int(value) and abs(value) < 1e15 else value


def _project_text(model, materials):
    used = list(materials)
    material_id = {name: "m%d" % (i + 1) for i, name in enumerate(used)}
    groups = list(dict.fromkeys(m.group for m in model.meshes if m.group is not None))
    group_id = {name: "g%d" % (i + 1) for i, name in enumerate(groups)}
    objects = []
    for i, mesh in enumerate(model.meshes):
        ox, oy, oz = mesh.origin
        data = {"positions": [_number(c) for x, y, z in mesh.positions for c in (x - ox, y - oy, z - oz)], "faces": mesh.faces}
        if mesh.uvs is not None:
            data["uvs"] = [[_number(c) for uv in corners for c in uv] for corners in mesh.uvs]
        if mesh.face_materials is not None and any(m not in (None, mesh.material) for m in mesh.face_materials):
            data["faceMaterials"] = [None if m is None or m == mesh.material else material_id[m] for m in mesh.face_materials]
        entry = {
            "id": "o%d" % (i + 1), "name": mesh.name, "visible": True,
            "transform": {"position": [_number(c) for c in mesh.origin], "rotation": [0, 0, 0], "scale": [1, 1, 1]},
            "mesh": data, "modifiers": [], "smooth": mesh.smooth, "groupId": group_id.get(mesh.group),
            "materialId": material_id.get(mesh.material),
        }
        if mesh.meta:
            entry["meta"] = mesh.meta
        objects.append(entry)
    return json.dumps({
        "format": "lowpo", "version": 1, "name": model.name, "objects": objects,
        "groups": [{"id": group_id[name], "name": name, "parentId": None} for name in groups],
        "materials": [_material_entry(material_id[name], materials[name]) for name in used],
        "textures": model.textures,
    }, ensure_ascii=False, separators=(",", ":"))


def _material_entry(id_, m):
    entry = {
        "id": id_, "name": m.name, "baseColor": m.color, "metallic": m.metallic, "roughness": m.roughness, "emissive": m.emissive,
        "emissiveStrength": m.emissive_strength, "normalScale": 1, "maps": {},
    }
    entry.update(m.extra)
    return entry


def _numbers(kind, text):
    values = array.array(kind)
    values.frombytes(base64.b64decode(text))
    if sys.byteorder == "big":
        values.byteswap()
    return values


def _read_mesh(mesh):
    """(positions, faces, uvs or None, face material ids or None) of the plain or the compact form."""
    if mesh.get("$m") != 1:
        flat = mesh["positions"]
        uvs = mesh.get("uvs")
        if uvs is not None:
            uvs = [list(zip(corners[::2], corners[1::2])) for corners in uvs]
        return list(zip(flat[::3], flat[1::3], flat[2::3])), mesh["faces"], uvs, mesh.get("faceMaterials")
    flat = [float("%.7g" % v) for v in _numbers("f", mesh["p"])]
    indices = _numbers("I" if mesh["i"] == 32 else "H", mesh["f"])
    sizes = mesh["n"]
    if isinstance(sizes, str):
        sizes = _numbers("B", sizes)
    elif isinstance(sizes, int):
        sizes = [sizes] * (len(indices) // sizes)
    faces, at = [], 0
    for size in sizes:
        faces.append(list(indices[at:at + size]))
        at += size
    uvs = None
    if "uv" in mesh:
        values = [float("%.7g" % v) for v in _numbers("f", mesh["uv"])]
        uvs, at = [], 0
        for face in faces:
            uvs.append([(values[at + 2 * i], values[at + 2 * i + 1]) for i in range(len(face))])
            at += 2 * len(face)
    materials = None
    if "fm" in mesh:
        slots, runs = [None] + mesh["fm"]["m"], mesh["fm"]["r"]
        materials = [slots[slot] for slot, count in zip(runs[::2], runs[1::2]) for _ in range(count)]
    return list(zip(flat[::3], flat[1::3], flat[2::3])), faces, uvs, materials


def _instances(items):
    """The transforms of the visible copies of an instance set, plain or compact."""
    if isinstance(items, list):
        return [item for item in items if item.get("visible", True)]
    values, hidden = [float("%.7g" % v) for v in _numbers("f", items["t"])], set(items.get("hidden", ()))
    rows = [values[i:i + 9] for i in range(0, len(values), 9)]
    return [{"position": r[:3], "rotation": r[3:6], "scale": r[6:]} for i, r in enumerate(rows) if i not in hidden]


def _read_project(text, name):
    project = json.loads(text)
    if project.get("format") != "lowpo":
        raise ValueError("%s is not a Lowpo project" % name)
    warnings, materials, names = [], [], {}
    known = {"id", "name", "baseColor", "metallic", "roughness", "emissive", "emissiveStrength"}
    for m in project.get("materials", ()):
        names[m["id"]] = m["name"]
        extra = {k: v for k, v in m.items() if k not in known and not (k == "maps" and not v) and not (k == "normalScale" and v == 1)}
        materials.append(Material(m["name"], m["baseColor"], m["roughness"], m["metallic"], m["emissive"], m["emissiveStrength"], extra))
    groups = {g["id"]: g["name"] for g in project.get("groups", ())}
    assets = {a["id"]: a for a in project.get("assets", ())}
    meshes, modified = [], []
    for entry in project.get("objects", ()):
        asset = assets.get((entry.get("asset") or {}).get("id"))
        data = asset["mesh"] if asset else entry.get("mesh")
        if not data:
            continue
        positions, faces, uvs, own = _read_mesh(data)
        if not faces:
            continue
        if not entry.get("visible", True):
            warnings.append("\"%s\" is hidden" % entry["name"])
        if entry.get("modifiers"):
            modified.append(entry["name"])
        if asset:
            override = (entry.get("asset") or {}).get("overrides") or {}
            own = [None] * len(faces)
            for part in asset.get("parts", ()):
                shown = override.get(part["name"], override.get("*", part.get("materialId")))
                own[part["faceStart"]:part["faceStart"] + part["faceCount"]] = [shown] * part["faceCount"]
        mesh = Mesh(
            positions, faces, uvs, entry["name"], names.get(entry.get("materialId")),
            None if own is None else [names.get(m) for m in own], entry.get("smooth", False), groups.get(entry.get("groupId")), entry.get("meta"),
        )
        place = lambda m, t: m.scaled(*t["scale"]).rotated(*t["rotation"]).moved(*t["position"])
        copies = [mesh] if not entry.get("instances") else [
            place(mesh.copy(name="%s %d" % (mesh.name, i + 1)), item) for i, item in enumerate(_instances(entry["instances"]["items"]))
        ]
        meshes += [place(copy, entry["transform"]) for copy in copies]
    if modified:
        warnings.append("Modifiers are not applied (%s): export the model with the editor for its final shape" % ", ".join(modified[:5]))
    if project.get("animation"):
        warnings.append("The animation was left out")
    return Model(project.get("name", name), meshes, materials, warnings, project.get("textures", ()))


# -- .obj ------------------------------------------------------------------------------------------


def _file_name(text, fallback):
    return re.sub(r"[^\w.-]+", "_", text).strip("_") or fallback


def _rgb(color):
    return " ".join("%.6g" % (int(color[i:i + 2], 16) / 255) for i in (1, 3, 5))


def _obj_text(model, materials, stem):
    out = ["# Lowpo OBJ export. Y up, meters.", "mtllib %s.mtl" % stem]
    written, noted = {}, set()
    for name in materials:
        base = _file_name(name, "material")
        unique, i = base, 1
        while unique in written.values():
            unique, i = "%s_%d" % (base, i), i + 1
        written[name] = unique
    number = lambda v: repr(_number(round(v, 6)))
    v_base = vt_base = vn_base = 1
    for mesh in model.meshes:
        out.append("o %s" % (" ".join(mesh.name.split()) or "object"))
        out += ["v %s %s %s" % tuple(map(number, p)) for p in mesh.positions]
        vt, vn, lines, material = {}, {}, [], Ellipsis
        smooth = _vertex_normals(mesh) if mesh.smooth else None
        shown = [m if m is not None else mesh.material for m in mesh.face_materials or [None] * len(mesh.faces)]
        # Grouped by material, each once.
        for f in sorted(range(len(mesh.faces)), key=lambda f: shown.index(shown[f])):
            if shown[f] != material:
                material = shown[f]
                if material is None:
                    if None not in noted:
                        lines.append("# lowpo:no-material default")
                elif written[material] != material and material not in noted:
                    lines.append("# lowpo:material %s %s" % (written[material], " ".join(material.split())))
                noted.add(material)
                lines += ["usemtl %s" % (written[material] if material is not None else "default"), "s %s" % ("1" if mesh.smooth else "off")]
            corners = []
            for i, v in enumerate(mesh.faces[f]):
                uv = "" if mesh.uvs is None else vt_base + vt.setdefault("vt %s %s" % tuple(map(number, mesh.uvs[f][i])), len(vt))
                normal = smooth[v] if smooth else mesh.face_normal(f)
                corners.append("%d/%s/%d" % (v_base + v, uv, vn_base + vn.setdefault("vn %s %s %s" % tuple(map(number, normal)), len(vn))))
            lines.append("f " + " ".join(corners))
        out += list(vt) + list(vn) + lines
        v_base, vt_base, vn_base = v_base + len(mesh.positions), vt_base + len(vt), vn_base + len(vn)
    library = ["# Lowpo MTL export. Colours are sRGB; Pr / Pm are the PBR extension."]
    for name, m in list(materials.items()) + ([("default", Material("default"))] if None in noted else []):
        glow = " ".join("%.6g" % (float(c) * m.emissive_strength) for c in _rgb(m.emissive).split())
        library += [
            "", "newmtl %s" % written.get(name, name), "Kd %s" % _rgb(m.color), "Ks 0.5 0.5 0.5", "Ns %.6g" % ((1 - m.roughness) ** 2 * 1000),
            "Ke %s" % glow, "d 1", "illum %d" % (3 if m.metallic > 0 else 2), "Pr %.6g" % m.roughness, "Pm %.6g" % m.metallic,
        ]
    return "\n".join(out) + "\n", "\n".join(library) + "\n"


def _vertex_normals(mesh):
    sums = [[0.0, 0.0, 0.0] for _ in mesh.positions]
    for f, face in enumerate(mesh.faces):
        area = mesh.face_area(f)
        for v in face:
            for i, c in enumerate(mesh.face_normal(f)):
                sums[v][i] += c * area
    out = []
    for n in sums:
        length = math.sqrt(sum(c * c for c in n))
        out.append(tuple(c / length for c in n) if length > 0 else (0.0, 1.0, 0.0))
    return out


def _read_mtl(text):
    library, current = {}, None
    hexed = lambda parts: "#" + "".join("%02x" % round(max(0.0, min(1.0, float(c))) * 255) for c in parts[:3])
    for line in text.splitlines():
        key, *rest = line.split() or [""]
        if key == "newmtl":
            current = library[" ".join(rest)] = {}
        elif current is None or not rest:
            continue
        elif key == "Kd":
            current["color"] = hexed(rest)
        elif key == "Pr":
            current["roughness"] = max(0.0, min(1.0, float(rest[0])))
        elif key == "Pm":
            current["metallic"] = max(0.0, min(1.0, float(rest[0])))
        elif key == "Ke":
            strength = max(1.0, *map(float, rest[:3]))
            current["emissive"], current["emissive_strength"] = hexed([float(c) / strength for c in rest[:3]]), min(strength, 100)
    return library


def _read_obj(text, name, library):
    v, vt, real, nameless = [], [], {}, set()
    parts, order = {}, []
    current, material, smooth = name, None, False
    for number, line in enumerate(text.replace("\\\n", " ").splitlines(), 1):
        if line.startswith("# lowpo:material "):
            _, _, written, *rest = line.split()
            real[written] = " ".join(rest)
            continue
        if line.startswith("# lowpo:no-material "):
            nameless.add(line.split()[2])
            continue
        key, *rest = line.split() or [""]
        if key == "v":
            v.append(tuple(map(float, rest[:3])))
        elif key == "vt":
            vt.append((float(rest[0]), float(rest[1]) if len(rest) > 1 else 0.0))
        elif key in ("o", "g") and rest:
            current = " ".join(rest)
        elif key == "usemtl":
            material = " ".join(rest)
        elif key == "s":
            smooth = rest[:1] not in (["off"], ["0"])
        elif key == "f":
            if current not in parts:
                parts[current] = ([], [], [], [])
                order.append(current)
            faces, uvs, materials, smoothed = parts[current]
            corners = [c.split("/") for c in rest]
            pick = lambda list_, index: list_[int(index) - 1 if int(index) > 0 else int(index)]
            try:
                index = [int(c[0]) - 1 if int(c[0]) > 0 else len(v) + int(c[0]) for c in corners]
                if min(index) < 0 or max(index) >= len(v):
                    raise IndexError
                texture = [pick(vt, c[1]) for c in corners] if all(len(c) > 1 and c[1] for c in corners) else None
            except (ValueError, IndexError):
                raise ValueError("%s: line %d names something that does not exist: %s" % (name, number, line[:60])) from None
            if len(set(index)) < 3:
                continue
            faces.append(index)
            uvs.append(texture)
            materials.append(None if material is None or material in nameless else real.get(material, material))
            smoothed.append(smooth)
    meshes = []
    for part in order:
        faces, uvs, materials, smoothed = parts[part]
        used = {old: new for new, old in enumerate(dict.fromkeys(i for face in faces for i in face))}
        own = None if None in materials else materials[0]
        meshes.append(Mesh(
            [v[i] for i in used], [[used[i] for i in face] for face in faces], uvs if all(u is not None for u in uvs) else None, part, own,
            None if all(m == own for m in materials) else [None if m == own else m for m in materials], smoothed[0],
        ))
    names = dict.fromkeys(m for mesh in meshes for m in [mesh.material] + (mesh.face_materials or []) if m is not None)
    written = {full: short for short, full in real.items()}
    return Model(name, meshes, [Material(m, **library.get(written.get(m, m), {})) for m in names])
