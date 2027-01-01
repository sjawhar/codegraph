/**
 * Capture tests for the c4 file-keyed evaluators (INFRA-6812 R9, D6, PR c4;
 * wave B tests 1a-1d, tail-synthesis-harness.ts). A key is a file, and each
 * pass's meeting edit edits a file that already exists, so it creates no key:
 * each pass names a creating edit for test 1d, a new file the pass's domain takes.
 */
import { describeTailPassCapture } from './tail-synthesis-harness';

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

describeTailPassCapture('sidekiqEdges', {
  creatingEdit: {
    'app/services/account_service.rb': lines(
      'class AccountService',
      '  def close(user)',
      '    DestroyUserWorker.perform_in(60, user.id)',
      '  end',
      'end',
    ),
  },
});

describeTailPassCapture('arkuiRoutes', {
  creatingEdit: {
    'entry/src/main/ets/pages/Settings.ets': lines(
      "import router from '@ohos.router';",
      '',
      '@Entry',
      '@Component',
      'struct Settings {',
      '  openDetail(): void {',
      "    router.pushUrl({ url: 'pages/Detail' });",
      '  }',
      '',
      '  build() {',
      '    Column() {',
      "      Text('settings')",
      '    }',
      '  }',
      '}',
    ),
  },
});

describeTailPassCapture('vueEdges', {
  creatingEdit: {
    'src/components/Toggle.vue': lines(
      '<template>',
      '  <button @click="flip">toggle</button>',
      '</template>',
      '',
      '<script setup>',
      'function flip() {}',
      '</script>',
    ),
  },
});

describeTailPassCapture('testRequestEdges', {
  creatingEdit: {
    'tests/Feature/ProfileTest.php': lines(
      '<?php',
      'class ProfileTest extends TestCase {',
      "    public function testProfile() { $this->postJson('api/me', ['name' => 'x']); }",
      '}',
    ),
  },
});
