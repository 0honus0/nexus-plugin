"""Record real terminal output in private PTYs. Requires Linux, Bash, Vim and tmux."""

import errno
import json
import os
import pty
import select
import shutil
import signal
import subprocess
import tempfile
import termios
import time
from contextlib import contextmanager


@contextmanager
def terminal(directory, command):
    child, master = pty.fork()
    if child == 0:
        os.chdir(directory)
        termios.tcsetwinsize(0, (24, 80))
        env = {
            "HOME": directory,
            "TMPDIR": directory,
            "TERM": "xterm-256color",
            "LANG": "C.UTF-8",
            "PATH": os.environ["PATH"],
            "LD_LIBRARY_PATH": os.environ.get("LD_LIBRARY_PATH", ""),
            "SHELL": "/bin/bash",
            "PS1": r"\[\e[1;36m\]测试@local\[\e[0m\] λ ",
        }
        if command[0] == "zsh":
            env.update(PS1="%B%F{6}测试@local%f%b λ ", SHELL=shutil.which("zsh"))
        os.execvpe(command[0], command, env)

    def read_until(marker, keys="", grid=None):
        if grid:
            termios.tcsetwinsize(master, grid)
        if keys:
            os.write(master, keys.encode())
        limit = time.monotonic() + 8
        data = bytearray()
        while time.monotonic() < limit:
            if not select.select([master], [], [], 0.15)[0]:
                if marker.encode() in data:
                    break
                continue
            try:
                chunk = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            data.extend(chunk)
        if marker.encode() not in data:
            raise RuntimeError(f"Missing {marker!r} in PTY output {data[-300:]!r}")
        return data.decode("utf-8")

    try:
        yield read_until
    finally:
        os.close(master)
        if not os.waitpid(child, os.WNOHANG)[0]:
            os.kill(child, signal.SIGKILL)
            os.waitpid(child, 0)


def record(directory):
    shell = ["/bin/bash", "--noprofile", "--norc", "-i"]
    with terminal(directory, shell) as read:
        prompt = read("λ ")
        # Avoid matching the command's echo before Vim has drawn its first frame.
        editing = read(
            "VIM_READY",
            "vim -Nu NONE -n -i NONE -X -c 'set noshowmode' "
            "-c 'call setline(1, \"VIM_\" . \"READY 中文\")'\r",
        )
        typed = read("APPEND", "A APPEND\x1b")
        resized = read("VIM_READY", grid=(16, 47))
        exited = read("λ ", ":q!\r")
    tmux = ["tmux", "-S", directory + "/test.sock", "-f", "/dev/null"]
    try:
        with terminal(directory, tmux + ["new-session", "-s", "fixture", *shell]) as read:
            started = read("λ ")
            marked = read("TUI_保留", "printf 'TUI_%s\\n' 保留\r")
            # The second client never receives the first client's scrollback.
            detached = read("detached", "\x02d")
        with terminal(directory, tmux + ["attach-session", "-t", "fixture"]) as read:
            attached = read("TUI_保留")
            more = read("TUI_again", "printf 'TUI_%s\\n' again\r")
    finally:
        subprocess.run(tmux + ["kill-server"], check=False, stderr=subprocess.DEVNULL)
    zsh = None
    if shutil.which("zsh"):
        with terminal(directory, ["zsh", "-f", "-i"]) as read:
            zsh = read("λ ")
    return dict(
        zsh=zsh, prompt=prompt, editing=editing, typed=typed, resized=resized, exited=exited,
        started=started, marked=marked, detached=detached, attached=attached, more=more,
    )


if __name__ == "__main__":
    for program in ["vim", "tmux"]:
        if not shutil.which(program):
            raise SystemExit(f"Terminal recovery tests require {program} on PATH")
    with tempfile.TemporaryDirectory(prefix="terminal-replay-") as temporary:
        print(json.dumps(record(temporary)))
