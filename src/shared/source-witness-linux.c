#define _GNU_SOURCE
#define _FILE_OFFSET_BITS 64
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/magic.h>
#include <linux/stat.h>
#include <node_api.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <time.h>
#include <unistd.h>

struct lease_scope {
    sigset_t sigio;
    struct f_owner_ex previous_owner;
    bool masked;
    bool owner_set;
    bool leased;
};

static int source_fd(napi_env env, napi_value value) {
    double number;
    if (napi_get_value_double(env, value, &number) != napi_ok ||
        !(number >= 0 && number <= INT_MAX) || number != (int)number) return -1;
    return (int)number;
}

static struct file_handle *source_handle(int fd) {
    if (fd < 0) return NULL;
    struct file_handle *handle = malloc(sizeof(*handle) + MAX_HANDLE_SZ);
    if (handle == NULL) return NULL;
    handle->handle_bytes = MAX_HANDLE_SZ;
    int mount_id;
    // The empty name uses the descriptor's path directly. The caller binds the volume.
    if (name_to_handle_at(fd, "", handle, &mount_id, AT_EMPTY_PATH) == 0 &&
        handle->handle_bytes > 0 && handle->handle_bytes <= MAX_HANDLE_SZ) return handle;
    free(handle);
    return NULL;
}

static napi_value handle_value(napi_env env, const struct file_handle *handle) {
    napi_value object, type, bytes;
    if (handle == NULL) return napi_get_null(env, &object) == napi_ok ? object : NULL;

    static const char hex[] = "0123456789abcdef";
    char text[MAX_HANDLE_SZ * 2];
    for (unsigned int i = 0; i < handle->handle_bytes; ++i) {
        unsigned char byte = handle->f_handle[i];
        text[2 * i] = hex[byte >> 4];
        text[2 * i + 1] = hex[byte & 15];
    }
    if (napi_create_object(env, &object) != napi_ok ||
        napi_create_int32(env, handle->handle_type, &type) != napi_ok ||
        napi_create_string_utf8(env, text, (size_t)handle->handle_bytes * 2, &bytes) != napi_ok ||
        napi_set_named_property(env, object, "type", type) != napi_ok ||
        napi_set_named_property(env, object, "bytes", bytes) != napi_ok) return NULL;
    return object;
}

static bool take_lease(int fd, struct lease_scope *scope) {
    if (fd < 0) return false;
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0 || (flags & (O_ACCMODE | O_ASYNC | O_NONBLOCK | O_PATH)) != (O_RDONLY | O_NONBLOCK) ||
        fcntl(fd, F_GETLEASE) != F_UNLCK || fcntl(fd, F_GETSIG) != 0 ||
        fcntl(fd, F_GETOWN_EX, &scope->previous_owner) < 0 || scope->previous_owner.pid != 0) return false;

    struct sigaction action;
    if (sigaction(SIGIO, NULL, &action) < 0 || action.sa_handler != SIG_DFL) return false;

    // Check that this runtime lets us drain notifications before a lease can send one.
    sigset_t empty;
    const struct timespec no_wait = {0};
    if (sigemptyset(&empty) < 0 || sigtimedwait(&empty, NULL, &no_wait) != -1 || errno != EAGAIN) return false;

    sigset_t previous_mask;
    if (sigemptyset(&scope->sigio) < 0 || sigaddset(&scope->sigio, SIGIO) < 0 ||
        pthread_sigmask(SIG_BLOCK, &scope->sigio, &previous_mask) != 0) return false;
    scope->masked = sigismember(&previous_mask, SIGIO) == 0;

    sigset_t pending;
    if (!scope->masked || sigpending(&pending) < 0 || sigismember(&pending, SIGIO) != 0) return false;

    long tid = syscall(SYS_gettid);
    if (tid <= 0 || tid > INT_MAX) return false;
    struct f_owner_ex owner = { .type = F_OWNER_TID, .pid = (pid_t)tid };
    // Install the thread target before F_SETLEASE can send SIGIO. Linux's lease
    // setup supplies a process target only when the descriptor has no owner.
    if (fcntl(fd, F_SETOWN_EX, &owner) < 0) return false;
    scope->owner_set = true;
    if (fcntl(fd, F_SETLEASE, F_RDLCK) < 0) return false;
    scope->leased = true;
    return fcntl(fd, F_GETLEASE) == F_RDLCK;
}

