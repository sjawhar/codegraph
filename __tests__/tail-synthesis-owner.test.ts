/**
 * Capture tests for the c4 owner-keyed evaluators (INFRA-6812 R9, D6, PR c4;
 * wave B tests 1a-1d, tail-synthesis-harness.ts). A pass whose fixture's meeting
 * edit creates no key (it edits inside an existing owner, or removes one) names a
 * creating edit for test 1d: a new owner of the pass's kind.
 */
import { describeTailPassCapture } from './tail-synthesis-harness';

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

describeTailPassCapture('flutterEdges', {
  creatingEdit: {
    'lib/toggle.dart': lines(
      "import 'package:flutter/material.dart';",
      '',
      'class Toggle extends StatefulWidget {',
      '  @override',
      '  State<Toggle> createState() => ToggleState();',
      '}',
      '',
      'class ToggleState extends State<Toggle> {',
      '  bool on = false;',
      '',
      '  void flip() {',
      '    setState(() {',
      '      on = !on;',
      '    });',
      '  }',
      '',
      '  @override',
      '  Widget build(BuildContext context) {',
      "    return Text('$on');",
      '  }',
      '}',
    ),
  },
});

describeTailPassCapture('arkuiStateEdges', {
  creatingEdit: {
    'entry/src/main/ets/pages/Other.ets': lines(
      '@Entry',
      '@Component',
      'struct Other {',
      '  @State flag: boolean = false;',
      '',
      '  flip(): void {',
      '    this.flag = !this.flag;',
      '  }',
      '',
      '  build() {',
      '    Column() {',
      '      Text(`${this.flag}`)',
      '    }',
      '  }',
      '}',
    ),
  },
});

describeTailPassCapture('cppEdges');

describeTailPassCapture('kotlinExpectActual', {
  creatingEdit: {
    'shared/src/commonMain/kotlin/Clock.kt': lines('package com.example.shared', '', 'expect fun nowMillis(): Long'),
    'shared/src/jvmMain/kotlin/Clock.jvm.kt': lines('package com.example.shared', '', 'actual fun nowMillis(): Long = 0L'),
  },
});

describeTailPassCapture('expoXPlatEdges');

describeTailPassCapture('mybatisEdges');
