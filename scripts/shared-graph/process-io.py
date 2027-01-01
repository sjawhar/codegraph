"""c-r3 write meter: a Linux child subreaper reads /proc/self/io around the CLI and
its adopted descendants until ECHILD; strace records the mapping trace of the
measured process tree. The write bound is wchar plus 32 KiB for each verified
SQLite shared-memory mapping. Anything the meter cannot account for is UNKNOWN.

Ported from the native c-r3 meter (process-io.pinned.py, SHA-256
002434372be7114e2fef9adf102f55b64ee57aee678951fff227b15c67b01c54) with its
instrumentation (write calls in the trace, `-s 1`), its parse-trace verifier and
its instrument controls folded in.
"""
from collections import Counter
import ctypes
from dataclasses import dataclass, replace
import json
import mmap
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time


COUNTERS = ('wchar', 'write_bytes')
PROC_IO = '/proc/self/io'
PR_SET_CHILD_SUBREAPER = 36
WRITER_BYTES = 96 * 1024 * 1024
CONTROL_TIMEOUT = 10
INIT_TIMEOUT = 1800
DESCENDANT_TIMEOUT = 60
CLEANUP_TIMEOUT = 5
TRACER_GRACE = 5
SHM_BYTES = 32 * 1024
HELPER = str(Path(__file__).resolve())
FORK_CALLS = ('clone', 'clone3', 'fork', 'vfork')
MAPPING_CALLS = ('mmap', 'mprotect', 'pkey_mprotect', 'munmap', 'mremap')
WRITE_CALLS = ('write', 'writev', 'pwrite64', 'pwritev', 'pwritev2', 'ftruncate')
TRACE_CALLS = (*FORK_CALLS, 'execve', 'execveat', *MAPPING_CALLS,
               'remap_file_pages', 'shmat', 'rt_sigaction', *WRITE_CALLS)
PERSONALITY_PROBE = ('32 bit', '64 bit')


class UnknownMeasurement(Exception):
    pass


def snapshot():
    fields = dict(line.split(':', 1) for line in Path(PROC_IO).read_text().splitlines())
    counters = {}
    for counter in COUNTERS:
        value = fields.get(counter, '').strip()
        if not value.isdecimal():
            raise UnknownMeasurement(f'missing process I/O counter {counter}')
        counters[counter] = int(value)
    return counters


def reap_descendants(timeout):
    deadline = time.monotonic() + timeout
    reaped = 0
    while True:
        try:
            pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return reaped
        if time.monotonic() >= deadline:
            raise UnknownMeasurement(f'an init descendant remained alive {timeout} seconds after init exited')
        if pid:
            if os.waitstatus_to_exitcode(status) != 0:
                raise UnknownMeasurement('an adopted init descendant failed')
            reaped += 1
        else:
            time.sleep(0.02)


def stop_descendants():
    # With default SIGCHLD, an adopted child keeps its PID until we reap it.
    parent = str(os.getpid()).encode()
    deadline = time.monotonic() + CLEANUP_TIMEOUT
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
    raise UnknownMeasurement('could not reap the stopped process tree')


def set_subreaper(enabled):
    # SIG_IGN survives exec and can cause wait to miss a child's I/O.
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_CHILD_SUBREAPER, int(enabled), 0, 0, 0) != 0:
        raise UnknownMeasurement(f'cannot set child subreaping: {os.strerror(ctypes.get_errno())}')


def exit_code(pid):
    """The measured command's exit code if it has ended, without reaping it."""
    info = os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
    if info is None:
        return None
    return info.si_status if info.si_code == os.CLD_EXITED else -info.si_status


def adopted_end(status, command_status):
    # The CLI stops a helper (its liveness watchdog) with SIGTERM and exits
    # without waiting, so the meter adopts it. Only that end, seen after the
    # command exited 0, is accepted; the helper's I/O is counted when it is reaped.
    if status == 0:
        return 'exited'
    if status == -signal.SIGTERM and command_status == 0:
        return 'terminated'
    raise UnknownMeasurement('an adopted init descendant failed')