static bool drain_sigio(const sigset_t *signals) {
    const struct timespec no_wait = {0};
    bool clear = true;
    for (;;) {
        int signal = sigtimedwait(signals, NULL, &no_wait);
        if (signal == SIGIO) {
            clear = false;
        } else if (signal != -1 || errno != EINTR) {
            return clear && signal == -1 && errno == EAGAIN;
        }
    }
}

static bool release_lease(int fd, const struct lease_scope *scope) {
    // Linux reports the target lease type, F_UNLCK, as soon as a writer
    // requests a break, including an open that returns EWOULDBLOCK.
    bool intact = scope->leased && fcntl(fd, F_GETLEASE) == F_RDLCK;
    if (scope->leased) {
        int status;
        do {
            status = fcntl(fd, F_SETLEASE, F_UNLCK);
        } while (status < 0 && errno == EINTR);
        if (status < 0) intact = false;
    }
    if (scope->owner_set) {
        // F_UNLCK normally clears the owner and can change its type. Restore
        // the exact previous owner even if F_SETLEASE or F_UNLCK failed.
        int status;
        do {
            status = fcntl(fd, F_SETOWN_EX, &scope->previous_owner);
        } while (status < 0 && errno == EINTR);
        if (status < 0) intact = false;
    }
    // Release the lease and clear its notification target before draining.
    // A writer can request a break between F_GETLEASE and F_UNLCK.
    if (scope->leased && !drain_sigio(&scope->sigio)) intact = false;
    if (scope->masked && pthread_sigmask(SIG_UNBLOCK, &scope->sigio, NULL) != 0) intact = false;
    return intact;
}

static bool realtime_ns(uint64_t *result) {
    const uint64_t ns_per_second = 1000000000;
    struct timespec now;
    if (clock_gettime(CLOCK_REALTIME, &now) != 0 || now.tv_sec < 0 ||
        (uint64_t)now.tv_sec > (UINT64_MAX - (uint64_t)now.tv_nsec) / ns_per_second) return false;
    *result = (uint64_t)now.tv_sec * ns_per_second + (uint64_t)now.tv_nsec;
    return true;
}

static napi_value direct_source_handle(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok) return NULL;
    struct file_handle *handle = argc == 1 ? source_handle(source_fd(env, arg)) : NULL;
    napi_value result = handle_value(env, handle);
    free(handle);
    return result;
}

static napi_value seek_source_extent(napi_env env, napi_callback_info info) {
    const double max_safe_offset = 9007199254740991.0;
    size_t argc = 3;
    napi_value args[3], result;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok) return NULL;
    double position;
    bool data;
    int fd = argc == 3 ? source_fd(env, args[0]) : -1;
    if (fd < 0 || napi_get_value_double(env, args[1], &position) != napi_ok ||
        !(position >= 0 && position <= max_safe_offset) || position != (off_t)position ||
        napi_get_value_bool(env, args[2], &data) != napi_ok) {
        return napi_get_undefined(env, &result) == napi_ok ? result : NULL;
    }

    off_t offset;
    do {
        offset = lseek(fd, (off_t)position, data ? SEEK_DATA : SEEK_HOLE);
    } while (offset < 0 && errno == EINTR);
    if (offset < 0 && errno == ENXIO) return napi_get_null(env, &result) == napi_ok ? result : NULL;
    if (offset < 0 || (uint64_t)offset > (uint64_t)max_safe_offset) {
        return napi_get_undefined(env, &result) == napi_ok ? result : NULL;
    }
    return napi_create_double(env, (double)offset, &result) == napi_ok ? result : NULL;
}

