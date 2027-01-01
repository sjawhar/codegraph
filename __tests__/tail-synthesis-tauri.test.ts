/**
 * Capture tests for the tauriEdges evaluator (INFRA-6812 R9, D6, PR c4; wave B
 * tests 1a-1d, tail-synthesis-harness.ts). The fixture's meeting edit renames the
 * caller of an existing command, so it creates no key: the creating edit
 * registers a second command and calls it from a new frontend file.
 */
import { describeTailPassCapture } from './tail-synthesis-harness';

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

describeTailPassCapture('tauriEdges', {
  creatingEdit: {
    'src-tauri/src/lib.rs': lines(
      '#[tauri::command]',
      'fn greet() {}',
      '#[tauri::command]',
      'fn save_file() {}',
      'fn run() { tauri::Builder::default().invoke_handler(tauri::generate_handler![greet, save_file]).run(); }',
    ),
    'src/b.ts': lines(
      'import { invoke } from "@tauri-apps/api/core";',
      'export async function store() { return invoke<void>("save_file"); }',
    ),
  },
});