def measure(command, *, subreaper=True, after_exit=None, timeout=INIT_TIMEOUT):
    set_subreaper(subreaper)

    before = snapshot()
    start = time.monotonic()
    child = subprocess.Popen(command, stdin=subprocess.DEVNULL, start_new_session=True)
    status = None
    ends = dict(exited=0, terminated=0)
    deadline = start + timeout
    try:
        # Reap every child as it ends, the command and adopted descendants alike,
        # so a descendant's end is judged against whether the command had ended.
        while True:
            try:
                ended = os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            except ChildProcessError:
                break
            if ended is None:
                if time.monotonic() >= deadline:
                    if status is None:
                        raise UnknownMeasurement('init exceeded the measurement deadline')
                    raise UnknownMeasurement(
                        f'an init descendant remained alive {min(DESCENDANT_TIMEOUT, timeout)} seconds after init exited')
                time.sleep(0.02)
                continue
            _, wait_status = os.waitpid(ended.si_pid, 0)
            code = os.waitstatus_to_exitcode(wait_status)
            if ended.si_pid == child.pid:
                status = child.returncode = code
                if after_exit is not None:
                    after_exit(child.pid, status)
                deadline = time.monotonic() + min(DESCENDANT_TIMEOUT, timeout)
            else:
                ends[adopted_end(code, status if status is not None else exit_code(child.pid))] += 1
    except BaseException:
        stop_descendants()
        raise
    seconds = time.monotonic() - start
    after = snapshot()
    delta = {key: after[key] - before[key] for key in COUNTERS}
    if any(value < 0 for value in delta.values()):
        raise UnknownMeasurement('a process I/O counter moved backwards')
    return dict(status=status, seconds=seconds, reaped=ends['exited'] + ends['terminated'], terminated=ends['terminated'],
                before=before, after=after, meter_pid=os.getpid(), child_pid=child.pid, **delta)


def write_report(path, report):
    with open(path, 'x', opener=lambda name, flags: os.open(name, flags, 0o600)) as stream:
        json.dump(report, stream)