static napi_value read_with_source_witness(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2], receiver, value;
    napi_valuetype callback_type;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok) return NULL;
    if (argc != 2 || napi_typeof(env, args[1], &callback_type) != napi_ok || callback_type != napi_function) {
        napi_throw_type_error(env, NULL, "Expected a descriptor and a synchronous read callback");
        return NULL;
    }
    if (napi_get_undefined(env, &receiver) != napi_ok) return NULL;

    int fd = source_fd(env, args[0]);
    struct lease_scope scope = {0};
    struct file_handle *handle = NULL;
    uint64_t start = 0;
    bool observing = take_lease(fd, &scope);
    if (observing) {
        handle = source_handle(fd);
        observing = realtime_ns(&start);
    }
    if (!observing) release_lease(fd, &scope);

    napi_status read_status = napi_call_function(env, receiver, args[1], 0, NULL, &value);
    bool witnessed = observing && release_lease(fd, &scope);
    if (read_status != napi_ok) {
        free(handle);
        return NULL; // Preserve the pending JavaScript exception.
    }

    napi_value witness, stamp, identity, result;
    if (witnessed) {
        identity = handle_value(env, handle);
        free(handle);
        if (identity == NULL || napi_create_object(env, &witness) != napi_ok ||
            napi_create_bigint_uint64(env, start, &stamp) != napi_ok ||
            napi_set_named_property(env, witness, "startRealtimeNs", stamp) != napi_ok ||
            napi_set_named_property(env, witness, "handle", identity) != napi_ok) return NULL;
    } else {
        free(handle);
        if (napi_get_null(env, &witness) != napi_ok) return NULL;
    }
    if (napi_create_object(env, &result) != napi_ok ||
        napi_set_named_property(env, result, "value", value) != napi_ok ||
        napi_set_named_property(env, result, "witness", witness) != napi_ok) return NULL;
    return result;
}

static uint64_t fdinfo_mount_id(int fd) {
    char filename[64], line[256];
    snprintf(filename, sizeof(filename), "/proc/self/fdinfo/%d", fd);
    FILE *info = fopen(filename, "re");
    if (info == NULL) return 0;
    uint64_t mount = 0;
    while (fgets(line, sizeof(line), info) != NULL) {
        unsigned long long id;
        char extra;
        if (sscanf(line, "mnt_id: %llu %c", &id, &extra) == 1) {
            mount = id;
            break;
        }
    }
    fclose(info);
    return mount;
}

static uint64_t descriptor_mount_id(int fd) {
#if defined(SYS_statx) && defined(STATX_MNT_ID)
    struct statx st;
    if (syscall(SYS_statx, fd, "", AT_EMPTY_PATH | AT_NO_AUTOMOUNT, STATX_MNT_ID, &st) == 0 &&
        (st.stx_mask & STATX_MNT_ID) != 0 && st.stx_mnt_id != 0) return st.stx_mnt_id;
#endif
    return fdinfo_mount_id(fd);
}

struct descriptor_version {
    struct statx st;
    uint64_t mount;
};

static bool read_descriptor_version(int fd, struct descriptor_version *version) {
#if defined(SYS_statx)
    const unsigned int fields = STATX_TYPE | STATX_INO | STATX_SIZE | STATX_MTIME | STATX_CTIME;
    unsigned int request = fields;
#ifdef STATX_MNT_ID
    request |= STATX_MNT_ID;
#endif
    struct statx *st = &version->st;
    if (syscall(SYS_statx, fd, "", AT_EMPTY_PATH | AT_NO_AUTOMOUNT | AT_STATX_FORCE_SYNC, request, st) != 0 ||
        (st->stx_mask & fields) != fields || st->stx_ino == 0 ||
        st->stx_mtime.tv_nsec >= 1000000000 || st->stx_ctime.tv_nsec >= 1000000000 ||
        (st->stx_ctime.tv_sec == 0 && st->stx_ctime.tv_nsec == 0)) return false;
#ifdef STATX_MNT_ID
    version->mount = (st->stx_mask & STATX_MNT_ID) != 0 ? st->stx_mnt_id : 0;
#else
    version->mount = 0;
#endif
    if (version->mount == 0) version->mount = fdinfo_mount_id(fd);
    return version->mount != 0;
#else
    (void)fd;
    (void)version;
    return false;
#endif
}

static bool same_descriptor_version(const struct descriptor_version *a, const struct descriptor_version *b) {
    return a->mount == b->mount &&
        a->st.stx_dev_major == b->st.stx_dev_major && a->st.stx_dev_minor == b->st.stx_dev_minor &&
        a->st.stx_ino == b->st.stx_ino && a->st.stx_size == b->st.stx_size &&
        a->st.stx_mtime.tv_sec == b->st.stx_mtime.tv_sec && a->st.stx_mtime.tv_nsec == b->st.stx_mtime.tv_nsec &&
        a->st.stx_ctime.tv_sec == b->st.stx_ctime.tv_sec && a->st.stx_ctime.tv_nsec == b->st.stx_ctime.tv_nsec;
}

