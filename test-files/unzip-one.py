#!/usr/bin/env python3
"""Writes the one file of a zip read from stdin to stdout (stored or deflate, any size). funzip stops at 4 GB."""
import struct, sys, zlib

src, out = sys.stdin.buffer, sys.stdout.buffer
head = src.read(30)
assert head[:4] == b"PK\x03\x04", "not a zip"
method, crc = struct.unpack("<H", head[8:10])[0], struct.unpack("<I", head[14:18])[0]
size = struct.unpack("<I", head[18:22])[0]
name_len, extra_len = struct.unpack("<HH", head[26:30])
src.read(name_len)
extra = src.read(extra_len)
while extra:
    ident, length = struct.unpack("<HH", extra[:4])
    if ident == 1 and size == 0xFFFFFFFF:  # zip64: original size, compressed size
        size = struct.unpack("<Q", extra[12:20])[0]
    extra = extra[4 + length:]
assert method in (0, 8), "neither stored nor deflate"
stream, seen, left = zlib.decompressobj(-15), 0, size
while left if method == 0 else not stream.eof:
    chunk = src.read(min(1 << 20, left) if method == 0 else 1 << 20)
    assert chunk, "cut short"
    if method == 0:
        left -= len(chunk)
        data = chunk
    else:
        data = stream.decompress(chunk)
    seen = zlib.crc32(data, seen)
    out.write(data)
while src.read(1 << 20):
    pass
assert crc == 0 or seen == crc, "crc differs"
