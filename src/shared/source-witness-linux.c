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

#if defined(SYS_openat2)
#include <linux/openat2.h>
#endif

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

static napi_value open_read_only_at(napi_env env, napi_callback_info info, bool no_symlinks, bool same_mount) {
    size_t argc = 3;
    napi_value args[3], result;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok) return NULL;
    int root = argc == 3 ? source_fd(env, args[0]) : -1;
    uint32_t flags;
    char filename[PATH_MAX];
    size_t length;
    if (root < 0 || napi_get_value_uint32(env, args[2], &flags) != napi_ok ||
        (flags & ~(O_PATH | O_DIRECTORY | O_NONBLOCK | O_NOFOLLOW)) != 0 ||
        napi_get_value_string_utf8(env, args[1], NULL, 0, &length) != napi_ok ||
        length == 0 || length >= sizeof(filename) ||
        napi_get_value_string_utf8(env, args[1], filename, sizeof(filename), &length) != napi_ok ||
        filename[0] == '/' || memchr(filename, '\0', length) != NULL) {
        napi_throw_type_error(env, NULL, "Expected a directory descriptor, relative path and read-only flags");
        return NULL;
    }
    int opened;
#if defined(SYS_openat2)
    const struct open_how how = {
        .flags = flags | O_CLOEXEC,
        .resolve = RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS |
            (same_mount ? RESOLVE_NO_XDEV : 0) | (no_symlinks ? RESOLVE_NO_SYMLINKS : 0),
    };
    do {
        opened = syscall(SYS_openat2, root, filename, &how, sizeof(how));
    } while (opened < 0 && errno == EINTR);
    if (opened < 0) opened = -errno;
#else
    (void)no_symlinks;
    (void)same_mount;
    opened = -ENOSYS;
#endif
    if (napi_create_int32(env, opened, &result) == napi_ok) return result;
    if (opened >= 0) close(opened);
    return NULL;
}

static napi_value open_source_at(napi_env env, napi_callback_info info) {
    return open_read_only_at(env, info, false, true);
}

static napi_value open_scope_at(napi_env env, napi_callback_info info) {
    return open_read_only_at(env, info, true, true);
}

static napi_value open_pod_policy_at(napi_env env, napi_callback_info info) {
    return open_read_only_at(env, info, true, false);
}

static napi_value read_pod_policy_link(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value subject, result;
    if (napi_get_cb_info(env, info, &argc, &subject, NULL, NULL) != napi_ok) return NULL;
    int fd = argc == 1 ? source_fd(env, subject) : -1;
    struct statfs filesystem;
    if (fd >= 0 && fstatfs(fd, &filesystem) == 0 && filesystem.f_type != PROC_SUPER_MAGIC) {
        char target[PATH_MAX];
        ssize_t size = readlinkat(fd, "", target, sizeof(target));
        if (size > 0 && (size_t)size < sizeof(target) &&
            napi_create_string_utf8(env, target, (size_t)size, &result) == napi_ok) return result;
    }
    return napi_get_null(env, &result) == napi_ok ? result : NULL;
}

static napi_value source_version(napi_env env, napi_callback_info info) {
    napi_value result;
#if defined(SYS_statx) && defined(STATX_MNT_ID)
    size_t argc = 1;
    napi_value subject;
    if (napi_get_cb_info(env, info, &argc, &subject, NULL, NULL) != napi_ok) return NULL;
    int fd = argc == 1 ? source_fd(env, subject) : -1;
    if (fd < 0) return napi_get_null(env, &result) == napi_ok ? result : NULL;
    struct statx stat;
    const unsigned int fields = STATX_TYPE | STATX_INO | STATX_SIZE | STATX_MTIME | STATX_CTIME | STATX_MNT_ID;
    if (syscall(SYS_statx, fd, "", AT_NO_AUTOMOUNT | AT_EMPTY_PATH, fields, &stat) == 0 &&
        (stat.stx_mask & fields) == fields && S_ISREG(stat.stx_mode)) {
        char mount[32], key[256];
        snprintf(mount, sizeof(mount), "%llu", (unsigned long long)stat.stx_mnt_id);
        snprintf(key, sizeof(key), "%s:%u:%u:%llu:%llu:%lld:%u:%lld:%u", mount,
            stat.stx_dev_major, stat.stx_dev_minor, (unsigned long long)stat.stx_ino,
            (unsigned long long)stat.stx_size, (long long)stat.stx_mtime.tv_sec, stat.stx_mtime.tv_nsec,
            (long long)stat.stx_ctime.tv_sec, stat.stx_ctime.tv_nsec);
        napi_value mount_id, tuple, inode, size, seconds, nanoseconds;
        if (napi_create_object(env, &result) != napi_ok ||
            napi_create_string_utf8(env, mount, NAPI_AUTO_LENGTH, &mount_id) != napi_ok ||
            napi_create_string_utf8(env, key, NAPI_AUTO_LENGTH, &tuple) != napi_ok ||
            napi_create_bigint_uint64(env, stat.stx_ino, &inode) != napi_ok ||
            napi_create_bigint_uint64(env, stat.stx_size, &size) != napi_ok ||
            napi_create_bigint_int64(env, stat.stx_ctime.tv_sec, &seconds) != napi_ok ||
            napi_create_uint32(env, stat.stx_ctime.tv_nsec, &nanoseconds) != napi_ok ||
            napi_set_named_property(env, result, "mountId", mount_id) != napi_ok ||
            napi_set_named_property(env, result, "key", tuple) != napi_ok ||
            napi_set_named_property(env, result, "size", size) != napi_ok ||
            napi_set_named_property(env, result, "inode", inode) != napi_ok ||
            napi_set_named_property(env, result, "ctimeSeconds", seconds) != napi_ok ||
            napi_set_named_property(env, result, "ctimeNanoseconds", nanoseconds) != napi_ok) return NULL;
        return result;
    }
#else
    (void)info;
#endif
    return napi_get_null(env, &result) == napi_ok ? result : NULL;
}

NAPI_MODULE_INIT() {
    const napi_property_descriptor properties[] = {
        { .utf8name = "directSourceHandle", .method = direct_source_handle },
        { .utf8name = "readWithSourceWitness", .method = read_with_source_witness },
        { .utf8name = "seekSourceExtent", .method = seek_source_extent },
        { .utf8name = "sourceVersion", .method = source_version },
        { .utf8name = "openSourceAt", .method = open_source_at },
        { .utf8name = "openScopeAt", .method = open_scope_at },
        { .utf8name = "openPodPolicyAt", .method = open_pod_policy_at },
        { .utf8name = "readPodPolicyLink", .method = read_pod_policy_link },
    };
    if (napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) != napi_ok) return NULL;
    return exports;
}
