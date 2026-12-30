import { it } from 'vitest';
import { checkReplay } from './fixtures/shared-go-func-field-synthesis';

it('replays Go function-field proposals with a winning earlier proposal in the base', () =>
  checkReplay('a winning earlier proposal'));