static napi_value version_value(napi_env env, const struct descriptor_version *version) {
    const struct statx *st = &version->st;
    char mount[32], key[256];
    snprintf(mount, sizeof(mount), "%llu", (unsigned long long)version->mount);
    snprintf(key, sizeof(key), "%s:%u:%u:%llu:%llu:%lld:%u:%lld:%u", mount,
        st->stx_dev_major, st->stx_dev_minor, (unsigned long long)st->stx_ino,
        (unsigned long long)st->stx_size, (long long)st->stx_mtime.tv_sec, st->stx_mtime.tv_nsec,
        (long long)st->stx_ctime.tv_sec, st->stx_ctime.tv_nsec);
    napi_value result, mount_id, tuple, inode, size, seconds, nanoseconds;
    if (napi_create_object(env, &result) != napi_ok ||
        napi_create_string_utf8(env, mount, NAPI_AUTO_LENGTH, &mount_id) != napi_ok ||
        napi_create_string_utf8(env, key, NAPI_AUTO_LENGTH, &tuple) != napi_ok ||
        napi_create_bigint_uint64(env, st->stx_ino, &inode) != napi_ok ||
        napi_create_bigint_uint64(env, st->stx_size, &size) != napi_ok ||
        napi_create_bigint_int64(env, st->stx_ctime.tv_sec, &seconds) != napi_ok ||
        napi_create_uint32(env, st->stx_ctime.tv_nsec, &nanoseconds) != napi_ok ||
        napi_set_named_property(env, result, "mountId", mount_id) != napi_ok ||
        napi_set_named_property(env, result, "key", tuple) != napi_ok ||
        napi_set_named_property(env, result, "size", size) != napi_ok ||
        napi_set_named_property(env, result, "inode", inode) != napi_ok ||
        napi_set_named_property(env, result, "ctimeSeconds", seconds) != napi_ok ||
        napi_set_named_property(env, result, "ctimeNanoseconds", nanoseconds) != napi_ok) return NULL;
    return result;
}

static bool valid_relative_path(const char *path) {
    for (const char *part = path;;) {
        const char *slash = strchr(part, '/');
        size_t length = slash == NULL ? strlen(part) : (size_t)(slash - part);
        if (length == 0 || (part[0] == '.' &&
            (length == 1 || (length == 2 && part[1] == '.')))) return false;
        if (slash == NULL) return true;
        part = slash + 1;
    }
}

static int open_component(int parent, const char *name, int flags) {
    int fd;
    do {
        fd = openat(parent, name, flags | O_NOFOLLOW | O_CLOEXEC);
    } while (fd < 0 && errno == EINTR);
    // O_DIRECTORY reports ENOTDIR for symlinks too. A failed directory step
    // with that error must not be mistaken for a missing source or policy file.
    return fd >= 0 ? fd : ((flags & O_DIRECTORY) && errno == ENOTDIR ? -ELOOP : -errno);
}

static ssize_t read_link(int parent, const char *name, char *target) {
    ssize_t size;
    do {
        size = readlinkat(parent, name, target, PATH_MAX);
    } while (size < 0 && errno == EINTR);
    if (size <= 0 || size >= PATH_MAX || memchr(target, '\0', (size_t)size) != NULL) return -1;
    target[size] = '\0';
    return size;
}

struct tracked_link {
    struct descriptor_version version;
    uint64_t start;
    char text[PATH_MAX];
    size_t length;
};

static int walk_checkout_at(int root, char *path, int flags, uint64_t mount, struct tracked_link *link);

