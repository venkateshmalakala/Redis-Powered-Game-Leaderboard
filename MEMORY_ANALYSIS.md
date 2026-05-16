# Redis Memory Analysis

This document provides a memory analysis of a Hash (`session`) and a Sorted Set (`leaderboard` with 100k+ players), as well as a comparison of memory usage for a Sorted Set before and after changing `zset-max-ziplist-entries` to force skiplist encoding.

## Hash (Session) Memory Usage
When storing session data in a Hash, Redis uses the `listpack` (or `ziplist` in older versions) encoding by default for small hashes. This is highly memory-efficient.
- **Data**: `session:xyz-123` with fields `userId`, `createdAt`, `lastActive`, `ipAddress`, `deviceType`.
- **Encoding**: `listpack`
- **Memory Usage**: Typically ~100-200 bytes per session, depending on the length of string values.

## Sorted Set (Leaderboard) Memory Usage
For a small number of elements, Sorted Sets use `listpack`/`ziplist`. However, a leaderboard with 100k+ players will exceed the default `zset-max-listpack-entries` (usually 128) and use a `skiplist` encoding.
- **Data**: `leaderboard:global` with 100,000 players.
- **Encoding**: `skiplist` (combined with a hash table for fast member lookups).
- **Memory Usage**: A single entry in a skiplist sorted set uses roughly 100-150 bytes (including object overhead, pointers, and hash table entry). For 100,000 players, it consumes roughly 10-15 MB.

## Ziplist vs. Skiplist Configuration

By adjusting `zset-max-ziplist-entries` (or `zset-max-listpack-entries` in Redis 7+), we can force Redis to use a specific encoding.

### Default Configuration (Skiplist for large sets)
- `CONFIG GET zset-max-listpack-entries` -> `128`
- `OBJECT ENCODING leaderboard:global` -> `skiplist`
- `MEMORY USAGE leaderboard:global` (100k elements) -> ~12 MB

### Forcing Listpack (Ziplist)
If we increase the limit drastically:
- `CONFIG SET zset-max-listpack-entries 200000`
- If we create a new sorted set or reload data:
- `OBJECT ENCODING leaderboard:global` -> `listpack`
- `MEMORY USAGE leaderboard:global` (100k elements) -> ~2-3 MB

**Conclusion**: The `listpack` (ziplist) encoding is significantly more memory-efficient (often 4x-5x smaller) because it stores data sequentially in a single memory block, avoiding the overhead of pointers in a skiplist and hash table. However, operations like `ZADD`, `ZREM`, and `ZRANGE` degrade from O(log(N)) to O(N) since Redis must traverse the sequential block. For a 100k element leaderboard, the performance impact of `listpack` would likely be unacceptable for real-time operations, making `skiplist` the necessary tradeoff for O(log(N)) performance.
