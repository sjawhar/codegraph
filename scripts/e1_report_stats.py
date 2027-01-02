#!/usr/bin/env python3
"""Aggregate the original diagnostic screens and the reviewed cold-update checks."""

from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
from statistics import median
import sys
from e1_cases import BASE, COHORTS, OLD_BASE, case_digest, frozen_cohorts


GO_PASSES = {'goMethodContains', 'goImplements', 'ifaceEdges', 'goFuncFieldEdges', 'ginEdges', 'goGrpcEdges', 'goframeEdges'}


PRIMARY = ('1', '10', '30')
EXPECTED = {'1': (11734, 11425, 11682, 10984, 11689), '10': (11821, 11811, 11680, 9195, 10230),
            '30': (10939, 11127, 10652, 10796, 10054), '1-production': (10939, 11127, 10652, 10796, 10054)}


def verdict(value, status, **more):
    return {'status': status, 'value': value, **more}


def qualified_cases(records, mode, groups):
    edits = {item['number']: item for item in groups[mode]}
    selected = [record for record in records if record['stage'] == 'selected']
    if (len(selected) != 1 or selected[0]['size'] != mode or
            tuple(selected[0]['pairNumbers']) != EXPECTED[mode] or
            selected[0]['bases'] != sorted({item['base'] for item in edits.values()}) or
            selected[0].get('cachePolicy') != 'paired-restores-no-cache-flush'):
        return False
    seen = set()
    for start in (record for record in records if record['stage'] == 'pair_start'):
        number = start['number']
        edit = edits.get(number)
        if (not edit or number in seen or start.get('caseSha256') != case_digest(edit) or
                start.get('base') != edit['base'] or start.get('parent') != edit['parent'] or
                start.get('paths') != len(edit['paths']) or len(start.get('tree', '')) != 40):
            return False
        seen.add(number)
    return all(record['number'] in seen for record in records if 'number' in record and record['stage'] != 'pair_failed')


def load(receipt_root):
    rows, jobs = {}, {}
    for mode in ('control', *COHORTS):
        outcome = receipt_root / mode / 'outcome.json'
        if not outcome.is_file():
            jobs[mode] = {'state': 'missing-outcome'}
            continue
        result = json.loads(outcome.read_bytes())
        files = result['results']
        jobs[mode] = {key: result[key] for key in ('job', 'uid', 'head', 'conditions')}
        if result['mode'] != mode or receipt_root.name != 'receipts-' + result['head'][:8]:
            jobs[mode]['evidenceError'] = 'receipt mode or revision mismatch'
            continue
        jobs[mode]['complete'] = any(row['type'] == 'Complete' and row['status'] == 'True' for row in result['conditions'])
        jobs[mode]['placement'] = (result['placement'] or {}).get('state', 'UNKNOWN')
        if len(files) != 1:
            jobs[mode]['evidenceError'] = 'missing or ambiguous result attempts'
            continue
        file = files[0]
        placement_identity = (result['placement'] or {}).get('identity', {})
        jobs[mode]['exactPodPlacement'] = (bool(file.get('podUid')) and placement_identity.get('podUid') == file['podUid'])
        data = Path(file['path']).read_bytes()
        if sha256(data).hexdigest() != file['sha256']:
            jobs[mode]['evidenceError'] = 'result digest mismatch'
            continue
        records = [json.loads(line) for line in data.splitlines()]
        jobs[mode]['workerExitZero'] = bool(records and records[-1].get('stage') == 'terminal' and records[-1].get('exit') == 0)
        jobs[mode]['sha256'] = file['sha256']
        if mode == 'control':
            rows[mode] = records
            continue
        source = receipt_root.parent / ('input-' + result['head'][:8])
        staged = json.loads((source / 'stage.json').read_bytes())
        groups = frozen_cohorts(source / 'legion-edits-v1.json', source / 'legion-old-edits-v1.json')
        if staged['head'] != result['head'] or not qualified_cases(records, mode, groups):
            jobs[mode]['evidenceError'] = 'pinned cohort identity not verified'
            continue
        jobs[mode]['completedPairs'] = sorted(record['number'] for record in records if record['stage'] == 'pair_complete')
        rows[mode] = records
    return rows, jobs


