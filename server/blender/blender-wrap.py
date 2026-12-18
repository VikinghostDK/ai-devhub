#!/usr/bin/python3 -I
"""
BLENDER_PATH for blender-mcp on the AI server: runs one Blender job under the server's rules.

blender-mcp calls ``blender --background <file.blend> --python-expr <code>``. This adds:

- one Blender at a time on the whole server: an exclusive flock on /opt/aiws-blender/lock (opened
  read-only, so the AIs need no write access). Blender inherits the lock, so it stays held as long as
  Blender or anything it started lives. A job waits up to WAIT_S for its turn.
- a time limit per job (JOB_S); the whole process group is killed when it runs out.
- a hard CPU-time limit (RLIMIT_CPU) that Blender cannot raise, as a backstop: THREADS cores for JOB_S.
- THREADS render threads, pinned to the first THREADS cores; oom_score_adj 1000; no core dumps.
- --factory-startup, --disable-autoexec (scripts inside .blend files do not run), --offline-mode.
- a missing ``*.blend`` is first created from the default scene, so a job can start a new file.

Memory is limited by the MCP limiter around the whole server (aiws mcp-limit.ts), not here.
"""
import ctypes
import fcntl
import os
import resource
import signal
import subprocess
import sys
import time

BLENDER = "@BLENDER@"
LOCK = "/opt/aiws-blender/lock"
JOB_S = 110
WAIT_S = 30
THREADS = 3


def say(msg: str) -> None:
    sys.stderr.write("aiws: " + msg + "\n")
    sys.stderr.flush()


def main() -> int:
    args = sys.argv[1:]
    if len(args) >= 2 and args[0] == "--background" and not args[1].startswith("-"):
        blend = args[1]
        if not os.path.exists(blend) and blend.endswith(".blend"):
            folder = os.path.dirname(os.path.abspath(blend))
            if not os.path.isdir(folder):
                say("the folder for {!r} does not exist.".format(blend))
                return 2
            create = "import bpy\nbpy.ops.wm.save_as_mainfile(filepath={!r})\n".format(os.path.abspath(blend))
            args = ["--background", "--python-expr", create] + args[2:]

    lock = os.open(LOCK, os.O_RDONLY)
    waited = time.monotonic()
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.monotonic() - waited > WAIT_S:
                say("Blender is busy with another job on this server (one at a time). Try again in a minute.")
                return 75
            time.sleep(0.5)

    try:
        allowed = sorted(os.sched_getaffinity(0))
    except OSError:
        allowed = []

    def limits() -> None:
        resource.setrlimit(resource.RLIMIT_CPU, (THREADS * JOB_S + 30, THREADS * JOB_S + 30))
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        try:
            ctypes.CDLL(None, use_errno=True).prctl(1, signal.SIGKILL)  # PR_SET_PDEATHSIG
        except OSError:
            pass
        try:
            with open("/proc/self/oom_score_adj", "w") as fh:
                fh.write("1000")
        except OSError:
            pass
        if len(allowed) > THREADS:
            os.sched_setaffinity(0, allowed[:THREADS])

    cmd = [BLENDER, "--factory-startup", "--disable-autoexec", "--offline-mode", "-t", str(THREADS)] + args
    proc = subprocess.Popen(cmd, pass_fds=(lock,), start_new_session=True, preexec_fn=limits)

    def stop(signum: int, _frame: object) -> None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        finally:
            os._exit(128 + signum)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        code = proc.wait(timeout=JOB_S)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()
        say("Blender was stopped after {:d} s, the time limit for one job on this server. "
            "Make the job smaller (fewer samples, a smaller image, simpler geometry).".format(JOB_S))
        return 124
    if code < 0:
        sig = -code
        if sig == signal.SIGXCPU:
            say("Blender was stopped: it used up its CPU time for one job.")
        elif sig == signal.SIGKILL:
            say("Blender was killed, most likely because it ran out of memory (3 GB for MCP servers here).")
        else:
            say("Blender crashed ({:s}).".format(signal.Signals(sig).name))
        return 128 + sig
    return code


if __name__ == "__main__":
    sys.exit(main())
