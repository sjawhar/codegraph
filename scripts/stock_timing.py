"""Parse CodeGraph 1.6.4 full-sync timings and run balanced, restored trials."""
from collections import defaultdict
from dataclasses import dataclass
import os
from pathlib import Path
import re
import subprocess
from time import perf_counter_ns
from typing import Callable


STOCK_PASSES = frozenset('''fieldEdges closureCollEdges tierEdges tauriEdges testRequestEdges
emitterEdges renderEdges jsxEdges vueEdges svelteKitEdges pascalEdges flutterEdges arkuiStateEdges
arkuiEmitter arkuiRoutes cppEdges ifaceEdges kotlinExpectActual goGrpcEdges rnEventEdgesList
fabricNativeEdges expoXPlatEdges rnXPlatEdges mybatisEdges ginEdges thunkEdges constAliasEdges
registryEdges rtkEdges piniaEdges vuexEdges celeryEdges springEdges mediatrEdges sidekiqEdges
erlangBehaviourEdges laravelEdges cFnPtrEdges cppTemplateEdges goframeEdges goFuncFieldEdges
expoRouterReturnEdges nextLinkEdges nextProxyEdges reactRouterLinkEdges tanstackLinkEdges vueRouterLinkEdges
angularTemplateEdges svelteKitPageEdges svelteKitLinkEdges nixOptionEdges'''.split())
SYNTH_CHECKPOINTS = frozenset(('goMethodContains', 'goImplements', 'dedupe-merge', 'insertMergedEdges'))
BATCH_CHECKPOINTS = frozenset(('ref-index-recreate', 'edge-index-recreate', 'deferred-edge-index', 'callback-synthesis'))
PHASES = frozenset('''sync-added-module-importers sync-barrel-modules sync-default-exports
sync-failed-ref-retry sync-module-config sync-name-matched-imports sync-navigation-retry
sync-object-members sync-rebind sync-ref-load sync-retargeted-modules sync-route-modules
sync-type-rebind sync-workspace-manifests sync-workspace-packages sync-framework-detect
sync-removed-module-importers sync-scan sync-tracked-load parameter-flow'''.split()) | BATCH_CHECKPOINTS
PROBES = frozenset('''reconcile index-file synthesis-total synthesis-publish parameter-flow-total
post-extract chained-conformance deferred-this-member maintenance resolve-batch'''.split())
RECONCILE_PARTS = frozenset(('sync-scan', 'sync-tracked-load', 'sync-framework-detect', 'sync-removed-module-importers'))
ANSI = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]')
TIMING = re.compile(r'\[(phase|synth|e1)-timing\] ([A-Za-z0-9-]+): (\d+(?:\.\d+)?)ms(?: |$)')


class TimingError(ValueError):
    """A fixed error code that can safely leave the worker."""


