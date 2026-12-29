import ctypes
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


COUNTERS = ('wchar', 'write_bytes')
PR_SET_CHILD_SUBREAPER = 36


class UnknownMeasurement(Exception):
    pass


def snapshot():
    fields = dict(line.split(':', 1) for line in Path('/proc/self/io').read_text().splitlines())
    return {counter: int(fields[counter]) for counter in COUNTERS}


def reap_descendants(deadline):
    reaped = 0
    while True:
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return reaped
        if pid:
            if os.waitstatus_to_exitcode(status) != 0:
                raise UnknownMeasurement('an adopted init descendant failed')
            reaped += 1
        elif time.monotonic() >= deadline:
            raise UnknownMeasurement('an init descendant remained alive 60 seconds after init exited')
        else:
            time.sleep(0.02)


def stop_descendants():
    # An adopted child keeps its PID until this single-threaded meter reaps it.
    parent = str(os.getpid()).encode()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if pid == 0:
            for entry in Path('/proc').iterdir():
                if not entry.name.isdigit():
                    continue
                try:
                    stat = (entry / 'stat').read_bytes().rpartition(b') ')[2].split()
                    if len(stat) > 1 and stat[1] == parent:
                        os.kill(int(entry.name), signal.SIGKILL)
                except (FileNotFoundError, PermissionError, ProcessLookupError):
                    continue
            time.sleep(0.02)
    raise UnknownMeasurement('could not reap the stopped init process tree')


def measure(command):
    # Scanning a process group cannot account for an orphan that was reparented elsewhere.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        raise UnknownMeasurement(f'cannot become an init subreaper: {os.strerror(ctypes.get_errno())}')

    before = snapshot()
    start = time.monotonic()
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, start_new_session=True) as child:
        try:
            status = child.wait(timeout=1800)
            reaped = reap_descendants(time.monotonic() + 60)
        except subprocess.TimeoutExpired as exc:
            child.kill()
            child.wait()
            stop_descendants()
            raise UnknownMeasurement('init exceeded the measurement deadline') from exc
        except BaseException:
            stop_descendants()
            raise
    seconds = time.monotonic() - start
    after = snapshot()
    delta = {key: after[key] - before[key] for key in COUNTERS}
    if any(value < 0 for value in delta.values()):
        raise UnknownMeasurement('a process I/O counter moved backwards')
    return dict(status=status, seconds=seconds, reaped=reaped, before=before, after=after, **delta)


if __name__ == '__main__':
    try:
        receipt, *argv = sys.argv[1:]
        report = measure(argv)
        with open(receipt, 'x') as stream:
            json.dump(report, stream)
    except (UnknownMeasurement, KeyError, OSError, ValueError) as exc:
        print(f'UNKNOWN: c-r3 process I/O measurement: {exc}', file=sys.stderr)
        sys.exit(2)