def pair_rows(records):
    pairs = {row['number']: defaultdict(list) for row in records if row['stage'] == 'pair_start'}
    for row in records:
        if row.get('number') in pairs:
            pairs[row['number']][row['stage']].append(row)
    return pairs


def first(records, key):
    rows = records.get(key, [])
    return rows[0] if len(rows) == 1 else None


def one_path_affected(pairs):
    eligible, unclassified = [], 0
    for pair, stages in pairs.items():
        data = first(stages, 'soundness')
        if not data or not data['summary']['complete'] or not data['affected']:
            unclassified += 1
            continue
        if not data['summary']['bodyOnlyOneGoFile']:
            continue
        affected = data['affected']
        if data['dependencyRecords']['referencePopulationComplete']:
            eligible.append({'number': pair, 'timesOwn': affected['affectedOverChangedFileRefs'],
                             'shareAll': affected['baseAffectedFraction']})
        else:
            unclassified += 1
    unclassified += max(0, 5 - len(pairs))
    if not eligible:
        return verdict(None, 'INCONCLUSIVE', qualifyingPairs=0, unclassified=unclassified)
    ratios = [row['timesOwn'] for row in eligible if row['timesOwn'] is not None]
    worst_own = max(ratios, default=None)
    worst_population = max(row['shareAll'] for row in eligible)
    state = ('FAIL' if (worst_own is not None and worst_own > 50) or worst_population > 0.05 else
             'PASS' if len(ratios) == len(eligible) and worst_own <= 3 and not unclassified and
             all(first(pairs[row['number']], 'soundness')['base']['unsupportedReads'] == 0 for row in eligible)
             else 'INCONCLUSIVE')
    return verdict({'maxTimesOwn': worst_own, 'maxShareAll': worst_population}, state,
                   pairs=eligible, unclassified=unclassified)


def attribution(pairs, repair_round):
    observations = [first(stages, 'soundness') for cohort in PRIMARY for stages in pairs[cohort].values()]
    verified = [row for row in observations if row and row['edges']]
    missing = sum(row['edges']['uncoveredEdges'] for row in verified)
    unscorable = sum(row['edges']['unscorableEdges'] for row in verified)
    verdict_status = 'INCONCLUSIVE'
    if any(row['referenceStatus'] == 'FAIL' and row['edges']['uncoveredEdges'] > 0 for row in verified) and repair_round > 0:
        verdict_status = 'FAIL'
    elif len(verified) == 15 and all(row['soundnessStatus'] == 'PASS' for row in verified):
        verdict_status = 'PASS'
    return verdict(missing if verified else None, verdict_status, evaluatedPairs=len(verified),
                   unscorableEdges=unscorable, repairRound=repair_round)


def dependencies(rows, controls_match):
    qualified = []
    for cohort in PRIMARY:
        records = rows.get(cohort, [])
        for store in (row for row in records if row['stage'] == 'base_postings' and row['base'] in (BASE, OLD_BASE)):
            captures = [row for row in records if row['stage'] == 'base_capture' and row['base'] == store['base']]
            if len(captures) == 1:
                capture = captures[0]
                if capture['complete'] and capture['rows'] == capture['inventory'] == store['goReferences'] > 0:
                    qualified.append((cohort, store, capture))
    results = [store for _, store, _ in qualified]
    revisions = {row['base'] for row in results}
    if not results or any(row['goReferences'] <= 0 for row in results):
        return {'escape': verdict(None, 'INCONCLUSIVE'), 'originalRecords': verdict(None, 'INCONCLUSIVE'),
                'records': verdict(None, 'INCONCLUSIVE')}
    escape_rate = max(row['escapeReaders'] / row['goReferences'] for row in results)
    maximum_keys = max(row['dependencyKeys'] / row['goReferences'] for row in results)
    maximum_bytes = max(row['postingBytes'] for row in results)
    qualification = [capture for _, _, capture in qualified]
    observed_all = revisions == {BASE, OLD_BASE} and all(
        capture['unsupportedReads'] == 0 and controls_match[cohort] for cohort, _, capture in qualified)
    passing_records = maximum_keys <= 10 and maximum_bytes <= 1_500_000_000 and observed_all
    record_status = 'FAIL' if maximum_keys > 50 else 'PASS' if passing_records else 'INCONCLUSIVE'
    return {
        'escape': verdict(escape_rate, 'FAIL' if escape_rate > 0.10 else 'PASS' if escape_rate <= 0.02 and observed_all else 'INCONCLUSIVE',
                          unsupportedReads=sum(row['unsupportedReads'] for row in qualification)),
        'originalRecords': verdict({'maxKeysPerReference': maximum_keys, 'maxBytes': maximum_bytes}, record_status),
        'records': verdict({'maxKeysPerReference': maximum_keys, 'maxBytes': maximum_bytes},
                           'FAIL' if maximum_bytes > 1_500_000_000 else record_status),
    }