def run_known_writer(marker, gate, detached):
    signal.signal(signal.SIGALRM, signal.SIG_DFL)
    signal.alarm(CONTROL_TIMEOUT)
    if detached:
        first = os.fork()
        if first:
            _, status = os.waitpid(first, 0)
            os._exit(os.waitstatus_to_exitcode(status))
        os.setsid()
        if os.fork():
            os._exit(0)
        # An alarm armed by the original writer does not survive fork.
        signal.alarm(CONTROL_TIMEOUT)
        # The supervising meter opens the gate only after reaping the original leader.
        while not gate.exists():
            time.sleep(0.01)

    before = snapshot()
    block = bytes(1024 * 1024)
    with open('/dev/null', 'wb', buffering=0) as sink:
        for _ in range(WRITER_BYTES // len(block)):
            if sink.write(block) != len(block):
                raise UnknownMeasurement('short qualification write')
    witness = dict(pid=os.getpid(), parent=os.getppid(), session=os.getsid(0),
                   wchar=snapshot()['wchar'] - before['wchar'])
    pending = marker.with_suffix('.pending')
    write_report(pending, witness)
    pending.rename(marker)
    os._exit(0)


def qualify_writer(scratch, label, detached=False, orphan=False):
    marker = scratch / f'{label}.writer.json'
    gate = scratch / f'{label}.release'

    def after_exit(pid, status):
        if status != 0:
            raise UnknownMeasurement(f'{label} qualification writer exited {status}')
        if detached:
            try:
                os.killpg(pid, 0)
            except ProcessLookupError:
                gate.touch(mode=0o600, exist_ok=False)
            else:
                raise UnknownMeasurement(f'{label} original process group persisted')
            deadline = time.monotonic() + CONTROL_TIMEOUT
            while not marker.exists() and time.monotonic() < deadline:
                time.sleep(0.01)
        if not marker.exists():
            raise UnknownMeasurement(f'{label} writer did not witness its write')

    report = measure([sys.executable, '-I', HELPER, 'known-writer', str(marker), str(gate),
                      'detached' if detached else 'direct'],
                     subreaper=not orphan, after_exit=after_exit, timeout=CONTROL_TIMEOUT)
    writer = json.loads(marker.read_text())
    if writer['wchar'] < WRITER_BYTES or report['seconds'] <= 0:
        raise UnknownMeasurement(f'{label} fixture did not prove a timed 96 MiB write')
    parent_is_meter = writer['parent'] == report['meter_pid']
    if detached:
        if writer['pid'] == report['child_pid'] or writer['session'] == report['child_pid']:
            raise UnknownMeasurement(f'{label} fixture did not detach')
    elif writer['pid'] != report['child_pid'] or writer['session'] != report['child_pid']:
        raise UnknownMeasurement(f'{label} fixture did not write directly')
    if orphan:
        if report['reaped'] != 0 or report['wchar'] >= WRITER_BYTES or parent_is_meter:
            raise UnknownMeasurement('orphan control did not demonstrate the escaped write')
        report['measurement'] = 'UNKNOWN'
    elif report['reaped'] != int(detached) or report['wchar'] < WRITER_BYTES or not parent_is_meter:
        raise UnknownMeasurement(f'{label} meter missed the known 96 MiB write')
    report.update(writer=writer, original_group_gone=detached)
    write_report(scratch / f'{label}.process-io.json', report)


def qualify(scratch):
    qualify_writer(scratch, 'known-direct')
    qualify_writer(scratch, 'known-write', detached=True)
    # The supervisor owns the orphan after the control meter releases it.
    # Normal measurements always enable subreaping in the measured meter.
    set_subreaper(True)
    try:
        result = subprocess.run([sys.executable, '-I', HELPER, 'orphan-control', str(scratch)])
        reap_descendants(CONTROL_TIMEOUT)
        control = scratch / 'known-orphan.process-io.json'
        if result.returncode != 2 or not control.exists() or json.loads(control.read_text())['measurement'] != 'UNKNOWN':
            raise UnknownMeasurement('subreaper-disabled control did not refuse an observed orphan write')
    finally:
        stop_descendants()


def exercise_syscall_personality():
    if os.uname().machine != 'x86_64' or ctypes.sizeof(ctypes.c_void_p) != 8:
        raise UnknownMeasurement('no syscall personality control for this runtime')
    with mmap.mmap(-1, mmap.PAGESIZE, prot=mmap.PROT_READ | mmap.PROT_WRITE | mmap.PROT_EXEC) as code:
        # i386 getpid via int 0x80, followed by a native syscall from os.getpid.
        code.write(bytes.fromhex('b814000000 cd80 c3'))
        address = ctypes.addressof(ctypes.c_char.from_buffer(code))
        if ctypes.CFUNCTYPE(ctypes.c_int)(address)() != os.getpid():
            raise UnknownMeasurement('could not exercise the compatibility syscall personality')


def read_syscall_census(lines):
    separator = r'-+\s+-+\n'
    if not re.fullmatch(separator, next(lines, '')):
        raise UnknownMeasurement('malformed strace syscall census')
    counts = {}
    for line in lines:
        if re.fullmatch(separator, line):
            break
        row = re.fullmatch(r'(\w+)\s+([1-9][0-9]*)\n', line)
        if not row or row[1] not in TRACE_CALLS or row[1] in counts:
            raise UnknownMeasurement('malformed strace syscall census row')
        counts[row[1]] = int(row[2])
    total = re.fullmatch(r'total\s+([1-9][0-9]*)\n', next(lines, ''))
    if not total or not counts or sum(counts.values()) != int(total[1]) or next(lines, None) is not None:
        raise UnknownMeasurement('incomplete strace syscall census')
    return counts


def trace_calls(trace):
    pending = {}
    unreturned = set()
    observed = Counter()
    with trace.open(encoding='utf-8') as lines:
        for number, line in enumerate(lines, 1):
            if line.split() == ['syscall', 'calls']:
                expected = read_syscall_census(lines)
                break
            match = re.fullmatch(r'\s*(\d+)\s+(.+)\n', line)
            if not match:
                raise UnknownMeasurement(f'unreadable strace record at line {number}')
            pid, event = int(match[1]), match[2]
            began = number
            finished = re.fullmatch(r'\+\+\+ (exited with \d+|killed by SIG[A-Z0-9]+(?: \(core dumped\))?) \+\+\+', event)
            if finished:
                if pid in pending:
                    raise UnknownMeasurement(f'incomplete strace syscall for PID {pid}')
                unreturned.discard(pid)
                yield number, number, pid, 'exit', '', finished[1]
                continue
            if pid in unreturned:
                raise UnknownMeasurement(f'strace recorded a syscall without a return before PID {pid} exited')
            personality = re.fullmatch(rf'\[ Process PID={pid} runs in (.+) mode\. \]', event)
            if personality:
                yield number, number, pid, 'personality', '', personality[1]
                continue
            if event.startswith('--- ') and event.endswith(' ---'):
                continue
            resumed = re.fullmatch(r'<\.\.\. (\w+) resumed>(.*)', event)
            if resumed:
                began, start = pending.pop(pid, (number, ''))
                if not start.startswith(f'{resumed[1]}('):
                    raise UnknownMeasurement(f'unmatched resumed strace syscall for PID {pid}')
                event = start + resumed[2]
            if event.endswith(' <unfinished ...>') and pid not in pending:
                pending[pid] = (number, event.removesuffix(' <unfinished ...>'))
                continue
            call = re.fullmatch(r'(\w+)\((.*)\)\s+= (.+)', event)
            if not call or pid in pending or call[1] not in TRACE_CALLS:
                raise UnknownMeasurement(f'unreadable strace syscall at line {number}')
            if call[3] == '?':
                # strace prints this at task exit without counting a syscall return.
                unreturned.add(pid)
            else:
                observed[call[1]] += 1
            yield began, number, pid, call[1], call[2], call[3]
        else:
            raise UnknownMeasurement('strace syscall census is missing')
    if pending or unreturned:
        raise UnknownMeasurement('strace ended with unfinished syscalls')
    if observed != expected:
        missing = {call: (observed[call], expected.get(call, 0))
                   for call in sorted(observed.keys() | expected.keys())
                   if observed[call] != expected.get(call, 0)}
        raise UnknownMeasurement(f'strace syscall census does not match trace records (observed, expected): {missing}')


def sqlite_shm(path, state):
    try:
        parts = Path(path).relative_to(state).parts
    except ValueError:
        return False
    if len(parts) == 1:
        return re.fullmatch(r'(?:codegraph|overlay-[0-9a-f]{64})\.db-shm', parts[0]) is not None
    if len(parts) == 2:
        return re.fullmatch(r'\.overlay-[A-Za-z0-9]{6}', parts[0]) is not None and parts[1] == 'overlay.db-shm'
    if len(parts) == 3:
        return (re.fullmatch(r'\.overlay-[A-Za-z0-9]{6}', parts[0]) is not None
                and re.fullmatch(r'\.(?:replay|patch|dependency)-[A-Za-z0-9]{6}', parts[1]) is not None
                and parts[2] in ('stage.db-shm', 'extracted.db-shm', 'first-overlay.db-shm'))
    return False


def protection_writes(protection):
    flags = set(protection.split('|'))
    if not flags <= {'PROT_NONE', 'PROT_READ', 'PROT_WRITE', 'PROT_EXEC', 'PROT_SEM'}:
        raise UnknownMeasurement('unclassified mapping protection flags in strace')
    return 'PROT_WRITE' in flags


def shared_mapping(args, span):
    _, length, protection, flags, fd_and_offset = args.split(', ', 4)
    writable = protection_writes(protection)
    flags = set(flags.split('|'))
    if 'MAP_ANONYMOUS' in flags or 'MAP_PRIVATE' in flags:
        return None
    if not flags & {'MAP_SHARED', 'MAP_SHARED_VALIDATE'} or flags & {'MAP_GROWSDOWN', 'MAP_HUGETLB'}:
        raise UnknownMeasurement('unclassified file mapping flags in strace')
    descriptor, _, offset = fd_and_offset.rpartition(', ')
    decoded = re.fullmatch(r'\d+<(.+)>', descriptor)
    if not decoded:
        raise UnknownMeasurement('strace did not identify a shared mapping backing file')
    path = decoded[1]
    if path == 'anon_inode:[io_uring]':
        return None  # A kernel ring has no backing file to dirty.
    if not path.startswith('/'):
        raise UnknownMeasurement('strace did not identify a shared mapping backing file')
    start, end = span
    return dict(start=start, end=end, path=path, length=int(length), offset=int(offset, 0),
                writable_at_mmap=writable)


def audit_sigchld(args):
    if not args.startswith('SIGCHLD, ') or args.startswith('SIGCHLD, NULL, '):
        return
    action = re.match(r'SIGCHLD, \{sa_handler=([^,]+), sa_mask=[^,]+, '
                      r'sa_flags=([^,}]+)(?:, sa_restorer=[^}]+)?\}, ', args)
    if not action:
        raise UnknownMeasurement('strace could not decode an installed SIGCHLD action')
    handler, flags = action.groups()
    if handler in ('SIG_IGN', '0x1') or 'SA_NOCLDWAIT' in flags.split('|'):
        raise UnknownMeasurement('strace saw an auto-reaping SIGCHLD disposition')
    if not re.fullmatch(r'0|SA_\w+(?:\|SA_\w+)*', flags):
        raise UnknownMeasurement('strace could not classify installed SIGCHLD flags')


def overlaps(left, right):
    return max(left[0], right[0]) < min(left[1], right[1])


def contains(outer, inner):
    return outer[0] <= inner[0] < inner[1] <= outer[1]


@dataclass(frozen=True)
class FileRange:
    span: tuple[int, int]
    mapping: dict
    writable: bool


class AddressSpace:
    def __init__(self, ranges=()):
        self.ranges = list(ranges)
        self.pending = []

    def remove(self, span, *, writable_only=False):
        lo, hi = span
        remaining, removed = [], []
        for entry in self.ranges:
            start, end = entry.span
            if (writable_only and not entry.writable) or not overlaps(entry.span, span):
                remaining.append(entry)
                continue
            removed.append(replace(entry, span=(max(start, lo), min(end, hi))))
            if start < lo:
                remaining.append(replace(entry, span=(start, lo)))
            if hi < end:
                remaining.append(replace(entry, span=(hi, end)))
        self.ranges = remaining
        return removed

    def replaces_shared_bytes(self, source, destination):
        for entry in self.ranges:
            start = max(destination[0], entry.span[0])
            end = min(destination[1], entry.span[1])
            if start < end and not contains(source, (start, end)):
                return True
        return False

    def check_order(self, began, ended, spans, touches_shared, copies_space=False):
        self.pending = [entry for entry in self.pending if entry[0] > began]
        for _, prior, prior_shared, prior_copy in self.pending:
            if ((copies_space and prior_shared) or (prior_copy and touches_shared)
                    or ((touches_shared or prior_shared)
                        and any(overlaps(a, b) for a in spans for b in prior))):
                raise UnknownMeasurement('strace cannot order concurrent changes to shared file mappings')
        if ended > began:
            self.pending.append((ended, spans, touches_shared, copies_space))


def shares_address_space(call, args):
    if call in ('fork', 'vfork'):
        return call == 'vfork'
    flags = re.search(r'\bflags=([^,}]+)', args)
    if not flags or not re.fullmatch(r'0|CLONE_\w+(?:\|(?:CLONE_\w+|SIG\w+))*|SIG\w+', flags[1]):
        raise UnknownMeasurement('strace could not decode clone address space flags')
    return 'CLONE_VM' in flags[1].split('|')


def audit_mappings(timeline, state, meter):
    page_size = os.sysconf('SC_PAGE_SIZE')
    spaces = {meter: AddressSpace()}
    charged = []

    def address_range(address, length):
        start = 0 if address == 'NULL' else int(address, 16)
        size = ((int(length) + page_size - 1) // page_size) * page_size
        return start, start + size

    # An unfinished syscall can overlap syscalls from another task. Replay in
    # entry order and refuse overlapping changes whose kernel order matters.
    for began, ended, pid, call, args, result in sorted(timeline):
        space = spaces[pid]
        if call in FORK_CALLS:
            if shares_address_space(call, args):
                spaces[int(result)] = space
            else:
                space.check_order(began, ended, (), False, copies_space=True)
                spaces[int(result)] = AddressSpace(space.ranges)
            continue
        if call in ('execve', 'execveat'):
            spaces[pid] = AddressSpace()
            continue
        if call == 'mmap':
            _, length, _, flags, _ = args.split(', ', 4)
            span = address_range(result, length)
            mapping = shared_mapping(args, span)
            replaces = any(overlaps(span, entry.span) for entry in space.ranges)
            space.check_order(began, ended, (span,), replaces or mapping is not None)
            if replaces and 'MAP_FIXED' not in flags.split('|'):
                raise UnknownMeasurement('strace saw a new mapping over a live shared file range')
            if replaces:
                space.remove(span)
            if mapping is not None:
                space.ranges.append(FileRange(span, mapping, mapping['writable_at_mmap']))
                if mapping['writable_at_mmap']:
                    if (not sqlite_shm(mapping['path'], state) or mapping['length'] != SHM_BYTES
                            or span[1] - span[0] != SHM_BYTES or mapping['offset'] % SHM_BYTES != 0):
                        raise UnknownMeasurement('unclassified writable shared file mapping in strace (see private trace)')
                    charged.append(dict(pid=pid, **mapping, write_source='mmap'))
            continue

        address, length, *extra = args.split(', ')
        span = address_range(address, length)
        if call == 'mremap' and span[0] == span[1]:
            span = span[0], span[0] + 1  # Linux can duplicate a shared mapping with old_size == 0.
        live = [entry for entry in space.ranges if overlaps(span, entry.span)]
        if call == 'munmap':
            space.check_order(began, ended, (span,), bool(live))
            space.remove(span)
        elif call in ('mprotect', 'pkey_mprotect'):
            space.check_order(began, ended, (span,), bool(live))
            # Linux can change part of the range even on error. Keep the
            # original write charge and treat a possible downgrade as live.
            if protection_writes(extra[0]):
                if any(not entry.writable for entry in live):
                    raise UnknownMeasurement('unclassified writable shared file mapping in strace (see private trace)')
            elif any(entry.writable for entry in live):
                affected = space.remove(span, writable_only=True)
                space.ranges.extend(replace(entry, writable=False) for entry in affected)
        elif call == 'mremap':
            new_length, flags, *fixed = extra
            failed = result.startswith('-1 ')
            if failed and flags == '0':
                continue
            dest = address_range(fixed[0] if failed else result, new_length) if not failed or fixed else None
            replaces = dest is not None and space.replaces_shared_bytes(span, dest)
            spans = (span, dest) if dest else (span,)
            space.check_order(began, ended, spans, bool(live or replaces))
            if replaces:
                raise UnknownMeasurement('strace saw mremap replacing a live shared file mapping')
            if not live:
                continue
            if any(entry.mapping['writable_at_mmap'] for entry in live):
                raise UnknownMeasurement('strace saw mremap overlapping a shared file mapping')
            # Protection changes can split kernel VMAs without changing our
            # read-only range. Move exactly the proven source extent.
            if (failed or int(length) == 0 or len(live) != 1 or not contains(live[0].span, span)
                    or set(flags.split('|')) not in ({'0'}, {'MREMAP_MAYMOVE'}, {'MREMAP_MAYMOVE', 'MREMAP_FIXED'})):
                raise UnknownMeasurement('strace could not follow a shared file mremap')
            space.remove(span)
            space.ranges.append(replace(live[0], span=dest))
    return dict(mapping_allowance=len(charged) * SHM_BYTES, writable_shared_mappings=charged)


def mapping_allowance(trace, report, state):
    meter, child = report['meter_pid'], report['child_pid']
    personalities = []
    last_personality = 0
    starts, exits = {}, {}
    seen, executed, mapped = set(), set(), set()
    timeline = []
    for began, ended, pid, call, args, result in trace_calls(trace):
        seen.add(pid)
        if call == 'personality':
            if pid != meter or starts or len(personalities) >= len(PERSONALITY_PROBE):
                raise UnknownMeasurement('strace saw a syscall personality change; compatibility calls are not accounted for')
            personalities.append(result)
            last_personality = ended
        elif call == 'exit':
            if pid in exits:
                raise UnknownMeasurement('strace reported a reused PID')
            exits[pid] = result
        elif call in FORK_CALLS and result.isdecimal():
            if last_personality >= began:
                raise UnknownMeasurement('strace did not prove syscall personality coverage before the first fork')
            if int(result) in starts:
                raise UnknownMeasurement('strace reported a reused PID')
            starts[int(result)] = pid
            timeline.append((began, ended, pid, call, args, result))
        elif call in ('execve', 'execveat') and result == '0':
            executed.add(pid)
            timeline.append((began, ended, pid, call, args, result))
        elif call == 'rt_sigaction' and result == '0':
            audit_sigchld(args)
        elif call in MAPPING_CALLS:
            if call == 'mmap' and result.startswith('-1 '):
                continue
            if call == 'munmap' and result != '0':
                continue
            if call == 'mmap':
                mapped.add(pid)
            timeline.append((began, ended, pid, call, args, result))
        elif call in ('remap_file_pages', 'shmat') and not result.startswith('-1 '):
            raise UnknownMeasurement(f'unclassified {call} in strace')

    if tuple(personalities) != PERSONALITY_PROBE:
        raise UnknownMeasurement('strace did not prove syscall personality coverage')
    if (starts.get(child) != meter or not {meter, child} <= executed or child not in mapped
            or set(exits) != seen or seen != {meter, *starts} or not set(starts.values()) <= seen
            or len(starts) <= report['reaped']
            or exits[meter] != 'exited with 0' or exits[child] != f"exited with {report['status']}"):
        raise UnknownMeasurement('strace did not cover the meter, measured command and all traced descendants')

    return audit_mappings(timeline, state, meter)


def tracer_path(path):
    if not os.path.isabs(path) or not os.access(path, os.X_OK):
        raise UnknownMeasurement('strace is required to account for writable file mappings: give its absolute path')
    return path


def trace_measurement(strace, receipt, trace, command, *, timeout):
    strace = tracer_path(strace)
    trace.touch(mode=0o600, exist_ok=False)
    diagnostics = trace.with_suffix('.strace.stderr')
    cli_stderr = trace.with_suffix('.cli.stderr')
    set_subreaper(True)
    syscalls = ','.join(TRACE_CALLS)
    outer_timeout = timeout + min(DESCENDANT_TIMEOUT, timeout) + CLEANUP_TIMEOUT + TRACER_GRACE
    # Regular files keep a stuck tracee from holding the caller's output pipes open.
    with tempfile.TemporaryFile(dir=trace.parent) as stdout, open(
            diagnostics, 'xb', opener=lambda name, flags: os.open(name, flags, 0o600)) as tracer_stderr:
        try:
            # Keep personality notices: the syscall selector covers native calls.
            # A tracee changing ABI makes the measurement unknown.
            # strace's own per-syscall totals witness records lost from its detailed log.
            # `-s 1` keeps each write's byte count beside its result for the parse-trace check.
            tracer = subprocess.Popen([strace, '-f', '--quiet=attach', '--kill-on-exit', '-yy', '-s', '1',
                                       '-C', '-U', 'name,calls', '-e', f'trace={syscalls}', '-o', str(trace), '--',
                                       sys.executable, '-I', HELPER, 'traced-meter',
                                       str(receipt), str(cli_stderr), str(timeout), *command],
                                      stdin=subprocess.DEVNULL, stdout=stdout, stderr=tracer_stderr,
                                      start_new_session=True)
        except FileNotFoundError as exc:
            raise UnknownMeasurement('strace is required to account for writable file mappings') from exc
        try:
            status = tracer.wait(timeout=outer_timeout)
        except subprocess.TimeoutExpired as exc:
            # The tracer remains unreaped, so its new process group ID is still owned.
            try:
                os.killpg(tracer.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            # An uninterruptible task can keep SIGKILL pending beyond this reap deadline.
            stop_descendants()
            raise UnknownMeasurement('strace exceeded the measurement deadline') from exc
        try:
            os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            pass
        else:
            stop_descendants()
            raise UnknownMeasurement('strace exited with descendants outside the completed trace')
        if os.fstat(tracer_stderr.fileno()).st_size:
            raise UnknownMeasurement('strace emitted diagnostics (see private tracer log)')
        stdout.seek(0)
        shutil.copyfileobj(stdout, sys.stdout.buffer)
    with cli_stderr.open('rb') as stream:
        shutil.copyfileobj(stream, sys.stderr.buffer)
    if status != 0:
        return status
    report = json.loads(receipt.read_text())
    state = (Path.cwd() / os.environ.get('CODEGRAPH_DIR', '.codegraph')).resolve()
    report.update(mapping_allowance(trace, report, state))
    report['measurement'] = 'measured'
    updated = receipt.with_suffix('.pending')
    write_report(updated, report)
    updated.replace(receipt)
    return 0


def verify(trace, report, state, recorded_path, candidate):
    """Checks a traced receipt again and the parse trace against its syscall writes."""
    if report.get('measurement') != 'measured' or report.get('status') != 0:
        raise UnknownMeasurement('meter did not finish a successful traced process tree')
    for counter in COUNTERS:
        try:
            value = report[counter]
            consistent = (type(value) is int and value >= 0
                          and report['after'][counter] - report['before'][counter] == value)
        except (KeyError, TypeError):
            consistent = False
        if not consistent:
            raise UnknownMeasurement(f'missing or inconsistent {counter}')
    maps = mapping_allowance(trace, report, state)
    if any(maps[key] != report.get(key) for key in maps):
        raise UnknownMeasurement('writable mapping receipt disagrees with the syscall trace')

    writes = []
    for _, line, pid, call, args, result in trace_calls(trace):
        if call not in WRITE_CALLS:
            continue
        fd, _, body = args.partition(', ')
        target = re.fullmatch(r'\d+<(.+)>', fd)
        if not target or target[1].removesuffix(' (deleted)') != str(recorded_path):
            continue
        if call != 'write' or not result.isdecimal() or int(result) <= 0 or not body.endswith(', ' + result):
            raise UnknownMeasurement(f'incomplete parser trace write or unsupported mutation at syscall line {line}')
        if target[1] != str(recorded_path):
            raise UnknownMeasurement(f'incomplete parser trace file was removed at syscall line {line}')
        writes.append(dict(line=line, pid=pid, bytes=int(result)))
    raw = Path(candidate).read_bytes()
    if len(raw) != sum(row['bytes'] for row in writes) or (raw and not raw.endswith(b'\n')):
        raise UnknownMeasurement('incomplete parser trace: stored bytes disagree with completed syscall writes')
    if raw.count(b'\n') != len(writes):
        raise UnknownMeasurement('incomplete parser trace: expected one complete append for each parse')
    return dict(parseBytes=len(raw), parseWrites=len(writes), writes=writes, **maps)


INSTRUMENT_PROGRAM = """import mmap, os, sys
state, parse, names = sys.argv[1:]
for name in filter(None, names.split(',')):
    with open(os.path.join(state, name), 'r+b') as stream, mmap.mmap(stream.fileno(), 32768) as mapping:
        mapping[0] = 1
with open(parse, 'ab', buffering=0) as stream:
    stream.write(b'one.go\\n')
    stream.write(b'two.go\\n')
"""


def traced_control(scratch, strace, label, names):
    state = scratch / f'.codegraph-{label}'
    state.mkdir()
    for name in names:
        (state / name).write_bytes(bytes(SHM_BYTES))
    parse = scratch / f'{label}.parse'
    parse.touch(exist_ok=False)
    receipt, trace = scratch / f'{label}.process-io.json', scratch / f'{label}.strace'
    result = subprocess.run([sys.executable, '-I', HELPER, 'trace', strace, str(receipt), str(trace), str(INIT_TIMEOUT),
                             sys.executable, '-I', '-c', INSTRUMENT_PROGRAM, str(state), str(parse), ','.join(names)],
                            env=dict(os.environ, CODEGRAPH_DIR=str(state)), cwd=scratch, stdin=subprocess.DEVNULL,
                            capture_output=True, text=True, timeout=INIT_TIMEOUT)
    return result, state, parse, receipt, trace


def expect_unknown(action, expected, what):
    try:
        action()
    except UnknownMeasurement as exc:
        if expected not in str(exc):
            raise UnknownMeasurement(f'{what} gave a different UNKNOWN: {exc}') from exc
        return str(exc)
    raise UnknownMeasurement(f'{what} did not give UNKNOWN')


def qualify_trace(scratch, strace):
    """Traces a known program, then breaks its trace on purpose and requires UNKNOWN."""
    result, state, parse, receipt, trace = traced_control(scratch, strace, 'traced-shm', ['codegraph.db-shm'])
    if result.returncode != 0:
        raise UnknownMeasurement(f'traced control did not finish: {result.stderr.strip()[-600:]}')
    report = json.loads(receipt.read_text())
    if report['status'] != 0 or report['mapping_allowance'] != SHM_BYTES:
        raise UnknownMeasurement('traced control did not charge its one 32 KiB shared-memory mapping')
    intact = verify(trace, report, state, parse, parse)
    if intact['parseBytes'] != 14 or intact['parseWrites'] != 2:
        raise UnknownMeasurement('traced control did not observe its two complete parse writes')
    lines = trace.read_bytes().splitlines(keepends=True)
    shm = [i for i, line in enumerate(lines) if b'mmap(NULL, 32768, PROT_READ|PROT_WRITE, MAP_SHARED' in line
           and b'/codegraph.db-shm>' in line and b' = 0x' in line]
    if len(shm) != 1:
        raise UnknownMeasurement('traced control did not record exactly one shared-memory mapping')
    omitted, early, partial = scratch / 'mapping-omitted.strace', scratch / 'ended-early.strace', scratch / 'partial.parse'
    omitted.write_bytes(b''.join(lines[:shm[0]] + lines[shm[0] + 1:]))
    early.write_bytes(b''.join(lines[:len(lines) // 2]))
    partial.write_bytes(b'one.go\n')
    controls = dict(
        mapping_omitted=expect_unknown(lambda: verify(omitted, report, state, parse, parse),
                                       'syscall census does not match', 'a trace without its mapping record'),
        trace_ended_early=expect_unknown(lambda: verify(early, report, state, parse, parse),
                                         'syscall census is missing', 'a trace that ended early'),
        parse_ended_early=expect_unknown(lambda: verify(trace, report, state, parse, partial),
                                         'incomplete parser trace', 'a parse trace without its last record'),
    )
    unknown = traced_control(scratch, strace, 'traced-unknown-mapping', ['codegraph.db'])[0]
    if unknown.returncode != 2 or 'unclassified writable shared file mapping' not in unknown.stderr:
        raise UnknownMeasurement('a writable shared mapping of a database file did not give UNKNOWN')
    controls['unknown_mapping'] = unknown.stderr.strip().splitlines()[-1]
    write_report(scratch / 'instrument-controls.json', dict(
        controls, traced=dict(wchar=report['wchar'], write_bytes=report['write_bytes'],
                              mapping_allowance=report['mapping_allowance'], parse_writes=intact['parseWrites'])))
    return controls


def main(mode, *args):
    if mode == 'qualify':
        scratch, strace = Path(args[0]), tracer_path(args[1])
        scratch.mkdir()
        qualify(scratch)
        for name, outcome in qualify_trace(scratch, strace).items():
            print(f'c-r3 instrument control {name}: UNKNOWN as required: {outcome}')
    elif mode == 'orphan-control':
        qualify_writer(Path(args[0]), 'known-orphan', detached=True, orphan=True)
        print('UNKNOWN: c-r3 orphan wrote 96 MiB outside the meter after the original group exited', file=sys.stderr)
        return 2
    elif mode == 'known-writer':
        marker, gate, kind = args
        run_known_writer(Path(marker), Path(gate), kind == 'detached')
    elif mode == 'trace':
        # Each stage gives its own deadline: an unchanged init is short, a changed
        # one gets the time its run has left.
        strace, receipt, trace, deadline, *command = args
        if not deadline.isdecimal() or int(deadline) <= 0:
            raise UnknownMeasurement('the measurement deadline must be a whole number of seconds above 0')
        return trace_measurement(strace, Path(receipt), Path(trace), command, timeout=int(deadline))
    elif mode == 'verify':
        trace, receipt, state, recorded, candidate, output = map(Path, args)
        evidence = verify(trace, json.loads(receipt.read_text()), state, recorded, candidate)
        write_report(output, evidence)
    elif mode == 'traced-meter':
        receipt, cli_stderr, timeout, *command = args
        with open(cli_stderr, 'xb', opener=lambda name, flags: os.open(name, flags, 0o600)) as log:
            os.dup2(log.fileno(), sys.stderr.fileno())
        exercise_syscall_personality()
        report = measure(command, timeout=float(timeout))
        write_report(Path(receipt), dict(report, measurement='UNKNOWN'))
    else:
        raise UnknownMeasurement('unknown process I/O measurement mode')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main(*sys.argv[1:]))
    except (UnknownMeasurement, KeyError, OSError, ValueError, subprocess.SubprocessError) as exc:
        scope = '' if sys.argv[1:2] == ['verify'] else 'process I/O measurement: '
        print(f'UNKNOWN: c-r3 {scope}{exc}', file=sys.stderr)
        sys.exit(2)