def parse_sync(log_text, wall_ms, expected_changed, *, require_synthesis=True, passes=STOCK_PASSES):
    """Return allowlisted aggregate fields. Native-only synthesis excludes staging setup/publication."""
    log = ANSI.sub('', log_text)
    phases, synth, probes = defaultdict(list), defaultdict(list), defaultdict(list)
    destinations = {'phase': (PHASES, phases), 'synth': (passes | SYNTH_CHECKPOINTS, synth), 'e1': (PROBES, probes)}
    for line in log.splitlines():
        match = TIMING.search(line)
        if match:
            group, name, duration = match.groups()
            allowed, destination = destinations[group]
            if name not in allowed:
                raise TimingError(f'{group}_unknown_timing')
            destination[name].append(float(duration))
        elif '[synth-timing]' in line or '[e1-timing]' in line:
            raise TimingError('malformed_synthesis_or_probe_timing')
        elif '[phase-timing]' in line and not re.search(r'\[phase-timing\] sync-declared-packages: \d+ refs re-opened', line):
            raise TimingError('malformed_phase_timing')

    reports = re.findall(r'\bSynced ([\d,]+) changed files\b', log)
    cli_counts = {}
    if expected_changed == 0 and not reports and re.search(r'\b(?:Already up to date|No files changed)\b', log):
        cli_changed = 0
    else:
        if len(reports) != 1 or int(reports[0].replace(',', '')) != expected_changed:
            raise TimingError('cli_changed_count')
        cli_changed = expected_changed
        summaries = [line for line in log.splitlines() if re.search(r'\b[\d,]+ nodes in (?:[\d.]+(?:ms|s|m)|[\d.]+m [\d.]+s)', line)]
        if len(summaries) != 1:
            raise TimingError('cli_change_details')
        cli_counts = {key.lower(): int(count.replace(',', '')) for key, count in re.findall(r'\b(Added|Modified|Removed): ([\d,]+)', summaries[0])}
        if sum(cli_counts.values()) != cli_changed:
            raise TimingError('cli_change_details')

    if not {'sync-scan', 'sync-tracked-load'} <= phases.keys():
        raise TimingError('full_scan_coverage')
    if expected_changed and cli_counts.get('removed', 0) < expected_changed and 'sync-framework-detect' not in phases:
        raise TimingError('framework_detection_coverage')
    if any(len(values) != 1 for name, values in phases.items() if name not in BATCH_CHECKPOINTS | {'parameter-flow'}):
        raise TimingError('duplicated_phase')
    if any(len(values) != 1 for name, values in probes.items() if name not in ('index-file', 'resolve-batch')):
        raise TimingError('duplicated_probe')

    synthesis_passes = {name: values[0] for name, values in synth.items()}
    exclusive_merge = None
    native_synthesis = 0.0
    if synth or require_synthesis:
        if synth.keys() != passes | SYNTH_CHECKPOINTS or any(len(values) != 1 for values in synth.values()):
            raise TimingError('synthesis_pass_coverage')
        registry_ms = sum(synthesis_passes[name] for name in passes)
        # refreshSynthesis passes a null pool. dedupe-merge's elapsed interval contains the serial registry passes.
        exclusive_merge = synthesis_passes['dedupe-merge'] - registry_ms
        if exclusive_merge < 0:
            raise TimingError('synthesis_overlap')
        native_synthesis = sum(synthesis_passes[name] for name in SYNTH_CHECKPOINTS)

    phase_totals = {name: sum(values) if name in BATCH_CHECKPOINTS else max(values) for name, values in phases.items()}
    accounted = dict(phase_totals)
    if 'sync-workspace-packages' in accounted:
        # Both timers start at tWorkspace in stock. Keep the longer interval for the budget.
        accounted.pop('sync-workspace-manifests', None)
    probe_totals = {name: sum(values) for name, values in probes.items()}
    # The resolver batch logs callback-synthesis even when sync passed synthesize=false.
    # That interval includes deferred index creation and is separate from refreshSynthesis.
    if 'callback-synthesis' in accounted:
        accounted.pop('deferred-edge-index', None)
    if 'resolve-batch' in probe_totals:
        for name in BATCH_CHECKPOINTS:
            accounted.pop(name, None)
        accounted['resolve-batch'] = probe_totals['resolve-batch']
    if 'reconcile' in probe_totals:
        for name in RECONCILE_PARTS:
            accounted.pop(name, None)
        accounted['reconcile'] = probe_totals['reconcile']
    elif 'index-file' in probe_totals:
        accounted['index-file'] = probe_totals['index-file']
    if 'parameter-flow-total' in probe_totals:
        accounted.pop('parameter-flow', None)
    for name in ('parameter-flow-total', 'post-extract', 'chained-conformance', 'deferred-this-member', 'maintenance'):
        if name in probe_totals:
            accounted[name] = probe_totals[name]

    synthesis_ms = probe_totals.get('synthesis-total', native_synthesis)
    synth_publish = probe_totals.get('synthesis-publish')
    if 'synthesis-total' in probe_totals and (not synth or synth_publish is None or synthesis_ms + 5 < native_synthesis + synth_publish):
        raise TimingError('synthesis_probe_nesting')
    if synthesis_ms:
        accounted['whole-graph-synthesis' if 'synthesis-total' in probe_totals else 'native-synthesis-floor'] = synthesis_ms
    total = sum(accounted.values())
    if wall_ms <= 0 or total > wall_ms + 5:
        raise TimingError('accounted_exceeds_wall')
    per_file_ms = probe_totals.get('index-file')
    return {
        'wall_ms': wall_ms,
        'cli_changed': cli_changed,
        'cli_counts_by_operation': cli_counts,
        'phases_ms': phase_totals,
        'parameter_flow_checkpoints_ms': phases.get('parameter-flow', []),
        'probe_phases_ms': probe_totals,
        'probe_index_file_calls': len(probes.get('index-file', [])),
        'synthesis_passes_ms': synthesis_passes,
        'synthesis_merge_exclusive_ms': exclusive_merge,
        'native_synthesis_floor_ms': native_synthesis,
        'synthesis_ms': synthesis_ms,
        'synthesis_basis': 'refreshSynthesis including publish' if 'synthesis-total' in probe_totals else 'stock debug lower bound',
        'synthesis_share': synthesis_ms / wall_ms,
        'accounted_phases_ms': accounted,
        'accounted_ms': total,
        'residual_ms': wall_ms - total,
        'scan_plus_index_file_ms': None if per_file_ms is None else max(phases['sync-scan']) + per_file_ms,
    }