def summarise_ratios(values):
    if not values:
        return None
    result = {'median': median(values), 'min': min(values), 'max': max(values), 'n': len(values)}
    if len(values) > 1:
        exclusions = [median(values[:i] + values[i + 1:]) for i in range(len(values))]
        result['leaveOnePairOut'] = [min(exclusions), max(exclusions)]
    return result


def cold_time(pairs, mode, job, controls_qualified):
    ratios = {}
    routes = Counter()
    qualified = 0
    for pair, stages in pairs.items():
        trials = stages.get('matched_timing', [])
        if len(trials) != 3 or {trial['round'] for trial in trials} != {1, 2, 3}:
            continue
        if any(tuple(trial['order']) != (('stock', 'candidate') if (pair + trial['round'] - 1) % 2
                                        else ('candidate', 'stock')) for trial in trials):
            continue
        if pair not in EXPECTED[mode] or any(
            trial['stock'].get('status') != 'complete' or trial['candidate'].get('status') != 'candidate' or
            trial['candidate'].get('route') not in ('incremental', 'full-rebuild') for trial in trials
        ):
            continue
        if any(trial['stock'].get('wallMs', 0) <= 0 or trial['candidate'].get('wallMs', 0) <= 0 for trial in trials):
            continue
        ratios[pair] = median([trial['candidate']['wallMs'] / trial['stock']['wallMs'] for trial in trials])
        routes.update(trial['candidate'].get('route', 'unknown') for trial in trials)
        comparisons = stages.get('cold_parity', [])
        if (len(comparisons) == 3 and {trial['round'] for trial in comparisons} == {1, 2, 3} and
                all(trial['candidate'].get('route') == 'incremental' and trial['candidate'].get('selectiveUpdate') for trial in trials) and
                all(trial['candidate'].get('postings') == 'captured-admitted-go-rows' and
                    trial['candidate'].get('priorNonGoReaders') == 'absent' for trial in trials) and
                all(result.get('status') == 'PASS' and result.get('exit') == 0 and
                    result.get('reversePostings') for result in comparisons)):
            qualified += 1
    numbers = summarise_ratios(list(ratios.values()))
    status = 'INCONCLUSIVE'
    qualified_placement = (job.get('placement') == 'alone' and job.get('exactPodPlacement'))
    if set(ratios) == set(EXPECTED[mode]) and qualified_placement:
        if numbers['median'] > 1.0:
            status = 'FAIL'
        elif (qualified == 5 and controls_qualified and job.get('complete') and job.get('workerExitZero') and
              job.get('completedPairs') == sorted(EXPECTED[mode])):
            status = 'PASS'
    return verdict(numbers, status, pairRatios=ratios, routes=dict(routes), parityValidIncrementalPairs=qualified)


