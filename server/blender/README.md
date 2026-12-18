# Headless Blender for the AIs

`install-blender.sh` (as root, safe to rerun) installs:

| Where | What | Pinned by |
|---|---|---|
| `/opt/blender-5.3.1` | Blender 5.3.1, official Linux build from download.blender.org (406 MB download, 1.3 GB unpacked) | SHA-256 `32949925…bc182fe` in the script, also checked against Blender's published `blender-5.3.1.sha256` |
| `/opt/aiws-blender/venv` | blender-mcp 1.0.3 (Blender Lab, `projects.blender.org/lab/blender_mcp`, GPL-3.0-or-later) and its 38 dependencies on Python 3.13 | git commit `2cea8d56…` (tag v1.0.3); wheels by hash in `requirements.lock`, the same versions as the owner's laptop |
| `/opt/aiws-blender/bin/aiws-blender-mcp` | The MCP server the AIs start (from `aiws-blender-mcp.py`) | |
| `/opt/aiws-blender/bin/blender` | `BLENDER_PATH`: runs one Blender job under the rules below (from `blender-wrap.py`) | |
| apt | `python3-venv`, `git`, and the X11/GL libraries the build links against (`libsm6`, `libice6`, Mesa's `libegl-mesa0`, …) | Debian |

Everything under `/opt` belongs to root and is read-only for everyone else. uv/uvx for other MCP servers come from `server/mcp/install-mcp.sh`.

## How the AIs get it

`runner/src/mcp-catalog.ts` has Blender as its first built-in entry: off by default, switched on per category. When it is on, every turn's box also shows `/opt/blender-5.3.1` and `/opt/aiws-blender` read-only. Only the exact catalogue entry gets these folders; a server a person adds never does.

Like every stdio MCP server, it is started through `runner/src/mcp-limit.ts` inside the AI's box: 3 GB memory for the server and everything it starts, 125 s per tool call, 3 cores, its own pid namespace, and for Blender no network.

## Which tools work here

There is no Blender window, so only the tools that run `blender --background` work: the six ending in `_for_cli` (`execute_blender_code_for_cli`, `get_blendfile_summary_{datablocks,missing_files,of_linked_libraries,path_info,usage_guess}_for_cli`), plus the three documentation tools (`search_api_docs`, `search_manual_docs`, `get_python_api_docs`). `aiws-blender-mcp` offers only these nine and adds a short note to the server's instructions. The note says `execute_blender_code_for_cli` is the way to run Blender here, so the AIs do not look for a `blender` program.

Before the package's own code runs, a thin layer in the launcher checks `blend_file`. It catches the usual first mistakes and answers each in plain words, with an example path in the working folder (the server's current directory):

- a folder, `"."`, an empty value or a missing argument (Blender 5 would otherwise answer "Could not find a project within the specified path")
- a path without the `.blend` ending
- a folder that does not exist
- a summary of a file that does not exist yet

A relative path counts from the working folder. The tool descriptions say that a missing `.blend` is created. `execute_blender_code_for_cli` adds `aiws_created_blend_file` and `aiws_saved_blend_files` to its answer, so the AI can see what a save under another name wrote.

The other seventeen need a running Blender with the add-on (`execute_blender_code`, `get_objects_summary`, `get_object_detail_summary`, `render_thumbnail_to_path`, `render_viewport_to_path`, the non-CLI `get_blendfile_summary_*`, the screenshots and the `jump_to_*` tools). The screenshots and `jump_to_*` need a window, and none of them can work here. They are left for the later bridge to Blender on the owner's PC.

`BLENDER_PATH` is the binary that the `_for_cli` tools run as `blender --background <file> --python-expr <code>`. Each call is a fresh Blender: only what the code saves is kept.

## The wrapper (`bin/blender`)

- **One job at a time on the server**: an exclusive `flock` on `/opt/aiws-blender/lock`, opened read-only. Blender inherits it, so the lock lasts as long as anything the job started. A second job waits up to 30 s and is then told that Blender is busy.
- **110 s per job**: then the whole process group is killed, and blender-mcp passes on a plain message. A hard `RLIMIT_CPU` (3 cores × 110 s + 30 s) is the backstop.
- `-t 3`, pinned to 3 cores, `oom_score_adj` 1000, no core dumps.
- `--factory-startup --disable-autoexec --offline-mode`. Scripts inside .blend files do not run.
- If a `.blend` path does not exist yet, it is first created from the default scene, so an AI can start a new file.

## Measured on the AI server (17 December 2026, 4 cores, no GPU)

- Download 4 s, unpack 14 s. A first install takes 29 s; a rerun takes 1 s.
- One call that builds a scene with six objects and saves it takes 0.6 s. Reopening it takes about 1 s.
- 640×360 preview: Cycles on the CPU at 32 samples takes 4.3 s. EEVEE runs without a display on Mesa's software OpenGL and takes 31 s, mostly shader compiling.
- A job that grew past 3 GB was stopped after 3 s, and the next call worked. A 300 s job was stopped at 110 s.

## Limits that are not airtight

- The AI can run `/opt/blender-5.3.1/blender` directly as a shell command (that asks for approval unless bypass is on). That run skips the wrapper. It is then held only by the category's systemd memory cap.
- The runner unit has `MemoryMax=2G` for the whole category, which is below the 3 GB set here. Under that cap the kernel should kill Blender first (it has `oom_score_adj` 1000), so the runner survives; this was not tested under the real unit. For real 3 GB jobs, raise the unit to about `MemoryMax=4G`.
- If an AI holds the lock on purpose, Blender is blocked for other categories until that turn ends.