@dataclass(frozen=True)
class SyncCase:
    pair_id: str
    expected_changed: int
    prepare: Callable[[Path], Path]
    verify: Callable[[Path], dict] | None = None
    require_synthesis: bool = True


def repeat_sync(cli, cases, scratch, emit, *, rounds=3, preload=None, env=None, control=None):
    """Run opposite orders in alternating blocks. Prepare and verify run outside the CLI timer."""
    if rounds <= 0 or not cases or len({case.pair_id for case in cases}) != len(cases):
        raise ValueError('invalid trials')
    private = Path(scratch)
    private.mkdir(mode=0o700)
    cli = Path(cli).resolve(strict=True)
    cli_env = dict(os.environ if env is None else env)
    cli_env.update(GIT_NO_LAZY_FETCH='1', CODEGRAPH_SYNTH_TIMINGS='all', NO_COLOR='1', FORCE_COLOR='0')
    cli_env.pop('NODE_OPTIONS', None)
    cli_env.pop('CODEGRAPH_DEBUG', None)
    if preload:
        cli_env['NODE_OPTIONS'] = f'--require="{Path(preload).resolve(strict=True)}"'
        cli_env['E1_STOCK_DIST'] = str(cli.parent.parent / 'lib' / 'dist')
    rows = []
    for round_number in range(1, rounds + 1):
        for case in (cases if round_number % 2 else reversed(cases)):
            position = len(rows) + 1
            trial = private / f'trial-{position}'
            trial.mkdir(mode=0o700)
            checkout = case.prepare(trial)
            log = trial / 'cli.log'
            with log.open('xb') as stream:
                start = perf_counter_ns()
                process = subprocess.run([str(cli), 'sync'], cwd=checkout, env=cli_env, stdout=stream, stderr=subprocess.STDOUT)
                wall_ms = round((perf_counter_ns() - start) / 1_000_000, 3)
            if process.returncode:
                raise TimingError(f'cli_exit_{process.returncode}')
            text = log.read_text(errors='replace')
            if control:
                control(text, wall_ms, case.expected_changed)
            row = parse_sync(text, wall_ms, case.expected_changed, require_synthesis=case.require_synthesis)
            if preload and case.require_synthesis and 'synthesis-total' not in row['probe_phases_ms']:
                raise TimingError('missing_synthesis_probe')
            if case.verify:
                row['verification'] = case.verify(checkout)
            row.update(pair_id=case.pair_id, position=position, round=round_number, expected_changed=case.expected_changed)
            emit(row)
            rows.append(row)
    return rows