static int resolve_tracked_link(int parent, const char *name, int fd, uint64_t mount, struct tracked_link *link) {
    if (!read_descriptor_version(fd, &link->version) || link->version.mount != mount ||
        !S_ISLNK(link->version.st.stx_mode) || !realtime_ns(&link->start)) return -ESTALE;
    ssize_t size = read_link(parent, name, link->text);
    char pinned[PATH_MAX];
    if (size < 0 || read_link(fd, "", pinned) != size ||
        memcmp(link->text, pinned, (size_t)size) != 0 || !valid_relative_path(link->text)) return -ELOOP;
    link->length = (size_t)size;

    // The target walk starts at the same held parent. Keep the original
    // bytes for final validation because the walk splits its path in place.
    int target = walk_checkout_at(parent, pinned, O_PATH, mount, NULL);
    // ENOENT here represents a broken tracked link, not an absent entry.
    if (target < 0) return target == -ENOENT ? -ESTALE : target;
    struct stat st;
    struct descriptor_version current;
    int named = open_component(parent, name, O_PATH);
    bool valid = named >= 0 && read_descriptor_version(named, &current) &&
        S_ISLNK(current.st.stx_mode) && same_descriptor_version(&link->version, &current) &&
        fstat(target, &st) == 0 && S_ISREG(st.st_mode);
    if (named >= 0) close(named);
    if (valid) return target;
    close(target);
    return -ESTALE;
}

static int walk_checkout_at(int root, char *path, int flags, uint64_t mount, struct tracked_link *link) {
    int parent = root;
    for (char *name = path;;) {
        char *slash = strchr(name, '/');
        if (slash != NULL) *slash = '\0';
        int fd = open_component(parent, name, slash == NULL ? flags : O_PATH | O_DIRECTORY);
        if (fd >= 0) {
            uint64_t opened_mount = descriptor_mount_id(fd);
            if (opened_mount != mount) {
                close(fd);
                fd = opened_mount == 0 ? -EOPNOTSUPP : -EXDEV;
            } else if (slash == NULL) {
                struct stat st;
                int resolved = fstat(fd, &st) == 0 ? fd : -errno;
                if (resolved >= 0 && link != NULL) resolved = resolve_tracked_link(parent, name, fd, mount, link);
                else if (resolved >= 0 && S_ISLNK(st.st_mode)) resolved = -ELOOP;
                if (resolved != fd) close(fd);
                fd = resolved;
            }
        }
        if (parent != root) close(parent);
        if (fd < 0 || slash == NULL) return fd;
        parent = fd;
        name = slash + 1;
    }
}

// Sandbox and microVM readers see links and mounts inside the checkout as
// their own kernel does. Resolve one component at a time with held
// descriptors, and record every mount and link text, so a final pass can
// tell a retarget or a remount from an unchanged path.
#define WALK_PATH_MAX (4 * PATH_MAX)
#define WALK_LINK_LIMIT 40

struct walk_receipt {
    char *bytes;
    size_t length;
    size_t capacity;
};

struct walk_result {
    int fd;
    int parent;
    char name[NAME_MAX + 1];
    bool crossed;
    struct walk_receipt receipt;
};

static bool receipt_append(struct walk_receipt *receipt, const char *text, size_t length) {
    if (receipt->length + length + 1 > receipt->capacity) {
        size_t capacity = receipt->capacity ? receipt->capacity : 256;
        while (receipt->length + length + 1 > capacity) capacity *= 2;
        char *bytes = realloc(receipt->bytes, capacity);
        if (bytes == NULL) return false;
        receipt->bytes = bytes;
        receipt->capacity = capacity;
    }
    memcpy(receipt->bytes + receipt->length, text, length);
    receipt->length += length;
    receipt->bytes[receipt->length] = '\0';
    return true;
}

static bool receipt_link(struct walk_receipt *receipt, const char *text, size_t length) {
    static const char digits[] = "0123456789abcdef";
    if (!receipt_append(receipt, "l", 1)) return false;
    for (size_t i = 0; i < length; i++) {
        const unsigned char byte = (unsigned char)text[i];
        const char pair[2] = { digits[byte >> 4], digits[byte & 15] };
        if (!receipt_append(receipt, pair, 2)) return false;
    }
    return receipt_append(receipt, ",", 1);
}

static int walk_visit(int fd, uint64_t root_mount, struct walk_result *walk) {
    struct statfs filesystem;
    if (fstatfs(fd, &filesystem) != 0) return -errno;
    // procfs and nsfs links name objects, not paths; following one could
    // reach any file the process can see, so refuse before any payload read.
    if (filesystem.f_type == PROC_SUPER_MAGIC || filesystem.f_type == NSFS_MAGIC) return -EPERM;
    uint64_t mount = descriptor_mount_id(fd);
    if (mount == 0) return -EOPNOTSUPP;
    if (mount != root_mount) walk->crossed = true;
    char text[32];
    int length = snprintf(text, sizeof(text), "m%llu,", (unsigned long long)mount);
    return length > 0 && receipt_append(&walk->receipt, text, (size_t)length) ? 0 : -ENOMEM;
}

