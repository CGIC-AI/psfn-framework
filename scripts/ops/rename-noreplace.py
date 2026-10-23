#!/usr/bin/python3
"""Invoke Linux renameat2(RENAME_NOREPLACE) on two inherited directory fds."""

import ctypes
import os
import sys


RENAME_NOREPLACE = 1
SOURCE_DIRECTORY_FD = 3
DESTINATION_DIRECTORY_FD = 4


def validated_leaf(raw: str) -> bytes:
    if not raw or raw in (".", "..") or "/" in raw or "\0" in raw:
        raise ValueError("invalid leaf")
    return os.fsencode(raw)


def main() -> int:
    if len(sys.argv) != 3 or sys.platform != "linux":
        return 64

    try:
        source_leaf = validated_leaf(sys.argv[1])
        destination_leaf = validated_leaf(sys.argv[2])
        libc = ctypes.CDLL(None, use_errno=True)
        renameat2 = libc.renameat2
        renameat2.argtypes = [
            ctypes.c_int,
            ctypes.c_char_p,
            ctypes.c_int,
            ctypes.c_char_p,
            ctypes.c_uint,
        ]
        renameat2.restype = ctypes.c_int
        result = renameat2(
            SOURCE_DIRECTORY_FD,
            source_leaf,
            DESTINATION_DIRECTORY_FD,
            destination_leaf,
            RENAME_NOREPLACE,
        )
    except (AttributeError, OSError, ValueError):
        return 70

    if result != 0:
        return min(ctypes.get_errno(), 125)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
