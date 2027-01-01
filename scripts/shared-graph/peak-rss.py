"""Peak RSS wrapper for the shared sync memory check (runbook row C26).

Usage: python3 -I -B peak-rss.py RECORD -- PROGRAM [ARG...]

Runs PROGRAM with this process's stdin, stdout and stderr, waits for it with
wait4(2) and writes one JSON record to RECORD: the exit status or the
terminating signal, the wall time from spawn to reap, and ru_maxrss. Linux
reports ru_maxrss in KiB for the child and every descendant it waited for, so a
launcher that execs Node, or a shell that waits for the CLI, still reports the
CLI's peak. The wrapper then ends the way the child ended: with its exit status,
or by the same signal, so a caller reads the same status it would read without
the wrapper. A PROGRAM that cannot start gives UNKNOWN (exit 2) and no record.
"""
import json
import os
import resource
import signal
import subprocess
import sys
import time


def unknown(message):
    print(f'UNKNOWN: peak RSS wrapper: {message}', file=sys.stderr)
    return 2


def main(argv):
    if len(argv) < 3 or argv[1] != '--':
        return unknown('usage: peak-rss.py RECORD -- PROGRAM [ARG...]')
    record, command = argv[0], argv[2:]
    start = time.monotonic()
    try:
        child = subprocess.Popen(command)
    except OSError as error:
        return unknown(f'could not start {command[0]}: {error}')
    _, status, usage = os.wait4(child.pid, 0)
    seconds = time.monotonic() - start
    # Popen must not wait for a process this wrapper has reaped.
    child.returncode = os.waitstatus_to_exitcode(status)
    signum = os.WTERMSIG(status) if os.WIFSIGNALED(status) else None
    report = {
        'pid': child.pid,
        'exit': os.WEXITSTATUS(status) if os.WIFEXITED(status) else None,
        'signal': signal.Signals(signum).name if signum else None,
        'seconds': seconds,
        'maxRssBytes': usage.ru_maxrss * 1024,
        'userSeconds': usage.ru_utime,
        'systemSeconds': usage.ru_stime,
    }
    partial = f'{record}.partial'
    with open(partial, 'x', encoding='utf-8') as stream:
        json.dump(report, stream)
    os.replace(partial, record)
    if signum:
        # End by the child's signal. The child may have dumped core already;
        # this process must not add a second core file.
        resource.setrlimit(resource.RLIMIT_CORE, (0, resource.getrlimit(resource.RLIMIT_CORE)[1]))
        signal.signal(signum, signal.SIG_DFL)
        os.kill(os.getpid(), signum)
        return 128 + signum
    return report['exit']


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