static int open_walk_component(int parent, const char *name, int flags) {
    int fd;
    do {
        fd = openat(parent, name, flags | O_PATH | O_NOFOLLOW | O_CLOEXEC);
    } while (fd < 0 && errno == EINTR);
    return fd >= 0 ? fd : -errno;
}

static int walk_kernel_like(int root, const char *filename, bool directory, struct walk_result *walk) {
    char path[WALK_PATH_MAX];
    size_t length = strlen(filename);
    if (length >= sizeof(path)) return -ENAMETOOLONG;
    memcpy(path, filename, length + 1);
    uint64_t root_mount = descriptor_mount_id(root);
    if (root_mount == 0) return -EOPNOTSUPP;
    int cur = fcntl(root, F_DUPFD_CLOEXEC, 0);
    if (cur < 0) return -errno;
    int status = walk_visit(cur, root_mount, walk);
    int links = 0;
    for (char *rest = path; status == 0;) {
        while (*rest == '/') rest++;
        if (*rest == '\0') {
            // The walk ends on the directory it holds: link text such as
            // "..", or text that ends in a slash.
            if (!directory) {
                status = -EISDIR;
                break;
            }
            walk->fd = cur;
            walk->parent = -1;
            walk->name[0] = '\0';
            return 0;
        }
        char *end = strchrnul(rest, '/');
        size_t size = (size_t)(end - rest);
        if (size > NAME_MAX) {
            status = -ENAMETOOLONG;
            break;
        }
        char name[NAME_MAX + 1];
        memcpy(name, rest, size);
        name[size] = '\0';
        rest = end;
        if (strcmp(name, ".") == 0) continue;
        // ".." is the physical parent, as the kernel resolves it in link text.
        int fd = open_walk_component(cur, name, strcmp(name, "..") == 0 ? O_DIRECTORY : 0);
        struct stat st;
        status = fd < 0 ? fd : walk_visit(fd, root_mount, walk);
        if (status == 0 && fstat(fd, &st) != 0) status = -errno;
        if (status != 0) {
            if (fd >= 0) close(fd);
            break;
        }
        if (S_ISLNK(st.st_mode)) {
            char text[PATH_MAX], named[PATH_MAX];
            ssize_t text_size = read_link(fd, "", text);
            ssize_t named_size = read_link(cur, name, named);
            close(fd);
            size_t remaining = strlen(rest);
            if (++links > WALK_LINK_LIMIT) status = -ELOOP;
            else if (text_size < 0 || named_size != text_size || memcmp(text, named, (size_t)text_size) != 0) status = -ESTALE;
            else if ((size_t)text_size + remaining >= sizeof(path)) status = -ENAMETOOLONG;
            else if (!receipt_link(&walk->receipt, text, (size_t)text_size)) status = -ENOMEM;
            if (status != 0) break;
            memmove(path + text_size, rest, remaining + 1);
            memcpy(path, text, (size_t)text_size);
            rest = path;
            walk->crossed = true;
            if (text[0] == '/') {
                int top = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC);
                status = top < 0 ? -errno : walk_visit(top, root_mount, walk);
                if (status != 0) {
                    if (top >= 0) close(top);
                    break;
                }
                close(cur);
                cur = top;
            }
            continue;
        }
        if (S_ISDIR(st.st_mode)) {
            close(cur);
            cur = fd;
            continue;
        }
        // A non-directory followed by a slash, or asked for as a directory.
        if (*rest == '/' || directory) {
            close(fd);
            status = -ENOTDIR;
            break;
        }
        walk->fd = fd;
        walk->parent = cur;
        memcpy(walk->name, name, size + 1);
        return 0;
    }
    close(cur);
    return status;
}

static napi_value open_result(napi_env env, int fd) {
    napi_value result;
    if (napi_create_int32(env, fd, &result) == napi_ok) return result;
    if (fd >= 0) close(fd);
    return NULL;
}

