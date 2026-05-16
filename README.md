# Redis-Powered Game Leaderboard

A high-performance backend infrastructure for a real-time quiz game, leveraging Redis as an advanced in-memory data structure store to power low-latency operations, atomic transactions, and live data streaming.

## Features & Architecture Overview

The system consists of a Node.js/Express.js API that interfaces heavily with Redis. Key components include:

- **Session Management**: Uses Redis Hashes to store rich session data per user, linked via Redis Sets, with automatic time-based expirations.
- **Global Real-Time Leaderboard**: Built on Redis Sorted Sets for O(log N) insertion and fast arbitrary rank/percentile lookups.
- **Game Engine & Validation**: Validates user actions and constraints natively on the database layer.
- **Live Event Broadcasting**: Built-in pub/sub implementation streaming updates to clients via Server-Sent Events (SSE).

All components are containerized for zero-dependency execution.

## Setup Instructions

### Prerequisites
- Docker & Docker Compose
- (Optional) Node.js 20+ if running bare-metal.

### Running via Docker
1. Ensure your Docker engine is running.
2. Build and start the infrastructure using Docker Compose:
   ```bash
   docker-compose up -d --build
   ```
3. The API will now be available on `http://localhost:3000`.

### Configuration
A placeholder `.env.example` file is provided. The defaults (`REDIS_URL=redis://redis:6379`, `API_PORT=3000`) perfectly match the internal Docker networking.

## Explanation of Lua Scripts

This project utilizes Lua scripting directly inside Redis (via `EVAL`) to execute complex transactional logic atomically.

### Why Lua Scripts?
Standard operations often require fetching data, performing application-side checks, and then writing back (e.g. checking if a user submitted, then adding points). This creates a critical vulnerability to race conditions in highly concurrent environments like real-time gaming. While Redis provides basic `MULTI/EXEC` pipelines, they cannot perform conditional logic based on read values mid-transaction. Lua scripts are executed atomically by the Redis engine; no other command or script can run concurrently, guaranteeing data integrity without distributed locking overhead.

### Script 1: Session Invalidation
Located in `POST /api/sessions`.
When a user logs in from a new device, we invalidate their active sessions. The Lua script:
1. Reads all active `sessionId` keys for the user from a Set (`SMEMBERS`).
2. Iterates and deletes each corresponding Hash record (`DEL`).
3. Clears the user's active session Set.
4. Generates the new Session Hash and inserts it into the Set, returning the successful outcome.

*Rationale*: Doing this over standard REST would require retrieving IDs, waiting for network transit, issuing deletes, and risking another session being created concurrently. Lua handles it in microseconds.

### Script 2: Game Round Submission
Located in `POST /api/game/submit`.
This script encapsulates the entire business logic for accepting an answer:
1. Validates `roundEndTime` from the round Metadata Hash (`HGET`).
2. Checks for duplicate submissions using `SISMEMBER` on the round's submission Set.
3. Records the new submission (`SADD`).
4. Atomically increments the player's total score in the global leaderboard Sorted Set (`ZINCRBY`).

*Rationale*: If 1000 users click "submit" at the exact same millisecond, this script sequentially processes each request safely inside the single-threaded Redis engine, entirely eliminating duplicate point exploitation and network latency loops.
