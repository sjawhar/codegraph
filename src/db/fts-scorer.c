#if defined(__linux__)
#define _GNU_SOURCE
#endif
#include <math.h>
#include <stddef.h>
#include <sqlite3ext.h>

#if defined(__linux__)
#include <errno.h>
#include <inttypes.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
static __thread const sqlite3_api_routines *sqlite3_api;
#endif

/* codegraph_bm25(table, document_count, token_count, phrase_df..., column_weight...)
 * Counts describe the visible corpus, not the FTS5 table providing the postings. */
typedef struct {
  sqlite3_int64 hits;
  double idf;
  double frequency;
} Phrase;

typedef struct {
  sqlite3_int64 documents;
  Phrase phrases[];
} Scores;

static void score(const Fts5ExtensionApi *fts, Fts5Context *row, sqlite3_context *ctx,
                  int argc, sqlite3_value **argv) {
  const sqlite3_api_routines *api = fts->xUserData(row);
  const int phrases = fts->xPhraseCount(row);
  const int columns = fts->xColumnCount(row);
  if (argc != 2 + phrases + columns) {
    api->result_error(ctx, "codegraph_bm25 needs corpus counts, one count per phrase and one weight per column", -1);
    return;
  }
  const sqlite3_int64 documents = api->value_int64(argv[0]);
  const sqlite3_int64 tokens = api->value_int64(argv[1]);
  if (documents <= 0 || tokens <= 0) {
    api->result_error(ctx, "invalid codegraph_bm25 corpus counts", -1);
    return;
  }

  Scores *scores = fts->xGetAuxdata(row, 0);
  if (!scores) {
    scores = api->malloc64(sizeof(*scores) + sizeof(Phrase) * (sqlite3_uint64)phrases);
    if (!scores) {
      api->result_error_nomem(ctx);
      return;
    }
    scores->documents = 0;
    const int rc = fts->xSetAuxdata(row, scores, api->free);
    if (rc != SQLITE_OK) {
      api->result_error_code(ctx, rc);
      return;
    }
  }

  /* Two calls within a MATCH share this cache, even with different arguments. */
  for (int i = 0; i < phrases; ++i) {
    Phrase *phrase = &scores->phrases[i];
    const sqlite3_int64 hits = api->value_int64(argv[2 + i]);
    if (hits < 0 || hits > documents) {
      scores->documents = 0;
      api->result_error(ctx, "invalid codegraph_bm25 phrase count", -1);
      return;
    }
    if (scores->documents != documents || phrase->hits != hits) {
      const double idf = log((documents - hits + 0.5) / (hits + 0.5));
      phrase->idf = idf <= 0.0 ? 1e-6 : idf;
      phrase->hits = hits;
    }
    phrase->frequency = 0.0;
  }
  scores->documents = documents;

  sqlite3_value **weights = argv + 2 + phrases;
  int instances, length;
  int rc = fts->xInstCount(row, &instances);
  for (int i = 0; rc == SQLITE_OK && i < instances; ++i) {
    int phrase, column, offset;
    rc = fts->xInst(row, i, &phrase, &column, &offset);
    if (rc == SQLITE_OK) scores->phrases[phrase].frequency += api->value_double(weights[column]);
  }
  if (rc == SQLITE_OK) rc = fts->xColumnSize(row, -1, &length);
  if (rc != SQLITE_OK) {
    api->result_error_code(ctx, rc);
    return;
  }

  const double k1 = 1.2, b = 0.75;
  const double avg_length = (double)tokens / (double)documents;
  const double length_adjustment = 1 - b + b * length / avg_length;
  /*
   * Match fts5Bm25Function (Node's deps/sqlite/sqlite3.c). The vector widths
   * below are observed in the Node 24.22.1 binaries, not guaranteed by SQLite.
   * The four-platform smoke checks exact parity when the Node pin changes.
   */
#if defined(__APPLE__) && defined(__aarch64__)
  /* The denominator is fused; the reduction vectorizes eight phrases at a time. */
  const int scalar_tail = phrases & ~7;
#else
  const double normalization = k1 * length_adjustment;
#if defined(__linux__) && defined(__aarch64__)
  /* Only an unpaired final phrase remains after the vectorized pairs. */
  const int scalar_tail = phrases & ~1;
#endif
#endif
  double result = 0.0;
  for (int i = 0; i < phrases; ++i) {
    const Phrase *phrase = &scores->phrases[i];
    const double frequency = phrase->frequency;
#if defined(__APPLE__) && defined(__aarch64__)
    const double denominator = fma(k1, length_adjustment, frequency);
#else
    const double denominator = frequency + normalization;
#endif
    const double fraction = (frequency * (k1 + 1.0)) / denominator;
#if defined(__aarch64__) && (defined(__APPLE__) || defined(__linux__))
    if (i >= scalar_tail) {
      result = fma(phrase->idf, fraction, result);
      continue;
    }
#endif
    result += phrase->idf * fraction;
  }
  api->result_double(ctx, -result);
}

