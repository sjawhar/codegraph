import * as store from '../src/shared/store';
import { attachBase } from '../src/shared/attachment';
import { holdLock, ownedEntry } from '../src/shared/files';

// Vitest transforms these imports and preserves the shared module mocks.
export const sharedStore = () => store;
export const sharedAttachment = () => ({ attachBase, holdLock, ownedEntry });
