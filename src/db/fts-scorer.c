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
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>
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

#define DIRECTORY_TOKEN_NAME ".codegraph-directory-id"
enum {
  DIRECTORY_TOKEN_BYTES = 32,
  DIRECTORY_TOKEN_TMP_BYTES = sizeof(DIRECTORY_TOKEN_NAME "." ".tmp") + DIRECTORY_TOKEN_BYTES
};

typedef enum {
  DIRECTORY_TOKEN_ERROR,
  DIRECTORY_TOKEN_MISSING,
  DIRECTORY_TOKEN_PRESENT,
  DIRECTORY_TOKEN_STAGED
} DirectoryTokenState;

typedef struct {
  char bytes[DIRECTORY_TOKEN_BYTES + 1];
  char tmp[DIRECTORY_TOKEN_TMP_BYTES];
} DirectoryToken;

static void directory_token_error(sqlite3_context *ctx, const char *message, int os_error) {
  if (os_error == 0) {
    sqlite3_result_error(ctx, message, -1);
    return;
  }
  char detail[256];
  snprintf(detail, sizeof(detail), "%s: %s", message, strerror(os_error));
  sqlite3_result_error(ctx, detail, -1);
}

static int directory_token_fd(sqlite3_context *ctx, sqlite3_value *value) {
  const sqlite3_int64 fd = sqlite3_value_type(value) == SQLITE_INTEGER ? sqlite3_value_int64(value) : -1;
  if (fd < 0 || fd > INT_MAX) {
    sqlite3_result_error(ctx, "Expected a held directory descriptor", -1);
    return -1;
  }
  struct stat info;
  if (fstat((int)fd, &info) == -1) {
    directory_token_error(ctx, "Could not inspect held directory", errno);
    return -1;
  }
  if (!S_ISDIR(info.st_mode) || info.st_uid != geteuid()) {
    sqlite3_result_error(ctx, "Unsafe directory for CodeGraph directory token", -1);
    return -1;
  }
  return (int)fd;
}

static int valid_directory_token(const char *token, size_t size) {
  if (size != DIRECTORY_TOKEN_BYTES) return 0;
  for (size_t i = 0; i < size; i++) {
    const char byte = token[i];
    if ((byte < '0' || byte > '9') && (byte < 'a' || byte > 'f')) return 0;
  }
  return 1;
}

static void directory_token_tmp_name(char *tmp, const char *token) {
  snprintf(tmp, DIRECTORY_TOKEN_TMP_BYTES, DIRECTORY_TOKEN_NAME ".%.*s.tmp", DIRECTORY_TOKEN_BYTES, token);
}

static const char *directory_token_file_error(int fd, off_t size, struct stat *info, int *os_error) {
  if (fstat(fd, info) == -1) {
    *os_error = errno;
    return "Could not inspect directory token file";
  }
  if (!S_ISREG(info->st_mode) || info->st_uid != geteuid() ||
      !(info->st_mode & S_IRUSR) || (info->st_mode & (S_IWGRP | S_IWOTH))) {
    return "Unsafe directory token file";
  }
  if (info->st_size != size) return "Invalid directory token length";
  return NULL;
}

static const char *read_directory_token_file(int fd, char *token, int *os_error) {
  const size_t limit = DIRECTORY_TOKEN_BYTES + 1;
  size_t size = 0;
  while (size < limit) {
    const ssize_t count = read(fd, token + size, limit - size);
    if (count == 0) break;
    if (count > 0) {
      size += (size_t)count;
    } else if (errno != EINTR) {
      *os_error = errno;
      return "Could not read directory token";
    }
  }
  return valid_directory_token(token, size) ? NULL : "Invalid directory token contents";
}