__attribute__((visibility("default")))
int sqlite3_extension_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  fts5_api *fts = NULL;
  sqlite3_stmt *stmt = NULL;
  int rc = api->prepare_v2(db, "SELECT fts5(?1)", -1, &stmt, NULL);
  if (rc == SQLITE_OK) rc = api->bind_pointer(stmt, 1, &fts, "fts5_api_ptr", NULL);
  if (rc == SQLITE_OK && api->step(stmt) != SQLITE_ROW) rc = api->errcode(db);
  const int finalized = api->finalize(stmt);
  if (rc == SQLITE_OK) rc = finalized;
  if (rc != SQLITE_OK) return rc;
  if (!fts) {
    *error = api->mprintf("FTS5 API is unavailable");
    return SQLITE_ERROR;
  }
  return fts->xCreateFunction(fts, "codegraph_bm25", (void *)api, score, NULL);
}

#if defined(__linux__)
/* A separate entry point for a private in-memory connection. The graph's
 * SQLite connection only loads the ranking entry point above. */
static void try_send(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc;
  const int fd = sqlite3_value_int(argv[0]);
  const void *bytes = sqlite3_value_blob(argv[1]);
  const int size = sqlite3_value_bytes(argv[1]);
  if ((fd != 1 && fd != 2) || !bytes || size <= 0) {
    sqlite3_result_error(ctx, "Expected an output descriptor and a nonempty buffer", -1);
    return;
  }
  const ssize_t sent = send(fd, bytes, (size_t)size, MSG_DONTWAIT | MSG_NOSIGNAL);
  if (sent >= 0) {
    sqlite3_result_int64(ctx, sent);
  } else if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) {
    sqlite3_result_int(ctx, 0);
  } else {
    sqlite3_result_error(ctx, "Could not send the CodeGraph reply to its output socket", -1);
  }
}

__attribute__((visibility("default")))
int sqlite3_codegraph_stdio_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  (void)error;
  sqlite3_api = api;
  return sqlite3_create_function(db, "codegraph_try_send", 2, SQLITE_UTF8 | SQLITE_DIRECTONLY,
                                 NULL, try_send, NULL, NULL);
}

/* Ask the VFS about the open database file on this SQLite connection. */
static void legacy_file_has_moved(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc;
  (void)argv;
  int moved = 0;
  const int rc = sqlite3_file_control(sqlite3_context_db_handle(ctx), "main", SQLITE_FCNTL_HAS_MOVED, &moved);
  if (rc == SQLITE_OK) {
    sqlite3_result_int(ctx, moved != 0);
  } else {
    sqlite3_result_error_code(ctx, rc);
  }
}

__attribute__((visibility("default")))
int sqlite3_codegraph_provenance_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  (void)error;
  sqlite3_api = api;
  return sqlite3_create_function(db, "codegraph_legacy_file_has_moved", 0, SQLITE_UTF8 | SQLITE_DIRECTONLY,
                                 NULL, legacy_file_has_moved, NULL, NULL);
}

static sqlite3_vfs legacy_vfs;
static sqlite3_vfs checked_default_vfs;
static sqlite3_vfs *unix_vfs;
static const sqlite3_api_routines *retirement_api;
static int (*sqlite_fstat)(int, struct stat *);
static __thread int *observed_fd;

static int observe_fstat(int fd, struct stat *info) {
  const int rc = sqlite_fstat(fd, info);
  if (rc == 0 && observed_fd) *observed_fd = *observed_fd == -1 ? fd : -2;
  return rc;
}

static int is_legacy_path(const char *name) {
  if (!name) return 0;
  const char *leaf = strrchr(name, '/');
  if (!leaf || strcmp(leaf + 1, "codegraph.db") != 0) return 0;
  const char *directory = leaf;
  while (directory > name && directory[-1] != '/') --directory;
  const size_t length = (size_t)(leaf - directory);
  if (length >= 10 && memcmp(directory, ".codegraph", 10) == 0 &&
      (length == 10 || directory[10] == '-')) return 1;
  const char *override = getenv("CODEGRAPH_DIR");
  if (!override) return 0;
  override += strspn(override, " \t\r\n");
  size_t override_length = strlen(override);
  while (override_length && strchr(" \t\r\n", override[override_length - 1])) --override_length;
  return length == override_length && memcmp(directory, override, length) == 0;
}