def diagnostic_time(pairs, maximum, qualified_placement):
    measured, projected_low, projected_high = [], [], []
    for stages in pairs.values():
        phases, replay, synth = (first(stages, key) for key in ('stock_sync', 'replay', 'synthesis_projection'))
        quiet = stages.get('diagnostic_stock_wall') or stages.get('matched_timing', [])
        if (not phases or not replay or phases.get('scan_plus_index_file_ms') is None or
                not replay.get('complete') or replay.get('replayedBindingDifferences') != 0 or
                replay.get('rows', 0) <= 0 or replay['rows'] != replay.get('selectedRows') or
                replay.get('resolved', -1) + replay.get('unresolved', -1) != replay['rows']):
            continue
        if (len(quiet) != 3 or {row['round'] for row in quiet} != {1, 2, 3} or
                any(row['stock'].get('status') != 'complete' or row['stock'].get('wallMs', 0) <= 0 for row in quiet)):
            continue
        stock = median(row['stock']['wallMs'] for row in quiet)
        floor_replay = phases['scan_plus_index_file_ms'] + replay['wallMs']
        measured.append(floor_replay / stock)
        if not synth or set(synth['passes']) != GO_PASSES:
            continue
        low, high = floor_replay, floor_replay
        for name, pass_ in synth['passes'].items():
            duration = phases['synthesis_passes_ms'].get(name)
            if duration is None:
                break
            if 'total' in pass_ and pass_['total'] > 0:
                lower = upper = pass_['affected'] / pass_['total']
            elif all(k in pass_ for k in ('lowerFraction', 'upperFraction')):
                lower, upper = pass_['lowerFraction'], pass_['upperFraction']
            else:
                break
            low += duration * lower
            high += duration * upper
        else:
            projected_low.append(low / stock)
            projected_high.append(high / stock)
    status = 'INCONCLUSIVE'
    if qualified_placement:
        if len(measured) == 5 and median(measured) > 0.8:
            status = 'FAIL'
        elif len(projected_high) == 5 and median(projected_high) <= maximum:
            status = 'PASS'
    return verdict({'measured': summarise_ratios(measured), 'projectedLow': summarise_ratios(projected_low),
                    'projectedHigh': summarise_ratios(projected_high)}, status, primaryColdDecision=False)


def control_checks(records):
    omitted = {row['family'] for row in records if row['stage'] == 'omission_control'
               and row['faultDetected'] is True and row['exit'] != 0}
    intact = [row['exit'] for row in records if row['stage'] == 'intact_dependency_controls']
    fixtures = {row['name']: row['evidence'] for row in records if row['stage'] == 'control'}
    observed = fixtures.get('prior_state_publication', [])
    checks = {
        'dependencyFamilies': omitted == {'absent', 'warm', 'direct', 'initializer'} and intact == [0],
        'stepFour': any(row.get('omissionVerdict') == 'FAIL' and row['control']['uncoveredEdges'] > 0
                        and row['edges']['uncoveredEdges'] == 0 for row in fixtures.get('step-four-omission', [])),
        'repeatedOccurrence': any(row['staleOccurrence']['status'] == 'FAIL' and
                                  row['staleOccurrence']['stored']['tables']['edges']['onlyCandidate'] == 1 and
                                  row['staleOccurrence']['reopenedReads']['differingOutputs'] == 2 and
                                  row['afterWithdrawal']['status'] == 'PASS'
                                  for row in fixtures.get('occurrence-comparator', [])),
        'oldOnlyWithdrawal': any(row.get('control') == 'old_only_withdrawal' and
                                 row['omittedCalls'] == 2 and row['treatedCalls'] == row['oracleCalls'] == 1
                                 for row in observed),
        'derivedOwnershipOmission': any(row.get('control') == 'derived_ownership_omission' and
                                        row['exit'] == 1 and row['preconditions'] and row['mismatches'] for row in observed),
        'derivedWiringAndUnwiring': {(row['control'], row['direction']) for row in observed
                                     if row.get('control') in ('derived_body', 'derived_ownership') and row['exit'] == 0
                                     and row['preconditions'] and not row['mismatches']} ==
                                    {(key, direction) for key in ('derived_body', 'derived_ownership')
                                     for direction in ('forward', 'reverse')},
        'wholeFileDeletion': any(row.get('control') == 'whole_file_deletion' and row['priorCalls'] == 1 and
                                 row['candidateCalls'] == row['oracleCalls'] == 0 for row in observed),
        'twoEditPostings': any(row.get('control') == 'postings_two_edit' and row['firstReopenedMatchesOracle'] and
                               row['secondReopenedFaultDetected'] and row['missingPublishedPostings'] > 0
                               and row['intactMatchesOracle'] and not row['oldPostingsMatchesOracle'] for row in observed),
        'moduleLayout': any(row.get('control') == 'module_layout' and row.get('status') == 'matched_replay'
                            for row in observed),
        'orderOnlyChange': any(row.get('control') == 'order_only_change' and row.get('faultDetected') is True
                               for row in observed),
    }
    return checks


def parity_observations(pairs):
    counts, incremental = Counter(), Counter()
    for mode in COHORTS:
        for stages in pairs[mode].values():
            trial_routes = {trial['round']: trial['candidate'].get('route') for trial in stages['matched_timing']}
            for result in stages['cold_parity']:
                counts[result['status']] += 1
                if trial_routes.get(result['round']) == 'incremental':
                    incremental[result['status']] += 1
    return dict(counts), dict(incremental)