static bool open_arguments(napi_env env, napi_callback_info info, size_t argc,
    int *parent, char *filename, uint32_t *flags) {
    const size_t expected = argc;
    napi_value args[3];
    size_t length;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok) return false;
    if (argc == expected && (*parent = source_fd(env, args[0])) >= 0 &&
        (expected == 2 || napi_get_value_uint32(env, args[2], flags) == napi_ok) &&
        (*flags & ~(O_PATH | O_DIRECTORY | O_NONBLOCK | O_NOFOLLOW)) == 0 &&
        (*flags & (O_PATH | O_DIRECTORY)) != 0 &&
        napi_get_value_string_utf8(env, args[1], NULL, 0, &length) == napi_ok && length < PATH_MAX &&
        napi_get_value_string_utf8(env, args[1], filename, PATH_MAX, &length) == napi_ok &&
        memchr(filename, '\0', length) == NULL && valid_relative_path(filename)) return true;
    napi_throw_type_error(env, NULL, "Expected a directory descriptor, strict relative path and metadata flags");
    return false;
}

static napi_value open_checkout_at(napi_env env, napi_callback_info info) {
    int root;
    uint32_t flags;
    char filename[PATH_MAX];
    if (!open_arguments(env, info, 3, &root, filename, &flags)) return NULL;
    uint64_t mount = descriptor_mount_id(root);
    return open_result(env, mount == 0 ? -EOPNOTSUPP : walk_checkout_at(root, filename, (int)flags, mount, NULL));
}

static napi_value open_tracked_source_link_at(napi_env env, napi_callback_info info) {
    int root;
    uint32_t flags = O_PATH;
    char filename[PATH_MAX];
    if (!open_arguments(env, info, 2, &root, filename, &flags)) return NULL;
    uint64_t mount = descriptor_mount_id(root);
    if (mount == 0) return open_result(env, -EOPNOTSUPP);
    struct tracked_link link;
    int opened = walk_checkout_at(root, filename, O_PATH, mount, &link);
    if (opened < 0) return open_result(env, opened);

    napi_value result, fd, version, text, start;
    version = version_value(env, &link.version);
    if (version != NULL && napi_create_object(env, &result) == napi_ok &&
        napi_create_int32(env, opened, &fd) == napi_ok &&
        napi_create_buffer_copy(env, link.length, link.text, NULL, &text) == napi_ok &&
        napi_create_bigint_uint64(env, link.start, &start) == napi_ok &&
        napi_set_named_property(env, result, "fd", fd) == napi_ok &&
        napi_set_named_property(env, result, "linkVersion", version) == napi_ok &&
        napi_set_named_property(env, result, "linkText", text) == napi_ok &&
        napi_set_named_property(env, result, "startRealtimeNs", start) == napi_ok) return result;
    close(opened);
    return NULL;
}

static napi_value open_pod_policy_at(napi_env env, napi_callback_info info) {
    int parent;
    uint32_t flags = O_PATH;
    char name[PATH_MAX];
    if (!open_arguments(env, info, 2, &parent, name, &flags)) return NULL;
    if (strchr(name, '/') != NULL) return open_result(env, -EINVAL);
    return open_result(env, open_component(parent, name, O_PATH));
}

static napi_value read_pod_policy_link(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value subject, result;
    if (napi_get_cb_info(env, info, &argc, &subject, NULL, NULL) != napi_ok) return NULL;
    int fd = argc == 1 ? source_fd(env, subject) : -1;
    struct statfs filesystem;
    if (fd >= 0 && fstatfs(fd, &filesystem) == 0 && filesystem.f_type != PROC_SUPER_MAGIC) {
        char target[PATH_MAX];
        ssize_t size = read_link(fd, "", target);
        if (size > 0 &&
            napi_create_string_utf8(env, target, (size_t)size, &result) == napi_ok) return result;
    }
    return napi_get_null(env, &result) == napi_ok ? result : NULL;
}