static int matches_locked_entry(sqlite3_filename filename, int fd) {
  struct stat held, entry;
  if (sqlite_fstat(fd, &held) != 0 || !S_ISREG(held.st_mode) ||
      lstat(filename, &entry) != 0 || held.st_dev != entry.st_dev || held.st_ino != entry.st_ino) return 0;
  const char *expected = retirement_api->uri_parameter(filename, "codegraph_inode");
  if (!expected) return 1;
  char actual[2 * 3 * sizeof(uintmax_t) + 2];
  snprintf(actual, sizeof(actual), "%" PRIuMAX ":%" PRIuMAX,
           (uintmax_t)held.st_dev, (uintmax_t)held.st_ino);
  return strcmp(expected, actual) == 0;
}

static int open_legacy_vfs(sqlite3_vfs *vfs, sqlite3_filename filename, sqlite3_file *file,
                           int flags, int *out_flags) {
  const int legacy_db = (flags & SQLITE_OPEN_MAIN_DB) &&
    (vfs == &legacy_vfs || is_legacy_path(filename));
  if (legacy_db && vfs == &checked_default_vfs) {
    fprintf(stderr, "CodeGraph: legacy SQLite open omitted the retirement VFS: %s\n", filename);
    return SQLITE_CANTOPEN;
  }
  const int rc = unix_vfs->xOpen(unix_vfs, filename, file, flags, out_flags);
  if (rc != SQLITE_OK || !legacy_db) return rc;

  // The POSIX Unix VFS's file-size method stats precisely this SQLite file's
  // descriptor. Observe that call before the pager reads the database header.
  // This handles recycled descriptors without opening or closing another fd.
  int fd = -1;
  sqlite3_int64 ignored;
  observed_fd = &fd;
  const int sized = file->pMethods->xFileSize(file, &ignored);
  observed_fd = NULL;
  if (sized == SQLITE_OK && fd >= 0 && matches_locked_entry(filename, fd) &&
      flock(fd, LOCK_SH | LOCK_NB) == 0 && matches_locked_entry(filename, fd)) return SQLITE_OK;

  file->pMethods->xClose(file);
  file->pMethods = NULL;
  return SQLITE_CANTOPEN;
}

static int checked_full_path(sqlite3_vfs *vfs, const char *filename, int length, char *result) {
  (void)vfs;
  // Refuse the lexical legacy path even if its symlink target has a different name.
  if (is_legacy_path(filename)) {
    fprintf(stderr, "CodeGraph: legacy SQLite open omitted the retirement VFS: %s\n", filename);
    return SQLITE_CANTOPEN;
  }
  return unix_vfs->xFullPathname(unix_vfs, filename, length, result);
}

__attribute__((visibility("default")))
int sqlite3_codegraph_retirement_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  (void)db;
  (void)error;
  sqlite3_api = api;
  sqlite3_mutex *mutex = sqlite3_mutex_alloc(SQLITE_MUTEX_STATIC_APP1);
  sqlite3_mutex_enter(mutex);
  int rc = SQLITE_OK;
  if (!sqlite3_vfs_find("codegraph-legacy")) {
    sqlite3_vfs *parent = sqlite3_vfs_find("unix");
    if (!parent || !parent->xGetSystemCall || !parent->xSetSystemCall) {
      rc = SQLITE_ERROR;
    } else {
      sqlite_fstat = (int (*)(int, struct stat *))parent->xGetSystemCall(parent, "fstat");
      rc = sqlite_fstat ? parent->xSetSystemCall(parent, "fstat", (sqlite3_syscall_ptr)observe_fstat) : SQLITE_ERROR;
      if (rc == SQLITE_OK) {
        unix_vfs = parent;
        retirement_api = api;
        legacy_vfs = *parent;
        legacy_vfs.pNext = NULL;
        legacy_vfs.zName = "codegraph-legacy";
        legacy_vfs.xOpen = open_legacy_vfs;
        checked_default_vfs = legacy_vfs;
        checked_default_vfs.zName = "codegraph-checked-unix";
        checked_default_vfs.xFullPathname = checked_full_path;
        rc = sqlite3_vfs_register(&legacy_vfs, 0);
        if (rc == SQLITE_OK) rc = sqlite3_vfs_register(&checked_default_vfs, 1);
        if (rc == SQLITE_OK) {
          rc = SQLITE_OK_LOAD_PERMANENTLY;
        } else {
          sqlite3_vfs_unregister(&legacy_vfs);
          parent->xSetSystemCall(parent, "fstat", (sqlite3_syscall_ptr)sqlite_fstat);
        }
      }
    }
  }
  sqlite3_mutex_leave(mutex);
  return rc;
}
#endif