def positioned(job):
    return job.get('placement') == 'alone' and job.get('exactPodPlacement')


def diagnostic_source(mode, original, original_job, records, repair_job):
    combined = dict(original)
    repairs = [row for row in records if row['stage'] == 'diagnostic_repair']
    if (not positioned(repair_job) or len(repairs) != 1 or
            repairs[0]['reason'] != 'oracle_manifest_reference_id_order'):
        return combined, []
    successful = []
    for number, stages in pair_rows(records).items():
        failure = first(original.get(number, {}), 'pair_failed')
        if (number in EXPECTED[mode] and number in repairs[0]['pairNumbers'] and failure and
                failure.get('command') == 'replay' and first(stages, 'pair_complete')):
            combined[number] = stages
            successful.append(number)
    if not positioned(original_job):
        combined = {number: stages for number, stages in combined.items() if number in successful}
    return combined, successful


def stage_engine(root):
    prefix = root.name.removeprefix('receipts-')
    staged = json.loads((root.parent / ('input-' + prefix) / 'stage.json').read_bytes())
    return staged['release']['head'], staged['release']['sha256']


def main():
    root = Path(sys.argv[1])
    repair_round = 0
    rows, jobs = load(root)
    repair_rows, repair_jobs = {}, {}
    if len(sys.argv) > 2:
        repair_root = Path(sys.argv[2])
        if stage_engine(root) != stage_engine(repair_root):
            raise ValueError('diagnostic repair used a different engine archive')
        repair_rows, repair_jobs = load(repair_root)
    pairs = {cohort: pair_rows(rows.get(cohort, ())) for cohort in COHORTS}
    control_job = jobs['control']
    controls = control_checks(rows.get('control', []))
    same_revision = {mode: bool(jobs[mode].get('head') and jobs[mode].get('head') == control_job.get('head'))
                     for mode in COHORTS}
    controls_qualified = {mode: bool(same_revision[mode] and control_job.get('workerExitZero') and
                                    control_job.get('complete') and all(controls.values())) for mode in COHORTS}
    dependency_controls_match = {mode: bool(same_revision[mode] and controls['dependencyFamilies']) for mode in COHORTS}
    checking = {'originalOutsideA': attribution(pairs, repair_round),
                'originalBodyOnlyAffected': one_path_affected(pairs['1']),
                'productionBodyOnlyAffected': one_path_affected(pairs['1-production']),
                **dependencies(rows, dependency_controls_match),
                'controlChecks': controls,
                'controlsQualified': controls_qualified}
    if not controls['stepFour'] and checking['originalOutsideA']['status'] == 'PASS':
        checking['originalOutsideA']['status'] = 'INCONCLUSIVE'
    checking['originalTiming'] = {}
    for mode, maximum in (('1', 0.3), ('30', 0.5)):
        selected, repaired = diagnostic_source(mode, pairs[mode], jobs[mode],
                                               repair_rows.get(mode, ()), repair_jobs.get(mode, {}))
        checking['originalTiming'][mode] = {
            **diagnostic_time(selected, maximum, positioned(jobs[mode]) or bool(repaired)),
            'diagnosticRepairPairs': repaired,
        }
    checking['coldTiming'] = {mode: cold_time(pairs[mode], mode, jobs[mode], controls_qualified[mode]) for mode in COHORTS}
    parity_counts, incremental_parity = parity_observations(pairs)
    parity_qualified = all(controls_qualified.values()) and all(
        jobs[mode].get('completedPairs') == sorted(EXPECTED[mode]) and
        checking['coldTiming'][mode]['parityValidIncrementalPairs'] == 5 for mode in COHORTS
    )
    parity_status = 'PASS' if parity_counts.get('PASS') == 60 and parity_qualified else 'INCONCLUSIVE'
    checking['coldParity'] = verdict(parity_counts, parity_status, incremental=incremental_parity,
                                     expectedComparisons=60, repairRound=repair_round)
    print(json.dumps({'jobs': jobs, 'diagnosticRepairJobs': repair_jobs, 'checks': checking,
                      'stageCounts': {mode: dict(Counter(row['stage'] for row in rows.get(mode, []))) for mode in COHORTS}},
                     indent=2, sort_keys=True, allow_nan=False))


if __name__ == '__main__':
    main()
