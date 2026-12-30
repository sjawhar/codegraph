import { it } from 'vitest';
import { checkReplay } from './fixtures/shared-go-func-field-synthesis';

it('replays Go function-field proposals with a rewritten final input edge in the base', () =>
  checkReplay('a rewritten final input edge'));
