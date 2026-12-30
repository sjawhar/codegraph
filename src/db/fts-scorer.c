#if defined(__linux__)
#define _GNU_SOURCE
#endif
#include <math.h>
#include <stddef.h>
#include <sqlite3ext.h>

#if defined(__linux__)
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#ifndef AT_HANDLE_FID
#define AT_HANDLE_FID 0x200
#endif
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

/* A reused inode number is not the same filesystem object. */
static void directory_handle(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc;
  int mount_id;
  struct statfs fs;
  if (fstatfs(sqlite3_value_int(argv[0]), &fs) == -1) {
    sqlite3_result_error(ctx, strerror(errno), -1);
    return;
  }
  const unsigned char empty_id[sizeof(fs.f_fsid)] = {0};
  if (memcmp(&fs.f_fsid, empty_id, sizeof(fs.f_fsid)) == 0) {
    sqlite3_result_text(ctx, "Filesystem has no stable identifier", -1, SQLITE_STATIC);
    return;
  }
  struct file_handle *handle = sqlite3_malloc(sizeof(*handle) + MAX_HANDLE_SZ);
  if (!handle) {
    sqlite3_result_error_nomem(ctx);
    return;
  }
  handle->handle_bytes = MAX_HANDLE_SZ;
  const int fd = sqlite3_value_int(argv[0]);
  int result = name_to_handle_at(fd, "", handle, &mount_id, AT_EMPTY_PATH);
  if (result == -1 && errno == EOPNOTSUPP) {
    // We compare identities and never reopen by handle.
    handle->handle_bytes = MAX_HANDLE_SZ;
    result = name_to_handle_at(fd, "", handle, &mount_id, AT_EMPTY_PATH | AT_HANDLE_FID);
    if (result == -1 && errno == EINVAL) errno = EOPNOTSUPP;
  }
  if (result == -1) {
    if (errno == EOPNOTSUPP) {
      sqlite3_result_text(ctx, "Filesystem does not supply a persistent file handle", -1, SQLITE_STATIC);
    } else {
      sqlite3_result_error(ctx, strerror(errno), -1);
    }
  } else {
    unsigned char identity[sizeof(fs.f_type) + sizeof(fs.f_fsid) + sizeof(handle->handle_type) + MAX_HANDLE_SZ];
    size_t offset = 0;
    memcpy(identity + offset, &fs.f_type, sizeof(fs.f_type));
    offset += sizeof(fs.f_type);
    memcpy(identity + offset, &fs.f_fsid, sizeof(fs.f_fsid));
    offset += sizeof(fs.f_fsid);
    memcpy(identity + offset, &handle->handle_type, sizeof(handle->handle_type));
    offset += sizeof(handle->handle_type);
    memcpy(identity + offset, handle->f_handle, handle->handle_bytes);
    sqlite3_result_blob(ctx, identity, offset + handle->handle_bytes, SQLITE_TRANSIENT);
  }
  sqlite3_free(handle);
}

__attribute__((visibility("default")))
int sqlite3_codegraph_provenance_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  (void)error;
  sqlite3_api = api;
  int rc = sqlite3_create_function(db, "codegraph_legacy_file_has_moved", 0, SQLITE_UTF8 | SQLITE_DIRECTONLY,
                                   NULL, legacy_file_has_moved, NULL, NULL);
  if (rc != SQLITE_OK) return rc;
  return sqlite3_create_function(db, "codegraph_directory_handle", 1, SQLITE_UTF8 | SQLITE_DIRECTONLY,
                                 NULL, directory_handle, NULL, NULL);
}

/* Checking in the extension initializer avoids opening SQLite's pager before
 * verifying that the VFS-opened overlay has no journal to recover or create. */
__attribute__((visibility("default")))
int sqlite3_codegraph_sealed_overlay_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  sqlite3_api = api;
  sqlite3_file *file = NULL;
  unsigned char header[20];
  int rc = sqlite3_file_control(db, "main", SQLITE_FCNTL_FILE_POINTER, &file);
  if (rc != SQLITE_OK || !file || !file->pMethods ||
      file->pMethods->xRead(file, header, sizeof(header), 0) != SQLITE_OK ||
      memcmp(header, "SQLite format 3", 16) != 0 || header[18] != 1 || header[19] != 1) {
    *error = sqlite3_mprintf("Degraded shared read requires a sealed overlay database");
    return SQLITE_ERROR;
  }
  const char *filename = sqlite3_db_filename(db, "main");
  const char *suffixes[] = {"-journal", "-wal", "-shm"};
  for (size_t i = 0; i < sizeof(suffixes) / sizeof(*suffixes); i++) {
    char *journal = sqlite3_mprintf("%s%s", filename, suffixes[i]);
    if (!journal) return SQLITE_NOMEM;
    struct stat entry;
    const int absent = lstat(journal, &entry) == -1 && errno == ENOENT;
    sqlite3_free(journal);
    if (!absent) {
      *error = sqlite3_mprintf("Degraded shared read requires a sealed overlay database without journals");
      return SQLITE_ERROR;
    }
  }
  return sqlite3_codegraph_provenance_init(db, error, api);
}

