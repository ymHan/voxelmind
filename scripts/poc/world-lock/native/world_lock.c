#define _GNU_SOURCE
#define NAPI_VERSION 8

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <node_api.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

typedef struct {
  int fd;
  int held;
  int closed;
  dev_t dev;
  ino_t ino;
  uid_t expected_uid;
} WorldLockNativeHandle;

static const char *errno_to_name(int err) {
  switch (err) {
    case 0:
      return "OK";
    case EWOULDBLOCK:
      return "EWOULDBLOCK";
#if defined(EAGAIN) && (EAGAIN != EWOULDBLOCK)
    case EAGAIN:
      return "EAGAIN";
#endif
    case EBADF:
      return "EBADF";
    case EINTR:
      return "EINTR";
    case EINVAL:
      return "EINVAL";
    case ELOOP:
      return "ELOOP";
    case EISDIR:
      return "EISDIR";
    case EACCES:
      return "EACCES";
    case EPERM:
      return "EPERM";
    case ENOENT:
      return "ENOENT";
    case ENOTDIR:
      return "ENOTDIR";
    case ENOLCK:
      return "ENOLCK";
    case EROFS:
      return "EROFS";
    case EMFILE:
      return "EMFILE";
    case ENFILE:
      return "ENFILE";
    case EIO:
      return "EIO";
    case ENOSPC:
      return "ENOSPC";
    default:
      return "UNKNOWN_ERRNO";
  }
}

static napi_value make_string(napi_env env, const char *s) {
  napi_value val = NULL;
  napi_create_string_utf8(env, s != NULL ? s : "", NAPI_AUTO_LENGTH, &val);
  return val;
}

static napi_value make_bool(napi_env env, int b) {
  napi_value val = NULL;
  napi_get_boolean(env, b != 0, &val);
  return val;
}

static napi_value make_int32(napi_env env, int32_t v) {
  napi_value val = NULL;
  napi_create_int32(env, v, &val);
  return val;
}

static napi_value make_uint32(napi_env env, uint32_t v) {
  napi_value val = NULL;
  napi_create_uint32(env, v, &val);
  return val;
}

static napi_value make_u64_string(napi_env env, uint64_t v) {
  char buf[32];
  snprintf(buf, sizeof(buf), "%" PRIu64, v);
  return make_string(env, buf);
}

static napi_value make_error_result(
    napi_env env,
    const char *code,
    int err_num,
    const char *message) {
  napi_value obj = NULL;
  napi_create_object(env, &obj);
  napi_set_named_property(env, obj, "ok", make_bool(env, 0));
  napi_set_named_property(env, obj, "code", make_string(env, code));
  napi_set_named_property(env, obj, "errno", make_int32(env, err_num));
  napi_set_named_property(env, obj, "errnoName", make_string(env, errno_to_name(err_num)));
  napi_set_named_property(env, obj, "message", make_string(env, message));
  return obj;
}

/*
 * Finalizer frees the C struct. JS callers pin active handles in a strong registry
 * so GC never unexpectedly unlocks a live service lock. If a handle somehow reaches
 * process teardown while still open, verify inode identity before closing.
 */
