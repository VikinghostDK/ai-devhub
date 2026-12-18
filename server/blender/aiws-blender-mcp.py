#!/opt/aiws-blender/venv/bin/python3 -I
# SPDX-License-Identifier: GPL-3.0-or-later
"""
blender-mcp 1.0.3 (Blender Lab, projects.blender.org/lab/blender_mcp), unchanged, started the way its own
``blmcp.main()`` starts it over stdio, with these differences for a server without a Blender window:

- only the tools that work without the add-on are offered: the ``*_for_cli`` tools, which run
  ``blender --background`` through BLENDER_PATH, and the three documentation tools. The others need a
  running Blender with the add-on and would only fail here.
- the ``*_for_cli`` tools are put behind a thin layer that checks ``blend_file`` first and answers the
  usual first mistakes (a folder, an empty or missing value, no .blend ending, a missing folder) in plain
  words with an example path in the working folder; a relative path counts from the working folder.
  ``execute_blender_code_for_cli`` also reports which .blend files the call saved. The descriptions say
  how blend_file works and that a new .blend is created. The package's own tool code runs unchanged.
- a short note about this server is added to the server's instructions.

The working folder is this process's current directory: the CLIs start MCP servers in the conversation's folder.
"""
import importlib
import os
import pkgutil
import re
from typing import Annotated

import yaml
from mcp.server.fastmcp import FastMCP
from pydantic import Field

import blmcp
import blmcp.tools as tools_pkg

DOC_TOOLS = {"search_api_docs", "search_manual_docs", "get_python_api_docs"}
EXECUTE = "execute_blender_code_for_cli"

DATA = os.path.join(os.path.dirname(os.path.abspath(blmcp.__file__)), "data")
WORK = os.getcwd()
EXAMPLE = os.path.join(WORK, "scene.blend")
CREATED = "A .blend that does not exist yet is created from Blender's default scene (cube, camera, light) first."

NOTE = """

# On this server

To run Blender, call `{execute}`: that tool is the way to run Blender here. There is no `blender` program
for you to start, so do not look for one on the PATH or in a shell, and there is no Blender window or
add-on connection. Only the tools ending in `_for_cli` and the documentation tools exist; ignore what is
said above about `execute_blender_code` and a connected instance. Each `_for_cli` call starts a fresh
`blender --background` for one job, so nothing is kept between calls except what your code saves.

* `blend_file` is required: the path of a .blend file, normally in your working folder {work}, for
  example `{example}`. Not the folder itself. A relative path counts from the working folder.
  {created}
* Changes are kept only when your code saves them: `bpy.ops.wm.save_mainfile()`, or
  `bpy.ops.wm.save_as_mainfile(filepath=...)` for another name. The answer lists the .blend files saved.
* Assign a dict to `result` to get data back, for example `result = {{"objects": [o.name for o in bpy.data.objects]}}`.
* Previews: set `scene.render.filepath` to a `.png` in the working folder and call
  `bpy.ops.render.render(write_still=True)`. Keep them small, for example 640x360. Cycles on the CPU
  (`scene.cycles.device = "CPU"`, few samples) is quickest for simple scenes; EEVEE works too, on
  software OpenGL, and is slower. There is no graphics card.
* Limits: one Blender job at a time on this server (a call may wait for another one), 110 s per job,
  3 GB of memory, 3 CPU cores, no network inside Blender. Scripts stored in .blend files do not run.
* The bundled manuals are plain RST files in {data}/api and {data}/manual.
""".format(execute=EXECUTE, work=WORK, example=EXAMPLE, created=CREATED, data=DATA)

BLEND_ARG = Annotated[str, Field(description=(
    "Required. Path of a .blend file, normally in the working folder, for example {!r}. Not a folder. "
    "A relative path counts from the working folder. {}".format(EXAMPLE, CREATED)))]
CODE_ARG = Annotated[str, Field(description=(
    "Required. Python run inside Blender (start with `import bpy`). Assign a dict to `result` "
    "to return data. Save with bpy.ops.wm.save_mainfile() to keep changes."))]