static sqlite3_vfs guarded_vfs;
static sqlite3_vfs checked_default_vfs;
static sqlite3_vfs *unix_vfs;
static const sqlite3_api_routines *guarded_api;
static const char descriptor_prefix[] = "/proc/self/fd/";

static int anchored_overlay_path(sqlite3_vfs *vfs, const char *filename, int length, char *result) {
  (void)vfs;
  if (strncmp(filename, descriptor_prefix, sizeof(descriptor_prefix) - 1) != 0) {
    return unix_vfs->xFullPathname(unix_vfs, filename, length, result);
  }
  const char *descriptor = filename + sizeof(descriptor_prefix) - 1;
  const char *relative = descriptor + strspn(descriptor, "0123456789");
  const size_t bytes = strlen(filename) + 1;
  if (relative == descriptor || relative[0] != '/' || relative[1] == '\0' ||
      strstr(relative, "/../") || bytes > (size_t)length) return SQLITE_CANTOPEN;

  // Unix SQLite derives the WAL, SHM and journal names from this pathname.
  // Keep the descriptor component instead of resolving it to a moving path.
  memcpy(result, filename, bytes);
  return SQLITE_OK;
}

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
  const char *expected = guarded_api->uri_parameter(filename, "codegraph_inode");
  if (!expected) return 1;
  char actual[2 * 3 * sizeof(uintmax_t) + 2];
  snprintf(actual, sizeof(actual), "%" PRIuMAX ":%" PRIuMAX,
           (uintmax_t)held.st_dev, (uintmax_t)held.st_ino);
  return strcmp(expected, actual) == 0;
}

static int guarded_open(sqlite3_vfs *vfs, sqlite3_filename filename, sqlite3_file *file,
                        int flags, int *out_flags) {
  const int main_db = flags & SQLITE_OPEN_MAIN_DB;
  const int legacy_db = main_db && vfs == &guarded_vfs &&
    guarded_api->uri_boolean(filename, "codegraph_retirement", 0);
  if (main_db && !legacy_db && is_legacy_path(filename)) {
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
  if (vfs == &guarded_vfs) return anchored_overlay_path(vfs, filename, length, result);
  // Refuse the lexical legacy path even if its symlink target has a different name.
  if (is_legacy_path(filename)) {
    fprintf(stderr, "CodeGraph: legacy SQLite open omitted the retirement VFS: %s\n", filename);
    return SQLITE_CANTOPEN;
  }
  if (strncmp(filename, descriptor_prefix, sizeof(descriptor_prefix) - 1) == 0) {
    fprintf(stderr, "CodeGraph: SQLite open of a held path omitted the anchored VFS: %s\n", filename);
    return SQLITE_CANTOPEN;
  }
  return unix_vfs->xFullPathname(unix_vfs, filename, length, result);
}

__attribute__((visibility("default")))
int sqlite3_codegraph_guarded_vfs_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  (void)db;
  (void)error;
  sqlite3_api = api;
  sqlite3_mutex *mutex = sqlite3_mutex_alloc(SQLITE_MUTEX_STATIC_APP1);
  sqlite3_mutex_enter(mutex);
  int rc = SQLITE_OK;
  if (!sqlite3_vfs_find("codegraph-guarded")) {
    sqlite3_vfs *parent = sqlite3_vfs_find("unix");
    if (!parent || !parent->xGetSystemCall || !parent->xSetSystemCall) {
      rc = SQLITE_ERROR;
    } else {
      sqlite_fstat = (int (*)(int, struct stat *))parent->xGetSystemCall(parent, "fstat");
      rc = sqlite_fstat ? parent->xSetSystemCall(parent, "fstat", (sqlite3_syscall_ptr)observe_fstat) : SQLITE_ERROR;
      if (rc == SQLITE_OK) {
        unix_vfs = parent;
        guarded_api = api;
        guarded_vfs = *parent;
        guarded_vfs.pNext = NULL;
        guarded_vfs.zName = "codegraph-guarded";
        guarded_vfs.xOpen = guarded_open;
        guarded_vfs.xFullPathname = checked_full_path;
        checked_default_vfs = guarded_vfs;
        checked_default_vfs.zName = "codegraph-checked-unix";
        rc = sqlite3_vfs_register(&guarded_vfs, 0);
        if (rc == SQLITE_OK) rc = sqlite3_vfs_register(&checked_default_vfs, 1);
        if (rc == SQLITE_OK) {
          rc = SQLITE_OK_LOAD_PERMANENTLY;
        } else {
          sqlite3_vfs_unregister(&guarded_vfs);
          parent->xSetSystemCall(parent, "fstat", (sqlite3_syscall_ptr)sqlite_fstat);
        }
      }
    }
  }
  sqlite3_mutex_leave(mutex);
  return rc;
}
#endif
