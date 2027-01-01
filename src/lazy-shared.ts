import type * as Store from './shared/store';
import type * as Attachment from './shared/attachment';
import type * as Files from './shared/files';

// Both connection entry points are synchronous. The compiled CLI can load
// their shared-only implementation on first use through CommonJS's cache.
export function sharedStore(): typeof Store {
  return require('./shared/store') as typeof Store;
}

export function sharedAttachment(): Pick<typeof Attachment, 'attachBase'> & Pick<typeof Files, 'holdLock' | 'ownedEntry'> {
  const { attachBase } = require('./shared/attachment') as typeof Attachment;
  const { holdLock, ownedEntry } = require('./shared/files') as typeof Files;
  return { attachBase, holdLock, ownedEntry };
}