static int has_directory_token_staging_link(int dirfd, const struct stat *info, DirectoryToken *token) {
  // After linkat, an interruption before unlinkat can leave both names
  // pointing to the same inode. A read defers cleanup to a locked publisher.
  if (info->st_nlink != 2) return 0;
  directory_token_tmp_name(token->tmp, token->bytes);
  struct stat staged;
  return fstatat(dirfd, token->tmp, &staged, AT_SYMLINK_NOFOLLOW) == 0 &&
    staged.st_dev == info->st_dev && staged.st_ino == info->st_ino && staged.st_nlink == 2;
}

static DirectoryTokenState read_directory_token_at(sqlite3_context *ctx, int dirfd, DirectoryToken *token) {
  int fd;
  do {
    fd = openat(dirfd, DIRECTORY_TOKEN_NAME, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  } while (fd == -1 && errno == EINTR);
  if (fd == -1) {
    if (errno == ENOENT) return DIRECTORY_TOKEN_MISSING;
    directory_token_error(ctx, "Could not open directory token", errno);
    return DIRECTORY_TOKEN_ERROR;
  }
  struct stat info;
  int os_error = 0;
  const char *error = directory_token_file_error(fd, DIRECTORY_TOKEN_BYTES, &info, &os_error);
  if (!error) error = read_directory_token_file(fd, token->bytes, &os_error);
  DirectoryTokenState state = DIRECTORY_TOKEN_PRESENT;
  if (!error && info.st_nlink != 1) {
    if (has_directory_token_staging_link(dirfd, &info, token)) {
      state = DIRECTORY_TOKEN_STAGED;
    } else {
      error = "Unsafe directory token link count";
    }
  }
  if (close(fd) == -1 && !error) {
    os_error = errno;
    error = "Could not close directory token";
  }
  if (error) {
    directory_token_error(ctx, error, os_error);
    return DIRECTORY_TOKEN_ERROR;
  }
  return state;
}

static void read_directory_token(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc;
  const int dirfd = directory_token_fd(ctx, argv[0]);
  if (dirfd < 0) return;
  DirectoryToken token;
  const DirectoryTokenState state = read_directory_token_at(ctx, dirfd, &token);
  if (state == DIRECTORY_TOKEN_PRESENT) {
    sqlite3_result_text(ctx, token.bytes, DIRECTORY_TOKEN_BYTES, SQLITE_TRANSIENT);
  } else if (state != DIRECTORY_TOKEN_ERROR) {
    sqlite3_result_null(ctx);
  }
}

static int write_directory_token(int fd, const char *token) {
  size_t written = 0;
  while (written < DIRECTORY_TOKEN_BYTES) {
    const ssize_t count = write(fd, token + written, DIRECTORY_TOKEN_BYTES - written);
    if (count > 0) {
      written += (size_t)count;
    } else if (count == 0) {
      errno = EIO;
      return -1;
    } else if (errno != EINTR) {
      return -1;
    }
  }
  return 0;
}

static int sync_directory_token_fd(int fd) {
  int rc;
  do {
    rc = fsync(fd);
  } while (rc == -1 && errno == EINTR);
  return rc;
}

static int sync_token_directory(sqlite3_context *ctx, int dirfd) {
  if (sync_directory_token_fd(dirfd) == 0) return 1;
  directory_token_error(ctx, "Could not sync directory after token publication", errno);
  return 0;
}

static void finish_directory_token_publication(sqlite3_context *ctx, int dirfd, int staging_collision) {
  if (!sync_token_directory(ctx, dirfd)) return;
  DirectoryToken token;
  DirectoryTokenState state = read_directory_token_at(ctx, dirfd, &token);
  if (state == DIRECTORY_TOKEN_STAGED) {
    // The caller's exclusive flock covers validation and removal of this name.
    if (unlinkat(dirfd, token.tmp, 0) == -1) {
      directory_token_error(ctx, "Could not remove interrupted directory token staging file", errno);
      return;
    }
    if (!sync_token_directory(ctx, dirfd)) return;
    state = read_directory_token_at(ctx, dirfd, &token);
  }
  if (state == DIRECTORY_TOKEN_PRESENT) {
    sqlite3_result_text(ctx, token.bytes, DIRECTORY_TOKEN_BYTES, SQLITE_TRANSIENT);
  } else if (state == DIRECTORY_TOKEN_MISSING && staging_collision) {
    directory_token_error(ctx, "Could not create directory token staging file", EEXIST);
  } else if (state != DIRECTORY_TOKEN_ERROR) {
    sqlite3_result_error(ctx, "Could not read the published directory token", -1);
  }
}

static void publish_directory_token(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  (void)argc;
  const int dirfd = directory_token_fd(ctx, argv[0]);
  if (dirfd < 0) return;
  const char *token = sqlite3_value_type(argv[1]) == SQLITE_TEXT
    ? (const char *)sqlite3_value_text(argv[1]) : NULL;
  if (!token || !valid_directory_token(token, (size_t)sqlite3_value_bytes(argv[1]))) {
    sqlite3_result_error(ctx, "Invalid directory token candidate", -1);
    return;
  }

  // The caller holds the directory's exclusive flock. An interruption before
  // linkat can leave this staging name behind. A later candidate has its own name.
  char tmp[DIRECTORY_TOKEN_TMP_BYTES];
  directory_token_tmp_name(tmp, token);
  int fd;
  do {
    fd = openat(dirfd, tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  } while (fd == -1 && errno == EINTR);
  if (fd == -1) {
    if (errno == EEXIST) {
      // A retry using the same candidate may encounter its own staging link.
      finish_directory_token_publication(ctx, dirfd, 1);
    } else {
      directory_token_error(ctx, "Could not create directory token staging file", errno);
    }
    return;
  }

  int os_error = 0;
  struct stat info;
  const char *error = directory_token_file_error(fd, 0, &info, &os_error);
  if (!error && info.st_nlink != 1) error = "Unsafe directory token staging link count";
  if (!error && write_directory_token(fd, token) == -1) {
    os_error = errno;
    error = "Could not write directory token staging file";
  }
  if (!error && sync_directory_token_fd(fd) == -1) {
    os_error = errno;
    error = "Could not sync directory token staging file";
  }
  if (close(fd) == -1 && !error) {
    os_error = errno;
    error = "Could not close directory token staging file";
  }
  // EEXIST preserves the first token. Read it back after syncing the directory.
  if (!error && linkat(dirfd, tmp, dirfd, DIRECTORY_TOKEN_NAME, 0) == -1 && errno != EEXIST) {
    os_error = errno;
    error = "Could not publish directory token";
  }
  if (unlinkat(dirfd, tmp, 0) == -1 && !error) {
    os_error = errno;
    error = "Could not remove directory token staging file";
  }
  if (error) {
    directory_token_error(ctx, error, os_error);
  } else {
    finish_directory_token_publication(ctx, dirfd, 0);
  }
}

__attribute__((visibility("default")))
int sqlite3_codegraph_provenance_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  (void)error;
  sqlite3_api = api;
  const char *filename = sqlite3_db_filename(db, "main");
  if (filename && *filename) {
    // The identity query can encounter WAL recovery before configureConnection runs.
    // Set the same timeout here without issuing SQL before that query.
    const int rc = sqlite3_busy_timeout(db, 5000);
    if (rc != SQLITE_OK) return rc;
  }
  int rc = sqlite3_create_function(db, "codegraph_legacy_file_has_moved", 0, SQLITE_UTF8 | SQLITE_DIRECTONLY,
                                   NULL, legacy_file_has_moved, NULL, NULL);
  if (rc != SQLITE_OK) return rc;
  rc = sqlite3_create_function(db, "codegraph_read_directory_token", 1, SQLITE_UTF8 | SQLITE_DIRECTONLY,
                               NULL, read_directory_token, NULL, NULL);
  if (rc != SQLITE_OK) return rc;
  return sqlite3_create_function(db, "codegraph_publish_directory_token", 2, SQLITE_UTF8 | SQLITE_DIRECTONLY,
                                 NULL, publish_directory_token, NULL, NULL);
}

static sqlite3_vfs guarded_vfs;
static sqlite3_vfs checked_default_vfs;
static sqlite3_vfs *unix_vfs;
static const sqlite3_api_routines *guarded_api;
static const char descriptor_prefix[] = "/proc/self/fd/";

static int anchored_full_path(sqlite3_vfs *vfs, const char *filename, int length, char *result) {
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
static int (*sqlite_open)(const char *, int, int);
static int (*sqlite_close)(int);
static int (*sqlite_unlink)(const char *);
static __thread const char *closing_shm_path;
static __thread int *observed_fd;

static int observe_fstat(int fd, struct stat *info) {
  const int rc = sqlite_fstat(fd, info);
  if (rc == 0 && observed_fd) *observed_fd = *observed_fd == -1 ? fd : -2;
  return rc;
}

typedef struct LegacyAnchor {
  struct LegacyAnchor *next;
  sqlite3_filename filename;
  int directory_fd;
  int shm_fd;
  int main_open;
} LegacyAnchor;

typedef struct {
  sqlite3_io_methods methods;
  const sqlite3_io_methods *unix_methods;
  LegacyAnchor *anchor;
} LegacyFileMethods;

static size_t legacy_methods_offset;
static sqlite3_mutex *legacy_anchor_mutex;
static LegacyAnchor *legacy_anchors;

static void drop_unused_anchor(LegacyAnchor *anchor) {
  if (anchor->main_open || anchor->shm_fd >= 0) return;
  LegacyAnchor **entry = &legacy_anchors;
  while (*entry != anchor) entry = &(*entry)->next;
  *entry = anchor->next;
  guarded_api->free_filename(anchor->filename);
  close(anchor->directory_fd);
  free(anchor);
}

static void release_main_anchor(LegacyAnchor *anchor) {
  guarded_api->mutex_enter(legacy_anchor_mutex);
  anchor->main_open = 0;
  drop_unused_anchor(anchor);
  guarded_api->mutex_leave(legacy_anchor_mutex);
}

static int open_with_shm_anchor(const char *filename, int flags, int mode) {
  const int fd = sqlite_open(filename, flags, mode);
  const size_t length = strlen(filename);
  if (fd < 0 || length < sizeof(descriptor_prefix) + 4 ||
      strncmp(filename, descriptor_prefix, sizeof(descriptor_prefix) - 1) != 0 ||
      strcmp(filename + length - 4, "-shm") != 0) return fd;

  // Unix SQLite keeps a copy of this pathname in its per-inode SHM node,
  // which can outlive the legacy handle that first opened it.
  guarded_api->mutex_enter(legacy_anchor_mutex);
  for (LegacyAnchor *anchor = legacy_anchors; anchor; anchor = anchor->next) {
    if (strlen(anchor->filename) == length - 4 &&
        memcmp(filename, anchor->filename, length - 4) == 0) {
      anchor->shm_fd = fd;
      break;
    }
  }
  guarded_api->mutex_leave(legacy_anchor_mutex);
  return fd;
}

static int close_with_shm_anchor(int fd) {
  guarded_api->mutex_enter(legacy_anchor_mutex);
  const int rc = sqlite_close(fd);
  const int close_errno = errno;
  for (LegacyAnchor *anchor = legacy_anchors; anchor; anchor = anchor->next) {
    if (anchor->shm_fd == fd) {
      anchor->shm_fd = -1;
      drop_unused_anchor(anchor);
      break;
    }
  }
  guarded_api->mutex_leave(legacy_anchor_mutex);
  errno = close_errno;
  return rc;
}

static int hold_main_anchor(sqlite3_filename filename, LegacyAnchor **saved) {
  char *relative;
  const int original_fd = (int)strtol(filename + sizeof(descriptor_prefix) - 1, &relative, 10);
  const int fd = fcntl(original_fd, F_DUPFD_CLOEXEC, 3);
  if (fd < 0) return SQLITE_CANTOPEN;

  int count = 0;
  while (guarded_api->uri_key(filename, count)) ++count;
  const char *parameters[2 * count + 1];
  for (int i = 0; i < count; ++i) {
    parameters[2 * i] = guarded_api->uri_key(filename, i);
    parameters[2 * i + 1] = guarded_api->uri_parameter(filename, parameters[2 * i]);
  }
  char pathname[sizeof(descriptor_prefix) + 3 * sizeof(fd) + strlen(relative)];
  snprintf(pathname, sizeof(pathname), "%s%d%s", descriptor_prefix, fd, relative);
  LegacyAnchor *anchor = malloc(sizeof(*anchor));
  if (!anchor) {
    close(fd);
    return SQLITE_NOMEM;
  }
  anchor->filename = guarded_api->create_filename(pathname, guarded_api->filename_journal(filename),
      guarded_api->filename_wal(filename), count, parameters);
  if (!anchor->filename) {
    close(fd);
    free(anchor);
    return SQLITE_NOMEM;
  }
  anchor->directory_fd = fd;
  anchor->shm_fd = -1;
  anchor->main_open = 1;
  guarded_api->mutex_enter(legacy_anchor_mutex);
  anchor->next = legacy_anchors;
  legacy_anchors = anchor;
  guarded_api->mutex_leave(legacy_anchor_mutex);
  *saved = anchor;
  return SQLITE_OK;
}

static int close_legacy_file(sqlite3_file *file) {
  LegacyFileMethods *held = (LegacyFileMethods *)((char *)file + legacy_methods_offset);
  const int rc = held->unix_methods->xClose(file);
  release_main_anchor(held->anchor);
  return rc;
}

static int unlink_held_shm(const char *filename) {
  return sqlite_unlink(closing_shm_path ? closing_shm_path : filename);
}

static int legacy_shm_unmap(sqlite3_file *file, int delete_flag) {
  LegacyFileMethods *held = (LegacyFileMethods *)((char *)file + legacy_methods_offset);
  if (!delete_flag) return held->unix_methods->xShmUnmap(file, delete_flag);

  // An ordinary Unix handle may have opened the SHM file before this handle.
  // When this handle closes last, use its own directory for the unlink.
  const char *filename = held->anchor->filename;
  char shm[strlen(filename) + sizeof("-shm")];
  snprintf(shm, sizeof(shm), "%s-shm", filename);
  closing_shm_path = shm;
  const int rc = held->unix_methods->xShmUnmap(file, delete_flag);
  closing_shm_path = NULL;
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
  LegacyAnchor *anchor = NULL;
  if (legacy_db && strncmp(filename, descriptor_prefix, sizeof(descriptor_prefix) - 1) == 0) {
    const int rc = hold_main_anchor(filename, &anchor);
    if (rc != SQLITE_OK) return rc;
  }
  const int rc = unix_vfs->xOpen(unix_vfs, anchor ? anchor->filename : filename, file, flags, out_flags);
  if (!legacy_db) return rc;
  if (rc != SQLITE_OK) {
    if (anchor) {
      if (file->pMethods) file->pMethods->xClose(file);
      file->pMethods = NULL;
      release_main_anchor(anchor);
    }
    return rc;
  }

  // The POSIX Unix VFS's file-size method stats precisely this SQLite file's
  // descriptor. Observe that call before the pager reads the database header.
  // This handles recycled descriptors without opening or closing another fd.
  int fd = -1;
  sqlite3_int64 ignored;
  observed_fd = &fd;
  const int sized = file->pMethods->xFileSize(file, &ignored);
  observed_fd = NULL;
  if (sized == SQLITE_OK && fd >= 0 && matches_locked_entry(filename, fd) &&
      flock(fd, LOCK_SH | LOCK_NB) == 0 && matches_locked_entry(filename, fd)) {
    if (anchor) {
      LegacyFileMethods *held = (LegacyFileMethods *)((char *)file + legacy_methods_offset);
      held->unix_methods = file->pMethods;
      held->methods = *file->pMethods;
      held->anchor = anchor;
      held->methods.xClose = close_legacy_file;
      if (held->methods.iVersion >= 2 && held->methods.xShmUnmap) held->methods.xShmUnmap = legacy_shm_unmap;
      file->pMethods = &held->methods;
    }
    return SQLITE_OK;
  }

  file->pMethods->xClose(file);
  file->pMethods = NULL;
  if (anchor) release_main_anchor(anchor);
  return SQLITE_CANTOPEN;
}

static int checked_full_path(sqlite3_vfs *vfs, const char *filename, int length, char *result) {
  if (vfs == &guarded_vfs) return anchored_full_path(vfs, filename, length, result);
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
      sqlite_unlink = (int (*)(const char *))parent->xGetSystemCall(parent, "unlink");
      sqlite_open = (int (*)(const char *, int, int))parent->xGetSystemCall(parent, "open");
      sqlite_close = (int (*)(int))parent->xGetSystemCall(parent, "close");
      guarded_api = api;
      legacy_anchor_mutex = api->mutex_alloc(SQLITE_MUTEX_STATIC_APP2);
      if (!sqlite_fstat || !sqlite_unlink || !sqlite_open || !sqlite_close) {
        rc = SQLITE_ERROR;
      } else {
        rc = parent->xSetSystemCall(parent, "fstat", (sqlite3_syscall_ptr)observe_fstat);
        if (rc == SQLITE_OK) rc = parent->xSetSystemCall(parent, "unlink", (sqlite3_syscall_ptr)unlink_held_shm);
        if (rc == SQLITE_OK) rc = parent->xSetSystemCall(parent, "open", (sqlite3_syscall_ptr)open_with_shm_anchor);
        if (rc == SQLITE_OK) rc = parent->xSetSystemCall(parent, "close", (sqlite3_syscall_ptr)close_with_shm_anchor);
      }
      if (rc == SQLITE_OK) {
        unix_vfs = parent;
        guarded_vfs = *parent;
        guarded_vfs.pNext = NULL;
        guarded_vfs.zName = "codegraph-guarded";
        guarded_vfs.xOpen = guarded_open;
        guarded_vfs.xFullPathname = checked_full_path;
        checked_default_vfs = guarded_vfs;
        const size_t alignment = __alignof__(LegacyFileMethods);
        legacy_methods_offset = (parent->szOsFile + alignment - 1) / alignment * alignment;
        guarded_vfs.szOsFile = legacy_methods_offset + sizeof(LegacyFileMethods);
        checked_default_vfs.zName = "codegraph-checked-unix";
        rc = sqlite3_vfs_register(&guarded_vfs, 0);
        if (rc == SQLITE_OK) rc = sqlite3_vfs_register(&checked_default_vfs, 1);
        if (rc != SQLITE_OK) sqlite3_vfs_unregister(&guarded_vfs);
      }
      if (rc != SQLITE_OK && sqlite_fstat && sqlite_unlink && sqlite_open && sqlite_close) {
        parent->xSetSystemCall(parent, "fstat", (sqlite3_syscall_ptr)sqlite_fstat);
        parent->xSetSystemCall(parent, "unlink", (sqlite3_syscall_ptr)sqlite_unlink);
        parent->xSetSystemCall(parent, "open", (sqlite3_syscall_ptr)sqlite_open);
        parent->xSetSystemCall(parent, "close", (sqlite3_syscall_ptr)sqlite_close);
      }
      if (rc == SQLITE_OK) rc = SQLITE_OK_LOAD_PERMANENTLY;
    }
  }
  sqlite3_mutex_leave(mutex);
  return rc;
}
#endif
