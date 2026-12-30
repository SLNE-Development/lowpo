"""Running the command line of an installed Lowpo: lowpo.cli.check("models/*.lowpo", maxFindings=5)."""
import json
import os
import shutil
import subprocess
import sys


class CliError(Exception):
    """The command failed. `result` is what it printed (usually {"ok": False, "error": ...}), `code` its exit code."""

    def __init__(self, message, code, result=None):
        super().__init__(message)
        self.code, self.result = code, result


def find():
    """The program: $LOWPO_CLI_PATH, then the PATH, then where the installers put it. None if there is none."""
    given = os.environ.get("LOWPO_CLI_PATH")
    if given:
        return given
    for name in ("lowpo-cli", "lowpo"):
        found = shutil.which(name)
        if found:
            return found
    if sys.platform == "win32":
        places = [os.path.join(os.environ.get(v, ""), "Lowpo", name) for v in ("LOCALAPPDATA", "ProgramFiles") for name in ("lowpo-cli.exe", "lowpo.exe")]
    elif sys.platform == "darwin":
        places = ["/Applications/Lowpo.app/Contents/MacOS/lowpo-cli", "/Applications/Lowpo.app/Contents/MacOS/lowpo"]
    else:
        places = []
    return next((p for p in places if os.path.isfile(p)), None)


def run(*arguments, params=None, agent=None, timeout=None, progress=False):
    """Runs a command line and returns (exit code, JSON result). Raises CliError for wrong usage and crashes.

    `params`: parameters as a dict, passed as JSON over standard input. `progress`: show progress on standard error.
    """
    program = find()
    if program is None:
        raise CliError("Lowpo was not found: install it or set LOWPO_CLI_PATH to its lowpo-cli program", 127)
    line = [program, *map(str, arguments)]
    if params is not None:
        line += ["--json", "-"]
    if agent is not None:
        line += ["--agent", agent]
    # LOWPO_ARGS marks scripts that run inside the editor; the instance started here is not one.
    env = {k: v for k, v in os.environ.items() if k != "LOWPO_ARGS"}
    done = subprocess.run(
        line, input=None if params is None else json.dumps(params).encode("utf-8"), stdin=subprocess.DEVNULL if params is None else None,
        stdout=subprocess.PIPE, stderr=None if progress else subprocess.PIPE, timeout=timeout, env=env,
    )
    text = done.stdout.decode("utf-8", "replace").strip()
    try:
        result = json.loads(text) if text else None
    except ValueError:
        result = text
    if done.returncode not in (0, 1):
        notes = (done.stderr or b"").decode("utf-8", "replace").strip()
        message = result.get("error") if isinstance(result, dict) else None
        raise CliError(message or notes or "Lowpo ended with code %d" % done.returncode, done.returncode, result)
    return done.returncode, result


def call(command, **params):
    """Any command of the editor, e.g. call("files.search", maxTriangles=2000). Raises CliError when it fails."""
    code, result = run("call", command, params=params)
    if code != 0 and isinstance(result, dict) and result.get("ok") is False:
        raise CliError(result.get("error") or "failed", code, result)
    return result


def _verb(verb):
    def start(*files, **params):
        code, result = run(verb, *[os.path.abspath(f) for f in files], params=params)
        if code != 0 and isinstance(result, dict) and result.get("ok") is False and "error" in result:
            raise CliError(result["error"], code, result)
        return result

    start.__name__ = verb
    start.__doc__ = "`lowpo-cli %s` on files, folders or patterns; parameters as in the editor (camelCase)." % verb
    return start


check, fix, export, render, lod, run_files = (_verb(v) for v in ("check", "fix", "export", "render", "lod", "run"))