static void finalize_handle(napi_env env, void *finalize_data, void *finalize_hint) {
  (void)env;
  (void)finalize_hint;
  WorldLockNativeHandle *h = (WorldLockNativeHandle *)finalize_data;
  if (h == NULL) {
    return;
  }
  if (!h->closed && h->fd >= 0) {
    struct stat st;
    if (fstat(h->fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_dev == h->dev &&
        st.st_ino == h->ino) {
      int rc;
      do {
        rc = flock(h->fd, LOCK_UN);
      } while (rc == -1 && errno == EINTR);
      close(h->fd);
    }
    h->fd = -1;
    h->held = 0;
    h->closed = 1;
  }
  free(h);
}

static int read_utf8_arg(napi_env env, napi_value arg, char **out_buf, size_t *out_len) {
  napi_valuetype vt = napi_undefined;
  if (napi_typeof(env, arg, &vt) != napi_ok || vt != napi_string) {
    return 0;
  }
  size_t len = 0;
  if (napi_get_value_string_utf8(env, arg, NULL, 0, &len) != napi_ok || len == 0) {
    return 0;
  }
  char *buf = (char *)malloc(len + 1);
  if (buf == NULL) {
    return 0;
  }
  size_t copied = 0;
  if (napi_get_value_string_utf8(env, arg, buf, len + 1, &copied) != napi_ok) {
    free(buf);
    return 0;
  }
  if (memchr(buf, '\0', copied) != NULL) {
    free(buf);
    return 0;
  }
  *out_buf = buf;
  *out_len = copied;
  return 1;
}

static int unwrap_handle(napi_env env, napi_value arg, WorldLockNativeHandle **out_handle) {
  napi_valuetype vt = napi_undefined;
  if (napi_typeof(env, arg, &vt) != napi_ok || vt != napi_external) {
    return 0;
  }
  void *ptr = NULL;
  if (napi_get_value_external(env, arg, &ptr) != napi_ok || ptr == NULL) {
    return 0;
  }
  *out_handle = (WorldLockNativeHandle *)ptr;
  return 1;
}

static napi_value acquire_internal(napi_env env, const char *lock_path, uid_t expected_uid) {
  int flags = O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC;
  int fd = open(lock_path, flags, 0600);
  if (fd == -1) {
    int err = errno;
    if (err == ELOOP) {
      return make_error_result(
          env, "SYMLINK_REJECTED", err, "Lock path is a symbolic link (O_NOFOLLOW)");
    }
    if (err == EISDIR) {
      return make_error_result(
          env, "NOT_REGULAR_FILE", err, "Lock path is a directory, expected regular file");
    }
    return make_error_result(env, "OPEN_ERROR", err, "Failed to open lock file");
  }

  struct stat st;
  if (fstat(fd, &st) == -1) {
    int err = errno;
    close(fd);
    return make_error_result(env, "FSTAT_ERROR", err, "fstat failed on opened lock FD");
  }

  if (!S_ISREG(st.st_mode)) {
    close(fd);
    return make_error_result(
        env, "NOT_REGULAR_FILE", EINVAL, "Opened lock target is not a regular file");
  }

  if (st.st_uid != expected_uid) {
    close(fd);
    return make_error_result(
        env, "UNTRUSTED_OWNER", EPERM, "Lock file owner UID does not match expected UID");
  }

  if ((st.st_mode & 0077) != 0) {
    close(fd);
    return make_error_result(
        env, "INSECURE_PERMISSIONS", EACCES, "Lock file has group/other permissions (expected 0600)");
  }

  int fd_flags = fcntl(fd, F_GETFD);
  if (fd_flags == -1 || (fd_flags & FD_CLOEXEC) == 0) {
    int err = (fd_flags == -1) ? errno : EIO;
    close(fd);
    return make_error_result(
        env, "CLOEXEC_MISSING", err, "Opened lock FD does not have FD_CLOEXEC set");
  }

  int rc;
  do {
    rc = flock(fd, LOCK_EX | LOCK_NB);
  } while (rc == -1 && errno == EINTR);

  if (rc == -1) {
    int err = errno;
    close(fd);
    if (err == EWOULDBLOCK || err == EAGAIN) {
      return make_error_result(
          env, "LOCK_CONTENDED", err, "Exclusive flock is already held by another open FD/process");
    }
    return make_error_result(env, "LOCK_SYSCALL_ERROR", err, "flock(LOCK_EX | LOCK_NB) failed");
  }

  /* Verify path still refers to the exact same inode we locked (guards against unlink/replace race). */
  struct stat path_st;
  if (lstat(lock_path, &path_st) == -1 || S_ISLNK(path_st.st_mode) ||
      path_st.st_dev != st.st_dev || path_st.st_ino != st.st_ino) {
    int err = errno;
    do {
      rc = flock(fd, LOCK_UN);
    } while (rc == -1 && errno == EINTR);
    close(fd);
    return make_error_result(
        env,
        "INODE_MISMATCH",
        err,
        "Lock path inode changed during acquisition; refusing orphan lock");
  }

  WorldLockNativeHandle *h = (WorldLockNativeHandle *)calloc(1, sizeof(WorldLockNativeHandle));
  if (h == NULL) {
    do {
      rc = flock(fd, LOCK_UN);
    } while (rc == -1 && errno == EINTR);
    close(fd);
    return make_error_result(env, "ALLOC_ERROR", ENOMEM, "Out of memory allocating lock handle");
  }

  h->fd = fd;
  h->held = 1;
  h->closed = 0;
  h->dev = st.st_dev;
  h->ino = st.st_ino;
  h->expected_uid = expected_uid;

  napi_value ext = NULL;
  napi_status status = napi_create_external(env, h, finalize_handle, NULL, &ext);
  if (status != napi_ok) {
    finalize_handle(env, h, NULL);
    return make_error_result(env, "NAPI_ERROR", EIO, "Failed to wrap native lock handle");
  }

  napi_value result = NULL;
  napi_create_object(env, &result);
  napi_set_named_property(env, result, "ok", make_bool(env, 1));
  napi_set_named_property(env, result, "handle", ext);
  napi_set_named_property(env, result, "dev", make_u64_string(env, (uint64_t)st.st_dev));
  napi_set_named_property(env, result, "ino", make_u64_string(env, (uint64_t)st.st_ino));
  napi_set_named_property(env, result, "uid", make_uint32(env, (uint32_t)st.st_uid));
  napi_set_named_property(env, result, "mode", make_uint32(env, (uint32_t)(st.st_mode & 07777)));
  napi_set_named_property(env, result, "cloexec", make_bool(env, 1));
  return result;
}

static napi_value js_acquire(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) {
    return make_error_result(env, "INVALID_ARGUMENT", EINVAL, "acquire(lockPath) requires 1 arg");
  }

  char *lock_path = NULL;
  size_t path_len = 0;
  if (!read_utf8_arg(env, argv[0], &lock_path, &path_len)) {
    return make_error_result(
        env, "INVALID_ARGUMENT", EINVAL, "lockPath must be a non-empty string without NUL bytes");
  }

  napi_value res = acquire_internal(env, lock_path, geteuid());
  free(lock_path);
  return res;
}

