import { it } from 'vitest';
import { checkReplay } from './fixtures/shared-go-func-field-synthesis';

it('replays Go function-field proposals with a winning Go proposal in the base', () =>
  checkReplay('a winning Go proposal'));
