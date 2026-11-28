import subprocess
import sys
from pathlib import Path


def main():
    mode = sys.argv[3:]
    if len(sys.argv) < 3 or mode not in ([], ["--shared-desktop"]):
        return 2

    shared_desktop = bool(mode)
    worker = Path(__file__).with_name("codex-shared-desktop.mjs" if shared_desktop else "codex-daily.mjs")
    process = subprocess.run(
        [sys.argv[1], "--disable-warning=ExperimentalWarning", str(worker), *([] if shared_desktop else ["--tick"]), sys.argv[2]],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    return process.returncode


if __name__ == "__main__":
    sys.exit(main())