static napi_value js_verify_held(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) {
    return make_error_result(env, "INVALID_ARGUMENT", EINVAL, "verifyHeld(handle, [path])");
  }

  WorldLockNativeHandle *h = NULL;
  if (!unwrap_handle(env, argv[0], &h)) {
    return make_error_result(env, "INVALID_HANDLE", EINVAL, "Expected opaque native lock handle");
  }

  if (h->closed || !h->held || h->fd < 0) {
    return make_error_result(env, "LOCK_RELEASED", EBADF, "World lock handle is not held");
  }

  struct stat st;
  if (fstat(h->fd, &st) == -1) {
    int err = errno;
    h->held = 0;
    h->closed = 1;
    h->fd = -1;
    return make_error_result(
        env, "FD_INVALID", err, "Lock FD is no longer valid (fstat failed)");
  }

  if (!S_ISREG(st.st_mode) || st.st_dev != h->dev || st.st_ino != h->ino ||
      st.st_uid != h->expected_uid || (st.st_mode & 0077) != 0) {
    h->held = 0;
    h->closed = 1;
    h->fd = -1;
    return make_error_result(
        env,
        "FD_INODE_MISMATCH",
        EBADF,
        "Lock FD no longer refers to the original locked regular file inode/owner/mode");
  }

  int fd_flags = fcntl(h->fd, F_GETFD);
  if (fd_flags == -1 || (fd_flags & FD_CLOEXEC) == 0) {
    int err = (fd_flags == -1) ? errno : EIO;
    return make_error_result(env, "CLOEXEC_MISSING", err, "FD_CLOEXEC flag missing on lock FD");
  }

  int path_checked = 0;
  if (argc >= 2) {
    napi_valuetype vt = napi_undefined;
    if (napi_typeof(env, argv[1], &vt) == napi_ok && vt == napi_string) {
      char *expected_path = NULL;
      size_t path_len = 0;
      if (!read_utf8_arg(env, argv[1], &expected_path, &path_len)) {
        return make_error_result(env, "INVALID_ARGUMENT", EINVAL, "Invalid expectedPath string");
      }
      struct stat path_st;
      int lstat_rc = lstat(expected_path, &path_st);
      int err = errno;
      free(expected_path);
      if (lstat_rc == -1) {
        return make_error_result(
            env, "PATH_INODE_REPLACED", err, "Lock path no longer exists on filesystem");
      }
      if (S_ISLNK(path_st.st_mode) || path_st.st_dev != h->dev || path_st.st_ino != h->ino) {
        return make_error_result(
            env,
            "PATH_INODE_REPLACED",
            EINVAL,
            "Lock path was replaced by a different inode or symlink");
      }
      path_checked = 1;
    }
  }

  napi_value result = NULL;
  napi_create_object(env, &result);
  napi_set_named_property(env, result, "ok", make_bool(env, 1));
  napi_set_named_property(env, result, "held", make_bool(env, 1));
  napi_set_named_property(env, result, "dev", make_u64_string(env, (uint64_t)h->dev));
  napi_set_named_property(env, result, "ino", make_u64_string(env, (uint64_t)h->ino));
  napi_set_named_property(env, result, "cloexec", make_bool(env, 1));
  napi_set_named_property(env, result, "pathVerified", make_bool(env, path_checked));
  return result;
}