static napi_value open_walked_at(napi_env env, napi_callback_info info, bool directory) {
    int root;
    uint32_t flags = O_PATH;
    char filename[PATH_MAX];
    if (!open_arguments(env, info, 2, &root, filename, &flags)) return NULL;
    struct walk_result walk = { .fd = -1, .parent = -1 };
    int status = walk_kernel_like(root, filename, directory, &walk);
    if (status < 0) {
        free(walk.receipt.bytes);
        return open_result(env, status);
    }
    napi_value result, fd, parent, name, receipt, crossed;
    bool built = napi_create_object(env, &result) == napi_ok &&
        napi_create_int32(env, walk.fd, &fd) == napi_ok &&
        napi_create_int32(env, walk.parent, &parent) == napi_ok &&
        napi_create_string_utf8(env, walk.name, NAPI_AUTO_LENGTH, &name) == napi_ok &&
        napi_create_string_utf8(env, walk.receipt.bytes, walk.receipt.length, &receipt) == napi_ok &&
        napi_get_boolean(env, walk.crossed, &crossed) == napi_ok &&
        napi_set_named_property(env, result, "fd", fd) == napi_ok &&
        napi_set_named_property(env, result, "parentFd", parent) == napi_ok &&
        napi_set_named_property(env, result, "name", name) == napi_ok &&
        napi_set_named_property(env, result, "receipt", receipt) == napi_ok &&
        napi_set_named_property(env, result, "crossed", crossed) == napi_ok;
    free(walk.receipt.bytes);
    if (built) return result;
    close(walk.fd);
    if (walk.parent >= 0) close(walk.parent);
    return NULL;
}

static napi_value open_walked_source_at(napi_env env, napi_callback_info info) {
    return open_walked_at(env, info, false);
}

static napi_value open_walked_directory_at(napi_env env, napi_callback_info info) {
    return open_walked_at(env, info, true);
}

static napi_value open_payload_at(napi_env env, napi_callback_info info) {
    int parent;
    uint32_t flags = O_PATH;
    char name[PATH_MAX];
    if (!open_arguments(env, info, 2, &parent, name, &flags)) return NULL;
    if (strchr(name, '/') != NULL) return open_result(env, -EINVAL);
    return open_result(env, open_component(parent, name, O_RDONLY | O_NONBLOCK));
}

static napi_value source_version(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value subject, result;
    if (napi_get_cb_info(env, info, &argc, &subject, NULL, NULL) != napi_ok) return NULL;
    int fd = argc == 1 ? source_fd(env, subject) : -1;
    struct descriptor_version version;
    if (fd >= 0 && read_descriptor_version(fd, &version) && S_ISREG(version.st.stx_mode)) {
        return version_value(env, &version);
    }
    return napi_get_null(env, &result) == napi_ok ? result : NULL;
}

static napi_value source_mount_id(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value subject, result;
    if (napi_get_cb_info(env, info, &argc, &subject, NULL, NULL) != napi_ok) return NULL;
    int fd = argc == 1 ? source_fd(env, subject) : -1;
    uint64_t mount = fd >= 0 ? descriptor_mount_id(fd) : 0;
    if (mount == 0) return napi_get_null(env, &result) == napi_ok ? result : NULL;
    char text[32];
    snprintf(text, sizeof(text), "%llu", (unsigned long long)mount);
    return napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &result) == napi_ok ? result : NULL;
}

static napi_value retirement_read_start(napi_env env, napi_callback_info info) {
    (void)info;
    napi_value result;
    uint64_t start;
    if (!realtime_ns(&start)) return napi_get_null(env, &result) == napi_ok ? result : NULL;
    return napi_create_bigint_uint64(env, start, &result) == napi_ok ? result : NULL;
}

NAPI_MODULE_INIT() {
    const napi_property_descriptor properties[] = {
        { .utf8name = "directSourceHandle", .method = direct_source_handle },
        { .utf8name = "readWithSourceWitness", .method = read_with_source_witness },
        { .utf8name = "seekSourceExtent", .method = seek_source_extent },
        { .utf8name = "sourceVersion", .method = source_version },
        { .utf8name = "sourceMountId", .method = source_mount_id },
        { .utf8name = "retirementReadStart", .method = retirement_read_start },
        { .utf8name = "openSourceAt", .method = open_checkout_at },
        { .utf8name = "openScopeAt", .method = open_checkout_at },
        { .utf8name = "openTrackedSourceLinkAt", .method = open_tracked_source_link_at },
        { .utf8name = "openPodPolicyAt", .method = open_pod_policy_at },
        { .utf8name = "readPodPolicyLink", .method = read_pod_policy_link },
        { .utf8name = "openWalkedSourceAt", .method = open_walked_source_at },
        { .utf8name = "openWalkedDirectoryAt", .method = open_walked_directory_at },
        { .utf8name = "openPayloadAt", .method = open_payload_at },
    };
    if (napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) != napi_ok) return NULL;
    return exports;
}
