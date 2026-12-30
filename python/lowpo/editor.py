"""Talking to the editor from a script it runs: one JSON line per request on stdout, one per answer on stdin."""
import json as _json
import os as _os
import sys as _sys

#: The "args" the script was started with.
args = _json.loads(_os.environ.get("LOWPO_ARGS") or "null")

_next_id = 0
_here = _os.path.dirname(_os.path.abspath(__file__))


class LowpoError(Exception):
    """A tool failed. Nothing of that call is left in the document; the script may go on."""


def in_editor():
    """Whether this script was started by Lowpo."""
    return "LOWPO_ARGS" in _os.environ


def _line():
    """The line of the script that is being run, outside this package."""
    frame = _sys._getframe(1)
    while frame is not None and _os.path.dirname(_os.path.abspath(frame.f_code.co_filename)) == _here:
        frame = frame.f_back
    return frame.f_lineno if frame is not None else None


def _plain(value):
    """What json does not know: numpy numbers and arrays, meshes, sets and other iterables."""
    if hasattr(value, "tolist"):
        return value.tolist()
    if hasattr(value, "spec"):
        return value.spec()
    try:
        return list(value)
    except TypeError:
        raise TypeError("%s cannot be sent to Lowpo" % type(value).__name__) from None


def _write(message):
    if not in_editor():
        raise LowpoError("This script does not run inside Lowpo. Start it with script_run or files_run, or use lowpo.cli.")
    _sys.stdout.write(_json.dumps(message, default=_plain, allow_nan=False) + "\n")
    _sys.stdout.flush()


def _ask(message):
    global _next_id
    _next_id += 1
    _write({**message, "id": _next_id, "line": _line()})
    while True:
        answer = _sys.stdin.buffer.readline()
        if not answer:
            raise LowpoError("Lowpo stopped listening")
        reply = _json.loads(answer.decode("utf-8"))
        if reply.get("id") != _next_id:
            continue
        if reply.get("ok"):
            return reply.get("result")
        raise LowpoError(reply.get("error") or "failed")


def call(tool, **params):
    """Runs a Lowpo tool and returns its result, e.g. call("scene_add_primitive", type="cube")["id"]."""
    return _ask({"tool": tool, "params": params})


def send(tool, **params):
    """Like call, without waiting for the result: faster for thousands of calls. A failure ends the script."""
    _write({"tool": tool, "params": params, "line": _line()})


def state():
    """{objects, groups, materials} of the document, without the meshes."""
    return _ask({"op": "state"})


def get_object(id_or_name):
    """One object with its mesh."""
    return _ask({"op": "getObject", "object": id_or_name})


def add_meshes(items):
    """Adds many meshes in one step (Mesh objects or dicts with the parameters of scene_add_mesh); returns their ids."""
    return _ask({"op": "addMeshes", "items": list(items)})


def add_mesh(item):
    """Adds one mesh; returns its id."""
    return add_meshes([item])[0]


def log(*values):
    """A line for the script's console output."""
    _sys.stdout.write(" ".join(str(v) for v in values) + "\n")
    _sys.stdout.flush()