static napi_value release_or_close_internal(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) {
    return make_error_result(env, "INVALID_ARGUMENT", EINVAL, "release/close requires handle arg");
  }

  WorldLockNativeHandle *h = NULL;
  if (!unwrap_handle(env, argv[0], &h)) {
    return make_error_result(env, "INVALID_HANDLE", EINVAL, "Expected opaque native lock handle");
  }

  if (h->closed || h->fd < 0) {
    napi_value res = NULL;
    napi_create_object(env, &res);
    napi_set_named_property(env, res, "ok", make_bool(env, 1));
    napi_set_named_property(env, res, "alreadyReleased", make_bool(env, 1));
    return res;
  }

  int fd = h->fd;
  struct stat st;
  if (fstat(fd, &st) == -1 || !S_ISREG(st.st_mode) || st.st_dev != h->dev || st.st_ino != h->ino) {
    int err = errno;
    /* Do NOT close a reused FD belonging to another open file! */
    h->fd = -1;
    h->held = 0;
    h->closed = 1;
    return make_error_result(
        env,
        "FD_ALREADY_LOST",
        err,
        "Lock FD was invalidated or reused before release; skipped close to protect other FDs");
  }

  int unlock_rc;
  do {
    unlock_rc = flock(fd, LOCK_UN);
  } while (unlock_rc == -1 && errno == EINTR);
  int unlock_err = errno;

  int close_rc = close(fd);
  int close_err = errno;

  h->fd = -1;
  h->held = 0;
  h->closed = 1;

  if (unlock_rc == -1) {
    return make_error_result(env, "UNLOCK_ERROR", unlock_err, "flock(LOCK_UN) failed");
  }
  if (close_rc == -1) {
    return make_error_result(env, "CLOSE_ERROR", close_err, "close(fd) failed");
  }

  napi_value res = NULL;
  napi_create_object(env, &res);
  napi_set_named_property(env, res, "ok", make_bool(env, 1));
  napi_set_named_property(env, res, "alreadyReleased", make_bool(env, 0));
  return res;
}

/* PoC test-only diagnostic: verify flock(2) error handling on an invalid FD (-1). */
static napi_value js_debug_probe_bad_fd(napi_env env, napi_callback_info info) {
  (void)info;
  int rc = flock(-1, LOCK_EX | LOCK_NB);
  if (rc == -1) {
    int err = errno;
    return make_error_result(
        env, "LOCK_SYSCALL_ERROR", err, "flock(-1, LOCK_EX | LOCK_NB) returned expected error");
  }
  return make_error_result(env, "UNEXPECTED_SUCCESS", 0, "flock(-1) unexpectedly succeeded");
}