def check_blend(value: object, create: bool) -> str:
    """The absolute path to give the package's tool, or a ValueError that says what to pass."""
    how = 'Pass the path of a .blend file, for example blend_file="{:s}".'.format(EXAMPLE)
    if not isinstance(value, str) or not value.strip():
        raise ValueError("blend_file is missing or empty. {:s} {:s}".format(how, CREATED if create else ""))
    path = os.path.expanduser(value.strip())
    if not os.path.isabs(path):
        path = os.path.join(WORK, path)
    path = os.path.normpath(path)
    if os.path.isdir(path):
        raise ValueError('blend_file is a folder ({:s}), not a .blend file. Pass a file inside it, for example '
                         'blend_file="{:s}". {:s}'.format(path, os.path.join(path, "scene.blend"), CREATED if create else ""))
    if not re.search(r"\.blend\d*$", path, re.IGNORECASE):
        raise ValueError('blend_file must be a .blend file: {:s}. For example blend_file="{:s}.blend".'.format(
            path, os.path.splitext(path)[0]))
    folder = os.path.dirname(path)
    if not os.path.isdir(folder):
        raise ValueError('The folder {:s} does not exist. Use the working folder, for example blend_file="{:s}", '
                         'or create the folder first.'.format(folder, EXAMPLE))
    if not create and not os.path.exists(path):
        raise ValueError("{:s} does not exist yet. Make it first with {:s}, which creates a missing .blend "
                         "from Blender's default scene.".format(path, EXECUTE))
    return path


def blend_times(folders: set[str]) -> dict[str, float]:
    out: dict[str, float] = {}
    for folder in folders:
        try:
            for entry in os.scandir(folder):
                if entry.name.lower().endswith(".blend") and entry.is_file():
                    out[entry.path] = entry.stat().st_mtime
        except OSError:
            pass
    return out


def guarded(mcp: FastMCP, name: str) -> None:
    tool = mcp._tool_manager.get_tool(name)  # pylint: disable=protected-access
    assert tool is not None
    original = tool.fn
    if name == EXECUTE:
        def fn(blend_file: BLEND_ARG = "", code: CODE_ARG = "") -> dict[str, object]:
            path = check_blend(blend_file, create=True)
            if not isinstance(code, str) or not code.strip():
                raise ValueError('code is missing or empty. For example code="import bpy\\nresult = '
                                 '{\\"objects\\": [o.name for o in bpy.data.objects]}".')
            folders = {WORK, os.path.dirname(path)}
            new = not os.path.exists(path)
            before = blend_times(folders)
            value = original(blend_file=path, code=code)
            saved = sorted(p for p, t in blend_times(folders).items() if before.get(p) != t and not (new and p == path))
            if isinstance(value, dict):
                if new and os.path.exists(path):
                    value = {**value, "aiws_created_blend_file": path}
                if saved:
                    value = {**value, "aiws_saved_blend_files": saved}
            return value
        intro = ("Run Python (bpy) in Blender on this server: this tool is the way to run Blender here, there is no "
                 "`blender` program to start. blend_file is required: a .blend file, for example {!r}. {} "
                 "Save with bpy.ops.wm.save_mainfile() to keep changes.\n\n").format(EXAMPLE, CREATED)
    else:
        def fn(blend_file: BLEND_ARG = "") -> dict[str, object]:  # type: ignore[misc]
            return original(blend_file=check_blend(blend_file, create=False))
        intro = "blend_file is required: an existing .blend file, for example {!r}.\n\n".format(EXAMPLE)
    mcp.remove_tool(name)
    mcp.add_tool(fn, name=name, title=tool.title, description=intro + (tool.description or ""), annotations=tool.annotations)


def main() -> None:
    with open(os.path.join(DATA, "prompts.yml"), encoding="utf-8") as fh:
        prompts = yaml.safe_load(fh)
    mcp = FastMCP("blender-mcp", instructions=str(prompts["initial_instructions"]) + NOTE)
    for _importer, modname, _ispkg in pkgutil.iter_modules(tools_pkg.__path__):
        if modname.endswith("_toolcode") or modname.startswith("_template_"):
            continue
        mod = importlib.import_module("blmcp.tools.{:s}".format(modname))
        if hasattr(mod, "register"):
            mod.register(mcp)
    for tool in list(mcp._tool_manager.list_tools()):  # pylint: disable=protected-access
        if tool.name.endswith("_for_cli"):
            guarded(mcp, tool.name)
        elif tool.name not in DOC_TOOLS:
            mcp.remove_tool(tool.name)
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