/* PoC test-only fault injection: close the underlying kernel FD without updating handle state. */
static napi_value js_debug_inject_fd_loss(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  WorldLockNativeHandle *h = NULL;
  if (argc < 1 || !unwrap_handle(env, argv[0], &h)) {
    return make_error_result(env, "INVALID_HANDLE", EINVAL, "Expected native lock handle");
  }
  if (h->closed || h->fd < 0) {
    return make_error_result(env, "LOCK_RELEASED", EBADF, "Handle already closed");
  }
  int closed_fd = h->fd;
  int rc = close(closed_fd);
  if (rc == -1) {
    return make_error_result(env, "CLOSE_ERROR", errno, "Failed to inject FD loss");
  }
  napi_value res = NULL;
  napi_create_object(env, &res);
  napi_set_named_property(env, res, "ok", make_bool(env, 1));
  napi_set_named_property(env, res, "injected", make_bool(env, 1));
  return res;
}

/* PoC test-only diagnostic: verify UNTRUSTED_OWNER check without requiring sudo/chown. */
static napi_value js_debug_acquire_with_expected_uid(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 2) {
    return make_error_result(env, "INVALID_ARGUMENT", EINVAL, "Requires (lockPath, expectedUid)");
  }
  char *lock_path = NULL;
  size_t path_len = 0;
  if (!read_utf8_arg(env, argv[0], &lock_path, &path_len)) {
    return make_error_result(env, "INVALID_ARGUMENT", EINVAL, "Invalid lockPath");
  }
  uint32_t expected_uid = 0;
  if (napi_get_value_uint32(env, argv[1], &expected_uid) != napi_ok) {
    free(lock_path);
    return make_error_result(env, "INVALID_ARGUMENT", EINVAL, "expectedUid must be uint32");
  }
  napi_value res = acquire_internal(env, lock_path, (uid_t)expected_uid);
  free(lock_path);
  return res;
}

static napi_value js_get_abi_info(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value obj = NULL;
  napi_create_object(env, &obj);
  napi_set_named_property(env, obj, "napiVersion", make_int32(env, NAPI_VERSION));
  napi_set_named_property(env, obj, "platform", make_string(env, "linux"));
  napi_set_named_property(env, obj, "lockEx", make_int32(env, LOCK_EX));
  napi_set_named_property(env, obj, "lockNb", make_int32(env, LOCK_NB));
  napi_set_named_property(env, obj, "lockUn", make_int32(env, LOCK_UN));
  napi_set_named_property(env, obj, "ewouldblock", make_int32(env, EWOULDBLOCK));
  napi_set_named_property(env, obj, "oCloexec", make_int32(env, O_CLOEXEC));
  napi_set_named_property(env, obj, "oNofollow", make_int32(env, O_NOFOLLOW));
  napi_set_named_property(env, obj, "euid", make_uint32(env, (uint32_t)geteuid()));
  return obj;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor props[] = {
      {"acquire", NULL, js_acquire, NULL, NULL, NULL, napi_default, NULL},
      {"verifyHeld", NULL, js_verify_held, NULL, NULL, NULL, napi_default, NULL},
      {"release", NULL, release_or_close_internal, NULL, NULL, NULL, napi_default, NULL},
      {"close", NULL, release_or_close_internal, NULL, NULL, NULL, napi_default, NULL},
      {"getAbiInfo", NULL, js_get_abi_info, NULL, NULL, NULL, napi_default, NULL},
      {"debugProbeBadFd", NULL, js_debug_probe_bad_fd, NULL, NULL, NULL, napi_default, NULL},
      {"debugInjectFdLoss", NULL, js_debug_inject_fd_loss, NULL, NULL, NULL, napi_default, NULL},
      {"debugAcquireWithExpectedUid",
       NULL,
       js_debug_acquire_with_expected_uid,
       NULL,
       NULL,
       NULL,
       napi_default,
       NULL},
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
